// Device enrollment's host half: the invite and the join sessions, the approval the inviter parks
// on, and the teardowns, for any app that hosts sync (docs/sync-host.md). The UI half is
// sync/sync-enrollment.ts, which reaches this through the app's shell.

import type { EnrollApproval } from "../../adapters/shell";
import type { AdmissionRecord } from "../admission";
import type { WireRecoverySlot } from "../enrollment";
import type { EntriesPayload } from "../entries-payload";
import type { RosterEntry, RosterPayload } from "../roster";
import type { ShortCode } from "../short-code";
import { type EnrollWasm, startEnroll } from "../transport/enroll-host";
import { type InviteAdmission, inviterJudge, joinerRoster } from "../transport/enroll-judge";
import type { MeshSession, PeerSource } from "../transport/peer-session";
import {
	type CourierWasm,
	claimShortCode as claimOverRelay,
} from "../transport/short-code-courier";
import type { SyncBus } from "./bus";

/** An invite over a pipe the host already holds to one peer (the desktop's browser link). */
export interface InviteLink {
	/** Calls `start` with the pipe once a peer is bound to this invite; returns what stops waiting. */
	arm(start: (peerSource: PeerSource) => void): Promise<() => void>;
}

export interface EnrollmentHostDeps {
	crypto: { exportVek(): Promise<string> };
	/** The sync primitives; resolved when needed, as mobile loads them (native or WASM). */
	syncCrypto(): (EnrollWasm & CourierWasm) | Promise<EnrollWasm & CourierWasm>;
	/** This device's Noise static keypair for a vault (desktop and mobile keep one for all). */
	deviceKeypair(vaultId: string | undefined): Promise<{ privateKey: string; publicKey: string }>;
	syncAdmissionSign(password: string, saltB64: string, canonical: string): Promise<string>;
	/** Drop this device's sync keys, for a reset. */
	clearSyncIdentity(): Promise<void>;
	onVaultStateChange(cb: (locked: boolean) => void): () => void;
	bus: Pick<SyncBus, "report" | "emit">;
	/** The roster host's side of it. */
	roster: {
		/** The vault an enrollment should read and write, resolved once at invite time. */
		syncTargetVaultId(): Promise<string | undefined>;
		addToLocalRoster(vaultId: string, added: RosterPayload): Promise<void>;
		maybeStartRosterSync(): Promise<void>;
		stopRosterSync(): void;
		clearGroupState(): Promise<void>;
	};
}

export interface InviteOptions {
	relayUrl: string;
	iceUrl?: string;
	groupKeyB64: string;
	psk: string;
	roster: RosterPayload;
	entries: EntriesPayload;
	passwordCheck?: { saltB64: string; slotIdB64: string; verifierB64: string };
	recoverySlots?: WireRecoverySlot[];
	/** Lets this process admit the joiner itself rather than relying on the window. */
	admission?: InviteAdmission;
	/** Served over the relay only: a peer over a link already has the full code. */
	shortCode?: { code: ShortCode; pairingCode: string };
	/** Delivered over a link to the one peer bound to it: no second check, no short code. */
	link?: InviteLink;
}

export interface JoinOptions {
	relayUrl: string;
	iceUrl?: string;
	groupKeyB64: string;
	psk: string;
	inviterPub: string;
	ownEntry: RosterEntry;
	ownRecord?: AdmissionRecord;
	password?: string;
	requirePasswordExchange?: boolean;
	/** The vault being joined into, for a host that keeps keys per vault. */
	vaultId?: string;
}

export type EnrollmentHost = ReturnType<typeof createEnrollmentHost>;

