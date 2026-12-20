import type { Entry, LoginRisk } from "../../../hooks/useVault";
import { compareHlc, type Hlc } from "../../../sync/hlc";
import type { VaultHealth } from "../../../vault/health";
import { hasLivePassword } from "../../../vault/password-reuse";
import { z } from "../../../zod";

const scopes = ["all", "breached", "reused", "weak", "http"] as const;
export type ReviewScope = (typeof scopes)[number];
const startSchema = z.strictObject({
	kind: z.literal("health-review"),
	scope: z.enum(scopes),
	vaultId: z.string(),
});
type Start = z.infer<typeof startSchema>;
export function parseReviewStart(value: unknown, vaultId: string) {
	const result = startSchema.safeParse(value);
	return result.success && result.data.vaultId === vaultId ? result.data : undefined;
}

/** The one-shot pop-out carries the scope only. Acceptances travel with the vault itself. */
export function reviewStart(scope: ReviewScope, vaultId: string): Start {
	return { kind: "health-review", scope, vaultId };
}

export const httpKey = (id: string, index: number) => `http:${index}:${id}`;

/** Which revision a finding is about; a writer without part stamps is matched by id alone. */
export interface LiveStamps {
	credentials: ReadonlyMap<string, Hlc>;
	http: (id: string, index: number) => Hlc | undefined;
}

export function liveStamps(
	entries: readonly Entry[],
	stamps: ReadonlyMap<string, Hlc>,
): LiveStamps {
	const credentials = new Map<string, Hlc>();
	const byId = new Map<string, Entry>();
	for (const entry of entries) {
		const stamp = stamps.get(entry.id);
		if (!stamp) continue;
		// A legacy writer's credential is pinned to its entry revision, never left unstamped.
		const fresh = !!entry.partStampsAt && compareHlc(stamp, entry.partStampsAt) === 0;
		if (fresh) byId.set(entry.id, entry);
		if (hasLivePassword(entry))
			credentials.set(entry.id, (fresh && entry.partStamps?.credential) || stamp);
	}
	const http = (id: string, index: number) => {
		const entry = byId.get(id);
		if (entry?.type !== "login") return undefined;
		const url = entry.urls[index];
		return url === undefined ? undefined : (entry.itemStamps?.urls?.[url] ?? stamps.get(id));
	};
	return { credentials, http };
}

/** No credential, entry, or URL survives in a review. One queue item per login, or per address. */
export type ReviewTarget = {
	id: string;
	key: string;
	index?: number;
	stamp?: Hlc;
};

type Findings = Pick<VaultHealth, "atRiskIds" | "weakIds" | "breachedIds" | "reusedIds" | "http">;
export function reviewTargets(
	report: Findings,
	scope: ReviewScope,
	stamps?: LiveStamps,
): ReviewTarget[] {
	if (scope === "http")
		return report.http.map(({ id, index }) => ({
			id,
			index,
			key: httpKey(id, index),
			stamp: stamps?.http(id, index),
		}));
	const ids =
		scope === "all"
			? new Set([...report.breachedIds, ...report.reusedIds, ...report.weakIds])
			: scope === "reused"
				? report.reusedIds
				: scope === "weak"
					? report.weakIds
					: report.breachedIds;
	return Array.from(ids, (id) => ({ id, key: id, stamp: stamps?.credentials.get(id) }));
}

function sameStamp(a?: Hlc, b?: Hlc) {
	return a === b || (!!a && !!b && compareHlc(a, b) === 0);
}

function matches(a: ReviewTarget, b: ReviewTarget | undefined) {
	return b !== undefined && a.key === b.key && sameStamp(a.stamp, b.stamp);
}

export interface ReviewRun {
	scope: ReviewScope;
	original: ReadonlyMap<string, ReviewTarget>;
	/** The current pass can be a subset of the original review after Review skipped. */
	passSize: number;
	queue: readonly ReviewTarget[];
	skipped: readonly ReviewTarget[];
	updatedIds: ReadonlySet<string>;
	/** Logins accepted in this run, by op, so an Undo takes them back out of the result. */
	acceptOps: ReadonlyMap<number, readonly string[]>;
	newCount: number;
}

