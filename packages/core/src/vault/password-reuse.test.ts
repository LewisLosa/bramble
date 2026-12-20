import { describe, expect, it } from "vitest";
import type { Entry } from "../hooks/useVault";
import { passwordGroups, sharingPassword } from "./password-reuse";

const login = (id: string, password: string, over: Partial<Entry> = {}): Entry =>
	({ id, type: "login", name: id, urls: [], username: "", password, ...over }) as Entry;

describe("passwordGroups", () => {
	it("flags every login that shares a password with another", () => {
		const groups = passwordGroups([
			login("a", "hunter2"),
			login("b", "hunter2"),
			login("c", "unique"),
		]);
		expect([...groups.keys()].sort()).toEqual(["a", "b"]);
	});

	// The list filters to one group, so two shared passwords must not land in the same one.
	it("puts each shared password in a group of its own", () => {
		const groups = passwordGroups([
			login("a", "hunter2"),
			login("b", "letmein"),
			login("c", "hunter2"),
			login("d", "letmein"),
		]);
		expect(groups.get("a")).toBe(groups.get("c"));
		expect(groups.get("b")).toBe(groups.get("d"));
		expect(groups.get("a")).not.toBe(groups.get("b"));
	});

	it("ignores archived logins, which are out of use", () => {
		const groups = passwordGroups([
			login("a", "hunter2"),
			login("b", "hunter2", { archivedAt: 1 }),
		]);
		expect(groups.size).toBe(0);
	});

	it("ignores empty passwords and other entry types", () => {
		const note = { id: "n", type: "note", name: "n", content: "hunter2" } as Entry;
		const groups = passwordGroups([login("a", ""), login("b", ""), login("c", "hunter2"), note]);
		expect(groups.size).toBe(0);
	});

	it("ignores a readable login that has no password field", () => {
		const partial = (id: string) => ({ id, type: "login", name: id }) as Entry;
		expect(passwordGroups([partial("a"), partial("b"), login("c", "hunter2")]).size).toBe(0);
	});

	it("matches passwords exactly, case included", () => {
		expect(passwordGroups([login("a", "Hunter2"), login("b", "hunter2")]).size).toBe(0);
	});
});

describe("sharingPassword", () => {
	const entries = [
		login("a", "hunter2"),
		login("b", "hunter2"),
		login("c", "hunter2"),
		login("d", "hunter2", { archivedAt: 1 }),
		login("e", "unique"),
	];

	it("counts the other live logins with the same password", () => {
		expect(sharingPassword(entries, "a")).toBe(2);
		expect(sharingPassword(entries, "e")).toBe(0);
	});

	// An archived login is out of use, so it neither counts nor is counted.
	it("is zero for an archived login", () => {
		expect(sharingPassword(entries, "d")).toBe(0);
	});

	it("is zero for an entry that isn't there", () => {
		expect(sharingPassword(entries, "gone")).toBe(0);
	});
});
