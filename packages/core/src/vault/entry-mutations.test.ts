import { describe, expect, it, vi } from "vitest";
import type { Entry, EntryData, LoginEntryData } from "../hooks/useVault";
import {
	compareHlc,
	containsHistory,
	decodeEntriesPayload,
	type EntriesPayload,
	type FileManifest,
	type Hlc,
	isAncestor,
	mergeEntriesPayload,
} from "../sync";
import { fileRecord } from "../test/vault-fixtures";
import type { EncryptedEntry } from "../vault-format";
import { decodeVaultBlob } from "../vault-format";
import {
	conflictsOf,
	type OpenedVersion,
	type VaultEntries,
	vaultEntriesFromPayload,
} from "./entry-mutations";
import { changeKey, fileOpens, harness, twoWindows, vaultDisk } from "./entry-mutations.harness";
import { effectivePartStamps, PART_STAMP_FIELDS } from "./parts";
import { MAX_PASSWORD_CHANGELOG } from "./password-changelog";
import { acceptRisks, strengthFingerprint } from "./risk-acceptance";
import { withVaultWriteLock } from "./write-lock";

/** A written entry's stamps as combining reads them (own-stamp ones are left out on disk). */
const eff = (e: Entry) => effectivePartStamps(e, { hlc: e.partStampsAt! });
const empty = (): VaultEntries => ({
	entries: [],
	stamps: new Map(),
	causal: new Map(),
	tombstones: new Map(),
	tombstoneCausal: new Map(),
	conflicts: [],
});
const login = (name: string): EntryData => ({
	type: "login",
	name,
	urls: [],
	username: "u",
	password: "p",
});
const note = (name: string): EntryData => ({ type: "note", name });
// Login-typed variant, so login-only fields survive the union in an override.
const loginWith = (name: string, over: Partial<LoginEntryData> = {}): LoginEntryData => ({
	type: "login",
	name,
	urls: [],
	username: "u",
	password: "p",
	...over,
});

/** A site the pack has no icon for, and an icon fetched from it. */
const SITE = "https://tiny-shop.example/login";
const ICON = { type: "image/png", data: "iVBORw0KGgo=" } as const;

type Mutation = [string, (h: ReturnType<typeof harness>, s: VaultEntries) => Promise<VaultEntries>];

/** Every entry mutation. Each rebuilds the state it persists, so each is its own chance to drop
 * whatever rides beside the entries: synced settings, the file manifest. */
const ENTRY_MUTATIONS: Mutation[] = [
	["add", async (h: ReturnType<typeof harness>, s: VaultEntries) => h.mutations.add(s, login("x"))],
	[
		"importMany",
		async (h: ReturnType<typeof harness>, s: VaultEntries) =>
			h.mutations.importMany(s, [login("x")]),
	],
	[
		"update",
		async (h: ReturnType<typeof harness>, s: VaultEntries) => {
			const a = await h.mutations.add(s, login("x"));
			return h.mutations.update(a, a.entries[0]!.id, login("y"));
		},
	],
	[
		"remove",
		async (h: ReturnType<typeof harness>, s: VaultEntries) => {
			const a = await h.mutations.add(s, login("x"));
			return h.mutations.remove(a, a.entries[0]!.id);
		},
	],
	[
		"removeMany",
		async (h: ReturnType<typeof harness>, s: VaultEntries) => {
			const a = await h.mutations.add(s, login("x"));
			return h.mutations.removeMany(a, [a.entries[0]!.id]);
		},
	],
	[
		"setArchived",
		async (h: ReturnType<typeof harness>, s: VaultEntries) => {
			const a = await h.mutations.add(s, login("x"));
			return h.mutations.setArchived(a, [a.entries[0]!.id], true);
		},
	],
	[
		"setTags",
		async (h: ReturnType<typeof harness>, s: VaultEntries) => {
			const a = await h.mutations.add(s, login("x"));
			return h.mutations.setTags(a, [a.entries[0]!.id], { add: ["work"] });
		},
	],
	[
		"setIcons",
		async (h: ReturnType<typeof harness>, s: VaultEntries) => {
			const a = await h.mutations.add(s, loginWith("x", { urls: [SITE] }));
			return h.mutations.setIcons(a, [
				{ id: a.entries[0]!.id, site: "tiny-shop.example", icon: ICON },
			]);
		},
	],
	[
		"setAcceptedRisks",
		async (h: ReturnType<typeof harness>, s: VaultEntries) => {
			const a = await h.mutations.add(s, login("x"));
			return h.mutations.setAcceptedRisks(a, [
				{ id: a.entries[0]!.id, password: "p", kinds: ["weak"] },
			]);
		},
	],
	[
		"touch",
		async (h: ReturnType<typeof harness>, s: VaultEntries) => {
			const a = await h.mutations.add(s, login("x"));
			return h.mutations.touch(a, a.entries[0]!.id);
		},
	],
	[
		"setBreaches",
		async (h: ReturnType<typeof harness>, s: VaultEntries) => {
			const a = await h.mutations.add(s, login("x"));
			const breach = { leaked: false, checkedAt: 1 };
			return h.mutations.setBreaches(a, [{ id: a.entries[0]!.id, password: "p", breach }]);
		},
	],
	[
		"setStrengths",
		async (h: ReturnType<typeof harness>, s: VaultEntries) => {
			const a = await h.mutations.add(s, login("x"));
			return h.mutations.setStrengths(a, [{ id: a.entries[0]!.id, password: "p", score: 1 }]);
		},
	],
];

// A save re-encrypts every entry, so where an encrypt is a round trip (the extension's crypto host)
// the whole vault goes in one call; one call per entry took over a second for 2000 logins.
describe("a save's entry encryption", () => {
	it("goes in one batch when the platform has one, each ciphertext under its own entry", async () => {
		const h = harness();
		const seeded = await h.mutations.importMany(empty(), [login("a"), login("b"), login("c")]);
		const single = vi.spyOn(h.crypto, "encryptEntry");
		const encryptEntries = vi.fn(async (jsons: string[]) =>
			jsons.map((json) => ({ ciphertext: `ct:${json}`, iv: "iv", wrappedDek: "wd", dekIv: "di" })),
		);
		Object.assign(h.crypto, { encryptEntries });
		const target = seeded.entries.find((e) => e.name === "b")!;
		await h.mutations.setTags(seeded, [target.id], { add: ["work"] });

		expect(encryptEntries).toHaveBeenCalledTimes(1);
		expect(encryptEntries.mock.calls[0]![0]).toHaveLength(3);
		expect(single).not.toHaveBeenCalled();
		const { entries } = await h.mutations.readEntriesPayload();
		for (const e of entries) {
			const name = seeded.entries.find((s) => s.id === e.id)!.name;
			expect(JSON.parse(e.ciphertext.slice(3)).name).toBe(name);
		}
	});

	it("writes nothing when the batch answers for fewer entries than it was given", async () => {
		const h = harness();
		const seeded = await h.mutations.importMany(empty(), [login("a"), login("b")]);
		const writes = h.writes();
		Object.assign(h.crypto, {
			encryptEntries: async (jsons: string[]) =>
				jsons
					.slice(1)
					.map((json) => ({ ciphertext: `ct:${json}`, iv: "iv", wrappedDek: "wd", dekIv: "di" })),
		});
		await expect(
			h.mutations.setTags(seeded, [seeded.entries[0]!.id], { add: ["work"] }),
		).rejects.toThrow("encrypted 1 of 2 entries");
		expect(h.writes()).toBe(writes);
	});
});

