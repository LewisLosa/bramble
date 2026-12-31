/// <reference types="chrome" />

import type {
	FillPayload,
	IndexEntry,
	LoginIndexEntry,
	MatchSummary,
	QueryResult,
	VaultLabel,
} from "@core/adapters/autofill";

/** The browser never serves the extension's own unlock key; only the macOS AutoFill extension does. */
type BrowserIndexEntry = Exclude<IndexEntry, { type: "unlock-key" }>;

import { AliasError } from "@core/aliases";
import { builtinIcon, cardSite, type SiteIconVars, siteIconVars } from "@core/entry-icons/builtin";
import { identityFillValues } from "@core/identity/fill-values";
import { fullName } from "@core/identity/names";
import {
	type DetailKind,
	detailKind,
	type IdentitySlot,
	isIdentitySlot,
} from "@core/identity/slots";
import { decodeEntriesPayload } from "@core/sync";
import { type AutofillDensity, isAutofillDensity } from "@core/util/autofill-density";
import { type AutofillTrigger, isAutofillTrigger } from "@core/util/autofill-trigger";
import { parseTotp, totpAt } from "@core/util/totp";
import {
	autofillCustomFields,
	identityIndexEntry,
	loginUriProjection,
} from "@core/vault/autofill-index";
import { fillUsername } from "@core/vault/custom-fields";
import { normalizeEntryData } from "@core/vault/entry-normalize";
import { IDENTITY_AUTOFILL_SEEN, reconcileDefaultPasswordManager } from "../browser-saving";
import { CryptoDecryptIndexResultSchema } from "../crypto/messages";
import {
	type DedupeOutcome,
	dedupeCapture as dedupeCaptureFn,
	effectivePort,
	hostnameMatches,
	hostSpecificity,
	registrableDomain,
} from "../dedupe";
import { lastNormalWindow } from "../normal-window";
import { api } from "../platform-api";
import { isExtensionSender } from "../sender";
import { aliasAvailable, createAlias } from "./alias";
import {
	type DesktopFill,
	linkIsHeld,
	onDesktopFillRequest,
	reportActiveTab,
} from "./desktop-link";
import {
	noteShortcutLogin,
	shortcutGrantLive,
	shortcutLogin,
	spendShortcutGrant,
} from "./fill-shortcut";
import {
	armLaunchGrant,
	grantCovers,
	LAUNCH_VIEW_GRACE_MS,
	type LaunchGrant,
	liveLaunchGrant,
	spendLaunchGrant,
} from "./launch-fill";
import { sendToOffscreen } from "./offscreen-client";
import { generateSuggestion } from "./password-gen";
import {
	getAutofillDensity,
	getAutofillEnabled,
	getAutofillIconHintSeen,
	getAutofillTrigger,
	markAutofillIconHintSeen,
} from "./prefs";
import { extensionOnly, type MessageEnvelope, on } from "./router";
import { noteFilledFrom } from "./save-vault";
import {
	type AutofillSessionOwner,
	anyVaultOpen,
	autofillSessionIsCurrent,
	autofillSessionIsStable,
	autofillSessionOwner,
	autofillSessionOwnerIsCurrent,
	autofillSessionSnapshot,
	getActiveVaultId,
	scheduleAutoLock,
	vaultLocked,
} from "./session";
import { bytesToBase64, readAndDecodeVault } from "./vault-io";
import {
	type EntryRef,
	listedVaultLabels,
	splitRowId,
	vaultRowId,
	vaultsForPages,
} from "./vault-rows";
import { openVaultIds } from "./vek-store";
import { armViewGrace } from "./view-lock";

// In-memory caches, one per open vault. A decrypted autofill index is never persisted (plaintext
// secrets); there is none after a SW restart until the popup re-pushes it via
// AUTOFILL_SET_INDEX or it is rebuilt from disk while the VEK is cached. Its
// owner is as important as its contents: an older async rebuild must never be
// usable (or publishable) after its vault locked, unlocked or changed key.
type AutofillIndexCache = Readonly<{
	owner: AutofillSessionOwner;
	entries: Map<string, BrowserIndexEntry>;
}>;

const indexes = new Map<string, AutofillIndexCache>();
// Moves on when a vault's index is replaced or dropped, so a rebuild that began before can't land
// after. Never reset, or a dropped vault's old rebuild would match again.
const revisions = new Map<string, number>();
const revisionOf = (vaultId: string): number => revisions.get(vaultId) ?? 0;
const hydrations = new Map<
	string,
	Readonly<{ owner: AutofillSessionOwner; revision: number; promise: Promise<boolean> }>
>();

/**
 * The card last filled in a tab, so the rest of that page's card boxes default to it.
 *
 * A hosted-fields checkout (Shopify, Braintree, Adyen) puts each box in its own cross-origin
 * frame, and each frame fills only its own inputs: one pick fills the number and the expiry and
 * CVV frames still come up listing every stored card, top of the list first. That is how a Visa
 * number can end up beside another card's CVV.
 *
 * An ID only, in memory, tab-scoped, and never pushed: it rides the frame's own query response
 * (the same one already carrying that id in `cards`), so no frame learns anything by not asking
 * and the "results are never tab-addressed" rule stands. Bound to the unlocked session of the
 * card's vault, so that vault's lock or a navigation ends it.
 */
const CARD_CARRY_TTL_MS = 5 * 60_000;
type CardCarry = Readonly<{
	owner: AutofillSessionOwner;
	tabId: number;
	entryId: string;
	expiresAt: number;
}>;
let cardCarry: CardCarry | null = null;

/** Remember a card fill so the tab's other frames can default to it. */
function rememberCardCarry({ vaultId, entryId }: EntryRef, tabId?: number): void {
	if (tabId === undefined) return;
	const owner = autofillSessionOwner(vaultId);
	if (!owner) return;
	cardCarry = { owner, tabId, entryId, expiresAt: Date.now() + CARD_CARRY_TTL_MS };
}

/** The carried card for `tabId`, dropping a carry that has expired or outlived its session. */
function carriedCard(tabId?: number): EntryRef | null {
	if (!cardCarry) return null;
	if (Date.now() > cardCarry.expiresAt || !autofillSessionOwnerIsCurrent(cardCarry.owner)) {
		cardCarry = null;
		return null;
	}
	if (tabId === undefined || cardCarry.tabId !== tabId) return null;
	return { vaultId: cardCarry.owner.vaultId, entryId: cardCarry.entryId };
}

/** A carry belongs to one page in one tab: a navigation or a closed tab ends it. */
function watchCardCarry(): void {
	// Optional, like watchActiveTab's listeners: a host without tab events loses the default,
	// which the TTL and the session check already bound anyway.
	api.tabs.onUpdated?.addListener((tabId, change) => {
		if (change.url && cardCarry?.tabId === tabId) cardCarry = null;
	});
	api.tabs.onRemoved?.addListener((tabId) => {
		if (cardCarry?.tabId === tabId) cardCarry = null;
	});
}
watchCardCarry();

/** The entry last filled on a site (its registrable domain), so the next visit's list leads with
 *  it. Opaque ids only, kept for the browser session and dropped when their vault locks. One for
 *  logins and one for identities. */
type SiteCarryRecord = EntryRef & Readonly<{ at: number }>;
const SITE_CARRY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_SITE_CARRIES = 100;

