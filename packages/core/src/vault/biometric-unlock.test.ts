import { describe, expect, it, vi } from "vitest";
import type { BiometricUnlock } from "../adapters/biometric";
import type { CryptoAdapter } from "../adapters/crypto";
import {
	biometricUnlockFlow,
	effectiveAllowPasscode,
	enableBiometricUnlock,
	reconcileBiometricGate,
	StaleBiometricCacheError,
} from "./biometric-unlock";

/** What the native plugins reject with when the OS discarded the cached VEK. */
function invalidated(): Error {
	return Object.assign(new Error("enrolment changed"), { code: "invalidated" });
}

function fakeCrypto(locked = false): CryptoAdapter {
	return {
		lock: vi.fn(async () => {}),
		isLocked: vi.fn(async () => locked),
	} as unknown as CryptoAdapter;
}

function fakeBiometric(over: Partial<BiometricUnlock> = {}): BiometricUnlock {
	return {
		isAvailable: vi.fn(async () => true),
		// iOS-shaped by default: its Keychain write is silent, so reconciles are allowed.
		enableIsSilent: true,
		isEnabled: vi.fn(async () => false),
		enable: vi.fn(async () => {}),
		unlock: vi.fn(async () => {}),
		disable: vi.fn(async () => {}),
		...over,
	};
}

const VID = "vault-1";