/** What an Accept or Warn me again changed, by password fingerprint, so Undo can flip it back. */
export interface RiskChange {
	risk: LoginRisk;
	group?: boolean;
	before: readonly { id: string; fingerprint: string }[];
}

export type Notice = { opId: number } & (
	| { kind: "skip"; target: ReviewTarget }
	| ({ kind: "accept" | "restore" } & RiskChange)
);

interface Session {
	run?: ReviewRun;
	paused: ReadonlyMap<ReviewScope, ReviewRun>;
	notices: readonly Notice[];
	nextOp: number;
}

export type Action =
	| { type: "start"; scope: ReviewScope; targets: readonly ReviewTarget[] }
	| { type: "skip"; target: ReviewTarget }
	| { type: "password-saved"; id: string }
	| ({ type: "accept" | "restore" } & RiskChange)
	| { type: "undo" | "dismiss"; opId: number }
	| { type: "pause" }
	| { type: "review-skipped"; targets: readonly ReviewTarget[] }
	| { type: "finish" | "clear-notices" }
	| { type: "reconcile"; targets?: readonly ReviewTarget[] };

export function newSession(): Session {
	return { notices: [], paused: new Map(), nextOp: 1 };
}

/** Keep the original order; Warn me again can bring back its targets, never an unrelated new one. */
export function visibleRun(run: ReviewRun, targets: readonly ReviewTarget[]) {
	const current = new Map(targets.map((t) => [t.key, t]));
	const live = (t: ReviewTarget) => !run.updatedIds.has(t.id) && matches(t, current.get(t.key));
	const queue = run.queue.filter(live);
	const skipped = run.skipped.filter(live);
	const queued = new Set([...queue, ...skipped].map((t) => t.key));
	let newCount = 0;
	const restored: ReviewTarget[] = [];
	for (const target of targets) {
		const original = run.original.get(target.key);
		if (!matches(target, original)) {
			// A replacement can still be weak. It remains outstanding, not a newly added login.
			if (!original) newCount++;
			continue;
		}
		if (!queued.has(target.key) && !run.updatedIds.has(target.id)) restored.push(target);
	}
	if (restored.length) queue.splice(queue.length ? 1 : 0, 0, ...restored);
	if (
		!restored.length &&
		queue.length === run.queue.length &&
		skipped.length === run.skipped.length &&
		newCount === run.newCount
	)
		return run;
	return {
		...run,
		queue,
		skipped,
		newCount,
		passSize: Math.max(run.passSize, queue.length + skipped.length),
	};
}

const scopeRisk: Partial<Record<ReviewScope, LoginRisk>> = {
	breached: "breached",
	reused: "reused",
	weak: "weak",
};

/** Remaining is the live scope; accepted counts this run's acceptances that still hold. */
export function reviewResult(run: ReviewRun, report: VaultHealth, stamps: LiveStamps) {
	const { scope, original } = run;
	const remaining =
		scope === "http"
			? report.http.length
			: scope === "weak"
				? report.weakIds.size
				: scope === "reused"
					? report.reusedIds.size
					: scope === "breached"
						? report.breachedIds.size
						: report.atRiskIds.size;
	let accepted = 0;
	if (scope !== "http" && run.acceptOps.size) {
		const ours = new Set([...run.acceptOps.values()].flat());
		const risk = scopeRisk[scope];
		for (const target of original.values()) {
			if (!ours.has(target.id)) continue;
			const kinds = report.accepted.get(target.id);
			if (!kinds || (risk && !kinds.includes(risk))) continue;
			if (scope === "all" && report.atRiskIds.has(target.id)) continue;
			if (sameStamp(target.stamp, stamps.credentials.get(target.id))) accepted++;
		}
	}
	// Disabled breach checks are a setting, not work still to come.
	const pending =
		report.passwordCount > 0 &&
		(report.enabled ? !report.complete : report.scored < report.passwordCount);
	return { remaining, accepted, pending };
}

export function resumable(run: ReviewRun, targets: readonly ReviewTarget[]) {
	const current = visibleRun(run, targets);
	return current.queue.length ? current : undefined;
}

