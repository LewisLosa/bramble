import { i18n } from "@lingui/core";
import { beforeAll, describe, expect, it } from "vitest";
import type { Entry, PasskeyCredential } from "../../../hooks/useVault";
import { acceptRisks } from "../../../vault/risk-acceptance";
import { toListItem } from "./list-item";
import { isAtRisk } from "./vault-search";

// The modes build copy-item labels through i18n, so a locale has to be active.
beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

const passkey: PasskeyCredential = {
	credentialId: "AQID",
	rpId: "webauthn.io",
	userHandle: "AQID",
	alg: -7,
	publicKeyCose: "AQID",
	privateKey: "AQID",
	signCount: 0,
	createdAt: 1,
};

const login = (over: Partial<Extract<Entry, { type: "login" }>> = {}): Entry => ({
	id: "e1",
	type: "login",
	name: "webauthn.io",
	urls: ["https://webauthn.io"],
	username: "jane.doe@example.com",
	password: "pw",
	...over,
});

// The row component rendered the passkey marker correctly the whole time; this projection
// dropped the field before it got there, and a component test could not see that. Covering the
// seam rather than the leaf is the point.
describe("toListItem", () => {
	it("carries a mode's passkey count through to the row", () => {
		expect(toListItem(login({ passkeys: [passkey] }), true).passkeys).toBe(1);
	});

	it("reports zero for a login with none", () => {
		expect(toListItem(login(), true).passkeys).toBe(0);
	});

	it("leaves the field off entirely for a type that never has passkeys", () => {
		const note: Entry = { id: "n1", type: "note", name: "Recovery kit", notes: "…" };
		expect(toListItem(note, true).passkeys).toBeUndefined();
	});

	// The list filters on this flag, so a projection that dropped it would put archived
	// entries back into the live list without anything else failing.
	it("reports whether the entry is archived", () => {
		expect(toListItem(login(), true).archived).toBe(false);
		expect(toListItem(login({ archivedAt: 5000 }), true).archived).toBe(true);
	});

	// The list is projected above every unlocked route: one nameless record must not throw there.
	it("lists a readable record that lost its name", () => {
		const nameless = { ...login(), name: undefined } as unknown as Entry;
		expect(toListItem(nameless, true).searchTiers?.[0]).toBe("");
	});

	it("carries whether the entry has an attachment, for that filter", () => {
		expect(toListItem(login(), true, { hasFiles: true }).hasFiles).toBe(true);
		expect(toListItem(login(), true).hasFiles).toBe(false);
	});

	// The `#tag` filter reads these; a projection that dropped them would silently make
	// every tag search return nothing.
	it("projects lowercased tag keys for the search filter", () => {
		expect(toListItem(login({ tags: ["Work", "Bank"] }), true).tagKeys).toEqual(["work", "bank"]);
		expect(toListItem(login(), true).tagKeys).toBeUndefined();
	});

	it("folds tags into the search text, so a plain word finds them too", () => {
		expect(toListItem(login({ tags: ["Payroll"] }), true).searchText).toContain("payroll");
	});

	it("keeps the entry's own identity fields, not the mode's", () => {
		const item = toListItem(login({ name: "webauthn.io" }), true);
		expect(item).toMatchObject({ id: "e1", type: "login", name: "webauthn.io" });
	});

	it("folds custom fields into the search text", () => {
		const item = toListItem(login({ customFields: [{ key: "PIN", value: "1234" }] }), true);
		expect(item.searchText).toContain("pin");
	});

	it("searches a login's notes, ranked after its name and username", () => {
		const item = toListItem(
			login({
				name: "Bank",
				username: "me@bank.com",
				notes: "Branch 42",
				customFields: [{ key: "PIN", value: "1234" }],
			}),
			true,
		);
		expect(item.searchText).toContain("branch 42");
		expect(item.searchTiers?.[0]).toBe("bank");
		expect(item.searchTiers?.[1]).toContain("me@bank.com");
		expect(item.searchTiers?.[2]).toContain("branch 42");
		expect(item.searchTiers?.[2]).toContain("pin");
	});
});

// The badge and the Overview read one standing per login, worst first.
describe("toListItem password health", () => {
	const breached = { leaked: true, checkedAt: 1 };

	it("is breached before anything else", () => {
		const item = toListItem(login({ breach: breached }), true, { reuseGroup: 0, score: 0 });
		expect(item.health).toBe("breached");
	});

	it("drops the breach while breach checks are off, down to what else applies", () => {
		const item = toListItem(login({ breach: breached }), false, { reuseGroup: 0, score: 0 });
		expect(item.health).toBe("reused");
	});

	it("is reused before weak, and keeps the group for the same-password filter", () => {
		const item = toListItem(login(), true, { reuseGroup: 3, score: 0 });
		expect(item.health).toBe("reused");
		expect(item.reuseGroup).toBe(3);
	});

	// #294: test / letr0237 read Strong; zxcvbn gives it a 2.
	it("is weak below zxcvbn's safely-unguessable tier, and strong from it", () => {
		expect(toListItem(login(), true, { score: 2 }).health).toBe("weak");
		expect(toListItem(login(), true, { score: 3 }).health).toBe("strong");
	});

	it("has none until the password is scored", () => {
		expect(toListItem(login(), true).health).toBeUndefined();
	});

	it("is strong for a login that signs in with a passkey alone", () => {
		expect(toListItem(login({ password: "", passkeys: [passkey] }), true).health).toBe("strong");
	});

	it("has none for a login with neither password nor passkey, or another type", () => {
		expect(toListItem(login({ password: "" }), true).health).toBeUndefined();
		const note: Entry = { id: "n1", type: "note", name: "Recovery kit", notes: "…" };
		expect(toListItem(note, true).health).toBeUndefined();
	});

	it("lists every current warning, worst first, beside the one health shows", () => {
		const item = toListItem(login({ breach: breached }), true, { reuseGroup: 0, score: 0 });
		expect(item.risks).toEqual(["breached", "reused", "weak"]);
		expect(toListItem(login(), true, { score: 4 }).risks).toEqual([]);
	});

	it("is accepted, so not at risk, when every warning it has was accepted", () => {
		const riskAccepted = acceptRisks({ password: "pw" }, ["breached", "weak"], 1);
		const item = toListItem(login({ breach: breached, riskAccepted }), true, { score: 0 });
		expect(item.health).toBe("accepted");
		expect(isAtRisk(item)).toBe(false);
	});

	it("shows a warning that came after the acceptance", () => {
		const riskAccepted = acceptRisks({ password: "pw" }, ["weak"], 1);
		const item = toListItem(login({ breach: breached, riskAccepted }), true, { score: 0 });
		expect(item.health).toBe("breached");
	});

	it("is at risk again once the password changes", () => {
		const riskAccepted = acceptRisks({ password: "pw" }, ["weak"], 1);
		const item = toListItem(login({ password: "pw2", riskAccepted }), true, { score: 0 });
		expect(item.health).toBe("weak");
	});

	it("reads a known accepted warning as accepted before the password is scored", () => {
		const riskAccepted = acceptRisks({ password: "pw" }, ["reused"], 1);
		expect(toListItem(login({ riskAccepted }), true, { reuseGroup: 0 }).health).toBe("accepted");
	});
});

