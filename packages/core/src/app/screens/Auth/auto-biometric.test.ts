import { describe, expect, it } from "vitest";
import { StaleBiometricCacheError } from "../../../vault/biometric-unlock";
import {
	type AutoPromptState,
	biometricFailure,
	fingerprintOutcome,
	platformKeyAutoOffered,
	shouldAutoPromptBiometric,
} from "./auto-biometric";

// Everything lined up for the prompt to fire; each case negates one thing.
const READY: AutoPromptState = {
	enabled: true,
	offered: true,
	lockedByUser: false,
	requested: false,
	visible: true,
	appActive: true,
	attempted: false,
};

const not = (over: Partial<AutoPromptState>) => shouldAutoPromptBiometric({ ...READY, ...over });

describe("shouldAutoPromptBiometric", () => {
	it("fires when the user opted in and the gate is on screen", () => {
		expect(shouldAutoPromptBiometric(READY)).toBe(true);
	});

	it("stays quiet until the user opts in", () => {
		expect(not({ enabled: false })).toBe(false);
	});

	it("stays quiet when the gate isn't offered (no cache, or biometry turned off in Settings)", () => {
		expect(not({ offered: false })).toBe(false);
	});

	// Otherwise tapping Lock would re-open the vault the moment you looked at the phone.
	it("honors an explicit Lock", () => {
		expect(not({ lockedByUser: true })).toBe(false);
	});

	// The user ran ssh: that asks for the unlock, so the Lock button's "not now" is over.
	it("fires for a terminal's request even after an explicit Lock", () => {
		expect(not({ lockedByUser: true, requested: true })).toBe(true);
	});

	it("still needs the opt-in, the gate, and a first try for a terminal's request", () => {
		expect(not({ requested: true, enabled: false })).toBe(false);
		expect(not({ requested: true, offered: false })).toBe(false);
		expect(not({ requested: true, attempted: true })).toBe(false);
		expect(not({ requested: true, visible: false })).toBe(false);
	});

	// Auto-lock fires as the app backgrounds, so the screen mounts hidden.
	it("waits for the screen to be on screen", () => {
		expect(not({ visible: false })).toBe(false);
	});

	// The gate iOS actually enforces: it refuses to present one until the app is active, which
	// lands over a second after the webview starts painting.
	it("waits for the OS to call the app active", () => {
		expect(not({ appActive: false })).toBe(false);
	});

	// On desktop "active" is the window having focus, so an auto-lock behind other apps doesn't
	// put the prompt up over them (#382). A terminal's request is asked for wherever the user is,
	// and Windows may refuse the window focus when the request brings it forward.
	it("fires for a terminal's request in a window without focus", () => {
		expect(not({ appActive: false, requested: true })).toBe(true);
	});

	it("does not fire twice", () => {
		expect(not({ attempted: true })).toBe(false);
	});
});

describe("platformKeyAutoOffered", () => {
	const OFFERED: Parameters<typeof platformKeyAutoOffered>[0] = {
		keyAvailable: true,
		keyKinds: ["securityKey", "platform"],
		mustHandOff: false,
		deviceGateOffered: false,
	};
	const offered = (over: Partial<typeof OFFERED>) =>
		platformKeyAutoOffered({ ...OFFERED, ...over });

	it("offers Touch ID or Windows Hello registered on this device", () => {
		expect(platformKeyAutoOffered(OFFERED)).toBe(true);
	});

	// Its prompt asks for hardware that may not be plugged in.
	it("never offers a security key, or a key registered elsewhere (no local kind)", () => {
		expect(offered({ keyKinds: ["securityKey"] })).toBe(false);
		expect(offered({ keyKinds: [undefined] })).toBe(false);
	});

	// Firefox: the ceremony moves to its own window, which would open with every popup.
	it("stays quiet where the ceremony needs its own window", () => {
		expect(offered({ mustHandOff: true })).toBe(false);
	});

	it("leaves the field to the device gate where there is one, and needs a usable key", () => {
		expect(offered({ deviceGateOffered: true })).toBe(false);
		expect(offered({ keyAvailable: false })).toBe(false);
	});
});

describe("biometricFailure", () => {
	const coded = (code: string) =>
		Object.assign(new Error(`Authentication failed (${code})`), { code });

	// Dismissing the sheet, or a Mac's "Use Password…", printed "Authentication failed (-2)" on the
	// desktop, and the plugin's raw "Cancelled" on a phone.
	it("puts nothing on screen for a cancel, asked for or not", () => {
		expect(biometricFailure(coded("cancelled"), false)).toBe("quiet");
		expect(biometricFailure(coded("cancelled"), true)).toBe("quiet");
	});

	it("says why the gate went, even unasked", () => {
		expect(biometricFailure(coded("invalidated"), false)).toBe("invalidated");
		expect(biometricFailure(coded("invalidated"), true)).toBe("invalidated");
	});

	it("names the way out of a lockout only when the user pressed the button", () => {
		expect(biometricFailure(coded("lockout"), false)).toBe("lockout");
		expect(biometricFailure(coded("lockout"), true)).toBe("quiet");
	});

	it("asks again only for a prompt the OS pulled before anyone answered", () => {
		expect(biometricFailure(coded("interrupted"), true)).toBe("retry");
		expect(biometricFailure(coded("failed"), true)).toBe("quiet");
	});

	it("shows anything else the user asked for, and a stale cache always", () => {
		expect(biometricFailure(coded("failed"), false)).toBe("message");
		expect(biometricFailure(new StaleBiometricCacheError("out of date"), true)).toBe("message");
	});
});

describe("fingerprintOutcome", () => {
	const coded = (code: string) => Object.assign(new Error(code), { code });

	it("listens again after an unknown finger or a busy reader", () => {
		expect(fingerprintOutcome(coded("no-match"))).toBe("again");
		expect(fingerprintOutcome(coded("interrupted"))).toBe("busy");
	});

	it("says so after the third miss, and stops quietly on anything else", () => {
		expect(fingerprintOutcome(coded("lockout"))).toBe("lockout");
		expect(fingerprintOutcome(coded("cancelled"))).toBe("stop");
		expect(fingerprintOutcome(coded("invalidated"))).toBe("stop");
		expect(fingerprintOutcome(coded("failed"))).toBe("stop");
	});
});
