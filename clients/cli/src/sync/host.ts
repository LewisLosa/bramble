// Sync in the CLI's agent: core's sync host (docs/sync-host.md) and mailbox (docs/mailbox-service.md),
// wired to the agent's session. They run while a vault is unlocked, over the relay only (no WebRTC,
// so the mesh forwards through the relay, as Firefox's does), and move no files: the CLI keeps no
// attachments. The vault that syncs is the one open, not a recorded active vault.
//
// In the desktop app's folder this is the app's own device, so the two never sync at once: the
// sync hosts follow a gate that opens only while this app holds the folder's sync lease, which it
// gives back within moments of the app wanting it (core's sync-gate; docs/cli.md, "Sharing the
// desktop app's vaults").

import type { StorageAdapter } from "@core/adapters/storage";
import { can } from "@core/flags";
import { createSyncBus } from "@core/sync/host/bus";
import { createEnrollmentHost } from "@core/sync/host/enrollment-host";
import { createRosterHost } from "@core/sync/host/roster-host";
import { createSyncGate } from "@core/sync/host/sync-gate";
import { createInProcessMailbox, type MailboxStatusRecord } from "@core/sync/mailbox";
import { createSyncEnrollment, type EnrollmentShell } from "@core/sync/sync-enrollment";
import { syncKeyFor } from "@core/sync/sync-keys";
import { makeVaultScopedStorage } from "@core/vault/scoped-storage";
import { msg } from "@lingui/core/macro";
import { cliCrypto } from "../adapters/crypto";
import { cliHttp } from "../adapters/http";
import { onVaultWritten } from "../adapters/storage";
import { invoke } from "../host";
import { CliError } from "../i18n";
import { type VaultSession, WrongPasswordError } from "../session/session";
import type { VaultSummary } from "../session/vaults";
import { cliSyncCrypto } from "../sync-crypto";
import { type CliSyncKeys, createCliSyncKeys, createDesktopSyncKeys } from "./keys";

export type CliSync = ReturnType<typeof createCliSync>;

