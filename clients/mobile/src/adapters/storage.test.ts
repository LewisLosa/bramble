import { bytesToBase64 } from "@core/util/bytes";
import { VAULT_REGISTRY_KEY, type VaultRegistry } from "@core/vault/vault-registry";
import { afterEach, describe, expect, it, vi } from "vitest";

// In-memory native filesystem (path -> base64 data) and Preferences (key -> string), so the
// migration can be exercised without a device. Persist across resetModules so a test can drive the
// migration then re-load (a fresh service-worker context) over the same store.
const { files, prefs, tear } = vi.hoisted(() => ({
	files: new Map<string, string>(),
	prefs: new Map<string, string>(),
	// When on, every write leaves a truncated file and throws: the app killed mid-write.
	tear: { on: false, rename: false, replace: false },
}));

vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => true } }));
vi.mock("../native-crypto", () => ({
	nativeFileCrypto: {
		replaceFile: async ({ from, to }: { from: string; to: string }) => {
			if (tear.replace) throw new Error("killed before the replace");
			const name = (path: string) => path.replace("/data/", "");
			const data = files.get(name(from));
			if (data === undefined) throw new Error("not found");
			files.set(name(to), data);
			files.delete(name(from));
		},
	},
}));

vi.mock("@capacitor/filesystem", () => ({
	Directory: { Data: "DATA" },
	Encoding: { UTF8: "utf8" },
	Filesystem: {
		stat: async ({ path }: { path: string }) => {
			if (!files.has(path)) throw new Error("not found");
			return { type: "file" };
		},
		getUri: async ({ path }: { path: string }) => ({ uri: `file:///data/${path}` }),
		readFile: async ({ path }: { path: string }) => {
			if (!files.has(path)) throw new Error("not found");
			return { data: files.get(path) };
		},
		writeFile: async ({ path, data }: { path: string; data: string }) => {
			if (tear.on) {
				files.set(path, data.slice(0, 3));
				throw new Error("killed mid-write");
			}
			// The plugin writes in place: emptied, then filled.
			files.set(path, "");
			await Promise.resolve();
			files.set(path, data);
		},
		rename: async ({ from, to }: { from: string; to: string }) => {
			if (tear.rename) throw new Error("killed before the rename");
			const data = files.get(from);
			if (data === undefined) throw new Error("not found");
			// On Android the plugin deletes the destination before it renames.
			files.delete(to);
			await Promise.resolve();
			files.set(to, data);
			files.delete(from);
		},
		deleteFile: async ({ path }: { path: string }) => {
			files.delete(path);
		},
	},
}));
vi.mock("@capacitor/preferences", () => ({
	Preferences: {
		get: async ({ key }: { key: string }) => ({ value: prefs.get(key) ?? null }),
		set: async ({ key, value }: { key: string; value: string }) => {
			prefs.set(key, value);
		},
		remove: async ({ key }: { key: string }) => {
			prefs.delete(key);
		},
	},
}));

const VAULT_FILE = "vault.vlt1";
const REG_KEY = `meta:${VAULT_REGISTRY_KEY}`;
const nf = (id: string) => `vault-${id}.vlt1`; // namespaced blob file

async function loadStorage() {
	vi.resetModules();
	return (await import("./storage")).mobileStorage;
}
const reg = (): VaultRegistry => JSON.parse(prefs.get(REG_KEY)!) as VaultRegistry;
const firstId = () => reg().vaults[0]!.id;

afterEach(() => {
	files.clear();
	prefs.clear();
	vi.clearAllMocks();
});

