import type {
	IndexEntry,
	LoginIndexEntry,
	LoginIndexUri,
	SubdomainMatchMode,
} from "@core/adapters/autofill";
import { withScheme } from "@core/util/url";
import {
	matchesLegacyUri,
	matchesUri,
	type UriMatchOptions,
	type UriMatchType,
} from "@core/vault/uri-match";
import { etld1 } from "./etld1";

/** eTLD+1 of a hostname; falls back to the raw input for IPs / unknown TLDs. */
export function registrableDomain(hostname: string): string {
	return etld1(hostname) ?? hostname;
}

const MATCH_OPTIONS: UriMatchOptions = { registrableDomain };

const FULL_URL_ONLY_MATCHES: ReadonlySet<UriMatchType> = new Set([
	"never",
	"exact",
	"startsWith",
	"regex",
]);

function savedUrlPort(url: string): string {
	try {
		return new URL(withScheme(url)).port;
	} catch {
		return "";
	}
}

function syntheticPageUrl(pageHostname: string, pagePort?: string): string {
	const host =
		pageHostname.includes(":") && !pageHostname.startsWith("[")
			? `[${pageHostname}]`
			: pageHostname;
	if (!pagePort || pagePort === "443") return `https://${host}/`;
	if (pagePort === "80") return `http://${host}/`;
	return `https://${host}:${pagePort}/`;
}

const DEFAULT_PORTS: Readonly<Record<string, string>> = { "http:": "80", "https:": "443" };

/** The port a page is served on: the one its URL names, else its scheme's default. */
export function effectivePort(url: URL): string {
	return url.port || DEFAULT_PORTS[url.protocol] || "";
}

/** Just the fields the hostname policy reads; any LoginIndexEntry satisfies it. */
export interface HostnameMatchable {
	hostnames: string[];
	ports?: string[];
	uris?: LoginIndexUri[];
	subdomainMatch?: SubdomainMatchMode;
}

/**
 * Whether a login entry matches a page under its per-URI match rules (when `uris` and `pageUrl`
 * are present) or its legacy hostname/subdomainMatch policy (default eTLD+1).
 */
function pageEffectivePort(pagePort?: string, pageUrl?: string): string {
	if (pageUrl) {
		try {
			return effectivePort(new URL(pageUrl));
		} catch {}
	}
	return pagePort ?? "";
}

function uriHostMatches(uriUrl: string, pageHost: string, port: string): boolean {
	try {
		const saved = new URL(withScheme(uriUrl));
		if (saved.hostname.toLowerCase() !== pageHost) return false;
		return saved.port === "" || saved.port === port;
	} catch {
		return false;
	}
}

export function hostnameMatches(
	entry: HostnameMatchable,
	pageHostname: string,
	pagePort?: string,
	pageUrl?: string,
): boolean {
	if (entry.uris && entry.uris.length > 0) {
		const target = pageUrl || syntheticPageUrl(pageHostname, pagePort);
		const pageHost = pageHostname.toLowerCase();
		const port = pageEffectivePort(pagePort, pageUrl);
		for (const uri of entry.uris) {
			if (uri.match !== "never") continue;
			if (uriHostMatches(uri.url, pageHost, port)) return false;
		}
		for (const uri of entry.uris) {
			if (uri.match !== undefined) {
				if (!pageUrl && FULL_URL_ONLY_MATCHES.has(uri.match)) continue;
				if (matchesUri(uri.url, uri.match, target, MATCH_OPTIONS)) return true;
			} else if (entry.subdomainMatch === undefined) {
				if (matchesUri(uri.url, "baseDomain", target, MATCH_OPTIONS)) return true;
			} else {
				if (!pageUrl && !pagePort && entry.subdomainMatch === "exact" && savedUrlPort(uri.url)) {
					continue;
				}
				if (matchesLegacyUri(uri.url, entry.subdomainMatch, target, MATCH_OPTIONS)) {
					return true;
				}
			}
		}
		return false;
	}
	const pageHost = pageHostname.toLowerCase();
	const policy = entry.subdomainMatch ?? "etld1";
	// Compute the page side once for this entry's hostnames. Unknown stored policies
	// follow the same eTLD+1 fallback as hostnameMatchesEntry's default branch.
	const pageDomain =
		policy === "exact" || policy === "subdomain" ? pageHost : registrableDomain(pageHost);
	for (const [i, raw] of entry.hostnames.entries()) {
		if (!hostnameMatchesEntry(raw, policy, pageHost, pageDomain)) continue;
		const port = policy === "exact" ? (entry.ports?.[i] ?? "") : "";
		if (port === "" || port === pagePort) return true;
	}
	return false;
}

/** Single-hostname check with the page side precomputed (see hostnameMatches). */
function hostnameMatchesEntry(
	entryHostname: string,
	policy: SubdomainMatchMode,
	pageHost: string,
	pageDomain: string,
): boolean {
	const entryHost = entryHostname.toLowerCase();
	switch (policy) {
		case "exact":
			return entryHost === pageHost;
		case "subdomain":
			return pageHost === entryHost || pageHost.endsWith(`.${entryHost}`);
		default:
			return registrableDomain(entryHost) === pageDomain;
	}
}