function siteCarry(storageKey: string) {
	const carries = new Map<string, SiteCarryRecord>();
	let hydrated: Promise<void> | null = null;
	/** Load the session-backed map once. A stored entry never replaces one this worker already wrote. */
	const hydrate = (): Promise<void> => {
		if (hydrated) return hydrated;
		hydrated = (async () => {
			try {
				const stored = (await api.storage.session.get(storageKey))[storageKey];
				if (!stored || typeof stored !== "object") return;
				for (const [site, value] of Object.entries(stored as Record<string, unknown>)) {
					if (!site || !value || typeof value !== "object") continue;
					const { vaultId, entryId, at } = value as Partial<SiteCarryRecord>;
					if (
						typeof vaultId !== "string" ||
						typeof entryId !== "string" ||
						typeof at !== "number"
					) {
						continue;
					}
					if (!carries.has(site)) carries.set(site, { vaultId, entryId, at });
				}
			} catch {}
		})();
		return hydrated;
	};
	void hydrate();
	const persist = async (): Promise<void> => {
		try {
			await hydrate();
			await api.storage.session.set({ [storageKey]: Object.fromEntries(carries) });
		} catch {}
	};
	return {
		/** Remember a fill for its registrable domain, evicting the least recently written site. */
		remember({ vaultId, entryId }: EntryRef, hostname: string): void {
			const site = registrableDomain(hostname);
			if (!site) return;
			// Delete-then-set moves the site to the tail, so the cap evicts the site written longest ago.
			carries.delete(site);
			carries.set(site, { vaultId, entryId, at: Date.now() });
			while (carries.size > MAX_SITE_CARRIES) {
				const oldest = carries.keys().next().value;
				if (oldest === undefined) break;
				carries.delete(oldest);
			}
			void persist();
		},
		/** The carried entry for `hostname`, dropping one whose vault has closed or past its TTL. */
		async carried(hostname: string): Promise<EntryRef | null> {
			await hydrate();
			const site = registrableDomain(hostname);
			if (!site) return null;
			const carry = carries.get(site);
			if (!carry) return null;
			if (!autofillSessionOwner(carry.vaultId) || Date.now() - carry.at > SITE_CARRY_TTL_MS) {
				carries.delete(site);
				return null;
			}
			return carry;
		},
		/** One vault closed, and the others are still open. */
		async forget(vaultId: string): Promise<void> {
			await hydrate();
			for (const [site, carry] of carries) if (carry.vaultId === vaultId) carries.delete(site);
			await persist();
		},
		clear(): void {
			carries.clear();
			void Promise.resolve(api.storage.session?.remove?.(storageKey)).catch(() => {});
		},
	};
}

const loginCarry = siteCarry("autofill.loginCarry");
const identityCarry = siteCarry("autofill.identityCarry");

/**
 * A pick's leave to ask again for fields that appear after it: a region list drawn once the
 * country is written, an address revealed by a postal code lookup. Only from the same tab and
 * frame, for the same entry, for the kinds of detail the pick named, within 3 seconds, in the
 * session that made it. Memory only.
 */
const PICK_TOKEN_TTL_MS = 3000;
const MAX_PICK_TOKENS = 64;
type PickToken = Readonly<{
	owner: AutofillSessionOwner;
	tabId: number;
	frameId: number;
	/** The entry as the page's row named it. */
	rowId: string;
	kinds: ReadonlySet<DetailKind>;
	expiresAt: number;
}>;
const pickTokens = new Map<string, PickToken>();

function issuePickToken(
	vaultId: string,
	rowId: string,
	slots: readonly IdentitySlot[],
	sender: chrome.runtime.MessageSender,
): string | undefined {
	const owner = autofillSessionOwner(vaultId);
	const tabId = sender.tab?.id;
	if (!owner || tabId === undefined) return undefined;
	const now = Date.now();
	for (const [token, pick] of pickTokens) if (now > pick.expiresAt) pickTokens.delete(token);
	while (pickTokens.size >= MAX_PICK_TOKENS) {
		const oldest = pickTokens.keys().next().value;
		if (oldest === undefined) break;
		pickTokens.delete(oldest);
	}
	const token = bytesToBase64(crypto.getRandomValues(new Uint8Array(16)))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
	pickTokens.set(token, {
		owner,
		tabId,
		frameId: sender.frameId ?? 0,
		rowId,
		kinds: new Set(slots.map(detailKind)),
		expiresAt: now + PICK_TOKEN_TTL_MS,
	});
	return token;
}

/** The pick `token` stands for, while it holds for this sender and entry. */
function heldPick(
	token: string,
	rowId: string,
	sender: chrome.runtime.MessageSender,
): PickToken | null {
	const pick = pickTokens.get(token);
	if (!pick) return null;
	if (Date.now() > pick.expiresAt || !autofillSessionOwnerIsCurrent(pick.owner)) {
		pickTokens.delete(token);
		return null;
	}
	if (
		pick.tabId !== sender.tab?.id ||
		pick.frameId !== (sender.frameId ?? 0) ||
		pick.rowId !== rowId
	) {
		return null;
	}
	return pick;
}

/** The slots a follow-up may have: those of a kind its pick named. Null when the token doesn't
 *  hold for this sender and entry. */
function followUpSlots(
	token: string,
	rowId: string,
	slots: readonly IdentitySlot[],
	sender: chrome.runtime.MessageSender,
): IdentitySlot[] | null {
	const pick = heldPick(token, rowId, sender);
	return pick ? slots.filter((slot) => pick.kinds.has(detailKind(slot))) : null;
}

/** A vault's live index (the active one's by default), only if it belongs to its current session. */
function currentIndex(
	vaultId: string | null = getActiveVaultId(),
): Map<string, BrowserIndexEntry> | null {
	const cached = vaultId === null ? undefined : indexes.get(vaultId);
	if (!cached) return null;
	if (autofillSessionOwnerIsCurrent(cached.owner)) return cached.entries;
	// Drop stale plaintext as soon as it is observed.
	dropIndex(cached.owner.vaultId);
	return null;
}

function publishIndex(
	owner: AutofillSessionOwner,
	revision: number,
	entries: Map<string, BrowserIndexEntry>,
): boolean {
	if (revisionOf(owner.vaultId) !== revision || !autofillSessionOwnerIsCurrent(owner)) return false;
	indexes.set(owner.vaultId, { owner, entries });
	return true;
}

// Earlier versions kept every saved login's hostname in plain text, to tell a page while locked
// whether the user had a login on it. Nothing reads or writes it now.
void api.storage.local.remove("autofill.knownHostnames").catch((e) => {
	console.warn("[bramble:bg] removing the old hostname list failed", e);
});

/** Note the first index with an identity in it: from then on the default-manager switch takes the
 *  browser's address autofill too, so its dropdown stays out of the identity menu's way. */
async function noteIdentities(entries: Iterable<{ type: string }>): Promise<void> {
	if (![...entries].some((entry) => entry.type === "identity")) return;
	try {
		const stored = (await api.storage.local.get(IDENTITY_AUTOFILL_SEEN))[IDENTITY_AUTOFILL_SEEN];
		if (stored === true) return;
		await api.storage.local.set({ [IDENTITY_AUTOFILL_SEEN]: true });
		void reconcileDefaultPasswordManager();
	} catch {}
}

function dropIndex(vaultId: string): void {
	indexes.delete(vaultId);
	revisions.set(vaultId, revisionOf(vaultId) + 1);
}

/** One vault closed: its index goes, and what pages were to be offered from it. */
export function forgetVault(vaultId: string): void {
	dropIndex(vaultId);
	if (cardCarry?.owner.vaultId === vaultId) cardCarry = null;
	void loginCarry.forget(vaultId);
	void identityCarry.forget(vaultId);
	for (const [token, pick] of pickTokens) {
		if (pick.owner.vaultId === vaultId) pickTokens.delete(token);
	}
}

/** Drop every index (called on lock). */
export function clearIndex(): void {
	// A rebuild under way has no index yet, and must not land one after this.
	for (const vaultId of [...indexes.keys(), ...hydrations.keys()]) dropIndex(vaultId);
	cardCarry = null;
	loginCarry.clear();
	identityCarry.clear();
	pickTokens.clear();
}

/** An entry in its vault's index, or undefined when either isn't there. */
export function getIndexEntry({ vaultId, entryId }: EntryRef): BrowserIndexEntry | undefined {
	return currentIndex(vaultId)?.get(entryId);
}

/** Insert a freshly-saved login into its vault's live index. */
export function addLoginEntry(vaultId: string, entry: LoginIndexEntry): void {
	currentIndex(vaultId)?.set(entry.id, entry);
}

/** Overwrite a login's cached username/password after a corner-prompt update. */
export function updateLoginCredentials(
	{ vaultId, entryId }: EntryRef,
	username: string,
	password: string,
): void {
	const index = currentIndex(vaultId);
	const entry = index?.get(entryId);
	if (entry && entry.type === "login") {
		index?.set(entryId, { ...entry, username, password });
	}
}