describe("createEntryMutations", () => {
	it("add stamps the new entry and writes once", async () => {
		const h = harness();
		const next = await h.mutations.add(empty(), login("a"));
		expect(next.entries).toHaveLength(1);
		const id = next.entries[0]!.id;
		expect(next.stamps.has(id)).toBe(true);
		expect(h.writes()).toBe(1);
	});

	it("marks an unlock-key entry localOnly on its envelope, and nothing else", async () => {
		const h = harness();
		const unlockKey = {
			type: "unlock-key",
			name: "bramble.sh",
			passkey: {
				credentialId: "Y2lk",
				rpId: "bramble.sh",
				userHandle: "dWg=",
				alg: -7,
				publicKeyCose: "pk",
				privateKey: "sk",
				signCount: 0,
				createdAt: 0,
			},
		} as EntryData;
		const withKey = await h.mutations.add(empty(), unlockKey);
		await h.mutations.add(withKey, login("a"));
		const { entries } = await h.mutations.readEntriesPayload();
		const flags = entries.map((e) => e.localOnly);
		expect(flags.filter((f) => f === true)).toHaveLength(1);
		expect(flags.filter((f) => f === undefined)).toHaveLength(1);
	});

	it("import is a single disk write regardless of count", async () => {
		const h = harness();
		const next = await h.mutations.importMany(empty(), [login("a"), login("b"), login("c")]);
		expect(next.entries).toHaveLength(3);
		expect(next.stamps.size).toBe(3);
		expect(h.writes()).toBe(1);
	});

	it("delete writes a tombstone that survives a reload from disk", async () => {
		const h = harness();
		const afterAdd = await h.mutations.add(empty(), login("a"));
		const id = afterAdd.entries[0]!.id;
		const afterDel = await h.mutations.remove(afterAdd, id);
		expect(afterDel.entries).toHaveLength(0);
		expect(afterDel.stamps.has(id)).toBe(false);
		expect(afterDel.tombstones.has(id)).toBe(true);

		const payload = await h.mutations.readEntriesPayload();
		expect(payload.entries).toHaveLength(0);
		expect(payload.tombstones.map((t) => t.id)).toContain(id);
	});

	// The bulk-select path. Looping `remove` would re-encrypt and rewrite the whole
	// vault once per selected entry, so the batch has to collapse to one write.
	it("removeMany deletes the selection in a single disk write", async () => {
		const h = harness();
		const seeded = await h.mutations.importMany(empty(), [login("a"), login("b"), login("c")]);
		const [a, b, c] = seeded.entries.map((e) => e.id) as [string, string, string];
		const writesBefore = h.writes();

		const next = await h.mutations.removeMany(seeded, [a, c]);
		expect(next.entries.map((e) => e.id)).toEqual([b]);
		expect(h.writes()).toBe(writesBefore + 1);
	});

	it("removeMany tombstones every id it removed", async () => {
		const h = harness();
		const seeded = await h.mutations.importMany(empty(), [login("a"), login("b"), login("c")]);
		const [a, , c] = seeded.entries.map((e) => e.id) as [string, string, string];

		const next = await h.mutations.removeMany(seeded, [a, c]);
		expect(next.stamps.has(a)).toBe(false);
		expect(next.stamps.has(c)).toBe(false);
		// Distinct stamps, so a merge can order the two deletions against each other.
		expect(compareHlc(next.tombstones.get(c)!, next.tombstones.get(a)!)).toBe(1);

		const payload = await h.mutations.readEntriesPayload();
		expect(payload.entries).toHaveLength(1);
		expect(payload.tombstones.map((t) => t.id).sort()).toEqual([a, c].sort());
	});

	// An empty selection must not rewrite the vault just to change nothing.
	it("removeMany is a no-op for an empty selection", async () => {
		const h = harness();
		const seeded = await h.mutations.importMany(empty(), [login("a")]);
		const writesBefore = h.writes();
		const next = await h.mutations.removeMany(seeded, []);
		expect(next).toBe(seeded);
		expect(h.writes()).toBe(writesBefore);
	});

	it("update replaces the entry and advances its stamp", async () => {
		const h = harness();
		const afterAdd = await h.mutations.add(empty(), login("a"));
		const id = afterAdd.entries[0]!.id;
		const firstStamp = afterAdd.stamps.get(id)!;
		const afterUpd = await h.mutations.update(afterAdd, id, login("a2"));
		const secondStamp = afterUpd.stamps.get(id)!;
		expect(afterUpd.entries[0]!.name).toBe("a2");
		expect(compareHlc(secondStamp, firstStamp)).toBe(1);
	});

	it("add stamps createdAt and updatedAt from the clock", async () => {
		const h = harness();
		const next = await h.mutations.add(empty(), login("a"));
		const e = next.entries[0]!;
		expect(e.createdAt).toBe(1000);
		expect(e.updatedAt).toBe(1000);
		expect(e.lastUsedAt).toBeUndefined();
	});

	it("update keeps createdAt, bumps updatedAt, and preserves lastUsedAt", async () => {
		let t = 1000;
		const h = harness(() => t);
		const afterAdd = await h.mutations.add(empty(), login("a"));
		const id = afterAdd.entries[0]!.id;
		const afterUse = await h.mutations.touch(afterAdd, id);
		expect(afterUse.entries[0]!.lastUsedAt).toBe(1000);
		t = 5000;
		const afterUpd = await h.mutations.update(afterUse, id, login("a2"));
		const e = afterUpd.entries[0]!;
		expect(e.createdAt).toBe(1000);
		expect(e.updatedAt).toBe(5000);
		expect(e.lastUsedAt).toBe(1000);
	});

	it("update leaves an entry from before dates were kept without a createdAt, not as just added", async () => {
		const h = harness(() => 5000);
		const added = await h.mutations.add(empty(), login("a"));
		const { createdAt: _createdAt, ...undated } = added.entries[0]!;
		const legacy = { ...added, entries: [undated] };
		const next = await h.mutations.update(legacy, undated.id, login("a2"));
		expect(next.entries[0]?.name).toBe("a2");
		expect(next.entries[0]?.createdAt).toBeUndefined();
	});

	it("touch bumps lastUsedAt without changing updatedAt", async () => {
		let t = 1000;
		const h = harness(() => t);
		const afterAdd = await h.mutations.add(empty(), login("a"));
		const id = afterAdd.entries[0]!.id;
		t = 200_000; // well past the coalesce window
		const afterUse = await h.mutations.touch(afterAdd, id);
		expect(afterUse.entries[0]!.lastUsedAt).toBe(200_000);
		expect(afterUse.entries[0]!.updatedAt).toBe(1000);
	});

	// A use is not an edit: restamping would let copying a password on one device silently
	// discard an edit made to the same entry on another before they synced.
	it("touch keeps the sync stamp, so an edit made elsewhere still wins the merge", async () => {
		let t = 1000;
		const h = harness(() => t);
		const afterAdd = await h.mutations.add(empty(), login("a"));
		const id = afterAdd.entries[0]!.id;
		const added = afterAdd.stamps.get(id)!;
		const [base] = (await h.mutations.readEntriesPayload()).entries;
		const remoteEdit = {
			...base!,
			ciphertext: "ct:edited elsewhere",
			hlc: { wall: 2000, counter: 0, node: "device-b" },
		};

		t = 200_000;
		const afterUse = await h.mutations.touch(afterAdd, id);
		expect(afterUse.entries[0]!.lastUsedAt).toBe(200_000);
		expect(compareHlc(afterUse.stamps.get(id)!, added)).toBe(0);

		const local = await h.mutations.readEntriesPayload();
		const merged = mergeEntriesPayload(local, { entries: [remoteEdit], tombstones: [] });
		expect(merged.entries).toEqual([remoteEdit]);
	});

	it("touch coalesces repeat uses within the window into one write", async () => {
		let t = 1000;
		const h = harness(() => t);
		const afterAdd = await h.mutations.add(empty(), login("a"));
		const id = afterAdd.entries[0]!.id;
		const afterUse1 = await h.mutations.touch(afterAdd, id);
		const writesAfterUse1 = h.writes();
		t = 31_000; // 30s later, inside the 60s window
		const afterUse2 = await h.mutations.touch(afterUse1, id);
		expect(afterUse2).toBe(afterUse1);
		expect(h.writes()).toBe(writesAfterUse1);
	});

	it("touch no-ops for an unknown id", async () => {
		const h = harness();
		const state = empty();
		const same = await h.mutations.touch(state, "nope");
		expect(same).toBe(state);
		expect(h.writes()).toBe(0);
	});

	// Breach checks run on unlock and on opening a login; a restamp there would let a check on one
	// device overwrite an edit made to the login on another.
	it("setBreaches keeps the sync stamp and updatedAt", async () => {
		let t = 1000;
		const h = harness(() => t);
		const a = await h.mutations.add(empty(), login("a"));
		const id = a.entries[0]!.id;
		t = 9000;
		const breach = { leaked: true, checkedAt: 9000 };
		const next = await h.mutations.setBreaches(a, [{ id, password: "p", breach }]);
		expect(next.entries[0]).toMatchObject({
			breach: { leaked: true, checkedAt: 9000 },
			updatedAt: 1000,
		});
		expect(compareHlc(next.stamps.get(id)!, a.stamps.get(id)!)).toBe(0);
		const [onDisk] = (await h.mutations.readEntriesPayload()).entries;
		expect(onDisk!.ciphertext).toContain('"leaked":true');
	});

	// Unlike a breach result, a fetched icon syncs: it is an edit, restamped, with updatedAt kept.
	it("setIcons saves a fetched icon as an edit that syncs", async () => {
		let t = 1000;
		const h = harness(() => t);
		const a = await h.mutations.add(empty(), loginWith("a", { urls: [SITE] }));
		const id = a.entries[0]!.id;
		t = 9000;
		const next = await h.mutations.setIcons(a, [{ id, site: "tiny-shop.example", icon: ICON }]);
		expect(next.entries[0]).toMatchObject({
			icon: { source: "fetched", ...ICON },
			updatedAt: 1000,
		});
		expect(compareHlc(next.stamps.get(id)!, a.stamps.get(id)!)).toBeGreaterThan(0);
		const [onDisk] = (await h.mutations.readEntriesPayload()).entries;
		expect(onDisk!.ciphertext).toContain('"source":"fetched"');
	});

	it("setIcons removes an automatic icon when the fetch found none", async () => {
		const h = harness();
		const a = await h.mutations.add(
			empty(),
			loginWith("a", { urls: [SITE], icon: { source: "fetched", ...ICON } }),
		);
		const id = a.entries[0]!.id;
		const next = await h.mutations.setIcons(a, [{ id, site: "tiny-shop.example", icon: null }]);
		expect(next.entries[0]).not.toHaveProperty("icon");
	});

	it("setIcons leaves the user's icon, a login now for another site, and a gone entry", async () => {
		const h = harness();
		const a = await h.mutations.importMany(empty(), [
			loginWith("mine", { urls: [SITE], icon: { source: "builtin", key: "github.com" } }),
			loginWith("moved", { urls: ["https://other-shop.example"] }),
			loginWith("same", { urls: [SITE], icon: { source: "fetched", ...ICON } }),
		]);
		const [mine, moved, same] = a.entries.map((e) => e.id) as [string, string, string];
		const writes = h.writes();
		const site = "tiny-shop.example";
		expect(
			await h.mutations.setIcons(a, [
				{ id: mine, site, icon: ICON },
				{ id: moved, site, icon: ICON },
				{ id: same, site, icon: ICON },
				{ id: "gone", site, icon: ICON },
			]),
		).toBe(a);
		expect(h.writes()).toBe(writes);
	});

	// A strength score is this device's own work, remembered so the next unlock needn't redo it:
	// never an edit that syncs or outranks one.
	it("setStrengths remembers each score with its password's fingerprint, keeping the stamp", async () => {
		let t = 1000;
		const h = harness(() => t);
		const a = await h.mutations.add(empty(), login("a"));
		const id = a.entries[0]!.id;
		t = 9000;
		const next = await h.mutations.setStrengths(a, [{ id, password: "p", score: 1 }]);
		expect(next.entries[0]).toMatchObject({
			strength: { score: 1, fingerprint: strengthFingerprint("p") },
			updatedAt: 1000,
		});
		expect(compareHlc(next.stamps.get(id)!, a.stamps.get(id)!)).toBe(0);
		const [onDisk] = (await h.mutations.readEntriesPayload()).entries;
		expect(onDisk!.ciphertext).toContain('"strength":');
	});

	it("setStrengths writes nothing for a gone login, another type, a changed password or the same score", async () => {
		const h = harness();
		const seeded = await h.mutations.importMany(empty(), [login("a"), note("n")]);
		const [loginId, noteId] = seeded.entries.map((e) => e.id) as [string, string];
		const a = await h.mutations.setStrengths(seeded, [{ id: loginId, password: "p", score: 1 }]);
		const writes = h.writes();
		expect(
			await h.mutations.setStrengths(a, [
				{ id: "gone", password: "p", score: 1 },
				{ id: noteId, password: "p", score: 1 },
				{ id: loginId, password: "changed", score: 4 },
				{ id: loginId, password: "p", score: 1 },
			]),
		).toBe(a);
		expect(h.writes()).toBe(writes);
	});

	it("setBreaches no-ops for an unknown id or a non-login", async () => {
		const h = harness();
		const a = await h.mutations.add(empty(), note("n"));
		const writes = h.writes();
		const breach = { leaked: true, checkedAt: 1 };
		expect(await h.mutations.setBreaches(a, [{ id: "nope", password: "p", breach }])).toBe(a);
		const id = a.entries[0]!.id;
		expect(await h.mutations.setBreaches(a, [{ id, password: "p", breach }])).toBe(a);
		expect(h.writes()).toBe(writes);
	});

	// The password changed while the check was out: its result describes a password the login no
	// longer has, and saving it would mark the new one breached (or clear a real warning).
	it("setBreaches skips a login whose password changed since the check", async () => {
		const h = harness();
		const a = await h.mutations.add(empty(), loginWith("a", { password: "old" }));
		const id = a.entries[0]!.id;
		const writes = h.writes();
		const breach = { leaked: true, checkedAt: 1 };
		expect(await h.mutations.setBreaches(a, [{ id, password: "new", breach }])).toBe(a);
		expect(h.writes()).toBe(writes);
	});

	it("setBreaches saves many results in one write", async () => {
		const h = harness();
		const a = await h.mutations.add(empty(), loginWith("a", { password: "pa" }));
		const b = await h.mutations.add(a, loginWith("b", { password: "pb" }));
		const writes = h.writes();
		const [ea, eb] = b.entries;
		const next = await h.mutations.setBreaches(b, [
			{ id: ea!.id, password: "pa", breach: { leaked: true, checkedAt: 5 } },
			{ id: eb!.id, password: "stale", breach: { leaked: true, checkedAt: 5 } },
		]);
		expect(h.writes()).toBe(writes + 1);
		expect(next.entries.map((e) => (e as LoginEntryData).breach)).toEqual([
			{ leaked: true, checkedAt: 5 },
			undefined,
		]);
	});

	// An entry of a type a newer build made passes through untouched: moving, copying and
	// importing it here must not refuse it or drop what this build doesn't understand.
	const identity = {
		type: "identity",
		name: "Personal",
		person: { first: "Ada", last: "Lovelace" },
		address: { street: "1 Main St", city: "Toronto", country: "CA" },
	} as unknown as EntryData;

	it("importMany keeps an unknown type byte for byte", async () => {
		const h = harness();
		const next = await h.mutations.importMany(empty(), [identity]);
		const { id, createdAt, updatedAt, partStamps, partStampsAt, itemStamps, ...kept } = next
			.entries[0] as Entry & Record<string, unknown>;
		expect(kept).toEqual(identity);
		expect(h.writes()).toBe(1);
	});

	it("archive and restore leave an unknown type as it was", async () => {
		const h = harness();
		const state = await h.mutations.importMany(empty(), [identity]);
		const id = state.entries[0]!.id;
		const archived = await h.mutations.setArchived(state, [id], true);
		const restored = await h.mutations.setArchived(archived, [id], false);
		const entry = restored.entries[0] as unknown as Record<string, unknown>;
		expect(entry.person).toEqual({ first: "Ada", last: "Lovelace" });
		expect(entry.address).toEqual({ street: "1 Main St", city: "Toronto", country: "CA" });
		expect(entry.archivedAt).toBeUndefined();
	});

	it("still rejects a known type that fails its schema", async () => {
		const h = harness();
		const bad = { type: "card", name: "x" } as unknown as EntryData;
		await expect(h.mutations.importMany(empty(), [bad])).rejects.toThrow(/entry failed validation/);
		expect(h.writes()).toBe(0);
	});

	it("keeps a newer type's own fields, but not shared fields out of shape", async () => {
		const h = harness();
		const wifi = { type: "wifi", name: "Home", network: { ssid: "home" }, tags: ["w"] };
		const next = await h.mutations.importMany(empty(), [wifi as unknown as EntryData]);
		expect(next.entries[0]).toMatchObject(wifi);
		for (const shared of [{ customFields: [null] }, { tags: "work" }, { notes: 5 }, { name: 5 }]) {
			const bad = { ...wifi, ...shared } as unknown as EntryData;
			await expect(h.mutations.importMany(empty(), [bad])).rejects.toThrow(
				/entry failed validation/,
			);
		}
		expect(h.writes()).toBe(1);
	});

	it("rejects invalid entry data before writing", async () => {
		const h = harness();
		const bad = { type: "login", name: "x" } as unknown as EntryData; // missing urls/username/password
		await expect(h.mutations.add(empty(), bad)).rejects.toThrow(/validation/);
		expect(h.writes()).toBe(0);
	});

	it("projects only logins and cards into the autofill index", async () => {
		const h = harness();
		await h.mutations.add(empty(), note("just a note"));
		expect(h.indexCalls).toHaveLength(1);
		expect(h.indexCalls[0]).toHaveLength(0); // notes never reach the index
	});

	it("a save publishes SSH keys beside the index", async () => {
		const h = harness();
		await h.mutations.add(empty(), {
			type: "ssh-key",
			name: "Deploy",
			publicKey: "",
			privateKey: "PK",
		});
		expect(h.indexCalls).toHaveLength(1);
		expect(h.sshKeyCalls).toHaveLength(1);
		expect(h.sshKeyCalls[0]?.map((k) => (k as { name?: string }).name)).toEqual(["Deploy"]);
	});

	it("logs the superseded password on a rotation, timestamped by the edit", async () => {
		let t = 1000;
		const h = harness(() => t);
		const afterAdd = await h.mutations.add(empty(), loginWith("a", { password: "old" }));
		const id = afterAdd.entries[0]!.id;
		t = 5000;
		const afterUpd = await h.mutations.update(afterAdd, id, loginWith("a", { password: "new" }));
		const e = afterUpd.entries[0]!;
		expect(e.type === "login" && e.passwordChangelog).toEqual([{ value: "old", changedAt: 5000 }]);
	});

	it("keeps the changelog across the encrypt/persist round trip", async () => {
		let t = 1000;
		const h = harness(() => t);
		const afterAdd = await h.mutations.add(empty(), loginWith("a", { password: "old" }));
		const id = afterAdd.entries[0]!.id;
		t = 5000;
		await h.mutations.update(afterAdd, id, loginWith("a", { password: "new" }));
		// The fake encryptEntry stores `ct:<json>`, so the blob carries the serialized entry.
		const payload = await h.mutations.readEntriesPayload();
		const json = payload.entries[0]!.ciphertext.slice("ct:".length);
		expect(JSON.parse(json).passwordChangelog).toEqual([{ value: "old", changedAt: 5000 }]);
	});

	it("logs nothing when an edit leaves the password alone", async () => {
		let t = 1000;
		const h = harness(() => t);
		const afterAdd = await h.mutations.add(empty(), loginWith("a", { password: "same" }));
		const id = afterAdd.entries[0]!.id;
		t = 5000;
		// Mirrors the breach-check write-back: same password, new metadata.
		const afterUpd = await h.mutations.update(
			afterAdd,
			id,
			loginWith("a", {
				password: "same",
				breach: { leaked: true, checkedAt: 5000 },
			}),
		);
		const e = afterUpd.entries[0]!;
		expect(e.type === "login" && e.passwordChangelog).toBeUndefined();
	});

	describe("importing", () => {
		const withHistory = (n: number) =>
			loginWith("moved", {
				passwordChangelog: Array.from({ length: n }, (_, i) => ({
					value: `old-${i}`,
					changedAt: i + 1,
				})),
			});
		const historyOf = (e: VaultEntries["entries"][number] | undefined) =>
			e?.type === "login" ? e.passwordChangelog?.map((c) => c.value) : undefined;

		it("takes no changelog from a file, which could otherwise plant old passwords", async () => {
			const { mutations } = harness();
			const next = await mutations.importMany(empty(), [withHistory(2)]);
			expect(historyOf(next.entries[0])).toBeUndefined();
		});

		it("keeps the changelog of an entry moving between the user's own vaults", async () => {
			const { mutations } = harness();
			const next = await mutations.importMany(empty(), [withHistory(2)], [], {
				ownVault: true,
			});
			expect(historyOf(next.entries[0])).toEqual(["old-0", "old-1"]);
		});

		it("dates an undated entry from a file, but not one moving between the user's own vaults", async () => {
			const { mutations } = harness(() => 5000);
			const fromFile = await mutations.importMany(empty(), [login("a")]);
			expect(fromFile.entries[0]?.createdAt).toBe(5000);
			const moved = await mutations.importMany(empty(), [login("a")], [], { ownVault: true });
			expect(moved.entries[0]?.createdAt).toBeUndefined();
		});

		it("still holds it to the cap", async () => {
			const { mutations } = harness();
			const next = await mutations.importMany(empty(), [withHistory(9)], [], {
				ownVault: true,
			});
			expect(historyOf(next.entries[0])).toHaveLength(MAX_PASSWORD_CHANGELOG);
		});
	});

	describe("importing copies of entries the vault already holds", () => {
		const versionOf = (s: VaultEntries, id: string) => ({
			hlc: s.stamps.get(id)!,
			...s.causal.get(id),
		});
		const seeded = async () => {
			const h = harness();
			const state = await h.mutations.importMany(empty(), [login("a"), login("b")]);
			return { h, state, id: state.entries[0]!.id, other: state.entries[1]!.id };
		};

		it("folds them in by the same write as the new entries", async () => {
			const { h, state, id } = await seeded();
			const writes = h.writes();
			const next = await h.mutations.importMany(state, [login("c")], [], {
				ownVault: true,
				matched: [{ id, copy: { ...login("a"), tags: ["work"] } }],
			});
			expect(h.writes()).toBe(writes + 1);
			expect(next.entries.map((e) => e.name)).toEqual(["a", "b", "c"]);
			expect(next.entries[0]?.tags).toEqual(["work"]);
		});

		it("folds every copy of the one entry", async () => {
			const { h, state, id } = await seeded();
			const next = await h.mutations.importMany(state, [], [], {
				matched: [
					{ id, copy: { ...login("a"), tags: ["one"] } },
					{ id, copy: { ...login("a"), tags: ["two"] } },
				],
			});
			expect(next.entries[0]?.tags).toEqual(["one", "two"]);
		});

		it("stamps the change as an edit, so it syncs, and leaves the entry's date and the others", async () => {
			const { h, state, id, other } = await seeded();
			const before = state.entries[0]!;
			const next = await h.mutations.importMany(state, [], [], {
				matched: [{ id, copy: { ...login("a"), tags: ["work"] } }],
			});
			const stamp = next.stamps.get(id)!;
			expect(compareHlc(stamp, state.stamps.get(id)!)).toBeGreaterThan(0);
			expect(containsHistory(versionOf(next, id), versionOf(state, id))).toBe(true);
			expect(next.entries[0]?.updatedAt).toBe(before.updatedAt);
			expect(next.entries[0]?.partStampsAt).toEqual(stamp);
			expect(next.stamps.get(other)).toEqual(state.stamps.get(other));
			expect(next.entries[1]).toBe(state.entries[1]);
		});

		it("makes no new version of an entry the copy adds nothing to", async () => {
			const { h, state, id } = await seeded();
			const next = await h.mutations.importMany(state, [], [], {
				matched: [{ id, copy: login("a") }],
			});
			expect(next.stamps.get(id)).toEqual(state.stamps.get(id));
			expect(next.entries[0]).toBe(state.entries[0]);
		});

		it("restores an archived entry, and keeps old passwords from the copy", async () => {
			const { h, state, id } = await seeded();
			const archived = await h.mutations.setArchived(state, [id], true);
			const next = await h.mutations.importMany(archived, [], [], {
				matched: [
					{
						id,
						copy: loginWith("a", { passwordChangelog: [{ value: "older", changedAt: 1 }] }),
					},
				],
			});
			const entry = next.entries[0]!;
			expect(entry.archivedAt).toBeUndefined();
			expect(entry.type === "login" && entry.passwordChangelog?.map((r) => r.value)).toEqual([
				"older",
			]);
		});

		it("takes nothing for an entry a sync took away meanwhile", async () => {
			const { h, state, id } = await seeded();
			const gone = await h.mutations.remove(state, id);
			const next = await h.mutations.importMany(gone, [], [], {
				matched: [{ id, copy: { ...login("a"), tags: ["work"] } }],
			});
			expect(next.entries.map((e) => e.name)).toEqual(["b"]);
		});
	});

	it("ignores a caller-supplied changelog and derives it from the stored entry", async () => {
		let t = 1000;
		const h = harness(() => t);
		const afterAdd = await h.mutations.add(empty(), loginWith("a", { password: "old" }));
		const id = afterAdd.entries[0]!.id;
		t = 5000;
		const afterUpd = await h.mutations.update(
			afterAdd,
			id,
			loginWith("a", {
				password: "new",
				passwordChangelog: [{ value: "forged", changedAt: 1 }],
			}),
		);
		const e = afterUpd.entries[0]!;
		expect(e.type === "login" && e.passwordChangelog).toEqual([{ value: "old", changedAt: 5000 }]);
	});

	it("survives an edit form that drops the changelog, the way it drops passkeys", async () => {
		let t = 1000;
		const h = harness(() => t);
		const afterAdd = await h.mutations.add(empty(), loginWith("a", { password: "old" }));
		const id = afterAdd.entries[0]!.id;
		t = 5000;
		const rotated = await h.mutations.update(afterAdd, id, loginWith("a", { password: "new" }));
		t = 9000;
		// `login()` builds fresh data with no changelog key at all.
		const renamed = await h.mutations.update(
			rotated,
			id,
			loginWith("renamed", { password: "new" }),
		);
		const e = renamed.entries[0]!;
		expect(e.type === "login" && e.passwordChangelog).toEqual([{ value: "old", changedAt: 5000 }]);
	});

	it("keeps the changelog when a use is recorded", async () => {
		let t = 1000;
		const h = harness(() => t);
		const afterAdd = await h.mutations.add(empty(), loginWith("a", { password: "old" }));
		const id = afterAdd.entries[0]!.id;
		t = 5000;
		const rotated = await h.mutations.update(afterAdd, id, loginWith("a", { password: "new" }));
		t = 200_000;
		const used = await h.mutations.touch(rotated, id);
		const e = used.entries[0]!;
		expect(e.type === "login" && e.passwordChangelog).toEqual([{ value: "old", changedAt: 5000 }]);
	});

	it("archive keeps the entry and writes no tombstone, so a restore is just the inverse", async () => {
		let t = 1000;
		const h = harness(() => t);
		const afterAdd = await h.mutations.add(empty(), login("a"));
		const id = afterAdd.entries[0]!.id;

		t = 5000;
		const archived = await h.mutations.setArchived(afterAdd, [id], true);
		expect(archived.entries).toHaveLength(1);
		expect(archived.entries[0]!.archivedAt).toBe(5000);
		expect(archived.tombstones.size).toBe(0);
		// A fresh stamp, or a peer would never learn the entry was archived.
		expect(compareHlc(archived.stamps.get(id)!, afterAdd.stamps.get(id)!)).toBeGreaterThan(0);

		t = 9000;
		const restored = await h.mutations.setArchived(archived, [id], false);
		// Deleted, not set to undefined: an explicitly-undefined key would serialize away
		// anyway, and the round-trip through disk must not resurrect the archived state.
		expect(restored.entries[0]).not.toHaveProperty("archivedAt");
		const payload = await h.mutations.readEntriesPayload();
		// The field is gone from the entry itself (its part stamp, recording the restore, stays).
		expect(
			payload.entries.map((e) => JSON.parse(e.ciphertext.slice(3)) as Record<string, unknown>),
		).toEqual([expect.not.objectContaining({ archivedAt: expect.anything() })]);
	});

	it("archives a whole selection in one write, skipping ids already archived", async () => {
		const h = harness();
		const seeded = await h.mutations.importMany(empty(), [login("a"), login("b"), login("c")]);
		const [a, b, c] = seeded.entries.map((e) => e.id) as [string, string, string];
		const first = await h.mutations.setArchived(seeded, [a], true);
		const writesBefore = h.writes();

		const both = await h.mutations.setArchived(first, [a, b], true);
		expect(h.writes()).toBe(writesBefore + 1);
		expect(both.entries.filter((e) => e.archivedAt !== undefined).map((e) => e.id)).toEqual([a, b]);
		expect(both.entries.find((e) => e.id === c)!.archivedAt).toBeUndefined();
		// `a` was already archived, so its stamp (and its archivedAt) is left alone.
		expect(both.stamps.get(a)).toEqual(first.stamps.get(a));
		expect(both.entries.find((e) => e.id === a)!.archivedAt).toBe(
			first.entries.find((e) => e.id === a)!.archivedAt,
		);
	});

	// A whole-vault re-encrypt is the cost of any persist, so a no-op must not trigger one.
	it("archiving nothing new writes nothing at all", async () => {
		const h = harness();
		const seeded = await h.mutations.add(empty(), login("a"));
		const id = seeded.entries[0]!.id;
		const archived = await h.mutations.setArchived(seeded, [id], true);
		const writesBefore = h.writes();

		expect(await h.mutations.setArchived(archived, [id], true)).toBe(archived);
		expect(await h.mutations.setArchived(archived, [], false)).toBe(archived);
		expect(await h.mutations.setArchived(archived, ["no-such-id"], true)).toBe(archived);
		expect(h.writes()).toBe(writesBefore);
	});

	it("drops an archived entry from the autofill index and puts it back on restore", async () => {
		const h = harness();
		const seeded = await h.mutations.importMany(empty(), [login("a"), login("b")]);
		const [a] = seeded.entries.map((e) => e.id) as [string, string];

		const archived = await h.mutations.setArchived(seeded, [a], true);
		expect(h.indexCalls.at(-1)).toHaveLength(1);

		await h.mutations.setArchived(archived, [a], false);
		expect(h.indexCalls.at(-1)).toHaveLength(2);
	});

	it("archiving does not touch updatedAt, so it can't reorder recently-updated", async () => {
		let t = 1000;
		const h = harness(() => t);
		const afterAdd = await h.mutations.add(empty(), login("a"));
		const id = afterAdd.entries[0]!.id;
		const updatedAt = afterAdd.entries[0]!.updatedAt;

		t = 5000;
		const archived = await h.mutations.setArchived(afterAdd, [id], true);
		expect(archived.entries[0]!.updatedAt).toBe(updatedAt);
	});

	it("adds a tag across a selection in one write, skipping entries that already have it", async () => {
		const h = harness();
		const seeded = await h.mutations.importMany(empty(), [login("a"), login("b"), login("c")]);
		const [a, b, c] = seeded.entries.map((e) => e.id) as [string, string, string];
		const first = await h.mutations.setTags(seeded, [a], { add: ["work"] });
		const writesBefore = h.writes();

		const both = await h.mutations.setTags(first, [a, b], { add: ["work"] });
		expect(h.writes()).toBe(writesBefore + 1);
		expect(both.entries.find((e) => e.id === a)?.tags).toEqual(["work"]);
		expect(both.entries.find((e) => e.id === b)?.tags).toEqual(["work"]);
		expect(both.entries.find((e) => e.id === c)?.tags).toBeUndefined();
		// `a` already had it, so its stamp is untouched.
		expect(both.stamps.get(a)).toEqual(first.stamps.get(a));
	});

	it("removes a tag by key, so 'work' also takes off 'Work'", async () => {
		const h = harness();
		const seeded = await h.mutations.importMany(empty(), [login("a")]);
		const id = seeded.entries[0]!.id;
		const tagged = await h.mutations.setTags(seeded, [id], { add: ["Work", "bank"] });
		const untagged = await h.mutations.setTags(tagged, [id], { remove: ["work"] });
		expect(untagged.entries[0]?.tags).toEqual(["bank"]);
	});

	it("drops the key entirely when the last tag comes off", async () => {
		const h = harness();
		const seeded = await h.mutations.importMany(empty(), [login("a")]);
		const id = seeded.entries[0]!.id;
		const tagged = await h.mutations.setTags(seeded, [id], { add: ["work"] });
		const untagged = await h.mutations.setTags(tagged, [id], { remove: ["work"] });
		expect(untagged.entries[0]).not.toHaveProperty("tags");
		expect(JSON.stringify(await h.mutations.readEntriesPayload())).not.toContain("tags");
	});

	// A persist re-encrypts the whole vault, so a change that changes nothing must not run.
	it("writes nothing when the tag change is a no-op", async () => {
		const h = harness();
		const seeded = await h.mutations.importMany(empty(), [login("a")]);
		const id = seeded.entries[0]!.id;
		const tagged = await h.mutations.setTags(seeded, [id], { add: ["work"] });
		const writesBefore = h.writes();

		expect(await h.mutations.setTags(tagged, [id], { add: ["work"] })).toBe(tagged);
		expect(await h.mutations.setTags(tagged, [id], { remove: ["nope"] })).toBe(tagged);
		expect(await h.mutations.setTags(tagged, [id], {})).toBe(tagged);
		expect(await h.mutations.setTags(tagged, ["no-such-id"], { add: ["x"] })).toBe(tagged);
		expect(h.writes()).toBe(writesBefore);
	});

	it("accepts risks across a selection in one write, as a synced edit that leaves updatedAt", async () => {
		let t = 1000;
		const h = harness(() => t);
		const seeded = await h.mutations.importMany(empty(), [
			loginWith("a", { password: "1234" }),
			loginWith("b", { password: "0000" }),
			login("c"),
		]);
		const [a, b, c] = seeded.entries.map((e) => e.id) as [string, string, string];
		const writesBefore = h.writes();
		t = 5000;

		const next = await h.mutations.setAcceptedRisks(seeded, [
			{ id: a, password: "1234", kinds: ["weak", "breached"] },
			{ id: b, password: "0000", kinds: ["weak"] },
		]);
		expect(h.writes()).toBe(writesBefore + 1);
		const byId = (id: string) => next.entries.find((e) => e.id === id) as LoginEntryData;
		expect(byId(a).riskAccepted).toEqual(
			acceptRisks({ password: "1234" }, ["breached", "weak"], 5000),
		);
		expect(byId(b).riskAccepted?.kinds).toEqual(["weak"]);
		expect(byId(c).riskAccepted).toBeUndefined();
		// Restamped, so it syncs; the breach write-back, by contrast, is per device.
		expect(compareHlc(next.stamps.get(a)!, seeded.stamps.get(a)!)).toBeGreaterThan(0);
		expect(next.stamps.get(c)).toEqual(seeded.stamps.get(c));
		expect(byId(a).updatedAt).toBe(seeded.entries[0]!.updatedAt);
		expect(JSON.stringify(await h.mutations.readEntriesPayload())).toContain("riskAccepted");
	});

	it("skips a login whose password changed since the decision, and other types", async () => {
		const h = harness();
		const seeded = await h.mutations.importMany(empty(), [login("a"), note("n")]);
		const [a, n] = seeded.entries.map((e) => e.id) as [string, string];
		const writesBefore = h.writes();
		const next = await h.mutations.setAcceptedRisks(seeded, [
			{ id: a, password: "not-p", kinds: ["weak"] },
			{ id: n, password: "p", kinds: ["weak"] },
			{ id: "gone", password: "p", kinds: ["weak"] },
		]);
		expect(next).toBe(seeded);
		expect(h.writes()).toBe(writesBefore);
	});

	it("writes nothing when the acceptance is already the one asked for", async () => {
		const h = harness();
		const seeded = await h.mutations.importMany(empty(), [login("a")]);
		const id = seeded.entries[0]!.id;
		const accepted = await h.mutations.setAcceptedRisks(seeded, [
			{ id, password: "p", kinds: ["weak"] },
		]);
		const writesBefore = h.writes();
		const again = await h.mutations.setAcceptedRisks(accepted, [
			{ id, password: "p", kinds: ["weak"] },
		]);
		expect(again).toBe(accepted);
		expect(h.writes()).toBe(writesBefore);
	});

	it("no kinds takes the acceptance off, stamped so the clear outranks an older accept", async () => {
		const h = harness();
		const seeded = await h.mutations.importMany(empty(), [login("a")]);
		const id = seeded.entries[0]!.id;
		const accepted = await h.mutations.setAcceptedRisks(seeded, [
			{ id, password: "p", kinds: ["weak"] },
		]);
		const warned = await h.mutations.setAcceptedRisks(accepted, [{ id, password: "p", kinds: [] }]);
		expect(warned.entries[0]).not.toHaveProperty("riskAccepted");
		expect(eff(warned.entries[0]!).parts.riskAccepted).toEqual(warned.stamps.get(id));
	});

	it("tagging does not touch updatedAt, so a bulk tag can't reorder recently-updated", async () => {
		let t = 1000;
		const h = harness(() => t);
		const afterAdd = await h.mutations.add(empty(), login("a"));
		const id = afterAdd.entries[0]!.id;
		const updatedAt = afterAdd.entries[0]!.updatedAt;
		t = 5000;
		const tagged = await h.mutations.setTags(afterAdd, [id], { add: ["work"] });
		expect(tagged.entries[0]!.updatedAt).toBe(updatedAt);
	});

	// The import path is the only way archived/tagged entries enter a vault in bulk, and
	// it is a different code path from `add`: it validates a batch, then persists once.
	it("import preserves archivedAt and tags through the write and back off disk", async () => {
		const h = harness();
		const next = await h.mutations.importMany(empty(), [
			{ ...loginWith("archived-one"), archivedAt: 5000, tags: ["work"] },
			loginWith("live-one"),
		]);
		expect(next.entries[0]?.archivedAt).toBe(5000);
		expect(next.entries[0]?.tags).toEqual(["work"]);
		expect(next.entries[1]?.archivedAt).toBeUndefined();

		const payload = await h.mutations.readEntriesPayload();
		expect(JSON.stringify(payload)).toContain("archivedAt");
		expect(JSON.stringify(payload)).toContain("work");
	});

	it("keeps an imported archived entry out of the autofill index", async () => {
		const h = harness();
		await h.mutations.importMany(empty(), [
			{ ...loginWith("archived-one"), archivedAt: 5000 },
			loginWith("live-one"),
		]);
		expect(h.indexCalls.at(-1)).toHaveLength(1);
	});

	it("never leaks a superseded password into the autofill index", async () => {
		let t = 1000;
		const h = harness(() => t);
		const afterAdd = await h.mutations.add(empty(), loginWith("a", { password: "old" }));
		const id = afterAdd.entries[0]!.id;
		t = 5000;
		await h.mutations.update(afterAdd, id, loginWith("a", { password: "new" }));
		const latest = h.indexCalls.at(-1)!;
		expect(JSON.stringify(latest)).not.toContain("old");
	});
});

