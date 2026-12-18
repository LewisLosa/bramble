// The two pieces of Intl that Lingui's runtime calls, for QuickJS, which has no Intl: plural rules
// (which form of a message a count takes) and number formatting (the count in it). Only installed
// where Intl is missing. See docs/cli.md, "Localization".

type Category = "zero" | "one" | "two" | "few" | "many" | "other";

/** CLDR's operands: the integer digits and how many fraction digits are shown. */
function operands(n: number): { i: number; v: number } {
	const [whole = "0", fraction = ""] = String(Math.abs(n)).split(".");
	return { i: Number(whole), v: fraction.length };
}

/** A million, exactly: "many" in the Romance languages (CLDR 42 on). */
const million = (i: number, v: number) => v === 0 && i !== 0 && i % 1_000_000 === 0;

/** CLDR's cardinal rules for the languages the apps ship (core's `locales`); others read as English. */
function cardinal(language: string, n: number): Category {
	const { i, v } = operands(n);
	switch (language) {
		case "ko":
			return "other";
		case "bn":
			return i === 0 || n === 1 ? "one" : "other";
		case "fr":
		case "pt":
			if (i === 0 || i === 1) return "one";
			return million(i, v) ? "many" : "other";
		case "es":
			if (n === 1) return "one";
			return million(i, v) ? "many" : "other";
		case "it":
			if (i === 1 && v === 0) return "one";
			return million(i, v) ? "many" : "other";
		default:
			return i === 1 && v === 0 ? "one" : "other";
	}
}

function language(locales: string | readonly string[] | undefined): string {
	const first = (typeof locales === "string" ? locales : locales?.[0]) ?? "en";
	return first.toLowerCase().split("-")[0] ?? "en";
}

class PluralRules {
	readonly #language: string;
	readonly #ordinal: boolean;
	constructor(locales?: string | readonly string[], options?: { type?: "cardinal" | "ordinal" }) {
		this.#language = language(locales);
		this.#ordinal = options?.type === "ordinal";
	}
	/** Ordinals ("1st", "2nd") aren't in any message, so every one reads as "other". */
	select(n: number): Category {
		return this.#ordinal ? "other" : cardinal(this.#language, n);
	}
}

class NumberFormat {
	/** Plain digits: the counts in messages, which grouping wouldn't change much. */
	format(n: number): string {
		return String(n);
	}
}

export const cliIntl = { PluralRules, NumberFormat };