/** Classify a captured credential against these vaults' live indexes (none degrades to save). The
 * logins it names have row ids. */
export function dedupeCapture(
	vaultIds: readonly string[],
	hostname: string,
	username: string,
	password: string,
	port?: string,
	pageUrl?: string,
): DedupeOutcome {
	const logins = new Map<string, LoginIndexEntry>();
	for (const vaultId of vaultIds) {
		for (const entry of currentIndex(vaultId)?.values() ?? []) {
			if (entry.type !== "login") continue;
			const id = vaultRowId({ vaultId, entryId: entry.id });
			logins.set(id, { ...entry, id });
		}
	}
	return dedupeCaptureFn(logins, hostname, username, password, port, pageUrl);
}

/** Which of `vaultIds` hold a login for the site. */
export function vaultsWithLoginFor(
	vaultIds: readonly string[],
	hostname: string,
	port?: string,
	pageUrl?: string,
): string[] {
	return vaultIds.filter((vaultId) =>
		[...(currentIndex(vaultId)?.values() ?? [])].some(
			(entry) => entry.type === "login" && hostnameMatches(entry, hostname, port, pageUrl),
		),
	);
}

/** Masked card label for the dropdown, e.g. "Visa •••• 1234". */
function cardSecondary(entry: Extract<BrowserIndexEntry, { type: "card" }>): string {
	const last4 = entry.number.replace(/\D/g, "").slice(-4);
	const tail = last4 ? `•••• ${last4}` : "";
	return [entry.brand, tail].filter(Boolean).join(" ");
}

/** A row's built-in icon (docs/entry-icons.md), for a login's first site or a card's network. */
function menuIcon(site: string | undefined): { icon: SiteIconVars } | Record<string, never> {
	const icon = site ? builtinIcon(site) : null;
	return icon ? { icon: siteIconVars(icon) } : {};
}

/** The site a login is for: its first web address's host, else its first passkey's relying party. */
const loginSite = (entry: LoginIndexEntry) => entry.hostnames[0] ?? entry.passkeys?.[0]?.rpId;

/** An identity's second line in the list: its name and city, else its email (Task 1.7's row rule;
 *  the list draws its own fallback label). */
function identitySecondary(entry: Extract<BrowserIndexEntry, { type: "identity" }>): string {
	const name = fullName(entry.person);
	const city = entry.address?.city?.trim();
	return [name, city].filter(Boolean).join(" · ") || entry.email || "";
}

/** What a page is told while the autofill switch is off: nothing to show, and don't ask again.
 * Deliberately not `locked`, which would put the "unlock to autofill" row back on screen. */
function disabledResult(trigger: AutofillTrigger, density: AutofillDensity): QueryResult {
	return {
		logins: [],
		cards: [],
		otps: [],
		locked: false,
		disabled: true,
		trigger,
		density,
	};
}

type FieldKinds = {
	hasLogin: boolean;
	hasCard: boolean;
	hasOtp: boolean;
	hasIdentity?: boolean;
};

/** Build the autofill match list for a hostname from one vault, or a locked result if no VEK. */
function queryResult(
	hostname: string,
	port: string | undefined,
	{ hasLogin, hasCard, hasOtp, hasIdentity = false }: FieldKinds,
	vaultId: string | null = getActiveVaultId(),
	pageUrl?: string,
): QueryResult {
	const index = currentIndex(vaultId);
	// Locked, every site gets the same answer: nothing about what the vault holds.
	if (!index) return { logins: [], cards: [], otps: [], locked: true };
	const logins: MatchSummary[] = [];
	const cards: MatchSummary[] = [];
	const otps: MatchSummary[] = [];
	const identities: MatchSummary[] = [];
	const rank = new Map<string, number>();
	for (const entry of index.values()) {
		if (entry.type === "login") {
			if (!hostnameMatches(entry, hostname, port, pageUrl)) continue;
			rank.set(entry.id, hostSpecificity(entry.hostnames, hostname));
			if (hasLogin) {
				logins.push({
					id: entry.id,
					name: entry.name,
					secondary: entry.username,
					autofillEnabled: entry.autofillEnabled,
					autoSubmit: entry.autoSubmit,
					...menuIcon(loginSite(entry)),
				});
			}
			if (hasOtp) {
				otps.push({
					id: entry.id,
					name: entry.name,
					secondary: entry.username,
					autofillEnabled: entry.autofillEnabled,
					...(entry.totp ? {} : { noCode: true }),
					...menuIcon(loginSite(entry)),
				});
			}
		} else if (entry.type === "card") {
			// Cards are not hostname-scoped: offered on any payment form (see docs/autofill.md).
			if (hasCard) {
				cards.push({
					id: entry.id,
					name: entry.name,
					secondary: cardSecondary(entry),
					...menuIcon(cardSite(entry)),
				});
			}
		} else if (entry.type === "identity") {
			// Nor are identities: offered on any identity form.
			if (hasIdentity) {
				identities.push({ id: entry.id, name: entry.name, secondary: identitySecondary(entry) });
			}
		}
	}
	// The page's own host first, then the nearest (#183). Stable, so ties keep vault order.
	const closest = (a: MatchSummary, b: MatchSummary) =>
		(rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0);
	logins.sort(closest);
	otps.sort((a, b) => Number(!!a.noCode) - Number(!!b.noCode) || closest(a, b));
	const result: QueryResult = {
		logins,
		cards,
		otps,
		locked: false,
	};
	if (hasIdentity) result.identities = identities.sort((a, b) => a.name.localeCompare(b.name));
	return result;
}

/** The match lists of several open vaults as one: a group per vault, in the order given, each row
 * naming its vault. With one vault it is that vault's own list. A vault with nothing for the page
 * isn't named to it. */
function mergedResult(
	hostname: string,
	port: string | undefined,
	kinds: FieldKinds,
	vaultIds: readonly string[],
	labels: ReadonlyMap<string, VaultLabel>,
	pageUrl?: string,
): QueryResult {
	if (vaultIds.length < 2) {
		return queryResult(hostname, port, kinds, vaultIds[0] ?? null, pageUrl);
	}
	const parts = vaultIds
		.map((vaultId) => ({ vaultId, of: queryResult(hostname, port, kinds, vaultId, pageUrl) }))
		.filter(({ of }) =>
			[of.logins, of.cards, of.otps, of.identities].some((rows) => rows && rows.length > 0),
		);
	const rows = (list: (part: QueryResult) => MatchSummary[] | undefined): MatchSummary[] =>
		parts.flatMap(({ vaultId, of }, vault) =>
			(list(of) ?? []).map((row) => ({
				...row,
				id: vaultRowId({ vaultId, entryId: row.id }),
				vault,
			})),
		);
	return {
		logins: rows((part) => part.logins),
		cards: rows((part) => part.cards),
		otps: rows((part) => part.otps),
		...(kinds.hasIdentity ? { identities: rows((part) => part.identities) } : {}),
		vaults: parts.map(({ vaultId }) => labels.get(vaultId) ?? { name: "" }),
		locked: false,
	};
}

/** What a list drawn from `vaultIds` calls an entry, when it is one of `rows`. */
function rowFor(
	vaultIds: readonly string[],
	rows: readonly MatchSummary[],
	ref: EntryRef | null,
): string | null {
	if (!ref || !vaultIds.includes(ref.vaultId)) return null;
	const id = vaultIds.length > 1 ? vaultRowId(ref) : ref.entryId;
	return rows.some((row) => row.id === id) ? id : null;
}

/**
 * The live code for an authenticator key, or undefined when there is no key or it will not
 * parse. Every path that fills a one-time code goes through this: what an index holds is the
 * seed, and the only part of it a page may ever see is the digits it is standing in for.
 */
function liveTotpCode(key: string | null | undefined): string | undefined {
	const parsed = parseTotp(key);
	return parsed ? totpAt(parsed.totp).code : undefined;
}

