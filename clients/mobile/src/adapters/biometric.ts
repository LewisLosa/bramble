import { Capacitor, registerPlugin } from "@capacitor/core";
import type { BiometricUnlock, BiometryType } from "@core/index";
import { loadingKey } from "../native-crypto";
import { markUnlocked } from "./vault-session";

// The native local plugin (ios/App/App/BiometricVault.swift, android .../BiometricVaultPlugin.java)
// that holds the VEK behind an OS-enforced gate: iOS a Keychain item whose access control is
// picked per call from `allowPasscode` (.userPresence = biometry OR device passcode,
// .biometryCurrentSet = biometry only, dropped when the enrolled set changes); Android a Keystore
// AES key created setUserAuthenticationRequired + setInvalidatedByBiometricEnrollment, which is
// biometry-only regardless and so ignores the flag.
// The OS itself prompts on unlock; we never run the Argon2 KDF here.
// `enable` reads the VEK from the native crypto session and `unlock` loads it there, so the key
// never reaches this WebView.
// Each vault's VEK is a distinct native item, keyed by `vaultId` (the item's Keychain account /
// Keystore alias includes it), so enabling biometric on one vault can't overwrite another's.
interface BiometricVaultPlugin {
	isAvailable(): Promise<{
		available: boolean;
		biometryType?: string;
		biometryEnrolled?: boolean;
	}>;
	hasSecret(options: { vaultId: string }): Promise<{ value: boolean }>;
	enable(options: { vaultId: string; allowPasscode: boolean }): Promise<void>;
	unlock(options: { vaultId: string; reason: string; allowPasscode: boolean }): Promise<void>;
	deleteSecret(options: { vaultId: string }): Promise<void>;
}

const Native = registerPlugin<BiometricVaultPlugin>("BiometricVault");

// Maps the native plugin to the core BiometricUnlock capability. The availability and
// enabled probes swallow errors (e.g. the browser dev build, where the native plugin
// is absent) so the UI simply hides the feature instead of throwing.
export const mobileBiometric: BiometricUnlock = {
	// A getter, not a value: getPlatform() reads the injected bridge and answers "web" until it
	// is there, so freezing this at module load could bake in the wrong answer. Read it when it
	// is asked for instead. Only iOS is silent - its Keychain write raises no prompt, while
	// Android's Keystore key must be authenticated against before it can encrypt.
	get enableIsSilent() {
		return Capacitor.getPlatform() === "ios";
	},
	async isAvailable() {
		try {
			return (await Native.isAvailable()).available;
		} catch {
			return false;
		}
	},
	async biometryType(): Promise<BiometryType> {
		try {
			const t = (await Native.isAvailable()).biometryType;
			return t === "faceId" || t === "touchId" || t === "opticId" || t === "passcode"
				? t
				: "biometric";
		} catch {
			return "biometric";
		}
	},
	async biometryEnrolled() {
		try {
			// Android predates the field; there, availability already means an enrolled biometric.
			const r = await Native.isAvailable();
			return r.biometryEnrolled ?? r.available;
		} catch {
			return false;
		}
	},
	async isEnabled(vaultId) {
		try {
			return (await Native.hasSecret({ vaultId })).value;
		} catch {
			return false;
		}
	},
	async enable(vaultId, allowPasscode) {
		await Native.enable({ vaultId, allowPasscode });
	},
	async unlock(vaultId, allowPasscode) {
		await loadingKey(() => Native.unlock({ vaultId, reason: "Unlock your vault", allowPasscode }));
		// The key is loaded now, which unlockWithVek would otherwise have reported (./crypto.ts).
		markUnlocked();
	},
	async disable(vaultId) {
		await Native.deleteSecret({ vaultId });
	},
};