const card = (over: Partial<Extract<Entry, { type: "card" }>> = {}): Entry => ({
	id: "c1",
	type: "card",
	name: "Personal Visa",
	cardholderName: "Jane Doe",
	number: "4242424242424242",
	expMonth: "04",
	expYear: "2030",
	cvv: "123",
	...over,
});

/** The copy menu's labels, in the order the row offers them. */
function labels(entry: Entry): string[] {
	return toListItem(entry, true).copyItems.map((i) => i.label);
}

describe("card copy items", () => {
	it("offers the number, the expiry and the CVV", () => {
		expect(labels(card())).toEqual(["card number", "expiry", "CVV"]);
	});

	it("formats the expiry the way the detail view does", () => {
		const expiry = toListItem(card(), true).copyItems.find((i) => i.label === "expiry");
		expect(expiry?.value).toBe("04 / 2030");
	});

	it("copies the CVV verbatim", () => {
		const cvv = toListItem(card(), true).copyItems.find((i) => i.label === "CVV");
		expect(cvv?.value).toBe("123");
	});

	it("omits the expiry when neither month nor year is set", () => {
		expect(labels(card({ expMonth: "", expYear: "" }))).toEqual(["card number", "CVV"]);
	});

	it("still offers a half-filled expiry", () => {
		const item = toListItem(card({ expMonth: "04", expYear: "" }), true);
		expect(item.copyItems.find((i) => i.label === "expiry")?.value).toBe("04");
	});

	it("omits the CVV when it is empty", () => {
		expect(labels(card({ cvv: "" }))).toEqual(["card number", "expiry"]);
	});

	it("omits the number when it is empty", () => {
		expect(labels(card({ number: "" }))).toEqual(["expiry", "CVV"]);
	});

	it("offers nothing for an entirely empty card", () => {
		expect(labels(card({ number: "", expMonth: "", expYear: "", cvv: "" }))).toEqual([]);
	});
});

describe("toListItem conflict", () => {
	it("marks an entry only when it has a conflict", () => {
		expect(toListItem(login(), false).conflict).toBe(false);
		expect(toListItem(login(), false, { conflict: { versions: 1, deleted: false } }).conflict).toBe(
			true,
		);
		expect(toListItem(login(), false, { conflict: { versions: 0, deleted: true } }).conflict).toBe(
			true,
		);
	});
});

// One entry the list can't project used to throw out of the whole list, leaving the vault on the
// error screen. See docs/identities.md, "Rolling out without breaking older apps".
describe("an entry the list can't project", () => {
	it("a login missing urls still lists", () => {
		const broken = { id: "b1", type: "login", name: "x", username: "u", password: "p" };
		const item = toListItem(broken as unknown as Entry, true);
		expect(item.secondary).toBe("Can't show this entry");
		expect(item.copyItems).toEqual([]);
		expect(item.name).toBe("x");
	});

	it("a type a newer build made lists as one to update for", () => {
		const wifi = { id: "w1", type: "wifi", name: "Home", network: { ssid: "home" } };
		const item = toListItem(wifi as unknown as Entry, true);
		expect(item.secondary).toBe("Update Bramble to open this");
		expect(item.copyItems).toEqual([]);
	});

	it.each([
		["a custom field that isn't one", { customFields: [null] }],
		["custom fields that aren't a list", { customFields: 5 }],
		["tags that aren't a list", { tags: "work" }],
		["a tag that isn't text", { tags: [5] }],
	])("lists with %s, leaving them out", (_, shared) => {
		const wifi = { id: "w1", type: "wifi", name: "Home", ...shared };
		const item = toListItem(wifi as unknown as Entry, true);
		expect(item.name).toBe("Home");
		expect(item.tagKeys).toBeUndefined();
		expect(item.searchTiers).toEqual(["home", " ", " "]);
	});
});

describe("read-only rows", () => {
	it("a newer type's row is read-only, a login's isn't", () => {
		const wifi = { id: "w1", type: "wifi", name: "Home" };
		expect(toListItem(wifi as unknown as Entry, true).readOnly).toBe(true);
		expect(toListItem(login(), true).readOnly).toBeUndefined();
	});
});
