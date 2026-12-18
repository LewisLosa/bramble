import { describe, expect, it } from "vitest";
import { i18nFor } from "./i18n";
import { yesWords } from "./ui";

describe("a yes/no question's answer", () => {
	it("is the first letter of yes in the terminal's language, and English's always", () => {
		const german = yesWords(i18nFor("de-DE"));
		expect(german.short).toBe("j");
		for (const answer of ["j", "ja", "y", "yes"]) expect(german.accepted).toContain(answer);

		// Typed without its accent, as most keyboards make easiest.
		const spanish = yesWords(i18nFor("es"));
		expect(spanish.short).toBe("s");
		expect(spanish.accepted).toContain("si");

		expect(yesWords(i18nFor("ko")).short).toBe("예");
		expect(yesWords(i18nFor("")).short).toBe("y");
	});
});
