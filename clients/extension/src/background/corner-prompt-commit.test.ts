import { PREF_ICON_FETCH, queuedIconFetches } from "@core/entry-icons/fetch-queue";
import { effectivePartStamps } from "@core/vault/parts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { extensionStorage } from "../storage";
import {
	type BackgroundHarness,
	defaultOffscreen,
	extensionSender,
	loadBackground,
	type OffscreenResponse,
	pageSender,
	setAutofillIndex,
	TEST_ACTIVE_VAULT,
	TEST_VEK_KEY,
} from "../test/test-harness";

// Sidestep IndexedDB/FSA and the binary vault format: the commit path is about
// the decide -> offscreen-encrypt -> write -> index-update glue, which we assert
// via observable outcomes (a re-query reflects the change + a vault-changed
// broadcast fires).
const meta = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../storage", () => ({
	extensionStorage: {
		readVaultBlob: async () => new Uint8Array([1, 2, 3]),
		writeVaultBlob: async () => {},
		getMeta: async (key: string) => meta.get(key),
		setMeta: async (key: string, value: unknown) => void meta.set(key, value),
	},
}));

vi.mock("@core/vault-format", async (importOriginal) => {
	const actual = (await importOriginal()) as Record<string, unknown>;
	return {
		...actual,
		// Non-empty entries ciphertext so the outer list is decrypted (exercises
		// the full re-encrypt path), and a throwaway slot to satisfy the shape.
		decodeVaultBlob: () => ({
			slots: [{ kind: 99, payload: new Uint8Array() }],
			entriesIv: new Uint8Array(12),
			entriesCiphertext: new Uint8Array([1]),
		}),
		encodeVaultBlob: () => new Uint8Array([9, 9, 9]),
	};
});

afterEach(() => {
	vi.unstubAllGlobals();
});

const LOGIN = {
	type: "login",
	id: "login1",
	hostnames: ["example.com"],
	name: "Example",
	username: "alice",
	password: "pw1",
};

// Offscreen that returns a realistic outer entry list so decrypt/re-encrypt run.
function commitOffscreen(msg: Record<string, any>): OffscreenResponse {
	switch (msg.type) {
		case "CRYPTO_DECRYPT_OUTER":
			return {
				ok: true,
				data: JSON.stringify({
					entries: [
						{
							id: "login1",
							ciphertext: "c",
							iv: "i",
							wrappedDek: "w",
							dekIv: "d",
							hlc: { wall: 1, counter: 0, node: "seed" },
						},
					],
					tombstones: [],
				}),
			};
		case "CRYPTO_DECRYPT":
			return {
				ok: true,
				data: JSON.stringify({
					type: "login",
					name: "Example",
					urls: ["https://example.com"],
					username: "alice",
					password: "pw1",
				}),
			};
		case "CRYPTO_ENCRYPT":
			return { ok: true, data: { ciphertext: "c2", iv: "i2", wrappedDek: "w2", dekIv: "d2" } };
		case "CRYPTO_ENCRYPT_OUTER":
			return { ok: true, data: { iv: "oi", ciphertext: "oc" } };
		default:
			return defaultOffscreen(msg);
	}
}

async function unlocked(): Promise<BackgroundHarness> {
	const bg = await loadBackground({
		sessionSeed: { [TEST_VEK_KEY]: "SEED" },
		offscreen: commitOffscreen,
	});
	await setAutofillIndex(bg, [LOGIN]);
	return bg;
}

function vaultChanged(bg: BackgroundHarness): boolean {
	return bg.state.broadcasts.some((m) => m?.type === "VAULT_CHANGED_EXTERNAL");
}

describe("commit: save a new login (corner prompt, unlocked)", () => {
	it("encrypts, writes, indexes the new login, and broadcasts the change", async () => {
		const bg = await unlocked();
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "bob", password: "secret" } },
			pageSender("newsite.com", 5),
		);
		const promptId = cap.resp.data.promptId;

		const res = await bg.send(
			{ type: "CORNER_PROMPT_RESPONSE", payload: { promptId, action: "save" } },
			pageSender("newsite.com", 5),
		);
		expect(res.resp).toEqual({ ok: true, data: null });
		expect(vaultChanged(bg)).toBe(true);
		// Stash cleared so the card doesn't re-surface.
		expect(bg.state.session["capture.pending.5.newsite.com"]).toBeUndefined();

		// The new login is now queryable on its host.
		const find = await bg.send(
			{ type: "AUTOFILL_FIND", payload: { hostname: "newsite.com", hasLogin: true } },
			extensionSender,
		);
		expect(find.resp.data.logins).toHaveLength(1);
		expect(find.resp.data.logins[0].secondary).toBe("bob");
	});
});

