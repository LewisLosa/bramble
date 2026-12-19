// This device's sync identity where it keeps one pair of keys for every vault in the OS key store
// (desktop and mobile): the Noise static key that authenticates the channel, and the Ed25519 seed
// that signs roster entries so a peer can tell an admitted device from an injected one. Only their
// public halves leave the device. See docs/sync-host.md.
//
// Made on first use and stable after. Losing either is not fatal to the vault but does evict this
// device from the group, so nothing here makes one silently on a read failure, or while this device
// is in a group at all: an error propagates rather than quietly minting a new identity.

import type { StorageAdapter } from "../../adapters/storage";
import { hasSignedEntry } from "../roster";
import { vaultsInGroups } from "../sync-keys";

type Awaitable<T> = T | Promise<T>;

/** The OS key store, by name. */
export interface SecureStore {
	/** The value stored under `key`, or null for none. Throws on one it can't read: a damaged value
	 * is not an absent one, and reading it as absent would mint a new identity. */
	get<T>(key: string): Promise<T | null>;
	set(key: string, value: unknown): Promise<void>;
	remove(key: string): Promise<void>;
}

/**
 * A SecureStore over a store of strings, each value kept as JSON: the desktop app's credential
 * store, which the CLI reads too when it shares the app's folder.
 */
export function jsonSecureStore(raw: {
	get(key: string): Promise<string | null>;
	set(key: string, value: string): Promise<void>;
	remove(key: string): Promise<void>;
}): SecureStore {
	return {
		async get<T>(key: string) {
			const stored = await raw.get(key);
			if (!stored) return null;
			try {
				return JSON.parse(stored) as T;
			} catch {
				// A damaged value is not the same as an absent one, and treating it as absent would
				// mint a new identity and evict this device from its own sync group without saying so.
				throw new Error(`Stored ${key} is unreadable.`);
			}
		},
		set: (key, value) => raw.set(key, JSON.stringify(value)),
		remove: (key) => raw.remove(key),
	};
}

export interface DeviceKeypair {
	privateKey: string;
	publicKey: string;
}

export interface SigningKeypair {
	/** The 32-byte Ed25519 seed. Never leaves the device. */
	secretKey: string;
	publicKey: string;
}

export interface DeviceKeyCrypto {
	handshake_generate_keypair(): Awaitable<DeviceKeypair>;
	roster_sig_generate_key(): Awaitable<SigningKeypair>;
	roster_sign(secretB64: string, message: string): Awaitable<string>;
	roster_admission_public_key(password: string, saltB64: string): Awaitable<string>;
	roster_admission_sign(password: string, saltB64: string, canonical: string): Awaitable<string>;
}

/** This device's keys are gone while vaults here are still in their groups, as on a device set up
 * from another one's backup: each device's keys stay on it. Those vaults must leave their groups
 * here before this device can sync again. */
export class SyncKeysLostError extends Error {
	readonly vaultIds: string[];
	constructor(message: string, vaultIds: string[]) {
		super(message);
		this.name = "SyncKeysLostError";
		this.vaultIds = vaultIds;
	}
}

/** Namespaced so the credential store can hold unrelated secrets without collision. */
export const DEVICE_KEYPAIR_KEY = "sync.deviceKeypair";
export const SIGNING_KEY_KEY = "sync.signingKey";

export type DeviceKeys = ReturnType<typeof createDeviceKeys>;

export function createDeviceKeys(deps: {
	store: SecureStore;
	/** Where the vaults' groups are recorded. */
	storage: StorageAdapter;
	/** The sync primitives; resolved when needed, as mobile loads them (native or WASM). */
	syncCrypto(): DeviceKeyCrypto | Promise<DeviceKeyCrypto>;
}) {
	const { store, storage, syncCrypto } = deps;

	/** The groups this device is in, across every vault: both keypairs are shared by all of them. */
	const enrolled = () => vaultsInGroups((k) => storage.getMeta(k));

	/** This device's Noise static keypair. Only the public half goes in the roster. */
	async function deviceKeypair(): Promise<DeviceKeypair> {
		const stored = await store.get<DeviceKeypair>(DEVICE_KEYPAIR_KEY);
		if (stored?.privateKey && stored?.publicKey) return stored;
		// Absent while enrolled: the store lost it, or it didn't come across with the vault.
		const vaults = await enrolled();
		if (vaults.length > 0) {
			throw new SyncKeysLostError(
				"this device's sync key can't be read",
				vaults.map((v) => v.vaultId),
			);
		}
		const generated = await (await syncCrypto()).handshake_generate_keypair();
		await store.set(DEVICE_KEYPAIR_KEY, generated);
		return generated;
	}

	/** This device's Ed25519 roster-signing keypair. See docs/p2p-sync-revocation-hardening.md. */
	async function signingKeypair(): Promise<SigningKeypair> {
		const stored = await store.get<SigningKeypair>(SIGNING_KEY_KEY);
		if (stored?.secretKey && stored?.publicKey) return stored;
		// A signed entry of ours means a key existed. Unsigned ones predate signing, and minting here
		// is how ensureOwnEntrySigned backfills them.
		const vaults = await enrolled();
		if (vaults.length > 0) {
			const { publicKey } = await deviceKeypair();
			if (
				hasSignedEntry(
					vaults.map((v) => v.group.roster),
					publicKey,
				)
			) {
				throw new SyncKeysLostError(
					"this device's signing key can't be read",
					vaults.map((v) => v.vaultId),
				);
			}
		}
		const generated = await (await syncCrypto()).roster_sig_generate_key();
		await store.set(SIGNING_KEY_KEY, generated);
		return generated;
	}

	return {
		deviceKeypair,
		signingKeypair,
		async syncDevicePublicKey(): Promise<string> {
			return (await deviceKeypair()).publicKey;
		},
		async syncSigningPublicKey(): Promise<string> {
			return (await signingKeypair()).publicKey;
		},
		/** Ed25519-sign a canonical roster entry with this device's seed. */
		async signRoster(canonical: string): Promise<string> {
			const { secretKey } = await signingKeypair();
			return (await syncCrypto()).roster_sign(secretKey, canonical);
		},
		/**
		 * This device's admission verify key, derived from the master password and this device's
		 * password-slot salt. Published in the roster so peers can check which NEW devices this one
		 * admits, which is what closes the rogue-injection hole. Derived transiently and never
		 * stored: it comes from a freshly typed password every time.
		 */
		async syncAdmissionPublicKey(password: string, saltB64: string): Promise<string> {
			return (await syncCrypto()).roster_admission_public_key(password, saltB64);
		},
		async syncAdmissionSign(password: string, saltB64: string, canonical: string): Promise<string> {
			return (await syncCrypto()).roster_admission_sign(password, saltB64, canonical);
		},
		/**
		 * Drop this device's sync identity, so a freshly created vault starts un-enrolled. Sync
		 * identity belongs to the vault, not the machine: carrying the old keypair into a new vault
		 * would leave this device claiming a roster seat in a group it is no longer part of.
		 */
		async clearSyncIdentity(): Promise<void> {
			await store.remove(DEVICE_KEYPAIR_KEY);
			await store.remove(SIGNING_KEY_KEY);
		},
	};
}
