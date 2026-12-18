// This device's sync keys at rest, as a record: the private half of each key (the Noise static key,
// the roster-signing key) sealed under the vault's VEK, the public half readable. The rule and the
// format are in docs/sync-keys-at-rest.md. Where the records live, and when they are sealed, is the
// host's: the extension's background, the CLI's agent.

import { hkdfSubkey, openAesGcm, sealAesGcm } from "../util/aead";
import { base64ToBytes, bytesToBase64 } from "../util/bytes";
import { syncKeyFor } from "./sync-keys";

export type SyncKeyKind = "device" | "signing";

export const SYNC_KEY_KINDS: readonly SyncKeyKind[] = ["device", "signing"];

/** A key's private half (base64, as the WASM made it) with its public half. */
export interface SyncKey {
	publicKey: string;
	secret: string;
}

/** A key as stored: its public half, and its private half sealed under one VEK or more. */
export interface SealedSyncKey {
	publicKey: string;
	sealed: string[];
}

/** A stored record as read: sealed, or plain as an older version wrote it. */
export type StoredSyncKey =
	| { sealed: SealedSyncKey; plain?: never }
	| { plain: SyncKey; sealed?: never }
	| null;

// Older versions stored the private half in the clear under these field names.
const STORED = {
	device: { flat: "sync.deviceKeypair", plainField: "privateKey" },
	signing: { flat: "sync.signingKey", plainField: "secretKey" },
} as const;

const INFO = "bramble/sync-key-at-rest/v1";
const VERSION = 1;
const encoder = new TextEncoder();

/** The flat key a kind's records are named from; `syncKeyRecordKey` scopes it to a vault. */
export const syncKeyFlatName = (kind: SyncKeyKind): string => STORED[kind].flat;

/** Where this vault's record of this kind is kept. */
export const syncKeyRecordKey = (kind: SyncKeyKind, vaultId: string): string =>
	syncKeyFor(STORED[kind].flat, vaultId);

const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** A stored value read as a record, or null when it isn't one. */
export function parseSyncKeyRecord(kind: SyncKeyKind, value: unknown): StoredSyncKey {
	if (typeof value !== "object" || value === null) return null;
	const v = value as Record<string, unknown>;
	if (!isText(v.publicKey)) return null;
	if (Array.isArray(v.sealed) && v.sealed.every(isText)) {
		return { sealed: { publicKey: v.publicKey, sealed: v.sealed } };
	}
	const secret = v[STORED[kind].plainField];
	return isText(secret) ? { plain: { publicKey: v.publicKey, secret } } : null;
}

const aesKey = (vekB64: string) => hkdfSubkey(base64ToBytes(vekB64), INFO);
const aad = (kind: SyncKeyKind, vaultId: string, publicKey: string) =>
	encoder.encode(JSON.stringify([INFO, kind, vaultId, publicKey]));

/** `key` sealed under each of `veks`, every copy opened again before it is kept. */
export async function sealSyncKey(
	kind: SyncKeyKind,
	vaultId: string,
	key: SyncKey,
	veks: string[],
): Promise<string[]> {
	return Promise.all(
		veks.map(async (vekB64) => {
			const ct = await sealAesGcm(
				await aesKey(vekB64),
				encoder.encode(key.secret),
				aad(kind, vaultId, key.publicKey),
			);
			const out = new Uint8Array(1 + ct.length);
			out[0] = VERSION;
			out.set(ct, 1);
			const copy = bytesToBase64(out);
			const record = { publicKey: key.publicKey, sealed: [copy] };
			if ((await openSyncKeyRecord(vekB64, kind, vaultId, record)) !== key.secret) {
				throw new Error("a sealed copy didn't open");
			}
			return copy;
		}),
	);
}

/** Each copy's secret under this VEK, or null where it doesn't open. */
export async function openSyncKeyCopies(
	vekB64: string,
	kind: SyncKeyKind,
	vaultId: string,
	record: SealedSyncKey,
): Promise<(string | null)[]> {
	let key: Uint8Array;
	try {
		key = await aesKey(vekB64);
	} catch {
		return record.sealed.map(() => null);
	}
	const data = aad(kind, vaultId, record.publicKey);
	return Promise.all(
		record.sealed.map(async (copy) => {
			try {
				const bytes = base64ToBytes(copy);
				if (bytes[0] !== VERSION) return null;
				return new TextDecoder().decode(await openAesGcm(key, bytes.subarray(1), data));
			} catch {
				return null;
			}
		}),
	);
}

/** The secret under this VEK, from the first copy that opens; null when none does. */
export async function openSyncKeyRecord(
	vekB64: string,
	kind: SyncKeyKind,
	vaultId: string,
	record: SealedSyncKey,
): Promise<string | null> {
	return (await openSyncKeyCopies(vekB64, kind, vaultId, record)).find((s) => s !== null) ?? null;
}
