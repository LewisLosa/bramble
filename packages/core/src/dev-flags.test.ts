import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	BAKED,
	clearOverrides,
	defaultValue,
	flagValue,
	hydrateOverrides,
	OVERRIDABLE,
	setOverride,
	subscribeFlags,
} from "./dev-flags";
import { flags } from "./flags";

// The split between overridable and baked is the point of this module. Getting it wrong either
// makes the panel useless or lets a runtime toggle move a security rule that core-rust compiled in
// from the same file, leaving TS and Rust disagreeing about it.

beforeEach(() => {
	clearOverrides();
});

describe("what may be overridden", () => {
	it("excludes every flag the Rust core also compiles in", () => {
		for (const baked of BAKED) {
			expect(OVERRIDABLE).not.toContain(baked);
		}
	});

	// Identities ship dark until the guard release has reached every target (docs/identities.md).
	it("lets identity entries be switched on for testing, and builds them off", () => {
		expect(flags.identityEntries).toBe(false);
		expect(OVERRIDABLE).toContain("identityEntries");
		setOverride("identityEntries", true);
		expect(flagValue("identityEntries")).toBe(true);
	});

	it("falls back to the built value when nothing is overridden", () => {
		expect(flagValue("rotateVaultSecret")).toBe(flags.rotateVaultSecret);
	});

	it("takes the override once set, and gives it back on reset", () => {
		setOverride("rotateVaultSecret", !flags.rotateVaultSecret);
		expect(flagValue("rotateVaultSecret")).toBe(!flags.rotateVaultSecret);

		clearOverrides();
		expect(flagValue("rotateVaultSecret")).toBe(flags.rotateVaultSecret);
	});

	it("tells subscribers, so a gated screen re-renders instead of staying hidden", () => {
		let calls = 0;
		const off = subscribeFlags(() => calls++);
		setOverride("rotateVaultSecret", true);
		expect(calls).toBe(1);
		off();
		setOverride("rotateVaultSecret", false);
		expect(calls).toBe(1);
	});
});

describe("hydrating stored overrides", () => {
	it("ignores keys that are no longer overridable", () => {
		// A gate made permanent should not be resurrected by a value left in storage from before.
		hydrateOverrides({ rosterRequireAdmission: true, somethingRemoved: true });
		expect(flagValue("rotateVaultSecret")).toBe(flags.rotateVaultSecret);
	});

	it("ignores non-boolean values rather than coercing them", () => {
		hydrateOverrides({ rotateVaultSecret: "yes" });
		expect(flagValue("rotateVaultSecret")).toBe(flags.rotateVaultSecret);
	});

	it("survives junk", () => {
		hydrateOverrides(null);
		hydrateOverrides("nonsense");
		expect(flagValue("rotateVaultSecret")).toBe(flags.rotateVaultSecret);
	});
});

describe("development builds", () => {
	afterEach(() => vi.unstubAllEnvs());

	it("start with every overridable flag on, and the panel can still turn one off", () => {
		vi.stubEnv("MODE", "development");
		for (const name of OVERRIDABLE) expect(flagValue(name), name).toBe(true);
		expect(defaultValue("identityEntries")).toBe(true);
		setOverride("identityEntries", false);
		expect(flagValue("identityEntries")).toBe(false);
	});

	it("leave release builds and tests on flags.json", () => {
		for (const mode of ["production", "test"]) {
			vi.stubEnv("MODE", mode);
			for (const name of OVERRIDABLE) expect(flagValue(name), `${mode} ${name}`).toBe(flags[name]);
		}
	});
});
