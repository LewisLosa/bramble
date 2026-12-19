// When the unlock screen may present the biometric gate on its own (issue #43), and what it shows
// when the gate fails, kept off the component so the rules are unit-testable. See
// docs/auth-and-unlock.md.

import {
	isBiometricCancel,
	isBiometricInterrupted,
	isBiometricInvalidated,
	isBiometricLockout,
	isBiometricNoMatch,
} from "../../../adapters/biometric";
import { StaleBiometricCacheError } from "../../../vault/biometric-unlock";

export interface AutoPromptState {
	/** The user opted in (prefs.biometricAutoPrompt). Off by default. */
	enabled: boolean;
	/** The gate is set up for this vault and usable now (the manual button is showing). */
	offered: boolean;
	/** The last lock was the Lock button, not an auto-lock. */
	lockedByUser: boolean;
	/** A terminal is waiting on this unlock (an SSH agent request). Running ssh asks for the
	 * unlock as plainly as opening the app does, so it outweighs a Lock-button lock. */
	requested: boolean;
	/** The screen is on screen, as far as document visibility knows. */
	visible: boolean;
	/** The OS reports the app foreground-active (mobile), or its window has focus (desktop). */
	appActive: boolean;
	/** This screen already fired its one shot. */
	attempted: boolean;
}

/**
 * Three gates for "not while off screen", because painting is not the same as being able to
 * present system UI. Auto-lock fires as the app leaves the foreground, so this screen routinely
 * mounts backgrounded. `visible` is the cheap check; the caller also waits on a frame, which a
 * hidden document cannot produce; and `appActive` is the OS's own answer, which on iOS arrives
 * more than a second after the webview starts painting. On desktop it is the window's focus: a
 * window behind other apps still paints, and its prompt came up over them (#382). A terminal's
 * request doesn't wait for focus, which Windows may refuse the window it brings forward.
 */
export function shouldAutoPromptBiometric(state: AutoPromptState): boolean {
	if (!state.enabled || !state.offered) return false;
	if ((state.lockedByUser && !state.requested) || state.attempted) return false;
	return state.visible && (state.appActive || state.requested);
}

/**
 * Whether the browser's Touch ID / Windows Hello passkey is a gate the screen may present on its
 * own (#180). Only a platform key registered on this device: a security key's prompt asks for
 * hardware that may not be plugged in. Never where the ceremony needs its own window (Firefox),
 * which would open one with every popup, nor where a device gate (mobile) is offered instead.
 */
export function platformKeyAutoOffered(state: {
	keyAvailable: boolean;
	keyKinds: readonly (string | undefined)[];
	mustHandOff: boolean;
	deviceGateOffered: boolean;
}): boolean {
	return (
		state.keyAvailable &&
		state.keyKinds.includes("platform") &&
		!state.mustHandOff &&
		!state.deviceGateOffered
	);
}

/** What the fprintd listener does after a scan that did not open the vault: listen again after
 * a finger it did not know or a reader that was still busy, say so after the third miss, and
 * otherwise stop until the window has focus again. */
export type FingerprintOutcome = "again" | "busy" | "lockout" | "stop";

export function fingerprintOutcome(error: unknown): FingerprintOutcome {
	if (isBiometricNoMatch(error)) return "again";
	if (isBiometricLockout(error)) return "lockout";
	if (isBiometricInterrupted(error)) return "busy";
	return "stop";
}

/** What a failed biometric unlock puts on screen: one of the two sentences the screen words
 * itself, the error's own message, nothing, or another try. */
export type BiometricFailure = "invalidated" | "lockout" | "message" | "quiet" | "retry";

export function biometricFailure(error: unknown, auto: boolean): BiometricFailure {
	// The gate itself is gone (the enrolled set changed under it), so the button is gone with
	// it: say so even when nobody asked, like a stale cache.
	if (isBiometricInvalidated(error)) return "invalidated";
	// ...WithBiometrics has no passcode route out of a lockout, so name the way out.
	if (isBiometricLockout(error)) return auto ? "quiet" : "lockout";
	// An answer, not a fault: the sheet dismissed, or its "Use Password…" pressed, with the
	// password form right there.
	if (isBiometricCancel(error)) return "quiet";
	if (!auto || error instanceof StaleBiometricCacheError) return "message";
	// Nothing the user asked for should leave an error on screen; they still have the button,
	// which reports properly. A gate that never opened is worth asking again: iOS pulls the
	// prompt for a beat after the app returns to the foreground.
	//
	// ONLY that one code. This used to retry on anything that was not a cancel, which meant a
	// broken gate was asked four times in a row: on Android a cache that cannot be decrypted
	// still passes the fingerprint check, so each attempt put the prompt up, took a touch, and
	// failed the same way.
	return isBiometricInterrupted(error) ? "retry" : "quiet";
}
