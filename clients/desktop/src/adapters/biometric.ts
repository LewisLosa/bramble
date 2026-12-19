import type { BiometricUnlock, BiometryType } from "@core/index";
import { invoke } from "@tauri-apps/api/core";
import { markUnlocked } from "./vault-session";

// Touch ID or Apple Watch, and Windows Hello, from src-tauri/src/biometric.rs. The gate holds the key
// natively: arming reads the VEK from the Rust crypto session and unlocking installs it there, so
// nothing here ever sees the key. Rejections are `{ code, message }`, which the core's
// isBiometricCancel and friends read. See docs/desktop-biometric-unlock.md.

interface Status {
	available: boolean;
	biometryType: string;
	biometryEnrolled: boolean;
}

const NONE: Status = { available: false, biometryType: "", biometryEnrolled: false };

const NAMED: readonly string[] = [
	"touchId",
	"appleWatch",
	"touchIdOrWatch",
	"windowsHello",
	"fingerprint",
] satisfies BiometryType[];

// Swallowed like mobile's probes: a build that can't reach the gate hides the feature.
const status = () => invoke<Status>("biometric_status").catch(() => NONE);

/** Tauri rejects with the command's plain `{ code, message }`. As an Error, like a Capacitor
 * rejection, the unlock screen can print its message, and the core still reads its code. */
const call = (cmd: string, args: Record<string, unknown>) =>
	invoke<void>(cmd, args).catch((e: unknown) => {
		throw typeof e === "object" && e !== null && "message" in e
			? Object.assign(new Error(String(e.message)), e)
			: e;
	});

export const desktopBiometric: BiometricUnlock = {
	// Re-arming prompts on both: macOS guards deleting the old Touch ID item with Touch ID (its own
	// "needs to authenticate" sheet, which appeared right after every unlock while this was true),
	// and Windows Hello signs to derive its key. So the core never re-arms behind the user's back;
	// a passcode-fallback change re-arms from Settings, where the prompt is expected.
	enableIsSilent: false,
	async isAvailable() {
		return (await status()).available;
	},
	async biometryType(): Promise<BiometryType> {
		const t = (await status()).biometryType;
		return NAMED.includes(t) ? (t as BiometryType) : "biometric";
	},
	async biometryEnrolled() {
		return (await status()).biometryEnrolled;
	},
	// fprintd (Linux) answers match or no match and holds no key.
	async sessionOnly() {
		return (await status()).biometryType === "fingerprint";
	},
	isEnabled: (vaultId) => invoke<boolean>("biometric_is_enabled", { vaultId }).catch(() => false),
	enable: (vaultId, allowPasscode) => call("biometric_enable", { vaultId, allowPasscode }),
	async unlock(vaultId, allowPasscode) {
		await call("biometric_unlock", { vaultId, allowPasscode });
		// The key is loaded now, which unlockWithVek would otherwise have reported (./crypto.ts).
		markUnlocked();
	},
	disable: (vaultId) => call("biometric_disable", { vaultId }),
};