export function createCliSync(deps: {
	storage: StorageAdapter;
	session: VaultSession;
	/** Whether the data dir is the desktop app's: it doesn't change while the agent runs. */
	sharedWithDesktop(): Promise<boolean>;
}) {
	const { storage, session } = deps;
	const bus = createSyncBus();
	const keys = folderKeys(deps);
	const onVaultStateChange = (cb: (locked: boolean) => void) => session.onVaultState(cb);

	/** Whether the desktop app, sharing this folder, takes the sync lease: one from before it doesn't,
	 * and syncs whenever it runs, so this app leaves sync to it. */
	const desktopShares = async () => ((await storage.getMeta<number>(SHARED_SYNC_KEY)) ?? 0) >= 1;
	/** Whether this app may ask for the lease at all. */
	const mayClaim = async () => !(await deps.sharedWithDesktop()) || (await desktopShares());

	const gate = createSyncGate({
		onVaultStateChange,
		isLocked: async () => !session.open,
		lease: {
			claim: async () => (await mayClaim()) && invoke<boolean>("lease_claim"),
			release: async () => {
				await invoke<null>("lease_release");
			},
		},
	});

	const roster = createRosterHost({
		storage,
		crypto: cliCrypto,
		syncCrypto: () => cliSyncCrypto,
		activeVaultId: async () => session.open?.id,
		deviceKeypair: (vaultId) => keys.deviceKeypair(vaultId),
		onVaultStateChange: (cb) => gate.onVaultStateChange(cb),
		isLocked: () => gate.isLocked(),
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

	/** The open vault's signing key, which signs the mailbox's requests and messages. */
	const signing = async () => {
		const vaultId = session.open?.id;
		if (!vaultId) throw new CliError(msg`The vault is locked.`);
		return keys.signingKeypair(vaultId);
	};

	const mailbox = createInProcessMailbox({
		storage,
		crypto: cliCrypto,
		http: cliHttp,
		sigKey: async () => (await signing()).publicKey,
		sign: async (canonical) => cliSyncCrypto.roster_sign((await signing()).secretKey, canonical),
		verify: roster.rosterVerify,
		group: roster.storedGroup,
		vaultDeps: roster.mailboxVaultDeps,
		refusedFor: roster.refusedFor,
		queueApply: roster.queueApply,
		// No `blobs`: the CLI keeps no attachments, so it wants none and sends none.
		activeVaultId: async () => session.open?.id,
		onVaultStateChange: (cb) => gate.onVaultStateChange(cb),
		isLocked: () => gate.isLocked(),
		onVaultWritten,
		onTick: (cb) => {
			const timer = setInterval(cb, MAILBOX_TICK_MS);
			return () => clearInterval(timer);
		},
		// The desktop app's switch: in its folder the two are one device.
		hosted: can("mailboxHosted", "desktop"),
	});

	// What runs as this device finishes before the desktop app may sync as it.
	gate.settleWith(() => roster.queueApply(async () => {}));
	gate.settleWith(() => mailbox.driver.settled());

	/** Follow the lock state: sync and the mailbox while unlocked and the lease is this app's. */
	function start(): () => void {
		const offs = [
			gate.start(),
			roster.initRosterSync(),
			enrollment.endInviteOnLock(),
			mailbox.init(),
		];
		const timer = setInterval(() => void checkLease(), LEASE_CHECK_MS);
		return () => {
			clearInterval(timer);
			for (const off of offs) off();
		};
	}

	/** Hand the lease over when the desktop app wants it, and take it back once it doesn't. */
	async function checkLease(): Promise<void> {
		if (!session.open) return;
		try {
			if (!gate.holding()) await gate.retry();
			else if (await invoke<boolean>("lease_wanted")) await gate.yieldLease();
		} catch (e) {
			bus.report(`sync: ${(e as Error).message}`);
		}
	}

	/** Why this app can't sync the open vault now, in the desktop app's folder: an app too old to
	 * share it, or the app syncing it. Null when it can. */
	async function blockedBy(): Promise<"update-desktop" | "desktop-syncing" | null> {
		if (!(await deps.sharedWithDesktop())) return null;
		if (!(await desktopShares())) return "update-desktop";
		await gate.retry();
		if (gate.holding()) return null;
		return (await invoke<boolean>("lease_wanted")) ? "desktop-syncing" : null;
	}

	/** A mailbox round for this vault now, once the gate lets this app sync: its status, or null
	 * when the desktop app is the one syncing, or when the round takes too long to wait for. */
	async function mailboxRound(vaultId: string): Promise<MailboxStatus | null> {
		await gate.retry();
		if (!gate.holding()) return null;
		// The mailbox follows the gate's unlock a moment after it.
		await new Promise((resolve) => setTimeout(resolve, 0));
		if (!mailbox.driver.current(vaultId)) return null;
		return Promise.race([
			mailbox.driver.syncNow(),
			new Promise<null>((resolve) => setTimeout(() => resolve(null), ROUND_WAIT_MS)),
		]);
	}

	return {
		bus,
		keys,
		gate,
		roster,
		enrollment,
		enrollmentFor,
		mailbox,
		start,
		checkLease,
		blockedBy,
		mailboxRound,
	};
}

/** The desktop app's mark that it takes the sync lease (its storage.rs). */
const SHARED_SYNC_KEY = "storage.sharedSync";
/** How long a command waits for a mailbox round before answering without it. */
const ROUND_WAIT_MS = 15_000;

type MailboxStatus = MailboxStatusRecord["status"];

/** The desktop app's mailbox tick: the driver's rounds run on it while the mailbox is on. */
const MAILBOX_TICK_MS = 5 * 60_000;
/** How soon the desktop app gets the lease after it wants it. */
const LEASE_CHECK_MS = 5_000;

/** The keys for the folder in use: the desktop app's in its folder, else this app's own per vault. */
function folderKeys(deps: {
	storage: StorageAdapter;
	session: VaultSession;
	sharedWithDesktop(): Promise<boolean>;
}): CliSyncKeys {
	const own = createCliSyncKeys({
		storage: deps.storage,
		openVaultId: () => deps.session.open?.id,
		exportVek: () => cliCrypto.exportVek(),
		syncCrypto: cliSyncCrypto,
	});
	const desktop = createDesktopSyncKeys({ storage: deps.storage, syncCrypto: cliSyncCrypto });
	let chosen: Promise<CliSyncKeys> | null = null;
	const keys = () => {
		chosen ??= deps.sharedWithDesktop().then((shared) => (shared ? desktop : own));
		return chosen;
	};
	return {
		deviceKeypair: async (vaultId) => (await keys()).deviceKeypair(vaultId),
		signingKeypair: async (vaultId) => (await keys()).signingKeypair(vaultId),
		publicKey: async (kind, vaultId) => (await keys()).publicKey(kind, vaultId),
		settle: async (vaultId) => (await keys()).settle(vaultId),
		clear: async (vaultId) => (await keys()).clear(vaultId),
	};
}

/** What this device is called in the group until it is renamed there. */
export const DEVICE_LABEL = "Bramble CLI";