describe("mobile one-time namespacing migration", () => {
	it("fresh install: writes an empty registry, no vault", async () => {
		const storage = await loadStorage();
		await storage.hasVaultHandle();
		expect(reg().vaults).toEqual([]);
	});

	it("copies the blob file + Preferences sync keys to `:<id>`, but leaves the secure-store device keys alone", async () => {
		const blob = bytesToBase64(new Uint8Array([7, 7, 7]));
		files.set(VAULT_FILE, blob);
		prefs.set("meta:sync.group", JSON.stringify({ groupKey: "gk" }));
		prefs.set("meta:sync.deviceId", JSON.stringify("dev-1"));
		prefs.set("meta:sync.lastSyncedAt", JSON.stringify(1_700_000_000_000));
		// A legacy plaintext keypair copy: the migration must NOT touch it (sync-manager migrates it
		// into secure storage on next read; deleting it would lose the device identity).
		prefs.set("meta:sync.deviceKeypair", JSON.stringify({ privateKey: "p", publicKey: "P" }));

		const storage = await loadStorage();
		await storage.hasVaultHandle();

		const id = firstId();
		expect(files.get(nf(id))).toBe(blob);
		expect(prefs.get(`meta:sync.group:${id}`)).toBe(JSON.stringify({ groupKey: "gk" }));
		expect(prefs.get(`meta:sync.deviceId:${id}`)).toBe(JSON.stringify("dev-1"));
		expect(prefs.get(`meta:sync.lastSyncedAt:${id}`)).toBe(JSON.stringify(1_700_000_000_000));
		// Flat blob + migrated Preferences keys removed.
		expect(files.has(VAULT_FILE)).toBe(false);
		expect(prefs.has("meta:sync.group")).toBe(false);
		expect(prefs.has("meta:sync.deviceId")).toBe(false);
		expect(prefs.has("meta:sync.lastSyncedAt")).toBe(false);
		// The device keypair is left exactly where it was - not namespaced, not deleted.
		expect(prefs.get("meta:sync.deviceKeypair")).toBe(
			JSON.stringify({ privateKey: "p", publicKey: "P" }),
		);
		expect(prefs.has(`meta:sync.deviceKeypair:${id}`)).toBe(false);
		expect("legacyBlobVaultId" in reg()).toBe(false);
		expect(bytesToBase64(await storage.readVaultBlob())).toBe(blob);
	});

	it("raw-reads a stored legacyBlobVaultId to finish an existing multi-vault install", async () => {
		const blob = bytesToBase64(new Uint8Array([4, 2]));
		files.set(VAULT_FILE, blob);
		prefs.set("meta:sync.group", JSON.stringify({ groupKey: "gk" }));
		prefs.set(
			REG_KEY,
			JSON.stringify({
				vaults: [{ id: "v", label: "Personal", createdAt: 1 }],
				legacyBlobVaultId: "v",
			}),
		);

		const storage = await loadStorage();
		await storage.hasVaultHandle();

		expect(files.get(nf("v"))).toBe(blob);
		expect(prefs.get("meta:sync.group:v")).toBe(JSON.stringify({ groupKey: "gk" }));
		expect(files.has(VAULT_FILE)).toBe(false);
		expect("legacyBlobVaultId" in reg()).toBe(false);
		expect(reg().vaults.map((v) => v.id)).toEqual(["v"]);
	});

	it("is idempotent on the already-namespaced registry", async () => {
		files.set(VAULT_FILE, bytesToBase64(new Uint8Array([1, 2])));
		prefs.set("meta:sync.group", JSON.stringify({ groupKey: "gk" }));
		let storage = await loadStorage();
		await storage.hasVaultHandle();
		const filesSnap = new Map(files);
		const prefsSnap = new Map(prefs);

		storage = await loadStorage(); // a second context re-runs over the same store
		await storage.hasVaultHandle();
		expect(files).toEqual(filesSnap);
		expect(prefs).toEqual(prefsSnap);
	});

	it("reaps a record with no blob and no sync group, keeping the ones that have either", async () => {
		files.set(nf("real"), bytesToBase64(new Uint8Array([9])));
		prefs.set("meta:sync.group:joining", JSON.stringify({ groupKey: "gk" }));
		prefs.set(
			REG_KEY,
			JSON.stringify({
				vaults: [
					{ id: "ghost", label: "", createdAt: 1 }, // orphan: no blob, never enrolled
					{ id: "real", label: "", createdAt: 2 }, // has a blob
					{ id: "joining", label: "", createdAt: 3 }, // enrolled, blob not landed yet
				],
			}),
		);

		const storage = await loadStorage();
		await storage.hasVaultHandle();

		expect(reg().vaults.map((v) => v.id)).toEqual(["real", "joining"]);
	});

	it("leaves an intact registry untouched (no needless rewrite)", async () => {
		files.set(nf("v"), bytesToBase64(new Uint8Array([1])));
		const stored = JSON.stringify({ vaults: [{ id: "v", label: "", createdAt: 0 }] });
		prefs.set(REG_KEY, stored);

		const storage = await loadStorage();
		await storage.hasVaultHandle();

		expect(prefs.get(REG_KEY)).toBe(stored);
	});

	// Minting a record from a blind write is what produced unopenable "ghost" vaults: the picker
	// offered them, but they had no blob, so they dead-ended on the first-run screen.
	it("refuses a blind blob write when no vault is registered, rather than minting one", async () => {
		const storage = await loadStorage();
		await expect(storage.writeVaultBlob(new Uint8Array([1, 2, 3]))).rejects.toThrow(/no vault id/);
		expect(reg().vaults).toEqual([]);
		expect(files.size).toBe(0);
	});

	// Issue #27: with several vaults registered, an id-less write used to resolve to vaults[0] —
	// a guess that could drop one vault's bytes onto another's file. The overwritten vault's slots
	// then wrapped a key its entries were no longer sealed under, which no password can undo.
	it("refuses a blind blob write when several vaults are registered, rather than guessing", async () => {
		// Both need a sync group, else the migration reaps them as orphans (no blob, never enrolled).
		prefs.set("meta:sync.group:a", JSON.stringify({ groupKey: "gk" }));
		prefs.set("meta:sync.group:b", JSON.stringify({ groupKey: "gk" }));
		prefs.set(
			REG_KEY,
			JSON.stringify({
				vaults: [
					{ id: "a", label: "", createdAt: 0 },
					{ id: "b", label: "", createdAt: 0 },
				],
			}),
		);
		const storage = await loadStorage();

		await expect(storage.writeVaultBlob(new Uint8Array([1, 2, 3]))).rejects.toThrow(
			/several vaults are registered/,
		);
		expect(files.size).toBe(0); // nothing written to either vault
	});

	it("still resolves a blind write when there is exactly one vault (pre-id-threading installs)", async () => {
		prefs.set("meta:sync.group:solo", JSON.stringify({ groupKey: "gk" }));
		prefs.set(REG_KEY, JSON.stringify({ vaults: [{ id: "solo", label: "", createdAt: 0 }] }));
		const storage = await loadStorage();

		await storage.writeVaultBlob(new Uint8Array([7, 7, 7]));

		expect(files.get(nf("solo"))).toBe(bytesToBase64(new Uint8Array([7, 7, 7])));
	});

	it("never clobbers a namespaced blob when the flat file is already gone (race guard)", async () => {
		const good = bytesToBase64(new Uint8Array([1, 1, 1]));
		files.set(nf("v"), good); // another context already copied + deleted the flat file
		prefs.set(
			REG_KEY,
			JSON.stringify({ vaults: [{ id: "v", label: "", createdAt: 0 }], legacyBlobVaultId: "v" }),
		);

		const storage = await loadStorage();
		await storage.hasVaultHandle();

		expect(files.get(nf("v"))).toBe(good);
		expect("legacyBlobVaultId" in reg()).toBe(false);
	});
});

