import { Trans, useLingui } from "@lingui/react/macro";
import {
	Asterisk,
	ChevronDown,
	ExternalLink,
	KeyRound,
	Lock as LockIcon,
	Plus,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import type { BiometryType } from "../../../adapters/biometric";
import type { OptionsScreen } from "../../../adapters/shell";
import { useCan, usePlatform } from "../../../context/PlatformContext";
import { usePrefs } from "../../../hooks/usePrefs";
import { useSshAgentRequests } from "../../../hooks/useSshAgentRequests";
import { useVault } from "../../../hooks/useVault";
import { useVaultRegistry } from "../../../hooks/useVaultRegistry";
import { effectiveAllowPasscode } from "../../../vault/biometric-unlock";
import type { VaultColor } from "../../../vault/vault-colors";
import { displayLabel } from "../../../vault/vault-registry";
import { BiometryIcon } from "../../components/BiometryIcon";
import { BrambleGlyph } from "../../components/BrambleGlyph";
import { CryptoErrorText } from "../../components/CryptoErrorText";
import { KeyStatusLine } from "../../components/KeyStatusLine";
import { SshAgentRequestLine } from "../../components/SshAgentRequests";
import { Button } from "../../components/ui/button";
import { FIELD_BOX } from "../../components/ui/field-outline";
import { Kbd } from "../../components/ui/kbd";
import { PasswordField } from "../../components/ui/password-field";
import { cn } from "../../components/ui/utils";
import { VaultColorPicker } from "../../components/VaultColorPicker";
import { pendingFirstColor, setPendingFirstColor } from "../../first-vault-color";
import { usePopOut } from "../../hooks/usePopOut";
import { securityKeyErrorText, useKeyPinMode, useKeyStatus } from "../../hooks/useSecurityKeyPin";
import { useVaultTransfer } from "../../hooks/useVaultTransfer";
import { useWebauthnHandoff, type WebauthnHandoff } from "../../hooks/useWebauthnHandoff";
import { useWebauthnUnlock } from "../../hooks/useWebauthnUnlock";
import { showTint } from "../../tint";
import {
	biometricFailure,
	fingerprintOutcome,
	platformKeyAutoOffered,
	shouldAutoPromptBiometric,
} from "./auto-biometric";
import { OlderVaultFile } from "./OlderVaultFile";

interface FormValues {
	masterPassword: string;
}

// iOS refuses the gate for a beat after the app returns to the foreground, so an unasked
// prompt gets a few tries before giving up (silently - the button is still there).
const AUTO_PROMPT_ATTEMPTS = 4;
const AUTO_PROMPT_RETRY_MS = 400;
// fprintd refuses a second claim while the lock screen or sudo holds the reader.
const FINGER_BUSY_RETRY_MS = 1000;

/** Vault unlock screen: master password, security key, and recovery-code paths. */

// Errors are kept raw and rendered by CryptoErrorText, which can link to the issue tracker.
const rawError = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function Auth() {
	const {
		hasVault,
		lockedByUser,
		unlock,
		hasPasswordSlot,
		hasWebauthnSlot,
		webauthnKeys,
		unlockWithWebauthnKey,
		hasRecoveryCode,
		unlockWithRecoveryCode,
		biometricEnabled,
		biometricAvailable,
		biometryType,
		biometryEnrolled,
		biometricSessionOnly,
		unlockWithBiometric,
		rearmBiometric,
		refreshBiometric,
		vaultError,
		olderVaultFile,
	} = useVault();
	const { shell, securityKeyPin } = usePlatform();
	// The desktop: "Tap to unlock" would read as its own Touch ID row, so a key is named a key.
	const canPlatformKeys = useCan("platformKeys");
	const { prefs } = usePrefs();
	// Clearing the selection returns to the picker (the auth guard redirects to /select).
	const { vaults, activeId, clearSelection } = useVaultRegistry();
	const multipleVaults = vaults.length > 1;
	// The vault this screen is unlocking, named in the top-left (mirrors the unlocked header).
	// Absent on first run, when there's no vault yet.
	const activeIndex = vaults.findIndex((v) => v.id === activeId);
	const vaultLabel = activeIndex >= 0 ? displayLabel(vaults[activeIndex]!, activeIndex) : null;
	const canWebauthnUnlock = useWebauthnUnlock();
	const { popOut, canPopOut } = usePopOut();
	const { t } = useLingui();
	const appName = shell.appName;
	// A move waiting on this unlock lives in this window; a window of its own would leave it behind.
	const { pending: transfer } = useVaultTransfer();
	const onPopOut = canPopOut && transfer?.into !== activeId ? popOut : undefined;

	// OS biometry can be turned off while backgrounded; re-probe on foreground so the button
	// reflects it. The same listener publishes visibility for the auto-prompt below.
	const [visible, setVisible] = useState(() => document.visibilityState === "visible");
	// The OS's own "the app is interactive", which the webview cannot see: on iOS the gate is
	// refused for over a second after this screen starts painting. Hosts with no app lifecycle
	// (extension, desktop) have no hook and are always active.
	const [appActive, setAppActive] = useState(() => shell.onAppStateChange === undefined);
	useEffect(() => shell.onAppStateChange?.(setAppActive), [shell]);
	useEffect(() => {
		const onVisible = () => {
			const nowVisible = document.visibilityState === "visible";
			setVisible(nowVisible);
			if (nowVisible) void refreshBiometric();
		};
		document.addEventListener("visibilitychange", onVisible);
		return () => document.removeEventListener("visibilitychange", onVisible);
	}, [refreshBiometric]);
	// A session-only gate holds a key only after an idle lock, so each lock asks again.
	useEffect(() => {
		if (biometricSessionOnly) void refreshBiometric();
	}, [biometricSessionOnly, refreshBiometric]);

	const [busy, setBusy] = useState(false);
	const [showRecovery, setShowRecovery] = useState(false);
	const [recoveryCode, setRecoveryCode] = useState("");
	const [recoveryError, setRecoveryError] = useState<string | null>(null);
	const {
		register,
		handleSubmit,
		formState: { errors },
		setError,
		getValues,
		setValue,
		clearErrors,
		setFocus,
	} = useForm<FormValues>({ defaultValues: { masterPassword: "" } });

	// The cached VEK's OS gate is fixed when it is written, so bring it back in line with the
	// setting on the way in. One keychain write, never prompts, and it is what converts a device
	// armed by a build that predates the passcode-fallback setting (those always allowed it).
	// Fire-and-forget: this screen unmounts the moment the vault opens, and nothing here is
	// worth blocking or reporting on.
	// Which gate the setting asks for on THIS device: a phone with nothing enrolled in Face ID /
	// Touch ID can only ever use the passcode, whatever the preference says.
	const allowPasscode = effectiveAllowPasscode(biometryEnrolled, prefs.biometricPasscodeFallback);

	const sessionGate = biometricSessionOnly && prefs.biometricSessionGate;
	const rearm = useCallback(() => {
		void rearmBiometric(allowPasscode, sessionGate).catch(() => {});
	}, [rearmBiometric, allowPasscode, sessionGate]);

	const onSubmit = async ({ masterPassword }: FormValues) => {
		if (keyMode) return unlockWithPin(masterPassword);
		setBusy(true);
		try {
			await unlock(masterPassword);
			rearm();
		} catch (e) {
			// Keep the typed value; the inline field error is the failure signal.
			// Do not resetField here: in RHF v7 it clears the error and makes failures silent.
			setError("masterPassword", { message: rawError(e) }, { shouldFocus: true });
		} finally {
			setBusy(false);
		}
	};

	// The colour picked for the first vault on the welcome screen, shown at once.
	const [firstColor, setFirstColor] = useState<VaultColor | undefined>(pendingFirstColor);
	const pickFirstColor = (color: VaultColor | undefined) => {
		setFirstColor(color);
		setPendingFirstColor(color);
		showTint(color);
	};

	const handleOpenSetup = async (screen?: OptionsScreen) => {
		setBusy(true);
		try {
			await shell.openSetup(screen);
		} catch (e) {
			setError("masterPassword", { message: rawError(e) });
		} finally {
			setBusy(false);
		}
	};

	// `quiet` for the unasked-for attempt: dismissing a prompt nobody tapped for is not an error.
	const runWebauthnUnlock = useCallback(
		async (quiet = false) => {
			setBusy(true);
			try {
				await unlockWithWebauthnKey();
				rearm();
			} catch (e) {
				// Surface in the same field-error region as a wrong master password.
				if (!quiet) setError("masterPassword", { message: rawError(e) });
			} finally {
				setBusy(false);
			}
		},
		[unlockWithWebauthnKey, rearm, setError],
	);

	const couldNotRead = hasVault && vaultError !== null && !hasPasswordSlot && !hasWebauthnSlot;
	// Nothing unlocks a file this device didn't last save until the user chooses to open it.
	const olderFile = hasVault && olderVaultFile !== null;
	// The panel says why the vault didn't open, so the failed attempt's error goes with it.
	// biome-ignore lint/correctness/useExhaustiveDependencies: olderFile is the change trigger
	useEffect(() => {
		clearErrors("masterPassword");
		setRecoveryError(null);
	}, [olderFile, clearErrors]);
	// A vault exists but its blob couldn't be read yet (commonly an FSA file whose
	// read permission needs a user gesture). Rather than a scary error + extra step,
	// show the unlock controls optimistically: the unlock click is itself a gesture,
	// so it grants file access, reads, and unlocks in one go. We can't know which
	// methods the vault has until it's read, so offer both password and security key.
	const showPasswordForm = hasVault && !olderFile && (hasPasswordSlot || couldNotRead);
	// Hidden where it can't work (mobile): no PRF, so offering it would be a dead end even for
	// a vault synced from a browser with a registered key. Declared up here because it doubles as
	// the handoff's readiness gate: a resume before this is true would unlock against no active
	// vault. See useWebauthnHandoff.
	const webauthnKeyAvailable =
		hasVault && !olderFile && canWebauthnUnlock && (hasWebauthnSlot || couldNotRead);

	// Resume an unlock the popup could not host (Firefox); no-op everywhere else.
	const onResume = useCallback(
		(intent: WebauthnHandoff) => {
			if (intent.webauthn === "unlock") void runWebauthnUnlock();
		},
		[runWebauthnUnlock],
	);
	const { mustHandOff, handOff } = useWebauthnHandoff(onResume, webauthnKeyAvailable);

	// The desktop on macOS and Linux takes the key's PIN in the same field as the master password:
	// "Unlock with security key" turns one into the other, and a plugged-in key turns it on its own.
	// See docs/security-keys-desktop-firefox.md, section 6.
	const inlineKey = Boolean(securityKeyPin) && webauthnKeyAvailable && showPasswordForm;
	const { keyMode, setKeyMode, keyPresent } = useKeyPinMode(securityKeyPin, {
		enabled: inlineKey,
		passwordEmpty: () => !getValues("masterPassword"),
	});
	const keyStatus = useKeyStatus(securityKeyPin);
	const switchToKey = (on: boolean) => {
		setKeyMode(on);
		setValue("masterPassword", "");
		clearErrors("masterPassword");
		setTimeout(() => setFocus("masterPassword"), 0);
	};

	// Set when the user gives up on a key still waiting for its touch: the request then fails, and
	// that is their choice rather than something to report.
	const gaveUp = useRef(false);
	const giveUpOnKey = useCallback(() => {
		gaveUp.current = true;
		void securityKeyPin?.cancel();
	}, [securityKeyPin]);

	const unlockWithPin = async (pin: string) => {
		gaveUp.current = false;
		setBusy(true);
		try {
			await unlockWithWebauthnKey({ pin });
			rearm();
		} catch (e) {
			// A wrong PIN leaves the field empty for the next go, with the tries left under it.
			if (!gaveUp.current) {
				setValue("masterPassword", "");
				setError(
					"masterPassword",
					{ message: securityKeyErrorText(e, "unlock") },
					{ shouldFocus: true },
				);
			}
		} finally {
			setBusy(false);
		}
	};

	// Escape while the key waits for its touch gives up on it, like a dialog's Cancel would.
	useEffect(() => {
		if (!keyMode || !busy || !securityKeyPin) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") giveUpOnKey();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [keyMode, busy, securityKeyPin, giveUpOnKey]);

	const handleWebauthnKey = () => {
		if (mustHandOff) {
			handOff({ webauthn: "unlock" });
			return;
		}
		void runWebauthnUnlock();
	};

	// Memoized, unlike its siblings: the auto-prompt effect below depends on it.
	// "retry" means the gate never opened and is worth asking again; see the effect.
	const handleBiometric = useCallback(
		async (auto = false): Promise<"done" | "retry"> => {
			setBusy(true);
			try {
				await unlockWithBiometric(allowPasscode);
				rearm();
			} catch (e) {
				const failure = biometricFailure(e, auto);
				// Stay busy so the retry does not flicker the label.
				if (failure === "retry") return "retry";
				const message =
					failure === "invalidated"
						? t`Your face or fingerprint settings changed. Use your master password.`
						: failure === "lockout"
							? t`Too many failed attempts. Unlock your device with its passcode first, or use your master password.`
							: failure === "message"
								? rawError(e)
								: null;
				if (message) setError("masterPassword", { message });
			}
			setBusy(false);
			return "done";
		},
		[unlockWithBiometric, allowPasscode, rearm, setError, t],
	);

	const handleRecovery = async (e: React.SyntheticEvent) => {
		e.preventDefault();
		setRecoveryError(null);
		setBusy(true);
		try {
			await unlockWithRecoveryCode(recoveryCode);
			rearm();
		} catch (err) {
			setRecoveryError(rawError(err));
		} finally {
			setBusy(false);
		}
	};

	const firstRun = !hasVault;
	const showDifferentVault = !firstRun && multipleVaults;
	const recoveryAvailable = hasVault && !olderFile && hasRecoveryCode;
	// Device-local biometric is the fast path when set up; the password/security-key/
	// recovery methods stay as the fallback below it.
	const showBiometric = hasVault && !olderFile && biometricEnabled && biometricAvailable;
	// Opt-in fast unlock: present the gate as soon as this screen is up, one attempt per mount
	// (= per lock episode, since the guard bounces here on every lock). docs/auth-and-unlock.md.
	const autoPromptedRef = useRef(false);
	// The terminal request this screen is showing, by the same test as its line. Running ssh asks
	// for the unlock, so each request gets one prompt of its own, even after the Lock button.
	const { current: sshRequest } = useSshAgentRequests();
	const requestId =
		sshRequest && (!sshRequest.vaultId || sshRequest.vaultId === activeId) ? sshRequest.id : null;
	const promptedForRef = useRef<string | null>(null);
	const keyPromptedForRef = useRef<string | null>(null);
	// The retry sequence outlives the effect that starts it: this effect re-runs on nearly every
	// render (handleBiometric is rebuilt whenever Lingui's `t` is), and hanging the loop off its
	// cleanup silently cancelled the retries after the first attempt.
	const mountedRef = useRef(true);
	useEffect(
		() => () => {
			mountedRef.current = false;
		},
		[],
	);
	useEffect(() => {
		const fire = shouldAutoPromptBiometric({
			// A session-only gate listens on its own, below.
			enabled: prefs.biometricAutoPrompt && !biometricSessionOnly,
			offered: showBiometric,
			lockedByUser,
			requested: requestId !== null,
			visible,
			appActive,
			attempted: requestId ? promptedForRef.current === requestId : autoPromptedRef.current,
		});
		if (!fire) return;
		// A hidden document is not rendered, so its rAF never runs: this holds the prompt until
		// the app is genuinely painting, even in a webview that never reports hidden. The flag is
		// set where it fires, so a re-render that cancels the frame reschedules.
		let frame = requestAnimationFrame(() => {
			frame = requestAnimationFrame(() => {
				autoPromptedRef.current = true;
				promptedForRef.current = requestId;
				void (async () => {
					// Painting is not the same as being able to present system UI: on iOS the gate
					// is refused for a moment after a resume. Ask again rather than dropping the
					// user on the password form they opted out of.
					for (let i = 0; i < AUTO_PROMPT_ATTEMPTS && mountedRef.current; i++) {
						if ((await handleBiometric(true)) === "done") return;
						await new Promise((r) => setTimeout(r, AUTO_PROMPT_RETRY_MS));
					}
					if (mountedRef.current) setBusy(false); // gave up, silently: the button remains
				})();
			});
		});
		return () => cancelAnimationFrame(frame);
	}, [
		prefs.biometricAutoPrompt,
		biometricSessionOnly,
		showBiometric,
		lockedByUser,
		requestId,
		visible,
		appActive,
		handleBiometric,
	]);
	// A session-only gate (fprintd) shows no system prompt, so the screen listens for a finger
	// beside the password field for as long as the window has focus, as a login screen does.
	const [listening, setListening] = useState(false);
	const [fingerNote, setFingerNote] = useState<"noMatch" | "lockout" | null>(null);
	const [scanRound, setScanRound] = useState(0);
	const listenRef = useRef({ unlockWithBiometric, rearm });
	listenRef.current = { unlockWithBiometric, rearm };
	// One scan at a time: a second Claim while one runs is refused by fprintd.
	const scanningRef = useRef(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: scanRound restarts a scan that wound down
	useEffect(() => {
		if (!biometricSessionOnly || !showBiometric || !visible || !appActive) return;
		if (scanningRef.current) return;
		let live = true;
		scanningRef.current = true;
		setListening(true);
		void (async () => {
			try {
				while (live && mountedRef.current) {
					const { unlockWithBiometric: scan, rearm: armAgain } = listenRef.current;
					try {
						await scan(false);
						armAgain();
						return;
					} catch (e) {
						const next = fingerprintOutcome(e);
						if (next === "again") {
							setFingerNote("noMatch");
							continue;
						}
						if (next === "busy") {
							await new Promise((r) => setTimeout(r, FINGER_BUSY_RETRY_MS));
							continue;
						}
						if (next === "lockout") setFingerNote("lockout");
						return;
					}
				}
			} finally {
				scanningRef.current = false;
				if (mountedRef.current) {
					setListening(false);
					// Focus left and came back while this scan wound down: listen again.
					if (!live) setScanRound((n) => n + 1);
				}
			}
		})();
		return () => {
			live = false;
		};
	}, [biometricSessionOnly, showBiometric, visible, appActive, scanRound]);
	// The same opt-in, under the same rules, for the browser's Touch ID / Windows Hello passkey (#180).
	const keyAutoOffered = platformKeyAutoOffered({
		keyAvailable: webauthnKeyAvailable,
		keyKinds: webauthnKeys.map((k) => k.kind),
		mustHandOff,
		deviceGateOffered: showBiometric,
	});
	const autoPromptedKeyRef = useRef(false);
	useEffect(() => {
		const fire = shouldAutoPromptBiometric({
			enabled: prefs.biometricAutoPrompt,
			offered: keyAutoOffered,
			lockedByUser,
			requested: requestId !== null,
			visible,
			appActive,
			attempted: requestId ? keyPromptedForRef.current === requestId : autoPromptedKeyRef.current,
		});
		if (!fire) return;
		// After a paint, as above: a passkey prompt from a document that isn't up yet is refused.
		let frame = requestAnimationFrame(() => {
			frame = requestAnimationFrame(() => {
				autoPromptedKeyRef.current = true;
				keyPromptedForRef.current = requestId;
				void runWebauthnUnlock(true);
			});
		});
		return () => cancelAnimationFrame(frame);
	}, [
		prefs.biometricAutoPrompt,
		keyAutoOffered,
		lockedByUser,
		requestId,
		visible,
		appActive,
		runWebauthnUnlock,
	]);
	// The label tracks the enrolled modality, like the icon.
	const biometricLabel = (
		{
			faceId: t`Unlock with Face ID`,
			opticId: t`Unlock with Optic ID`,
			touchId: t`Unlock with Touch ID`,
			appleWatch: t`Unlock with Apple Watch`,
			touchIdOrWatch: t`Unlock with Touch ID or Apple Watch`,
			windowsHello: t`Unlock with Windows Hello`,
			fingerprint: t`Unlock with fingerprint`,
			passcode: t`Unlock with passcode`,
			biometric: t`Unlock with biometrics`,
		} satisfies Record<BiometryType, string>
	)[biometryType];

	// The vault's name is the title; with several vaults it is also the way to another one.
	const titleText = firstRun ? t`Welcome to ${appName}` : (vaultLabel ?? appName);
	const unlockName = keyMode
		? t`Unlock with security key`
		: webauthnKeyAvailable || showBiometric
			? t`Unlock with master password`
			: t`Unlock Vault`;
	// fprintd has no button: a status line while it listens, or after it gave up.
	const fingerLine = showBiometric && biometricSessionOnly && (listening || fingerNote !== null);
	const biometricButton = showBiometric && !biometricSessionOnly;
	const alternatives = !firstRun && (biometricButton || fingerLine || webauthnKeyAvailable);

	return (
		<div className="relative h-screen flex flex-col bg-background">
			{onPopOut && (
				<Button
					variant="ghost"
					size="none"
					onClick={onPopOut}
					className="absolute top-2.5 right-2.5 z-10 p-[7px] text-muted-foreground hover:text-foreground"
					aria-label={t`Open in window`}
					title={t`Open in window`}
				>
					<ExternalLink className="w-4 h-4" />
				</Button>
			)}
			<div className="flex-1 min-h-0 overflow-y-auto">
				<div className="min-h-full flex items-center px-7 py-8 short:py-5">
					{/* Sideways on a phone: the vault on the left, the way in on the right. */}
					<div className="w-full max-w-[18.75rem] mx-auto short:grid short:max-w-[38rem] short:grid-cols-2 short:items-center short:gap-10">
						<div className="mb-6 text-center short:mb-0">
							<div className="flex justify-center mb-3">
								{showDifferentVault ? (
									// Same action as the name below; a mouse shortcut, so kept out of the tab order.
									<button
										type="button"
										onClick={() => clearSelection()}
										disabled={busy}
										tabIndex={-1}
										aria-hidden="true"
										title={t`Choose a different vault`}
										className="rounded-full"
									>
										<BrambleGlyph className="size-[60px] text-tint-ink" />
									</button>
								) : (
									<BrambleGlyph
										className={`${firstRun ? "size-[88px]" : "size-[60px]"} text-tint-ink`}
									/>
								)}
							</div>
							{showDifferentVault ? (
								<h1 className="font-heading text-[1.7rem] leading-tight">
									<button
										type="button"
										onClick={() => clearSelection()}
										disabled={busy}
										aria-label={t`${titleText}, choose a different vault`}
										title={t`Choose a different vault`}
										className="inline-flex max-w-full items-center gap-1 rounded-full bg-muted/60 py-0.5 pl-3.5 pr-2.5 transition-colors hover:bg-muted"
									>
										<span data-testid="active-vault-label" className="truncate">
											{titleText}
										</span>
										<ChevronDown className="w-5 h-5 shrink-0 text-muted-foreground" />
									</button>
								</h1>
							) : (
								<h1 className="font-heading text-[1.7rem] leading-tight">
									<span data-testid={firstRun ? undefined : "active-vault-label"}>{titleText}</span>
								</h1>
							)}
							{firstRun ? (
								<p className="mt-2 text-sm text-muted-foreground">
									<Trans>Set up a vault to start saving your passwords, cards, and notes.</Trans>
								</p>
							) : (
								<p className="mt-0.5 text-sm text-muted-foreground">
									<Trans>Locked</Trans>
								</p>
							)}
							<SshAgentRequestLine />
							<TransferLine />
						</div>

						<div>
							{olderFile && <OlderVaultFile />}
							{firstRun && (
								<>
									{/* The first thing to do is make it yours: the ring and the screen take the colour
									    at once, and the vault is created in it (first-vault-color.ts). */}
									<div className="mb-6 flex flex-col items-center gap-3">
										<p className="text-xs text-muted-foreground">{t`Pick a color for your first vault`}</p>
										<VaultColorPicker
											value={firstColor}
											onChange={pickFirstColor}
											withDefault
											className="justify-center"
										/>
									</div>
									<Button
										variant="primary"
										size="lg"
										fullWidth
										onClick={() => void handleOpenSetup()}
										disabled={busy}
										className="text-sm"
									>
										<Plus className="w-4 h-4" />
										{busy ? t`Opening…` : t`Create your vault`}
									</Button>
									<div className="mt-4 flex flex-wrap justify-center gap-x-6 gap-y-1">
										<Button
											variant="text"
											size="sm"
											onClick={() => void handleOpenSetup("join")}
											disabled={busy}
										>
											{t`Join from another device`}
										</Button>
										<Button
											variant="text"
											size="sm"
											onClick={() => void handleOpenSetup("restore")}
											disabled={busy}
										>
											{t`Restore a backup`}
										</Button>
									</div>
								</>
							)}

							{!firstRun && showPasswordForm && (
								<form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
									<div className="space-y-1.5">
										<PasswordField
											label={keyMode ? t`Security key PIN` : t`Master password`}
											autoFocus
											startAdornment={
												keyMode ? (
													<KeyRound className="w-4 h-4" />
												) : (
													<LockIcon className="w-4 h-4" />
												)
											}
											{...(keyMode ? { autoComplete: "off" } : {})}
											error={
												errors.masterPassword?.message ? (
													<CryptoErrorText message={errors.masterPassword.message} />
												) : undefined
											}
											{...register("masterPassword", {
												required: keyMode
													? t`Enter your security key's PIN.`
													: t`Please enter your master password`,
											})}
										/>
										{/* While the key works: what it needs. Before: plug it in, if it isn't. */}
										{keyMode && (
											<KeyStatusLine state={busy ? keyStatus : keyPresent ? null : "insert"} />
										)}
									</div>
									<Button
										type="submit"
										variant="primary"
										size="none"
										fullWidth
										disabled={busy}
										// "Unlock" on the button; the full name says which way in it is.
										aria-label={busy ? undefined : unlockName}
										className="py-2 text-sm font-semibold"
									>
										{busy ? (keyMode ? t`Waiting for your key…` : t`Unlocking…`) : t`Unlock`}
									</Button>
								</form>
							)}

							{alternatives && (
								<div className="mt-4 space-y-2.5">
									{showPasswordForm && (
										<div
											aria-hidden
											className="flex items-center gap-3 text-xs text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border"
										>
											<Trans>or</Trans>
										</div>
									)}
									{fingerLine && (
										<div
											role="status"
											className="flex flex-col items-center gap-1 py-2 text-sm text-muted-foreground"
										>
											{listening && (
												<span className="flex items-center gap-2">
													<BiometryIcon type={biometryType} className="w-4 h-4" />
													{t`Touch the fingerprint reader`}
												</span>
											)}
											{fingerNote && (
												<span className="text-xs">
													{fingerNote === "noMatch"
														? t`Fingerprint not recognised. Try again.`
														: t`Too many tries. Use your master password.`}
												</span>
											)}
										</div>
									)}
									{biometricButton && (
										<Button
											variant={showPasswordForm ? "secondary" : "primary"}
											size="none"
											fullWidth
											onClick={() => void handleBiometric()}
											disabled={busy}
											className="py-2 text-sm"
										>
											<BiometryIcon type={biometryType} className="w-4 h-4" />
											{busy ? t`Verifying…` : biometricLabel}
										</Button>
									)}
									{webauthnKeyAvailable && (
										<Button
											variant={showPasswordForm || showBiometric ? "secondary" : "primary"}
											size="none"
											fullWidth
											// Where the PIN is typed in Bramble, this only turns the field around, and
											// stays usable while the key waits: it is the way out for someone without it.
											onClick={
												inlineKey
													? () => {
															if (busy && keyMode) giveUpOnKey();
															switchToKey(!keyMode);
														}
													: handleWebauthnKey
											}
											disabled={busy && !(inlineKey && keyMode)}
											className="py-2 text-sm"
										>
											{inlineKey && keyMode ? (
												<Asterisk className="w-4 h-4" />
											) : (
												<KeyRound className="w-4 h-4" />
											)}
											{inlineKey
												? keyMode
													? t`Use master password`
													: t`Unlock with security key`
												: busy
													? t`Waiting for your key…`
													: canPlatformKeys
														? t`Tap to unlock`
														: t`Unlock with security key`}
										</Button>
									)}
								</div>
							)}

							{couldNotRead && (
								<p className="mt-3 text-center text-xs text-muted-foreground">
									<Trans>Your browser may ask for access to your vault file when you unlock.</Trans>
								</p>
							)}

							{recoveryAvailable && showRecovery && (
								<form onSubmit={handleRecovery} className="mt-5 space-y-3">
									<p className="text-xs text-muted-foreground">
										<Trans>Enter your emergency code. Older copies call it a recovery code.</Trans>
									</p>
									<input
										type="text"
										autoFocus
										value={recoveryCode}
										onChange={(e) => setRecoveryCode(e.target.value)}
										placeholder="XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX"
										autoCapitalize="characters"
										autoComplete="off"
										spellCheck={false}
										aria-label={t`Emergency code`}
										disabled={busy}
										className={cn(FIELD_BOX, "font-mono")}
									/>
									{recoveryError && (
										<p className="text-xs text-destructive">
											<CryptoErrorText message={recoveryError} />
										</p>
									)}
									<Button
										type="submit"
										variant="primary"
										size="none"
										fullWidth
										disabled={busy || !recoveryCode.trim()}
										className="py-2.5 text-base font-semibold"
									>
										{busy ? t`Unlocking…` : t`Unlock`}
									</Button>
									<div className="flex justify-center">
										<Button
											variant="text"
											size="none"
											onClick={() => {
												setShowRecovery(false);
												setRecoveryCode("");
												setRecoveryError(null);
											}}
											disabled={busy}
											className="px-2 py-1 text-sm"
										>
											<Trans>Cancel</Trans>
										</Button>
									</div>
								</form>
							)}

							{!firstRun && !(recoveryAvailable && showRecovery) && (
								<div className="mt-5 flex flex-col items-center gap-1">
									{recoveryAvailable && (
										<Button
											variant="text"
											size="none"
											onClick={() => {
												setRecoveryError(null);
												setShowRecovery(true);
											}}
											className="py-1 text-sm"
										>
											<Trans>Unlock with emergency code</Trans>
										</Button>
									)}
									{/* One vault: making another starts here. With several, the vault picker does it. */}
									{!couldNotRead && !multipleVaults && (
										<Button
											variant="text"
											size="none"
											onClick={() => void handleOpenSetup()}
											disabled={busy}
											className="py-1 text-sm"
										>
											<Trans>Create another vault</Trans>
										</Button>
									)}
								</div>
							)}
						</div>
					</div>
				</div>
			</div>
			{!firstRun && (
				// Wraps rather than scroll sideways: at large text the key hint takes a line of its own.
				<footer className="shrink-0 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-3 py-1.5 text-xs text-muted-foreground">
					<span className="inline-flex items-center gap-1.5">
						<LockIcon className="w-3 h-3" />
						<Trans>Encrypted on your device</Trans>
					</span>
					{showPasswordForm && (
						// Where there is a keyboard: Return unlocks.
						<span
							aria-hidden
							className="ml-auto inline-flex items-center gap-1.5 pointer-coarse:hidden"
						>
							<Kbd>↵</Kbd>
							<Trans>Unlock</Trans>
						</span>
					)}
				</footer>
			)}
		</div>
	);
}

/** While a move or copy waits on this vault: what unlocking it finishes, and a way back. */
function TransferLine() {
	const { pending, cancel } = useVaultTransfer();
	const { activeId } = useVaultRegistry();
	if (!pending || pending.into !== activeId) return null;
	return (
		<p className="mt-2 text-sm text-muted-foreground">
			{pending.keep ? (
				<Trans>Unlock to finish copying.</Trans>
			) : (
				<Trans>Unlock to finish moving.</Trans>
			)}{" "}
			<Button variant="link" size="none" onClick={cancel} className="text-sm">
				<Trans>Cancel</Trans>
			</Button>
		</p>
	);
}
