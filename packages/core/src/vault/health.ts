import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { Entry, LoginRisk } from "../hooks/useVault";
import { isWeakScore, type StrengthScore } from "../util/password-strength";
import { BREACH_RECHECK_MS, isBreachCheckDue } from "../util/pwned";
import { launchableUrl } from "../util/url";
import { acceptedRisks, openRisks } from "./risk-acceptance";
import { explicitUriMatch } from "./uri-match";

export type SweepState = "idle" | "running" | "halted";

export interface HttpFinding {
	id: string;
	/** Its place in the login's URLs, which moves when an earlier one goes. */
	index: number;
	/** The same address in the same login, wherever it stands. A hash, never the address. */
	key: string;
}

function httpKey(id: string, urls: readonly string[], index: number) {
	const url = urls[index]!;
	let copy = 0;
	for (let i = 0; i < index; i++) if (urls[i] === url) copy++;
	return `http:${bytesToHex(sha256(new TextEncoder().encode(url)))}:${copy}:${id}`;
}

/** Open findings exclude accepted warnings; `accepted` lists what was accepted, by login. */
export interface VaultHealth {
	atRiskIds: Set<string>;
	breachedIds: Set<string>;
	reusedIds: Set<string>;
	weakIds: Set<string>;
	/** Logins with a current warning that is accepted, and which. */
	accepted: Map<string, LoginRisk[]>;
	groups: ReadonlyMap<string, number>;
	/** Open reuse findings by group. */
	members: Map<number, string[]>;
	http: HttpFinding[];
	itemCount: number;
	loginCount: number;
	passwordCount: number;
	enabled: boolean;
	scored: number;
	checked: number;
	complete: boolean;
	lastChecked: number | undefined;
	nextChange: number;
}

/** The live vault by the list's rule: a warning counts while not accepted for this password. */
export function vaultHealth(
	entries: readonly Entry[],
	scores: ReadonlyMap<string, StrengthScore>,
	groups: ReadonlyMap<string, number>,
	enabled: boolean,
	now: number,
): VaultHealth {
	const atRiskIds = new Set<string>();
	const breachedIds = new Set<string>();
	const reusedIds = new Set<string>();
	const weakIds = new Set<string>();
	/** Logins with a current warning that is accepted, and which. */
	const accepted = new Map<string, LoginRisk[]>();
	const members = new Map<number, string[]>();
	const http: HttpFinding[] = [];
	let itemCount = 0;
	let loginCount = 0;
	let passwordCount = 0;
	let checked = 0;
	let scored = 0;
	let lastChecked: number | undefined;
	let nextChange = Infinity;
	for (const entry of entries) {
		if (entry.archivedAt !== undefined) continue;
		itemCount++;
		if (entry.type !== "login") continue;
		loginCount++;
		const { id, urls } = entry;
		// A malformed imported address must not take down the list. Bare hosts default to HTTPS.
		if (Array.isArray(urls)) {
			for (const [index, url] of urls.entries()) {
				if (typeof url !== "string" || explicitUriMatch(url, entry.urlMatches) === "regex")
					continue;
				if (/^\s*http:\/\//i.test(url) && launchableUrl(url)) {
					http.push({ id, index, key: httpKey(id, urls, index) });
				}
			}
		}
		if (typeof entry.password !== "string" || !entry.password) continue;
		passwordCount++;
		const risks: LoginRisk[] = [];
		const breach = enabled ? entry.breach : undefined;
		if (breach) {
			if (breach.leaked) risks.push("breached");
			const { checkedAt } = breach;
			if (checkedAt > now) nextChange = Math.min(nextChange, checkedAt);
			else {
				lastChecked = Math.max(lastChecked ?? checkedAt, checkedAt);
				if (!isBreachCheckDue(breach, now)) {
					checked++;
					nextChange = Math.min(nextChange, checkedAt + BREACH_RECHECK_MS + 1);
				}
			}
		}
		const group = groups.get(id);
		if (group !== undefined) risks.push("reused");
		const score = scores.get(id);
		if (score !== undefined) {
			scored++;
			if (isWeakScore(score)) risks.push("weak");
		}
		if (!risks.length) continue;
		const open = openRisks(entry, risks);
		if (open.length) atRiskIds.add(id);
		if (open.length < risks.length) {
			const kinds = acceptedRisks(entry);
			accepted.set(
				id,
				risks.filter((kind) => kinds.has(kind)),
			);
		}
		for (const kind of open) {
			if (kind === "breached") breachedIds.add(id);
			else if (kind === "weak") weakIds.add(id);
			else {
				reusedIds.add(id);
				const peers = members.get(group!);
				if (peers) peers.push(id);
				else members.set(group!, [id]);
			}
		}
	}
	const complete =
		enabled && passwordCount > 0 && checked === passwordCount && scored === passwordCount;
	return {
		atRiskIds,
		breachedIds,
		reusedIds,
		weakIds,
		accepted,
		groups,
		members,
		http,
		itemCount,
		loginCount,
		passwordCount,
		enabled,
		scored,
		checked,
		complete,
		lastChecked,
		nextChange,
	};
}

/** An idle sweep does not imply success: some checks may not have been saved. */
export function breachProgress(report: VaultHealth, sweep: SweepState) {
	if (!report.enabled) return "off";
	if (report.checked === report.passwordCount) return "complete";
	return sweep === "idle" ? "pending" : sweep;
}

/** Nothing to warn about and nothing accepted: every check ran and found nothing. */
export function isClean(report: VaultHealth) {
	return report.complete && !report.atRiskIds.size && !report.accepted.size && !report.http.length;
}

/** Whether checks are still to come. Disabled breach checks are a setting, not work to come. */
export function checksPending(report: VaultHealth) {
	if (!report.passwordCount) return false;
	return report.enabled ? !report.complete : report.scored < report.passwordCount;
}

/** The password status pill both the overview and the dashboard show while nothing is at risk. */
export function healthStatus(report: VaultHealth) {
	// First: "only accepted risks remain" is a claim about every password.
	if (checksPending(report)) return "incomplete";
	if (report.accepted.size) return "accepted";
	return report.complete ? "complete" : "scored";
}