// Confidence test 2 from docs/synced-settings.md, and the highest-risk seam in that change.
// buildPayload rebuilds the whole payload from VaultEntries on every write, so without threading
// the settings map through it, ANY entry edit silently wipes every synced setting. The failure is
// invisible locally: the value is still on screen from memory, and only reverts on reload or when
// a peer merges the emptied payload back.
describe("createEntryMutations: synced settings survive entry writes", () => {
	const elsewhere: EncryptedEntry = {
		id: "elsewhere",
		wrappedDek: "w",
		dekIv: "d",
		ciphertext: "s",
		iv: "i",
		hlc: { wall: 400, counter: 0, node: "other" },
		vv: { other: { wall: 400, counter: 0, node: "other" } },
	};
	const shownAt = { wall: 600, counter: 0, node: "phone" };
	const withSetting = (): VaultEntries => ({
		...empty(),
		conflicts: [elsewhere],
		settings: {
			"pref.aliasProvider": {
				hlc: { wall: 500, counter: 0, node: "other" },
				value: { provider: "addy" },
			},
		},
	});

	/** What actually reached the disk, so this cannot pass on in-memory state alone. */
	async function onDisk(h: ReturnType<typeof harness>) {
		return (await h.mutations.readEntriesPayload()).settings;
	}

	// Every mutation, not a hand-picked few: each one rebuilds the state it hands to persist, so
	// each is its own chance to drop the map. `touch` is the sharpest of them, since it fires on
	// every copy and every fill.
	it.each(ENTRY_MUTATIONS)("%s preserves the map, in memory and on disk", async (_name, run) => {
		const h = harness();
		// The sibling's displayed version, which won't open here: the only way a view holds a
		// sibling without it. A save merges into the disk, so the disk has to hold it too.
		await h.mutations.writeEntriesBlob({
			entries: [{ ...elsewhere, ciphertext: "unreadable", hlc: shownAt, vv: { phone: shownAt } }],
			tombstones: [],
			conflicts: [elsewhere],
		});
		const next = await run(h, withSetting());
		expect(next.settings).toEqual(withSetting().settings);
		expect(await onDisk(h)).toEqual(withSetting().settings);
		// Another entry's sibling versions ride every write the same way.
		expect(next.conflicts).toEqual([elsewhere]);
		expect((await h.mutations.readEntriesPayload()).conflicts).toEqual([elsewhere]);
	});

	it("add preserves the map", async () => {
		const h = harness();
		const next = await h.mutations.add(withSetting(), login("a"));
		expect(next.settings?.["pref.aliasProvider"]?.value).toEqual({ provider: "addy" });
		expect(await onDisk(h)).toEqual(withSetting().settings);
	});

	it("update preserves the map", async () => {
		const h = harness();
		const added = await h.mutations.add(withSetting(), login("a"));
		const id = added.entries[0]!.id;
		const next = await h.mutations.update(added, id, login("renamed"));
		expect(await onDisk(h)).toEqual(withSetting().settings);
		expect(next.settings).toEqual(withSetting().settings);
	});

	it("delete preserves the map", async () => {
		const h = harness();
		const added = await h.mutations.add(withSetting(), login("a"));
		await h.mutations.remove(added, added.entries[0]!.id);
		expect(await onDisk(h)).toEqual(withSetting().settings);
	});

	it("import preserves the map", async () => {
		const h = harness();
		await h.mutations.importMany(withSetting(), [login("a"), login("b")]);
		expect(await onDisk(h)).toEqual(withSetting().settings);
	});

	// A vault with no settings must not grow an empty map, or every payload gains a key that
	// means nothing and older clients see a change where there was none.
	it("leaves the map absent when there is none", async () => {
		const h = harness();
		await h.mutations.add(empty(), login("a"));
		expect(await onDisk(h)).toBeUndefined();
	});

	// The write path for a setting: stamped from this device's clock, and persisted.
	it("setSetting stamps and writes the value", async () => {
		const h = harness();
		const next = await h.mutations.setSetting(empty(), "pref.aliasProvider", { provider: "addy" });
		const rec = next.settings?.["pref.aliasProvider"];
		expect(rec?.value).toEqual({ provider: "addy" });
		expect(rec?.hlc.node).toBe("device-a");
		expect(await onDisk(h)).toEqual(next.settings);
	});

	// Clearing is an explicit null carrying a stamp, never removal of the key: absence is what a
	// client predating the map produces, so it cannot also mean "the user turned this off".
	it("setSetting records a clear as a stamped null", async () => {
		const h = harness();
		const set = await h.mutations.setSetting(empty(), "pref.aliasProvider", { provider: "addy" });
		const cleared = await h.mutations.setSetting(set, "pref.aliasProvider", null);
		const rec = cleared.settings?.["pref.aliasProvider"];
		expect(rec?.value).toBeNull();
		expect(compareHlc(rec!.hlc, set.settings!["pref.aliasProvider"]!.hlc)).toBeGreaterThan(0);
	});

	// A security key's removal must outrank its add from a device whose clock is ahead, on every
	// build, so the write is stamped after the value it replaces (docs/security-key-sync.md).
	it("setSetting stamps after the value it replaces, even one from a clock far ahead", async () => {
		const h = harness();
		const ahead = { wall: 1000 + 4 * 60_000, counter: 0, node: "zzz-fast" };
		const current = {
			...empty(),
			settings: { "unlockKey:x": { hlc: ahead, value: { slot: "s" } } },
		};
		const next = await h.mutations.setSetting(current, "unlockKey:x", { removed: true });
		expect(compareHlc(next.settings!["unlockKey:x"]!.hlc, ahead)).toBeGreaterThan(0);
	});

	it("setSetting leaves entries untouched", async () => {
		const h = harness();
		const added = await h.mutations.add(empty(), login("a"));
		const next = await h.mutations.setSetting(added, "pref.aliasProvider", { provider: "addy" });
		expect(next.entries).toEqual(added.entries);
		expect(next.stamps).toEqual(added.stamps);
	});
});