const stripWww = (host: string) => (host.startsWith("www.") ? host.slice(4) : host);
const labels = (host: string) => host.split(".").length;

/**
 * How closely a login's saved hosts fit the page, lower first, for ordering the logins a page
 * is offered (#183): the page's own host (0), then its parent domains, nearest first (1, 2,
 * ...), then hosts under it (100+), then siblings that only share its registrable domain. A
 * leading "www." counts as the bare host. Only orders; hostnameMatches decides what is offered.
 */
export function hostSpecificity(hostnames: readonly string[], pageHostname: string): number {
	const page = stripWww(pageHostname.toLowerCase());
	let best = Number.POSITIVE_INFINITY;
	for (const raw of hostnames) {
		const host = stripWww(raw.toLowerCase());
		let score = 1000;
		if (host === page) score = 0;
		else if (page.endsWith(`.${host}`)) score = labels(page) - labels(host);
		else if (host.endsWith(`.${page}`)) score = 100 + labels(host) - labels(page);
		best = Math.min(best, score);
	}
	return best;
}

/** Result of matching a captured credential against the index: identical, new, or update-an-existing.
 *  `others` are the site's logins for other accounts, which the save card can still update. */
export type DedupeOutcome =
	| { kind: "exact" }
	| { kind: "save"; others?: LoginIndexEntry[] }
	| { kind: "update"; candidates: LoginIndexEntry[] };

function hasMatchingUriHost(
	entry: LoginIndexEntry,
	pageHostname: string,
	match: UriMatchType,
	pagePort?: string,
	pageUrl?: string,
): boolean {
	if (!entry.uris) return false;
	const pageHost = pageHostname.toLowerCase();
	const port = pageEffectivePort(pagePort, pageUrl);
	for (const uri of entry.uris) {
		if (uri.match !== match) continue;
		if (uriHostMatches(uri.url, pageHost, port)) return true;
	}
	return false;
}

function hasNeverHost(
	entry: LoginIndexEntry,
	pageHostname: string,
	pagePort?: string,
	pageUrl?: string,
): boolean {
	return hasMatchingUriHost(entry, pageHostname, "never", pagePort, pageUrl);
}

function isHereForUpdate(entry: LoginIndexEntry, hostname: string, pageUrl?: string): boolean {
	if (hostSpecificity(entry.hostnames, hostname) === 0) return true;
	if (!pageUrl || !entry.uris) return false;
	return entry.uris.some(
		(uri) =>
			(uri.match === "exact" || uri.match === "startsWith" || uri.match === "regex") &&
			matchesUri(uri.url, uri.match, pageUrl, MATCH_OPTIONS),
	);
}

/** Classify a captured credential vs the vault index. Null index (locked) degrades to save. */
export function dedupeCapture(
	index: Map<string, IndexEntry> | null,
	hostname: string,
	username: string,
	password: string,
	port?: string,
	pageUrl?: string,
): DedupeOutcome {
	if (!index) return { kind: "save" };
	const candidates: LoginIndexEntry[] = [];
	for (const entry of index.values()) {
		if (entry.type !== "login") continue;
		const identical = sameUsername(entry.username, username) && entry.password === password;
		if (
			identical &&
			(hasNeverHost(entry, hostname, port, pageUrl) ||
				hasMatchingUriHost(entry, hostname, "exact", port, pageUrl))
		) {
			return { kind: "exact" };
		}
		if (!hostnameMatches(entry, hostname, port, pageUrl)) continue;
		if (identical) {
			return { kind: "exact" };
		}
		candidates.push(entry);
	}
	if (candidates.length === 0) return { kind: "save" };
	const sameUser = (e: LoginIndexEntry) => sameUsername(e.username, username);
	// Same-username matches float to the top, then the closest host.
	candidates.sort(
		(a, b) =>
			Number(!sameUser(a)) - Number(!sameUser(b)) ||
			hostSpecificity(a.hostnames, hostname) - hostSpecificity(b.hostnames, hostname),
	);
	// Only a login saved for this very host is offered as an update. Any host under the site can
	// capture a login, and its card follows the tab to the site's other hosts, so one saved for
	// another host is left to the save card's menu, where picking it is a deliberate choice.
	const here = candidates.filter((c) => isHereForUpdate(c, hostname, pageUrl));
	// A password-change page names no account, so every login is a candidate. A username does:
	// its own logins are updates (#334).
	if (!username.trim()) {
		return here.length > 0
			? { kind: "update", candidates: here }
			: { kind: "save", others: candidates };
	}
	const mine = here.filter(sameUser);
	if (mine.length > 0) return { kind: "update", candidates: mine };
	// The site's only login, saved without a username or with this password, is this account
	// renamed or named at last. Among several, that may be another account's: the user picks.
	const only = candidates.length === 1 && here.length === 1 ? here[0]! : null;
	if (only && (!only.username.trim() || only.password === password)) {
		return { kind: "update", candidates: here };
	}
	return { kind: "save", others: candidates };
}

export function sameUsername(a: string, b: string): boolean {
	return a.trim().toLowerCase() === b.trim().toLowerCase();
}
