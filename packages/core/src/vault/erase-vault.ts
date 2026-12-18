// Removing a vault from this device: its file, its attachments, and everything else kept for it.
// The one place that list lives, for useVault and the command-line app alike. Moved out of
// hooks/useVault.tsx; see docs/cli.md.

import type { BackupCredentialsAdapter } from "../adapters/backup-creds";
import type { BiometricUnlock } from "../adapters/biometric";
import type { DesktopLinkAdapter } from "../adapters/desktop-link";
import type { FileAdapter } from "../adapters/files";
import type { StorageAdapter } from "../adapters/storage";
import { aliasConfigKeyFor, aliasConfiguredHintKeyFor } from "../aliases/config";
import { backupTargetsKeyFor } from "../backup/config";
import { PER_VAULT_SYNC_KEYS, syncKeyFor } from "../sync/sync-keys";
import { TRANSFER_LANDED_KEY, TRANSFER_OUT_KEY } from "./transfer";

/** Set when a vault was put back from its snapshot, until the user has seen it. */
export const RESTORED_COPY_KEY = (vaultId: string) => `vault.restoredCopy:${vaultId}`;

export interface EraseVaultDeps {
	storage: Pick<StorageAdapter, "deleteVaultBlob" | "getMeta" | "removeMeta">;
	/** The vault's preference keys (usePrefs' PER_VAULT_PREF_KEYS); none where nothing keeps any. */
	prefKeys: readonly string[];
	files?: Pick<FileAdapter, "deleteVault">;
	biometric?: Pick<BiometricUnlock, "disable">;
	desktopLink?: Pick<DesktopLinkAdapter, "forgetVault">;
	backupCreds?: Pick<BackupCredentialsAdapter, "remove">;
}

/** Best effort past the file itself: a failure after the bytes are gone must not stop the rest. */
export async function eraseVaultData(deps: EraseVaultDeps, id: string): Promise<void> {
	const { storage, prefKeys, files, biometric, desktopLink, backupCreds } = deps;
	// The only place a vault's (encrypted) bytes are erased. The apps gate it on re-auth while the
	// vault is open, and on typing its name while it is locked.
	await storage.deleteVaultBlob(id).catch(() => {});
	// Its attachments too: sealed, but they are this vault's contents, and a deleted vault
	// must not leave copies of them behind.
	await files?.deleteVault(id).catch(() => {});
	// Everything else keyed to this vault, or the blob is gone while copies of its
	// contents and its key material live on. Each is best-effort: a native or storage
	// failure here must not abort a delete whose bytes are already erased.
	await biometric?.disable(id).catch(() => {});
	await desktopLink?.forgetVault?.(id).catch(() => {});
	for (const k of PER_VAULT_SYNC_KEYS) {
		await storage.removeMeta(syncKeyFor(k, id)).catch(() => {});
	}
	// Its gate settings, alongside its sync keys. Vault ids are UUIDs and never reused, so
	// these would only ever be dead weight rather than something a later vault could
	// inherit - but a delete that leaves a vault's settings behind is the kind of gap the
	// vault-scoping rule exists to close. See CONTEXT.md.
	for (const k of prefKeys) {
		await storage.removeMeta(syncKeyFor(k, id)).catch(() => {});
	}
	// What it had moving out to another vault: those entries stay where they landed.
	await storage.removeMeta(TRANSFER_OUT_KEY(id)).catch(() => {});
	await storage.removeMeta(TRANSFER_LANDED_KEY(id)).catch(() => {});
	await storage.removeMeta(RESTORED_COPY_KEY(id)).catch(() => {});
	// Its backup targets, and the credentials they name. The list itself is VEK-wrapped
	// state that nothing can read once the vek is gone, but where the platform keeps
	// credentials OUTSIDE the vault (the desktop's OS credential store) they are plaintext
	// and would outlive the vault with no path left to reach them, because the list that
	// named them is about to be deleted. So erase those first, then the list.
	const doomed =
		(await storage.getMeta<{ id: string }[]>(backupTargetsKeyFor(id)).catch(() => undefined)) ?? [];
	for (const t of doomed) {
		await backupCreds?.remove(id, t.id).catch(() => {});
	}
	await storage.removeMeta(backupTargetsKeyFor(id)).catch(() => {});
	// Its alias provider, whose API key can spend the user's allowance at a third party and
	// delete the aliases already made. VEK-wrapped, so it is unreadable the moment the blob
	// above is gone, but the same rule applies as to the settings above: a delete leaves
	// nothing of the vault behind.
	// The configuration itself dies with the blob, since it is a synced setting inside it.
	// These two are what live outside: the pre-sync key a migration may not have reached,
	// and the device-local hint that a provider exists here.
	await storage.removeMeta(aliasConfigKeyFor(id)).catch(() => {});
	await storage.removeMeta(aliasConfiguredHintKeyFor(id)).catch(() => {});
}
