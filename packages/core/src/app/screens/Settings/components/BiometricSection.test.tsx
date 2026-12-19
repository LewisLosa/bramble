/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../../../context/PlatformContext";
import { ReauthFailedError, type VaultReauth } from "../../../../vault/reauth";
import { BiometricSection } from "./BiometricSection";

// The passcode-fallback row decides which OS gate holds this device's cached VEK, and the gate
// is baked in when the VEK is written. So the row is not just a stored boolean: flipping it has
// to re-arm, and a re-arm that fails must not leave the setting claiming something the Keychain
// item does not do. These are the states that are easy to get wrong and invisible until a device.

const h = vi.hoisted(() => ({
	biometricSupported: true,
	biometricAvailable: true,
	biometricEnabled: true,
	biometryType: "faceId" as string,
	biometryEnrolled: true,
	sessionOnly: false,
	passcodeFallback: false,
	sessionGate: false,
	/** Arguments enableBiometric was called with, in order. */
	enabled: [] as boolean[],
	/** The proof each of those calls carried. */
	auths: [] as (VaultReauth | undefined)[],
	/** The master password the vault takes. */
	master: "my-master",
	enableThrows: null as string | null,
	/** Pref writes, in order, so a revert is distinguishable from never having written. */
	writes: [] as [string, unknown][],
}));

vi.mock("../../../hooks/useWebauthnHandoff", () => ({
	useWebauthnHandoff: () => ({ mustHandOff: false, handOff: () => {}, openWindow: () => {} }),
}));
vi.mock("../../../../hooks/useVault", () => ({
	useVault: () => ({
		biometricSupported: h.biometricSupported,
		biometricAvailable: h.biometricAvailable,
		biometricEnabled: h.biometricEnabled,
		biometryType: h.biometryType,
		biometryEnrolled: h.biometryEnrolled,
		biometricSessionOnly: h.sessionOnly,
		hasPasswordSlot: true,
		hasRecoveryCode: true,
		unlockedWithRecoveryCode: false,
		enableBiometric: async (allowPasscode: boolean, auth?: VaultReauth) => {
			h.enabled.push(allowPasscode);
			h.auths.push(auth);
			if (auth && "password" in auth && auth.password !== h.master) {
				throw new ReauthFailedError("Incorrect master password");
			}
			if (h.enableThrows) throw new Error(h.enableThrows);
		},
		disableBiometric: async () => {},
		refreshBiometric: async () => {},
	}),
}));

vi.mock("../../../../hooks/usePrefs", () => ({
	usePrefs: () => ({
		prefs: {
			biometricPasscodeFallback: h.passcodeFallback,
			biometricSessionGate: h.sessionGate,
			biometricAutoPrompt: false,
		},
		update: async (key: string, value: unknown) => {
			h.writes.push([key, value]);
			if (key === "biometricPasscodeFallback") h.passcodeFallback = value as boolean;
			if (key === "biometricSessionGate") h.sessionGate = value as boolean;
		},
	}),
}));

function mount(target = "ios") {
	return render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={{ target } as unknown as Platform}>
				<BiometricSection />
			</PlatformProvider>
		</I18nProvider>,
	);
}

const passcodeToggle = () =>
	screen.getByLabelText(/toggle passcode fallback/i) as HTMLButtonElement;

/** Type the master password into the confirmation that turning it on asks for, and confirm. */
function confirmWith(password: string) {
	fireEvent.change(screen.getByLabelText("Master password"), { target: { value: password } });
	fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
}

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

beforeEach(() => {
	h.biometricSupported = true;
	h.biometricAvailable = true;
	h.biometricEnabled = true;
	h.biometryType = "faceId";
	h.biometryEnrolled = true;
	h.sessionOnly = false;
	h.passcodeFallback = false;
	h.sessionGate = false;
	h.enabled = [];
	h.auths = [];
	h.enableThrows = null;
	h.writes = [];
});

afterEach(cleanup);