// The same seam as the synced-settings suite above, for the file manifest. buildPayload rebuilds
// the payload from VaultEntries on every write, so a manifest not threaded through is erased by
// ANY entry edit: attach a passport scan, rename an unrelated login, and the attachment is gone
// from disk while still on screen from memory. See docs/file-attachments.md.
describe("createEntryMutations: the file manifest survives entry writes", () => {
	const manifest = (): FileManifest => ({
		files: [
			fileRecord({
				hlc: { wall: 500, counter: 0, node: "other" },
				entryId: "some-entry",
				hash: "c".repeat(64),
				size: 262160,
			}),
		],
		fileTombstones: [{ id: "f2", hlc: { wall: 400, counter: 0, node: "other" } }],
		fileCascades: [{ id: "f3", hlc: { wall: 450, counter: 0, node: "other" } }],
	});
	const withManifest = (): VaultEntries => ({ ...empty(), manifest: manifest() });

	/** What actually reached the disk, so this cannot pass on in-memory state alone. */
	async function onDisk(h: ReturnType<typeof harness>): Promise<FileManifest> {
		const payload = await h.mutations.readEntriesPayload();
		return {
			files: payload.files,
			fileTombstones: payload.fileTombstones,
			fileCascades: payload.fileCascades,
		};
	}

	it.each([
		...ENTRY_MUTATIONS,
		[
			"setSetting",
			async (h: ReturnType<typeof harness>, s: VaultEntries) =>
				h.mutations.setSetting(s, "pref.theme", "dark"),
		],
	])("%s preserves the manifest, in memory and on disk", async (_name, run) => {
		const h = harness();
		const next = await run(h, withManifest());
		expect(next.manifest).toEqual(manifest());
		expect(await onDisk(h)).toEqual(manifest());
	});

	// A vault with no files must not grow two empty arrays, or every payload written by every
	// existing install gains keys it has no use for.
	it("a vault with no files keeps the payload shape it already has", async () => {
		const h = harness();
		await h.mutations.add(empty(), login("x"));
		const payload = await h.mutations.readEntriesPayload();
		expect(payload).not.toHaveProperty("files");
		expect(payload).not.toHaveProperty("fileTombstones");
	});

	it("the manifest and synced settings survive the same write", async () => {
		const h = harness();
		const start: VaultEntries = {
			...empty(),
			manifest: manifest(),
			settings: { "pref.x": { hlc: { wall: 1, counter: 0, node: "n" }, value: 1 } },
		};
		await h.mutations.add(start, login("x"));
		const payload = await h.mutations.readEntriesPayload();
		expect(payload.files).toEqual(manifest().files);
		expect(payload.settings).toEqual(start.settings);
	});
});