describe("commit: a new login keeps the address it was captured on", () => {
	const at = (origin: string) => {
		const url = `${origin}/login`;
		return { origin, url, frameId: 0, tab: { id: 5, windowId: 1, url } };
	};
	const capture = async (bg: BackgroundHarness, origin: string, password: string) =>
		(
			await bg.send(
				{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "admin", password } },
				at(origin),
			)
		).resp.data;
	async function saveOn(origin: string) {
		const bg = await unlocked();
		const { promptId } = await capture(bg, origin, "secret");
		await bg.send(
			{ type: "CORNER_PROMPT_RESPONSE", payload: { promptId, action: "save" } },
			at(origin),
		);
		const sealed = bg.state.offscreenCalls.filter((m) => m.type === "CRYPTO_ENCRYPT");
		expect(sealed).toHaveLength(1);
		return { bg, login: JSON.parse(sealed[0]!.payload.plaintextJson) };
	}

	it.each([
		["http://localhost:3000", "exact"],
		["http://192.168.1.10:8080", "exact"],
		["https://nas.test:5001", "exact"],
		["http://router.test", undefined],
		["https://newsite.com", undefined],
	])("%s", async (origin, mode) => {
		const { login } = await saveOn(origin);
		expect(login.urls).toEqual([origin]);
		expect(login.subdomainMatch).toBe(mode);
	});

	it("so another service on the host is a login of its own, not an update", async () => {
		const { bg } = await saveOn("http://localhost:3000");
		expect((await capture(bg, "http://localhost:4000", "other")).kind).toBe("save-login");
		expect((await capture(bg, "http://localhost:3000", "rotated")).kind).toBe("update-login");
	});
});

// The vault fetches the icon the next time it is open; the background only adds it to the list.
describe("commit: a login saved from a page waits for its icon", () => {
	afterEach(() => meta.clear());

	async function saveOn(host: string) {
		const bg = await unlocked();
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "bob", password: "secret" } },
			pageSender(host, 5),
		);
		await bg.send(
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: { promptId: cap.resp.data.promptId, action: "save" },
			},
			pageSender(host, 5),
		);
	}

	it("is queued where fetching is on and the pack has no icon for the site", async () => {
		meta.set(PREF_ICON_FETCH, true);
		await saveOn("newsite.com");
		expect(await queuedIconFetches(extensionStorage)).toHaveLength(1);
	});

	it("isn't when fetching is off, or the pack has the site", async () => {
		await saveOn("newsite.com");
		meta.set(PREF_ICON_FETCH, true);
		await saveOn("github.com");
		expect(await queuedIconFetches(extensionStorage)).toEqual([]);
	});
});

// Sealed before the write lock, a new login could land after a key change (Rotate secret, Pair
// again) under the key that change replaced, and be set aside as unreadable at the next load.
describe("commit: a new login is sealed inside the write lock", () => {
	it("reads the vault before sealing the login, not after", async () => {
		const order: string[] = [];
		const bg = await loadBackground({
			sessionSeed: { [TEST_VEK_KEY]: "SEED" },
			offscreen: (msg) => {
				if (msg.type === "CRYPTO_DECRYPT_OUTER" || msg.type === "CRYPTO_ENCRYPT")
					order.push(msg.type);
				return commitOffscreen(msg);
			},
		});
		await setAutofillIndex(bg, [LOGIN]);
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "bob", password: "secret" } },
			pageSender("newsite.com", 5),
		);
		order.length = 0;
		await bg.send(
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: { promptId: cap.resp.data.promptId, action: "save" },
			},
			pageSender("newsite.com", 5),
		);
		// The first read brings the index up to date, before the lock.
		expect(order.slice(0, 3)).toEqual([
			"CRYPTO_DECRYPT_OUTER",
			"CRYPTO_DECRYPT_OUTER",
			"CRYPTO_ENCRYPT",
		]);
	});
});

