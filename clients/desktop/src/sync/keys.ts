// This device's sync identity: the two keypairs that say who it is to the group, kept in the OS
// credential store, not beside the vault, because only their PUBLIC halves ever leave the device.
// The rules (made on first use, never made again while this device is in a group) are core's
// (docs/sync-host.md); this is the desktop's store for them.

import { createDeviceKeys, type SecureStore } from "@core/sync/host/device-keys";
import { invoke } from "@tauri-apps/api/core";
import { desktopStorage } from "../adapters/storage";
import { desktopSyncCrypto } from "../sync-crypto";

/** The OS credential store, through the shell. */
const credentialStore: SecureStore = {
	async get<T>(key: string) {
		const raw = await invoke<string | null>("secure_get", { key });
		if (!raw) return null;
		try {
			return JSON.parse(raw) as T;
		} catch {
			// A damaged value is not the same as an absent one, and treating it as absent would
			// mint a new identity and evict this device from its own sync group without saying so.
			throw new Error(`Stored ${key} is unreadable.`);
		}
	},
	async set(key, value) {
		await invoke("secure_set", { key, value: JSON.stringify(value) });
	},
	async remove(key) {
		await invoke("secure_delete", { key });
	},
};

export const {
	deviceKeypair,
	signingKeypair,
	syncDevicePublicKey,
	syncSigningPublicKey,
	signRoster,
	syncAdmissionPublicKey,
	syncAdmissionSign,
	clearSyncIdentity,
} = createDeviceKeys({
	store: credentialStore,
	storage: desktopStorage,
	syncCrypto: () => desktopSyncCrypto,
});

/**
 * Tell the shell this device's sync key, so a paired browser can ask whether the vault it is
 * looking at is one this app shares.
 *
 * Published rather than read on demand: the private half is in the OS credential store, and
 * reaching for that from the socket thread would raise a Keychain prompt the user did not ask
 * for. Best effort, because a browser that gets no answer simply says less.
 */
export async function publishSyncIdentity(): Promise<void> {
	try {
		await invoke("link_set_sync_identity", { publicKey: await syncDevicePublicKey() });
	} catch {
		// No link, no identity to publish. Nothing downstream depends on it.
	}
}
