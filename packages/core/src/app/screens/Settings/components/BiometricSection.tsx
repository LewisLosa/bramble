import { Trans, useLingui } from "@lingui/react/macro";
import { KeyRound, Zap } from "lucide-react";
import { useEffect, useState } from "react";
import type { BiometryType } from "../../../../adapters/biometric";
import { useCan } from "../../../../context/PlatformContext";
import { usePrefs } from "../../../../hooks/usePrefs";
import { useVault } from "../../../../hooks/useVault";
import { effectiveAllowPasscode } from "../../../../vault/biometric-unlock";
import { BiometryIcon } from "../../../components/BiometryIcon";
import { ReauthField } from "../../../components/ReauthField";
import { Button } from "../../../components/ui/button";
import { Toggle } from "../../../components/ui/toggle";
import { useReauth } from "../../../hooks/useReauth";
import { Row } from "./primitives";

/** Settings row to enable/disable this device's biometric unlock. Only rendered on
 * platforms that expose a biometric gate (mobile); the extension has no such capability. */
export function BiometricSection() {
	const {
		biometricSupported,
		biometricAvailable,
		biometricEnabled,
		biometryType,
		biometryEnrolled,
		biometricSessionOnly,
		enableBiometric,
		disableBiometric,
		refreshBiometric,
	} = useVault();
	const { prefs, update } = usePrefs();
	const canChoosePasscodeFallback = useCan("biometricPasscodeFallback");
	const { t } = useLingui();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// Turning the gate on, or letting the passcode through it, is a new way in, so it waits here on
	// the master password. `fallback` is the passcode setting to store once that goes through.
	const [pending, setPending] = useState<null | { allowPasscode: boolean; fallback?: true }>(null);
	const reauth = useReauth();

	// Re-probe on open so a biometric enrolled after launch is picked up here.
	useEffect(() => {
		void refreshBiometric();
	}, [refreshBiometric]);

	if (!biometricSupported) return null;

	// Track the enrolled modality. Android can't tell face from fingerprint, so it
	// reports "biometric" and gets the generic "fingerprint or face" copy;
	// iOS reports "passcode" when nothing is enrolled but the gate still opens.
	const title = (
		{
			faceId: t`Face ID`,
			opticId: t`Optic ID`,
			touchId: t`Touch ID`,
			appleWatch: t`Apple Watch`,
			touchIdOrWatch: t`Touch ID or Apple Watch`,
			windowsHello: t`Windows Hello`,
			fingerprint: t`Fingerprint`,
			passcode: t`Device passcode`,
			biometric: t`Biometric unlock`,
		} satisfies Record<BiometryType, string>
	)[biometryType];
	// Every sentence below is written out per modality rather than built by dropping a noun into
	// a template. German (and every other case-marking language) declines the noun after a
	// preposition, so an interpolated "your passcode" came out as "mit Ihr Passcode" where it
	// wants "mit Ihrem Passcode" - and a translator handed a fragment cannot fix that.
	// The brand names stay interpolated: they are invariant, so one string covers them all in any
	// language, and only the two real noun phrases need spelling out. Three forms per sentence.
	const brand = title;
	/** Pick the sentence for this device's modality; all three are evaluated so all three extract. */
	const say = (branded: string, passcode: string, generic: string) =>
		biometryType === "passcode" ? passcode : biometryType === "biometric" ? generic : branded;

	// With nothing enrolled there is no biometry-only gate to build, so the passcode is the only
	// thing that can open the cache. That is not a fallback and not a choice, so the row below is
	// hidden entirely rather than shown forced-on: the top row already says "Device passcode".
	const passcodeFallback = effectiveAllowPasscode(
		biometryEnrolled,
		prefs.biometricPasscodeFallback,
	);
	// One gate, one switch. The fallback only means something once a gate is armed AND a biometric
	// exists to fall back FROM, so it follows the row above rather than sitting inert beside it.
	// Windows Hello always takes its PIN: there is no gate without it to choose.
	// A session-only gate holds no key until the next idle lock, so the stored switch is its state.
	const gateOn = biometricSessionOnly ? prefs.biometricSessionGate : biometricEnabled;
	const showPasscodeFallback =
		canChoosePasscodeFallback &&
		biometryType !== "windowsHello" &&
		!biometricSessionOnly &&
		biometricAvailable &&
		biometricEnabled &&
		biometryEnrolled;

	const ask = (change: { allowPasscode: boolean; fallback?: true }) => {
		reauth.reset();
		setPending(change);
	};

	const onToggle = async (next: boolean) => {
		setError(null);
		if (next) return ask({ allowPasscode: passcodeFallback });
		setBusy(true);
		try {
			if (biometricSessionOnly) await update("biometricSessionGate", false);
			await disableBiometric();
		} catch (e) {
			setError((e as Error).message);
		} finally {
			setBusy(false);
		}
	};

	// The gate's access control is fixed when the VEK is cached, so changing this setting means
	// re-caching it (which also republishes the flag the AutoFill extension labels itself with).
	// Settings is only reachable unlocked, so the VEK is in hand. If the re-arm fails the item
	// still holds the old gate, so put the setting back rather than misreport it.
	const onPasscodeToggle = async (next: boolean) => {
		setError(null);
		if (next && biometricEnabled) {
			return ask({ allowPasscode: effectiveAllowPasscode(biometryEnrolled, true), fallback: true });
		}
		setBusy(true);
		try {
			await update("biometricPasscodeFallback", next);
			if (biometricEnabled) await enableBiometric(effectiveAllowPasscode(biometryEnrolled, next));
		} catch (e) {
			await update("biometricPasscodeFallback", !next).catch(() => {});
			setError((e as Error).message);
		} finally {
			setBusy(false);
		}
	};

	const confirm = async (e: React.SyntheticEvent) => {
		e.preventDefault();
		if (!pending || !reauth.ready) return;
		setError(null);
		setBusy(true);
		try {
			if (pending.fallback) await update("biometricPasscodeFallback", true);
			await enableBiometric(pending.allowPasscode, reauth.auth());
			if (biometricSessionOnly) await update("biometricSessionGate", true);
			setPending(null);
			reauth.reset();
		} catch (err) {
			if (pending.fallback) await update("biometricPasscodeFallback", false).catch(() => {});
			if (!reauth.takeError(err)) setError((err as Error).message);
		} finally {
			setBusy(false);
		}
	};

	// "Vault" rather than "passwords", matching the master-password and recovery-code rows above.
	const subtitle = !biometricAvailable
		? biometryType === "fingerprint"
			? t`Set up a fingerprint on this device to use this.`
			: say(
					t`Set up ${brand} on this device to use this.`,
					t`Set up a passcode on this device to use this.`,
					t`Set up fingerprint or face unlock on this device to use this.`,
				)
		: biometricSessionOnly
			? t`The key stays in memory while the vault is locked. After a restart, use your master password.`
			: say(
					t`Unlock your vault using ${brand}`,
					t`Unlock your vault using your passcode`,
					t`Unlock your vault using your fingerprint or face`,
				);

	// The passcode form is unreachable here (the row only renders with a biometric enrolled), but
	// `say` needs all three and an honest sentence beats a placeholder that could one day show.
	const passcodeSubtitle = passcodeFallback
		? t`Your device passcode can also unlock this vault.`
		: biometryType === "appleWatch"
			? t`Only your Apple Watch can unlock.`
			: say(
					t`Only ${brand} can unlock. Adding or removing a face or fingerprint turns this off.`,
					t`Only your passcode can unlock. Adding or removing a face or fingerprint turns this off.`,
					t`Only your fingerprint or face can unlock. Adding or removing one turns this off.`,
				);

	return (
		<>
			<Row
				icon={<BiometryIcon type={biometryType} className="w-4 h-4 text-primary" />}
				title={title}
				subtitle={subtitle}
			>
				<Toggle
					checked={gateOn && biometricAvailable}
					onChange={(next) => void onToggle(next)}
					label={title}
					disabled={busy || pending !== null || !biometricAvailable}
				/>
			</Row>
			{error && <p className="text-xs text-destructive">{error}</p>}
			{pending && (
				<form className="space-y-2" onSubmit={(e) => void confirm(e)}>
					<p className="text-xs text-muted-foreground">
						{pending.fallback ? (
							<Trans>Confirm it's you to let your passcode unlock too.</Trans>
						) : (
							<Trans>Confirm it's you to turn this on.</Trans>
						)}
					</p>
					<ReauthField reauth={reauth} autoFocus disabled={busy} />
					<div className="flex gap-2">
						<Button type="submit" variant="primary" size="sm" disabled={busy || !reauth.ready}>
							<Trans>Confirm</Trans>
						</Button>
						<Button
							variant="secondary"
							size="sm"
							disabled={busy}
							onClick={() => {
								setPending(null);
								reauth.reset();
							}}
						>
							<Trans>Cancel</Trans>
						</Button>
					</div>
				</form>
			)}
			{/* Sits under the gate it modifies, and only while that gate is on and a biometric is
			    enrolled: anywhere else it is a switch over nothing, which read as two settings
			    contradicting each other. */}
			{showPasscodeFallback && (
				<Row
					icon={<KeyRound className="w-4 h-4 text-primary" />}
					title={t`Allow passcode fallback`}
					subtitle={passcodeSubtitle}
				>
					<Toggle
						checked={passcodeFallback}
						onChange={(next) => void onPasscodeToggle(next)}
						label={t`Toggle passcode fallback`}
						disabled={busy || pending !== null}
					/>
				</Row>
			)}
			{/* Only once the gate is set up: a switch for a prompt that cannot happen is a puzzle.
			    A session-only gate listens on the unlock screen by itself, with no prompt to open. */}
			{biometricAvailable && gateOn && !biometricSessionOnly && (
				<Row
					icon={<Zap className="w-4 h-4 text-primary" />}
					title={t`Unlock on open`}
					subtitle={say(
						t`Ask for ${brand} as soon as the unlock screen appears.`,
						t`Ask for your passcode as soon as the unlock screen appears.`,
						t`Ask for your fingerprint or face as soon as the unlock screen appears.`,
					)}
				>
					<Toggle
						checked={prefs.biometricAutoPrompt}
						onChange={(next) => void update("biometricAutoPrompt", next)}
						label={t`Toggle unlock on open`}
					/>
				</Row>
			)}
		</>
	);
}