describe("enableBiometricUnlock", () => {
	it("gives up on a native call that never comes back, naming the step", async () => {
		// A hung plugin call used to leave the Settings toggle busy forever, which renders as
		// off AND disabled with no error: the one failure mode that looks like nothing happened.
		vi.useFakeTimers();
		try {
			const biometric = fakeBiometric({ enable: () => new Promise<void>(() => {}) });
			const p = enableBiometricUnlock(biometric, VID, true);
			const assertion = expect(p).rejects.toThrow(/Saving the key to this device timed out/);
			await vi.advanceTimersByTimeAsync(11_000);
			await assertion;
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not bound the arming step where it waits on a finger", async () => {
		// Found on an Android device: `enable` raises a BiometricPrompt there, so a bound is a
		// bound on how fast the user reaches the sensor. It reported "timed out" after ten
		// seconds with the prompt still up, waiting.
		vi.useFakeTimers();
		try {
			let settle: (() => void) | undefined;
			const biometric = fakeBiometric({
				enableIsSilent: false,
				enable: () =>
					new Promise<void>((res) => {
						settle = res;
					}),
			});
			let done = false;
			const p = enableBiometricUnlock(biometric, VID, true).then(() => {
				done = true;
			});
			await vi.advanceTimersByTimeAsync(60_000);
			expect(done).toBe(false); // still waiting, not timed out
			settle?.();
			await p;
			expect(done).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("passes the vault and the passcode-fallback choice, which picks the OS gate", async () => {
		const biometric = fakeBiometric();
		await enableBiometricUnlock(biometric, VID, true);
		expect(biometric.enable).toHaveBeenCalledWith(VID, true);
		await enableBiometricUnlock(biometric, VID, false);
		expect(biometric.enable).toHaveBeenLastCalledWith(VID, false);
	});
});

describe("biometricUnlockFlow", () => {
	it("opens the gate then loads entries, with no teardown on success", async () => {
		const crypto = fakeCrypto();
		const biometric = fakeBiometric();
		const loadEntries = vi.fn(async () => {});
		const onStaleCache = vi.fn();
		await biometricUnlockFlow({
			crypto,
			biometric,
			vaultId: VID,
			allowPasscode: false,
			loadEntries,
			onStaleCache,
		});
		expect(biometric.unlock).toHaveBeenCalledWith(VID, false);
		expect(loadEntries).toHaveBeenCalledTimes(1);
		expect(onStaleCache).not.toHaveBeenCalled();
		expect(crypto.lock).not.toHaveBeenCalled();
		expect(biometric.disable).not.toHaveBeenCalled();
	});

	it("tears down (lock + disable + signal) and throws a friendly error on a stale cache", async () => {
		const crypto = fakeCrypto();
		const biometric = fakeBiometric();
		const loadEntries = vi.fn(async () => {
			throw new Error("entries did not decrypt");
		});
		const onStaleCache = vi.fn();
		await expect(
			biometricUnlockFlow({
				crypto,
				biometric,
				vaultId: VID,
				allowPasscode: false,
				loadEntries,
				onStaleCache,
			}),
		).rejects.toThrow(StaleBiometricCacheError);
		// The gate loaded its VEK, then the bad cache was torn down.
		expect(crypto.lock).toHaveBeenCalledTimes(1);
		expect(biometric.disable).toHaveBeenCalledTimes(1);
		// The type is the contract: it is the one biometric failure the unlock screen shows for a
		// prompt the user never asked for, because the button it came from is gone with it.
		expect(onStaleCache).toHaveBeenCalledTimes(1);
	});

	it("keeps the gate when a lock lands while the entries load", async () => {
		// Leaving the app right after Face ID locks the vault under the load. That says nothing
		// about the cached key, and turning the gate off would cost the user a password.
		const crypto = fakeCrypto(true);
		const biometric = fakeBiometric();
		const onStaleCache = vi.fn();
		await expect(
			biometricUnlockFlow({
				crypto,
				biometric,
				vaultId: VID,
				allowPasscode: false,
				loadEntries: vi.fn(async () => {
					throw new Error("vault is locked");
				}),
				onStaleCache,
			}),
		).rejects.toThrow("vault is locked");
		expect(biometric.disable).not.toHaveBeenCalled();
		expect(onStaleCache).not.toHaveBeenCalled();
	});

	it("does not surface a raw decrypt error to the unlock screen", async () => {
		const crypto = fakeCrypto();
		const biometric = fakeBiometric();
		const loadEntries = vi.fn(async () => {
			throw new Error("zod: invalid payload internals");
		});
		await expect(
			biometricUnlockFlow({
				crypto,
				biometric,
				vaultId: VID,
				allowPasscode: false,
				loadEntries,
				onStaleCache: vi.fn(),
			}),
		).rejects.not.toThrow(/zod/i);
	});

	it("retires the gate when the OS invalidated it, and rethrows so the caller can say why", async () => {
		const crypto = fakeCrypto();
		const biometric = fakeBiometric({
			unlock: vi.fn(async () => {
				throw invalidated();
			}),
		});
		const loadEntries = vi.fn(async () => {});
		const onStaleCache = vi.fn();
		await expect(
			biometricUnlockFlow({
				crypto,
				biometric,
				vaultId: VID,
				allowPasscode: false,
				loadEntries,
				onStaleCache,
			}),
		).rejects.toMatchObject({ code: "invalidated" });
		// The cached VEK is unreadable forever, so the toggle goes off with it.
		expect(biometric.disable).toHaveBeenCalledTimes(1);
		expect(onStaleCache).toHaveBeenCalledTimes(1);
		expect(loadEntries).not.toHaveBeenCalled();
	});

	it("leaves the gate alone when the user simply cancelled", async () => {
		const crypto = fakeCrypto();
		const biometric = fakeBiometric({
			unlock: vi.fn(async () => {
				throw Object.assign(new Error("Cancelled"), { code: "cancelled" });
			}),
		});
		const onStaleCache = vi.fn();
		await expect(
			biometricUnlockFlow({
				crypto,
				biometric,
				vaultId: VID,
				allowPasscode: false,
				loadEntries: vi.fn(async () => {}),
				onStaleCache,
			}),
		).rejects.toThrow("Cancelled");
		expect(crypto.lock).not.toHaveBeenCalled();
		expect(biometric.disable).not.toHaveBeenCalled();
		expect(onStaleCache).not.toHaveBeenCalled();
	});
});

describe("reconcileBiometricGate", () => {
	it("arms a session-only gate whose switch is on, though it reports nothing armed", async () => {
		const biometric = fakeBiometric({ enableIsSilent: false });
		await reconcileBiometricGate({
			biometric,
			vaultId: VID,
			allowPasscode: false,
			sessionGate: true,
		});
		expect(biometric.enable).toHaveBeenCalledWith(VID, false);
	});

	it("re-caches the VEK under the gate the setting now asks for", async () => {
		const biometric = fakeBiometric({ isEnabled: vi.fn(async () => true) });
		await reconcileBiometricGate({ biometric, vaultId: VID, allowPasscode: true });
		expect(biometric.enable).toHaveBeenCalledWith(VID, true);
	});

	it("does nothing when the gate isn't set up, so an unlock never arms one by surprise", async () => {
		const biometric = fakeBiometric({ isEnabled: vi.fn(async () => false) });
		await reconcileBiometricGate({ biometric, vaultId: VID, allowPasscode: false });
		expect(biometric.enable).not.toHaveBeenCalled();
	});

	it("does not re-arm where enable prompts, so an unlock costs one touch and not two", async () => {
		// Android regression: enable() authenticates against its Keystore key before it can
		// encrypt, so reconciling after every unlock asked for a second touch - and after a
		// PASSWORD unlock, an "Enable biometric unlock" prompt nobody asked for.
		const biometric = fakeBiometric({
			enableIsSilent: false,
			isEnabled: vi.fn(async () => true),
		});
		await reconcileBiometricGate({ biometric, vaultId: VID, allowPasscode: true });
		expect(biometric.enable).not.toHaveBeenCalled();
		// Not even the probe: there is nothing to reconcile on that gate at all.
		expect(biometric.isEnabled).not.toHaveBeenCalled();
	});

	it("stays silent when the adapter says nothing about prompting, rather than assuming", async () => {
		// The flag is an opt-IN. An adapter that cannot answer - or a platform read that fell back
		// to "web" because the bridge was not injected yet - must cost a skipped reconcile, never
		// a prompt the user did not ask for.
		const biometric = fakeBiometric({
			enableIsSilent: undefined,
			isEnabled: vi.fn(async () => true),
		});
		await reconcileBiometricGate({ biometric, vaultId: VID, allowPasscode: true });
		expect(biometric.enable).not.toHaveBeenCalled();
	});

	it("asks about THIS vault, so unlocking another never arms one it was not given", async () => {
		// The regression: the caller passed React state that still described the vault we had
		// switched away from, and re-arming on that stale `true` created a gate on a vault the
		// user never enabled it for - unlocking B by password gave B a passcode-openable cache.
		const enabledVaults = new Set(["vault-a"]);
		const biometric = fakeBiometric({
			isEnabled: vi.fn(async (id: string) => enabledVaults.has(id)),
		});
		await reconcileBiometricGate({ biometric, vaultId: "vault-b", allowPasscode: true });
		expect(biometric.isEnabled).toHaveBeenCalledWith("vault-b");
		expect(biometric.enable).not.toHaveBeenCalled();
	});
});

describe("effectiveAllowPasscode", () => {
	it("follows the preference when a biometric is enrolled", () => {
		expect(effectiveAllowPasscode(true, false)).toBe(false);
		expect(effectiveAllowPasscode(true, true)).toBe(true);
	});

	// A passcode-only iPhone has no biometry-only access control to build, so asking for one
	// would neither arm nor unlock. The preference doesn't get a say there.
	it("forces the passcode on when nothing is enrolled, whatever the preference says", () => {
		expect(effectiveAllowPasscode(false, false)).toBe(true);
		expect(effectiveAllowPasscode(false, true)).toBe(true);
	});
});