/** An entry's fill payload. TOTP is computed live; the seed never ships. */
function fillOf(entry: BrowserIndexEntry): FillPayload {
	if (entry.type === "login") {
		return {
			kind: "login",
			username: entry.username,
			password: entry.password,
			totp: liveTotpCode(entry.totp),
			autoSubmit: entry.autoSubmit,
			customFields: entry.customFields,
		};
	}
	if (entry.type !== "card") throw new Error(`entry not fillable here: ${entry.id}`);
	return {
		kind: "card",
		cardholderName: entry.cardholderName,
		number: entry.number,
		expMonth: entry.expMonth,
		expYear: entry.expYear,
		cvv: entry.cvv,
		customFields: entry.customFields,
	};
}

type Chosen = EntryRef & Readonly<{ entry: BrowserIndexEntry }>;

/** The entry a row names, in the vault it names. A row from when one vault was open names none: then
 * it is looked for in the vault on screen first. */
function entryForRow(rowId: string): Chosen | null {
	const { vaultId, entryId } = splitRowId(rowId);
	for (const id of vaultId === null ? openVaultIds() : [vaultId]) {
		const entry = currentIndex(id)?.get(entryId);
		if (entry) return { vaultId: id, entryId, entry };
	}
	return null;
}

/** Verified page URL for a content-script sender, or null when none can be derived. */
function senderUrl(sender: chrome.runtime.MessageSender): URL | null {
	try {
		const src = sender.origin ?? sender.url ?? sender.tab?.url ?? "";
		if (src) return new URL(src);
	} catch {}
	return null;
}

/**
 * Whether the sending frame is the same site as its tab's top page, which may then host its
 * picker: hosted there, the top page can read the picker's presence and height off its own DOM.
 * From the browser's account of the sender; false whenever that account is incomplete.
 */
export function sameSiteAsTop(sender: chrome.runtime.MessageSender): boolean {
	if (sender.frameId === 0) return true;
	try {
		const frame = new URL(sender.origin ?? sender.url ?? "");
		const top = new URL(sender.tab?.url ?? "");
		return (
			frame.protocol === top.protocol &&
			registrableDomain(frame.hostname) === registrableDomain(top.hostname)
		);
	} catch {
		return false;
	}
}

/** Content-script-only requests must have a browser-verified page sender. */
function pageSenderUrl(sender: chrome.runtime.MessageSender): URL | null {
	if (isExtensionSender(sender) || sender.tab?.id === undefined) return null;
	const url = senderUrl(sender);
	return url?.hostname ? url : null;
}

function pageSenderHostname(sender: chrome.runtime.MessageSender): string | null {
	return pageSenderUrl(sender)?.hostname ?? null;
}

function validQueryFlags(message: any): boolean {
	return ["hasLogin", "hasCard", "hasOtp", "hasIdentity"].every(
		(key) => !(key in message) || typeof message[key] === "boolean",
	);
}

/** A vault's id, an entry's, and the slash between them. */
const MAX_ROW_ID = 513;

function validSelectPayload(payload: unknown): payload is {
	entryId: string;
	isAuto?: boolean;
	otpOnly?: boolean;
	/** An identity pick: the slots its section asks for, the page's languages, and for a
	 *  follow-up the first pick's token. */
	slots?: IdentitySlot[];
	langs?: string[];
	followUp?: string;
	/** Chosen by the fill shortcut, not picked by the user. */
	shortcut?: boolean;
} {
	if (!payload || typeof payload !== "object") return false;
	const p = payload as Record<string, unknown>;
	return (
		typeof p.entryId === "string" &&
		p.entryId.length > 0 &&
		p.entryId.length <= MAX_ROW_ID &&
		(p.isAuto === undefined || typeof p.isAuto === "boolean") &&
		(p.otpOnly === undefined || typeof p.otpOnly === "boolean") &&
		(p.shortcut === undefined || typeof p.shortcut === "boolean") &&
		(p.slots === undefined ||
			(Array.isArray(p.slots) &&
				p.slots.length >= 1 &&
				p.slots.length <= 40 &&
				p.slots.every(isIdentitySlot))) &&
		(p.langs === undefined ||
			(Array.isArray(p.langs) &&
				p.langs.length <= 6 &&
				p.langs.every((lang) => typeof lang === "string" && lang.length <= 35))) &&
		(p.followUp === undefined ||
			(typeof p.followUp === "string" && p.followUp.length > 0 && p.followUp.length <= 64))
	);
}

function validSessionCapability(value: unknown): value is AutofillSessionOwner {
	if (!value || typeof value !== "object") return false;
	const capability = value as Record<string, unknown>;
	return (
		typeof capability.vaultId === "string" &&
		capability.vaultId.length > 0 &&
		capability.vaultId.length <= 256 &&
		typeof capability.token === "string" &&
		capability.token.length > 0 &&
		capability.token.length <= 256
	);
}

function validSetIndexPayload(payload: unknown): payload is {
	entries: IndexEntry[];
	owner: AutofillSessionOwner;
} {
	if (!payload || typeof payload !== "object") return false;
	const value = payload as Record<string, unknown>;
	return Array.isArray(value.entries) && validSessionCapability(value.owner);
}

function validClearIndexPayload(payload: unknown): payload is { owner: AutofillSessionOwner } {
	if (!payload || typeof payload !== "object") return false;
	return validSessionCapability((payload as Record<string, unknown>).owner);
}

function senderPageUrl(sender: chrome.runtime.MessageSender, originUrl: URL): string | undefined {
	try {
		const raw = sender.frameId === 0 ? (sender.tab?.url ?? sender.url) : sender.url;
		if (!raw) return undefined;
		const parsed = new URL(raw);
		return parsed.origin === originUrl.origin ? parsed.href : undefined;
	} catch {
		return undefined;
	}
}

/** The entry a page picked. A login may be filled only on a page its hostname matches; cards and
 *  identities are site-agnostic. See docs/autofill.md. */
function authorizeFill(rowId: string, page: URL, pageUrl?: string): Chosen {
	const chosen = entryForRow(rowId);
	if (!chosen) throw new Error(`entry not found: ${rowId}`);
	const { entry } = chosen;
	if (
		entry.type === "login" &&
		!hostnameMatches(entry, page.hostname, effectivePort(page), pageUrl)
	) {
		throw new Error("entry is not offered on this origin");
	}
	return chosen;
}