export function createEnrollmentHost(deps: EnrollmentHostDeps) {
	const { roster, bus } = deps;
	const { report, emit } = bus;

	/**
	 * Add a freshly joined device, already admission-signed by the host if it could be, to this
	 * vault's roster, in the process that ran the enrollment rather than in the window that started
	 * it.
	 *
	 * The window can be closed the moment the code is handed over, and on desktop closing it does
	 * not end the process, so the UI's own copy of this write is the half that can go missing.
	 * Losing it leaves the joiner rejected as "not in roster" when it comes back for ongoing sync,
	 * which reads as a pairing that worked and then silently didn't. Idempotent with the UI write:
	 * the roster merge is a union.
	 *
	 * Failure is reported, not thrown: the enrollment itself succeeded, and the UI may still land
	 * its own write. See docs/p2p-sync-revocation-hardening.md.
	 */
	async function addJoiner(vaultId: string, entryJson: string): Promise<void> {
		try {
			const added = joinerRoster(entryJson);
			if (!added) throw new Error("not a device introduction");
			await roster.addToLocalRoster(vaultId, added);
		} catch (e) {
			report(`sync: could not add the new device to the roster (${(e as Error).message})`);
		}
	}

	let session: MeshSession | null = null;
	/** Taken by each invite and join; moved on by a close, a full stop, and the next enrollment. A
	 * session that arrives for one since moved on is stopped rather than kept: kept, nothing could
	 * end it, and an invite's holds the vault key. */
	let enrollGen = 0;
	/** Stops waiting for the peer a link invite is bound to. */
	let stopLink: (() => void) | null = null;
	/** Where this device's invite stands: waiting for a device (or for the user's answer), or
	 * sending a vault the user let go. Null while no invite is open. */
	let invite: "waiting" | "sending" | null = null;

	/**
	 * The approval the host is parked on. Held here rather than in a component because the joiner
	 * is sitting on an open channel with nothing sent yet, and the window that has to answer can be
	 * closed and reopened before it does.
	 */
	let pendingApproval: {
		sas: string;
		sasEmoji: number[];
		label: string;
		settle: (ok: boolean) => void;
	} | null = null;

	function settleApproval(approved: boolean): void {
		const pending = pendingApproval;
		pendingApproval = null;
		pending?.settle(approved);
	}

	/** Answer the prompt: true releases the vault to the joiner, false burns the invite. */
	async function approveEnrollment(approved: boolean): Promise<void> {
		settleApproval(approved);
	}

	/** The prompt still outstanding, for a window that mounted after it was raised. */
	async function getPendingEnrollApproval(): Promise<EnrollApproval | null> {
		if (!pendingApproval) return null;
		const { sas, sasEmoji, label } = pendingApproval;
		return { sas, sasEmoji, label };
	}

	async function startEnrollInvite(opts: InviteOptions): Promise<void> {
		const syncCrypto = await deps.syncCrypto();
		// Pinned now, for the same reason the VEK is: an invite stays open as long as the code is on
		// screen, and the roster this enrollment writes to must be the one the user is sharing, not
		// whichever vault they switched to before the joiner arrived.
		const vaultId = await roster.syncTargetVaultId();
		const { privateKey, publicKey } = await deps.deviceKeypair(vaultId);
		// Captured now, while the user is demonstrably in the vault they are sharing. The VEK is
		// process-global and an invite stays open as long as the code is on screen, so reading it
		// at send time would ship whichever vault they had switched to by then, handing the joiner
		// something it could never open.
		const vekB64 = await deps.crypto.exportVek();
		const mine = ++enrollGen;

		session?.stop();
		// A new invite supersedes any prompt left over from the last one.
		settleApproval(false);
		const { admission } = opts;

		/** Start the copy: over the link with no second check for a peer bound to it, or over the
		 * relay behind the emoji prompt. */
		const begin = async (peerSource?: PeerSource) => {
			const overLink = peerSource !== undefined;
			const started = await startEnroll("inviter", {
				vekB64,
				admission,
				judge: admission
					? inviterJudge(
							admission,
							opts.roster,
							async (key, message, sig) =>
								Boolean(await syncCrypto.roster_verify?.(key, message, sig)),
							deps.syncAdmissionSign,
						)
					: undefined,
				devicePubB64: publicKey,
				devicePrivB64: privateKey,
				peerSource,
				// Park the transfer on the user's answer: authenticated is not authorized. A link
				// invite was already answered on both screens, and only that peer can hold its key.
				approve: overLink
					? async () => {
							invite = "sending";
							return true;
						}
					: (sas, label) =>
							new Promise<boolean>((resolve) => {
								const settle = (approved: boolean) => {
									if (approved) invite = "sending";
									resolve(approved);
								};
								pendingApproval = { sas: sas.digits, sasEmoji: sas.emoji, label, settle };
								emit({ kind: "enroll-approval", sas: sas.digits, sasEmoji: sas.emoji, label });
							}),
				// The window closed: refuse anything parked on the prompt, and say so rather than
				// leaving a dead prompt on screen.
				onInviteExpired: () => {
					invite = null;
					settleApproval(false);
					emit({ kind: "enroll-expired" });
				},
				onEnrollFailed: (message) => {
					invite = null;
					emit({ kind: "enroll-failed", message });
				},
				onEnrollAttemptFailed: (message) => emit({ kind: "enroll-attempt-failed", message }),
				shortCode: overLink ? undefined : opts.shortCode,
				onShortCodeWrongTry: (triesLeft) => emit({ kind: "short-code-wrong-try", triesLeft }),
				onShortCodeWithdrawn: () => emit({ kind: "short-code-withdrawn" }),
				onShortCodeEnded: () => emit({ kind: "short-code-ended" }),
				// Write the roster here FIRST, then tell the UI. It does the same write, so ordering
				// the two makes its read see this one rather than racing it.
				onEnrolled: (entryJson) => {
					invite = null;
					void (async () => {
						if (vaultId) await addJoiner(vaultId, entryJson);
						emit({ kind: "enrolled", entryJson });
						// Sync starts on unlock, and only for a vault already in a group. A first
						// pairing makes the group, so start it now that the new device is in the roster.
						await roster.maybeStartRosterSync();
					})();
				},
				relayUrl: opts.relayUrl,
				iceUrl: opts.iceUrl,
				groupKeyB64: opts.groupKeyB64,
				psk: opts.psk,
				roster: opts.roster,
				entries: opts.entries,
				passwordCheck: opts.passwordCheck,
				recoverySlots: opts.recoverySlots,
				wasm: syncCrypto,
				report,
			});
			if (mine !== enrollGen) return started.stop();
			session = started;
		};

		stopLink?.();
		stopLink = null;
		invite = "waiting";
		if (!opts.link) return begin();
		// The link binds the invite to the first peer that arrives while it is armed. Nothing starts
		// until then.
		let started = false;
		stopLink = await opts.link.arm((peerSource) => {
			if (started) return;
			started = true;
			void begin(peerSource);
		});
	}

	async function startEnrollJoin(opts: JoinOptions): Promise<void> {
		const syncCrypto = await deps.syncCrypto();
		const { privateKey } = await deps.deviceKeypair(opts.vaultId);
		const mine = ++enrollGen;
		session?.stop();
		invite = null;
		stopLink?.();
		stopLink = null;

		const started = await startEnroll("joiner", {
			relayUrl: opts.relayUrl,
			iceUrl: opts.iceUrl,
			groupKeyB64: opts.groupKeyB64,
			psk: opts.psk,
			inviterPub: opts.inviterPub,
			ownEntry: opts.ownEntry,
			ownRecord: opts.ownRecord,
			password: opts.password,
			requirePasswordExchange: opts.requirePasswordExchange,
			devicePrivB64: privateKey,
			wasm: syncCrypto,
			report,
			onSas: (sas) => emit({ kind: "sas", sas: sas.digits, sasEmoji: sas.emoji }),
			onJoined: (r) => emit({ kind: "joined", vaultBlobB64: r.vaultBlobB64, roster: r.roster }),
			onJoinError: (message) => emit({ kind: "join-error", message }),
		});
		if (mine !== enrollGen) return started.stop();
		session = started;
	}

	/** Fetch the full pairing code from the device showing this short one. */
	async function claimShortCode(code: ShortCode): Promise<string> {
		return claimOverRelay({ code, wasm: await deps.syncCrypto(), report });
	}

	/**
	 * Tear down only the enrollment window, leaving any ongoing sync alone.
	 *
	 * The pairing code is a bearer credential, so the host must stop listening the moment the
	 * dialog closes. But a device adding a third one must not lose its live sync to do it, which
	 * is what a full stop would cost.
	 */
	async function stopEnrollInvite(): Promise<void> {
		closeInvite("invite closed");
	}

	function closeInvite(line: string): void {
		enrollGen++;
		settleApproval(false);
		session?.stop();
		session = null;
		invite = null;
		stopLink?.();
		stopLink = null;
		report(line);
	}

	/**
	 * End an invite still waiting when the vault locks. It holds the vault key, the entries and the
	 * typed password, which a lock must not leave behind. A device on the approval prompt is
	 * refused, and the session ends itself once it has told that device. A vault the user approved
	 * finishes sending. Call once at boot; returns an unsubscribe.
	 */
	function endInviteOnLock(): () => void {
		return deps.onVaultStateChange((locked) => {
			if (!locked || invite !== "waiting") return;
			if (!pendingApproval) return closeInvite("invite closed: the vault locked");
			invite = null;
			settleApproval(false);
			report("invite closed: the vault locked");
		});
	}

	/** Full teardown: enrollment and the ongoing roster session both. */
	async function stopSync(): Promise<void> {
		enrollGen++;
		settleApproval(false);
		session?.stop();
		session = null;
		invite = null;
		stopLink?.();
		stopLink = null;
		roster.stopRosterSync();
		report("disconnected");
	}

	/**
	 * Wipe every trace of sync from this device, for new-vault creation. Core's createVault calls
	 * this through the shell.
	 *
	 * Order matters: stop the mesh before the keys it authenticates with are gone, or the session
	 * keeps running against a group this device can no longer prove membership of.
	 */
	async function resetSyncState(): Promise<void> {
		await stopSync();
		await roster.clearGroupState();
		await deps.clearSyncIdentity();
	}

	return {
		approveEnrollment,
		getPendingEnrollApproval,
		startEnrollInvite,
		startEnrollJoin,
		claimShortCode,
		stopEnrollInvite,
		endInviteOnLock,
		stopSync,
		resetSyncState,
	};
}
