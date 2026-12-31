import { i18n } from "@lingui/core";
import { beforeAll, describe, expect, it } from "vitest";
import { toListItem } from "../app/screens/VaultHome/list-item";
import { isAtRisk } from "../app/screens/VaultHome/vault-search";
import type { LoginEntry, LoginRisk } from "../hooks/useVault";
import type { StrengthScore } from "../util/password-strength";
import { BREACH_RECHECK_MS } from "../util/pwned";
import { breachProgress, healthStatus, vaultHealth } from "./health";
import { passwordGroups } from "./password-reuse";
import { acceptRisks } from "./risk-acceptance";

const now = Date.UTC(2026, 11, 16);
const login = (id: string, password: string, over: Partial<LoginEntry> = {}): LoginEntry => ({
	id,
	type: "login",
	name: id,
	urls: [],
	username: "synthetic",
	password,
	...over,
});

function report(entries: LoginEntry[], scores: Map<string, StrengthScore>, enabled = true) {
	return vaultHealth(entries, scores, passwordGroups(entries), enabled, now);
}

describe("vault health", () => {
	it("retains incomplete logins without grouping or checking missing passwords", () => {
		const partial = { id: "partial", type: "login", name: "partial" } as LoginEntry;
		const health = report([partial, { ...partial, id: "another" }], new Map());
		expect(health.loginCount).toBe(2);
		expect(health.passwordCount).toBe(0);
		expect(health.reusedIds.size).toBe(0);
		expect(health.complete).toBe(false);
	});

	it("keeps all three findings but counts each live login only once", () => {
		const a = login("a", "shared", { breach: { leaked: true, checkedAt: now } });
		const b = login("b", "shared");
		const scores = new Map<string, StrengthScore>([
			["a", 1],
			["b", 1],
		]);
		const both = new Set(["a", "b"]);
		const visible = report([a, b], scores);
		expect(visible.atRiskIds).toEqual(both);
		expect(visible.breachedIds).toEqual(new Set(["a"]));
		expect.soft(visible.reusedIds).toEqual(both);
		expect.soft(visible.weakIds).toEqual(both);

		const disabled = report([a, b], scores, false);
		expect(disabled.breachedIds.size).toBe(0);
		expect(disabled.atRiskIds).toEqual(both);
		expect(disabled.reusedIds).toEqual(both);
		expect.soft(disabled.weakIds).toEqual(both);

		const archived = report([a, { ...b, archivedAt: now }], scores);
		expect(archived.reusedIds.size).toBe(0);
		expect(archived.atRiskIds).toEqual(new Set(["a"]));
		expect(archived.breachedIds).toEqual(new Set(["a"]));
		expect(archived.weakIds).toEqual(new Set(["a"]));
	});

	it("counts HTTP addresses independently and never treats incomplete password checks as safe", () => {
		const key = login("key", "", {
			passkeys: [
				{
					credentialId: "AQID",
					rpId: "synthetic.test",
					userHandle: "AQID",
					alg: -7,
					publicKeyCose: "AQID",
					privateKey: "AQID",
					signCount: 0,
					createdAt: 1,
				},
			],
			urls: [
				"https://synthetic.test/",
				"\u00a0http://synthetic.test:8000/private?token=hidden\u00a0",
				"synthetic.test",
				"http://synthetic.test:8001/other#hidden",
				"android://hash@com.synthetic.app",
				"http://bad host/",
			],
		});
		const archived = login("old", "private-password", {
			archivedAt: now,
			urls: ["http://archived.test"],
			breach: { leaked: true, checkedAt: now },
		});
		const active = login("active", "private-password", { totp: "private-totp" });
		const entries = [key, archived, login("empty", "")];
		const scores = new Map<string, StrengthScore>([["active", 4]]);
		const noPasswords = report(entries, scores);
		expect(noPasswords).toMatchObject({ passwordCount: 0, complete: false, loginCount: 2 });
		expect(noPasswords.http).toHaveLength(2);
		const result = report([...entries, active], scores);
		expect(result.atRiskIds.size).toBe(0);
		expect.soft(result).toMatchObject({
			passwordCount: 1,
			http: [
				expect.objectContaining({ id: "key", index: 1 }),
				expect.objectContaining({ id: "key", index: 3 }),
			],
		});
		const serialized = JSON.stringify(result, (_, value) =>
			value instanceof Map || value instanceof Set ? [...value] : value,
		);
		expect(serialized).not.toMatch(/synthetic\.test|hidden|private-/);

		const fresh = { ...active, breach: { leaked: false, checkedAt: now } };
		for (const entry of [
			active,
			{ ...active, breach: { leaked: false, checkedAt: now + 1 } },
			{ ...active, breach: { leaked: false, checkedAt: now - BREACH_RECHECK_MS - 1 } },
		]) {
			expect.soft(report([entry], scores)).toMatchObject({ checked: 0, complete: false });
		}
		expect
			.soft(report([fresh], new Map()))
			.toMatchObject({ scored: 0, checked: 1, complete: false });
		expect.soft(report([fresh], scores, false)).toMatchObject({ complete: false });
		expect(report([fresh], scores)).toMatchObject({ scored: 1, checked: 1, complete: true });
	});

	it("distinguishes an empty vault, disabled, pending, running, halted and completed checks", () => {
		const empty = report([], new Map());
		expect(empty).toMatchObject({ itemCount: 0, passwordCount: 0, complete: false });
		const a = login("a", "a");
		const scores = new Map<string, StrengthScore>([["a", 3]]);
		const saved = { ...a, breach: { checkedAt: now - BREACH_RECHECK_MS, leaked: false } };
		const pending = report([a], scores);
		expect(breachProgress(report([saved], scores, false), "idle")).toBe("off");
		expect(breachProgress(pending, "idle")).toBe("pending");
		expect(breachProgress(pending, "running")).toBe("running");
		expect(breachProgress(pending, "halted")).toBe("halted");
		const fresh = report([saved], scores);
		expect(breachProgress(fresh, "idle")).toBe("complete");
		expect(fresh.nextChange).toBe(now + 1);
		const stale = vaultHealth([saved], scores, new Map(), true, now + 1);
		expect(stale).toMatchObject({
			lastChecked: saved.breach.checkedAt,
			checked: 0,
			complete: false,
		});
	});

	it("keeps distinct risks when 32 updates dissolve all six groups in a thousand entries", () => {
		const scores = new Map<string, StrengthScore>();
		const entries = Array.from({ length: 1000 }, (_, i) => {
			const id = String(i);
			scores.set(id, (i < 38 && i % 6 === 0) || (i >= 38 && i < 45) ? 1 : 4);
			return login(id, i < 38 ? `group-${i % 6}` : `unique-${i}`, {
				urls: i < 3 ? ["http://synthetic.test/"] : [],
				breach: { checkedAt: now, leaked: (i < 38 && i % 6 === 0) || i === 38 || i === 39 },
			});
		});
		const before = report(entries, scores);
		expect(before.passwordCount).toBe(1000);
		expect(before.atRiskIds.size).toBe(45);
		expect(before.reusedIds.size).toBe(38);
		expect(before.members.size).toBe(6);
		expect(before.http).toHaveLength(3);
		for (let i = 6; i < 38; i++) scores.set(String(i), 4);
		const changed = entries.map((entry, i) =>
			i >= 6 && i < 38 ? login(entry.id, `updated-${i}`) : entry,
		);
		const after = report(changed, scores);
		expect(after.members.size).toBe(0);
		expect(after.reusedIds.size).toBe(0);
		expect(after.atRiskIds).toEqual(new Set(["0", "38", "39", "40", "41", "42", "43", "44"]));
	});

	it("gives the same password status for an HTTP-only finding as for a clean vault", () => {
		const site = login("a", "strong", {
			urls: ["http://synthetic.test"],
			breach: { leaked: false, checkedAt: now },
		});
		const health = report([site], new Map([["a", 4]]));
		expect(health.http.length).toBe(1);
		expect(healthStatus(health)).toBe("complete");
		expect(healthStatus(report([{ ...site, urls: [] }], new Map([["a", 4]])))).toBe("complete");
	});
});