describe("commit: update an existing login (password rotation)", () => {
	it("rotates the password in the index after a single-candidate update", async () => {
		const bg = await unlocked();
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "alice", password: "ROTATED" } },
			pageSender("example.com", 5),
		);
		expect(cap.resp.data.kind).toBe("update-login");
		const promptId = cap.resp.data.promptId;

		// A single-candidate update upgrades the "save" action to an update.
		const res = await bg.send(
			{ type: "CORNER_PROMPT_RESPONSE", payload: { promptId, action: "save" } },
			pageSender("example.com", 5),
		);
		expect(res.resp).toEqual({ ok: true, data: null });
		expect(vaultChanged(bg)).toBe(true);

		const fetched = await bg.send(
			{ type: "AUTOFILL_FETCH", payload: { entryId: "login1" } },
			extensionSender,
		);
		expect(fetched.resp.data.password).toBe("ROTATED");
	});

	it("preserves the existing username when the capture has none (password-change form)", async () => {
		const bg = await unlocked();
		// A change-password form has no username field, so the capture's username is empty.
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "", password: "ROTATED" } },
			pageSender("example.com", 5),
		);
		expect(cap.resp.data.kind).toBe("update-login");

		const res = await bg.send(
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: {
					promptId: cap.resp.data.promptId,
					action: "update",
					chosenEntryId: "login1",
					chosenUsername: "alice",
				},
			},
			pageSender("example.com", 5),
		);
		expect(res.resp).toEqual({ ok: true, data: null });

		// The password rotated, but the saved username is kept, not blanked.
		const fetched = await bg.send(
			{ type: "AUTOFILL_FETCH", payload: { entryId: "login1" } },
			extensionSender,
		);
		expect(fetched.resp.data.password).toBe("ROTATED");
		expect(fetched.resp.data.username).toBe("alice");
	});

	it("drops the old password's breach result (#161)", async () => {
		const written: Record<string, unknown>[] = [];
		const bg = await loadBackground({
			sessionSeed: { [TEST_VEK_KEY]: "SEED" },
			offscreen: (msg) => {
				if (msg.type === "CRYPTO_DECRYPT") {
					return {
						ok: true,
						data: JSON.stringify({
							type: "login",
							name: "Example",
							urls: ["https://example.com"],
							username: "alice",
							password: "pw1",
							breach: { leaked: true, checkedAt: Date.now() },
						}),
					};
				}
				if (msg.type === "CRYPTO_ENCRYPT") written.push(JSON.parse(msg.payload.plaintextJson));
				return commitOffscreen(msg);
			},
		});
		await setAutofillIndex(bg, [LOGIN]);
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "alice", password: "ROTATED" } },
			pageSender("example.com", 5),
		);
		const res = await bg.send(
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: { promptId: cap.resp.data.promptId, action: "update", chosenEntryId: "login1" },
			},
			pageSender("example.com", 5),
		);
		expect(res.resp).toEqual({ ok: true, data: null });
		expect(written).toHaveLength(1);
		expect(written[0]?.password).toBe("ROTATED");
		expect(written[0]).not.toHaveProperty("breach");
	});

	it("keeps the Username of a login filled from its Login ID (docs/custom-fields.md)", async () => {
		const written: Record<string, unknown>[] = [];
		const bg = await loadBackground({
			sessionSeed: { [TEST_VEK_KEY]: "SEED" },
			offscreen: (msg) => {
				if (msg.type === "CRYPTO_DECRYPT") {
					return {
						ok: true,
						data: JSON.stringify({
							type: "login",
							name: "Example",
							urls: ["https://example.com"],
							username: "alice",
							password: "pw1",
							customFields: [{ key: "Mail", value: "a@example.org", type: "login-id" }],
						}),
					};
				}
				if (msg.type === "CRYPTO_ENCRYPT") written.push(JSON.parse(msg.payload.plaintextJson));
				return commitOffscreen(msg);
			},
		});
		await setAutofillIndex(bg, [{ ...LOGIN, username: "a@example.org" }]);
		const cap = await bg.send(
			{
				type: "CORNER_PROMPT_CAPTURE",
				payload: { username: "a@example.org", password: "ROTATED" },
			},
			pageSender("example.com", 5),
		);
		expect(cap.resp.data.kind).toBe("update-login");
		await bg.send(
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: { promptId: cap.resp.data.promptId, action: "update", chosenEntryId: "login1" },
			},
			pageSender("example.com", 5),
		);
		expect(written).toHaveLength(1);
		expect(written[0]).toMatchObject({ username: "alice", password: "ROTATED" });
	});

	it("rejects an explicit update action with no chosenEntryId", async () => {
		const bg = await unlocked();
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "alice", password: "ROTATED" } },
			pageSender("example.com", 5),
		);
		const { resp } = await bg.send(
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: { promptId: cap.resp.data.promptId, action: "update" },
			},
			pageSender("example.com", 5),
		);
		expect(resp).toEqual({ ok: false, error: "update missing chosenEntryId" });
	});

	// A4: a capture on site A must never be written into a login offered only on site B,
	// even if a crafted response names that entry's id. See docs/sec-audit-7726.md (A4).
	it("refuses to update a login whose hostname the capture does not match", async () => {
		const bg = await unlocked();
		// Capture on attacker.com; the only indexed login (login1) is on example.com.
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "mallory", password: "PWNED" } },
			pageSender("attacker.com", 9),
		);
		const promptId = cap.resp.data.promptId;

		const res = await bg.send(
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: { promptId, action: "update", chosenEntryId: "login1" },
			},
			pageSender("attacker.com", 9),
		);
		expect(res.resp.ok).toBe(false);
		expect(res.resp.error).toContain("not offered on this origin");
		expect(vaultChanged(bg)).toBe(false);

		// login1 is untouched: still the original credential, not the captured one.
		const fetched = await bg.send(
			{ type: "AUTOFILL_FETCH", payload: { entryId: "login1" } },
			extensionSender,
		);
		expect(fetched.resp.data.password).toBe("pw1");
	});

	it("refuses to update an exact login pinned to another port of the same host", async () => {
		const bg = await loadBackground({
			sessionSeed: { [TEST_VEK_KEY]: "SEED" },
			offscreen: commitOffscreen,
		});
		await setAutofillIndex(bg, [
			{ ...LOGIN, hostnames: ["nas.local"], ports: ["5000"], subdomainMatch: "exact" },
		]);
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "alice", password: "OTHER" } },
			pageSender("nas.local:9000", 9),
		);
		const res = await bg.send(
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: { promptId: cap.resp.data.promptId, action: "update", chosenEntryId: "login1" },
			},
			pageSender("nas.local:9000", 9),
		);
		expect(res.resp.error).toContain("not offered on this origin");
		expect(vaultChanged(bg)).toBe(false);
	});
});

