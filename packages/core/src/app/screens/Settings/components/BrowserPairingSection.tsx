import { Trans, useLingui } from "@lingui/react/macro";
import { Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { PairedBrowser } from "../../../../adapters/pairing";
import { backupTargetsKeyFor } from "../../../../backup/config";
import { usePlatform } from "../../../../context/PlatformContext";
import { useVault, useVaultActions } from "../../../../hooks/useVault";
import { useVaultRegistry } from "../../../../hooks/useVaultRegistry";
import { linkSas } from "../../../../sync/link-sas";
import type { PairingSas } from "../../../../sync/pairing-sas";
import { type RosterPayload, removedKeys } from "../../../../sync/roster";
import { OldPasswordError, UnrecognizedDeviceError } from "../../../../sync/sync-enrollment";
import { syncKeyFor } from "../../../../sync/sync-keys";
import { relayOrDefault } from "../../../../sync/transport/relay-url";
import { formatDate } from "../../../../util/format-date";
import { isVaultEmpty, readVaultContents } from "../../../../vault/vault-empty";
import { displayLabel } from "../../../../vault/vault-registry";
import { SasDisplay } from "../../../components/SasDisplay";
import { Button } from "../../../components/ui/button";
import { InlineConfirm } from "../../../components/ui/inline-confirm";
import { Modal } from "../../../components/ui/modal";
import { PasswordField } from "../../../components/ui/password-field";
import { shortKey } from "./sync-log";

/** Matches the link window's lifetime in the app (pairing.rs `LINK_WINDOW`), after which a
 * browser pressing Link is refused, so the screen closes with it. */
const WINDOW_SECONDS = 180;

/** How long a link both screens confirmed waits to finish (pairing.rs `PENDING_MS`). */
const PENDING_SECONDS = 300;

/** Pair this app with a browser extension. Rendered only where the platform provides a
 * pairing adapter, which today is desktop. See docs/desktop-port.md. */
export function BrowserPairingSection() {
	const { pairing, storage, shell } = usePlatform();
	const { t } = useLingui();
	const { inviteDevice, verifyMasterPassword } = useVaultActions();
	const { hasPasswordSlot, entries, files } = useVault();
	const { vaults, activeId } = useVaultRegistry();
	/** Every linked browser, the baseline a new link is told apart from. */
	const [browsers, setBrowsers] = useState<PairedBrowser[]>([]);
	/** Those that also sync this vault, listed under Devices as well. */
	const [syncing, setSyncing] = useState<ReadonlySet<string>>(new Set());
	/** The browser whose Disconnect is asking. */
	const [disconnecting, setDisconnecting] = useState<string | null>(null);
	/** The Connect dialog is open: a browser pressing Link now reaches this vault. */
	const [open, setOpen] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// The master-password gate. Connecting a browser now also enrols it in this vault's sync
	// group, and admitting a device is signed with a key derived from a freshly typed password.
	const [gateOpen, setGateOpen] = useState(false);
	const [gatePassword, setGatePassword] = useState("");
	const [gateError, setGateError] = useState<string | null>(null);
	const [gateBusy, setGateBusy] = useState(false);
	/** The browser that linked while the dialog was open, so the screen confirms rather than just
	 * counting down to nothing. */
	const [connected, setConnected] = useState<string | null>(null);
	/** Who was already linked when the dialog opened. In a ref because it is a snapshot of that
	 * moment: as state it would re-arm the watcher on every list change and lose the baseline. */
	const knownBefore = useRef<Set<string>>(new Set());
	/** A browser waiting on this screen's answer, with the emoji both screens show. */
	const [linkPending, setLinkPending] = useState<{ sas: PairingSas; label: string } | null>(null);
	/** This screen said yes; the link completes once the browser does too. */
	const [approved, setApproved] = useState(false);
	/** Both screens confirmed this browser; it is listed once it holds the vault. */
	const [finishing, setFinishing] = useState<string | null>(null);
	const pendingLabel = useRef<string | null>(null);
	/** `stop`, for an effect declared before it. */
	const stopRef = useRef<() => Promise<void>>(async () => {});
	const finishingRef = useRef(finishing);
	finishingRef.current = finishing;

	const refresh = useCallback(async () => {
		if (!pairing) return;
		try {
			setBrowsers(await pairing.list());
			setSyncing(new Set((await pairing.syncing?.().catch(() => [])) ?? []));
			// Checked here and nowhere else. Listing browsers never fails on a missing key, so
			// without this a device whose key has gone missing shows a perfectly normal list of
			// browsers that can never connect again.
			await pairing.identity();
			setError(null);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
	}, [pairing]);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	// A browser removed from the sync group loses its link, so the list can change under this screen.
	useEffect(
		() =>
			shell.onSyncEvent((e) => {
				if (e.kind === "roster") void refresh();
			}),
		[shell, refresh],
	);

	// Close the dialog when the app's link window closes. Without this the screen would keep
	// inviting the user to press Link in a browser the app will now refuse.
	useEffect(() => {
		if (!open || finishing !== null) return;
		const timer = setTimeout(() => setOpen(false), WINDOW_SECONDS * 1000);
		return () => clearTimeout(timer);
	}, [open, finishing]);

	// A browser finishing its link has until its pending link expires, not the window's 3 minutes.
	useEffect(() => {
		if (finishing === null) return;
		const timer = setTimeout(() => void stopRef.current(), PENDING_SECONDS * 1000);
		return () => clearTimeout(timer);
	}, [finishing]);

	// A link completes on the app's own thread, so nothing here is told about it. While the dialog
	// is open, watch the list: a new browser means it worked, which is the only feedback this
	// screen can give and the difference between "done" and a window that silently expires.
	useEffect(() => {
		if (!open || !pairing) return;
		const id = setInterval(() => {
			void pairing.list().then((list) => {
				const fresh = list.find((b) => !knownBefore.current.has(b.publicKey));
				if (!fresh) return;
				setBrowsers(list);
				setConnected(fresh.label);
				setFinishing(null);
				setOpen(false);
			});
		}, 1500);
		return () => clearInterval(id);
	}, [open, pairing]);

	// The link window outlives the screen it is opened from unless something closes it. Leaving
	// the section (or the window) has to close it, or it stays open while nobody is looking. The
	// sync invite goes with it: a browser must not be able to claim the vault from a dialog the
	// user walked away from.
	useEffect(() => {
		return () => {
			void pairing?.cancelLinkWindow?.();
			void pairing?.setVaultSummary?.(null);
			void pairing?.clearSyncInvite?.();
		};
	}, [pairing]);

	// The browser's emoji, once its handshake is done. Rust holds it until both screens answer.
	useEffect(() => {
		if (!pairing?.onLinkPending || !pairing.onLinkDone) return;
		const offPending = pairing.onLinkPending(({ sasHashB64, label }) => {
			setApproved(false);
			pendingLabel.current = label;
			void linkSas(sasHashB64).then((sas) => setLinkPending({ sas, label }));
		});
		const offDone = pairing.onLinkDone((paired) => {
			setLinkPending(null);
			setApproved(false);
			if (paired) setFinishing(pendingLabel.current);
			// After both confirmed: the browser went away before it finished, so nothing will.
			else if (finishingRef.current !== null)
				void stopRef.current().then(() => setError(t`The browser was not linked.`));
			else setError(t`The browser was not linked.`);
		});
		return () => {
			offPending();
			offDone();
		};
	}, [pairing, t]);

	if (!pairing) return null;

	/**
	 * One dialog for both halves: the link that lets the browser delegate, and the sync invite
	 * that gives it this vault.
	 *
	 * The invite is ARMED rather than sent. The browser claims it over the link once it has
	 * paired, and the app answers only while this window is open, so an old pairing cannot be
	 * used to take the vault later. `password` admission-signs the joiner. Resolves with what to
	 * show when the invite cannot be armed, and nothing is left open then.
	 */
	const start = async (password: string): Promise<string | null> => {
		setError(null);
		setConnected(null);
		setFinishing(null);
		knownBefore.current = new Set(browsers.map((b) => b.publicKey));
		try {
			await publishSummary();
			await pairing.beginLinkWindow?.();
			// "Press Link" shows once the invite is armed: a browser that linked sooner got the link
			// and never the vault.
			await armInvite(password);
			setOpen(true);
			return null;
		} catch (e) {
			// Nothing is left open: a link without the invite would be a pairing with no vault in the
			// browser. The caller shows this and offers Continue again.
			await pairing.cancelLinkWindow?.();
			await pairing.setVaultSummary?.(null);
			return e instanceof UnrecognizedDeviceError
				? t`This device can't add devices right now: your other devices no longer recognize it. Disconnect, then join again with a code from another device.`
				: e instanceof OldPasswordError
					? t`This device still uses your old master password. Change it here first.`
					: e instanceof Error
						? e.message
						: String(e);
		}
	};

	/** The sync invite a linked browser claims, armed for as long as the dialog is open so the two
	 * windows cannot disagree. `password` admission-signs it. */
	const armInvite = async (password: string) => {
		if (!pairing.armSyncInvite) return; // link only: this platform cannot deliver an invite
		const relay = relayOrDefault(await storage.getMeta<string>("sync.relay"));
		const iceUrl = (await storage.getMeta<string>("sync.iceUrl")) ?? undefined;
		const { code } = await inviteDevice(relay, iceUrl || undefined, password, { viaLink: true });
		await pairing.armSyncInvite(code, WINDOW_SECONDS * 1000);
	};

	/** What this vault holds, for the browser deciding whether to take, combine or ask. */
	const publishSummary = async () => {
		if (!pairing.setVaultSummary || !activeId) return;
		const index = vaults.findIndex((v) => v.id === activeId);
		const contents = await readVaultContents(storage, activeId, entries.length, files.length);
		const group = await storage.getMeta<{ roster?: RosterPayload }>(
			syncKeyFor("sync.group", activeId),
		);
		const targets = await storage.getMeta<unknown[]>(backupTargetsKeyFor(activeId));
		await pairing.setVaultSummary({
			name: displayLabel(vaults[index] ?? { label: "" }, Math.max(0, index)),
			empty: isVaultEmpty(contents),
			entries: entries.length,
			...(group?.roster?.revokedKeys ? { removedKeys: removedKeys(group.roster) } : {}),
			backupTargets: (targets?.length ?? 0) > 0,
		});
	};

	/** Confirm the master password first: it signs the admission. A vault without one may not pair. */
	const begin = () => {
		if (!hasPasswordSlot) {
			setError(
				t`Connecting a browser needs a master password. Turn one on in Settings → Security first.`,
			);
			return;
		}
		setGatePassword("");
		setGateError(null);
		setGateOpen(true);
	};

	const confirmGate = async () => {
		setGateBusy(true);
		setGateError(null);
		try {
			if (!(await verifyMasterPassword(gatePassword))) {
				setGateError(t`Incorrect master password`);
				return;
			}
			// Open, and busy, until the browser can be told to press Link. On a failure it stays,
			// with the password, so Continue tries again.
			const failed = await start(gatePassword);
			if (failed) {
				setGateError(failed);
				return;
			}
			setGateOpen(false);
			setGatePassword("");
		} finally {
			setGateBusy(false);
		}
	};

	const stop = async () => {
		setOpen(false);
		setLinkPending(null);
		setApproved(false);
		setFinishing(null);
		await pairing.cancelLinkWindow?.();
		await pairing.setVaultSummary?.(null);
		await pairing.clearSyncInvite?.();
		// A link may have completed while the dialog was open.
		await refresh();
	};
	stopRef.current = stop;

	const forget = async (publicKey: string) => {
		try {
			await pairing.forget(publicKey);
			await refresh();
		} catch (e) {
			setError(String(e));
		} finally {
			setDisconnecting(null);
		}
	};

	return (
		<div className="space-y-4 pt-4">
			{connected !== null && (
				<p className="text-xs text-primary">
					<Trans>Connected to {connected}.</Trans>
				</p>
			)}
			{!open ? (
				<>
					<p className="text-sm">{t`Sync this vault to the Bramble extension.`}</p>
					{/* Every linked browser, as many as Sync's row counts. One that syncs this vault is under
					    Devices too: removing it there ends its sync and its link, while Disconnect here
					    ends only the link. */}
					{browsers.length > 0 && (
						<ul className="divide-y divide-border border-y border-border">
							{browsers.map((browser) => (
								<li key={browser.publicKey} className="flex flex-wrap items-center gap-3 py-2.5">
									<div className="min-w-0 flex-1">
										{/* Self-declared at pairing time, so it is shown as information and
										    never used to decide anything. */}
										<p className="text-sm font-medium truncate">{browser.label}</p>
										{/* The browser's link key, which the browser shows too, beside Desktop app:
										    how two "Chrome on Mac" rows tell apart (#227). */}
										<p className="text-xs text-muted-foreground">
											<span className="font-mono">{shortKey(browser.publicKey)}</span>
											{" · "}
											<Trans>Connected {formatDate(browser.pairedAt)}</Trans>
											{syncing.has(browser.publicKey) && (
												<>
													{" · "}
													<Trans>Syncs this vault</Trans>
												</>
											)}
										</p>
									</div>
									<InlineConfirm
										variant="destructiveOutline"
										armed={disconnecting === browser.publicKey}
										onArmedChange={(armed) => setDisconnecting(armed ? browser.publicKey : null)}
										confirmLabel={<Trans>Disconnect</Trans>}
										onConfirm={() => forget(browser.publicKey)}
										trigger={(arm) => (
											<Button
												variant="ghost"
												size="sm"
												aria-label={t`Disconnect this browser`}
												onClick={arm}
											>
												<Trash2 className="w-4 h-4" />
											</Button>
										)}
									/>
									{/* Under the row, so the question never squeezes the browser's name. */}
									{disconnecting === browser.publicKey && syncing.has(browser.publicKey) && (
										<p className="basis-full text-xs text-muted-foreground">
											<Trans>It stays under Devices until it's removed there.</Trans>
										</p>
									)}
								</li>
							))}
						</ul>
					)}
					<Button variant="primary" size="sm" onClick={begin}>
						{t`Connect a browser`}
					</Button>
				</>
			) : linkPending ? (
				<div className="space-y-3 text-center">
					<p className="text-sm">
						<Trans>Check these match {linkPending.label}</Trans>
					</p>
					<SasDisplay digits={linkPending.sas.digits} emoji={linkPending.sas.emoji} large />
					{approved ? (
						// The link completes once the browser confirms too, whichever answers last.
						<p className="text-sm text-muted-foreground">
							<Trans>Waiting for {linkPending.label}…</Trans>
						</p>
					) : (
						<>
							<p className="text-xs text-muted-foreground">
								<Trans>Approve only if your browser shows the same symbols.</Trans>
							</p>
							<div className="flex justify-center gap-2">
								<Button
									variant="secondary"
									size="sm"
									onClick={() => void pairing.answerLink?.(false)}
								>
									<Trans>They don't match</Trans>
								</Button>
								<Button
									size="sm"
									onClick={() => {
										setApproved(true);
										void pairing.answerLink?.(true);
									}}
								>
									<Trans>Approve</Trans>
								</Button>
							</div>
						</>
					)}
				</div>
			) : finishing !== null ? (
				// Listed once it holds the vault. Cancel abandons the pairing on this side.
				<div className="space-y-3 text-center">
					<p className="text-sm text-muted-foreground">
						<Trans>Waiting for {finishing} to finish linking…</Trans>
					</p>
					<div>
						<Button variant="secondary" size="sm" onClick={() => void stop()}>
							<Trans>Cancel</Trans>
						</Button>
					</div>
				</div>
			) : (
				<div className="space-y-3 text-center">
					<p className="text-sm text-muted-foreground">
						<Trans>
							In the Bramble extension, press Link on the first screen, or open Settings → Sync →
							Desktop app.
						</Trans>
					</p>
					<div>
						<Button variant="secondary" size="sm" onClick={() => void stop()}>
							<Trans>Cancel</Trans>
						</Button>
					</div>
				</div>
			)}

			{error && <p className="text-xs text-destructive">{error}</p>}
			<Modal
				open={gateOpen}
				onClose={() => {
					setGateOpen(false);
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
						<Trans>Enter your master password to connect a browser.</Trans>
					</p>
					<PasswordField
						label={t`Master password`}
						value={gatePassword}
						autoFocus
						onChange={(e) => {
							setGatePassword(e.target.value);
							setGateError(null);
						}}
					/>
					{gateError && <p className="text-xs text-destructive">{gateError}</p>}
					<div className="flex justify-end gap-2">
						<Button
							variant="secondary"
							size="sm"
							onClick={() => {
								setGateOpen(false);
								setGatePassword("");
							}}
						>
							<Trans>Cancel</Trans>
						</Button>
						<Button type="submit" size="sm" disabled={gateBusy || !gatePassword}>
							<Trans>Continue</Trans>
						</Button>
					</div>
				</form>
			</Modal>
		</div>
	);
}
