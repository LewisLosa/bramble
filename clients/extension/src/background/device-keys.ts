/// <reference types="chrome" />

// This device's sync keys for each vault (the Noise static key and the roster-signing key), with
// their private halves sealed under that vault's VEK. See docs/sync-keys-at-rest.md.

import { CRYPTO_PERSISTENCE_FAILED } from "@core/adapters/crypto";
import {
	openSyncKeyCopies,
	openSyncKeyRecord,
	parseSyncKeyRecord,
	type SealedSyncKey,
	type StoredSyncKey,
	SYNC_KEY_KINDS,
	type SyncKey,
	type SyncKeyKind,
	sealSyncKey,
	syncKeyFlatName,
	syncKeyRecordKey,
} from "@core/sync/sync-key-seal";
import { syncKeyFor } from "@core/sync/sync-keys";
import { bytesToBase64 } from "@core/util/bytes";
import { parseRegistryOrNull, VAULT_REGISTRY_KEY } from "@core/vault/vault-registry";
import { withVaultWriteLock } from "@core/vault/write-lock";
import { api } from "../platform-api";
import { CREATE_GRACE_MS } from "../storage";
import { sendToOffscreen, type VekInstaller } from "./offscreen-client";
import { readAndDecodeVault } from "./vault-io";
import * as vekStore from "./vek-store";

export type SyncKeyState =
	| { status: "none" }
	| { status: "locked"; publicKey: string }
	| { status: "unreadable"; publicKey: string }
	| ({ status: "open" } & SyncKey);

// In chrome.storage.session, which is memory only: a key made before its vault had a VEK.
const unsealedKey = (kind: SyncKeyKind, vaultId: string) =>
	syncKeyFor(`${syncKeyFlatName(kind)}.unsealed`, vaultId);

async function readStored(kind: SyncKeyKind, vaultId: string): Promise<StoredSyncKey> {
	const key = syncKeyRecordKey(kind, vaultId);
	return parseSyncKeyRecord(kind, (await api.storage.local.get(key))[key]);
}

async function writeSealed(kind: SyncKeyKind, vaultId: string, record: SealedSyncKey) {
	await api.storage.local.set({ [syncKeyRecordKey(kind, vaultId)]: record });
}

const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0;

async function readUnsealed(kind: SyncKeyKind, vaultId: string): Promise<SyncKey | null> {
	const key = unsealedKey(kind, vaultId);
	const v = (await api.storage.session.get(key))[key] as Partial<SyncKey> | undefined;
	return isText(v?.publicKey) && isText(v?.secret)
		? { publicKey: v.publicKey, secret: v.secret }
		: null;
}

// One reader or writer at a time per key, so two callers can't both make one.
const chains = new Map<string, Promise<unknown>>();
function serially<T>(kind: SyncKeyKind, vaultId: string, run: () => Promise<T>): Promise<T> {
	const key = syncKeyRecordKey(kind, vaultId);
	const next = (chains.get(key) ?? Promise.resolve()).then(run, run);
	chains.set(
		key,
		next.catch(() => {}),
	);
	return next;
}

/** Seal what is still plain: a record an older version wrote, or a key kept in memory until now. */
async function settle(kind: SyncKeyKind, vaultId: string, vekB64: string): Promise<StoredSyncKey> {
	let stored = await readStored(kind, vaultId);
	const unsealed = await readUnsealed(kind, vaultId);
	const plain = stored?.plain ?? (stored ? null : unsealed);
	if (plain) {
		try {
			const record = {
				publicKey: plain.publicKey,
				sealed: await sealSyncKey(kind, vaultId, plain, [vekB64]),
			};
			await writeSealed(kind, vaultId, record);
			stored = { sealed: record };
		} catch (e) {
			console.warn("[bramble:bg] sealing a sync key failed; it stays as it was", e);
			return stored;
		}
	}
	if (unsealed && stored?.sealed?.publicKey === unsealed.publicKey) {
		// Left behind, it is a copy in memory of what is sealed: gone at the next try or browser exit.
		await api.storage.session.remove(unsealedKey(kind, vaultId)).catch(() => {});
	}
	return stored;
}