describe("BiometricSection where the OS doesn't name its biometric", () => {
	// Android can't tell face from fingerprint, so it reports "biometric". Its copy mustn't borrow
	// Apple's name for it.
	beforeEach(() => {
		h.biometryType = "biometric";
	});

	it("says fingerprint or face, never Face ID", () => {
		mount("android");
		expect(screen.getByText("Unlock your vault using your fingerprint or face")).toBeTruthy();
		expect(
			screen.getByText("Ask for your fingerprint or face as soon as the unlock screen appears."),
		).toBeTruthy();
		expect(document.body.textContent).not.toMatch(/Face ID/);
	});

	it("asks for one to be set up when the phone has none", () => {
		h.biometricAvailable = false;
		mount("android");
		expect(
			screen.getByText("Set up fingerprint or face unlock on this device to use this."),
		).toBeTruthy();
		expect(document.body.textContent).not.toMatch(/Face ID/);
	});

	it("says so where a passcode can't stand in for it", () => {
		mount("desktop");
		expect(
			screen.getByText(
				"Only your fingerprint or face can unlock. Adding or removing one turns this off.",
			),
		).toBeTruthy();
	});
});

describe("BiometricSection passcode fallback", () => {
	it("is not offered on Android", () => {
		// Android's Keystore key is biometry-only already and cannot be told to accept the
		// device credential without being regenerated, so there is no choice to offer there.
		mount("android");
		expect(screen.queryByLabelText(/toggle passcode fallback/i)).toBeNull();
	});

	it("is offered for Touch ID on a Mac, whose keychain gate has the same two options", () => {
		h.biometryType = "touchId";
		mount("desktop");
		expect(passcodeToggle().getAttribute("aria-pressed")).toBe("false");
	});

	it("is offered for an Apple Watch on a Mac without Touch ID, with no fingers to mention", () => {
		h.biometryType = "appleWatch";
		mount("desktop");
		expect(passcodeToggle().getAttribute("aria-pressed")).toBe("false");
		expect(screen.getByLabelText(/^apple watch$/i)).toBeTruthy();
		expect(screen.getByText("Only your Apple Watch can unlock.")).toBeTruthy();
	});

	it("names both where Touch ID and a watch can answer", () => {
		h.biometryType = "touchIdOrWatch";
		mount("desktop");
		expect(screen.getByLabelText(/^touch id or apple watch$/i)).toBeTruthy();
		expect(screen.getByText(/only touch id or apple watch can unlock/i)).toBeTruthy();
	});

	it("is not offered for Windows Hello, which always takes its PIN", () => {
		h.biometryType = "windowsHello";
		mount("desktop");
		expect(screen.queryByLabelText(/toggle passcode fallback/i)).toBeNull();
		expect(screen.getByLabelText(/windows hello/i)).toBeTruthy();
	});

	it("shows on iOS, off by default, so Face ID means Face ID", () => {
		mount();
		expect(passcodeToggle().getAttribute("aria-pressed")).toBe("false");
		expect(screen.getByText(/only face id can unlock/i)).toBeTruthy();
	});

	it("is absent while biometric unlock itself is off", () => {
		// One gate, one switch. Shown-but-disabled read as a second setting contradicting the
		// first, which is exactly how it looked on device: "Device passcode off" above
		// "Allow passcode fallback on".
		h.biometricEnabled = false;
		mount();
		expect(screen.queryByLabelText(/toggle passcode fallback/i)).toBeNull();
	});

	it("is absent when nothing is enrolled, since the passcode is then the gate itself", () => {
		// A passcode-only iPhone has no biometry to fall back FROM, so there is no choice to
		// present. The row above already says "Device passcode"; a fallback switch beside it
		// only invites the reading that the two disagree.
		h.biometryEnrolled = false;
		h.biometryType = "passcode";
		mount();
		expect(screen.queryByLabelText(/toggle passcode fallback/i)).toBeNull();
		// The top row carries the whole story on such a device.
		expect(screen.getByLabelText(/device passcode/i)).toBeTruthy();
	});

	it("re-arms the cached VEK when flipped, since the gate is fixed at write time", async () => {
		mount();
		fireEvent.click(passcodeToggle());
		confirmWith("my-master");
		await waitFor(() => expect(h.enabled).toEqual([true]));
		expect(h.writes).toEqual([["biometricPasscodeFallback", true]]);
	});

	it("puts the setting back if the re-arm fails, rather than misreport the gate", async () => {
		// The Keychain item still carries the old access control, so the row must not claim
		// otherwise: what it says is the only thing telling the user what opens their vault.
		h.enableThrows = "keychain store failed";
		mount();
		fireEvent.click(passcodeToggle());
		confirmWith("my-master");
		await waitFor(() => expect(screen.getByText(/keychain store failed/i)).toBeTruthy());
		expect(h.writes).toEqual([
			["biometricPasscodeFallback", true],
			["biometricPasscodeFallback", false],
		]);
	});

	it("arms the main toggle with the gate the setting asks for", async () => {
		// Turning biometric unlock ON has to honour the fallback setting too, or the first
		// enrolment would always land on the permissive gate.
		h.biometricEnabled = false;
		h.passcodeFallback = true;
		mount();
		fireEvent.click(screen.getByLabelText("Face ID"));
		confirmWith("my-master");
		await waitFor(() => expect(h.enabled).toEqual([true]));
	});
});