// The automatic backup run writes its outcome from outside React, so an open settings screen
// only learns of it through this.
describe("subscribeMeta", () => {
	it("tells a subscriber when that key is written or removed, and no one else", async () => {
		const storage = await loadStorage();
		const seen: string[] = [];
		const off = storage.subscribeMeta?.("backup.targets:v", () => seen.push("targets"));
		storage.subscribeMeta?.("other", () => seen.push("other"));

		await storage.setMeta("backup.targets:v", []);
		await storage.removeMeta("backup.targets:v");
		expect(seen).toEqual(["targets", "targets"]);

		off?.();
		await storage.setMeta("backup.targets:v", []);
		expect(seen).toEqual(["targets", "targets"]);
	});
});

describe("onVaultWritten", () => {
	it("tells listeners which vault was written, once its bytes are on disk", async () => {
		vi.resetModules();
		const mod = await import("./storage");
		const seen: string[] = [];
		const off = mod.onVaultWritten((id) => seen.push(`${id}:${files.get(nf(id)) ?? "missing"}`));
		await mod.mobileStorage.writeVaultBlob(new Uint8Array([1]), "a");
		expect(seen).toEqual([`a:${bytesToBase64(new Uint8Array([1]))}`]);

		off();
		await mod.mobileStorage.writeVaultBlob(new Uint8Array([2]), "a");
		expect(seen).toHaveLength(1);
	});

	it("tells no one about a write that failed", async () => {
		vi.resetModules();
		const mod = await import("./storage");
		const seen: string[] = [];
		mod.onVaultWritten((id) => seen.push(id));
		await mod.mobileStorage.hasVaultHandle();
		tear.on = true;
		try {
			await expect(mod.mobileStorage.writeVaultBlob(new Uint8Array([1]), "a")).rejects.toThrow();
		} finally {
			tear.on = false;
		}
		expect(seen).toEqual([]);
	});
});