// Sync writes the vault with no window open, so the index the card was built from can be behind it.
describe("commit: goes by the login in the vault now", () => {
	const ON_DISK = {
		type: "login",
		name: "Example",
		urls: ["https://example.com"],
		username: "alice",
		password: "pw1",
	};
	const PAGE = pageSender("example.com", 5);
	const STASH = "capture.pending.5.example.com";

	/** A vault holding `login` (null for none), with the index still at LOGIN. */
	async function vaultWith(login: object | null, index: object = LOGIN) {
		const written: Record<string, any>[] = [];
		const bg = await loadBackground({
			sessionSeed: { [TEST_VEK_KEY]: "SEED" },
			offscreen: (msg) => {
				const plaintext = JSON.stringify(login);
				if (msg.type === "CRYPTO_DECRYPT_OUTER" && !login) return defaultOffscreen(msg);
				if (msg.type === "CRYPTO_DECRYPT") return { ok: true, data: plaintext };
				if (msg.type === "CRYPTO_DECRYPT_INDEX") {
					const entries = msg.payload.entries as { id: string }[];
					return { ok: true, data: entries.map(({ id }) => ({ id, plaintext })) };
				}
				if (msg.type === "CRYPTO_ENCRYPT") written.push(JSON.parse(msg.payload.plaintextJson));
				return commitOffscreen(msg);
			},
		});
		await setAutofillIndex(bg, [index]);
		return { bg, written };
	}
	const capture = async (bg: BackgroundHarness, payload: object = {}) =>
		(
			await bg.send(
				{
					type: "CORNER_PROMPT_CAPTURE",
					payload: { username: "alice", password: "ROTATED", ...payload },
				},
				PAGE,
			)
		).resp.data;
	const answer = async (bg: BackgroundHarness, payload: object) =>
		(await bg.send({ type: "CORNER_PROMPT_RESPONSE", payload }, PAGE)).resp;
	const UPDATE = { action: "update", chosenEntryId: "login1", chosenUsername: "alice" };

	it("updates one renamed and given another password meanwhile, which goes into the history", async () => {
		const { bg, written } = await vaultWith({ ...ON_DISK, name: "Renamed", password: "phone-pw" });
		const { promptId } = await capture(bg);
		expect(await answer(bg, { promptId, ...UPDATE })).toEqual({ ok: true, data: null });
		expect(written).toHaveLength(1);
		expect(written[0]).toMatchObject({ name: "Renamed", password: "ROTATED" });
		expect(written[0]?.passwordChangelog).toMatchObject([{ value: "phone-pw" }]);
	});

	it.each([
		["archived", { archivedAt: 1 }],
		["moved to another site", { urls: ["https://other.test"] }],
		["another account's", { username: "carol" }],
	])("leaves one that is %s alone, and keeps the password for Save as new", async (_, change) => {
		const { bg, written } = await vaultWith({ ...ON_DISK, ...change });
		const { promptId } = await capture(bg);
		expect((await answer(bg, { promptId, ...UPDATE })).ok).toBe(false);
		expect(written).toEqual([]);
		expect(bg.state.session[STASH]).toMatchObject({ promptId, password: "ROTATED" });

		expect((await answer(bg, { promptId, action: "save-new" })).ok).toBe(true);
		expect(written).toHaveLength(1);
		expect(written[0]).toMatchObject({ username: "alice", password: "ROTATED" });
		expect(bg.state.session[STASH]).toBeUndefined();
	});

	it("leaves another account's alone on a password-change form, which names none", async () => {
		const { bg, written } = await vaultWith({ ...ON_DISK, username: "carol" });
		const { promptId } = await capture(bg, { username: "" });
		expect((await answer(bg, { promptId, ...UPDATE })).ok).toBe(false);
		expect(written).toEqual([]);
	});

	it("names a login saved with its suggested password before the username was typed", async () => {
		const saved = { username: "", password: "GENERATED" };
		const { bg, written } = await vaultWith({ ...ON_DISK, ...saved }, { ...LOGIN, ...saved });
		const { promptId } = await capture(bg, { ...saved, username: "alice", generated: true });
		expect((await answer(bg, { promptId, ...UPDATE, chosenUsername: "" })).ok).toBe(true);
		expect(written).toMatchObject([{ username: "alice", password: "GENERATED" }]);
	});

	it("saves the password as a new login when the one picked is gone", async () => {
		const { bg, written } = await vaultWith(null);
		const { promptId } = await capture(bg);
		expect(await answer(bg, { promptId, ...UPDATE })).toEqual({ ok: true, data: null });
		expect(written).toMatchObject([{ username: "alice", password: "ROTATED" }]);
	});

	it("writes nothing when the vault has the password, which autofill then has too", async () => {
		const { bg, written } = await vaultWith({ ...ON_DISK, password: "ROTATED" });
		const { promptId } = await capture(bg);
		expect(await answer(bg, { promptId, ...UPDATE })).toEqual({ ok: true, data: null });
		expect(written).toEqual([]);
		expect(bg.state.offscreenCalls.some((m) => m.type === "CRYPTO_ENCRYPT_OUTER")).toBe(false);
		const fetched = await bg.send(
			{ type: "AUTOFILL_FETCH", payload: { entryId: "login1" } },
			extensionSender,
		);
		expect(fetched.resp.data.password).toBe("ROTATED");
		// And the next sign-in isn't asked about.
		expect(await capture(bg)).toBeNull();
	});

	it("saves a card answered twice once, even when the answers cross", async () => {
		const { bg, written } = await vaultWith(ON_DISK);
		const { promptId } = await capture(bg);
		const reply = { promptId, action: "save-new" };
		const both = await Promise.all([answer(bg, reply), answer(bg, reply)]);
		expect(both.map((r) => r.ok)).toEqual([true, true]);
		expect((await answer(bg, reply)).ok).toBe(true);
		expect(written).toHaveLength(1);
	});

	it("never says a prompt it doesn't know was saved", async () => {
		const { bg, written } = await vaultWith(ON_DISK);
		await capture(bg);
		expect((await answer(bg, { promptId: "unknown", action: "save" })).ok).toBe(false);
		expect(written).toEqual([]);
		// Nor does it cost the sign-in that is parked.
		expect(bg.state.session[STASH]).toBeDefined();
	});

	it("after an unlock, says an update failed and offers the password in its tab again", async () => {
		const { bg, written } = await vaultWith({ ...ON_DISK, username: "carol" });
		const { promptId } = await capture(bg);
		bg.state.session["cornerPrompt.handoff"] = {
			capture: bg.state.session[STASH],
			vaultId: TEST_ACTIVE_VAULT,
			entryId: "login1",
			shownUsername: "alice",
		};
		bg.state.tabMessages.length = 0;
		expect((await bg.send({ type: "CORNER_FLUSH_HANDOFF" })).resp.ok).toBe(false);
		expect(written).toEqual([]);
		expect(bg.state.broadcasts).toContainEqual({
			type: "CORNER_SAVED",
			payload: { kind: "not-updated", hostname: "example.com" },
		});
		// The tab may be on another site by now, so it is told to ask and nothing more.
		expect(bg.state.tabMessages).toEqual([
			{ tabId: 5, message: { type: "CORNER_PROMPT_REOFFER" }, options: { frameId: 0 } },
		]);
		const { resp } = await bg.send({ type: "CORNER_PROMPT_QUERY" }, PAGE);
		expect(resp.data).toMatchObject({ kind: "save-login", promptId, password: "ROTATED" });
	});
});

