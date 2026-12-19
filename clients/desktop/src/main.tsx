import {
	App,
	OptionsApp,
	type OptionsScreen,
	type Platform,
	PlatformProvider,
	useHeldTotpHandoff,
} from "@core/index";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles/index.css";
import "./styles/desktop.css";
import { desktopAutofill } from "./adapters/autofill";
import { desktopBackupCreds } from "./adapters/backup-creds";
import { desktopBiometric } from "./adapters/biometric";
import { desktopClipboard } from "./adapters/clipboard";
import { desktopCrypto } from "./adapters/crypto";
import { desktopFiles, startOpenedCopySweeps } from "./adapters/files";
import { desktopHttp } from "./adapters/http";
import { desktopPairing } from "./adapters/pairing";
import { installSecurityKeys } from "./adapters/security-key";
import { desktopShell, registerOpenSetup, resolveAppVersion } from "./adapters/shell";
import { desktopSlotMarks } from "./adapters/slot-marks";
import { desktopSshAgent } from "./adapters/ssh-agent";
import { desktopStorage } from "./adapters/storage";
import { onVaultStateChange } from "./adapters/vault-session";
import { startAutoLock } from "./auto-lock";
import { startBackupSchedule } from "./backup";
import { forgetEmptyVaults } from "./empty-vaults";
import { forwardConsoleToLog } from "./log-forward";
import { installNativeWebRtc } from "./native-webrtc";
import { openLinksInBrowser } from "./open-links";
import { reloadOnOtherWrites, shareVaultWrites } from "./shared-writes";
import { syncGate } from "./sync/gate";
import { initMailbox } from "./sync/mailbox";
import { initRosterSync } from "./sync/roster";
import { endInviteOnLock } from "./sync/transport";
import { onTotpHandoff } from "./totp-handoff";
import { listenForMenuUpdateCheck, startUpdateChecks } from "./updates-prompt";
import { ignoreStrayDrops, installWindowShortcuts, syncTrayTheme } from "./window-chrome";

// The e2e harness's bridge: dev server only, opt-in. See scripts/vite-e2e-bridge.mjs.
if (import.meta.env.DEV && import.meta.env.VITE_E2E_BRIDGE === "1") void import("./e2e-bridge");

// Decrypted attachment copies (opened in another app) are deleted at startup and on every lock,
// so none outlives the session it was opened in. See ./adapters/files.ts.
startOpenedCopySweeps();
openLinksInBrowser();
// Before anything can write: the command-line app may share these vault files. See ./shared-writes.
shareVaultWrites();

const platform: Platform = {
	target: "desktop",
	storage: desktopStorage,
	crypto: desktopCrypto,
	autofill: desktopAutofill,
	shell: desktopShell,
	clipboard: desktopClipboard,
	pairing: desktopPairing,
	sshAgent: desktopSshAgent,
	backupCreds: desktopBackupCreds,
	http: desktopHttp,
	files: desktopFiles,
	// Touch ID now, Windows Hello next; Linux reports unavailable. docs/desktop-biometric-unlock.md.
	biometric: desktopBiometric,
	slotMarks: desktopSlotMarks,
	// exchange: iOS only.
};

function Root() {
	// "app" = vault/unlock UI; the rest render OptionsApp and dismiss back to "app".
	// One window, so these are views rather than the extension's separate options page.
	const [view, setView] = useState<"app" | "setup" | OptionsScreen>("app");
	// A 2FA key from a setup link, with Bramble picked under Set Up Codes In. App routes it once
	// the vault is unlocked.
	const [pendingTotp, totpTaken] = useHeldTotpHandoff(onTotpHandoff);

	useEffect(() => registerOpenSetup((screen?: OptionsScreen) => setView(screen ?? "setup")), []);

	// Ongoing sync follows the lock state from here on: it starts on unlock and stops on lock, and
	// runs while this app holds the sync lease the command-line app may share (./sync/gate).
	useEffect(() => syncGate.start(), []);
	useEffect(() => initRosterSync(), []);
	useEffect(() => endInviteOnLock(), []);
	// And the mailbox, for the same vault (docs/mailbox-service.md).
	useEffect(() => initMailbox(), []);

	// Scheduled backups, driven by the shell's tick. Deliberately not gated on the lock state:
	// a sealed blob needs no key to copy and the credentials are the OS's, so a vault's schedule
	// is kept whether or not it is unlocked. See ./backup.
	useEffect(() => startBackupSchedule(), []);

	// The auto-lock clock runs in the shell; this window reports input and follows its lock.
	useEffect(() => startAutoLock(), []);

	// Changes the command-line app made while this window was in the background.
	useEffect(() => reloadOnOtherWrites(), []);

	// The one nudge about a new version. Nothing else tells anyone: this app is distributed as a
	// GitHub release, so without it a fix reaches only the people who open Settings and look.
	useEffect(() => startUpdateChecks(), []);

	// The menu's "Check for Updates…", which is where people look for it rather than in Settings.
	useEffect(() => listenForMenuUpdateCheck(), []);

	// Locking clears the search index, so a panel left open would go on accepting typing and
	// answering "No matches" to everything the vault still holds. Dismiss it instead: the hotkey
	// already routes to this window while locked, so there is a way back.
	useEffect(
		() =>
			onVaultStateChange((locked) => {
				if (locked) void invoke("spotlight_hide");
			}),
		[],
	);

	if (view === "app") return <App pendingTotp={pendingTotp} onPendingTotpTaken={totpTaken} />;
	return (
		<OptionsApp onComplete={() => setView("app")} screen={view === "setup" ? undefined : view} />
	);
}

const root = document.getElementById("root");
if (!root) throw new Error("missing #root");

void (async () => {
	// First, and before any await: a failure during boot is exactly the kind this is here to
	// capture, and a release build has no devtools to read it from.
	forwardConsoleToLog();
	// Settings' "About" row reads this synchronously, so resolve it before the first render.
	await resolveAppVersion();
	// Before anything can start sync: the transport checks for WebRTC once. Linux only in effect.
	await installNativeWebRtc().catch((e) => console.error("[sync] native WebRTC unavailable:", e));
	// Security keys reach the key through Rust; installed before the first render, which reads it.
	// Where Bramble asks for the key's PIN itself (macOS, Linux), the screens get a PIN field.
	const securityKeys = await installSecurityKeys().catch((e) => {
		console.error("[unlock] security keys unavailable:", e);
		return {};
	});
	// Ctrl-W / Ctrl-Q, and a tray icon that stays visible against the panel. Both are no-ops on
	// macOS, where the menu and the template icon already do the job. See ./window-chrome.
	installWindowShortcuts();
	ignoreStrayDrops();
	// Before the vault list is first read. See ./empty-vaults.
	await forgetEmptyVaults(desktopStorage).catch((e) =>
		console.error("[vault] empty vault records not checked:", e),
	);
	createRoot(root).render(
		<PlatformProvider platform={{ ...platform, ...securityKeys }}>
			<Root />
		</PlatformProvider>,
	);
	syncTrayTheme();
})();