describe("replacing a stored vault", () => {
	const before = new Uint8Array([1, 1, 1, 1]);
	const after = new Uint8Array([2, 2, 2, 2, 2, 2]);

	async function stored() {
		prefs.set(
			REG_KEY,
			JSON.stringify({ vaults: [{ id: "a", label: "", createdAt: 1 }] } satisfies VaultRegistry),
		);
		files.set(nf("a"), bytesToBase64(before));
		const storage = await loadStorage();
		await storage.hasVaultHandle();
		return storage;
	}

	/** Everything another reader finds at the vault's path while `write` runs. */
	async function seenDuring(write: Promise<unknown>) {
		const seen = new Set<string | undefined>();
		let running = true;
		const done = write.finally(() => {
			running = false;
		});
		while (running) {
			seen.add(files.get(nf("a")));
			await Promise.resolve();
		}
		await done;
		seen.add(files.get(nf("a")));
		return seen;
	}

	it("shows a reader the old vault or the new one, never part of one or none", async () => {
		const storage = await stored();
		const seen = await seenDuring(storage.writeVaultBlob(after, "a"));
		expect(seen).toEqual(new Set([bytesToBase64(before), bytesToBase64(after)]));
	});

	it("does the same when it puts the snapshot back", async () => {
		const storage = await stored();
		await storage.writeVaultBlob(after, "a");
		const seen = await seenDuring(storage.restoreVaultFromBackup("a"));
		expect(seen).toEqual(new Set([bytesToBase64(after), bytesToBase64(before)]));
	});

	it("leaves the old vault when the app is killed before the swap, and nothing once deleted", async () => {
		const storage = await stored();
		tear.replace = true;
		try {
			await expect(storage.writeVaultBlob(after, "a")).rejects.toThrow();
		} finally {
			tear.replace = false;
		}
		expect(await storage.readVaultBlob("a")).toEqual(before);

		await storage.deleteVaultBlob("a");
		expect([...files.keys()]).toEqual([]);
	});
});