describe("commit: Save as new on the update card", () => {
	it("adds a second login instead of rotating the single candidate", async () => {
		const bg = await unlocked();
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "alice", password: "SECOND" } },
			pageSender("example.com", 5),
		);
		expect(cap.resp.data.kind).toBe("update-login");
		expect(cap.resp.data.candidates).toHaveLength(1);

		const res = await bg.send(
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: { promptId: cap.resp.data.promptId, action: "save-new" },
			},
			pageSender("example.com", 5),
		);
		expect(res.resp).toEqual({ ok: true, data: null });
		expect(bg.state.session["capture.pending.5.example.com"]).toBeUndefined();

		const find = await bg.send(
			{ type: "AUTOFILL_FIND", payload: { hostname: "example.com", hasLogin: true } },
			extensionSender,
		);
		expect(find.resp.data.logins.map((l: any) => l.secondary)).toEqual(["alice", "alice"]);
		const fetched = await bg.send(
			{ type: "AUTOFILL_FETCH", payload: { entryId: "login1" } },
			extensionSender,
		);
		expect(fetched.resp.data.username).toBe("alice");
		expect(fetched.resp.data.password).toBe("pw1");
	});
});

describe("commit: another account on the site (#334)", () => {
	it("is saved new, with the site's login offered to update instead, and leaves it alone", async () => {
		const bg = await unlocked();
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "bob", password: "SECOND" } },
			pageSender("example.com", 5),
		);
		expect(cap.resp.data.kind).toBe("save-login");
		expect(cap.resp.data.others).toEqual([
			{ id: "login1", name: expect.any(String), username: "alice" },
		]);

		await bg.send(
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: { promptId: cap.resp.data.promptId, action: "save" },
			},
			pageSender("example.com", 5),
		);
		const find = await bg.send(
			{ type: "AUTOFILL_FIND", payload: { hostname: "example.com", hasLogin: true } },
			extensionSender,
		);
		expect(find.resp.data.logins.map((l: any) => l.secondary).sort()).toEqual(["alice", "bob"]);
		const fetched = await bg.send(
			{ type: "AUTOFILL_FETCH", payload: { entryId: "login1" } },
			extensionSender,
		);
		expect(fetched.resp.data.password).toBe("pw1");
	});
});

