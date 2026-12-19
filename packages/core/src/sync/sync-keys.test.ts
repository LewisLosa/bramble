import { describe, expect, it } from "vitest";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";
import {
	holdGroup,
	leaveGroups,
	noteSyncStart,
	readSyncStopped,
	returnGroup,
	syncKeyFor,
	vaultsInGroups,
} from "./sync-keys";

describe("syncKeyFor", () => {
	it("namespaces every vault's sync key by id", () => {
		expect(syncKeyFor("sync.group", "a")).toBe("sync.group:a");
		expect(syncKeyFor("sync.deviceKeypair", "a")).toBe("sync.deviceKeypair:a");
		expect(syncKeyFor("sync.deviceId", "b")).toBe("sync.deviceId:b");
	});
});

describe("noting how a sync start went", () => {
	const store = () => {
		const meta: Record<string, unknown> = {};
		return {
			meta,
			setMeta: async <T>(k: string, v: T) => {
				meta[k] = v;
			},
			removeMeta: async (k: string) => {
				delete meta[k];
			},
		};
	};

	it("blames the relay address when it can't be a relay, and anything else otherwise", async () => {
		const s = store();
		await noteSyncStart(s, "a", "relay.example.com", false);
		await noteSyncStart(s, "b", "wss://relay.example.com", false);
		expect(s.meta).toEqual({ "sync.stopped:a": "relay", "sync.stopped:b": "failed" });
	});

	it("clears it once a start succeeds, for that vault only", async () => {
		const s = store();
		await noteSyncStart(s, "a", "nope", false);
		await noteSyncStart(s, "b", "nope", false);
		await noteSyncStart(s, "a", "wss://relay.example.com", true);
		expect(s.meta).toEqual({ "sync.stopped:b": "relay" });
	});

	it("reads back only what it writes", () => {
		expect(readSyncStopped("relay")).toBe("relay");
		expect(readSyncStopped("failed")).toBe("failed");
		for (const v of [undefined, null, "", "Relay", 1, {}]) expect(readSyncStopped(v)).toBeNull();
	});
});

describe("vaultsInGroups", () => {
	const group = { groupKey: "g", roster: { devices: [], revoked: [] } };
	const meta = (m: Record<string, unknown>) => async (k: string) => m[k];

	it("returns the group of every registered vault that has one", async () => {
		const registry = {
			vaults: ["a", "b", "c"].map((id) => ({ id, label: "", createdAt: 1 })),
		};
		const read = meta({ [VAULT_REGISTRY_KEY]: registry, "sync.group:b": group });
		expect(await vaultsInGroups(read)).toEqual([{ vaultId: "b", group }]);
	});

	it("ignores a group left behind by a vault that is no longer registered", async () => {
		const read = meta({ [VAULT_REGISTRY_KEY]: { vaults: [] }, "sync.group:gone": group });
		expect(await vaultsInGroups(read)).toEqual([]);
	});
});

describe("leaving several vaults' groups at once", () => {
	it("takes each named vault out of its group here, and leaves the rest alone", async () => {
		const meta: Record<string, unknown> = {
			"sync.group:a": { groupKey: "g1" },
			"sync.admission:a": { key: "k" },
			"sync.waiting:a": [],
			"sync.group:b": { groupKey: "g2" },
			"sync.group:c": { groupKey: "g3" },
			"sync.deviceId:a": "dev",
		};
		const storage = {
			removeMeta: async (k: string) => {
				delete meta[k];
			},
		};
		await leaveGroups(storage, ["a", "b"]);
		expect(Object.keys(meta).sort()).toEqual(["sync.deviceId:a", "sync.group:c"]);
	});
});

describe("holding a group while a key changes", () => {
	it("takes every part of it out of storage and puts it back as it was", async () => {
		const meta: Record<string, unknown> = {
			"sync.group:a": { groupKey: "g" },
			"sync.admission:a": { key: "k" },
			"sync.deviceKeypair:a": { publicKey: "p" },
			"sync.group:b": { groupKey: "other" },
		};
		const storage = {
			getMeta: async <T>(k: string) => meta[k] as T | undefined,
			setMeta: async (k: string, v: unknown) => {
				meta[k] = v;
			},
			removeMeta: async (k: string) => {
				delete meta[k];
			},
		};
		const key = (k: string) => syncKeyFor(k, "a");
		const held = await holdGroup(storage, key);
		expect(meta["sync.group:a"]).toBeUndefined();
		expect(meta["sync.admission:a"]).toBeUndefined();
		// The device's own keys and other vaults' groups stay.
		expect(meta["sync.deviceKeypair:a"]).toEqual({ publicKey: "p" });
		expect(meta["sync.group:b"]).toEqual({ groupKey: "other" });

		await returnGroup(storage, key, held);
		expect(meta["sync.group:a"]).toEqual({ groupKey: "g" });
		expect(meta["sync.admission:a"]).toEqual({ key: "k" });
		expect(meta["sync.waiting:a"]).toBeUndefined();
	});
});