// Each write records which versions it supersedes (docs/sync-conflicts.md, Phase A): an edit only
// the displayed one, a delete every version it can see, and nothing written may drop siblings.
describe("createEntryMutations: version history", () => {
	const at = (wall: number, node: string): Hlc => ({ wall, counter: 0, node });
	const sib = (id: string, wall: number, node = "other"): EncryptedEntry => ({
		id,
		wrappedDek: "old-wd",
		dekIv: "d",
		ciphertext: 'ct:{"type":"note","name":"sibling"}',
		iv: "i",
		hlc: at(wall, node),
		vv: { [node]: at(wall, node) },
	});
	const versionOf = (s: VaultEntries, id: string) => ({
		hlc: s.stamps.get(id)!,
		...s.causal.get(id),
	});

	it("add stamps a version of its own", async () => {
		const h = harness();
		const a = await h.mutations.add(empty(), login("a"));
		const id = a.entries[0]!.id;
		expect(a.causal.get(id)).toEqual({ vv: { "device-a": a.stamps.get(id) } });
		const [onDisk] = (await h.mutations.readEntriesPayload()).entries;
		expect(onDisk!.vv).toEqual({ "device-a": a.stamps.get(id) });
	});

	it("update supersedes only the displayed version", async () => {
		const h = harness();
		const a = await h.mutations.add(empty(), login("a"));
		const id = a.entries[0]!.id;
		const seeded = { ...a, conflicts: [sib(id, 500)] };
		const next = await h.mutations.update(seeded, id, login("a2"));
		expect(next.conflicts).toEqual([sib(id, 500)]);
		expect(isAncestor(versionOf(a, id), versionOf(next, id))).toBe(true);
		expect(isAncestor(sib(id, 500), versionOf(next, id))).toBe(false);
		const disk = await h.mutations.readEntriesPayload();
		expect(disk.conflicts).toEqual([sib(id, 500)]);
		expect(disk.entries[0]!.vv).toEqual(next.causal.get(id)!.vv);
	});

	it("an edit around this device's own sibling is stamped under its fork key", async () => {
		const h = harness();
		const a = await h.mutations.add(empty(), login("a"));
		const id = a.entries[0]!.id;
		// The phone's version is shown; this device's own earlier edit is the sibling.
		const seeded: VaultEntries = {
			...a,
			stamps: new Map([[id, at(5000, "phone")]]),
			causal: new Map([[id, { vv: { phone: at(5000, "phone") } }]]),
			conflicts: [{ ...sib(id, 3000, "device-a") }],
		};
		// A disk of its own, since a save merges into the disk and this state is built by hand, and a
		// clock past its stamps, as a device's is once it has seen them.
		const next = await harness(() => 10_000).mutations.update(seeded, id, login("a2"));
		const stamp = next.stamps.get(id)!;
		expect(stamp.node.startsWith("device-a~")).toBe(true);
		expect(next.causal.get(id)!.vv[stamp.node]).toEqual(stamp);
		expect(next.conflicts).toHaveLength(1);
	});

	it("update of an entry with a legacy version inherits its floor", async () => {
		const h = harness();
		const a = await h.mutations.add(empty(), login("a"));
		const id = a.entries[0]!.id;
		const next = await h.mutations.update({ ...a, causal: new Map() }, id, login("a2"));
		expect(next.causal.get(id)!.floor).toEqual(a.stamps.get(id));
	});

	it("archiving and tagging supersede only the displayed version", async () => {
		const h = harness();
		const a = await h.mutations.add(empty(), login("a"));
		const id = a.entries[0]!.id;
		const seeded = { ...a, conflicts: [sib(id, 500)] };
		const archived = await h.mutations.setArchived(seeded, [id], true);
		expect(archived.conflicts).toEqual([sib(id, 500)]);
		expect(archived.causal.get(id)?.floor).toBeUndefined();
		expect(isAncestor(versionOf(a, id), versionOf(archived, id))).toBe(true);
		expect(isAncestor(sib(id, 500), versionOf(archived, id))).toBe(false);
		const tagged = await h.mutations.setTags(archived, [id], { add: ["work"] });
		expect(tagged.conflicts).toEqual([sib(id, 500)]);
		expect(isAncestor(versionOf(archived, id), versionOf(tagged, id))).toBe(true);
		expect(isAncestor(sib(id, 500), versionOf(tagged, id))).toBe(false);
	});

	it("remove supersedes every sibling and the old tombstone", async () => {
		const h = harness();
		const a = await h.mutations.add(empty(), login("a"));
		const id = a.entries[0]!.id;
		const oldTomb = { hlc: at(300, "z"), vv: { z: at(300, "z") } };
		const seeded: VaultEntries = {
			...a,
			conflicts: [sib(id, 500), sib("other-id", 600)],
			tombstones: new Map([[id, oldTomb.hlc]]),
			tombstoneCausal: new Map([[id, { vv: oldTomb.vv }]]),
		};
		// A disk of its own, holding what a device with this hand-built state would: the other
		// entry's displayed version, which outranks its sibling. A save merges into the disk.
		const fresh = harness();
		await fresh.mutations.writeEntriesBlob({
			entries: [{ ...sib("other-id", 700, "phone"), ciphertext: "unreadable" }],
			tombstones: [],
		});
		const next = await fresh.mutations.remove(seeded, id);
		expect(next.conflicts).toEqual([sib("other-id", 600)]);
		expect(next.causal.has(id)).toBe(false);
		const tomb = { hlc: next.tombstones.get(id)!, ...next.tombstoneCausal.get(id) };
		expect(containsHistory(tomb, sib(id, 500))).toBe(true);
		expect(containsHistory(tomb, versionOf(a, id))).toBe(true);
		expect(containsHistory(tomb, oldTomb)).toBe(true);
		const disk = await fresh.mutations.readEntriesPayload();
		expect(disk.tombstones.find((t) => t.id === id)!.vv).toEqual(tomb.vv);
	});

	it("a write keeps other entries' history on disk", async () => {
		const h = harness();
		const a = await h.mutations.add(empty(), login("a"));
		const b = await h.mutations.add(a, login("b"));
		const [idA, idB] = b.entries.map((e) => e.id) as [string, string];
		await h.mutations.update(b, idB, login("b2"));
		const disk = await h.mutations.readEntriesPayload();
		expect(disk.entries.find((e) => e.id === idA)!.vv).toEqual(b.causal.get(idA)!.vv);
	});

	// Rotation opens the siblings while the old key still exists, then re-seals them under the new
	// one: sealAll runs after the old key is gone, so it can't open them itself.
	it("sealAll re-seals conflicts from plaintext opened before the key rotated", async () => {
		const h = harness();
		const a = await h.mutations.add(empty(), login("a"));
		const id = a.entries[0]!.id;
		const seeded = { ...a, conflicts: [sib(id, 500)] };
		const opened = await h.mutations.openConflicts(seeded);
		expect(opened).toEqual(['{"type":"note","name":"sibling"}']);
		const sealed = await h.mutations.sealAll(seeded, opened);
		const json = new TextDecoder().decode(sealed.entriesCiphertext);
		const payload: EntriesPayload = decodeEntriesPayload(json);
		expect(payload.conflicts).toHaveLength(1);
		expect(payload.conflicts![0]).toMatchObject({
			id,
			hlc: sib(id, 500).hlc,
			vv: sib(id, 500).vv,
			wrappedDek: "wd",
			ciphertext: 'ct:{"type":"note","name":"sibling"}',
		});
	});

	it("vaultEntriesFromPayload keeps vv, floor and conflicts, and stamps only what decrypted", () => {
		const env = (id: string, hlc: Hlc, extra: object = {}): EncryptedEntry => ({
			id,
			wrappedDek: "w",
			dekIv: "d",
			ciphertext: "c",
			iv: "i",
			hlc,
			...extra,
		});
		const payload: EntriesPayload = {
			entries: [
				env("a", at(10, "n"), { vv: { n: at(10, "n") }, floor: at(5, "q") }),
				env("b", at(20, "n")),
				env("gone", at(30, "n")),
			],
			tombstones: [
				{ id: "t", hlc: at(3, "n"), vv: { n: at(3, "n") } },
				{ id: "u", hlc: at(4, "n") },
			],
			conflicts: [sib("a", 1)],
		};
		const decrypted = [
			{ id: "a", type: "note", name: "a" },
			{ id: "b", type: "note", name: "b" },
		] as Entry[];
		const state = vaultEntriesFromPayload(payload, decrypted);
		expect(state.entries).toBe(decrypted);
		expect([...state.stamps.keys()]).toEqual(["a", "b"]);
		expect(state.causal.get("a")).toEqual({ vv: { n: at(10, "n") }, floor: at(5, "q") });
		expect(state.causal.has("b")).toBe(false);
		expect(state.tombstoneCausal.get("t")).toEqual({ vv: { n: at(3, "n") } });
		expect(state.tombstoneCausal.has("u")).toBe(false);
		expect(state.conflicts).toEqual(payload.conflicts);
	});

	it("conflictsOf reports siblings and concurrent deletes from memory", async () => {
		const h = harness();
		const a = await h.mutations.add(empty(), login("a"));
		const id = a.entries[0]!.id;
		expect(conflictsOf(a).size).toBe(0);
		expect(conflictsOf({ ...a, conflicts: [sib(id, 500)] }).get(id)).toEqual({
			versions: 1,
			deleted: false,
		});
		const concurrentDelete: VaultEntries = {
			...a,
			tombstones: new Map([[id, at(400, "z")]]),
			tombstoneCausal: new Map([[id, { vv: { z: at(400, "z") } }]]),
		};
		expect(conflictsOf(concurrentDelete).get(id)).toEqual({ versions: 0, deleted: true });
	});
});