describe("accepted risks", () => {
	// The list rows build labels through i18n.
	beforeAll(() => {
		i18n.load("en", {});
		i18n.activate("en");
	});
	const scores = (entries: LoginEntry[], score: StrengthScore) =>
		new Map<string, StrengthScore>(entries.map((e) => [e.id, score]));
	const accept = (e: LoginEntry, kinds: LoginRisk[], at = now): LoginEntry => ({
		...e,
		riskAccepted: acceptRisks(e, kinds, at),
	});

	it("doesn't say only accepted risks remain while a login is still to be checked", () => {
		const weak = accept(login("a", "letmein", { breach: { leaked: false, checkedAt: now } }), [
			"weak",
		]);
		const other = login("b", "4z8Kq-Vb2Tn-9wRx");
		const s = new Map<string, StrengthScore>([
			["a", 1],
			["b", 4],
		]);
		expect(healthStatus(report([weak, other], s))).toBe("incomplete");
		const checked = { ...other, breach: { leaked: false, checkedAt: now } };
		expect(healthStatus(report([weak, checked], s))).toBe("accepted");
		// Breach checks turned off are no work to come, but a missing score is.
		expect(healthStatus(report([weak, other], s, false))).toBe("accepted");
		expect(healthStatus(report([weak, other], new Map([["a", 1]]), false))).toBe("incomplete");
	});

	it("puts a login back at risk once its password changes", () => {
		const weak = accept(login("a", "letmein"), ["weak"]);
		const before = report([weak], scores([weak], 1));
		expect(before.atRiskIds.size).toBe(0);
		expect(before.accepted.get("a")).toEqual(["weak"]);
		const changed = { ...weak, password: "letmein2" };
		const after = report([changed], scores([changed], 1));
		expect(after.atRiskIds).toEqual(new Set(["a"]));
		expect(after.weakIds).toEqual(new Set(["a"]));
		expect(after.accepted.size).toBe(0);
	});

	it("keeps a partial acceptance listed while a new warning puts the login back at risk", () => {
		const weak = accept(login("a", "letmein", { breach: { leaked: false, checkedAt: now } }), [
			"weak",
		]);
		expect(report([weak], scores([weak], 1)).atRiskIds.size).toBe(0);
		const breached = { ...weak, breach: { leaked: true, checkedAt: now } };
		const health = report([breached], scores([breached], 1));
		expect(health.atRiskIds).toEqual(new Set(["a"]));
		expect(health.breachedIds).toEqual(new Set(["a"]));
		expect(health.weakIds.size).toBe(0);
		expect(health.accepted.get("a")).toEqual(["weak"]);
	});

	it("counts a group as reused only for members whose reuse isn't accepted", () => {
		const entries = [
			accept(login("a", "shared"), ["reused"]),
			login("b", "shared"),
			login("c", "shared"),
		];
		const health = report(entries, scores(entries, 4));
		expect(health.reusedIds).toEqual(new Set(["b", "c"]));
		expect([...health.members.values()]).toEqual([["b", "c"]]);
		expect(health.accepted.get("a")).toEqual(["reused"]);
	});

	it("agrees with the vault list's at-risk count, accepted logins included", () => {
		const entries = [
			accept(login("weak", "letmein"), ["weak"]),
			accept(login("partial", "hunter2", { breach: { leaked: true, checkedAt: now } }), ["weak"]),
			accept(login("stale", "changed"), ["weak"]),
			login("shared1", "same"),
			accept(login("shared2", "same"), ["reused"]),
			login("strong", "4z8Kq-Vb2Tn-9wRx"),
			login("archived", "letmein", { archivedAt: now }),
		];
		entries[2] = { ...entries[2]!, password: "changed-again" };
		const s = scores(entries, 1);
		s.set("strong", 4);
		s.set("shared1", 4);
		s.set("shared2", 4);
		const groups = passwordGroups(entries);
		const health = vaultHealth(entries, s, groups, true, now);
		const items = entries
			.filter((e) => e.archivedAt === undefined)
			.map((e) => toListItem(e, true, { reuseGroup: groups.get(e.id), score: s.get(e.id) }));
		const listed = items.filter(isAtRisk).map((i) => i.id);
		expect(new Set(listed)).toEqual(health.atRiskIds);
		expect(health.atRiskIds).toEqual(new Set(["partial", "stale", "shared1"]));
		expect(items.filter((i) => i.health === "accepted").map((i) => i.id)).toEqual([
			"weak",
			"shared2",
		]);
		expect([...health.accepted.keys()].sort()).toEqual(["partial", "shared2", "weak"]);
	});
});