// The gate is a new way in, opened by whatever unlocks the phone or computer: someone who knows a
// passcode must not turn it on from a vault left unlocked.
describe("BiometricSection asks who is there before letting more in", () => {
	it("asks for the master password before turning it on, and turns it on with it", async () => {
		h.biometricEnabled = false;
		mount();
		fireEvent.click(screen.getByLabelText("Face ID"));
		expect(h.enabled).toEqual([]);
		expect(screen.getByText("Confirm it's you to turn this on.")).toBeTruthy();
		confirmWith("my-master");
		await waitFor(() => expect(h.auths).toEqual([{ password: "my-master" }]));
	});

	it("says a wrong one under its field and stays off", async () => {
		h.biometricEnabled = false;
		mount();
		fireEvent.click(screen.getByLabelText("Face ID"));
		confirmWith("guess");
		expect(await screen.findByText("Incorrect master password")).toBeTruthy();
		expect(screen.getByLabelText("Master password").getAttribute("aria-invalid")).toBe("true");
	});

	it("turns nothing on when cancelled", () => {
		h.biometricEnabled = false;
		mount();
		fireEvent.click(screen.getByLabelText("Face ID"));
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(screen.queryByLabelText("Master password")).toBeNull();
		expect(h.enabled).toEqual([]);
	});

	it("asks before letting the passcode in, and puts the setting back on a wrong password", async () => {
		mount();
		fireEvent.click(passcodeToggle());
		expect(screen.getByText("Confirm it's you to let your passcode unlock too.")).toBeTruthy();
		expect(h.writes).toEqual([]);
		confirmWith("guess");
		expect(await screen.findByText("Incorrect master password")).toBeTruthy();
		expect(h.writes).toEqual([
			["biometricPasscodeFallback", true],
			["biometricPasscodeFallback", false],
		]);
	});

	it("doesn't ask to shut the passcode back out", async () => {
		h.passcodeFallback = true;
		mount();
		fireEvent.click(passcodeToggle());
		await waitFor(() => expect(h.enabled).toEqual([false]));
		expect(h.auths).toEqual([undefined]);
		expect(screen.queryByLabelText("Master password")).toBeNull();
	});
});

// fprintd holds the key only in memory: nothing is cached until an idle lock, so the switch
// cannot follow the gate.
describe("BiometricSection with a session-only gate", () => {
	beforeEach(() => {
		h.sessionOnly = true;
		h.biometryType = "fingerprint";
		h.biometricEnabled = false;
	});

	it("shows the stored switch, with no passcode row, and says the key stays in memory", () => {
		h.sessionGate = true;
		mount("desktop");
		expect(screen.getByLabelText("Fingerprint").getAttribute("aria-pressed")).toBe("true");
		expect(screen.queryByLabelText(/toggle passcode fallback/i)).toBeNull();
		expect(screen.getByText(/key stays in memory/i)).toBeTruthy();
		expect(screen.queryByLabelText(/toggle unlock on open/i)).toBeNull();
	});

	it("asks for a fingerprint when the reader has none enrolled", () => {
		h.biometricAvailable = false;
		mount("desktop");
		expect(screen.getByText("Set up a fingerprint on this device to use this.")).toBeTruthy();
	});

	it("stores the switch once the master password arms it", async () => {
		mount("desktop");
		fireEvent.click(screen.getByLabelText("Fingerprint"));
		confirmWith("my-master");
		await waitFor(() => expect(h.writes).toEqual([["biometricSessionGate", true]]));
		expect(h.enabled).toEqual([false]);
	});

	it("leaves the switch off on a wrong password", async () => {
		mount("desktop");
		fireEvent.click(screen.getByLabelText("Fingerprint"));
		confirmWith("guess");
		expect(await screen.findByText("Incorrect master password")).toBeTruthy();
		expect(h.writes).toEqual([]);
	});

	it("clears the switch when turned off", async () => {
		h.sessionGate = true;
		mount("desktop");
		fireEvent.click(screen.getByLabelText("Fingerprint"));
		await waitFor(() => expect(h.writes).toEqual([["biometricSessionGate", false]]));
	});
});