async function openNow(kind: SyncKeyKind, vaultId: string): Promise<SyncKeyState> {
	const vek = vekStore.getVek(vaultId);
	const stored = vek ? await settle(kind, vaultId, vek) : await readStored(kind, vaultId);
	const unsealed = await readUnsealed(kind, vaultId);
	if (!stored) return unsealed ? { status: "open", ...unsealed } : { status: "none" };
	if (stored.plain) return { status: "open", ...stored.plain };
	const { publicKey } = stored.sealed;
	if (unsealed?.publicKey === publicKey) return { status: "open", ...unsealed };
	if (!vek) return { status: "locked", publicKey };
	const secret = await openSyncKeyRecord(vek, kind, vaultId, stored.sealed);
	return secret === null
		? { status: "unreadable", publicKey }
		: { status: "open", publicKey, secret };
}

/** This vault's key of this kind, opened if the vault is unlocked (or the key isn't sealed yet). */
export function openSyncKey(kind: SyncKeyKind, vaultId: string): Promise<SyncKeyState> {
	return serially(kind, vaultId, () => openNow(kind, vaultId));
}

/** This vault's key of this kind, made with `make` when there is none, or none that opens.
 * `make` answering null means none may be made; it can throw. */
export function ensureSyncKey(
	kind: SyncKeyKind,
	vaultId: string,
	make: () => Promise<SyncKey | null>,
): Promise<SyncKeyState> {
	return serially(kind, vaultId, async () => {
		const state = await openNow(kind, vaultId);
		if (state.status !== "none" && state.status !== "unreadable") return state;
		const made = await make();
		if (!made) return state;
		const vek = vekStore.getVek(vaultId);
		if (vek) {
			await writeSealed(kind, vaultId, {
				publicKey: made.publicKey,
				sealed: await sealSyncKey(kind, vaultId, made, [vek]),
			});
		} else {
			// Sealed when the vault next gets its key (settle). The key it replaces would hide it.
			if (state.status === "unreadable")
				await api.storage.local.remove(syncKeyRecordKey(kind, vaultId));
			await api.storage.session.set({ [unsealedKey(kind, vaultId)]: made });
		}
		return { status: "open", ...made };
	});
}

/** Deletes the keys of vaults no longer on this device. Older versions could leave them, private
 * halves in the clear, after a join that failed. */
export async function dropOrphanedSyncKeys(): Promise<void> {
	const local = api.storage.local as typeof api.storage.local & {
		getKeys?: () => Promise<string[]>;
	};
	// Listed before the registry is read: a vault's record is written before its keys, so a key
	// listed here belongs to a vault the registry read after still has, or to none. The first
	// storage migration writes keys first, while there is no registry or only a new record.
	const names = local.getKeys ? await local.getKeys() : Object.keys(await local.get(null));
	const reg = parseRegistryOrNull((await local.get(VAULT_REGISTRY_KEY))[VAULT_REGISTRY_KEY]);
	if (!reg || reg.vaults.some((v) => Date.now() - v.createdAt < CREATE_GRACE_MS)) return;
	const ids = new Set(reg.vaults.map((v) => v.id));
	const orphans = names.filter((name) =>
		SYNC_KEY_KINDS.some((kind) => {
			const prefix = syncKeyRecordKey(kind, "");
			return name.startsWith(prefix) && !ids.has(name.slice(prefix.length));
		}),
	);
	if (orphans.length > 0) await local.remove(orphans);
}

/** This vault's public key of this kind, read without opening anything. */
export async function syncPublicKey(kind: SyncKeyKind, vaultId: string): Promise<string | null> {
	const stored = await readStored(kind, vaultId);
	if (stored) return stored.plain ? stored.plain.publicKey : stored.sealed.publicKey;
	return (await readUnsealed(kind, vaultId))?.publicKey ?? null;
}

/** A copy under `next` beside one under `previous`, so whichever key the vault ends up with
 * opens this one. */