describe("quarantine", () => {
	it("keeps a vault's quarantine in its own file and deletes it with the vault", async () => {
		prefs.set(
			REG_KEY,
			JSON.stringify({
				vaults: [
					{ id: "a", label: "", createdAt: 1 },
					{ id: "b", label: "", createdAt: 2 },
				],
			} satisfies VaultRegistry),
		);
		const storage = await loadStorage();
		await storage.writeVaultBlob(new Uint8Array([1]), "a");
		await storage.writeQuarantine?.("[]", "a");
		expect(await storage.readQuarantine?.("a")).toBe("[]");
		expect(await storage.readQuarantine?.("b")).toBeNull();
		// A file, not Preferences: settings storage is no place for kept entries.
		expect([...prefs.keys()].some((k) => k.includes("quarantine"))).toBe(false);

		await storage.deleteVaultBlob("a");
		expect(await storage.readQuarantine?.("a")).toBeNull();
	});

	it("a write torn by the app being killed leaves the previous quarantine intact", async () => {
		prefs.set(
			REG_KEY,
			JSON.stringify({ vaults: [{ id: "a", label: "", createdAt: 1 }] } satisfies VaultRegistry),
		);
		const storage = await loadStorage();
		await storage.writeVaultBlob(new Uint8Array([1]), "a");
		await storage.writeQuarantine?.('["old"]', "a");
		tear.on = true;
		try {
			await expect(storage.writeQuarantine?.('["new","longer"]', "a")).rejects.toThrow();
		} finally {
			tear.on = false;
		}
		expect(await storage.readQuarantine?.("a")).toBe('["old"]');
	});

	it("a write killed after the old store was removed still reads back the new one", async () => {
		prefs.set(
			REG_KEY,
			JSON.stringify({ vaults: [{ id: "a", label: "", createdAt: 1 }] } satisfies VaultRegistry),
		);
		const storage = await loadStorage();
		await storage.writeVaultBlob(new Uint8Array([1]), "a");
		await storage.writeQuarantine?.('["old"]', "a");
		tear.rename = true;
		try {
			await expect(storage.writeQuarantine?.('["new"]', "a")).rejects.toThrow();
		} finally {
			tear.rename = false;
		}
		expect(await storage.readQuarantine?.("a")).toBe('["new"]');
		await storage.deleteVaultBlob("a");
		expect([...files.keys()].some((k) => k.includes("quarantine"))).toBe(false);
	});
});

