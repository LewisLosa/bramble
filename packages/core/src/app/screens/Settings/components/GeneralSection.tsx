import { useLingui } from "@lingui/react/macro";
import {
	BadgeCheck,
	Clock,
	Keyboard,
	KeyRound,
	Lock,
	MousePointerClick,
	Power,
	ShieldCheck,
	TextCursorInput,
	Timer,
	UserCheck,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useCan, usePlatform } from "../../../../context/PlatformContext";
import { useAutostart } from "../../../../hooks/useAutostart";
import { useFlag } from "../../../../hooks/useFlag";
import { type AutofillTrigger, isAutofillTrigger, usePrefs } from "../../../../hooks/usePrefs";
import { useVaultActions } from "../../../../hooks/useVault";
import { useVaultRegistry } from "../../../../hooks/useVaultRegistry";
import { parseVaultColor } from "../../../../vault/vault-colors";
import { askForBreachChecks } from "../../../breach-sweep";
import { Button } from "../../../components/ui/button";
import { SelectField } from "../../../components/ui/select-field";
import { TextField } from "../../../components/ui/text-field";
import { Toggle } from "../../../components/ui/toggle";
import { VaultColorPicker } from "../../../components/VaultColorPicker";
import { useDefaultPasswordManager } from "../../../hooks/useDefaultPasswordManager";
import { useRenameVault, useSetVaultColor } from "../../../hooks/useVaultName";
import { IconFetchRow } from "./IconFetchRow";
import { Row, Section } from "./primitives";
import { QuickAccessShortcutRow } from "./QuickAccessShortcutRow";
import { TrayIconRow } from "./TrayIconRow";

// Auto-lock timeout values: -1 = Immediate, >0 = minutes, 0 = Never. "Immediate" locks the
// moment the app/UI is no longer in use (mobile: on backgrounding; extension: when the last
// popup/window closes); "Never" holds the vault open until a manual lock or restart. On
// Chromium, OS screen-lock is governed separately by the "Lock when the screen locks" toggle
// below (default on), so "Never + toggle off" stays unlocked on a trusted device. On mobile
// the phone's autofill stays unlocked by the same setting (`autoLockChanged`).

