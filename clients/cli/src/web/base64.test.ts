import { describe, expect, it } from "vitest";
import { atob, btoa } from "./base64";

describe("atob and btoa", () => {
	it("round-trip Latin-1 with padding", () => {
		for (const s of ["", "f", "fo", "foo", "foob", "ÿ\u0000a"]) expect(atob(btoa(s))).toBe(s);
		expect(btoa("foob")).toBe("Zm9vYg==");
		expect(atob(" Zm9v\nYg== ")).toBe("foob");
	});

	it("refuse what they can't represent", () => {
		expect(() => btoa("✓")).toThrow();
		expect(() => atob("Zm9vY")).toThrow();
		expect(() => atob("Zm9v!")).toThrow();
	});
});