/** In-memory review session; acceptances live in the vault, notices only remember Undo. */
export function reviewReducer(state: Session, action: Action): Session {
	const { run, notices, nextOp } = state;
	switch (action.type) {
		case "start": {
			const paused = new Map(state.paused);
			const prior = paused.get(action.scope);
			const resume = prior && resumable(prior, action.targets);
			paused.delete(action.scope);
			const original = resume?.original ?? new Map(action.targets.map((t) => [t.key, t]));
			return {
				...state,
				paused,
				run: resume ?? {
					scope: action.scope,
					original,
					passSize: original.size,
					queue: [...original.values()],
					skipped: [],
					newCount: 0,
					updatedIds: new Set(),
					acceptOps: new Map(),
				},
				notices: [],
			};
		}
		case "pause":
			return run
				? {
						...state,
						run: undefined,
						paused: new Map(state.paused).set(run.scope, run),
						notices: [],
					}
				: state;
		case "password-saved": {
			const credit = (review: ReviewRun) =>
				review.scope === "http" ||
				!review.original.has(action.id) ||
				review.updatedIds.has(action.id)
					? review
					: { ...review, updatedIds: new Set(review.updatedIds).add(action.id) };
			const active = run && credit(run);
			let paused: Map<ReviewScope, ReviewRun> | undefined;
			for (const [scope, review] of state.paused) {
				const next = credit(review);
				if (next !== review) {
					paused ??= new Map(state.paused);
					paused.set(scope, next);
				}
			}
			return active === run && !paused
				? state
				: { ...state, run: active, paused: paused ?? state.paused };
		}
		case "finish":
			return { ...state, run: undefined, notices: [] };
		case "clear-notices":
			return notices.length ? { ...state, notices: [] } : state;
		case "skip": {
			if (!run || !matches(action.target, run.queue[0])) return state;
			return {
				...state,
				run: { ...run, queue: run.queue.slice(1), skipped: [...run.skipped, action.target] },
				nextOp: nextOp + 1,
				notices: [...notices, { opId: nextOp, kind: "skip", target: action.target }],
			};
		}
		case "review-skipped": {
			if (!run || run.queue.length || !action.targets.length) return state;
			const replay = new Set(action.targets.map((t) => t.key));
			return {
				...state,
				run: {
					...run,
					queue: action.targets,
					passSize: action.targets.length,
					skipped: run.skipped.filter((t) => !replay.has(t.key)),
				},
				notices: notices.filter((n) => n.kind !== "skip"),
			};
		}
		case "accept":
		case "restore": {
			const { type, ...change } = action;
			const ids = change.before.map((b) => b.id);
			return {
				...state,
				run:
					type === "accept" && run
						? { ...run, acceptOps: new Map(run.acceptOps).set(nextOp, ids) }
						: run,
				nextOp: nextOp + 1,
				notices: [...notices, { opId: nextOp, kind: type, ...change }],
			};
		}
		case "dismiss":
		case "undo": {
			const notice = notices.find((n) => n.opId === action.opId);
			if (!notice) return state;
			const next = { ...state, notices: notices.filter((n) => n !== notice) };
			if (action.type === "dismiss") return next;
			if (notice.kind !== "skip") {
				// Undoing an acceptance is a vault write, made by the caller.
				if (!run?.acceptOps.has(action.opId)) return next;
				const acceptOps = new Map(run.acceptOps);
				acceptOps.delete(action.opId);
				return { ...next, run: { ...run, acceptOps } };
			}
			const { target } = notice;
			if (!run?.skipped.some((t) => matches(target, t))) return next;
			const queue = [...run.queue];
			queue.splice(queue.length ? 1 : 0, 0, target);
			return {
				...next,
				run: { ...run, queue, skipped: run.skipped.filter((t) => t.key !== target.key) },
			};
		}
		case "reconcile": {
			const now = run && action.targets ? visibleRun(run, action.targets) : run;
			const skipped = new Set(now?.skipped.map((t) => t.key));
			const kept = notices.filter((n) => n.kind !== "skip" || skipped.has(n.target.key));
			return now === run && kept.length === notices.length
				? state
				: { ...state, run: now, notices: kept };
		}
	}
}
