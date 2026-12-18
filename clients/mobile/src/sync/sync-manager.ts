// Mobile sync: core's sync host (docs/sync-host.md), wired to the app's adapters. On mobile the one
// webview has a DOM, so the transport runs in-process: WebRTC data channels and the WebSocket relay
// are standard Web APIs in WKWebView. What is the app's own: where its sync crypto comes from, the
// Keychain/Keystore for its keys (with an older version's plaintext copy moved in), and what a
// reset clears that older versions left.

import { Capacitor } from "@capacitor/core";
import { Preferences } from "@capacitor/preferences";
import { DEVICE_ID_KEY } from "@core/index";
import { createSyncBus } from "@core/sync/host/bus";
import {
	createDeviceKeys,
	DEVICE_KEYPAIR_KEY,
	type DeviceKeypair,
	type SecureStore,
} from "@core/sync/host/device-keys";
import { createEnrollmentHost } from "@core/sync/host/enrollment-host";
import { createRosterHost, GROUP_KEY } from "@core/sync/host/roster-host";
import { mobileCrypto } from "../adapters/crypto";
import { mobileFiles } from "../adapters/files";
import { mobileSlotMarks } from "../adapters/slot-marks";
import { mobileStorage } from "../adapters/storage";
import { notifyExternalChange, onVaultStateChange } from "../adapters/vault-session";
import { nativeSyncCrypto, type SyncCrypto } from "../native-crypto";
import { secureStorage } from "../secure-storage";
import { loadWasm } from "../wasm-loader";

export { ACTIVE_VAULT_KEY } from "@core/sync/host/roster-host";

// Sync transport crypto (Noise handshake + Nostr + roster signing): native on device (iOS +
// Android), so it shares the one native module that holds the VEK (the vault already runs native
// there) and works under iOS Lockdown Mode where WASM is gone. The in-webview WASM module is only
// the dev-browser fallback; its VaultCrypto type covers only the crypto slice, so the sync ops are
// asserted onto SyncCrypto there. The transport awaits every call, so the async native / sync WASM
// split is transparent. Mirrors the vault dispatch in adapters/crypto.ts.
function loadSyncCrypto(): Promise<SyncCrypto> {
	return Capacitor.isNativePlatform()
		? Promise.resolve(nativeSyncCrypto)
		: loadWasm().then((w) => w as SyncCrypto);
}

/** The Keychain/Keystore. The plugin reports any error as absent; a device in a group then gets
 * an error rather than a new identity (core's rule). */
const keyStore: SecureStore = {
	async get<T>(key: string) {
		const stored = (await secureStorage.get<T>(key)) ?? null;
		if (key !== DEVICE_KEYPAIR_KEY) return stored;
		const pair = stored as Partial<DeviceKeypair> | null;
		if (pair?.privateKey && pair?.publicKey) return stored;
		// Move an earlier keypair out of plaintext Preferences, keeping the identity so an existing
		// pairing keeps working, then purge the insecure copy.
		const legacy = await mobileStorage.getMeta<DeviceKeypair>(DEVICE_KEYPAIR_KEY);
		if (legacy?.privateKey && legacy?.publicKey) {
			await secureStorage.set(DEVICE_KEYPAIR_KEY, legacy);
			await Preferences.remove({ key: `meta:${DEVICE_KEYPAIR_KEY}` });
			return legacy as T;
		}
		return stored;
	},
	async set(key, value) {
		await secureStorage.set(key, value);
	},
	async remove(key) {
		// Removing a key that isn't there may reject.
		await secureStorage.remove(key).catch(() => {});
	},
};

const keys = createDeviceKeys({
	store: keyStore,
	storage: mobileStorage,
	syncCrypto: loadSyncCrypto,
});
export const {
	syncDevicePublicKey,
	syncSigningPublicKey,
	signRoster,
	syncAdmissionPublicKey,
	syncAdmissionSign,
} = keys;

const bus = createSyncBus();
export const { onSyncStatus, onSyncEvent } = bus;

const roster = createRosterHost({
	storage: mobileStorage,
	crypto: mobileCrypto,
	syncCrypto: loadSyncCrypto,
	slotMarks: mobileSlotMarks,
	files: mobileFiles,
	deviceKeypair: keys.deviceKeypair,
	onVaultStateChange,
	notifyExternalChange,
	bus,
});

export const {
	activeVaultId,
	storedGroup,
	rosterVerify,
	restartRosterSync: restartSync,
	queueApply,
	refusedFor,
	mailboxVaultDeps,
	retargetActiveVault,
	initRosterSync,
} = roster;

const enrollment = createEnrollmentHost({
	crypto: { exportVek: async () => (await loadSyncCrypto()).export_vek() },
	syncCrypto: loadSyncCrypto,
	deviceKeypair: keys.deviceKeypair,
	syncAdmissionSign: keys.syncAdmissionSign,
	// Older versions kept the group, the device id and a plaintext keypair flat, not per vault: a
	// fresh vault mustn't inherit them either.
	clearSyncIdentity: async () => {
		await Promise.all([
			mobileStorage.removeMeta(GROUP_KEY),
			mobileStorage.removeMeta(DEVICE_ID_KEY),
			mobileStorage.removeMeta(DEVICE_KEYPAIR_KEY),
		]);
		await keys.clearSyncIdentity();
	},
	onVaultStateChange,
	bus,
	roster: {
		syncTargetVaultId: roster.activeVaultId,
		addToLocalRoster: roster.addToLocalRoster,
		maybeStartRosterSync: roster.maybeStartRosterSync,
		stopRosterSync: roster.stopRosterSync,
		clearGroupState: roster.clearGroupState,
	},
});

export const {
	approveEnrollment,
	getPendingEnrollApproval,
	startEnrollInvite,
	startEnrollJoin,
	claimShortCode,
	stopEnrollInvite,
	endInviteOnLock,
	stopSync,
	resetSyncState,
} = enrollment;