/** General settings: auto-lock, clipboard clear, breach checks, and save-prompt prefs. */
export function GeneralSection() {
	const { prefs, loaded, update } = usePrefs();
	const { autofill, shell, target } = usePlatform();
	// With several vaults open, each has a timeout of its own, so it goes with the vault's name.
	const perVault = useFlag("severalVaults");
	const inBrowser = target === "chromium" || target === "firefox" || target === "safari";
	const hasAutofillToggle = useCan("autofillToggle");
	const hasPasskeyProviderToggle = useCan("passkeyProviderToggle");
	const hasLockOnScreenLock = useCan("lockOnScreenLock");
	const hasImmediateAutoLock = useCan("immediateAutoLock");
	const canSaveCapture = useCan("saveCapture");
	const canCopyTotpOnFill = useCan("copyTotpOnFill");
	const defaultManager = useDefaultPasswordManager();
	const { refreshAutofillIndex } = useVaultActions();
	const { t } = useLingui();
	// Turning the passkey provider on can fail in the background (another extension already holds
	// the browser's WebAuthn proxy), so the switch reverts and says why.
	const [passkeyProviderError, setPasskeyProviderError] = useState<string | null>(null);
	/** What the chosen click behaviour means, in the row's own words. */
	const autofillTriggerHint = (trigger: AutofillTrigger): string => {
		if (trigger === "focus") return t`Saved logins open as soon as you click into a field.`;
		if (trigger === "shortcut") {
			return t`Nothing is shown on the page. Use the keyboard shortcut to fill a login.`;
		}
		return t`A small Bramble mark appears in the field. Click it to see saved logins.`;
	};

	// The current vault's name, edited inline, and renamed on every device in its sync group.
	const { vaults, activeId } = useVaultRegistry();
	const rename = useRenameVault();
	const setVaultColor = useSetVaultColor();
	const currentVault = vaults.find((v) => v.id === activeId);
	const [vaultName, setVaultName] = useState("");
	useEffect(() => {
		setVaultName(currentVault?.label ?? "");
	}, [currentVault?.label]);
	const saveVaultName = () => {
		const next = vaultName.trim();
		if (currentVault && next !== currentVault.label) void rename(next);
	};

	// Here too, for a phone whose autofill missed a change.
	useEffect(() => {
		void autofill.autoLockChanged?.();
	}, [autofill]);
	const saveTimeout = async (minutes: number) => {
		await update("autoLockMinutes", minutes);
		await autofill.autoLockChanged?.();
	};

	// Desktop only; `available` is the adapter's presence rather than a target check, since there
	// is nothing to start on a platform whose host decides when we run.
	const autostart = useAutostart();

	// Shown where the OS supports inline autofill (iOS always; Android 11+). Starts hidden until resolved.
	const [inlineAvailable, setInlineAvailable] = useState(false);
	useEffect(() => {
		let cancelled = false;
		if (!autofill.inlineSuggestionsAvailable) return;
		void autofill.inlineSuggestionsAvailable().then((v) => {
			if (!cancelled) setInlineAvailable(v);
		});
		return () => {
			cancelled = true;
		};
	}, [autofill]);

	const timeout = (
		<Row
			icon={<Clock className="w-4 h-4 text-primary" />}
			title={t`Auto-lock timeout`}
			subtitle={
				// "Never" still ends with the session: the key is only ever held in memory (#146).
				prefs.autoLockMinutes === 0
					? inBrowser
						? t`Stays unlocked until you lock it or quit the browser.`
						: target === "desktop"
							? t`Stays unlocked until you lock it or quit Bramble.`
							: t`Stays unlocked until you lock it or the app is closed.`
					: autofill.autoLockChanged
						? t`Lock the vault and require autofill auth after inactivity`
						: t`Lock vault after inactivity`
			}
		>
			<div className="w-40">
				<SelectField
					label={t`Timeout`}
					value={String(prefs.autoLockMinutes)}
					onChange={(e) => void saveTimeout(Number(e.target.value))}
				>
					{/* Most secure: lock the instant the UI is no longer in use. On mobile that's
					    the moment the app is backgrounded (require auth on every fill); on the
					    extension it's when the last popup/window closes. */}
					{hasImmediateAutoLock && <option value="-1">{t`Immediate`}</option>}
					<option value="5">{t`5 minutes`}</option>
					<option value="15">{t`15 minutes`}</option>
					<option value="30">{t`30 minutes`}</option>
					<option value="60">{t`1 hour`}</option>
					{/* No timeout: hold the vault open until a manual lock or the session ends
					    (#188). OS screen-lock is governed by the separate toggle below. */}
					<option value="0">
						{inBrowser
							? t`Until browser closes`
							: target === "desktop"
								? t`Until Bramble quits`
								: t`Until app closes`}
					</option>
				</SelectField>
			</div>
		</Row>
	);

	// Prefs come from a quick local-storage read; hold the section until it
	// resolves so the selects don't flash their defaults before snapping over.
	if (!loaded) return null;

	return (
		<>
			<Section title={t`This vault`}>
				{currentVault && (
					<>
						<TextField
							label={t`Vault name`}
							type="text"
							value={vaultName}
							onChange={(e) => setVaultName(e.target.value)}
							onBlur={saveVaultName}
							autoComplete="off"
						/>
						<div className="space-y-2">
							<p className="text-xs text-muted-foreground">{t`Color`}</p>
							<VaultColorPicker
								value={parseVaultColor(currentVault.color)}
								onChange={(c) => void setVaultColor(c)}
								withDefault
							/>
						</div>
					</>
				)}
				{perVault && timeout}
			</Section>
			<Section title={t`Locking`}>
				{!perVault && timeout}

				{/* Chromium and desktop: lock on OS screen-lock, independent of the timeout. On by
				    default; turning it off is what makes "Never" truly stay unlocked on a trusted
				    device. */}
				{hasLockOnScreenLock && (
					<Row
						icon={<Lock className="w-4 h-4 text-primary" />}
						title={t`Lock when the screen locks`}
						subtitle={
							target === "desktop"
								? t`Locks the vault when your computer locks, sleeps or switches user.`
								: t`Locks the vault regardless of the timeout.`
						}
					>
						<Toggle
							checked={prefs.lockOnScreenLock}
							onChange={(enabled) => void update("lockOnScreenLock", enabled)}
							label={t`Toggle lock when the screen locks`}
						/>
					</Row>
				)}
			</Section>
			<Section title={t`Passwords`}>
				<Row
					icon={<Timer className="w-4 h-4 text-primary" />}
					title={t`Clipboard auto-clear`}
					subtitle={t`Wipe copied passwords after`}
				>
					<div className="w-40">
						<SelectField
							label={t`Clear after`}
							value={String(prefs.clipboardClearSeconds)}
							onChange={(e) => void update("clipboardClearSeconds", Number(e.target.value))}
						>
							<option value="30">{t`30 seconds`}</option>
							<option value="60">{t`1 minute`}</option>
							<option value="120">{t`2 minutes`}</option>
							<option value="300">{t`5 minutes`}</option>
						</SelectField>
					</div>
				</Row>

				{/* Breach check is opt-in and reaches a service, so the subtitle is explicit about
				    what's sent. */}
				<Row
					icon={<ShieldCheck className="w-4 h-4 text-primary" />}
					title={t`Check passwords for breaches`}
					subtitle={t`Sends the first 5 characters of each password's hash to haveibeenpwned.com`}
				>
					<Toggle
						checked={prefs.breachCheckEnabled}
						onChange={(enabled) => {
							if (enabled) askForBreachChecks();
							void update("breachCheckEnabled", enabled);
						}}
						label={t`Toggle breach checks`}
					/>
				</Row>
				<IconFetchRow />
			</Section>
			<Section title={t`Autofill`}>
				{/* Suggestions opt-in: only shown where inline suggestions can actually render (iOS; Android
				    on a keyboard that supports them; macOS, below fields in Safari). Off by default, since
				    the OS keeps the usernames and sites outside the vault to show them before unlock.
				    Re-index immediately so the change takes effect. */}
				{inlineAvailable && (
					<Row
						icon={
							target === "desktop" ? (
								<TextCursorInput className="w-4 h-4 text-primary" />
							) : (
								<Keyboard className="w-4 h-4 text-primary" />
							)
						}
						title={target === "desktop" ? t`AutoFill suggestions` : t`Keyboard suggestions`}
						subtitle={
							target === "desktop"
								? t`Show your logins below sign-in fields in Safari. macOS keeps their usernames and sites outside your vault.`
								: t`Show matching logins above the keyboard`
						}
					>
						<Toggle
							checked={prefs.autofillQuickType}
							onChange={(enabled) =>
								void (async () => {
									await update("autofillQuickType", enabled);
									await refreshAutofillIndex();
								})()
							}
							label={
								target === "desktop"
									? t`Toggle AutoFill suggestions`
									: t`Toggle keyboard suggestions`
							}
						/>
					</Row>
				)}

				{/* Master switch for the in-page dropdown; extension only. The background reads the pref
				    on every query, so persisting it is what enforces it; setAutofillEnabled only pushes
				    the change to tabs that already have a dropdown open. */}
				{hasAutofillToggle && (
					<Row
						icon={<TextCursorInput className="w-4 h-4 text-primary" />}
						title={t`Autofill on web pages`}
						subtitle={t`Offer saved logins, cards, and generated passwords in a dropdown on the page.`}
					>
						<Toggle
							checked={prefs.autofillEnabled}
							onChange={(enabled) =>
								void (async () => {
									await update("autofillEnabled", enabled);
									await shell.setAutofillEnabled?.(enabled);
								})()
							}
							label={t`Toggle autofill on web pages`}
						/>
					</Row>
				)}

				{/* How the dropdown is reached. "Icon" is the quiet default: a mark in the field
				    and no panel until asked. Persisting is the background's contract;
				    setAutofillTrigger only moves what is already on screen. The rows are hidden
				    with autofill off: there is nothing to reach. */}
				{hasAutofillToggle && prefs.autofillEnabled && (
					<Row
						icon={<MousePointerClick className="w-4 h-4 text-primary" />}
						title={t`When you click a login field`}
						subtitle={autofillTriggerHint(prefs.autofillTrigger)}
					>
						<div className="w-40">
							<SelectField
								label={t`Show`}
								value={prefs.autofillTrigger}
								onChange={(e) => {
									const next = e.target.value;
									if (!isAutofillTrigger(next)) return;
									void (async () => {
										await update("autofillTrigger", next);
										await shell.setAutofillTrigger?.(next);
									})();
								}}
							>
								<option value="icon">{t`Bramble icon`}</option>
								<option value="focus">{t`Open on focus`}</option>
								<option value="shortcut">{t`Shortcut only`}</option>
							</SelectField>
						</div>
					</Row>
				)}

				{defaultManager?.state && (
					<Row
						icon={<BadgeCheck className="w-4 h-4 text-primary" />}
						title={t`Default password manager`}
						subtitle={
							defaultManager.state === "locked"
								? t`Set by a policy or another extension`
								: t`Turns off the browser's built-in password manager`
						}
					>
						<Toggle
							checked={defaultManager.state === "bramble"}
							disabled={defaultManager.state === "locked"}
							onChange={defaultManager.set}
							label={t`Toggle default password manager`}
						/>
					</Row>
				)}

				{canCopyTotpOnFill && (
					<Row
						icon={<KeyRound className="w-4 h-4 text-primary" />}
						title={t`Copy 2FA codes when filling`}
						subtitle={t`Copies a login's 2FA code when you fill it`}
					>
						<Toggle
							checked={prefs.copyTotpOnFill}
							onChange={(on) => void update("copyTotpOnFill", on)}
							label={t`Toggle copy 2FA codes when filling`}
						/>
					</Row>
				)}

				{/* The extensions' corner card, or Android's own save prompt. */}
				{canSaveCapture && (
					<Row
						icon={<ShieldCheck className="w-4 h-4 text-primary" />}
						title={t`Offer to save logins`}
						subtitle={
							target === "android"
								? t`Ask to save a sign-in that Bramble doesn't have yet.`
								: t`Show a save/update card in the corner of the page when you sign in with unsaved credentials.`
						}
					>
						<Toggle
							checked={prefs.offerToSave}
							onChange={(enabled) => void update("offerToSave", enabled)}
							label={t`Toggle offer to save logins`}
						/>
					</Row>
				)}

				{canSaveCapture && prefs.neverSaveSites.length > 0 && (
					<Row
						icon={<ShieldCheck className="w-4 h-4 text-primary" />}
						title={t`Sites you've muted`}
						subtitle={
							prefs.neverSaveSites.length === 1
								? t`No save card on this site`
								: t`No save card on these sites`
						}
					>
						<div className="flex flex-wrap gap-1.5 justify-end max-w-[12rem]">
							{prefs.neverSaveSites.map((host) => (
								<Button
									key={host}
									variant="secondary"
									size="none"
									onClick={() =>
										void update(
											"neverSaveSites",
											prefs.neverSaveSites.filter((h) => h !== host),
										)
									}
									className="gap-1 px-2 py-0.5 text-[0.6875rem] rounded-md"
									title={t`Remove ${host} from never-save list`}
								>
									{host}
									<span aria-hidden>×</span>
								</Button>
							))}
						</div>
					</Row>
				)}
			</Section>
			<Section title={t`Passkeys`}>
				{/* Passkey provider: extension only (Chromium via webAuthenticationProxy, Firefox via
				    a MAIN-world content-script override). While on, Bramble handles passkey prompts,
				    so the subtitle is explicit. Toggling applies live and persists for next startup. */}
				{hasPasskeyProviderToggle && (
					<Row
						icon={<KeyRound className="w-4 h-4 text-primary" />}
						title={t`Use Bramble for passkeys`}
						subtitle={t`Create and store passkeys for websites that offer them. Bramble becomes your passkey provider.`}
					>
						<div className="flex flex-col items-end gap-1">
							<Toggle
								checked={prefs.passkeyProviderEnabled}
								onChange={(enabled) =>
									void (async () => {
										setPasskeyProviderError(null);
										await update("passkeyProviderEnabled", enabled);
										try {
											await shell.setPasskeyProviderEnabled?.(enabled);
										} catch (e) {
											// The pref is persisted first, so put it back: leaving it on would attach
											// on the next startup without the user having asked again.
											await update("passkeyProviderEnabled", !enabled);
											setPasskeyProviderError(e instanceof Error ? e.message : String(e));
										}
									})()
								}
								label={t`Toggle Bramble passkey provider`}
							/>
							{passkeyProviderError && (
								<span className="text-xs text-destructive text-end">{passkeyProviderError}</span>
							)}
						</div>
					</Row>
				)}

				{/* Sites that check it's you otherwise get a confirm on every passkey use. The background
				    reads the pref at each ceremony, so persisting it is all it takes. */}
				{hasPasskeyProviderToggle && prefs.passkeyProviderEnabled && (
					<Row
						icon={<UserCheck className="w-4 h-4 text-primary" />}
						title={t`Confirm passkeys once per unlock`}
						subtitle={t`Unlocking counts as confirming it's you until the vault locks.`}
					>
						<Toggle
							checked={prefs.passkeyConfirmOncePerUnlock}
							onChange={(enabled) => void update("passkeyConfirmOncePerUnlock", enabled)}
							label={t`Toggle confirm passkeys once per unlock`}
						/>
					</Row>
				)}
			</Section>
			<Section title={t`On this computer`}>
				{/* Desktop only. Phrased by what it buys rather than by what it does: "start at login"
				    is a chore, "keep backups running" is the reason to accept one. */}
				{autostart.available && (
					<Row
						icon={<Power className="w-4 h-4 text-primary" />}
						title={t`Start Bramble at login`}
						subtitle={t`Runs in the menu bar`}
					>
						<div className="flex flex-col items-end gap-1">
							<Toggle
								checked={autostart.enabled === true}
								onChange={(on) => void autostart.setEnabled(on)}
								disabled={autostart.enabled === null}
								label={t`Toggle start at login`}
							/>
							{autostart.error && (
								<span className="text-xs text-destructive text-end">{autostart.error}</span>
							)}
						</div>
					</Row>
				)}

				<QuickAccessShortcutRow />
				<TrayIconRow />
			</Section>
		</>
	);
}
