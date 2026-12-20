import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { useNavigate } from "@tanstack/react-router";
import { Check, ChevronDown, ChevronRight, Copy, MoreHorizontal, X } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useCan, usePlatform } from "../../../../context/PlatformContext";
import { usePendingEnrollApproval } from "../../../../hooks/usePendingEnrollApproval";
import { useVault, useVaultActions } from "../../../../hooks/useVault";
import { useVaultRegistry } from "../../../../hooks/useVaultRegistry";
import {
	activeDevices,
	alsoRemoved,
	decodePairingCode,
	type RosterEntry,
	type RosterPayload,
	SYNC_LAST_SYNCED_KEY,
} from "../../../../sync";
import { type AdmissionState, admits, isBehind, trustedKeys } from "../../../../sync/admission";
import {
	admissionStore,
	liveWaiting,
	type WaitingDevice,
	waitingName,
	waitingReason,
} from "../../../../sync/admission-store";
import { SyncKeysLostError } from "../../../../sync/host/device-keys";
import { OldPasswordError } from "../../../../sync/sync-enrollment";
import { leaveGroup, readSyncStopped, type SyncStopped } from "../../../../sync/sync-keys";
import { deriveIceUrl, iceUrlForRelay } from "../../../../sync/transport/ice";
import { DEFAULT_RELAY, relayOrDefault } from "../../../../sync/transport/relay-url";
import { formatAgo, formatDate } from "../../../../util/format-date";
import { SasDisplay } from "../../../components/SasDisplay";
import { SyncKeysLost } from "../../../components/SyncKeysLost";
import { AdvancedDisclosure } from "../../../components/ui/advanced-disclosure";
import { Button } from "../../../components/ui/button";
import { DropdownMenu, DropdownMenuItem } from "../../../components/ui/dropdown-menu";
import { InlineConfirm } from "../../../components/ui/inline-confirm";
import { Modal } from "../../../components/ui/modal";
import { PasswordField } from "../../../components/ui/password-field";
import { TextField } from "../../../components/ui/text-field";
import { cn } from "../../../components/ui/utils";
import { useDeviceNames } from "../../../hooks/useDeviceNames";
import { MailboxCheckIn, useMailboxCheckIns } from "./MailboxSection";
import { PairAgainButton, PairAgainDialog } from "./PairAgain";
import { deviceNamer, fingerprint, fullStamp, shortStamp } from "./sync-log";

const inputClass =
	"w-full px-3 py-1.5 text-xs font-mono rounded-lg border border-input-border bg-transparent focus:outline-none focus:border-primary";

interface SyncGroup {
	groupKey: string;
	roster: RosterPayload;
}

/** One line of the sync log, and when it was logged. */
interface LogLine {
	at: number;
	text: string;
}
const logLine = (text: string): LogLine => ({ at: Date.now(), text });

/** A device's key, and when it was added when that's a date. */
function KeyAndDate({ publicKey, addedAt }: { publicKey: string; addedAt?: number }) {
	if (addedAt === undefined || !formatDate(addedAt)) return fingerprint(publicKey);
	return (
		<Trans>
			{fingerprint(publicKey)} · added {formatDate(addedAt)}
		</Trans>
	);
}