describe("commit: the save card's menu, with a username typed on the card", () => {
	async function capture(bg: BackgroundHarness): Promise<string> {
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "John", password: "SECOND" } },
			pageSender("example.com", 5),
		);
		expect(cap.resp.data.kind).toBe("save-login");
		return cap.resp.data.promptId;
	}
	const logins = async (bg: BackgroundHarness) =>
		(
			await bg.send(
				{ type: "AUTOFILL_FIND", payload: { hostname: "example.com", hasLogin: true } },
				extensionSender,
			)
		).resp.data.logins.map((l: any) => l.secondary);

	it("updates the login picked under that username", async () => {
		const bg = await unlocked();
		const promptId = await capture(bg);
		await bg.send(
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: { promptId, action: "update", chosenEntryId: "login1", editedUsername: "alice" },
			},
			pageSender("example.com", 5),
		);
		expect(await logins(bg)).toEqual(["alice"]);
		const fetched = await bg.send(
			{ type: "AUTOFILL_FETCH", payload: { entryId: "login1" } },
			extensionSender,
		);
		expect(fetched.resp.data.password).toBe("SECOND");
	});

	it("saves Save as new under that username", async () => {
		const bg = await unlocked();
		const promptId = await capture(bg);
		await bg.send(
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: { promptId, action: "save-new", editedUsername: "john@example.com" },
			},
			pageSender("example.com", 5),
		);
		expect((await logins(bg)).sort()).toEqual(["alice", "john@example.com"]);
	});
});

describe("commit: a signup capture is always a new login", () => {
	it("saves a new login on a signup even when a matching login already exists", async () => {
		const bg = await unlocked();
		// Signup capture (newLogin) on example.com, where login1 (alice) is already saved.
		const cap = await bg.send(
			{
				type: "CORNER_PROMPT_CAPTURE",
				payload: { username: "", password: "GENERATED", newLogin: true },
			},
			pageSender("example.com", 5),
		);
		// The card offers to SAVE a new login, not update the existing one.
		expect(cap.resp.data.kind).toBe("save-login");

		const res = await bg.send(
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: { promptId: cap.resp.data.promptId, action: "save" },
			},
			pageSender("example.com", 5),
		);
		expect(res.resp).toEqual({ ok: true, data: null });

		// Two logins now on example.com: the original plus the new one.
		const find = await bg.send(
			{ type: "AUTOFILL_FIND", payload: { hostname: "example.com", hasLogin: true } },
			extensionSender,
		);
		expect(find.resp.data.logins).toHaveLength(2);
		// The original login is untouched (not rotated).
		const fetched = await bg.send(
			{ type: "AUTOFILL_FETCH", payload: { entryId: "login1" } },
			extensionSender,
		);
		expect(fetched.resp.data.password).toBe("pw1");
	});
});

describe("commit: CORNER_FLUSH_HANDOFF after unlock", () => {
	it("commits a parked save handoff and reports success", async () => {
		const bg = await loadBackground({
			sessionSeed: {
				[TEST_VEK_KEY]: "SEED",
				"cornerPrompt.handoff": {
					vaultId: TEST_ACTIVE_VAULT,
					capture: {
						promptId: "p1",
						etld1: "newsite.com",
						hostname: "newsite.com",
						origin: "https://newsite.com",
						username: "bob",
						password: "secret",
						capturedAt: 0,
					},
				},
			},
			offscreen: commitOffscreen,
		});
		await setAutofillIndex(bg, [LOGIN]);

		const { resp } = await bg.send({ type: "CORNER_FLUSH_HANDOFF" });
		expect(resp).toEqual({ ok: true, data: true });
		expect(vaultChanged(bg)).toBe(true);
		expect(bg.state.session["cornerPrompt.handoff"]).toBeUndefined();

		const find = await bg.send(
			{ type: "AUTOFILL_FIND", payload: { hostname: "newsite.com", hasLogin: true } },
			extensionSender,
		);
		expect(find.resp.data.logins.map((l: any) => l.secondary)).toContain("bob");
	});

	it("leaves the handoff parked for its own vault when another one is unlocked", async () => {
		const handoff = {
			vaultId: "v2",
			capture: {
				promptId: "p1",
				etld1: "newsite.com",
				tabId: 5,
				hostname: "newsite.com",
				origin: "https://newsite.com",
				username: "bob",
				password: "secret",
				capturedAt: 0,
			},
		};
		const bg = await loadBackground({
			sessionSeed: { [TEST_VEK_KEY]: "SEED", "cornerPrompt.handoff": handoff },
			offscreen: commitOffscreen,
		});
		expect((await bg.send({ type: "CORNER_FLUSH_HANDOFF" })).resp).toEqual({
			ok: false,
			error: "vault still locked",
		});
		expect(bg.state.session["cornerPrompt.handoff"]).toEqual(handoff);
		expect(vaultChanged(bg)).toBe(false);
	});
});

