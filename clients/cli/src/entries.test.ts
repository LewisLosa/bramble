import type { Entry } from "@core/hooks/useVault";
import { describe, expect, it } from "vitest";
import { entryView } from "./entries";
import { i18nFor } from "./i18n";

const en = i18nFor("en");

const NOW = 1_000_000_000_000;

const login = {
	id: "a",
	type: "login",
	name: "GitHub",
	username: "me@example.com",
	password: "s3cret",
	urls: ["https://github.com"],
	totp: "JBSWY3DPEHPK3PXP",
	customFields: [
		{ key: "Recovery email", value: "alt@example.com" },
		{ key: "Recovery codes", value: "1111 2222", type: "codes" },
		{ key: "PIN", value: "4321", hidden: true },
	],
	notes: "first line\nsecond line",
	tags: ["work"],
} as Entry;

describe("entryView", () => {
	it("shows every field under its label, a secret masked with the flag that prints it", () => {
		const lines = entryView(login, en, NOW).split("\n");
		expect(lines[0]).toBe("GitHub");
		expect(lines.slice(1, 4)).toEqual([
			"  Username        me@example.com",
			"  Password        ••••••••  (--password)",
			"  Website         https://github.com",
		]);
		expect(lines[4]).toMatch(/^ {2}2FA code {8}\d{6} {2}\(20 s left\)$/);
		expect(lines.slice(5)).toEqual([
			"  Recovery email  alt@example.com",
			"  Recovery codes  ••••••••  (--field 'Recovery codes')",
			"  PIN             ••••••••  (--field PIN)",
			"  Notes           first line",
			"                  second line",
			"  Tags            work",
		]);
		expect(entryView(login, en, NOW)).not.toContain("s3cret");
		expect(entryView(login, en, NOW)).not.toContain("JBSWY3DPEHPK3PXP");
	});

	it("leaves out what is empty and lists several websites", () => {
		const bare = {
			...login,
			username: "",
			totp: undefined,
			customFields: [],
			notes: "",
			tags: [],
			urls: ["https://a.example", "https://b.example"],
		} as Entry;
		expect(entryView(bare, en, NOW).split("\n")).toEqual([
			"GitHub",
			"  Password  ••••••••  (--password)",
			"  Websites  https://a.example",
			"            https://b.example",
		]);
	});

	it("masks a card's number down to its last four, and its CVV", () => {
		const card = {
			id: "c",
			type: "card",
			name: "Visa",
			cardholderName: "Ada",
			number: "4111111111111111",
			expMonth: "04",
			expYear: "2030",
			cvv: "123",
		} as Entry;
		expect(entryView(card, en, NOW).split("\n")).toEqual([
			"Visa",
			"  Cardholder  Ada",
			"  Number      •••• 1111  (--field number)",
			"  Expiry      04/2030",
			"  CVV         ••••••••  (--field cvv)",
		]);
	});

	it("shows a note as its text", () => {
		const note = { id: "n", type: "note", name: "Wifi", notes: "the code is 1234" } as Entry;
		expect(entryView(note, en, NOW)).toBe("Wifi\n  Notes  the code is 1234");
	});
});