// A resolution supersedes every version held for the entry, siblings and tombstone alike, so the
// conflict disappears on every device it reaches (docs/sync-conflicts.md).
describe("createEntryMutations: resolving a conflict", () => {
	const at = (wall: number, node: string): Hlc => ({ wall, counter: 0, node });
	const sib = (id: string): EncryptedEntry => ({
		id,
		wrappedDek: "w",
		dekIv: "d",
		ciphertext: "s",
		iv: "i",
		hlc: at(500, "other"),
		vv: { other: at(500, "other") },
	});
	const conflicted = async (
		h: ReturnType<typeof harness>,
		data = loginWith("a", { password: "mine" }),
	) => {
		const a = await h.mutations.add(empty(), data);
		const id = a.entries[0]!.id;
		const state: VaultEntries = {
			...a,
			conflicts: [sib(id)],
			tombstones: new Map([[id, at(400, "z")]]),
			tombstoneCausal: new Map([[id, { vv: { z: at(400, "z") } }]]),
		};
		return { state, id };
	};
	const versionOf = (s: VaultEntries, id: string) => ({
		hlc: s.stamps.get(id)!,
		...s.causal.get(id),
	});

	it("keep supersedes every sibling and the tombstone with the displayed content", async () => {
		const h = harness();
		const { state, id } = await conflicted(h);
		expect(conflictsOf(state).get(id)).toEqual({ versions: 1, deleted: true });
		const next = await h.mutations.resolve(state, id, { kind: "keep", superseded: [] });
		expect(next.conflicts).toEqual([]);
		expect(conflictsOf(next).size).toBe(0);
		const content = (e: Entry) => {
			const rest: Record<string, unknown> = { ...e };
			for (const f of PART_STAMP_FIELDS) delete rest[f];
			return rest;
		};
		expect(next.entries.map(content)).toEqual(state.entries.map(content));
		expect(containsHistory(versionOf(next, id), sib(id))).toBe(true);
		expect(next.tombstones.has(id)).toBe(true);
		const disk = await h.mutations.readEntriesPayload();
		expect(disk.conflicts).toBeUndefined();
	});

	// Keeping a version over a delete restores everything the delete removed: each part and item
	// it keeps is a choice made now, not the old write's (docs/sync-conflicts.md, Part stamps).
	it("keeping a version over a delete restamps everything it keeps", async () => {
		let t = 1000;
		const h = harness(() => t);
		const { state, id } = await conflicted(h, loginWith("a", { tags: ["work"], notes: "n" }));
		t = 2000;
		const next = await h.mutations.resolve(state, id, { kind: "keep", superseded: [] });
		const stamp = next.stamps.get(id)!;
		const kept = eff(next.entries[0]!);
		expect(new Set(Object.values(kept.parts))).toEqual(new Set([stamp]));
		expect([...kept.items.tags.values()]).toEqual([[stamp]]);
	});

	it("use writes the sibling's content and keeps the displayed password in the changelog", async () => {
		let t = 1000;
		const h = harness(() => t);
		const { state, id } = await conflicted(h);
		t = 2000;
		const theirs = loginWith("a", { password: "theirs" });
		const next = await h.mutations.resolve(state, id, {
			kind: "use",
			data: theirs,
			superseded: [state.entries[0]!, theirs],
		});
		const e = next.entries[0]!;
		expect(e.type === "login" && e.password).toBe("theirs");
		expect(e.type === "login" && e.passwordChangelog?.map((c) => c.value)).toEqual(["mine"]);
		expect(e.updatedAt).toBe(2000);
		expect(next.conflicts).toEqual([]);
	});

	it("keepBoth adds the sibling as a new entry and resolves the original", async () => {
		const h = harness();
		const { state, id } = await conflicted(h);
		const writes = h.writes();
		const next = await h.mutations.resolve(state, id, {
			kind: "keepBoth",
			data: note("other"),
			superseded: [],
		});
		expect(h.writes()).toBe(writes + 1);
		expect(next.entries.map((e) => e.name)).toEqual(["a", "other"]);
		expect(next.entries[1]!.id).not.toBe(id);
		expect(next.conflicts).toEqual([]);
		expect(conflictsOf(next).size).toBe(0);
	});

	it("resolve is one write and no-ops for an entry that isn't shown", async () => {
		const h = harness();
		const { state, id } = await conflicted(h);
		const writes = h.writes();
		await h.mutations.resolve(state, id, { kind: "keep", superseded: [] });
		expect(h.writes()).toBe(writes + 1);
		expect(await h.mutations.resolve(state, "nope", { kind: "keep", superseded: [] })).toBe(state);
	});

	// Resolving must not lose a credential: every discarded version's password, and its own
	// changelog rows, go into the kept entry's changelog (final review, finding B2).
	it("keep folds a discarded version's password and changelog into the changelog", async () => {
		let t = 1000;
		const h = harness(() => t);
		const { state, id } = await conflicted(h);
		t = 3000;
		const theirs = loginWith("a", {
			password: "theirs",
			passwordChangelog: [{ value: "older-theirs", changedAt: 1500 }],
		});
		const next = await h.mutations.resolve(state, id, { kind: "keep", superseded: [theirs] });
		const e = next.entries[0]!;
		expect(e.type === "login" && e.password).toBe("mine");
		expect(e.type === "login" && e.passwordChangelog?.map((c) => c.value)).toEqual([
			"theirs",
			"older-theirs",
		]);
	});

	it("use keeps the chosen version's own changelog as well as the shown password", async () => {
		let t = 1000;
		const h = harness(() => t);
		const { state, id } = await conflicted(h);
		t = 3000;
		const theirs = loginWith("a", {
			password: "theirs",
			passwordChangelog: [{ value: "phone-interim", changedAt: 2000 }],
		});
		const next = await h.mutations.resolve(state, id, {
			kind: "use",
			data: theirs,
			superseded: [state.entries[0]!, theirs],
		});
		const values =
			next.entries[0]!.type === "login"
				? next.entries[0]!.passwordChangelog?.map((c) => c.value)
				: [];
		expect(values).toEqual(["mine", "phone-interim"]);
	});
});

// Every write records which parts it changed (docs/sync-conflicts.md, Phase B), so two devices'
// edits to different parts can later combine.
describe("createEntryMutations: part stamps", () => {
	const at = (wall: number, node = "device-a"): Hlc => ({ wall, counter: 0, node });
	const stampOf = (s: VaultEntries, id: string) => s.stamps.get(id)!;

	it("add and import stamp every part at the write's stamp", async () => {
		let t = 1000;
		const h = harness(() => t);
		const a = await h.mutations.add(empty(), loginWith("a", { tags: ["work"] }));
		const e = a.entries[0]!;
		const s = stampOf(a, e.id);
		expect(eff(e).parts).toEqual({ name: s, credential: s });
		expect(eff(e).items.tags).toEqual(new Map([["work", [s]]]));
		expect(e.partStampsAt).toEqual(s);
		t = 2000;
		const foreign = {
			...loginWith("b"),
			partStamps: { name: at(1, "elsewhere") },
			partStampsAt: at(1, "elsewhere"),
		};
		const imported = await h.mutations.importMany(a, [foreign as EntryData]);
		const b = imported.entries[1]!;
		expect(eff(b).parts.name).toEqual(stampOf(imported, b.id));
		expect(b.partStampsAt).toEqual(stampOf(imported, b.id));
	});

	it("update restamps only the parts it changed", async () => {
		let t = 1000;
		const h = harness(() => t);
		const a = await h.mutations.add(empty(), loginWith("a", { notes: "x" }));
		const id = a.entries[0]!.id;
		const first = stampOf(a, id);
		t = 2000;
		const next = await h.mutations.update(a, id, loginWith("a", { notes: "y" }));
		const second = stampOf(next, id);
		expect(eff(next.entries[0]!).parts).toEqual({ name: first, notes: second, credential: first });
		expect(next.entries[0]!.partStampsAt).toEqual(second);
		const [onDisk] = (await h.mutations.readEntriesPayload()).entries;
		expect(onDisk!.ciphertext).toContain('"partStampsAt"');
	});

	it("archive stamps archivedAt and tagging stamps the tags it added", async () => {
		let t = 1000;
		const h = harness(() => t);
		const a = await h.mutations.add(empty(), loginWith("a"));
		const id = a.entries[0]!.id;
		const first = stampOf(a, id);
		t = 2000;
		const archived = await h.mutations.setArchived(a, [id], true);
		expect(eff(archived.entries[0]!).parts.archivedAt).toEqual(stampOf(archived, id));
		expect(eff(archived.entries[0]!).parts.name).toEqual(first);
		t = 3000;
		const tagged = await h.mutations.setTags(archived, [id], { add: ["work"] });
		expect(eff(tagged.entries[0]!).items.tags).toEqual(new Map([["work", [stampOf(tagged, id)]]]));
		expect(tagged.entries[0]!.partStampsAt).toEqual(stampOf(tagged, id));
	});

	it("resolve keeps the kept content's stamps and sets partStampsAt to the new stamp", async () => {
		let t = 1000;
		const h = harness(() => t);
		const a = await h.mutations.add(empty(), loginWith("a"));
		const id = a.entries[0]!.id;
		const first = stampOf(a, id);
		t = 2000;
		const next = await h.mutations.resolve(a, id, { kind: "keep", superseded: [] });
		expect(next.entries[0]!.partStamps).toEqual({ name: first, credential: first });
		expect(next.entries[0]!.partStampsAt).toEqual(stampOf(next, id));
	});

	it("resolve restamps the parts a superseded version disagreed with", async () => {
		let t = 1000;
		const h = harness(() => t);
		const a = await h.mutations.add(empty(), loginWith("a"));
		const id = a.entries[0]!.id;
		const first = stampOf(a, id);
		t = 2000;
		const kept = await h.mutations.resolve(a, id, {
			kind: "keep",
			superseded: [loginWith("a", { notes: "theirs" })],
		});
		expect(eff(kept.entries[0]!).parts).toEqual({
			name: first,
			credential: first,
			notes: stampOf(kept, id),
		});
		t = 3000;
		// Keeping both: the chosen version became a copy, so the original chose against it too.
		const both = await h.mutations.resolve(a, id, {
			kind: "keepBoth",
			data: loginWith("b"),
			superseded: [],
		});
		expect(eff(both.entries[0]!).parts.name).toEqual(stampOf(both, id));
	});

	it("an edit around its own sibling stamps parts with its fork-key stamp", async () => {
		const h = harness();
		const a = await h.mutations.add(empty(), loginWith("a"));
		const id = a.entries[0]!.id;
		const seeded: VaultEntries = {
			...a,
			stamps: new Map([[id, at(5000, "phone")]]),
			causal: new Map([[id, { vv: { phone: at(5000, "phone") } }]]),
			conflicts: [
				{
					id,
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "s",
					iv: "i",
					hlc: at(3000),
					vv: { "device-a": at(3000) },
				},
			],
		};
		// A disk of its own, since a save merges into the disk and this state is built by hand, and a
		// clock past its stamps, as a device's is once it has seen them.
		const next = await harness(() => 10_000).mutations.update(seeded, id, loginWith("a2"));
		const stamp = stampOf(next, id);
		expect(stamp.node.startsWith("device-a~")).toBe(true);
		expect(eff(next.entries[0]!).parts.name).toEqual(stamp);
		expect(next.entries[0]!.partStampsAt).toEqual(stamp);
	});
});