// Background writes must record which version they supersede, under their own writer key, or a
// conflicting version elsewhere is pruned as if it had been seen. See docs/sync-conflicts.md.
describe("commit: background writes record history", () => {
	const seed = { wall: 1, counter: 0, node: "seed" };
	const SHOWN = {
		id: "login1",
		ciphertext: "c",
		iv: "i",
		wrappedDek: "w",
		dekIv: "d",
		hlc: seed,
		vv: { seed },
	};
	const other = { wall: 1, counter: 0, node: "other" };
	const SIBLING = { ...SHOWN, ciphertext: "s", hlc: other, vv: { other } };

	async function withConflict(): Promise<{
		bg: BackgroundHarness;
		written: string[];
		sealed: string[];
	}> {
		const written: string[] = [];
		const sealed: string[] = [];
		const bg = await loadBackground({
			sessionSeed: { [TEST_VEK_KEY]: "SEED" },
			offscreen: (msg) => {
				if (msg.type === "CRYPTO_DECRYPT_OUTER") {
					return {
						ok: true,
						data: JSON.stringify({ entries: [SHOWN], tombstones: [], conflicts: [SIBLING] }),
					};
				}
				if (msg.type === "CRYPTO_ENCRYPT_OUTER") written.push(msg.payload.plaintext);
				if (msg.type === "CRYPTO_ENCRYPT") sealed.push(msg.payload.plaintextJson);
				return commitOffscreen(msg);
			},
		});
		await setAutofillIndex(bg, [LOGIN]);
		return { bg, written, sealed };
	}

	it("a corner-prompt update supersedes the displayed version only", async () => {
		const { bg, written } = await withConflict();
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "alice", password: "ROTATED" } },
			pageSender("example.com", 5),
		);
		await bg.send(
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: { promptId: cap.resp.data.promptId, action: "update", chosenEntryId: "login1" },
			},
			pageSender("example.com", 5),
		);
		const payload = JSON.parse(written[written.length - 1] as string);
		const env = payload.entries.find((e: { id: string }) => e.id === "login1");
		expect(env.hlc.node).toMatch(/#bg$/);
		expect(env.vv).toEqual({ seed, [env.hlc.node]: env.hlc });
		expect(payload.conflicts).toEqual([SIBLING]);
	});

	it("a new corner-prompt login gets its own vv", async () => {
		const { bg, written } = await withConflict();
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "bob", password: "secret" } },
			pageSender("newsite.com", 5),
		);
		await bg.send(
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: { promptId: cap.resp.data.promptId, action: "save" },
			},
			pageSender("newsite.com", 5),
		);
		const payload = JSON.parse(written[written.length - 1] as string);
		const env = payload.entries.find((e: { id: string }) => e.id !== "login1");
		expect(env.hlc.node).toMatch(/#bg$/);
		expect(env.vv).toEqual({ [env.hlc.node]: env.hlc });
		expect(payload.conflicts).toEqual([SIBLING]);
	});

	// Part stamps (docs/sync-conflicts.md, Phase B): the update changes only the credential, so
	// only that part takes the new stamp; the rest keep the replaced version's.
	it("a corner-prompt update stamps the credential part against the version it replaced", async () => {
		const { bg, written, sealed } = await withConflict();
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "alice", password: "ROTATED" } },
			pageSender("example.com", 5),
		);
		await bg.send(
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: { promptId: cap.resp.data.promptId, action: "update", chosenEntryId: "login1" },
			},
			pageSender("example.com", 5),
		);
		const env = JSON.parse(written[written.length - 1] as string).entries.find(
			(e: { id: string }) => e.id === "login1",
		);
		const plaintext = JSON.parse(sealed[sealed.length - 1] as string);
		expect(plaintext.partStampsAt).toEqual(env.hlc);
		expect(effectivePartStamps(plaintext, env).parts.credential).toEqual(env.hlc);
		expect(effectivePartStamps(plaintext, env).parts.name).toEqual(seed);
	});

	// The same rule as an edit in the app: the password it replaces goes into the history, so a
	// change the site didn't accept can be undone.
	it("a corner-prompt update keeps the replaced password in the history", async () => {
		const { bg, written, sealed } = await withConflict();
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "alice", password: "ROTATED" } },
			pageSender("example.com", 5),
		);
		await bg.send(
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: { promptId: cap.resp.data.promptId, action: "update", chosenEntryId: "login1" },
			},
			pageSender("example.com", 5),
		);
		const env = JSON.parse(written[written.length - 1] as string).entries.find(
			(e: { id: string }) => e.id === "login1",
		);
		const plaintext = JSON.parse(sealed[sealed.length - 1] as string);
		expect(plaintext.password).toBe("ROTATED");
		expect(plaintext.passwordChangelog).toEqual([{ value: "pw1", changedAt: env.hlc.wall }]);
		expect(plaintext.updatedAt).toBe(env.hlc.wall);
	});

	it("a new corner-prompt login stamps every part at its own stamp", async () => {
		const { bg, written, sealed } = await withConflict();
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "bob", password: "secret" } },
			pageSender("newsite.com", 5),
		);
		await bg.send(
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: { promptId: cap.resp.data.promptId, action: "save" },
			},
			pageSender("newsite.com", 5),
		);
		const env = JSON.parse(written[written.length - 1] as string).entries.find(
			(e: { id: string }) => e.id !== "login1",
		);
		const plaintext = JSON.parse(sealed[sealed.length - 1] as string);
		expect(plaintext.partStampsAt).toEqual(env.hlc);
		expect(effectivePartStamps(plaintext, env).parts.credential).toEqual(env.hlc);
	});
});