/** Build and publish one index only if its vault/key session still owns the cache. */
async function hydrateIndexForOwner(
	owner: AutofillSessionOwner,
	revision: number,
): Promise<boolean> {
	try {
		const blob = await readAndDecodeVault(owner.vaultId);
		if (blob.entriesCiphertext.length === 0) {
			return publishIndex(owner, revision, new Map());
		}
		const outerResp = await sendToOffscreen({
			type: "CRYPTO_DECRYPT_OUTER",
			vaultId: owner.vaultId,
			payload: {
				iv: bytesToBase64(blob.entriesIv),
				ciphertext: bytesToBase64(blob.entriesCiphertext),
			},
		});
		if (!outerResp.ok || typeof outerResp.data !== "string") return false;
		// The outer payload is `{entries, tombstones}` (see core/sync/entries-payload); parsing it
		// as a bare array threw and left the index null, so every query answered "vault locked".
		const { entries: encryptedEntries } = decodeEntriesPayload(outerResp.data);
		const newIndex = new Map<string, BrowserIndexEntry>();
		// One VEK-scoped round-trip, with per-entry failures and explicit identity.
		const batchResp = await sendToOffscreen({
			type: "CRYPTO_DECRYPT_INDEX",
			vaultId: owner.vaultId,
			payload: {
				entries: encryptedEntries.map((enc) => ({
					id: enc.id,
					ciphertext: enc.ciphertext,
					iv: enc.iv,
					wrappedDek: enc.wrappedDek,
					dekIv: enc.dekIv,
				})),
			},
		});
		if (!batchResp.ok) return false;
		const parsed = CryptoDecryptIndexResultSchema.safeParse(batchResp.data);
		if (!parsed.success || parsed.data.length !== encryptedEntries.length) return false;
		const plaintexts = new Map(parsed.data.map((result) => [result.id, result.plaintext]));
		if (!encryptedEntries.every((enc) => plaintexts.has(enc.id))) return false;
		for (const enc of encryptedEntries) {
			const plaintext = plaintexts.get(enc.id);
			if (typeof plaintext !== "string") continue;
			let data: ReturnType<typeof normalizeEntryData>;
			try {
				data = normalizeEntryData(JSON.parse(plaintext));
			} catch {
				continue;
			}
			// Archived entries never reach autofill. This repeats the rule in core's
			// toAutofillIndex rather than sharing it, because this path projects the
			// decrypted entry itself instead of consuming that index.
			if (data.archivedAt !== undefined) continue;
			const projectedCustomFields = autofillCustomFields(data.customFields);
			if (data.type === "login") {
				const { hostnames, ports, uris } = loginUriProjection({
					urls: data.urls.filter((u): u is string => !!u),
					urlMatches: data.urlMatches,
				});
				newIndex.set(enc.id, {
					type: "login",
					id: enc.id,
					hostnames,
					ports,
					uris,
					name: data.name,
					username: fillUsername(data),
					password: data.password,
					totp: data.totp,
					customFields: projectedCustomFields,
					autofillEnabled: data.autofillEnabled,
					autoSubmit: data.autoSubmit,
					subdomainMatch: data.subdomainMatch,
				});
			} else if (data.type === "card") {
				newIndex.set(enc.id, {
					type: "card",
					id: enc.id,
					name: data.name,
					brand: data.brand,
					cardholderName: data.cardholderName,
					number: data.number,
					expMonth: data.expMonth,
					expYear: data.expYear,
					cvv: data.cvv,
					customFields: projectedCustomFields,
				});
			} else if (data.type === "identity") {
				// Core's projection, so an identity's custom fields stay out here too.
				newIndex.set(enc.id, identityIndexEntry({ ...data, id: enc.id }));
			}
			// Notes / ssh-keys are not autofillable.
		}
		if (!publishIndex(owner, revision, newIndex)) return false;
		await noteIdentities(newIndex.values());
		// A transition during that await makes this result unavailable to callers; the next
		// reader will discard the no-longer-owned plaintext index.
		return autofillSessionOwnerIsCurrent(owner);
	} catch (e) {
		console.warn("[bramble:bg] hydrateAutofillIndexFromDisk failed", e);
		return false;
	}
}

/** Rebuild an open vault's index after an SW restart (the active one's by default). Concurrent
 * readers share one build. */
export async function hydrateAutofillIndexFromDisk(vaultId?: string): Promise<boolean> {
	const owner = autofillSessionOwner(vaultId);
	if (!owner) return false;
	if (currentIndex(owner.vaultId) !== null) return true;
	const revision = revisionOf(owner.vaultId);
	const running = hydrations.get(owner.vaultId);
	if (running && running.revision === revision && running.owner.token === owner.token) {
		return running.promise;
	}
	const promise = hydrateIndexForOwner(owner, revision).finally(() => {
		if (hydrations.get(owner.vaultId)?.promise === promise) hydrations.delete(owner.vaultId);
	});
	hydrations.set(owner.vaultId, { owner, revision, promise });
	return promise;
}

/** Rebuild an open vault's index over the one it has. One that can't be read leaves that in place. */
export async function refreshAutofillIndex(vaultId: string): Promise<void> {
	const owner = autofillSessionOwner(vaultId);
	if (owner) await hydrateIndexForOwner(owner, revisionOf(vaultId));
}

/** Bring up every open vault's index, for a page that may draw on any of them. */
export async function hydrateOpenIndexes(): Promise<void> {
	await Promise.all(openVaultIds().map((vaultId) => hydrateAutofillIndexFromDisk(vaultId)));
}

// --- Handlers ---

async function autofillSetIndex(
	message: any,
	sender: chrome.runtime.MessageSender,
): Promise<MessageEnvelope> {
	if (!isExtensionSender(sender)) return { ok: false, error: "forbidden" };
	if (!validSetIndexPayload(message.payload)) return { ok: false, error: "invalid_request" };
	const { entries, owner } = message.payload;
	if (!autofillSessionOwnerIsCurrent(owner)) return { ok: false, error: "unavailable" };
	const index = new Map<string, BrowserIndexEntry>();
	for (const entry of entries) {
		if (entry.type === "unlock-key") continue;
		index.set(entry.id, entry);
	}
	dropIndex(owner.vaultId);
	indexes.set(owner.vaultId, { owner, entries: index });
	await noteIdentities(index.values());
	await scheduleAutoLock(owner.vaultId);
	return autofillSessionOwnerIsCurrent(owner)
		? { ok: true, data: null }
		: { ok: false, error: "unavailable" };
}

async function autofillClearIndex(
	message: any,
	sender: chrome.runtime.MessageSender,
): Promise<MessageEnvelope> {
	if (!isExtensionSender(sender)) return { ok: false, error: "forbidden" };
	// Lock is intentionally idempotent: crypto.lock zeroizes first, so the view can no longer
	// acquire a capability for its follow-up cache cleanup. An ownerless clear is safe only then;
	// while unlocked every clear remains capability-bound to reject stale ABA messages.
	if (message.payload === undefined && vaultLocked()) {
		// Closed by its own timer, its index is gone already, and the other vaults keep theirs.
		if (!anyVaultOpen()) clearIndex();
		return { ok: true, data: null };
	}
	if (!validClearIndexPayload(message.payload)) return { ok: false, error: "invalid_request" };
	if (!autofillSessionOwnerIsCurrent(message.payload.owner)) {
		return { ok: false, error: "unavailable" };
	}
	dropIndex(message.payload.owner.vaultId);
	return { ok: true, data: null };
}

async function autofillFind(
	message: any,
	sender: chrome.runtime.MessageSender,
): Promise<MessageEnvelope> {
	// Adapter path trusts the body's hostname; restrict to extension pages.
	if (!isExtensionSender(sender)) return { ok: false, error: "forbidden" };
	const { hostname, hasLogin, hasCard, hasOtp } = message.payload as {
		hostname: string;
		hasLogin?: boolean;
		hasCard?: boolean;
		hasOtp?: boolean;
	};
	const kinds = {
		hasLogin: hasLogin !== false,
		hasCard: hasCard === true,
		hasOtp: hasOtp === true,
	};
	const owner = autofillSessionOwner();
	// A locked view may receive only the non-secret locked-state hint. It must not become an
	// unlocked summary request if an unlock races its hydration await.
	if (!owner) {
		return vaultLocked()
			? { ok: true, data: { logins: [], cards: [], otps: [], locked: true } satisfies QueryResult }
			: { ok: false, error: "unavailable" };
	}
	await hydrateAutofillIndexFromDisk();
	if (!autofillSessionOwnerIsCurrent(owner)) return { ok: false, error: "unavailable" };
	// The body names no port, so a port-pinned "exact" login is not offered here.
	const result = queryResult(hostname, undefined, kinds);
	if (result.locked) return { ok: true, data: result };
	await scheduleAutoLock();
	if (!autofillSessionOwnerIsCurrent(owner)) return { ok: false, error: "unavailable" };
	// Construct the summary after the final await/check, matching the secret-fetch ordering.
	return { ok: true, data: queryResult(hostname, undefined, kinds) };
}

async function autofillFetch(
	message: any,
	sender: chrome.runtime.MessageSender,
): Promise<MessageEnvelope> {
	// Unscoped secret fetch by id: extension pages only (see autofillFind).
	if (!isExtensionSender(sender)) return { ok: false, error: "forbidden" };
	const owner = autofillSessionOwner();
	if (!owner) return { ok: false, error: "unavailable" };
	await hydrateAutofillIndexFromDisk();
	await scheduleAutoLock();
	if (!autofillSessionOwnerIsCurrent(owner)) return { ok: false, error: "unavailable" };
	// Build plaintext only after every await and the final session-ownership check.
	const { entryId } = message.payload as { entryId: string };
	const entry = currentIndex()?.get(entryId);
	if (!entry) throw new Error(`entry not found: ${entryId}`);
	return { ok: true, data: fillOf(entry) };
}

