import { describe, expect, it } from "vitest";
import { columns, padEnd } from "./columns";

describe("columns", () => {
	it("counts the cells a terminal draws", () => {
		expect(columns("Username")).toBe(8);
		// Hangul takes two cells a syllable.
		expect(columns("사용자 이름")).toBe(11);
		// Bengali's vowel signs sit on the consonant before them.
		expect(columns("নাম")).toBe(2);
		expect(columns("Zoë")).toBe(3);
		expect(columns("é")).toBe(1);
	});

	it("pads to a width in cells", () => {
		expect(padEnd("이름", 6)).toBe("이름  ");
		expect(padEnd("Name", 6)).toBe("Name  ");
		expect(padEnd("toolong", 3)).toBe("toolong");
	});
});
