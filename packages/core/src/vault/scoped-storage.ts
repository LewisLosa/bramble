import type { StorageAdapter } from "../adapters/storage";

/**
 * Bind a vault id to a StorageAdapter's blob methods so callers that pass no id operate on
 * the active vault instead of the primary. Metadata is device-global and passes through
 * unchanged. An explicit id still wins (`id ?? vaultId`), so per-vault calls keep working.
 */
export function makeVaultScopedStorage(
	storage: StorageAdapter,
	vaultId: string | undefined,
): StorageAdapter {
	return {
		hasVaultHandle: (id) => storage.hasVaultHandle(id ?? vaultId),
		readVaultBlob: (id) => storage.readVaultBlob(id ?? vaultId),
		writeVaultBlob: (blob, id) => storage.writeVaultBlob(blob, id ?? vaultId),
		restoreVaultFromBackup: (id) => storage.restoreVaultFromBackup(id ?? vaultId),
		readVaultBackup: storage.readVaultBackup && ((id) => storage.readVaultBackup!(id ?? vaultId)),
		readQuarantine: storage.readQuarantine && ((id) => storage.readQuarantine!(id ?? vaultId)),
		writeQuarantine:
			storage.writeQuarantine && ((json, id) => storage.writeQuarantine!(json, id ?? vaultId)),
		// Delete always targets an explicit vault; no active-vault default.
		deleteVaultBlob: (id) => storage.deleteVaultBlob(id),
		// Device-global metadata: pass through untouched (the adapter methods don't use `this`).
		getMeta: storage.getMeta,
		setMeta: storage.setMeta,
		removeMeta: storage.removeMeta,
		subscribeMeta: storage.subscribeMeta,
	};
}
