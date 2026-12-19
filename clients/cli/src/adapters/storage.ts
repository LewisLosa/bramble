// StorageAdapter over the vault files in this app's own data dir, through the Rust half
// (src-rust/src/commands/storage.rs, the same layer as the desktop's). Mirrors
// clients/desktop/src/adapters/storage.ts, except that bytes travel as a Uint8Array.

import type { StorageAdapter } from "@core/adapters/storage";
import { invoke } from "../host";

const metaListeners = new Map<string, Set<() => void>>();

function notifyMeta(key: string): void {
	for (const cb of metaListeners.get(key) ?? []) cb();
}

/** Told after a vault's file is written, by an edit or a merge alike: the mailbox's cue. */
const vaultWritten = new Set<(vaultId: string) => void>();

export function onVaultWritten(cb: (vaultId: string) => void): () => void {
	vaultWritten.add(cb);
	return () => vaultWritten.delete(cb);
}

export const cliStorage: StorageAdapter = {
	hasVaultHandle: (vaultId) => invoke<boolean>("storage_has_vault", { vaultId }),

	readVaultBlob: (vaultId) => invoke<Uint8Array>("storage_read_vault", { vaultId }),

	writeVaultBlob: async (blob, vaultId) => {
		await invoke<null>("storage_write_vault", { vaultId }, blob);
		if (vaultId) for (const cb of vaultWritten) cb(vaultId);
	},

	restoreVaultFromBackup: (vaultId) => invoke<boolean>("storage_restore_vault_backup", { vaultId }),

	readVaultBackup: (vaultId) => invoke<Uint8Array | null>("storage_read_vault_backup", { vaultId }),

	readQuarantine: (vaultId) => invoke<string | null>("storage_read_quarantine", { vaultId }),
	writeQuarantine: async (json, vaultId) => {
		await invoke<null>("storage_write_quarantine", { json, vaultId });
	},

	deleteVaultBlob: async (vaultId) => {
		await invoke<null>("storage_delete_vault", { vaultId });
	},

	getMeta: async <T>(key: string) => {
		const value = await invoke<T | null>("storage_get_meta", { key });
		return value === null ? undefined : value;
	},
	setMeta: async (key, value) => {
		await invoke<null>("storage_set_meta", { key, value });
		notifyMeta(key);
	},
	removeMeta: async (key) => {
		await invoke<null>("storage_remove_meta", { key });
		notifyMeta(key);
	},

	// One process, so every writer is in it: the same in-process contract as the desktop's.
	subscribeMeta(key, callback) {
		const set = metaListeners.get(key) ?? new Set();
		metaListeners.set(key, set);
		set.add(callback);
		return () => {
			set.delete(callback);
			if (set.size === 0) metaListeners.delete(key);
		};
	},
};
