import { describe, expect, it } from "vitest";
import type { LoginEntry } from "../../../hooks/useVault";
import { type VaultHealth, vaultHealth } from "../../../vault/health";
import {
	newSession,
	parseReviewStart,
	type ReviewTarget,
	reviewReducer,
	reviewResult,
	reviewTargets,
	visibleRun,
} from "./review";

const target = (id: string): ReviewTarget => ({ id, key: id });
const order = ["a", "b", "c", "d", "e", "f", "g"].map(target);
function start(targets = order) {
	return reviewReducer(newSession(), { type: "start", scope: "all", targets });
}
function skips(n: number, targets = order) {
	let state = start(targets);
	for (let i = 0; i < n; i++) state = reviewReducer(state, { type: "skip", target: targets[i]! });
	return state;
}

const live = () => true;
/** The HTTP findings of login "a" with these addresses. */
const sites = (...urls: string[]) => {
	const a: LoginEntry = { id: "a", type: "login", name: "a", username: "", password: "", urls };
	return vaultHealth([a], new Map(), new Map(), false, 0);
};
const startSites = (report: VaultHealth) =>
	reviewReducer(newSession(), { type: "start", scope: "http", targets: report.http });

describe("review session", () => {
	it("undoes the third of five skips immediately after the current login, exactly once", () => {
		const state = skips(5);
		expect(state.run?.queue.map((t) => t.id)).toEqual(["f", "g"]);
		const opId = state.notices[2]!.opId;
		const restored = reviewReducer(state, { type: "undo", opId });
		expect(restored.run?.queue.map((t) => t.id)).toEqual(["f", "c", "g"]);
		expect(restored.run?.skipped.map((t) => t.id)).toEqual(["a", "b", "d", "e"]);
		expect(reviewReducer(restored, { type: "undo", opId })).toBe(restored);
		expect(reviewReducer(restored, { type: "skip", target: target("f") }).run?.queue[0]?.id).toBe(
			"c",
		);
	});
	it("reopens the third skip from results and never revives a removed target", () => {
		const state = skips(5, order.slice(0, 5));
		expect(state.run?.queue).toEqual([]);
		const opId = state.notices[2]!.opId;
		expect(reviewReducer(state, { type: "undo", opId }).run?.queue).toEqual([target("c")]);
		const changed = reviewReducer(state, {
			type: "reconcile",
			targets: [target("a"), target("b"), target("new")],
		});
		expect(reviewReducer(changed, { type: "undo", opId }).run?.queue).toEqual([]);
		expect(
			reviewReducer(changed, { type: "review-skipped", targets: changed.run!.skipped }).run
				?.passSize,
		).toBe(2);
		expect(
			reviewReducer(changed, {
				type: "review-skipped",
				targets: changed.run!.skipped,
			}).run?.queue.map((t) => t.id),
		).toEqual(["a", "b"]);
	});
	it("keeps paused order, drops resolved and changed targets, and reports new risks outside the run", () => {
		const state = reviewReducer(skips(1), { type: "pause" });
		const now = [target("c"), target("d"), target("new")];
		const run = visibleRun(state.paused.get("all")!, now);
		expect(state.run).toBeUndefined();
		expect(run.queue.map((t) => t.id)).toEqual(["c", "d"]);
		expect(run.skipped).toEqual([]);
		expect(run.newCount).toBe(1);
		expect(run.updatedIds.size).toBe(0);
		expect(visibleRun(run, now).newCount).toBe(1);
	});
	it("resumes the right scope without losing another scope's skipped logins", () => {
		const all = reviewReducer(skips(1), { type: "pause" });
		const sites = [{ id: "a", key: "http:0:a", index: 0 }];
		const http = reviewReducer(all, { type: "start", scope: "http", targets: sites });
		expect(http.run?.queue).toEqual(sites);
		expect(http.run?.skipped).toEqual([]);
		const paused = reviewReducer(http, { type: "pause" });
		const resumed = reviewReducer(paused, { type: "start", scope: "all", targets: order });
		expect(resumed.run?.queue).toEqual(order.slice(1));
		expect(resumed.run?.skipped).toEqual([target("a")]);
		const finished = reviewReducer(resumed, { type: "finish" });
		expect(finished.paused.get("http")?.queue).toEqual(sites);
	});
	it("doesn't repeat a confirmed password that still has a finding, even without a legacy credential stamp", () => {
		const updated = reviewReducer(start(), { type: "password-saved", id: "a" });
		const remaining = visibleRun(updated.run!, order);
		expect(remaining.queue).toEqual(order.slice(1));
		expect(remaining.updatedIds).toEqual(new Set(["a"]));
		expect(visibleRun(remaining, order).queue).toEqual(order.slice(1));
		const stale = { ...target("a"), stamp: { wall: 3, counter: 1, node: "device" } };
		expect(visibleRun(remaining, [stale, target("new")]).newCount).toBe(1);
	});
	it("credits a detail save once while paused and leaves unrelated peers uncredited", () => {
		let state = reviewReducer(start(), { type: "pause" });
		for (let i = 0; i < 2; i++) state = reviewReducer(state, { type: "password-saved", id: "a" });
		const resumed = reviewReducer(state, { type: "start", scope: "all", targets: order.slice(2) });
		expect(resumed.run?.updatedIds).toEqual(new Set(["a"]));
		expect(resumed.run?.queue[0]?.id).toBe("c");
	});
	it("starts a fresh queue instead of resuming an exhausted paused scope", () => {
		const state = reviewReducer(skips(1, [target("a"), target("b")]), { type: "pause" });
		const targets = [target("a"), target("new")];
		const restarted = reviewReducer(state, { type: "start", scope: "all", targets });
		expect(restarted.run?.queue).toEqual(targets);
		expect(restarted.run?.skipped).toEqual([]);
		expect(restarted.run?.newCount).toBe(0);
	});
	it("only credits a saved password once, not a stale stamp or an unrelated login", () => {
		const state = start();
		const updated = reviewReducer(state, { type: "password-saved", id: "a" });
		const twice = reviewReducer(updated, { type: "password-saved", id: "a" });
		const unrelated = reviewReducer(twice, { type: "password-saved", id: "other" });
		expect(unrelated.run?.updatedIds).toEqual(new Set(["a"]));
	});
	it("selects each password once even with overlapping findings, but HTTP by address", () => {
		const report = {
			atRiskIds: new Set(["a", "b"]),
			breachedIds: new Set(["b"]),
			weakIds: new Set(["a", "b"]),
			reusedIds: new Set(["a", "b"]),
			http: [
				{ id: "a", index: 0, key: "one" },
				{ id: "a", index: 1, key: "two" },
			],
		};
		expect(reviewTargets(report, "all").map((t) => t.id)).toEqual(["b", "a"]);
		expect(reviewTargets(report, "breached").map((t) => t.id)).toEqual(["b"]);
		expect(reviewTargets(report, "http").map((t) => t.index)).toEqual([0, 1]);
	});
	it("keeps a skipped address skipped when an earlier one goes, at its new place", () => {
		const [one, two, three] = ["http://one.test", "http://two.test", "http://three.test"];
		let state = startSites(sites(one, two, three));
		state = reviewReducer(state, { type: "skip", target: state.run!.queue[0]! });
		state = reviewReducer(state, { type: "skip", target: state.run!.queue[0]! });
		const targets = sites(two, three).http;
		const next = reviewReducer(state, { type: "reconcile", targets });
		expect(next.run!.skipped.map((t) => t.index)).toEqual([0]);
		expect(next.run!.queue.map((t) => t.index)).toEqual([1]);
		const [notice] = next.notices;
		expect(notice).toMatchObject({ kind: "skip", target: { index: 0 } });
		const undone = reviewReducer(next, { type: "undo", opId: notice!.opId });
		expect(undone.run!.queue.map((t) => t.index)).toEqual([1, 0]);
		expect(undone.run!.newCount).toBe(0);
	});
	it("tells the same address saved twice apart", () => {
		const state = startSites(sites("http://one.test", "http://one.test"));
		expect(state.run!.queue).toHaveLength(2);
	});
	it("counts an address as updated once it's gone, not when another HTTP one takes its place", () => {
		const { run } = startSites(sites("http://one.test", "http://two.test"));
		const updated = (report: VaultHealth, isLive = live) =>
			reviewResult(visibleRun(run!, report.http), report, new Map(), isLive).updated;
		expect(updated(sites("http://one.test", "http://two.test"))).toBe(0);
		expect(updated(sites("https://one.test", "http://two.test"))).toBe(1);
		expect(updated(sites())).toBe(2);
		const swapped = sites("http://three.test", "http://two.test");
		expect(updated(swapped)).toBe(0);
		expect(visibleRun(run!, swapped.http).newCount).toBe(0);
		// Deleting or archiving the login fixed nothing.
		expect(updated(sites(), () => false)).toBe(0);
	});
	it("does not let an old skip undo a newer one after review skipped", () => {
		const state = skips(1, [target("a")]);
		const again = reviewReducer(
			reviewReducer(state, { type: "review-skipped", targets: state.run!.skipped }),
			{
				type: "skip",
				target: target("a"),
			},
		);
		expect(reviewReducer(again, { type: "undo", opId: state.notices[0]!.opId }).run?.queue).toEqual(
			[],
		);
	});
	it("doesn't count an earlier acceptance on a shared password as accepted in this run", () => {
		// A and B share a weak password; A's weak risk was accepted before this review began.
		const targets = [target("a"), target("b")];
		let state = reviewReducer(newSession(), { type: "start", scope: "weak", targets });
		state = reviewReducer(state, { type: "password-saved", id: "b" });
		const report = {
			passwordCount: 2,
			scored: 2,
			enabled: true,
			complete: true,
			weakIds: new Set<string>(),
			accepted: new Map([["a", ["weak"]]]),
		} as unknown as VaultHealth;
		const stamps = new Map();
		expect(reviewResult(state.run!, report, stamps, live).accepted).toBe(0);
		const before = [{ id: "a", fingerprint: "f" }];
		const accepted = reviewReducer(state, { type: "accept", risk: "weak", before });
		expect(reviewResult(accepted.run!, report, stamps, live).accepted).toBe(1);
		const opId = accepted.notices.at(-1)!.opId;
		const undone = reviewReducer(accepted, { type: "undo", opId });
		expect(reviewResult(undone.run!, report, stamps, live).accepted).toBe(0);
	});
	it("isn't pending when only disabled breach checks are missing", () => {
		const state = start();
		const report = {
			passwordCount: 2,
			scored: 2,
			enabled: false,
			complete: false,
			atRiskIds: new Set<string>(),
			accepted: new Map(),
		} as unknown as VaultHealth;
		const pending = (over: Partial<VaultHealth>) =>
			reviewResult(state.run!, { ...report, ...over }, new Map(), live).pending;
		expect(pending({})).toBe(false);
		expect(pending({ scored: 1 })).toBe(true);
		expect(pending({ enabled: true })).toBe(true);
	});
	it("rejects mismatched vaults, queues and unrecognized decision metadata", () => {
		const draft = { kind: "health-review", scope: "weak", vaultId: "v" };
		expect(parseReviewStart(draft, "v")).toEqual(draft);
		expect(parseReviewStart(draft, "other")).toBeUndefined();
		expect(
			parseReviewStart({ ...draft, targets: [{ id: "a", password: "private" }] }, "v"),
		).toBeUndefined();
		expect(parseReviewStart({ ...draft, scope: "invalid" }, "v")).toBeUndefined();
		expect(
			parseReviewStart(
				{
					...draft,
					accepted: [
						{
							kind: "weak",
							id: "a",
							stamp: { wall: 1, counter: 0, node: "device", password: "hidden" },
						},
					],
				},
				"v",
			),
		).toBeUndefined();
	});
});