// The edit form keeps the values it opened with, so its save supersedes the version it opened,
// not whatever is displayed by then (docs/sync-conflicts.md, "Saving the edit form").
describe("createEntryMutations: saving from the version the form opened", () => {
	const at = (wall: number, node: string): Hlc => ({ wall, counter: 0, node });

	/** `id` written here as A, then replaced by the phone's B the way a sync would. */
	async function openedThenReplaced() {
		let t = 1000;
		const h = harness(() => t);
		const a = await h.mutations.add(empty(), loginWith("a"));
		const id = a.entries[0]!.id;
		const opened: OpenedVersion = {
			hlc: a.stamps.get(id)!,
			...a.causal.get(id),
			data: a.entries[0]!,
		};
		const theirs = at(2000, "phone");
		const shown = a.entries[0]!;
		const replaced: VaultEntries = {
			...a,
			entries: [
				{
					...shown,
					notes: "theirs",
					partStamps: { ...shown.partStamps, notes: theirs },
					partStampsAt: theirs,
				} as Entry,
			],
			stamps: new Map([[id, theirs]]),
			causal: new Map([[id, { vv: { ...a.causal.get(id)!.vv, phone: theirs } }]]),
		};
		t = 3000;
		return { h, a, id, opened, replaced, theirs };
	}

	it("a save from a version no longer displayed becomes a sibling of the one that is", async () => {
		const { h, id, opened, replaced, theirs } = await openedThenReplaced();
		const next = await h.mutations.update(
			replaced,
			id,
			loginWith("a", { password: "mine" }),
			opened,
		);
		const save = { hlc: next.stamps.get(id)!, ...next.causal.get(id) };
		expect(next.entries[0]).toMatchObject({ password: "mine" });
		expect(next.conflicts.map((e) => e.hlc)).toEqual([theirs]);
		expect(JSON.parse(next.conflicts[0]!.ciphertext.slice(3))).toMatchObject({ notes: "theirs" });
		expect(next.conflicts[0]!.vv).toEqual(replaced.causal.get(id)!.vv);
		expect(isAncestor(opened, save)).toBe(true);
		expect(isAncestor({ hlc: theirs, ...replaced.causal.get(id) }, save)).toBe(false);
		expect(conflictsOf(next).get(id)).toEqual({ versions: 1, deleted: false });
		const onDisk = await h.mutations.readEntriesPayload();
		expect(onDisk.conflicts?.map((e) => e.hlc)).toEqual([theirs]);
	});

	it("refuses a version opened on another entry", async () => {
		const { h, a, id, opened } = await openedThenReplaced();
		const elsewhere = { ...opened, data: { ...opened.data, id: "another-entry" } };
		await expect(h.mutations.update(a, id, loginWith("a"), elsewhere)).rejects.toThrow();
	});

	it("a save from the displayed version works as before", async () => {
		const { h, a, id, opened } = await openedThenReplaced();
		const next = await h.mutations.update(a, id, loginWith("a", { password: "mine" }), opened);
		expect(next.conflicts).toEqual([]);
		expect(isAncestor(opened, { hlc: next.stamps.get(id)!, ...next.causal.get(id) })).toBe(true);
	});

	it("the save restamps only parts it changed relative to the version opened", async () => {
		const { h, id, opened, replaced } = await openedThenReplaced();
		const next = await h.mutations.update(
			replaced,
			id,
			loginWith("a", { password: "mine" }),
			opened,
		);
		const saved = next.entries[0] as Entry & LoginEntryData;
		expect(eff(saved).parts).toEqual({ name: opened.hlc, credential: next.stamps.get(id) });
		expect(saved.passwordChangelog?.map((c) => c.value)).toEqual(["p"]);
	});

	it("a save from a version that became a sibling supersedes it", async () => {
		const { h, a, id, opened, theirs } = await openedThenReplaced();
		// The phone's B is concurrent with A and won the display; A was moved aside, sealed.
		const shown = a.entries[0]!;
		const sealedA = {
			id,
			wrappedDek: "wd",
			dekIv: "di",
			iv: "iv",
			ciphertext: `ct:${JSON.stringify({ ...shown, id: undefined })}`,
			hlc: opened.hlc,
			vv: opened.vv,
		} as EncryptedEntry;
		const sideways: VaultEntries = {
			...a,
			entries: [{ ...shown, notes: "theirs" } as Entry],
			stamps: new Map([[id, theirs]]),
			causal: new Map([[id, { vv: { phone: theirs } }]]),
			conflicts: [sealedA],
		};
		const next = await h.mutations.update(
			sideways,
			id,
			loginWith("a", { password: "mine" }),
			opened,
		);
		expect(next.conflicts.map((e) => e.hlc)).toEqual([theirs]);
	});
});

describe("two writers on one vault", () => {
	const writers = () => {
		const disk = vaultDisk();
		return { disk, a: harness(() => 1000, "a", disk), b: harness(() => 1000, "b", disk) };
	};
	/** What the disk holds, read past the fake outer layer. */
	const onDisk = (disk: { bytes: Uint8Array }): EntriesPayload =>
		decodeEntriesPayload(new TextDecoder().decode(decodeVaultBlob(disk.bytes).entriesCiphertext));
	const names = (entries: readonly EncryptedEntry[]) =>
		entries.map((e) => (JSON.parse(e.ciphertext.slice(3)) as { name: string }).name).sort();

	it("a save from a stale copy keeps what another writer saved", async () => {
		const { disk, a, b } = writers();
		await a.mutations.add(empty(), login("x"));
		const seen = await b.mutations.add(empty(), login("y"));
		expect(names(onDisk(disk).entries)).toEqual(["x", "y"]);
		expect(seen.entries.map((e) => e.name).sort()).toEqual(["x", "y"]);
	});

	it("a stale save keeps another writer's synced setting", async () => {
		const { disk, a, b } = writers();
		await a.mutations.setSetting(empty(), "pref.mailbox", { kind: "hosted" });
		await b.mutations.add(empty(), login("y"));
		expect(onDisk(disk).settings?.["pref.mailbox"]?.value).toEqual({ kind: "hosted" });
	});

	it("two edits of one entry from the same start are kept as siblings", async () => {
		const { disk, a, b } = writers();
		const start = await a.mutations.add(empty(), login("e"));
		const id = start.entries[0]!.id;
		await a.mutations.update(start, id, loginWith("e", { username: "from-a" }));
		await b.mutations.update(start, id, loginWith("e", { username: "from-b" }));
		const payload = onDisk(disk);
		expect(payload.entries.filter((e) => e.id === id)).toHaveLength(1);
		expect((payload.conflicts ?? []).filter((e) => e.id === id)).toHaveLength(1);
	});

	it("a save into a vault it can't read fails, and writes nothing", async () => {
		const { a } = writers();
		const start = await a.mutations.add(empty(), login("e"));
		a.crypto.decryptWithVek = async () => {
			throw new Error("not this vault's key");
		};
		const before = a.writes();
		await expect(a.mutations.add(start, login("x"))).rejects.toThrow("not this vault's key");
		expect(a.writes()).toBe(before);
	});

	it("an untouched entry edited from a stale copy is a clean edit", async () => {
		const { disk, a, b } = writers();
		const start = await a.mutations.add(empty(), login("e"));
		const id = start.entries[0]!.id;
		await a.mutations.add(start, login("x"));
		await b.mutations.update(start, id, loginWith("e", { username: "from-b" }));
		const payload = onDisk(disk);
		expect(names(payload.entries)).toEqual(["e", "x"]);
		expect(payload.conflicts ?? []).toHaveLength(0);
	});
});

