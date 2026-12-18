// This device's sync keys in the CLI: a pair for each vault (the Noise static key, the roster-signing
// key), their private halves sealed under that vault's VEK in the agent's metadata, as the extension
// keeps them (docs/sync-keys-at-rest.md). There is no OS key store to lean on, and a copy of the
// data folder then holds nothing that acts as this device.
//
// A key made before its vault has a VEK (a join: the handshake needs the keys before the vault
// arrives) stays in the agent's memory until that vault unlocks, and is sealed then. A vault in a
// group whose key is missing or won't open gets an error, never a new key: a new one would be a
// stranger to the group.

import type { StorageAdapter } from "@core/adapters/storage";
import {
	openSyncKeyRecord,
	parseSyncKeyRecord,
	SYNC_KEY_KINDS,
	type SyncKey,
	type SyncKeyKind,
	sealSyncKey,
	syncKeyRecordKey,
} from "@core/sync/sync-key-seal";
import { syncKeyFor } from "@core/sync/sync-keys";
import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { CliError } from "../i18n";

export interface CliSyncKeysDeps {
	storage: StorageAdapter;
	/** The vault whose VEK `exportVek` gives, or undefined while none is open. */
	openVaultId(): string | undefined;
	exportVek(): Promise<string>;
	syncCrypto: {
		handshake_generate_keypair(): Promise<{ privateKey: string; publicKey: string }>;
		roster_sig_generate_key(): Promise<{ secretKey: string; publicKey: string }>;
	};
}

const UNREADABLE: Record<SyncKeyKind, MessageDescriptor> = {
	device: msg`this device's sync key can't be read`,
	signing: msg`this device's signing key can't be read`,
};

export type CliSyncKeys = ReturnType<typeof createCliSyncKeys>;

export function createCliSyncKeys(deps: CliSyncKeysDeps) {
	const { storage } = deps;
	/** Made before their vault had a VEK, by `${kind} ${vaultId}`. */
	const held = new Map<string, SyncKey>();
	const heldKey = (kind: SyncKeyKind, vaultId: string) => `${kind} ${vaultId}`;

	// One reader or writer at a time per key, so two callers can't both make one.
	const chains = new Map<string, Promise<unknown>>();
	function serially<T>(kind: SyncKeyKind, vaultId: string, run: () => Promise<T>): Promise<T> {
		const key = heldKey(kind, vaultId);
		const next = (chains.get(key) ?? Promise.resolve()).then(run, run);
		chains.set(
			key,
			next.catch(() => {}),
		);
		return next;
	}

	const read = async (kind: SyncKeyKind, vaultId: string) =>
		parseSyncKeyRecord(kind, await storage.getMeta(syncKeyRecordKey(kind, vaultId)));

	/** This vault's VEK when it is the one open, else null. */
	async function vekFor(vaultId: string): Promise<string | null> {
		if (deps.openVaultId() !== vaultId) return null;
		return deps.exportVek().catch(() => null);
	}

	async function write(kind: SyncKeyKind, vaultId: string, key: SyncKey, vek: string) {
		const sealed = await sealSyncKey(kind, vaultId, key, [vek]);
		await storage.setMeta(syncKeyRecordKey(kind, vaultId), { publicKey: key.publicKey, sealed });
	}

	async function make(kind: SyncKeyKind): Promise<SyncKey> {
		if (kind === "device") {
			const { privateKey, publicKey } = await deps.syncCrypto.handshake_generate_keypair();
			return { publicKey, secret: privateKey };
		}
		const { secretKey, publicKey } = await deps.syncCrypto.roster_sig_generate_key();
		return { publicKey, secret: secretKey };
	}

	/** This vault's key of this kind, opened; made when it has none and isn't in a group. */
	function ensure(kind: SyncKeyKind, vaultId: string): Promise<SyncKey> {
		return serially(kind, vaultId, async () => {
			const stored = await read(kind, vaultId);
			const kept = held.get(heldKey(kind, vaultId));
			const vek = await vekFor(vaultId);
			if (stored?.sealed) {
				if (kept?.publicKey === stored.sealed.publicKey) return kept;
				if (!vek) throw new CliError(msg`The vault is locked.`);
				const secret = await openSyncKeyRecord(vek, kind, vaultId, stored.sealed);
				if (secret === null) throw new CliError(UNREADABLE[kind]);
				return { publicKey: stored.sealed.publicKey, secret };
			}
			const key = stored?.plain ?? kept;
			if (key) {
				if (vek) {
					await write(kind, vaultId, key, vek);
					held.delete(heldKey(kind, vaultId));
				}
				return key;
			}
			if (await storage.getMeta(syncKeyFor("sync.group", vaultId))) {
				throw new CliError(UNREADABLE[kind]);
			}
			const made = await make(kind);
			if (vek) await write(kind, vaultId, made, vek);
			else held.set(heldKey(kind, vaultId), made);
			return made;
		});
	}

	return {
		async deviceKeypair(vaultId: string): Promise<{ privateKey: string; publicKey: string }> {
			const { publicKey, secret } = await ensure("device", vaultId);
			return { privateKey: secret, publicKey };
		},
		async signingKeypair(vaultId: string): Promise<{ secretKey: string; publicKey: string }> {
			const { publicKey, secret } = await ensure("signing", vaultId);
			return { secretKey: secret, publicKey };
		},
		/** This vault's public key of this kind, read without opening anything; null for none. */
		async publicKey(kind: SyncKeyKind, vaultId: string): Promise<string | null> {
			const stored = await read(kind, vaultId);
			if (stored) return stored.sealed ? stored.sealed.publicKey : stored.plain.publicKey;
			return held.get(heldKey(kind, vaultId))?.publicKey ?? null;
		},
		/** Seal what this vault's keys still hold in memory, now that it is open. */
		async settle(vaultId: string): Promise<void> {
			for (const kind of SYNC_KEY_KINDS) {
				if (held.has(heldKey(kind, vaultId))) await ensure(kind, vaultId);
			}
		},
		/** Forget this vault's keys: a reset, or a vault removed. */
		async clear(vaultId: string): Promise<void> {
			for (const kind of SYNC_KEY_KINDS) {
				await serially(kind, vaultId, async () => {
					held.delete(heldKey(kind, vaultId));
					await storage.removeMeta(syncKeyRecordKey(kind, vaultId));
				});
			}
		},
	};
}