async function carry(kind: SyncKeyKind, vaultId: string, previous: string, next: string) {
	const stored = await readStored(kind, vaultId);
	if (stored?.sealed) {
		const record = stored.sealed;
		if ((await openSyncKeyRecord(next, kind, vaultId, record)) !== null) return;
		const secret = await openSyncKeyRecord(previous, kind, vaultId, record);
		if (secret === null) return;
		const added = await sealSyncKey(kind, vaultId, { publicKey: record.publicKey, secret }, [next]);
		await writeSealed(kind, vaultId, { ...record, sealed: [...record.sealed, ...added] });
		return;
	}
	// Not sealed yet: an older version's plain record, or a key kept in memory.
	const key = stored?.plain ?? (await readUnsealed(kind, vaultId));
	if (!key) return;
	await writeSealed(kind, vaultId, {
		publicKey: key.publicKey,
		sealed: await sealSyncKey(kind, vaultId, key, [previous, next]),
	});
}

/** Whether the vault on disk opens under the VEK loaded for it now. */
async function vaultOpensUnderLoadedKey(vaultId: string): Promise<boolean> {
	const blob = await readAndDecodeVault(vaultId).catch(() => null);
	if (!blob || blob.entriesCiphertext.length === 0) return false;
	const res = await sendToOffscreen({
		type: "CRYPTO_DECRYPT_OUTER",
		vaultId,
		payload: {
			iv: bytesToBase64(blob.entriesIv),
			ciphertext: bytesToBase64(blob.entriesCiphertext),
		},
	});
	return res.ok;
}

async function dropOldCopies(vaultId: string): Promise<void> {
	const records = await Promise.all(SYNC_KEY_KINDS.map((kind) => readStored(kind, vaultId)));
	if (!records.some((r) => (r?.sealed?.sealed.length ?? 0) > 1)) return;
	const vek = vekStore.getVek(vaultId);
	if (!vek || !(await vaultOpensUnderLoadedKey(vaultId))) return;
	for (const kind of SYNC_KEY_KINDS) {
		await serially(kind, vaultId, async () => {
			// Changed since the vault was checked: the copies opening under the old one may be all
			// the new one has.
			if (vekStore.getVek(vaultId) !== vek) return;
			const record = (await readStored(kind, vaultId))?.sealed;
			if (!record || record.sealed.length < 2) return;
			const opened = await openSyncKeyCopies(vek, kind, vaultId, record);
			const keep = record.sealed.filter((_, i) => opened[i] !== null);
			if (keep.length === 0 || keep.length === record.sealed.length) return;
			await writeSealed(kind, vaultId, { publicKey: record.publicKey, sealed: keep });
		});
	}
}

// vaultId -> asked again while a run was under way, which then runs once more.
const dropping = new Map<string, boolean>();
/** Under the vault write lock, which a key change holds until it is done or undone. */
function dropOldCopiesSoon(vaultId: string): void {
	if (dropping.has(vaultId)) {
		dropping.set(vaultId, true);
		return;
	}
	void (async () => {
		do {
			dropping.set(vaultId, false);
			await withVaultWriteLock(() => dropOldCopies(vaultId)).catch((e) =>
				console.warn("[bramble:bg] dropping old sync key copies failed", e),
			);
		} while (dropping.get(vaultId));
		dropping.delete(vaultId);
	})();
}

/** Installs a vault's VEK, carrying the sync keys to it when it replaces another. Nothing else
 * reads or writes them until it is in, so none is sealed under the old key alone. */
export const installVekWithSyncKeys: VekInstaller = (vaultId, previous, next, setVek) =>
	serially("device", vaultId, () =>
		serially("signing", vaultId, async () => {
			if (previous !== null && previous !== next) {
				try {
					for (const kind of SYNC_KEY_KINDS) await carry(kind, vaultId, previous, next);
				} catch (cause) {
					throw new Error(
						`${CRYPTO_PERSISTENCE_FAILED}: keeping the sync keys failed: ${String(cause)}`,
					);
				}
			}
			if (!(await setVek())) return false;
			let copies = false;
			for (const kind of SYNC_KEY_KINDS) {
				const vek = vekStore.getVek(vaultId);
				if (!vek) break;
				// Best effort: what isn't sealed now is at the next open.
				const stored = await settle(kind, vaultId, vek).catch((e) => {
					console.warn("[bramble:bg] sealing a sync key failed", e);
					return null;
				});
				if ((stored?.sealed?.sealed.length ?? 0) > 1) copies = true;
			}
			if (copies) dropOldCopiesSoon(vaultId);
			return true;
		}),
	);
