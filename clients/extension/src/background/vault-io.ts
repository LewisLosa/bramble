/// <reference types="chrome" />

import { noteSave } from "@core/backup/on-save";
import {
	decodeEntriesPayload,
	type EntriesPayload,
	emptyEntriesPayload,
	encodeEntriesPayload,
} from "@core/sync";
import { base64ToBytes, bytesToBase64 } from "@core/util/bytes";
import { loadedKeyFits } from "@core/vault/entries-blob";
import { withVaultWriteLock } from "@core/vault/write-lock";
import {
	decodeVaultBlob,
	type EncryptedEntry,
	encodeVaultBlob,
	type VaultBlob,
} from "@core/vault-format";
import { api } from "../platform-api";
import { extensionStorage } from "../storage";
import { keepAwake } from "./event-page-keepalive";
import { sendToOffscreen } from "./offscreen-client";
import { witnessStamp } from "./sync-clock";

// Re-exported so existing background importers keep their import site.
export { base64ToBytes, bytesToBase64 };

/** Read + decode a vault's outer blob. `vaultId` targets the active vault for sync; omitted falls
 * back to the primary (existing single-vault callers). */
export async function readAndDecodeVault(vaultId?: string): Promise<VaultBlob> {
	return decodeVaultBlob(await extensionStorage.readVaultBlob(vaultId));
}

/** Persist a vault's blob (`vaultId` targets the active vault; omitted = primary). chrome.storage.local
 * is always writable headless, so the write always goes straight through. */
export async function writeVault(blob: Uint8Array, vaultId?: string): Promise<void> {
	await extensionStorage.writeVaultBlob(blob, vaultId);
}

/** The entries to write in place of these, or null to write nothing. */
type EntryChange = (
	entries: EncryptedEntry[],
	payload: EntriesPayload,
) => Promise<EncryptedEntry[] | null>;

/** Read a vault, change its entries and write it back as one step under the vault write lock, so
 * no other writer's save, in a view or in this worker, lands between the read and the write. Only
 * for what the user saves: it's noted as a save for backups. */
export async function changeVaultEntries(vaultId: string, mutate: EntryChange): Promise<void> {
	// Waits its turn for as long as that takes: what it saves is held nowhere else.
	const stop = keepAwake();
	let wrote = false;
	try {
		await withVaultWriteLock(async () => {
			const blob = await readAndDecodeVault(vaultId);
			const outer = await reencryptOuterWithEntryChange(blob, mutate, vaultId);
			if (!outer) return;
			await writeVault(
				encodeVaultBlob({
					slots: blob.slots,
					entriesIv: outer.entriesIv,
					entriesCiphertext: outer.entriesCiphertext,
				}),
				vaultId,
			);
			wrote = true;
		});
	} finally {
		stop();
	}
	if (wrote) await noteSave(extensionStorage, vaultId);
}

/**
 * Seal a vault's entries via offscreen, to go in over `current`. Rejects when the loaded key
 * doesn't open `current` or what was just sealed, as writeEntriesBlob does
 * (core/vault/entries-blob.ts).
 */
export async function sealOver(
	current: VaultBlob,
	payload: EntriesPayload,
	vaultId?: string,
): Promise<{ entriesIv: Uint8Array; entriesCiphertext: Uint8Array }> {
	const encrypted = await sendToOffscreen({
		type: "CRYPTO_ENCRYPT_OUTER",
		vaultId,
		payload: { plaintext: encodeEntriesPayload(payload) },
	});
	if (!encrypted.ok || !encrypted.data || typeof encrypted.data !== "object") {
		throw new Error(`outer encrypt failed: ${encrypted.error ?? "no data"}`);
	}
	const decryptWithVek = async (iv: string, ciphertext: string) => {
		const res = await sendToOffscreen({
			type: "CRYPTO_DECRYPT_OUTER",
			vaultId,
			payload: { iv, ciphertext },
		});
		if (!res.ok) throw new Error(res.error);
		return res.data as string;
	};
	const { iv, ciphertext } = encrypted.data as { iv: string; ciphertext: string };
	const entries = { entriesIv: base64ToBytes(iv), entriesCiphertext: base64ToBytes(ciphertext) };
	if (
		!(await loadedKeyFits({ decryptWithVek }, current)) ||
		!(await loadedKeyFits({ decryptWithVek }, entries))
	) {
		throw new Error("Refusing to write: another key was loaded for this vault meanwhile.");
	}
	return entries;
}

/** Decrypt, mutate, re-encrypt the outer entry list via offscreen so plaintext never leaves it.
 * `vaultId` tags the outer crypto ops so they use that vault's VEK (matching the blob read/write);
 * omitted resolves to the active vault. */
export async function reencryptOuterWithEntryChange(
	currentBlob: VaultBlob,
	mutate: EntryChange,
	vaultId?: string,
): Promise<{ entriesIv: Uint8Array; entriesCiphertext: Uint8Array; entryCount: number } | null> {
	let payload: EntriesPayload;
	if (currentBlob.entriesCiphertext.length === 0) {
		payload = emptyEntriesPayload();
	} else {
		const decrypted = await sendToOffscreen({
			type: "CRYPTO_DECRYPT_OUTER",
			vaultId,
			payload: {
				iv: bytesToBase64(currentBlob.entriesIv),
				ciphertext: bytesToBase64(currentBlob.entriesCiphertext),
			},
		});
		if (!decrypted.ok || typeof decrypted.data !== "string") {
			throw new Error(`outer decrypt failed: ${decrypted.error ?? "no data"}`);
		}
		payload = decodeEntriesPayload(decrypted.data);
	}
	// Keep the background clock ahead of every stamp already on disk.
	for (const v of [...payload.entries, ...(payload.conflicts ?? []), ...payload.tombstones]) {
		for (const stamp of [v.hlc, ...(v.floor ? [v.floor] : []), ...Object.values(v.vv ?? {})]) {
			await witnessStamp(stamp);
		}
	}
	const mutated = await mutate(payload.entries, payload);
	if (!mutated) return null;
	// Spread the payload rather than naming its fields: the mutate callbacks only add and
	// replace entries, so everything else has to survive verbatim. Naming them dropped
	// `settings` on every background write, so a corner-prompt save or a passkey create erased
	// the vault's synced settings, and the next field added here would have gone the same way.
	const sealed = await sealOver(currentBlob, { ...payload, entries: mutated }, vaultId);
	return { ...sealed, entryCount: mutated.length };
}

/** Tell the open windows on this vault that it changed, so they re-decrypt. */
export async function broadcastVaultChanged(vaultId: string): Promise<void> {
	try {
		await api.runtime.sendMessage({ type: "VAULT_CHANGED_EXTERNAL", vaultId });
	} catch {}
}
