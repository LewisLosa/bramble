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
	revision: { wall: 1, counter: 0, node: "seed" },
	credentialAt: { wall: 1, counter: 0, node: "seed" },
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
		expect(order.slice(0, 2)).toEqual(["CRYPTO_DECRYPT_OUTER", "CRYPTO_ENCRYPT"]);
	});
});

describe("commit: update an existing login (password rotation)", () => {
	it.each(["lock", "replacement"])(
		"an in-flight first unlocked offer cannot restore a stash over a %s",
		async (kind) => {
			const bg = await loadBackground({
				sessionSeed: { [TEST_VEK_KEY]: "SEED", "vault.activeId": undefined },
				offscreen: commitOffscreen,
			});
			const sender = pageSender("example.com", 5);
			const stash = "capture.pending.5.example.com";
			const capture = (password: string) =>
				bg.send(
					{ type: "CORNER_PROMPT_CAPTURE", payload: { username: LOGIN.username, password } },
					sender,
				);
			const first = await capture("ROTATED");
			await bg.chrome.storage.session.set({ "vault.activeId": TEST_ACTIVE_VAULT });
			await setAutofillIndex(bg, [LOGIN]);
			let entered!: () => void;
			let release!: () => void;
			const pending = new Promise<void>((resolve) => {
				entered = resolve;
			});
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const session = bg.chrome.storage.session;
			const set = session.set.getMockImplementation();
			session.set.mockImplementationOnce(async (values: Record<string, unknown>) => {
				entered();
				await gate;
				await set(values);
			});
			const query = bg.send({ type: "CORNER_PROMPT_QUERY" }, sender);
			await pending;
			if (kind === "lock") {
				await bg.send({ type: "CRYPTO_LOCK" });
				release();
				expect((await query).resp.data === null).toBe(true);
				expect(stash in bg.state.session).toBe(false);
			} else {
				const replacement = capture("OTHER");
				release();
				await query;
				const next = (await replacement).resp.data;
				await bg.send(
					{
						type: "CORNER_PROMPT_RESPONSE",
						payload: {
							promptId: first.resp.data.promptId,
							chosenEntryId: LOGIN.id,
							action: "update",
						},
					},
					sender,
				);
				const active = (await bg.send({ type: "CORNER_PROMPT_QUERY" }, sender)).resp.data;
				expect(active?.promptId === next.promptId).toBe(true);
			}
			expect(vaultChanged(bg)).toBe(false);
		},
	);
	it("can resolve a genuinely locked card on unlock before there has been any unlocked offer", async () => {
		const bg = await loadBackground({
			sessionSeed: { [TEST_VEK_KEY]: "SEED", "vault.activeId": undefined },
			offscreen: commitOffscreen,
		});
		const sender = pageSender("example.com", 5);
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: LOGIN.username, password: "ROTATED" } },
			sender,
		);
		await bg.chrome.storage.session.set({ "vault.activeId": TEST_ACTIVE_VAULT });
		await setAutofillIndex(bg, [LOGIN]);
		const { resp } = await bg.send(
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: { promptId: cap.resp.data.promptId, action: "save-unlock-first" },
			},
			sender,
		);
		expect(resp.ok).toBe(true);
		expect(vaultChanged(bg)).toBe(true);
	});
	it("only the first unlocked offer on a reloaded page can authorize an update", async () => {
		const moved = { wall: 2, counter: 0, node: "view" };
		let changed = false;
		const bg = await loadBackground({
			sessionSeed: { [TEST_VEK_KEY]: "SEED", "vault.activeId": undefined },
			offscreen: (msg) => {
				const res = commitOffscreen(msg);
				if (changed && msg.type === "CRYPTO_DECRYPT_OUTER") {
					const payload = JSON.parse(res.data as string);
					payload.entries[0].hlc = moved;
					return { ok: true, data: JSON.stringify(payload) };
				}
				if (changed && msg.type === "CRYPTO_DECRYPT")
					return {
						ok: true,
						data: JSON.stringify({ ...JSON.parse(res.data as string), password: "different" }),
					};
				return res;
			},
		});
		const sender = pageSender("example.com", 5);
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: LOGIN.username, password: "ROTATED" } },
			sender,
		);
		expect(cap.resp.data.locked).toBe(true);
		await bg.chrome.storage.session.set({ "vault.activeId": TEST_ACTIVE_VAULT });
		await setAutofillIndex(bg, [LOGIN]);
		const offer = await bg.send({ type: "CORNER_PROMPT_QUERY" }, sender);
		expect(offer.resp.data.kind).toBe("update-login");
		expect(offer.resp.data.locked).toBe(false);
		changed = true;
		await setAutofillIndex(bg, [{ ...LOGIN, password: "different", revision: moved }]);
		await bg.send({ type: "CORNER_PROMPT_QUERY" }, sender);
		const write = vi.spyOn(extensionStorage, "writeVaultBlob");
		const { resp } = await bg.send(
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: { promptId: offer.resp.data.promptId, chosenEntryId: LOGIN.id, action: "update" },
			},
			sender,
		);
		expect(resp.ok).toBe(false);
		expect(write).not.toHaveBeenCalled();
		expect(vaultChanged(bg)).toBe(false);
		write.mockRestore();
	});
	it("won't apply a locked capture directly as an update without an unlocked offer", async () => {
		const bg = await loadBackground({
			sessionSeed: { [TEST_VEK_KEY]: "SEED", "vault.activeId": undefined },
			offscreen: commitOffscreen,
		});
		const sender = pageSender("example.com", 5);
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: LOGIN.username, password: "ROTATED" } },
			sender,
		);
		await bg.chrome.storage.session.set({ "vault.activeId": TEST_ACTIVE_VAULT });
		await setAutofillIndex(bg, [LOGIN]);
		const { resp } = await bg.send(
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: { promptId: cap.resp.data.promptId, chosenEntryId: LOGIN.id, action: "update" },
			},
			sender,
		);
		expect(resp.ok).toBe(false);
		expect(vaultChanged(bg)).toBe(false);
	});
	it("a password prompt from before a passkey attach still updates, as passkeys are outside the credential", async () => {
		let payload: string | undefined;
		let sealed: string | undefined;
		let writes = 0;
		const bg = await loadBackground({
			sessionSeed: { [TEST_VEK_KEY]: "SEED" },
			offscreen: (msg) => {
				if (msg.type === "CRYPTO_DECRYPT_OUTER" && payload) return { ok: true, data: payload };
				if (msg.type === "CRYPTO_DECRYPT" && sealed) return { ok: true, data: sealed };
				if (msg.type === "CRYPTO_ENCRYPT") sealed = msg.payload.plaintextJson;
				if (msg.type === "CRYPTO_ENCRYPT_OUTER") {
					payload = msg.payload.plaintext;
					writes++;
				}
				return commitOffscreen(msg);
			},
		});
		await setAutofillIndex(bg, [LOGIN]);
		const sender = pageSender("example.com", 5);
		const capture = async () => {
			const { resp } = await bg.send(
				{
					type: "CORNER_PROMPT_CAPTURE",
					payload: { username: LOGIN.username, password: "ROTATED" },
				},
				sender,
			);
			expect(resp.data.kind).toBe("update-login");
			return resp.data.promptId as string;
		};
		const update = async (promptId: string) =>
			(
				await bg.send(
					{
						type: "CORNER_PROMPT_RESPONSE",
						payload: { promptId, chosenEntryId: LOGIN.id, action: "update" },
					},
					sender,
				)
			).resp.ok;
		const older = await capture();
		// loadBackground resets modules; use that background's live session and index.
		const { savePlacement } = await import("./passkey-store");
		await savePlacement({
			kind: "attach",
			entryId: LOGIN.id,
			passkey: { credentialId: "cred-1", rpId: "example.com" } as never,
		});
		expect(await update(older)).toBe(true);
		expect(writes).toBe(2);
		const result = JSON.parse(sealed!);
		expect(result.password === "ROTATED" && result.passkeys.length === 1).toBe(true);
	});
	it.each([
		"same",
		"different",
		"same stamp different account",
		"same stamp different password",
		"different site",
		"renamed",
		"archived",
		"missing",
		"conflict",
	])(
		"an outstanding update can't restamp or overwrite a login after another save: %s",
		async (kind) => {
			const moved = { wall: 2, counter: 0, node: "view" };
			const changed = kind === "same" ? "ROTATED" : "elsewhere";
			const write = vi.spyOn(extensionStorage, "writeVaultBlob");
			let accepted = false;
			const bg = await loadBackground({
				sessionSeed: { [TEST_VEK_KEY]: "SEED" },
				offscreen: (msg) => {
					if (accepted && msg.type === "CRYPTO_DECRYPT_OUTER") {
						const payload = JSON.parse(commitOffscreen(msg).data as string);
						const existing = payload.entries[0];
						if (kind === "missing") payload.entries = [];
						else if (kind === "conflict") payload.conflicts = [{ ...existing, hlc: moved }];
						else if (
							!kind.startsWith("same stamp") &&
							kind !== "different site" &&
							kind !== "archived" &&
							kind !== "renamed"
						)
							existing.hlc = moved;
						return { ok: true, data: JSON.stringify(payload) };
					}
					if (accepted && msg.type === "CRYPTO_DECRYPT") {
						const existing = JSON.parse(commitOffscreen(msg).data as string);
						if (kind === "different site") existing.urls = ["https://other.test"];
						else if (kind === "archived") existing.archivedAt = 1;
						else if (kind === "renamed") existing.name = "Renamed";
						else if (kind === "same stamp different account") existing.username = "other";
						else existing.password = changed;
						return { ok: true, data: JSON.stringify(existing) };
					}
					return commitOffscreen(msg);
				},
			});
			await setAutofillIndex(bg, [LOGIN]);
			const sender = pageSender("example.com", 5);
			const cap = await bg.send(
				{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "alice", password: "ROTATED" } },
				sender,
			);
			accepted = true;
			if (["same", "different"].includes(kind))
				await setAutofillIndex(bg, [{ ...LOGIN, password: changed, revision: moved }]);
			const { resp } = await bg.send(
				{
					type: "CORNER_PROMPT_RESPONSE",
					payload: { promptId: cap.resp.data.promptId, action: "update", chosenEntryId: "login1" },
				},
				sender,
			);
			expect(write).not.toHaveBeenCalled();
			expect(vaultChanged(bg)).toBe(false);
			expect(resp.ok).toBe(kind === "same");
			write.mockRestore();
		},
	);
	it.each(["icon", "tags", "riskAccepted", "totp"])(
		"an outstanding update survives a restamp that leaves the credential alone: %s",
		async (kind) => {
			const moved = { wall: 2, counter: 0, node: "view" };
			const offered = { ...LOGIN, credentialAt: LOGIN.revision };
			const restamp = {
				icon: { icon: { kind: "builtin", id: "x" } },
				tags: { tags: ["work"] },
				riskAccepted: { riskAccepted: [{ kind: "weak", fingerprint: "f", at: 1 }] },
				totp: { totp: "JBSWY3DPEHPK3PXP" },
			}[kind];
			let restamped = false;
			const bg = await loadBackground({
				sessionSeed: { [TEST_VEK_KEY]: "SEED" },
				offscreen: (msg) => {
					const res = commitOffscreen(msg);
					if (restamped && msg.type === "CRYPTO_DECRYPT_OUTER") {
						const payload = JSON.parse(res.data as string);
						payload.entries[0] = {
							...payload.entries[0],
							hlc: moved,
							vv: { view: moved, seed: LOGIN.revision },
						};
						return { ok: true, data: JSON.stringify(payload) };
					}
					if (restamped && msg.type === "CRYPTO_DECRYPT")
						return {
							ok: true,
							data: JSON.stringify({
								...JSON.parse(res.data as string),
								...restamp,
								partStampsAt: moved,
								partStamps: { credential: kind === "totp" ? moved : LOGIN.revision },
							}),
						};
					return res;
				},
			});
			await setAutofillIndex(bg, [offered]);
			const sender = pageSender("example.com", 5);
			const cap = await bg.send(
				{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "alice", password: "ROTATED" } },
				sender,
			);
			restamped = true;
			await setAutofillIndex(bg, [{ ...offered, revision: moved }]);
			const { resp } = await bg.send(
				{
					type: "CORNER_PROMPT_RESPONSE",
					payload: { promptId: cap.resp.data.promptId, action: "update", chosenEntryId: "login1" },
				},
				sender,
			);
			expect(resp.ok).toBe(kind !== "totp");
			expect(vaultChanged(bg)).toBe(kind !== "totp");
		},
	);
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
				payload: { promptId: cap.resp.data.promptId, action: "update", chosenEntryId: "login1" },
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
	it.each(["different", "same"])(
		"reports a refusal only if the captured password differs from disk (%s)",
		async (kind) => {
			const bg = await unlocked();
			// No username: dedupe routes through update even when disk has the password already.
			const password = kind === "same" ? LOGIN.password : "ROTATED";
			await bg.send(
				{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "", password } },
				pageSender("example.com", 5),
			);
			const stash = "capture.pending.5.example.com";
			bg.state.session["cornerPrompt.handoff"] = {
				intent: "save",
				capture: bg.state.session[stash],
			};
			await setAutofillIndex(bg, [
				{ ...LOGIN, revision: { ...LOGIN.revision, wall: 2 }, password: "changed" },
			]);
			bg.chrome.i18n = { getMessage: (key: string) => `translated:${key}` };
			// The shell snapshots the browser API at import, after loadBackground installs it.
			const { extensionShell } = await import("../shell");
			const notices: unknown[] = [];
			extensionShell.onCornerSaved?.((info) => notices.push(info));
			const { resp } = await bg.send({ type: "CORNER_FLUSH_HANDOFF" });
			expect(resp.ok).toBe(kind === "same");
			expect(bg.state.broadcasts).toEqual(kind === "same" ? [] : [{ type: "CORNER_NOT_UPDATED" }]);
			for (const event of bg.state.broadcasts) await bg.send(event, extensionSender);
			expect(notices).toEqual(kind === "same" ? [] : [{ kind: "not-updated" }]);
			expect(bg.state.session[stash]).toBeUndefined();
			expect(bg.state.session["cornerPrompt.handoff"]).toBeUndefined();
		},
	);

	it("commits a parked save handoff and reports success", async () => {
		const bg = await loadBackground({
			sessionSeed: {
				[TEST_VEK_KEY]: "SEED",
				"cornerPrompt.handoff": {
					intent: "save",
					capture: {
						promptId: "p1",
						etld1: "newsite.com",
						hostname: "newsite.com",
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

	it("reports a failed new login as not saved, not as not updated", async () => {
		const bg = await loadBackground({
			sessionSeed: {
				[TEST_VEK_KEY]: "SEED",
				"cornerPrompt.handoff": {
					intent: "save",
					capture: {
						promptId: "p1",
						etld1: "newsite.com",
						hostname: "newsite.com",
						username: "bob",
						password: "secret",
						capturedAt: 0,
					},
				},
			},
			offscreen: (msg) =>
				msg.type === "CRYPTO_ENCRYPT" ? { ok: false, error: "boom" } : commitOffscreen(msg),
		});
		await setAutofillIndex(bg, [LOGIN]);
		const { extensionShell } = await import("../shell");
		const notices: unknown[] = [];
		extensionShell.onCornerSaved?.((info) => notices.push(info));
		const { resp } = await bg.send({ type: "CORNER_FLUSH_HANDOFF" });
		expect(resp).toEqual({ ok: false, error: "login not saved" });
		expect(bg.state.broadcasts).toEqual([{ type: "CORNER_NOT_SAVED" }]);
		for (const event of bg.state.broadcasts) await bg.send(event, extensionSender);
		expect(notices).toEqual([{ kind: "not-saved" }]);
	});

	// The popup fires the flush the instant its unwrap resolves, but the background mirrors the
	// active vault id from a storage event that can still be in flight, so the first flush can
	// see a "locked" vault. It must park the handoff (not consume it) and commit once the id
	// lands — previously the handoff was cleared first, losing the capture outright.
	it("parks the handoff when the unlock isn't visible yet, then commits it", async () => {
		const bg = await loadBackground({
			// VEK cached, but the active-vault id hasn't been mirrored yet: reads as locked.
			sessionSeed: {
				[TEST_VEK_KEY]: "SEED",
				"vault.activeId": undefined,
				"cornerPrompt.handoff": {
					intent: "save",
					capture: {
						promptId: "p1",
						etld1: "newsite.com",
						hostname: "newsite.com",
						username: "bob",
						password: "secret",
						capturedAt: 0,
						newLogin: true,
					},
				},
			},
			offscreen: commitOffscreen,
		});
		const early = await bg.send({ type: "CORNER_FLUSH_HANDOFF" });
		expect(early.resp).toEqual({ ok: false, error: "vault still locked" });
		expect(bg.state.session["cornerPrompt.handoff"]).toBeDefined();

		// The active id lands; the next flush re-reads it and commits the parked capture.
		await bg.chrome.storage.session.set({ "vault.activeId": TEST_ACTIVE_VAULT });
		await setAutofillIndex(bg, [LOGIN]);
		const late = await bg.send({ type: "CORNER_FLUSH_HANDOFF" });
		expect(late.resp).toEqual({ ok: true, data: true });
		expect(bg.state.session["cornerPrompt.handoff"]).toBeUndefined();

		const find = await bg.send(
			{ type: "AUTOFILL_FIND", payload: { hostname: "newsite.com", hasLogin: true } },
			extensionSender,
		);
		expect(find.resp.data.logins.map((l: any) => l.secondary)).toContain("bob");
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

	async function setupHistory(conflicted = false): Promise<{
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
						data: JSON.stringify({
							entries: [SHOWN],
							tombstones: [],
							conflicts: conflicted ? [SIBLING] : [],
						}),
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

	it("a corner-prompt update supersedes the displayed version", async () => {
		const { bg, written } = await setupHistory();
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
		expect(payload.conflicts ?? []).toEqual([]);
	});

	it("a new corner-prompt login gets its own vv", async () => {
		const { bg, written } = await setupHistory(true);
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
		const { bg, written, sealed } = await setupHistory();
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
		const { bg, written, sealed } = await setupHistory();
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
		const { bg, written, sealed } = await setupHistory(true);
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
		revision: LOGIN.revision,
		hostnames: ["account.proton.me"],
		name: "Proton",
		username: "org@proton.me",
		password: "org-pw",
	};
	const FAMILY = { ...ORG, id: "family", username: "family@proton.me", password: "old-family-pw" };

	async function twoLogins(seed: Record<string, unknown> = {}): Promise<BackgroundHarness> {
		const bg = await loadBackground({
			sessionSeed: { [TEST_VEK_KEY]: "SEED", ...seed },
			offscreen: (msg) => {
				if (msg.type === "CRYPTO_DECRYPT_OUTER") {
					const payload = JSON.parse(commitOffscreen(msg).data as string);
					payload.entries = [ORG, FAMILY].map(({ id }) => ({
						...payload.entries[0],
						id,
						ciphertext: id,
					}));
					return { ok: true, data: JSON.stringify(payload) };
				}
				if (msg.type === "CRYPTO_DECRYPT") {
					const selected = msg.payload.ciphertext === FAMILY.id ? FAMILY : ORG;
					return {
						ok: true,
						data: JSON.stringify({ ...selected, urls: ["https://account.proton.me"] }),
					};
				}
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
				payload: { promptId: cap.resp.data.promptId, action: "update", chosenEntryId: "family" },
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

describe("commit: an update the vault locks behind", () => {
	it("acknowledges a password already written when the lock lands during the write", async () => {
		const bg = await unlocked();
		const sender = pageSender("example.com", 5);
		const cap = await bg.send(
			{ type: "CORNER_PROMPT_CAPTURE", payload: { username: "alice", password: "Different" } },
			sender,
		);
		const write = vi
			.spyOn(extensionStorage, "writeVaultBlob")
			.mockImplementationOnce(async () => void (await bg.send({ type: "CRYPTO_LOCK" })));
		try {
			const { resp } = await bg.send(
				{
					type: "CORNER_PROMPT_RESPONSE",
					payload: { promptId: cap.resp.data.promptId, action: "update", chosenEntryId: "login1" },
				},
				sender,
			);
			expect(write).toHaveBeenCalledOnce();
			expect(resp.ok).toBe(true);
		} finally {
			write.mockRestore();
		}
	});
});