describe("createEntryMutations: two windows on one vault", () => {
	const names = (entries: { name: string }[]) => entries.map((e) => e.name).sort();
	/** Both windows loaded, and what each holds. */
	async function opened() {
		const w = twoWindows();
		return { ...w, one: await w.first.load(), two: await w.second.load() };
	}

	it("a save from a stale window keeps what the other window saved", async () => {
		const { first, second, one, two } = await opened();
		await first.mutations.add(one, login("Saved first"));
		await second.mutations.add(two, login("Saved second"));
		const onDisk = await first.load();
		expect(names(onDisk.entries)).toEqual(["Saved first", "Saved second"]);
	});

	it("a save that can't get its turn writes nothing, then or later, and can be tried again", async () => {
		const { first, one, disk } = await opened();
		const before = disk.bytes;
		let letGo!: () => void;
		const stuck = withVaultWriteLock(() => new Promise<void>((resolve) => (letGo = resolve)));
		await expect(first.mutations.add(one, login("Refused"))).rejects.toThrow("busy");
		letGo();
		await stuck;
		await withVaultWriteLock(async () => {});
		expect(disk.bytes).toBe(before);

		await first.mutations.add(one, login("Second try"));
		expect(names((await first.load()).entries)).toEqual(["Second try"]);
	});

	it("a delete in the other window stays deleted", async () => {
		const { first, second, one } = await opened();
		const added = await first.mutations.add(one, login("Short lived"));
		const stale = await second.load();
		const id = added.entries[0]?.id as string;
		await first.mutations.remove(added, id);

		await second.mutations.add(stale, login("Saved second"));

		const onDisk = await first.load();
		expect(names(onDisk.entries)).toEqual(["Saved second"]);
		expect(onDisk.tombstones.has(id)).toBe(true);
	});

	it("an edit in the other window survives a save of another entry", async () => {
		const { first, second, one } = await opened();
		const added = await first.mutations.add(one, login("Mine"));
		const stale = await second.load();
		const id = added.entries[0]?.id as string;
		await first.mutations.update(added, id, loginWith("Mine", { password: "changed" }));

		await second.mutations.add(stale, login("Other"));

		const onDisk = await first.load();
		const mine = onDisk.entries.find((e) => e.id === id) as { password?: string };
		expect(mine.password).toBe("changed");
		expect(onDisk.conflicts).toEqual([]);
	});

	it("a setting from the other window survives", async () => {
		const { first, second, one, two } = await opened();
		await first.mutations.setSetting(one, "pref.aliasProvider", { provider: "addy" });
		await second.mutations.add(two, login("Other"));
		const onDisk = await first.load();
		expect(onDisk.settings?.["pref.aliasProvider"]?.value).toEqual({ provider: "addy" });
	});

	it("its own change wins over the same entry's unchanged copy on disk", async () => {
		const { first, second, one } = await opened();
		const added = await first.mutations.add(one, login("Mine"));
		const stale = await second.load();
		const id = added.entries[0]?.id as string;
		await first.mutations.add(added, login("Unrelated"));

		await second.mutations.update(stale, id, loginWith("Mine", { notes: "from the second" }));

		const onDisk = await first.load();
		const mine = onDisk.entries.find((e) => e.id === id) as { notes?: string };
		expect(mine.notes).toBe("from the second");
		expect(names(onDisk.entries)).toEqual(["Mine", "Unrelated"]);
	});

	it("keeps its own copy where the disk's has the same stamp, as with a use recorded here", async () => {
		const { first, second, one } = await opened();
		const added = await first.mutations.add(one, login("Mine"));
		const stale = await second.load();
		const id = added.entries[0]?.id as string;
		await first.mutations.add(added, login("Unrelated"));

		await second.mutations.touch(stale, id);

		const onDisk = await first.load();
		const mine = onDisk.entries.find((e) => e.id === id) as { lastUsedAt?: number };
		expect(mine.lastUsedAt).toBeDefined();
	});

	it("asks for a reload after merging, and already holds what it merged", async () => {
		const { first, second, one, two } = await opened();
		await first.mutations.add(one, login("Saved first"));

		const afterMerge = await second.mutations.add(two, login("Saved second"));
		expect(second.reloads()).toBe(1);
		expect(names(afterMerge.entries)).toEqual(["Saved first", "Saved second"]);

		// It knows the disk it left, so the next save has nothing to merge.
		await second.mutations.add(afterMerge, login("Saved third"));
		expect(second.reloads()).toBe(1);
		expect(names((await first.load()).entries)).toEqual([
			"Saved first",
			"Saved second",
			"Saved third",
		]);
	});

	it("asks for that reload last, after the index, which the caller's commit follows", async () => {
		const { first, second, one, two } = await opened();
		await first.mutations.add(one, login("Saved first"));
		let reloadsDuringIndex = -1;
		second.duringIndex.run = async () => {
			reloadsDuringIndex = second.reloads();
		};
		await second.mutations.add(two, login("Saved second"));
		expect(reloadsDuringIndex).toBe(0);
		expect(second.reloads()).toBe(1);
	});

	it("compares the state it is writing, whatever a reload has since seen", async () => {
		const { first, second, one, two } = await opened();
		await first.mutations.add(one, login("Saved first"));
		// Heard of it and reloaded, while this snapshot, taken before, was on its way to the disk.
		await second.load();
		await second.mutations.add(two, login("From the old snapshot"));
		expect(names((await first.load()).entries)).toEqual(["From the old snapshot", "Saved first"]);
	});

	it("needs no merge or reload when nothing else wrote", async () => {
		const { first, one } = await opened();
		const decrypt = vi.spyOn(first.crypto, "decryptWithVek");
		const open = vi.spyOn(first.crypto, "decryptEntries");
		const added = await first.mutations.add(one, login("One"));
		const again = await first.mutations.add(added, login("Two"));
		await first.mutations.remove(again, again.entries[0]?.id as string);
		expect(first.reloads()).toBe(0);
		// The key check: what each save sealed, and the file it goes over, which the first has none of.
		// A merge opens the versions it finds too.
		expect(decrypt).toHaveBeenCalledTimes(5);
		expect(open.mock.calls.map(([sealed]) => sealed.length)).toEqual([1, 1, 1]);
	});

	it("writes nothing under a key that doesn't open the file, though the disk hasn't moved", async () => {
		const { first, one, disk } = await opened();
		const added = await first.mutations.add(one, login("One"));
		const before = disk.bytes;
		vi.spyOn(first.crypto, "decryptWithVek").mockRejectedValue(new Error("wrong key"));
		await expect(first.mutations.add(added, login("Two"))).rejects.toThrow("Refusing to write");
		expect(disk.bytes).toBe(before);
	});

	it("carries what it wrote as what the disk holds", async () => {
		const { first, one, disk } = await opened();
		const added = await first.mutations.add(one, login("One"));
		expect(added.diskSeen).toEqual(decodeVaultBlob(disk.bytes).entriesCiphertext);
	});

	it("merges when it has no record of the disk at all", async () => {
		const { first, second, one, two } = await opened();
		await first.mutations.add(one, login("Saved first"));
		await second.mutations.add({ ...two, diskSeen: null }, login("Saved second"));
		expect(names((await first.load()).entries)).toEqual(["Saved first", "Saved second"]);
	});

	it("still merges where a platform doesn't track the disk, and asks no reload", async () => {
		const { first, second, one } = await opened();
		const { diskSeen: _diskSeen, ...untracked } = one;
		await first.mutations.add(one, login("Saved first"));
		const written = await second.mutations.add(untracked, login("Saved second"));
		expect(names(written.entries)).toEqual(["Saved first", "Saved second"]);
		expect(second.reloads()).toBe(0);
		expect(written).not.toHaveProperty("diskSeen");
	});

	it("tells other windows once it's on disk, even if the index then refuses", async () => {
		const { first, one } = await opened();
		first.duringIndex.run = async () => {
			throw new Error("no lease");
		};
		await expect(first.mutations.add(one, login("One"))).rejects.toThrow("no lease");
		expect(first.notified.count).toBe(1);
	});

	it("writes nothing when the other window's save can't be opened", async () => {
		const { first, second, one, two, disk } = await opened();
		await first.mutations.add(one, login("Saved first"));
		const before = disk.bytes;
		vi.spyOn(second.crypto, "decryptWithVek").mockRejectedValue(new Error("wrong key"));
		await expect(second.mutations.add(two, login("Saved second"))).rejects.toThrow("wrong key");
		expect(disk.bytes).toBe(before);
	});

	it("tells other windows after each save, and not after a failed one", async () => {
		const { first, one } = await opened();
		const added = await first.mutations.add(one, login("One"));
		expect(first.notified.count).toBe(1);
		await first.mutations.add(added, login("Two"));
		expect(first.notified.count).toBe(2);
		vi.spyOn(first.crypto, "encryptWithVek").mockRejectedValue(new Error("no key"));
		await expect(first.mutations.add(added, login("Three"))).rejects.toThrow("no key");
		expect(first.notified.count).toBe(2);
	});
});

// Rotate secret and Pair again seal the vault again under a new key, every version and attachment
// key at the stamp it had. A window that read it before still holds what the old key sealed.
describe("a save from a copy read before the vault's key changed", () => {
	const at = (wall: number, node: string): Hlc => ({ wall, counter: 0, node });

	/** One window's copy of a vault with a conflict and an attachment, its key changed since. */
	async function stale() {
		const { first, second, disk } = twoWindows();
		const version = async (id: string, name: string, node: string) => ({
			id,
			...(await first.crypto.encryptEntry(JSON.stringify(login(name)))),
			hlc: at(1, node),
			vv: { [node]: at(1, node) },
		});
		await first.mutations.writeEntriesBlob({
			// First, the one the mutations below change.
			entries: [
				await version("first", "First", "x"),
				await version("bank", "Bank", "x"),
				await version("mail", "Mail", "x"),
			],
			conflicts: [await version("bank", "Bank, elsewhere", "w")],
			tombstones: [],
			files: [fileRecord({ id: "f1", entryId: "mail", wrappedFek: "ct:f1" })],
		});
		const held = await second.load();
		/** What the file holds that the key loaded now doesn't open, and the names of what it does. */
		const onDisk = async () => {
			const p = await first.mutations.readEntriesPayload();
			const versions = [...p.entries, ...(p.conflicts ?? [])];
			const opened = await first.crypto.decryptEntries(versions);
			return {
				lost: [
					...versions.filter((_, i) => opened[i] === null).map((e) => e.id),
					...(p.files ?? []).filter((f) => !fileOpens(disk)(f)).map((f) => f.id),
				],
				names: opened.flatMap((json) => (json ? [JSON.parse(json).name as string] : [])).sort(),
				files: (p.files ?? []).map((f) => f.id),
				payload: p,
			};
		};
		return { first, second, disk, held, onDisk };
	}

	it.each(ENTRY_MUTATIONS)("%s leaves its siblings and attachments opening", async (_name, run) => {
		const { second, disk, held, onDisk } = await stale();
		await changeKey(disk);
		const next = await run(second, held);
		const now = await onDisk();
		expect(now.lost).toEqual([]);
		expect(now.names).toEqual(expect.arrayContaining(["Bank", "Bank, elsewhere", "Mail"]));
		expect(now.files).toEqual(["f1"]);
		// Nor does what it holds from here on, which the next save writes as it is.
		expect(next.conflicts).toEqual(now.payload.conflicts);
		expect(next.manifest?.files).toEqual(now.payload.files);
	});

	it("still keeps a use it recorded, under the stamp the entry has", async () => {
		const { second, disk, held, onDisk } = await stale();
		await changeKey(disk);
		await second.mutations.touch(held, "mail");
		const { payload } = await onDisk();
		const mail = payload.entries.find((e) => e.id === "mail");
		const [json] = await second.crypto.decryptEntries([mail as EncryptedEntry]);
		expect(mail?.hlc).toEqual(at(1, "x"));
		expect(JSON.parse(json as string).lastUsedAt).toBeDefined();
	});

	it("keeps the version a sync brought during an edit, sealed before the change", async () => {
		const { second, disk, held, onDisk } = await stale();
		const mail = held.entries.find((e) => e.id === "mail") as Entry;
		const opened: OpenedVersion = { hlc: at(0, "x"), data: mail };
		// What is shown now is sealed as a sibling of the save before the save gets its turn.
		const { encryptEntry } = second.crypto;
		second.crypto.encryptEntry = async (json) => {
			second.crypto.encryptEntry = encryptEntry;
			const sealed = await encryptEntry(json);
			await changeKey(disk);
			return sealed;
		};
		await second.mutations.update(held, "mail", loginWith("Mail, edited"), opened);
		const now = await onDisk();
		expect(now.lost).toEqual([]);
		expect(now.names).toEqual(["Bank", "Bank, elsewhere", "First", "Mail", "Mail, edited"]);
	});

	it("seals everything again from it when the key changes once more", async () => {
		const { second, disk, held, onDisk } = await stale();
		await changeKey(disk);
		const merged = await second.mutations.withDisk(held);
		// What rotating reads while the key still opens it.
		expect(await second.mutations.openConflicts(merged)).not.toContain(null);
		expect(merged.manifest?.files?.every(fileOpens(disk))).toBe(true);
		expect((await onDisk()).lost).toEqual([]);
	});
});

describe("createEntryMutations: a password change saved first", () => {
	const loginOf = (e: Entry | undefined) => e as (Entry & LoginEntryData) | undefined;
	const openedOf = (s: VaultEntries, id: string): OpenedVersion => ({
		hlc: s.stamps.get(id)!,
		...s.causal.get(id),
		data: s.entries.find((e) => e.id === id)!,
	});
	it("moves the old password into the changelog when saved from the version it opened", async () => {
		const h = harness(() => 5000);
		const added = await h.mutations.add(empty(), loginWith("a", { password: "old" }));
		const id = added.entries[0]!.id;
		const next = await h.mutations.update(
			added,
			id,
			loginWith("a", { password: "new" }),
			openedOf(added, id),
		);
		expect(next.conflicts).toEqual([]);
		expect(loginOf(next.entries[0])).toMatchObject({
			password: "new",
			passwordChangelog: [{ value: "old", changedAt: 5000 }],
		});
	});

	it("keeps both passwords when another writer changed the password meanwhile", async () => {
		const disk = vaultDisk();
		const a = harness(() => 1000, "a", disk);
		const b = harness(() => 1000, "b", disk);
		const start = await a.mutations.add(empty(), loginWith("a", { password: "old" }));
		const id = start.entries[0]!.id;
		await a.mutations.update(
			start,
			id,
			loginWith("a", { password: "theirs" }),
			openedOf(start, id),
		);
		await b.mutations.update(start, id, loginWith("a", { password: "mine" }), openedOf(start, id));
		const payload = decodeEntriesPayload(
			new TextDecoder().decode(decodeVaultBlob(disk.bytes).entriesCiphertext),
		);
		const versions = [...payload.entries, ...(payload.conflicts ?? [])]
			.filter((e) => e.id === id)
			.map((e) => JSON.parse(e.ciphertext.slice(3)) as LoginEntryData);
		const kept = new Set(
			versions.flatMap((v) => [v.password, ...(v.passwordChangelog ?? []).map((c) => c.value)]),
		);
		expect(kept).toEqual(new Set(["old", "theirs", "mine"]));
	});

	it("leaves the caller's state untouched when the write fails, and a retry succeeds", async () => {
		const h = harness(() => 5000);
		const added = await h.mutations.add(empty(), loginWith("a", { password: "old" }));
		const id = added.entries[0]!.id;
		const before = structuredClone(added);
		const opened = openedOf(added, id);
		vi.spyOn(h.crypto, "encryptWithVek").mockRejectedValueOnce(new Error("no key"));
		await expect(
			h.mutations.update(added, id, loginWith("a", { password: "new" }), opened),
		).rejects.toThrow("no key");
		expect(added).toEqual(before);
		const next = await h.mutations.update(added, id, loginWith("a", { password: "new" }), opened);
		expect(next.conflicts).toEqual([]);
		expect(loginOf(next.entries[0])).toMatchObject({
			password: "new",
			passwordChangelog: [{ value: "old", changedAt: 5000 }],
		});
	});
});