// Karen's report: two Proton logins, the family one changed on Proton's password page (no
// username field). The family login kept its old, breached password and the other one changed.
describe("commit: two logins on one site, no username in the capture", () => {
	const ORG = {
		type: "login",
		id: "org",
		hostnames: ["account.proton.me"],
		name: "Proton",
		username: "org@proton.me",
		password: "org-pw",
	};
	const FAMILY = { ...ORG, id: "family", username: "family@proton.me", password: "old-family-pw" };

	async function twoLogins(seed: Record<string, unknown> = {}): Promise<BackgroundHarness> {
		const sealed = [ORG, FAMILY].map(({ id, username, password }) => ({
			id,
			ciphertext: JSON.stringify({
				type: "login",
				name: "Proton",
				urls: ["https://account.proton.me"],
				username,
				password,
			}),
			iv: "i",
			wrappedDek: "w",
			dekIv: "d",
			hlc: { wall: 1, counter: 0, node: "seed" },
		}));
		const bg = await loadBackground({
			sessionSeed: { [TEST_VEK_KEY]: "SEED", ...seed },
			offscreen: (msg) => {
				if (msg.type === "CRYPTO_DECRYPT_OUTER") {
					return { ok: true, data: JSON.stringify({ entries: sealed, tombstones: [] }) };
				}
				if (msg.type === "CRYPTO_DECRYPT") return { ok: true, data: msg.payload.ciphertext };
				return commitOffscreen(msg);
			},
		});
		await setAutofillIndex(bg, [ORG, FAMILY]);
		return bg;
	}

	async function password(bg: BackgroundHarness, entryId: string): Promise<string> {
		const fetched = await bg.send(
			{ type: "AUTOFILL_FETCH", payload: { entryId } },
			extensionSender,
		);
		return fetched.resp.data.password;
	}

	it("offers both logins and prefers neither", async () => {
		const bg = await twoLogins();
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "", password: "new-family-pw" } },
			pageSender("account.proton.me", 5),
		);
		expect(cap.resp.data.kind).toBe("update-login");
		expect(cap.resp.data.candidates.map((c: { id: string }) => c.id).sort()).toEqual([
			"family",
			"org",
		]);
	});

	it("updates only the login that was picked", async () => {
		const bg = await twoLogins();
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "", password: "new-family-pw" } },
			pageSender("account.proton.me", 5),
		);
		await bg.send(
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: {
					promptId: cap.resp.data.promptId,
					action: "update",
					chosenEntryId: "family",
					chosenUsername: "family@proton.me",
				},
			},
			pageSender("account.proton.me", 5),
		);
		expect(await password(bg, "family")).toBe("new-family-pw");
		expect(await password(bg, "org")).toBe("org-pw");
	});

	it("after an unlock, does not guess which login an unpicked update was for", async () => {
		const bg = await twoLogins({
			"cornerPrompt.handoff": {
				intent: "save",
				capture: {
					promptId: "p1",
					etld1: "proton.me",
					hostname: "account.proton.me",
					origin: "https://account.proton.me",
					username: "",
					password: "new-family-pw",
					capturedAt: 0,
				},
			},
		});
		await bg.send({ type: "CORNER_FLUSH_HANDOFF" });
		expect(await password(bg, "org")).toBe("org-pw");
		expect(await password(bg, "family")).toBe("old-family-pw");
	});
});
