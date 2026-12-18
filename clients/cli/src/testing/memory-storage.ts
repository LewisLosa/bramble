// A StorageAdapter in memory, with the same snapshot-before-overwrite rule as the real one
// (packages/vault-store), for tests that run a whole session in Node.

import type { StorageAdapter } from "@core/adapters/storage";

export interface MemoryStorage extends StorageAdapter {
	vaults: Map<string, Uint8Array>;
	meta: Map<string, unknown>;
}

const DEFAULT = "default";

export function memoryStorage(): MemoryStorage {
	const vaults = new Map<string, Uint8Array>();
	const backups = new Map<string, Uint8Array>();
	const quarantine = new Map<string, string>();
	const meta = new Map<string, unknown>();
	const id = (vaultId?: string) => vaultId ?? DEFAULT;
	return {
		vaults,
		meta,
		hasVaultHandle: async (vaultId) => (vaultId ? vaults.has(vaultId) : vaults.size > 0),
		readVaultBlob: async (vaultId) => {
			const blob = vaults.get(id(vaultId));
			if (!blob) throw new Error("no such vault");
			return blob.slice();
		},
		writeVaultBlob: async (blob, vaultId) => {
			const previous = vaults.get(id(vaultId));
			if (previous) backups.set(id(vaultId), previous);
			vaults.set(id(vaultId), blob.slice());
		},
		restoreVaultFromBackup: async (vaultId) => {
			const backup = backups.get(id(vaultId));
			if (!backup) return false;
			vaults.set(id(vaultId), backup);
			return true;
		},
		readVaultBackup: async (vaultId) => backups.get(id(vaultId)) ?? null,
		readQuarantine: async (vaultId) => quarantine.get(id(vaultId)) ?? null,
		writeQuarantine: async (json, vaultId) => {
			quarantine.set(id(vaultId), json);
		},
		deleteVaultBlob: async (vaultId) => {
			vaults.delete(vaultId);
			backups.delete(vaultId);
			quarantine.delete(vaultId);
		},
		getMeta: async <T>(key: string) => structuredClone(meta.get(key)) as T | undefined,
		setMeta: async (key, value) => {
			meta.set(key, structuredClone(value));
		},
		removeMeta: async (key) => {
			meta.delete(key);
		},
	};
}
