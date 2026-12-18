// Build-time feature flags. Single source of truth: `flags.json` in this directory, which is also
// read by core-rust (see packages/core-rust/build.rs), so TS and Rust never drift. Each flag
// defaults to the CONSERVATIVE value; flip it in a later release once the fleet is capable, then
// ship. Never a runtime/remote fetch - these are baked at build time. See
// docs/p2p-sync-revocation-hardening.md for the phase-1 -> phase-2 rollout, and read its flip
// checklist before touching either roster flag: "the fleet is capable" is a thing to verify in
// Settings -> Sync (every live device signed), not a length of time that has passed.

import flagsJson from "./flags.json";

export interface Flags {
	/** Reject an unsigned roster entry for a not-yet-established id (phase-2). Default false =
	 * verify-if-present, so a not-yet-upgraded device is tolerated during rollout. */
	rosterRequireSignatures: boolean;
	/** Reject a brand-new roster id that carries no valid admission (phase-2) - this is what gives
	 * the rogue-injection close its teeth. Default false during rollout. */
	rosterRequireAdmission: boolean;
	/** Offer Rotate secret (Settings > Security) and Pair again (Settings > Sync). See
	 * docs/vault-key-rotation.md. */
	rotateVaultSecret: boolean;
	/** Offer Identity entries: create, and import from other formats. See docs/identities.md. */
	identityEntries: boolean;
	/** A security key added once unlocks every device of the sync group, and Chrome adds security
	 * keys under the shared rpID. Off, keys stay on the device that added them, as before, and
	 * Chrome keeps its implicit rpID for new ones. See docs/security-key-sync.md. */
	securityKeySync: boolean;
	/** Offer the custom field types Link, Recovery codes and Login ID (named Text and Password beside
	 * them), and reordering fields by a handle. Off, the editor offers Visible and Hidden as before; a
	 * field that already has a type still shows, fills and syncs as one. See docs/custom-fields.md. */
	customFieldTypes: boolean;
}

export const flags: Flags = flagsJson;

// Platform capabilities: TS/UI gates resolved per build target via `can()` / `useCan` (from
// Platform.target). Unlike the Rust-mirrored `flags` above, a value may vary by target; each entry
// is a bare bool, { extension, mobile }, or { chromium, firefox, android, ios }. Methods stay on the adapter.

export type Target = "chromium" | "firefox" | "android" | "ios" | "desktop";
/** Input model, and nothing else: hover affordances vs long-press. */
export type Surface = "pointer" | "touch";

const SURFACE: Record<Target, Surface> = {
	chromium: "pointer",
	firefox: "pointer",
	android: "touch",
	ios: "touch",
	desktop: "pointer",
};

/**
 * How a target is built and hosted. Most capabilities vary along this axis rather than the
 * input one, which is why the two are separate: desktop is pointer-driven like the
 * extension but shares almost none of its host APIs (no tabs, no popup, no offscreen).
 */
type Family = "extension" | "mobile" | "desktop";

const FAMILY: Record<Target, Family> = {
	chromium: "extension",
	firefox: "extension",
	android: "mobile",
	ios: "mobile",
	desktop: "desktop",
};

/** The input model a target renders for. */
export function surfaceOf(target: Target): Surface {
	return SURFACE[target];
}

type Capability =
	| boolean
	| Record<Family, boolean>
	| { chromium: boolean; firefox: boolean; android: boolean; ios: boolean; desktop: boolean };

