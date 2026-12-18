// Sync in the CLI's agent: core's sync host (docs/sync-host.md), wired to the agent's session. It
// runs while a vault is unlocked, over the relay only (no WebRTC, so the mesh forwards through the
// relay, as Firefox's does), and moves no files: the CLI keeps no attachments. The vault that syncs
// is the one open, not a recorded active vault.

import type { StorageAdapter } from "@core/adapters/storage";
import { createSyncBus } from "@core/sync/host/bus";
import { createEnrollmentHost } from "@core/sync/host/enrollment-host";
import { createRosterHost } from "@core/sync/host/roster-host";
import { createSyncEnrollment, type EnrollmentShell } from "@core/sync/sync-enrollment";
import { syncKeyFor } from "@core/sync/sync-keys";
import { makeVaultScopedStorage } from "@core/vault/scoped-storage";
import { msg } from "@lingui/core/macro";
import { cliCrypto } from "../adapters/crypto";
import { CliError } from "../i18n";
import { type VaultSession, WrongPasswordError } from "../session/session";
import type { VaultSummary } from "../session/vaults";
import { cliSyncCrypto } from "../sync-crypto";
import { createCliSyncKeys } from "./keys";

export type CliSync = ReturnType<typeof createCliSync>;

export function createCliSync(deps: { storage: StorageAdapter; session: VaultSession }) {
	const { storage, session } = deps;
	const bus = createSyncBus();
	const keys = createCliSyncKeys({
		storage,
		openVaultId: () => session.open?.id,
		exportVek: () => cliCrypto.exportVek(),
		syncCrypto: cliSyncCrypto,
	});
	const onVaultStateChange = (cb: (locked: boolean) => void) => session.onVaultState(cb);

	const roster = createRosterHost({
		storage,
		crypto: cliCrypto,
		syncCrypto: () => cliSyncCrypto,
		activeVaultId: async () => session.open?.id,
		deviceKeypair: (vaultId) => keys.deviceKeypair(vaultId),
		onVaultStateChange,
		// The open list is read again from the file the merge wrote.
		notifyExternalChange: () => void session.reload().catch(() => {}),
		bus,
		// Keys a join made before its vault had a key are sealed once it opens.
		onUnlocked: () => {
			const id = session.open?.id;
			if (id) void keys.settle(id).catch((e) => bus.report(`sync: ${(e as Error).message}`));
		},
	});

	const enrollment = createEnrollmentHost({
		crypto: cliCrypto,
		syncCrypto: () => cliSyncCrypto,
		deviceKeypair: (vaultId) => {
			if (!vaultId) throw new CliError(msg`No vault to pair.`);
			return keys.deviceKeypair(vaultId);
		},
		syncAdmissionSign: (password, saltB64, canonical) =>
			cliSyncCrypto.roster_admission_sign(password, saltB64, canonical),
		clearSyncIdentity: async () => {
			const id = session.open?.id;
			if (id) await keys.clear(id);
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

	/** One write to a stored group at a time, as useVault's lock: the sync host waits on it. */
	let groupWrites: Promise<unknown> = Promise.resolve();
	const oneGroupWriteAtATime = <T>(run: () => Promise<T>): Promise<T> => {
		const next = groupWrites.then(run, run);
		groupWrites = next.catch(() => {});
		return next;
	};

	/** Enrollment for one vault, with the CLI as its host: an invite from the open vault, or a join
	 * into a new one. */
	function enrollmentFor(vault: VaultSummary, opts: { deviceName?: string } = {}) {
		const vaultId = vault.id;
		const shell: EnrollmentShell = {
			deviceLabel: () => opts.deviceName?.trim() || DEVICE_LABEL,
			onSyncEvent: bus.onSyncEvent,
			signRoster: async (canonical) =>
				cliSyncCrypto.roster_sign((await keys.signingKeypair(vaultId)).secretKey, canonical),
			startEnrollInvite: ({ viaLink: _overLink, ...invite }) =>
				enrollment.startEnrollInvite(invite),
			startEnrollJoin: ({ viaLink: _overLink, ...join }) =>
				enrollment.startEnrollJoin({ ...join, vaultId }),
			stopSyncSpike: () => enrollment.stopSync(),
			syncAdmissionPublicKey: (password, saltB64) =>
				cliSyncCrypto.roster_admission_public_key(password, saltB64),
			syncAdmissionSign: (password, saltB64, canonical) =>
				cliSyncCrypto.roster_admission_sign(password, saltB64, canonical),
			syncDevicePublicKey: async () => (await keys.deviceKeypair(vaultId)).publicKey,
			syncRosterChanged: async () => {},
			syncSigningPublicKey: async () => (await keys.signingKeypair(vaultId)).publicKey,
		};
		return createSyncEnrollment({
			storage: makeVaultScopedStorage(storage, vaultId),
			syncKey: (k) => syncKeyFor(k, vaultId),
			ensureClock: () => session.clock(vaultId),
			rotateDeviceId: (id) => session.rotateDeviceId(vaultId, id),
			readDecodedBlob: () => session.readDecodedBlob(vaultId),
			unlock: async (password) => {
				if (!(await session.unlock(vault, password))) throw new WrongPasswordError();
			},
			readEntriesPayload: () => session.entriesPayload(),
			oneGroupWriteAtATime,
			shell,
		});
	}

	return { bus, keys, roster, enrollment, enrollmentFor };
}

/** What this device is called in the group until it is renamed there. */
export const DEVICE_LABEL = "Bramble CLI";