async function autofillQuery(
	message: any,
	sender: chrome.runtime.MessageSender,
): Promise<MessageEnvelope> {
	const page = pageSenderUrl(sender);
	if (!validQueryFlags(message)) return { ok: false, error: "invalid_request" };
	// Hostname is derived from the verified sender, never the message body. The result
	// returns through this request's response channel; it is never tab/frame-addressed.
	if (!page) return { ok: false, error: "forbidden" };
	const generation = autofillSessionSnapshot();
	try {
		// Master switch (Settings -> General). Enforced here rather than only in the page: a content
		// script is not a trusted context, so the answer a page gets must not depend on it asking.
		// Or the fill shortcut, pressed in this tab: the browser alone delivers it (fill-shortcut.ts).
		const [enabled, trigger, density] = await Promise.all([
			getAutofillEnabled(),
			getAutofillTrigger(),
			getAutofillDensity(),
		]);
		if (!enabled && !shortcutGrantLive(sender.tab?.id)) {
			return { ok: true, data: disabledResult(trigger, density) };
		}
		await hydrateOpenIndexes();
		const labels = await listedVaultLabels();
		const vaultIds = vaultsForPages(labels).filter((id) => currentIndex(id) !== null);
		const hasLogin = message.hasLogin !== false;
		const hasCard = message.hasCard === true;
		const hasOtp = message.hasOtp === true;
		const hasIdentity = message.hasIdentity === true;
		const result = mergedResult(
			page.hostname,
			effectivePort(page),
			{ hasLogin, hasCard, hasOtp, hasIdentity },
			vaultIds,
			labels,
			senderPageUrl(sender, page),
		);
		result.sameSiteAsTop = sameSiteAsTop(sender);
		if (hasLogin && !result.locked && launchGrantFor(sender, page)) result.launch = true;
		// How the list is asked for rides on the same answer, so the content script never has to
		// make a second storage-shaped request to draw the right affordance.
		result.trigger = trigger;
		result.density = density;
		result.hint = !(await getAutofillIconHintSeen());
		if (hasCard && !result.locked) {
			// Only ever an id this very response already carries, so the page learns nothing it
			// could not read off `cards` itself.
			const carried = rowFor(vaultIds, result.cards, carriedCard(sender.tab?.id));
			if (carried) result.carriedCardId = carried;
		}
		// The login last used on this site leads its vault's rows, under the same "already in the
		// response" rule as the card carry. Keyed by registrable domain, so a login used on
		// login.example.com is still the default on www.example.com when it matches both.
		// The identity last used on this site leads its vault's rows, by the same rule.
		if (result.identities && !result.locked) {
			const { identities } = result;
			const carried = rowFor(vaultIds, identities, await identityCarry.carried(page.hostname));
			if (carried) {
				result.carriedIdentityId = carried;
				const [row] = identities.splice(
					identities.findIndex((i) => i.id === carried),
					1,
				);
				const first = identities.findIndex((i) => i.vault === row!.vault);
				identities.splice(first < 0 ? identities.length : first, 0, row!);
			}
		}
		if (hasLogin && !result.locked) {
			const carried = rowFor(vaultIds, result.logins, await loginCarry.carried(page.hostname));
			if (carried) result.carriedLoginId = carried;
		}
		// The login the shortcut last filled in this tab, by the same rule.
		const last = rowFor(
			vaultIds,
			[...result.logins, ...result.otps],
			shortcutLogin(sender.tab?.id),
		);
		if (last) result.shortcutLoginId = last;
		// Ride along on the query the page already makes: the signup suggestion is drawn the
		// moment this response lands, so a separate request for it would race the paint and lose.
		// Offered locked as well as unlocked, since generating needs no vault.
		if (hasLogin) result.generated = await generateSuggestion();
		// Whether an alias row may be offered, decided here for the same reason the master switch
		// is: a content script is not a trusted context, so the page does not get to assert that a
		// provider exists. A config read only; nothing is contacted to answer it. Never sent
		// locked, where it would be all a page could learn of the vault.
		if (hasLogin && !result.locked) result.aliasReady = await aliasAvailable();
		// Not a sliding-session touch: a page can make its content script query at will, so only
		// a fill (a pick) pushes auto-lock back.
		if (!autofillSessionIsStable(generation)) return { ok: false, error: "unavailable" };
		return { ok: true, data: result };
	} catch {
		return { ok: false, error: "unavailable" };
	}
}

async function autofillSelect(
	message: any,
	sender: chrome.runtime.MessageSender,
): Promise<MessageEnvelope> {
	const page = pageSenderUrl(sender);
	if (!validSelectPayload(message.payload)) {
		return { ok: false, error: "invalid_request" };
	}
	if (!page) return { ok: false, error: "forbidden" };
	const pageUrl = senderPageUrl(sender, page);
	const generation = autofillSessionSnapshot();
	// A request that began while locked (or a transition was already underway) must
	// never become eligible merely because an unlock completes during its await. Nothing may
	// await ahead of this check, which is why the switch is read below it rather than first.
	if (!autofillSessionIsCurrent(generation)) return { ok: false, error: "unavailable" };
	// The switch again: an open dropdown from before it was turned off, or an orphaned content
	// script, must not be able to fill. Nothing here says why - a page learns no more than
	// "unavailable" from any other refusal. A follow-up belongs to a pick that already passed
	// this, on the switch or on the shortcut's one fill, which the pick spent.
	const { entryId: rowId, followUp } = message.payload;
	const pickHeld = typeof followUp === "string" && heldPick(followUp, rowId, sender) !== null;
	const switchOn = pickHeld || (await getAutofillEnabled());
	// With the switch off, only the shortcut's grant opens a fill, and the shortcut chose the login.
	const shortcut = message.payload.shortcut === true || !switchOn;
	if (!switchOn && !shortcutGrantLive(sender.tab?.id)) return { ok: false, error: "unavailable" };
	try {
		await hydrateOpenIndexes();
		// The vault the entry is in was just used, and no other: each runs on its own timer.
		await scheduleAutoLock(authorizeFill(rowId, page, pageUrl).vaultId);
		// Do every authorization and plaintext operation synchronously after the last await.
		if (!autofillSessionIsCurrent(generation)) return { ok: false, error: "unavailable" };
		const chosen = authorizeFill(rowId, page, pageUrl);
		const { entry } = chosen;
		// A login whose own autofill is off is filled only when the user picks it.
		if (shortcut && entry.type === "login" && entry.autofillEnabled === false) {
			return { ok: false, error: "unavailable" };
		}
		if (entry.type === "identity") {
			const { slots, langs = [] } = message.payload;
			if (!slots) throw new Error("an identity pick names its slots");
			const allowed =
				followUp === undefined ? slots : followUpSlots(followUp, rowId, slots, sender);
			if (!allowed) throw new Error("no such pick");
			const data: Record<string, unknown> = {
				payload: {
					kind: "identity",
					values: identityFillValues(entry, allowed, langs),
				} satisfies FillPayload,
				isAuto: false,
				otpOnly: false,
				sessionGeneration: generation,
			};
			if (followUp === undefined) {
				identityCarry.remember(chosen, page.hostname);
				void noteFilledFrom(sender.tab?.id, chosen.vaultId);
				spendShortcutGrant(sender.tab?.id);
				const token = issuePickToken(chosen.vaultId, rowId, slots, sender);
				if (token) data.pickToken = token;
			}
			return { ok: true, data };
		}
		const payload = fillOf(entry);
		if (payload.kind === "card") rememberCardCarry(chosen, sender.tab?.id);
		if (payload.kind === "login") loginCarry.remember(chosen, page.hostname);
		void noteFilledFrom(sender.tab?.id, chosen.vaultId);
		spendShortcutGrant(sender.tab?.id);
		if (payload.kind === "login" && !message.payload.otpOnly && sender.tab?.id !== undefined) {
			noteShortcutLogin(sender.tab.id, shortcut ? chosen : null);
			// The user chose for this tab, so a launch must not fill over it later.
			spendLaunchGrant(sender.tab.id);
		}
		return {
			ok: true,
			data: {
				payload,
				isAuto: !!message.payload.isAuto,
				otpOnly: !!message.payload.otpOnly,
				sessionGeneration: generation,
			},
		};
	} catch {
		// Do not expose entry ids, values, or implementation errors to a page sender.
		return { ok: false, error: "unavailable" };
	}
}