/** m:ss for the invite countdown. */
const mmss = (seconds: number): string =>
	`${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

/** A device's name, edited in place. Enter or leaving the field saves; Escape cancels (null). */
function DeviceNameField({
	initial,
	onDone,
}: {
	initial: string;
	onDone: (name: string | null) => void;
}) {
	const { t } = useLingui();
	const [value, setValue] = useState(initial);
	// Closing the field can blur it, and that blur must not save what Escape threw away.
	const done = useRef(false);
	const finish = (name: string | null) => {
		if (done.current) return;
		done.current = true;
		onDone(name);
	};
	return (
		<TextField
			size="sm"
			label={t`Device name`}
			value={value}
			maxLength={64}
			autoFocus
			autoComplete="off"
			onChange={(e) => setValue(e.target.value)}
			onKeyDown={(e) => {
				if (e.key === "Enter") finish(value);
				if (e.key === "Escape") finish(null);
			}}
			onBlur={() => finish(value)}
		/>
	);
}

/**
 * Device sync panel. State-aware: before you're in a group it offers "add a device"
 * and "join from a code"; once enrolled it shows the synced devices + a disconnect
 * (leave the group, go offline-only) and per-device remove. See docs/p2p-sync.md.
 */
export function SyncConnectSection() {
	const { shell, storage } = usePlatform();
	const {
		inviteDevice,
		removeDevice,
		removeWaitingDevice,
		letInWaitingDevice,
		verifyMasterPassword,
		confirmSyncPassword,
	} = useVaultActions();
	const { hasPasswordSlot } = useVault();
	const navigate = useNavigate();
	const { syncKey } = useVaultRegistry();
	const canPerVaultSync = useCan("perVaultSync");
	const { t } = useLingui();
	// The panel is active-vault-scoped on every platform: refreshGroup, inviteDevice, and the
	// background sync-manager all read/write this vault's namespaced `sync.group`, so the devices,
	// invite, and disconnect shown here all act on the active vault (single-active on mobile, one of
	// several on the extension). See docs/multiple-vaults.md.
	// Hosted relay by default; overridable under Advanced. Loaded from storage below.
	const [relayUrl, setRelayUrl] = useState(DEFAULT_RELAY);
	const [iceUrl, setIceUrl] = useState(() => deriveIceUrl(DEFAULT_RELAY));
	const [pairingCode, setPairingCode] = useState<string | null>(null);
	/** Typed on the other device to fetch `pairingCode`. Null when this invite has none. */
	const [offeredShort, setOfferedShort] = useState<string | null>(null);
	/** The host stopped serving it: its room never opened, or a device used it. Can arrive before
	 * the invite returns, so it's a flag cleared before asking rather than clearing the code. */
	const [shortEnded, setShortEnded] = useState(false);
	const shortCode = shortEnded ? null : offeredShort;
	/** Too many wrong short codes: the host stopped serving it. The QR and full code still work. */
	const [shortWithdrawn, setShortWithdrawn] = useState(false);
	const [showFullCode, setShowFullCode] = useState(false);
	const [shortCopied, setShortCopied] = useState(false);
	// Seconds left on the open invite. Cosmetic: the host enforces the window with its own timer.
	const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
	// The last gate before the vault leaves this device: until it is answered the joiner is
	// authenticated but has been sent nothing. The hook converges on the host, not one event.
	const [approval, setApproval] = usePendingEnrollApproval(shell, pairingCode !== null);
	/** The host closed the window. Independent of the countdown, which only runs while mounted. */
	const [hostExpired, setHostExpired] = useState(false);
	/** A join attempt killed the invite. Replaces the code: a dead QR just gets scanned again. */
	const [inviteError, setInviteError] = useState<string | null>(null);
	/** An attempt failed WITHOUT spending the invite. Sits under the code, which is still good. */
	const [attemptNote, setAttemptNote] = useState<string | null>(null);
	const [confirmDisconnect, setConfirmDisconnect] = useState(false);
	const [pairingAgain, setPairingAgain] = useState(false);
	const [removingId, setRemovingId] = useState<string | null>(null);
	// Names are synced settings, so any device can name any device. See useDeviceNames.
	const { nameOf, rename, canRename } = useDeviceNames();
	const checkIns = useMailboxCheckIns();
	const [renamingId, setRenamingId] = useState<string | null>(null);
	// Master-password gate before adding a device: the re-entered password admission-signs the new
	// device (Item A). A vault without one may not pair. See docs/p2p-sync-revocation-hardening.md.
	const [pwGateOpen, setPwGateOpen] = useState(false);
	const [pwRequiredOpen, setPwRequiredOpen] = useState(false);
	const [gatePassword, setGatePassword] = useState("");
	const [gateError, setGateError] = useState<string | null>(null);
	const [gateBusy, setGateBusy] = useState(false);
	const [log, setLog] = useState<LogLine[]>([]);
	/** What the last action couldn't do, said where its buttons are; the log keeps the detail. */
	const [actionError, setActionError] = useState<string | null>(null);
	const logRef = useRef<HTMLDivElement>(null);
	const [logCopied, setLogCopied] = useState(false);
	const [syncingNow, setSyncingNow] = useState(false);

	// Group membership (source of truth for "are we paired, and with whom"). undefined
	// while loading so we don't flash the onboarding UI over an existing group.
	const [group, setGroup] = useState<SyncGroup | null | undefined>(undefined);
	const [myPub, setMyPub] = useState<string | null>(null);
	// This device's group admission key, null until its master password is typed, and the devices
	// it couldn't check yet. See docs/p2p-sync-revocation-hardening.md, "Group admission key".
	const [admission, setAdmission] = useState<AdmissionState | null>(null);
	const [waiting, setWaiting] = useState<WaitingDevice[]>([]);
	// The device's sync key failed to load, as opposed to not having loaded yet.
	const [keyUnreadable, setKeyUnreadable] = useState(false);
	// The keys are gone, not just unreadable: the vaults still in a group under them.
	const [keysLost, setKeysLost] = useState<string[] | null>(null);
	// Epoch ms of the last successful reconcile with a peer (null = never / not loaded).
	const [lastSynced, setLastSynced] = useState<number | null>(null);
	// Why sync didn't start on this device, as the host last recorded; null while it runs.
	const [stopped, setStopped] = useState<SyncStopped | null>(null);

	const refreshGroup = useCallback(async () => {
		const store = admissionStore(storage, syncKey);
		let lost: string[] | null = null;
		const [g, pub, held, list] = await Promise.all([
			storage.getMeta<SyncGroup>(syncKey("sync.group")),
			shell.syncDevicePublicKey().catch((e: unknown) => {
				lost = e instanceof SyncKeysLostError ? e.vaultIds : null;
				return undefined;
			}),
			store.state(),
			store.waiting(),
		]);
		// Kept as they were when unchanged: a fresh copy each read re-renders, and the read runs again.
		const same = <T,>(a: T, b: T) => JSON.stringify(a) === JSON.stringify(b);
		setAdmission((prev) => (same(prev, held) ? prev : held));
		setWaiting((prev) => (same(prev, list) ? prev : list));
		setGroup(g ?? null);
		setMyPub(pub ?? null);
		setKeyUnreadable(pub === undefined);
		setKeysLost((prev) => (same(prev, lost) ? prev : lost));
	}, [storage, syncKey, shell]);

	/** The group couldn't be read at all, so the page can't say whether this vault syncs. */
	const [groupUnreadable, setGroupUnreadable] = useState(false);
	useEffect(() => {
		refreshGroup().then(
			() => setGroupUnreadable(false),
			() => setGroupUnreadable(true),
		);
	}, [refreshGroup]);

	// Reflect the relays this device actually uses (default, or adopted at enrollment).
	useEffect(() => {
		void (async () => {
			const [r, i] = await Promise.all([
				storage.getMeta<string>("sync.relay"),
				storage.getMeta<string>("sync.iceUrl"),
			]);
			if (r) setRelayUrl(r);
			// Show the stored endpoint, else the one derived from the relay (never blank).
			setIceUrl(i || deriveIceUrl(r || DEFAULT_RELAY));
		})();
	}, [storage]);

	// Persist on edit so the choice survives and ongoing sync + Settings pick it up.
	const onRelayChange = (v: string) => {
		setRelayUrl(v);
		const url = v.trim();
		void (url ? storage.setMeta("sync.relay", url) : storage.removeMeta("sync.relay")); // blank = hosted
		const ice = iceUrlForRelay(iceUrl, relayOrDefault(relayUrl.trim()), relayOrDefault(url));
		if (ice !== iceUrl) onIceChange(ice);
	};
	const onIceChange = (v: string) => {
		setIceUrl(v);
		void storage.setMeta("sync.iceUrl", v);
	};

	// Read through a ref so the subscription doesn't depend on refreshGroup's identity, which
	// changes whenever the registry re-reads: re-subscribing drops events landing in the gap.
	const refreshGroupRef = useRef(refreshGroup);
	refreshGroupRef.current = refreshGroup;

	// A device finishing enrollment (inviter side) or this device joining changes the roster.
	// "synced" carries the last-synced tick on mobile (in-process); the extension uses subscribeMeta.
	useEffect(() => {
		const off = shell.onSyncEvent((e) => {
			if (e.kind === "enrolled" || e.kind === "joined" || e.kind === "roster")
				void refreshGroupRef.current();
			if (e.kind === "synced") setLastSynced(e.at ?? Date.now());
			// The host is the authority on expiry, not the countdown: this panel may not have been
			// mounted for it (an extension popup closes on focus loss).
			if (e.kind === "enroll-expired") setHostExpired(true);
			if (e.kind === "enroll-failed") setInviteError(e.message || null);
			// Non-fatal: the code is still live, so keep it up and just say what happened.
			if (e.kind === "enroll-attempt-failed") setAttemptNote(e.message || null);
			// A later attempt got further, so the earlier note is stale.
			if (e.kind === "enroll-approval") setAttemptNote(null);
			if (e.kind === "short-code-wrong-try")
				setAttemptNote(t`A wrong code was entered on another device.`);
			if (e.kind === "short-code-ended") setShortEnded(true);
			if (e.kind === "short-code-withdrawn") {
				setShortWithdrawn(true);
				setAttemptNote(null);
			}
		});
		return off;
	}, [shell, t]);

	// The roster also changes underneath this panel without a sync event: the phase-1 signature
	// backfill writes it from a post-unlock effect in this same context, so the device it just
	// signed would otherwise keep reading "Unsigned" until the panel is reopened. Subscribing to the
	// key covers that and the background's own merges. A no-op where subscribeMeta is absent; those
	// hosts emit the in-process "roster" event handled above.
	useEffect(() => {
		const offs = ["sync.group", "sync.admission", "sync.waiting", "sync.introduced"].map((k) =>
			storage.subscribeMeta?.(syncKey(k), () => void refreshGroupRef.current()),
		);
		return () => {
			for (const off of offs) off?.();
		};
	}, [storage, syncKey]);

	// "Last synced": read the persisted stamp on mount, and on the extension live-refresh via
	// storage change events (the background writes it). No-op subscription on mobile, where the
	// onSyncEvent "synced" tick above carries updates instead.
	useEffect(() => {
		const key = syncKey(SYNC_LAST_SYNCED_KEY);
		const read = () => void storage.getMeta<number>(key).then((v) => setLastSynced(v ?? null));
		read();
		return storage.subscribeMeta?.(key, read);
	}, [storage, syncKey]);

	useEffect(() => {
		const key = syncKey("sync.stopped");
		const read = () => void storage.getMeta(key).then((v) => setStopped(readSyncStopped(v)));
		read();
		return storage.subscribeMeta?.(key, read);
	}, [storage, syncKey]);

	// Stream transport status into the log for the panel's lifetime so enrollment
	// progress shows on both sides. The inviter's connection happens after its pairing
	// modal is dismissed, so a modal- or action-scoped subscription would miss it.
	useEffect(
		() => shell.onSyncStatus((text, at) => setLog((prev) => [...prev, { at, text }])),
		[shell],
	);

	// biome-ignore lint/correctness/useExhaustiveDependencies: scroll to newest on each line
	useEffect(() => {
		logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
	}, [log]);

	const copyLog = async () => {
		try {
			// Without device names: copies go into public bug reports.
			await navigator.clipboard.writeText(
				log.map((l) => `${fullStamp(l.at)} ${l.text}`).join("\n"),
			);
			setLogCopied(true);
			setTimeout(() => setLogCopied(false), 1500);
		} catch {
			// Clipboard can be blocked; the log stays on screen and selectable.
		}
	};

	// TODO(i18n): note()/run() labels and ✅ messages below feed the hidden debug log
	// (its render is commented out), so they're left untranslated for now.
	const note = (line: string) => setLog((prev) => [...prev, logLine(line)]);
	// Status streaming is a panel-lifetime subscription (below); here we just reset the
	// log to the action's label and surface a thrown failure.
	const run = async (label: string, fn: () => Promise<void>) => {
		setLog([logLine(label)]);
		setActionError(null);
		try {
			await fn();
		} catch (e) {
			if (e instanceof SyncKeysLostError) {
				note(`error: ${e.message}`);
				setKeysLost(e.vaultIds);
				return;
			}
			const message =
				e instanceof OldPasswordError
					? t`This device still uses your old master password. Change it here first.`
					: (e as Error).message;
			note(e instanceof OldPasswordError ? message : `error: ${message}`);
			setActionError(message);
		}
	};
	/** A failure outside `run`: logged, and said on screen. */
	const failed = (e: unknown) => {
		const message = (e as Error).message;
		note(`error: ${message}`);
		setActionError(message);
	};

	// The open invite's deadline, read back off the code we just handed the user.
	const inviteExp = useMemo(() => {
		if (pairingCode === null) return null;
		try {
			return decodePairingCode(pairingCode).exp ?? null;
		} catch {
			return null;
		}
	}, [pairingCode]);

	useEffect(() => {
		if (inviteExp === null) {
			setSecondsLeft(null);
			return;
		}
		const tick = () => setSecondsLeft(Math.max(0, Math.ceil((inviteExp - Date.now()) / 1000)));
		tick();
		const id = setInterval(tick, 1000);
		return () => clearInterval(id);
	}, [inviteExp]);

	// Either signal: the countdown is the smooth one, the host event is the reliable one.
	const inviteExpired = secondsLeft === 0 || hostExpired;

	// Withdraw a prompt our own code's countdown has outrun. Not on `hostExpired`: the host refuses
	// its own parked prompt on expiry and usePendingEnrollApproval drops it, while the flag outlives
	// that invite and would refuse the next one's prompt on sight, such as the browser link's.
	useEffect(() => {
		if (secondsLeft !== 0 || !approval) return;
		setApproval(null);
		void shell.approveEnrollment?.(false);
	}, [secondsLeft, approval, shell, setApproval]);

	// Copying or sharing the code keeps the vault unlocked through one trip to another app, until the
	// invite runs out: the code has to leave somehow, and the lock that leaving brings ends the
	// invite. Once the code is gone there is nothing to carry.
	const carryingCode = useCallback(() => {
		if (inviteExp !== null) shell.keepUnlockedWhileAway?.(inviteExp);
	}, [shell, inviteExp]);
	const copyShortCode = async (code: string) => {
		carryingCode();
		try {
			await navigator.clipboard.writeText(code);
			setShortCopied(true);
			setTimeout(() => setShortCopied(false), 1500);
		} catch {
			// Clipboard can be blocked; the code stays on screen to type.
		}
	};
	useEffect(() => {
		if (pairingCode === null) return;
		return () => shell.keepUnlockedWhileAway?.(0);
	}, [shell, pairingCode]);

	// Dismissing the UI must stop the host listening too. Not stopSyncSpike, which would also drop
	// this device's ongoing sync.
	const closeInvite = useCallback(() => {
		setPairingCode(null);
		setApproval(null);
		void shell.stopEnrollInvite?.();
	}, [shell, setApproval]);

	// Answering spends the invite either way, so the UI just closes; retrying means reopening
	// "Add a device", which mints a fresh code.
	const answerApproval = useCallback(
		(approved: boolean) => {
			setApproval(null);
			// Not closeInvite(): that stops the host, and on approval the transfer is in flight.
			setPairingCode(null);
			void shell.approveEnrollment?.(approved);
		},
		[shell, setApproval],
	);

	const devices = group ? activeDevices(group.roster) : [];
	// Removing a device revokes its keys, so another entry of the same device goes with it.
	const goesWith = new Map(
		devices.map((d) => [
			d.id,
			(group ? alsoRemoved(group.roster, d.id) : []).map((o) => nameOf(o) || t`device`).join(", "),
		]),
	);
	const others = myPub ? devices.filter((d) => d.publicKey !== myPub) : devices;
	const inGroup = group != null;
	const paired = others.length > 0;
	// Peers check this device's key against rosters copied from ours, so missing here means missing
	// everywhere: it can neither sync nor pair anyone until it joins again.
	const unrecognized = inGroup && myPub !== null && !devices.some((d) => d.publicKey === myPub);
	const notSyncing = inGroup && (keyUnreadable || unrecognized);
	// Sync didn't start. Unlike the two above, starting it again can fix it.
	const didntStart = inGroup && !notSyncing && stopped !== null;
	// Roster entries carry an Ed25519 signature since 2026-07-09, but only devices that have
	// created, joined or invited since then have one: nothing re-signs on its own, so a device that
	// predates it stays unsigned until Bramble is opened on it (the backfill in useSyncEnrollment).
	// Surfaced because enforcement is what phase 2 turns on. See docs/p2p-sync-revocation-hardening.md.
	const unsigned = devices.filter((d) => !d.sigKey);
	const records = group?.roster.records ?? [];
	const trusted = admission ? trustedKeys(admission.key, records) : null;
	// Only a device with a key can say which devices nobody it trusts has confirmed.
	const unconfirmed = (d: RosterEntry) =>
		trusted !== null && d.publicKey !== myPub && !admits(d, records, trusted);
	const behind = admission ? isBehind(admission.key, records, admission.previous) : false;
	// "This device" first, then most-recently-added.
	const sortedDevices = [...devices].sort((a, b) =>
		a.publicKey === myPub ? -1 : b.publicKey === myPub ? 1 : b.addedAt - a.addedAt,
	);
	const nameInLog = deviceNamer(devices.map((d) => ({ publicKey: d.publicKey, name: nameOf(d) })));
	const now = Date.now();

	const addDevice = (password: string) =>
		run("creating pairing code…", async () => {
			// A fresh invite; clear the previous one's expiry/failure.
			setHostExpired(false);
			setInviteError(null);
			setAttemptNote(null);
			setShortEnded(false);
			const invite = await inviteDevice(
				relayOrDefault(relayUrl),
				iceUrl.trim() || undefined,
				password,
			);
			setOfferedShort(invite.shortCode);
			setShortWithdrawn(false);
			setShowFullCode(false);
			setPairingCode(invite.code);
			await refreshGroup();
		});
	// "Add device" entry point: confirm the master password first (it admission-signs the joiner).
	// The same prompt derives this device's admission key when it has none yet.
	const [gateFor, setGateFor] = useState<"invite" | "confirm">("invite");
	// A device to let in once the password is typed: one that introduced itself, on a device with no key.
	const [letInAfter, setLetInAfter] = useState<RosterEntry | null>(null);
	/** The waiting device a Let in last failed for, and one a Remove was refused for. */
	const [letInFailed, setLetInFailed] = useState<string | null>(null);
	const [removeRefused, setRemoveRefused] = useState<string | null>(null);
	const openGate = (purpose: "invite" | "confirm", letIn: RosterEntry | null = null) => {
		setGateFor(purpose);
		setLetInAfter(letIn);
		setGatePassword("");
		setGateError(null);
		setPwGateOpen(true);
	};
	const beginAddDevice = () => {
		if (!hasPasswordSlot) return void setPwRequiredOpen(true);
		openGate("invite");
	};
	const confirmGate = async () => {
		setGateBusy(true);
		setGateError(null);
		let standing: Awaited<ReturnType<typeof confirmSyncPassword>>;
		try {
			standing =
				gateFor === "confirm"
					? await confirmSyncPassword(gatePassword)
					: (await verifyMasterPassword(gatePassword))
						? "ready"
						: "wrong";
		} catch {
			setGateError(t`Something went wrong. Please try again.`);
			return;
		} finally {
			setGateBusy(false);
		}
		if (standing === "wrong") return void setGateError(t`Incorrect master password`);
		if (standing === "unsupported") {
			return void setGateError(t`This device can't check new devices.`);
		}
		const password = gatePassword;
		setPwGateOpen(false);
		setGatePassword("");
		if (gateFor === "invite") {
			await addDevice(password);
			return;
		}
		if (letInAfter !== null) await letInNow(letInAfter);
		await refreshGroup().catch(() => {});
	};
	/** Let in the waiting device the user saw, and say so when that didn't happen: one that changed
	 * since is refused. */
	const letInNow = async (seen: RosterEntry) => {
		setLetInFailed(null);
		const done = await letInWaitingDevice(seen).catch(() => false);
		if (!done) setLetInFailed(seen.id);
		await refreshGroup().catch(() => {});
	};
	const letIn = (seen: RosterEntry) =>
		admission === null ? openGate("confirm", seen) : letInNow(seen);
	/** Turn away the waiting device the user saw: refused, and said so, when it changed since. */
	const removeWaiting = async (w: WaitingDevice) => {
		setRemoveRefused(null);
		try {
			const done = await removeWaitingDevice({ entry: w.entry, introduced: w.introduced === true });
			if (!done) setRemoveRefused(w.entry.id);
		} catch (e) {
			failed(e);
		}
		await refreshGroup().catch(() => {});
	};
	const remove = async (d: RosterEntry) => {
		setRemovingId(null);
		try {
			await removeDevice(d.id); // roster tombstone; ongoing sync propagates it
			await refreshGroup();
		} catch (e) {
			failed(e);
		}
	};
	const renameDevice = async (id: string, name: string) => {
		try {
			await rename(id, name);
		} catch (e) {
			failed(e);
		}
	};
	const syncNow = async () => {
		setSyncingNow(true);
		note("sync now: restarting");
		try {
			await shell.syncNow?.();
		} catch (e) {
			failed(e);
		} finally {
			setSyncingNow(false);
		}
	};
	const disconnect = () =>
		run("disconnecting…", async () => {
			setConfirmDisconnect(false);
			await shell.stopSyncSpike(); // halt enrollment + ongoing sync on this host
			// Remove THIS vault's group (namespaced), matching what refreshGroup + the sync engine
			// read; removing the flat "sync.group" left the namespaced key so the panel stayed "Synced".
			// Leave the group, nothing to resume, and this device's place in its admission with it.
			await leaveGroup(storage, syncKey);
			await refreshGroup();
			note("✅ Disconnected — this device is now offline-only.");
		});

	const dot = (ok: boolean) => (
		<span
			aria-hidden
			className={cn("size-2 shrink-0 rounded-full", ok ? "bg-success" : "bg-warning")}
		/>
	);
	const syncNowLink = (paired || didntStart) && !notSyncing && shell.syncNow && (
		<button
			type="button"
			onClick={() => void syncNow()}
			disabled={syncingNow}
			className="shrink-0 text-sm font-medium text-tint-ink hover:underline underline-offset-2 disabled:opacity-60"
		>
			{syncingNow ? <Trans>Syncing…</Trans> : <Trans>Sync now</Trans>}
		</button>
	);
	// Joining another device's vault makes a vault of its own, which only per-vault-sync hosts (the
	// extension) can do from here; on single-active mobile the join path is the first-run setup.
	const addButtons = (
		<>
			<div className="flex flex-wrap items-center gap-2">
				<Button variant="primary" size="sm" onClick={beginAddDevice} disabled={notSyncing}>
					<Trans>Add a device</Trans>
				</Button>
				{canPerVaultSync && (
					<Button variant="secondary" size="sm" onClick={() => void shell.openSetup("join")}>
						<Trans>Join a device</Trans>
					</Button>
				)}
			</div>
		</>
	);

	return (
		<div className="space-y-4 pt-4">
			{/* Nothing until the group is read, so a paired vault never flashes the invite screen. */}
			{group === undefined ? (
				groupUnreadable && (
					<p className="text-sm text-destructive">
						<Trans>Couldn't read this vault's sync settings. Lock and unlock to try again.</Trans>
					</p>
				)
			) : inGroup ? (
				<>
					{(group ? liveWaiting(waiting, group.roster) : []).map((w) => {
						// What a device says of itself isn't shown: only what a member's roster said.
						const label = w.introduced ? t`A device` : waitingName(nameOf(w.entry)) || t`A device`;
						const reason = waitingReason(w, admission?.key ?? null, records);
						// Let in where it can work: a record this device trusts names it, or, before this
						// device has a key, one that introduced itself with a record to check once the
						// password is typed. See docs/p2p-sync-revocation-hardening.md, "A device the
						// roster doesn't hold".
						const offerLetIn =
							reason === "ready" ||
							(w.introduced === true && reason === "no_key" && w.records.length > 0);
						return (
							<div key={w.entry.id} className="space-y-1 rounded-xl bg-tint/15 p-3 text-xs">
								{reason === "unvouched" ? (
									// Nothing it sent is shown but its key, and nothing here lets it in: its own
									// master password, typed there, signs what lets it in. Remove declines it here.
									<>
										<p className="text-sm font-medium">{t`A device is trying to sync with this one.`}</p>
										<p className="text-muted-foreground font-mono">
											{fingerprint(w.entry.publicKey)}
										</p>
										<p className="text-muted-foreground">
											<Trans>
												Open Bramble on your other devices and enter your master password there.
											</Trans>
										</p>
									</>
								) : (
									<>
										<p className="text-sm font-medium">{t`${label} wants to sync`}</p>
										<p className="text-muted-foreground">
											<KeyAndDate
												publicKey={w.entry.publicKey}
												addedAt={w.introduced ? undefined : w.entry.addedAt}
											/>
										</p>
										{offerLetIn && w.introduced && (
											<p className="text-muted-foreground">
												<Trans>Let it in if it's yours.</Trans>
											</p>
										)}
										{reason === "other_password" && (
											<p className="text-muted-foreground">
												<Trans>
													Added from a device using a different master password. Make the passwords
													match.
												</Trans>
											</p>
										)}
										{reason === "no_record" && (
											<p className="text-muted-foreground">
												<Trans>
													Open Bramble on that device and enter your master password there.
												</Trans>
											</p>
										)}
									</>
								)}
								<div className="flex gap-2 pt-1.5">
									{reason !== "unvouched" && offerLetIn && (
										<Button
											variant="primary"
											size="sm"
											aria-label={t`Let ${label || "device"} in`}
											onClick={() => void letIn(w.entry)}
										>
											<Trans>Let in</Trans>
										</Button>
									)}
									<Button
										variant="secondary"
										size="sm"
										aria-label={t`Remove ${label || "device"}`}
										onClick={() => void removeWaiting(w)}
									>
										<Trans>Remove</Trans>
									</Button>
								</div>
								{letInFailed === w.entry.id && (
									<p className="text-destructive">
										<Trans>Couldn't let it in.</Trans>
									</p>
								)}
								{removeRefused === w.entry.id && (
									<p className="text-destructive">
										<Trans>Couldn't remove it. It changed: look again.</Trans>
									</p>
								)}
							</div>
						);
					})}

					{/* How it's doing, and the one thing to do about it. */}
					<div className="flex items-center gap-2 text-sm">
						{dot(paired && !notSyncing && !didntStart)}
						<span className="min-w-0 flex-1">
							{keysLost ? (
								<Trans>Not syncing: this device's sync keys are gone.</Trans>
							) : keyUnreadable ? (
								<Trans>
									Not syncing: this device can't read its sync key right now. Lock and unlock to try
									again. If it keeps happening, disconnect and join again with a code from another
									device.
								</Trans>
							) : unrecognized ? (
								<Trans>
									Not syncing: your other devices no longer recognize this one. Disconnect, then
									join again with a code from another device.
								</Trans>
							) : didntStart && stopped === "relay" ? (
								<Trans>Not syncing: the Nostr relay URL under Advanced isn't valid.</Trans>
							) : didntStart ? (
								<Trans>Not syncing: sync couldn't start. The log under Advanced says why.</Trans>
							) : !paired ? (
								<Trans>Waiting for a device to join…</Trans>
							) : lastSynced ? (
								<Trans>Synced {formatAgo(lastSynced)}</Trans>
							) : (
								<Trans>Synced</Trans>
							)}
						</span>
						{syncNowLink}
					</div>
					{keysLost && <SyncKeysLost vaultIds={keysLost} onDone={() => void refreshGroup()} />}
					{!paired && !notSyncing && !didntStart && (
						<p className="-mt-2 text-xs text-muted-foreground">
							<Trans>Open Bramble on your other device and scan the code, or enter it there.</Trans>
						</p>
					)}

					{!hasPasswordSlot ? (
						<p className="text-xs text-warning">
							<Trans>
								This vault has no master password. Turn one on to let new devices sync here.
							</Trans>
						</p>
					) : (
						admission === null && (
							<div className="flex items-center justify-between gap-2">
								<p className="text-xs text-warning">
									<Trans>Enter your master password to finish securing sync</Trans>
								</p>
								<Button variant="secondary" size="sm" onClick={() => openGate("confirm")}>
									<Trans>Enter master password</Trans>
								</Button>
							</div>
						)
					)}
					{behind && (
						<p className="text-xs text-warning">
							<Trans>Your master password was changed on another device. Change it here too.</Trans>
						</p>
					)}
					{unsigned.length > 0 && (
						<p className="text-xs text-warning">
							<Plural
								value={unsigned.length}
								one="# device hasn't confirmed itself yet. Open Bramble on it."
								other="# devices haven't confirmed themselves yet. Open Bramble on them."
							/>
						</p>
					)}

					<ul className="divide-y divide-border border-y border-border">
						{sortedDevices.map((d: RosterEntry) => {
							const name = nameOf(d) || t`Unnamed device`;
							const mine = d.publicKey === myPub;
							const menu = (canRename || !mine) && (
								<DropdownMenu
									icon={<MoreHorizontal className="w-4 h-4" />}
									ariaLabel={t`Options for ${name}`}
									variant="ghost"
									size="none"
									chevron={false}
									className="p-1.5"
								>
									{canRename && (
										<DropdownMenuItem onSelect={() => setRenamingId(d.id)}>
											<Trans>Rename</Trans>
										</DropdownMenuItem>
									)}
									{!mine && (
										<DropdownMenuItem destructive onSelect={() => setRemovingId(d.id)}>
											<Trans>Remove</Trans>
										</DropdownMenuItem>
									)}
								</DropdownMenu>
							);
							return (
								<li key={d.id} className="flex flex-wrap items-center gap-2 py-2.5">
									<div className="min-w-0 flex-1">
										{renamingId === d.id ? (
											<DeviceNameField
												initial={nameOf(d)}
												onDone={(next) => {
													setRenamingId(null);
													if (next !== null && next !== nameOf(d)) void renameDevice(d.id, next);
												}}
											/>
										) : (
											<p className="flex items-center gap-2 text-sm font-medium">
												<span className="truncate">{name}</span>
												{mine && (
													<span className="shrink-0 rounded-full bg-muted px-2 py-px text-2xs font-medium">
														<Trans>This device</Trans>
													</span>
												)}
												{!d.sigKey && (
													<span className="shrink-0 rounded-full bg-warning/10 px-2 py-px text-2xs font-medium text-warning">
														<Trans>Unsigned</Trans>
													</span>
												)}
												{unconfirmed(d) && (
													<span className="shrink-0 rounded-full bg-warning/10 px-2 py-px text-2xs font-medium text-warning">
														<Trans>Not confirmed</Trans>
													</span>
												)}
											</p>
										)}
										<p className="text-xs text-muted-foreground">
											<KeyAndDate publicKey={d.publicKey} addedAt={d.addedAt} />
										</p>
										<MailboxCheckIn member={d.sigKey ? checkIns?.get(d.sigKey) : undefined} />
									</div>
									{menu &&
										(mine ? (
											menu
										) : (
											<InlineConfirm
												className="shrink-0"
												armed={removingId === d.id}
												onArmedChange={(armed) => setRemovingId(armed ? d.id : null)}
												confirmLabel={<Trans>Remove</Trans>}
												onConfirm={() => remove(d)}
												trigger={() => menu}
											/>
										))}
									{/* Under the row, so the question never squeezes the device's name. */}
									{removingId === d.id && goesWith.get(d.id) && (
										<p className="basis-full text-xs text-muted-foreground">
											<Trans>
												This also removes {goesWith.get(d.id)}, which uses the same keys.
											</Trans>
										</p>
									)}
								</li>
							);
						})}
					</ul>

					{addButtons}
				</>
			) : (
				// Not in a group yet: invite a device to this vault, or join another's. Neither can work
				// while another vault here holds the keys that are gone.
				<>
					<p className="text-sm">
						{keysLost ? (
							<Trans>Not syncing: this device's sync keys are gone.</Trans>
						) : (
							<Trans>Sync this vault with your phone, computer or another browser.</Trans>
						)}
					</p>
					{keysLost ? (
						<SyncKeysLost vaultIds={keysLost} onDone={() => void refreshGroup()} />
					) : (
						addButtons
					)}
				</>
			)}

			{actionError && <p className="text-xs text-destructive">{actionError}</p>}

			{/* Outside the group branch: pairing again holds the group out of storage meanwhile. */}
			<PairAgainDialog
				open={pairingAgain}
				onClose={() => setPairingAgain(false)}
				onPaired={() => {
					setPairingAgain(false);
					void refreshGroup();
				}}
			/>

			<Modal open={pwRequiredOpen} onClose={() => setPwRequiredOpen(false)} className="max-w-sm">
				<div className="p-5 space-y-4">
					<h2 className="text-base font-medium">
						<Trans>Adding a device needs a master password</Trans>
					</h2>
					<p className="text-xs text-muted-foreground">
						<Trans>Turn one on in Security first.</Trans>
					</p>
					<div className="flex justify-end gap-2">
						<Button variant="secondary" size="sm" onClick={() => setPwRequiredOpen(false)}>
							<Trans>Cancel</Trans>
						</Button>
						<Button
							variant="primary"
							size="sm"
							onClick={() => {
								setPwRequiredOpen(false);
								void navigate({ to: "/settings", search: { tab: "security" } });
							}}
						>
							<Trans>Turn on master password</Trans>
						</Button>
					</div>
				</div>
			</Modal>

			<Modal
				open={pwGateOpen}
				onClose={() => {
					setPwGateOpen(false);
					setGatePassword("");
				}}
				className="max-w-sm"
			>
				<form
					className="p-5 space-y-4"
					onSubmit={(e) => {
						e.preventDefault();
						void confirmGate();
					}}
				>
					<h2 className="text-base font-medium">
						<Trans>Confirm it's you</Trans>
					</h2>
					<p className="text-xs text-muted-foreground">
						{gateFor === "confirm" ? (
							<Trans>
								Enter your master password so this device can check which devices may sync with it.
							</Trans>
						) : (
							<Trans>Enter your master password to add the new device.</Trans>
						)}
					</p>
					<PasswordField
						label={t`Master password`}
						value={gatePassword}
						autoFocus
						onChange={(e) => {
							setGatePassword(e.target.value);
							setGateError(null);
						}}
						error={gateError ?? undefined}
					/>
					<div className="flex justify-end gap-2">
						<Button
							variant="secondary"
							size="sm"
							onClick={() => {
								setPwGateOpen(false);
								setGatePassword("");
							}}
						>
							<Trans>Cancel</Trans>
						</Button>
						<Button
							type="submit"
							variant="secondary"
							size="sm"
							disabled={!gatePassword || gateBusy}
						>
							<Trans>Continue</Trans>
						</Button>
					</div>
				</form>
			</Modal>

			<Modal
				open={pairingCode !== null}
				onClose={closeInvite}
				backdropClassName="bg-black/90"
				className="max-w-lg"
			>
				{pairingCode !== null && (
					<div className="p-5 space-y-4">
						<div className="flex items-center justify-between">
							<h2 className="text-base font-medium">
								<Trans>Add a device</Trans>
							</h2>
							<Button
								variant="link"
								size="none"
								onClick={closeInvite}
								aria-label={t`Close`}
								className="transition-colors"
							>
								<X className="w-4 h-4" />
							</Button>
						</div>
						{inviteError !== null ? (
							// A device tried and it didn't work. The invite is spent, so the code must go: a
							// QR that can no longer pair is worse than none, because it just gets scanned again.
							<>
								<p className="text-sm">
									<Trans>Pairing didn't complete.</Trans>
								</p>
								<p className="text-xs text-muted-foreground">{inviteError}</p>
								<Button
									variant="secondary"
									size="sm"
									onClick={() => {
										setPairingCode(null);
										beginAddDevice();
									}}
								>
									<Trans>Generate a new code</Trans>
								</Button>
							</>
						) : inviteExpired ? (
							// Expired: hide the code outright rather than leaving a dead one on screen to be
							// photographed. The invite is already dead on the host side (its own timer).
							<>
								<p className="text-sm">
									<Trans>This code has expired.</Trans>
								</p>

								<Button
									variant="secondary"
									size="sm"
									onClick={() => {
										setPairingCode(null);
										beginAddDevice();
									}}
								>
									<Trans>Generate a new code</Trans>
								</Button>
							</>
						) : (
							<>
								<p className="text-xs text-muted-foreground">
									{shortCode !== null ? (
										<Trans>
											Scan this on your other device, or type the code below. Keep it private.
										</Trans>
									) : (
										<Trans>
											Scan this on your other device, or copy the code below. Keep it private.
										</Trans>
									)}
								</p>
								{/* A failed attempt that did NOT spend the code, so it sits alongside rather
								    than replacing it. */}
								{attemptNote !== null && <p className="text-xs text-warning">{attemptNote}</p>}
								<div className="rounded-xl bg-white p-4">
									<QRCodeSVG
										value={pairingCode}
										size={320}
										marginSize={2}
										title={t`QR code`}
										className="h-auto w-full"
									/>
								</div>
								{shortCode !== null &&
									(shortWithdrawn ? (
										<p className="text-xs text-warning">
											<Trans>Too many wrong tries. Scan the QR code, or generate a new code.</Trans>
										</p>
									) : (
										<div className="space-y-1 text-center">
											<p className="text-xs text-muted-foreground">
												<Trans>Or type this code on your other device:</Trans>
											</p>
											{/* The code centred with its button after it: the field is the code's width, and
											    its type shrinks to fit (a monospace character is about 0.65em, tracked). */}
											<div className="@container">
												<div className="flex items-center justify-center">
													<span aria-hidden className="w-8 shrink-[1000]" />
													<input
														readOnly
														aria-label={t`Short code`}
														value={shortCode}
														spellCheck={false}
														onFocus={(e) => e.currentTarget.select()}
														onClick={() => void copyShortCode(shortCode)}
														style={{
															width: `calc(${shortCode.length}ch + ${shortCode.length * 0.05}em)`,
															fontSize: `max(1rem, min(1.5rem, calc((100cqi - 4rem) / ${shortCode.length * 0.65})))`,
														}}
														className="min-w-0 cursor-pointer bg-transparent text-center font-mono text-2xl tracking-wider focus:outline-none"
													/>
													<Button
														variant="ghost"
														size="none"
														onClick={() => void copyShortCode(shortCode)}
														className="ml-1 shrink-0 p-1.5"
														aria-label={t`Copy short code`}
													>
														{shortCopied ? (
															<Check className="w-4 h-4 text-tint-ink" />
														) : (
															<Copy className="w-4 h-4" />
														)}
													</Button>
												</div>
											</div>
										</div>
									))}
								{shortCode !== null && (
									<Button
										variant="link"
										size="none"
										onClick={() => setShowFullCode((v) => !v)}
										className="gap-1.5 text-xs"
										aria-expanded={showFullCode}
									>
										{showFullCode ? (
											<ChevronDown className="w-3 h-3 shrink-0" />
										) : (
											<ChevronRight className="w-3 h-3 shrink-0" />
										)}
										<Trans>Show full code (for older versions)</Trans>
									</Button>
								)}
								{/* Wrapped, not one line: a one-line field showed a few dozen of its ~300
									    characters, and that part got typed by hand (issue #283). */}
								{(shortCode === null || showFullCode) && (
									<div className="flex items-start gap-2">
										<textarea
											readOnly
											aria-label={t`Pairing code`}
											value={pairingCode}
											rows={4}
											spellCheck={false}
											onFocus={(e) => e.currentTarget.select()}
											className={`${inputClass} flex-1 break-all resize-none`}
										/>
										<div className="flex flex-col gap-2">
											<Button
												variant="secondary"
												size="sm"
												onClick={() => {
													carryingCode();
													void navigator.clipboard?.writeText(pairingCode);
												}}
											>
												<Trans>Copy</Trans>
											</Button>
											{shell.shareText && (
												<Button
													variant="secondary"
													size="sm"
													onClick={() => {
														carryingCode();
														void shell.shareText?.(pairingCode);
													}}
												>
													<Trans>Share</Trans>
												</Button>
											)}
										</div>
									</div>
								)}
								{secondsLeft !== null && (
									<p className="text-xs text-muted-foreground text-center">
										<Trans>
											Expires in {mmss(secondsLeft)} · keep this window open until pairing finishes
										</Trans>
									</p>
								)}
							</>
						)}
					</div>
				)}
			</Modal>

			{/* The approval gate. Stacked over the pairing modal, since the QR is still up when the
			    joiner arrives. Not dismissable by backdrop: an accidental click must not be able to
			    answer for the user, and closing it IS a refusal (the host treats it as one). */}
			<Modal open={approval !== null} onClose={() => answerApproval(false)} className="max-w-md">
				{approval !== null && (
					<div className="p-5 space-y-4">
						<h2 className="text-base font-medium">
							<Trans>Is this your device?</Trans>
						</h2>
						<p className="text-xs text-muted-foreground">
							<Trans>
								A device used your pairing code. Approve only if it shows these exact symbols.
							</Trans>
						</p>
						<SasDisplay digits={approval.sas} emoji={approval.sasEmoji} />
						{approval.label && (
							// The label is chosen by whoever is joining, so it is context, not evidence. Said
							// plainly here rather than left to be read as confirmation.
							<p className="text-center text-xs text-muted-foreground">
								<Trans>
									It calls itself "{approval.label}". Only the symbols above prove who it is.
								</Trans>
							</p>
						)}
						<div className="flex justify-end gap-2">
							<Button variant="destructiveOutline" size="sm" onClick={() => answerApproval(false)}>
								<Trans>Reject</Trans>
							</Button>
							<Button variant="secondary" size="sm" onClick={() => answerApproval(true)}>
								<Trans>They match, approve</Trans>
							</Button>
						</div>
					</div>
				)}
			</Modal>

			<AdvancedDisclosure className="space-y-5">
				<div className="space-y-1.5">
					<TextField
						label={t`Nostr relay URL`}
						value={relayUrl}
						onChange={(e) => onRelayChange(e.target.value)}
					/>
					<p className="text-xs text-muted-foreground">
						<Trans>The relay that introduces your devices. Any Nostr relay works.</Trans>
					</p>
				</div>
				<div className="space-y-1.5">
					<TextField
						label={t`TURN / ICE servers URL`}
						value={iceUrl}
						onChange={(e) => onIceChange(e.target.value)}
					/>
					<p className="text-xs text-muted-foreground">
						<Trans>
							An endpoint that returns your own ICE servers as JSON. Defaults to the relay's.
						</Trans>
					</p>
				</div>
				{inGroup && <PairAgainButton onOpen={() => setPairingAgain(true)} />}
				{/* What sync and pairing did, for a bug report: copied without device names. */}
				{log.length > 0 && (
					<div className="relative">
						<div
							ref={logRef}
							data-selectable
							className="max-h-40 overflow-y-auto rounded-lg border border-border bg-background/50 p-2 pr-9 text-xs font-mono space-y-0.5"
						>
							{log.map((line, i) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: append-only status log
								<div key={i} className="text-muted-foreground break-words">
									<span className="text-muted-foreground/60">{shortStamp(line.at, now)}</span>{" "}
									<span>{nameInLog(line.text)}</span>
								</div>
							))}
						</div>
						<Button
							variant="ghost"
							size="none"
							onClick={copyLog}
							className="absolute top-1 right-1 p-1.5 rounded-md"
							aria-label={t`Copy log`}
						>
							{logCopied ? (
								<Check className="w-3.5 h-3.5 text-primary" />
							) : (
								<Copy className="w-3.5 h-3.5" />
							)}
						</Button>
					</div>
				)}
			</AdvancedDisclosure>

			{inGroup && (
				<InlineConfirm
					align="start"
					variant="destructiveOutline"
					armed={confirmDisconnect}
					onArmedChange={setConfirmDisconnect}
					confirmLabel={<Trans>Stop syncing</Trans>}
					onConfirm={disconnect}
					note={<Trans>Stops syncing this device. Nothing is deleted.</Trans>}
					trigger={(arm) => (
						<button
							type="button"
							onClick={arm}
							className="text-sm font-medium text-destructive hover:underline underline-offset-2"
						>
							<Trans>Stop syncing this device</Trans>
						</button>
					)}
				/>
			)}
		</div>
	);
}