export const CAPABILITIES = {
	// Desktop is already a window, so there is nothing to detach into.
	popOut: { extension: true, mobile: false, desktop: false },
	// Desktop webcams exist, but webview camera access is inconsistent across the three
	// engines; pairing codes are pasted instead. See docs/desktop-port.md.
	cameraScan: { extension: false, mobile: true, desktop: false },
	// On everywhere, but what each target can promise differs. Desktop is the only one that keeps
	// a schedule: tray-resident, credentials in the OS store, so a vault's timer is honoured while
	// it is locked. Mobile has no background scheduler at all, so its backups are opportunistic
	// (on unlock and on resume) and its credentials stay VEK-wrapped, which means they only run
	// while that vault is open. It reaches a provider at all only through the native transport;
	// see @core/adapters/http. The one-click OAuth tile stays hidden off the extension until the
	// shell adapter grows `connectBackupOAuth`.
	cloudBackup: { extension: true, mobile: true, desktop: true },
	// EXTERNAL security keys (YubiKey) as an unlock slot. Firefox registers them under the shared
	// rpID (its own origin is refused), and has PRF for keys from 135 (152 and macOS 26.4 on a Mac).
	// The desktop and mobile apps talk to the key natively (src-tauri/src/security_key, the
	// SecurityKey plugin: AuthenticationServices on iOS 26.4+, yubikit on Android), and hide it where
	// they can't. See docs/security-keys-desktop-firefox.md and docs/security-keys-mobile.md.
	securityKeys: { chromium: true, firefox: true, android: true, ios: true, desktop: true },
	// Touch ID / Windows Hello as an unlock slot. Browsers only: the desktop app keeps its own
	// OS-gated unlock (docs/desktop-biometric-unlock.md). Tap to unlock shows wherever this or
	// securityKeys is on (useWebauthnUnlock); Firefox needs an explicit rpID, see docs/security-keys.md.
	platformKeys: { chromium: true, firefox: true, android: false, ios: false, desktop: false },
	// Turning the master password off, leaving keys as the only way in. Off in the apps because
	// their AutoFill extensions unlock with the password slot (or the phone's biometric cache); see
	// docs/security-keys-desktop-firefox.md and docs/security-keys-mobile.md.
	keyOnlyUnlock: { chromium: true, firefox: true, android: false, ios: false, desktop: false },
	// Corner-prompt / Android autofill save; no iOS save surface. Desktop has no page of
	// its own to capture from; the extension keeps doing this even once the two are paired.
	saveCapture: { chromium: true, firefox: true, android: true, ios: false, desktop: false },
	// Copy a login's 2FA code when the system autofill fills it (#99). Android only: its autofill
	// service learns which login was chosen; the extension fills the code field itself.
	copyTotpOnFill: { chromium: false, firefox: false, android: true, ios: false, desktop: false },
	// In-app on/off switch for page autofill (the in-page dropdown). Extension only: mobile's
	// autofill is enabled in OS settings and desktop has no page of its own to fill.
	autofillToggle: {
		chromium: true,
		firefox: true,
		android: false,
		ios: false,
		desktop: false,
	},
	// Firefox destroys its panel popup on focus loss, which aborts a WebAuthn ceremony before the
	// OS dialog even renders: no prompt, no error, and the console dies with the document. Both
	// register and unlock are affected, so the ceremony is handed to the detached window instead.
	// Chromium's popup survives on macOS and is left alone there; on Linux it does not, which
	// useWebauthnHandoff checks at runtime (#281). There is no in-popup fix: Firefox has no API to
	// keep a panel open, the background event page has no focus, and a content script would run
	// under the page's origin and get the wrong rpID. See docs/security-keys.md.
	webauthnNeedsWindow: {
		chromium: false,
		firefox: true,
		android: false,
		ios: false,
		desktop: false,
	},
	// In-app runtime toggle for the passkey provider (extension only; mobile's provider is OS-managed).
	passkeyProviderToggle: {
		chromium: true,
		firefox: true,
		android: false,
		ios: false,
		desktop: false,
	},
	// OS-driven credential exchange (FIDO CXP): app-to-app transfer of logins and passkeys with
	// no file in between. iOS 26+ only. Android's routing lives in Google Play services, which
	// we don't ship; the extension has no such API. See docs/credential-exchange.md.
	credentialExchange: {
		chromium: false,
		firefox: false,
		android: false,
		ios: true,
		desktop: false,
	},
	// Filter the file picker by extension. Extension only: the native document pickers on
	// Android and iOS match on MIME type and grey out extensions they can't map, which is every
	// container format we read (.1pux, .kdbx, .bramble). Mobile omits `accept` so the file is
	// selectable at all. See github issue #36.
	// Desktop's native dialogs filter by extension properly, unlike the mobile pickers.
	filePickerAcceptFilter: { extension: true, mobile: false, desktop: true },
	// The attached popup dismisses on focus loss, which takes an <input type=file> down with it
	// before a file is chosen (docs/routing.md, "Pop-out handoff"). So attaching from there hands
	// over to the detached window first. Mobile and desktop are already windows.
	filePickerNeedsWindow: { extension: true, mobile: false, desktop: false },
	// Adding attachments, by attaching or importing. Off on Firefox, which has no WebRTC in an
	// extension: the desktop link is its only route for file bytes, so an unlinked Firefox would keep
	// the file to itself and every other device's backup would wait on it. useCanAddFiles turns it on
	// once linked. Files already there still list and open. See docs/file-attachments.md.
	addFiles: { chromium: true, firefox: false, android: true, ios: true, desktop: true },
	// Separate "let the device passcode open the biometric gate" toggle. iOS and macOS: the gate
	// is a Keychain access control picked at write time, so both options exist there
	// (.userPresence vs .biometryCurrentSet). Android's Keystore key is biometry-only already -
	// allowing DEVICE_CREDENTIAL needs the key authorized for it at generation (API 30+, minSdk is
	// 24) - and Windows Hello always takes its PIN, so BiometricSection hides the row for it.
	// See docs/auth-and-unlock.md and docs/desktop-biometric-unlock.md.
	biometricPasscodeFallback: {
		chromium: false,
		firefox: false,
		android: false,
		ios: true,
		desktop: true,
	},
	// The "Immediate" auto-lock: lock when the last popup closes (extension) or on backgrounding
	// (mobile). Desktop has no such moment: it lives in the tray, and its panel only works unlocked.
	immediateAutoLock: { extension: true, mobile: true, desktop: false },
	// Separate "lock when the OS screen locks" toggle. Not Firefox: its idle API never reports
	// "locked". Not mobile: it locks on app backgrounding via the auto-lock setting. See issue #6.
	// Desktop also locks when another user takes the screen or the computer slept (autolock.rs).
	lockOnScreenLock: { chromium: true, firefox: false, android: false, ios: false, desktop: true },
	// SIMULTANEOUS multi-vault sync: several vaults each syncing on their own connection at once.
	// Extension only. Mobile is single-active - its sync-manager targets the active vault's namespaced
	// keys, and only the vault you're in syncs. This flag no longer gates any UI (join + per-vault
	// biometric/autofill have landed on mobile); it just describes that capability difference. The
	// remaining mobile Tier 2 is searching all vaults in autofill at once. See docs/multiple-vaults.md.
	// Desktop is single-active like mobile: the spotlight bar and the app both search the
	// one unlocked vault, which is a settled product decision, not a gap.
	perVaultSync: { extension: true, mobile: false, desktop: false },
	// Sync through a mailbox (docs/mailbox-service.md).
	mailboxSync: { extension: true, mobile: true, desktop: true },
	// Bramble's hosted mailbox at mailbox.bramble.sh, with its account (Plan 5c). A server of
	// one's own stays under Advanced.
	mailboxHosted: { extension: true, mobile: true, desktop: true },
	// The hosted mailbox's price and every link to the website's account page. Never on iOS, which
	// shows no price and no purchase path (docs/mailbox-service.md, "Buying from the apps").
	mailboxPurchase: { chromium: true, firefox: true, android: true, ios: false, desktop: true },
	// Subscribing in the app through the App Store, and deleting the account there
	// (docs/mailbox-app-store.md). iOS only: the other apps link to the website for both.
	mailboxAppStore: { chromium: false, firefox: false, android: false, ios: true, desktop: false },
	// Ctrl/Cmd with plus, minus and 0 step Settings' Text size. Desktop only: the extension popup
	// keeps the browser's own zoom, and phones have no keyboard to speak of.
	textSizeKeys: { extension: false, mobile: false, desktop: true },
	// Fetching a site's icon from the site, a setting off by default (docs/entry-icons.md). On where
	// the transport caps a reply's size and time and says where a redirect points.
	iconFetch: { extension: true, mobile: false, desktop: true },
} satisfies Record<string, Capability>;

export type CapabilityKey = keyof typeof CAPABILITIES;

/** Resolve a capability for a build target (`useCan` wraps this with the current platform). */
export function can(cap: CapabilityKey, target: Target): boolean {
	const v = CAPABILITIES[cap];
	if (typeof v === "boolean") return v;
	return "chromium" in v ? v[target] : v[FAMILY[target]];
}