function validLaunchPayload(payload: unknown): { entryId: string; url: URL } | null {
	const p = (payload ?? {}) as Record<string, unknown>;
	if (typeof p.entryId !== "string" || !p.entryId || p.entryId.length > 256) return null;
	if (typeof p.url !== "string") return null;
	try {
		const url = new URL(p.url);
		return url.protocol === "http:" || url.protocol === "https:"
			? { entryId: p.entryId, url }
			: null;
	} catch {
		return null;
	}
}

/** The login to fill in the tab about to open on `url`, and the session of the vault it is in. */
async function launchable(
	entryId: string,
	url: URL,
): Promise<{ owner: AutofillSessionOwner; entryId: string } | null> {
	if (!(await getAutofillEnabled())) return null;
	// `https://bank.example@evil.test` reads as the bank and opens evil.test, so it waits for a pick.
	if (url.username || url.password) return null;
	await hydrateOpenIndexes();
	const chosen = entryForRow(entryId);
	if (chosen?.entry.type !== "login") return null;
	const { entry, vaultId } = chosen;
	const owner = autofillSessionOwner(vaultId);
	return owner &&
		entry.autofillEnabled !== false &&
		entry.password &&
		hostnameMatches(entry, url.hostname, effectivePort(url), url.href)
		? { owner, entryId: entry.id }
		: null;
}

/** A new tab in the last focused normal window, or a new window when there is none. */
async function openInNormalWindow(url: string): Promise<number | undefined> {
	const win = await lastNormalWindow();
	if (win?.id === undefined) return (await api.windows.create({ url }))?.tabs?.[0]?.id;
	const tab = await api.tabs.create({ url, windowId: win.id, active: true });
	// The launch can come from a pop-out, which would otherwise stay in front of the new tab.
	await api.windows.update(win.id, { focused: true }).catch(() => {});
	return tab.id;
}

async function autofillLaunch(message: any): Promise<MessageEnvelope> {
	const launch = validLaunchPayload(message.payload);
	if (!launch) return { ok: false, error: "invalid_request" };
	const fill = await launchable(launch.entryId, launch.url);
	// Opening a tab closes the popup, which "Immediate" would take for the last view going away.
	if (fill) armViewGrace(LAUNCH_VIEW_GRACE_MS);
	const tabId = await openInNormalWindow(launch.url.href);
	if (fill && tabId !== undefined) {
		armLaunchGrant(tabId, fill.entryId, fill.owner, launch.url);
	}
	return { ok: true, data: null };
}

/** A frame's rules on top of the page rules: the page around it has to be the login's too. */
function frameMayClaim(
	grant: LaunchGrant,
	entry: LoginIndexEntry,
	sender: chrome.runtime.MessageSender,
): boolean {
	if (!sameSiteAsTop(sender)) return false;
	try {
		const top = new URL(sender.tab?.url ?? "");
		return (
			grantCovers(grant, entry.hostnames, top.hostname) &&
			hostnameMatches(entry, top.hostname, effectivePort(top), top.href)
		);
	} catch {
		return false;
	}
}

/** The live grant this sender could spend, and its login. Decides from the verified sender alone. */
function launchGrantFor(
	sender: chrome.runtime.MessageSender,
	page: URL,
): { grant: LaunchGrant; entry: LoginIndexEntry } | null {
	const tabId = sender.tab?.id;
	if (tabId === undefined) return null;
	const grant = liveLaunchGrant(tabId);
	if (!grant) return null;
	// Hostname matching ignores the scheme, and a password must not go out over a downgrade.
	if (page.protocol === "http:" && grant.protocol !== "http:") return null;
	const entry = currentIndex(grant.owner.vaultId)?.get(grant.entryId);
	if (entry?.type !== "login" || entry.autofillEnabled === false) return null;
	if (!grantCovers(grant, entry.hostnames, page.hostname)) return null;
	if (!hostnameMatches(entry, page.hostname, effectivePort(page), senderPageUrl(sender, page))) {
		return null;
	}
	return sender.frameId === 0 || frameMayClaim(grant, entry, sender) ? { grant, entry } : null;
}

type FrameSize = { frameWidth: number; frameHeight: number };

function validFrameSize(payload: unknown): payload is FrameSize {
	const p = (payload ?? {}) as Record<string, unknown>;
	return (
		typeof p.frameWidth === "number" &&
		Number.isFinite(p.frameWidth) &&
		typeof p.frameHeight === "number" &&
		Number.isFinite(p.frameHeight)
	);
}

/** Ask the top frame whether this frame may fill. No answer is a no. */
async function topFrameYields(tabId: number, size: FrameSize): Promise<boolean> {
	const reply = (await api.tabs
		.sendMessage(tabId, { type: "AUTOFILL_LAUNCH_TOP_CHECK", payload: size }, { frameId: 0 })
		.catch(() => undefined)) as { hasPassword?: unknown; frameVisible?: unknown } | undefined;
	return reply?.hasPassword === false && reply.frameVisible === true;
}

async function autofillLaunchClaim(
	message: any,
	sender: chrome.runtime.MessageSender,
): Promise<MessageEnvelope> {
	const page = pageSenderUrl(sender);
	if (!page) return { ok: false, error: "forbidden" };
	const tabId = sender.tab?.id;
	if (tabId === undefined) return { ok: false, error: "forbidden" };
	const isFrame = sender.frameId !== 0;
	if (isFrame && !validFrameSize(message.payload)) return { ok: false, error: "invalid_request" };
	const generation = autofillSessionSnapshot();
	if (!autofillSessionIsCurrent(generation)) return { ok: false, error: "unavailable" };
	if (!(await getAutofillEnabled())) return { ok: false, error: "unavailable" };
	try {
		await hydrateOpenIndexes();
		const held = launchGrantFor(sender, page);
		if (!held) return { ok: false, error: "unavailable" };
		await scheduleAutoLock(held.grant.owner.vaultId);
		if (isFrame && !(await topFrameYields(tabId, message.payload))) {
			return { ok: false, error: "unavailable" };
		}
		// Every check below runs synchronously after the last await, so two claims can't both spend.
		if (!autofillSessionIsCurrent(generation)) return { ok: false, error: "unavailable" };
		const claimed = launchGrantFor(sender, page);
		if (!claimed) return { ok: false, error: "unavailable" };
		const payload = fillOf(claimed.entry);
		spendLaunchGrant(tabId);
		void noteFilledFrom(tabId, claimed.grant.owner.vaultId);
		return {
			ok: true,
			data: { payload, isAuto: true, otpOnly: false, sessionGeneration: generation },
		};
	} catch {
		return { ok: false, error: "unavailable" };
	}
}

/** The user clicked or typed in the tab: whatever comes next isn't the page they launched. */
async function autofillLaunchEnd(
	_message: unknown,
	sender: chrome.runtime.MessageSender,
): Promise<MessageEnvelope> {
	if (!pageSenderUrl(sender) || sender.tab?.id === undefined) {
		return { ok: false, error: "forbidden" };
	}
	spendLaunchGrant(sender.tab.id);
	return { ok: true, data: null };
}

async function autofillLaunchLive(
	_message: unknown,
	sender: chrome.runtime.MessageSender,
): Promise<MessageEnvelope> {
	if (!pageSenderUrl(sender) || sender.tab?.id === undefined) {
		return { ok: false, error: "forbidden" };
	}
	return { ok: true, data: { live: liveLaunchGrant(sender.tab.id) !== null } };
}

