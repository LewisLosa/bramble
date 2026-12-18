import { describe, expect, it } from "vitest";
import { cliIntl } from "./intl";

// Node has the real Intl, with CLDR's rules: the stand-in must pick the same form for every count.
const COUNTS = [0, 1, 2, 3, 5, 11, 21, 100, 101, 1000, 1_000_000, 2_000_000, 1.5, 0.5, 2.25];

describe("the Intl stand-in", () => {
	for (const locale of ["en", "de", "es", "fr", "pt-BR", "it", "ko", "bn"]) {
		it(`picks CLDR's plural form in ${locale}`, () => {
			const real = new Intl.PluralRules(locale);
			const ours = new cliIntl.PluralRules(locale);
			for (const n of COUNTS) expect(ours.select(n), `${locale} ${n}`).toBe(real.select(n));
		});
	}

	it("formats a count as its digits", () => {
		expect(new cliIntl.NumberFormat().format(12)).toBe("12");
	});
});