// A read of a 2,000-entry vault carries 3 MB across the bridge, seconds on Android, and every other
// native call waits behind it. One open vault has many readers, so the file crosses once.
describe("the vault's file, read once", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});
	const before = new Uint8Array([1, 1, 1, 1]);
	const after = new Uint8Array([2, 2, 2, 2, 2, 2]);

	async function stored() {
		prefs.set(
			REG_KEY,
			JSON.stringify({ vaults: [{ id: "a", label: "", createdAt: 1 }] } satisfies VaultRegistry),
		);
		files.set(nf("a"), bytesToBase64(before));
		const storage = await loadStorage();
		const { Filesystem } = await import("@capacitor/filesystem");
		const reads = vi.spyOn(Filesystem, "readFile");
		const readsOf = (path: string) => reads.mock.calls.filter(([o]) => o.path === path).length;
		return { storage, Filesystem, reads, readsOf };
	}

	it("reads the disk once for many readers", async () => {
		const { storage, readsOf } = await stored();
		const seen = await Promise.all([1, 2, 3].map(() => storage.readVaultBlob("a")));
		seen.push(await storage.readVaultBlob("a"));
		for (const bytes of seen) expect(bytes).toEqual(before);
		expect(readsOf(nf("a"))).toBe(1);
	});

	it("hands each reader its own bytes", async () => {
		const { storage } = await stored();
		const first = await storage.readVaultBlob("a");
		first.fill(9);
		expect(await storage.readVaultBlob("a")).toEqual(before);
	});

	it("after a write, reads what it wrote, and snapshots the old bytes without reading them back", async () => {
		const { storage, readsOf } = await stored();
		await storage.readVaultBlob("a");
		await storage.writeVaultBlob(after, "a");
		expect(await storage.readVaultBlob("a")).toEqual(after);
		expect(files.get(nf("a"))).toBe(bytesToBase64(after));
		expect(files.get(`${nf("a")}.bak`)).toBe(bytesToBase64(before));
		expect(readsOf(nf("a"))).toBe(1);
	});

	it("still snapshots the old bytes when nothing was read yet", async () => {
		const { storage, readsOf } = await stored();
		await storage.writeVaultBlob(after, "a");
		expect(files.get(`${nf("a")}.bak`)).toBe(bytesToBase64(before));
		expect(readsOf(nf("a"))).toBe(1);
		expect(await storage.readVaultBlob("a")).toEqual(after);
		expect(readsOf(nf("a"))).toBe(1);
	});

	it("snapshots from a read still in flight when a write starts", async () => {
		const { storage, reads, readsOf } = await stored();
		let release = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		reads.mockImplementationOnce(async ({ path }) => {
			const data = files.get(path);
			await gate;
			return { data: data as string };
		});
		const inFlight = storage.readVaultBlob("a");
		const write = storage.writeVaultBlob(after, "a");
		setTimeout(release, 0);
		await write;
		expect(await inFlight).toEqual(before);
		expect(files.get(`${nf("a")}.bak`)).toBe(bytesToBase64(before));
		expect(await storage.readVaultBlob("a")).toEqual(after);
		expect(readsOf(nf("a"))).toBe(1);
	});

	it("keeps nothing a read started during a write brings back", async () => {
		const { storage, Filesystem, reads } = await stored();
		let release = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		let overlapping: Promise<Uint8Array> | undefined;
		let readDuringWrite = false;
		const realWrite = Filesystem.writeFile;
		vi.spyOn(Filesystem, "writeFile").mockImplementationOnce(async (o) => {
			reads.mockImplementationOnce(async ({ path }) => {
				readDuringWrite = true;
				const data = files.get(path);
				await gate;
				return { data: data as string };
			});
			overlapping = storage.readVaultBlob("a");
			await Promise.resolve();
			return realWrite(o);
		});
		await storage.writeVaultBlob(after, "a");
		release();
		expect(readDuringWrite).toBe(true);
		expect(await overlapping).toEqual(before);
		expect(await storage.readVaultBlob("a")).toEqual(after);
	});

	it("keeps nothing from writes that overlap, and reads the disk after them", async () => {
		const { storage, readsOf } = await stored();
		await storage.readVaultBlob("a");
		const third = new Uint8Array([3, 3, 3]);
		// They share the temp file, so one can fail; the app's write lock keeps them apart anyway.
		await Promise.allSettled([
			storage.writeVaultBlob(after, "a"),
			storage.writeVaultBlob(third, "a"),
		]);
		const onDisk = files.get(nf("a"));
		const reads = readsOf(nf("a"));
		expect(bytesToBase64(await storage.readVaultBlob("a"))).toBe(onDisk);
		expect(readsOf(nf("a"))).toBe(reads + 1);
	});

	it("keeps nothing when one write's swap carries the other write's bytes", async () => {
		const { storage, Filesystem, readsOf } = await stored();
		await storage.readVaultBlob("a");
		const third = new Uint8Array([3, 3, 3]);
		const { nativeFileCrypto } = await import("../native-crypto");
		const realWrite = Filesystem.writeFile;
		const realReplace = nativeFileCrypto.replaceFile;
		const signal = () => {
			let done = () => {};
			const happened = new Promise<void>((r) => {
				done = r;
			});
			return { done, happened };
		};
		const secondTemp = signal();
		const firstSwapped = signal();
		const firstMayEnd = signal();
		let temps = 0;
		vi.spyOn(Filesystem, "writeFile").mockImplementation(async (o) => {
			const result = await realWrite(o);
			if (o.path === `${nf("a")}.tmp` && ++temps === 2) secondTemp.done();
			return result;
		});
		let swaps = 0;
		vi.spyOn(nativeFileCrypto, "replaceFile").mockImplementation(async (o) => {
			if (++swaps === 1) {
				await secondTemp.happened;
				await realReplace(o);
				firstSwapped.done();
				await firstMayEnd.happened;
				return;
			}
			await firstSwapped.happened;
			await realReplace(o);
		});
		const first = storage.writeVaultBlob(after, "a");
		const second = storage.writeVaultBlob(third, "a");
		await expect(second).rejects.toThrow();
		firstMayEnd.done();
		await first;
		expect(files.get(nf("a"))).toBe(bytesToBase64(third));
		const reads = readsOf(nf("a"));
		expect(await storage.readVaultBlob("a")).toEqual(third);
		expect(readsOf(nf("a"))).toBe(reads + 1);
	});

	it("keeps nothing from a write that ends while an earlier one still runs", async () => {
		const { storage, readsOf } = await stored();
		await storage.readVaultBlob("a");
		const third = new Uint8Array([3, 3, 3]);
		const { nativeFileCrypto } = await import("../native-crypto");
		const realReplace = nativeFileCrypto.replaceFile;
		let release = () => {};
		const firstMayGo = new Promise<void>((r) => {
			release = r;
		});
		vi.spyOn(nativeFileCrypto, "replaceFile").mockImplementationOnce(async (o) => {
			await firstMayGo;
			await realReplace(o);
		});
		const first = storage.writeVaultBlob(after, "a");
		await storage.writeVaultBlob(third, "a");
		const reads = readsOf(nf("a"));
		expect(bytesToBase64(await storage.readVaultBlob("a"))).toBe(files.get(nf("a")));
		expect(readsOf(nf("a"))).toBe(reads + 1);
		release();
		await first.catch(() => {});
	});

	it("shows the new bytes to a read made once they are on disk, before the write returns", async () => {
		const { storage } = await stored();
		await storage.readVaultBlob("a");
		const { nativeFileCrypto } = await import("../native-crypto");
		const realReplace = nativeFileCrypto.replaceFile;
		let duringWrite: Promise<Uint8Array> | undefined;
		vi.spyOn(nativeFileCrypto, "replaceFile").mockImplementationOnce(async (o) => {
			await realReplace(o);
			duringWrite = storage.readVaultBlob("a");
			await duringWrite;
		});
		await storage.writeVaultBlob(after, "a");
		expect(await duringWrite).toEqual(after);
	});

	it("shows a read made once the file is deleted that it is gone", async () => {
		const { storage, Filesystem } = await stored();
		await storage.readVaultBlob("a");
		const realDelete = Filesystem.deleteFile;
		let duringDelete: Promise<unknown> | undefined;
		vi.spyOn(Filesystem, "deleteFile").mockImplementationOnce(async (o) => {
			await realDelete(o);
			duringDelete = storage.readVaultBlob("a").catch((e: unknown) => e);
			await duringDelete;
		});
		await storage.deleteVaultBlob("a");
		expect(await duringDelete).toBeInstanceOf(Error);
	});

	it("keeps nothing a read made during a delete brought back", async () => {
		const { storage, Filesystem } = await stored();
		const realDelete = Filesystem.deleteFile;
		vi.spyOn(Filesystem, "deleteFile").mockImplementationOnce(async (o) => {
			expect(await storage.readVaultBlob("a")).toEqual(before);
			await realDelete(o);
		});
		await storage.deleteVaultBlob("a");
		await expect(storage.readVaultBlob("a")).rejects.toThrow();
	});

	it("tries the disk again after a read that failed", async () => {
		const { storage, reads } = await stored();
		reads.mockRejectedValueOnce(new Error("bridge went away"));
		await expect(storage.readVaultBlob("a")).rejects.toThrow("bridge went away");
		expect(await storage.readVaultBlob("a")).toEqual(before);
	});

	it("reads the disk again after a write that failed", async () => {
		const { storage } = await stored();
		await storage.readVaultBlob("a");
		tear.replace = true;
		try {
			await expect(storage.writeVaultBlob(after, "a")).rejects.toThrow();
		} finally {
			tear.replace = false;
		}
		files.set(nf("a"), bytesToBase64(new Uint8Array([5])));
		expect(await storage.readVaultBlob("a")).toEqual(new Uint8Array([5]));
	});

	it("reads the snapshot once it is put back", async () => {
		const { storage } = await stored();
		await storage.writeVaultBlob(after, "a");
		expect(await storage.readVaultBlob("a")).toEqual(after);
		await storage.restoreVaultFromBackup("a");
		expect(await storage.readVaultBlob("a")).toEqual(before);
	});

	it("has nothing to read once the vault is deleted", async () => {
		const { storage } = await stored();
		await storage.readVaultBlob("a");
		await storage.deleteVaultBlob("a");
		await expect(storage.readVaultBlob("a")).rejects.toThrow();
	});
});