async function autofillRevalidateSubmit(
	message: any,
	sender: chrome.runtime.MessageSender,
): Promise<MessageEnvelope> {
	if (!pageSenderHostname(sender)) return { ok: false, error: "forbidden" };
	const generation = message.sessionGeneration;
	if (!Number.isSafeInteger(generation) || generation < 0) {
		return { ok: false, error: "invalid_request" };
	}
	return autofillSessionIsCurrent(generation)
		? { ok: true, data: { sessionGeneration: generation } }
		: { ok: false, error: "unavailable" };
}

on("AUTOFILL_SET_INDEX", autofillSetIndex);
/**
 * A fill the desktop app is doing on this browser's behalf: pass it to the page in front of the
 * user and keep no copy.
 *
 * The credential comes from the app, not from this browser's index, which is the point: a locked
 * browser cannot read its own vault, and the whole reason the link exists is that the user should
 * not have to unlock twice. The app authorized it — the user chose the entry there, and the app
 * checked it against the page this browser reported.
 *
 * Sent to the top frame only. A form inside an iframe will not be filled this way, which is the
 * conservative direction: better a fill that does not happen than one aimed at a frame nobody
 * asked about.
 */
async function fillFromDesktop(fill: DesktopFill): Promise<void> {
	const [tab] = await api.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
	if (tab?.id === undefined) {
		console.warn("[bramble:link] fill: no active tab to fill");
		return;
	}
	// The app sends the code. An older app sent the authenticator KEY instead, so the code is
	// computed here from that: passing the key through would type the seed itself into the
	// page's one-time-code field.
	const totp = fill.totpCode || liveTotpCode(fill.totpKey);
	if (fill.totpKey && !totp) console.warn("[bramble:link] fill: unusable authenticator key");
	const reply = await api.tabs
		.sendMessage(
			tab.id,
			{
				type: "DESKTOP_FILL",
				payload: { username: fill.username, password: fill.password, totp },
			},
			{ frameId: 0 },
		)
		.catch((e) => {
			// No content script on this page (a settings tab, the store, a PDF), or one orphaned by
			// an extension reload, which keeps running but can no longer answer.
			console.warn("[bramble:link] fill: the page did not answer:", e);
			return undefined;
		});
	if (reply && reply.ok !== true) console.warn("[bramble:link] fill declined:", reply);
}

onDesktopFillRequest((fill) => {
	// Caught rather than left to become an unhandled rejection, which is how the first version of
	// this could fail with nothing in the console at all.
	void fillFromDesktop(fill).catch((e) => console.warn("[bramble:link] fill failed:", e));
});

/** Keep the desktop app told which page this browser is on, so its panel can name the target. */
function watchActiveTab(): void {
	const report = async () => {
		// Checked first so a browser with no desktop app does not query tabs on every switch just to
		// find there is nowhere to send the answer.
		if (!linkIsHeld()) return;
		const [tab] = await api.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
		let hostname = "";
		try {
			hostname = tab?.url ? new URL(tab.url).hostname : "";
		} catch {
			// A tab URL we cannot parse (about:, chrome://) is not a fill target.
		}
		await reportActiveTab(hostname);
	};
	// Optional, not assumed. Naming the fill target is a convenience, so a host that does not
	// expose tab events should lose the label rather than fail to load the background at all.
	api.tabs.onActivated?.addListener(() => void report());
	api.tabs.onUpdated?.addListener((_id, change) => {
		if (change.url) void report();
	});
	void report();
}

watchActiveTab();

/**
 * Push the autofill switch to every tab's content script. The background already refuses a
 * disabled query, so this is purely about what is on screen right now: a dropdown opened before
 * the toggle flipped would otherwise sit there until the next query, and one suppressed while
 * off would stay suppressed until the page was reloaded. Best-effort per tab, like the lock push.
 */
/** Push a message to every tab, best-effort: a tab that is gone or errors is skipped, never a
 *  failure. The switch, the trigger and the row density are the same push, so they share this. */
export async function broadcastToTabs(
	type: string,
	payload: Record<string, unknown>,
): Promise<void> {
	try {
		const tabs = await api.tabs.query({});
		for (const tab of tabs) {
			if (tab.id === undefined) continue;
			void api.tabs.sendMessage(tab.id, { type, payload }).catch(() => {});
		}
	} catch {}
}

async function broadcastAutofillEnabled(enabled: boolean): Promise<void> {
	await broadcastToTabs("AUTOFILL_ENABLED", { enabled });
}

/** Push a new trigger mode to every tab, so a page focused before the setting changed swaps
 * its affordance without a reload. */
async function broadcastAutofillTrigger(trigger: AutofillTrigger): Promise<void> {
	await broadcastToTabs("AUTOFILL_TRIGGER", { trigger });
}

/** Push a new row density to every tab, so an open menu swaps its rows without a reload. */
async function broadcastAutofillDensity(density: AutofillDensity): Promise<void> {
	await broadcastToTabs("AUTOFILL_DENSITY", { density });
}

// Settings toggle: persisting it is usePrefs' job (and the pref is what every query reads);
// this only applies it to tabs that are already open.
on(
	"AUTOFILL_SET_ENABLED",
	extensionOnly(async (message) => {
		const { enabled } = (message.payload ?? {}) as { enabled?: boolean };
		await broadcastAutofillEnabled(!!enabled);
		return { ok: true, data: null };
	}),
);

on(
	"AUTOFILL_SET_TRIGGER",
	extensionOnly(async (message) => {
		const { trigger } = (message.payload ?? {}) as { trigger?: unknown };
		if (!isAutofillTrigger(trigger)) {
			return { ok: false, error: "invalid_request" };
		}
		await broadcastAutofillTrigger(trigger);
		return { ok: true, data: null };
	}),
);

// Row density: same shape as the trigger push, applied to pages that are already open.
on(
	"AUTOFILL_SET_DENSITY",
	extensionOnly(async (message) => {
		const { density } = (message.payload ?? {}) as { density?: unknown };
		if (!isAutofillDensity(density)) {
			return { ok: false, error: "invalid_request" };
		}
		await broadcastAutofillDensity(density);
		return { ok: true, data: null };
	}),
);

// The one-time hint was seen on a page. Stored here rather than read by the content script so the
// pref has one writer, and a page that keeps the hint out of sight cannot make it vanish elsewhere.
on("AUTOFILL_HINT_SEEN", async (_message, sender) => {
	if (!pageSenderHostname(sender)) return { ok: false, error: "forbidden" };
	await markAutofillIconHintSeen();
	return { ok: true, data: null };
});

/** Create one alias for the page the sender is on. The site comes from the VERIFIED sender, not
 * from the message: it reaches the provider and lands in the user's dashboard, and a page must
 * not be able to name a different one. */
async function aliasCreate(
	_message: unknown,
	sender: chrome.runtime.MessageSender,
): Promise<MessageEnvelope> {
	const hostname = pageSenderHostname(sender);
	if (!hostname) return { ok: false, error: "forbidden" };
	if (!(await getAutofillEnabled())) return { ok: false, error: "forbidden" };
	try {
		return { ok: true, data: { address: await createAlias(hostname) } };
	} catch (e) {
		// The provider's own words survive to the row, which is the only thing that tells a user
		// whether to fix a key, a plan or an allowance. Rendered there as text, never linked.
		const err = e instanceof AliasError ? e : null;
		return {
			ok: false,
			error: err?.providerMessage
				? `${err.message} ${err.providerMessage}`
				: (err?.message ?? "unavailable"),
		};
	}
}

on("ALIAS_CREATE", aliasCreate);
on("AUTOFILL_CLEAR_INDEX", autofillClearIndex);
on("AUTOFILL_FIND", autofillFind);
on("AUTOFILL_FETCH", autofillFetch);
on("AUTOFILL_QUERY", autofillQuery);
on("AUTOFILL_SELECT", autofillSelect);
on("AUTOFILL_LAUNCH", extensionOnly(autofillLaunch));
on("AUTOFILL_LAUNCH_CLAIM", autofillLaunchClaim);
on("AUTOFILL_LAUNCH_END", autofillLaunchEnd);
on("AUTOFILL_LAUNCH_LIVE", autofillLaunchLive);
on("AUTOFILL_REVALIDATE_SUBMIT", autofillRevalidateSubmit);
