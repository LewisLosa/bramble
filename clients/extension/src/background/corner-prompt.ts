/// <reference types="chrome" />

import type {
	CornerPromptPayload,
	CornerPromptResponse,
	LoginIndexEntry,
	PromptLogin,
	VaultLabel,
} from "@core/adapters/autofill";
import { queueIconFetch, savedWantsIcon } from "@core/entry-icons/fetch-queue";
import type { Entry, EntryData, LoginEntryData } from "@core/hooks/useVault";
import { heldVersions, nextCausal, nextVersion } from "@core/sync";
import { loginUriProjection, pinPortedLogin } from "@core/vault/autofill-index";
import { fillUsername, loginIdOf } from "@core/vault/custom-fields";
import { normalizeEntryData } from "@core/vault/entry-normalize";
import { stampedPlaintext } from "@core/vault/parts";
import { withPasswordChangelog } from "@core/vault/password-changelog";
import { namedLock } from "@core/vault/write-lock";
import type { EncryptedEntry } from "@core/vault-format";
import {
	type DedupeOutcome,
	effectivePort,
	hostnameMatches,
	registrableDomain,
	sameUsername,
} from "../dedupe";
import { api } from "../platform-api";
import { isExtensionDocument } from "../sender";
import { CORNER_HANDOFF_KEY } from "../session-keys";
import { extensionStorage } from "../storage";
import {
	addLoginEntry,
	dedupeCapture,
	hydrateOpenIndexes,
	refreshAutofillIndex,
	sameSiteAsTop,
	updateLoginCredentials,
	vaultsWithLoginFor,
} from "./autofill-index";
import { sendToOffscreen } from "./offscreen-client";
import { openUnlockView } from "./popout";
import { appendNeverSaveSite, getNeverSaveSites, getOfferToSavePref, isMutedSite } from "./prefs";
import { extensionOnly, type MessageEnvelope, on } from "./router";
import { vaultChoice, vaultForNew } from "./save-vault";
import { scheduleAutoLock, vaultIsOpen } from "./session";
import { nextStamp } from "./sync-clock";
import { broadcastVaultChanged, changeVaultEntries } from "./vault-io";
import { listedVaultLabels, splitRowId, vaultsForPages } from "./vault-rows";

// Session stash for an in-flight capture, keyed one per eTLD+1.
export const CAPTURE_KEY_PREFIX = "capture.pending.";

interface PendingCapture {
	promptId: string;
	etld1: string;
	/** The tab that captured it: only that tab's top frame is ever offered it. */
	tabId: number;
	hostname: string;
	/** The page's scheme, host and port: the website a new login is saved with. */
	origin: string;
	/** The page's effective port, for the "exact" policy's port pin. */
	port?: string;
	pageUrl?: string;
	username: string;
	password: string;
	capturedAt: number;
	// Set by a signup capture: a brand-new login, so never fold it into an existing entry even if
	// one is saved for the site (dedupe matches on hostname alone). A `generated` one is the
	// exception: its password already identifies the login it was saved to.
	newLogin?: boolean;
	// Set when the password is the picker's suggestion, which is unique enough to identify a login.
	generated?: boolean;
}

/** An answered card: what to write, and the vault it goes in. Parked while that vault is locked. */
interface CornerHandoff {
	capture: PendingCapture;
	vaultId: string;
	/** The login picked to update, and its username as the card showed it. */
	entryId?: string;
	shownUsername?: string;
	/** "Save as new": the user overruled dedupe. */
	asNew?: boolean;
}

// A parked capture is for the tab that made it, on the same registrable domain (a sign-in on
// login.example.com landing on www.example.com), and only for a few minutes. Any other tab, any
// frame inside the page, or the same tab much later gets nothing.
const CAPTURE_TTL_MS = 5 * 60 * 1000;

function captureStashKey(tabId: number, etld1: string): string {
	return `${CAPTURE_KEY_PREFIX}${tabId}.${etld1}`;
}

async function readPendingCapture(tabId: number, etld1: string): Promise<PendingCapture | null> {
	try {
		const key = captureStashKey(tabId, etld1);
		const r = await api.storage.session.get(key);
		const v = r[key] as PendingCapture | undefined;
		if (!v) return null;
		if (!(Date.now() - v.capturedAt < CAPTURE_TTL_MS)) {
			await api.storage.session.remove(key);
			return null;
		}
		return v;
	} catch {
		return null;
	}
}

/** The tab and registrable domain a top-frame sender's parked capture is under, or null for any
 *  other sender: a sub-frame, or anything outside a tab. Read from the verified sender only. */
function stashScope(
	sender: chrome.runtime.MessageSender,
): { tabId: number; etld1: string; hostname: string } | null {
	const tabId = sender.tab?.id;
	if (tabId === undefined || sender.frameId !== 0) return null;
	try {
		const src = sender.origin ?? sender.url ?? sender.tab?.url ?? "";
		const hostname = src ? new URL(src).hostname : "";
		return hostname ? { tabId, etld1: registrableDomain(hostname), hostname } : null;
	} catch {
		return null;
	}
}

async function writePendingCapture(capture: PendingCapture): Promise<void> {
	await api.storage.session.set({ [captureStashKey(capture.tabId, capture.etld1)]: capture });
}

async function clearPendingCapture(tabId: number, etld1: string): Promise<void> {
	await api.storage.session.remove(captureStashKey(tabId, etld1));
}

// The prompts whose login is in its vault, by id only, so a card answered again (a page gone Back
// to) closes instead of saving twice.
const SAVED_PROMPTS_KEY = "corner.savedPrompts";
const MAX_SAVED_PROMPTS = 50;

async function savedPrompts(): Promise<string[]> {
	const stored = await api.storage.session.get(SAVED_PROMPTS_KEY);
	return (stored[SAVED_PROMPTS_KEY] as string[] | undefined) ?? [];
}

/** A capture's login is in its vault. Leaves a later sign-in parked in the same tab alone. */
async function settleCapture({ promptId, tabId, etld1 }: PendingCapture): Promise<void> {
	const saved = [...(await savedPrompts()), promptId].slice(-MAX_SAVED_PROMPTS);
	await api.storage.session.set({ [SAVED_PROMPTS_KEY]: saved });
	if ((await readPendingCapture(tabId, etld1))?.promptId === promptId) {
		await clearPendingCapture(tabId, etld1);
	}
}

/** Dedupe outcome for a capture against these vaults. A signup forces a fresh save unless its
 * suggestion is already saved. */
function captureOutcome(capture: PendingCapture, vaultIds: readonly string[]): DedupeOutcome {
	if (capture.newLogin && !capture.generated) return { kind: "save" };
	const outcome = dedupeCapture(
		vaultIds,
		capture.hostname,
		capture.username,
		capture.password,
		capture.port,
		capture.pageUrl,
	);
	if (!capture.generated) return outcome;
	if (outcome.kind === "exact") return outcome;
	if (outcome.kind === "update") {
		const saved = outcome.candidates.find((c) => c.password === capture.password);
		// Already saved when the suggestion was taken; only a username typed since can differ.
		if (saved) {
			return capture.username ? { kind: "update", candidates: [saved] } : { kind: "exact" };
		}
	}
	return capture.newLogin ? { kind: "save" } : outcome;
}

/** The card for a capture, or null when an open vault has it already. */
async function cornerPayload(capture: PendingCapture): Promise<CornerPromptPayload | null> {
	await hydrateOpenIndexes();
	const labels = await listedVaultLabels();
	const open = vaultsForPages(labels);
	const outcome = captureOutcome(capture, open);
	if (outcome.kind === "exact") return null;
	const several = labels.size > 1;
	const choices = (logins: LoginIndexEntry[]): PromptLogin[] =>
		logins.map((login) => {
			const { vaultId, entryId } = splitRowId(login.id, open);
			const vault = several && vaultId !== null ? labels.get(vaultId) : undefined;
			return {
				id: several ? login.id : entryId,
				name: login.name,
				username: login.username,
				...(vault ? { vault } : {}),
			};
		});
	if (outcome.kind === "update") {
		return {
			kind: "update-login",
			promptId: capture.promptId,
			hostname: capture.hostname,
			// Its logins were read from open vaults.
			locked: false,
			candidates: choices(outcome.candidates),
			newPassword: capture.password,
			newUsername: capture.username,
		};
	}
	const vaultId = await vaultForCapture(capture, labels);
	return {
		kind: "save-login",
		promptId: capture.promptId,
		hostname: capture.hostname,
		locked: vaultId === null || !vaultIsOpen(vaultId),
		username: capture.username,
		password: capture.password,
		...vaultChoice(labels, vaultId),
		...(outcome.others?.length ? { others: choices(outcome.others) } : {}),
	};
}

/** The vault a capture's new login is suggested for. */
function vaultForCapture(
	capture: PendingCapture,
	labels: ReadonlyMap<string, VaultLabel>,
): Promise<string | null> {
	const holding = vaultsWithLoginFor(
		vaultsForPages(labels),
		capture.hostname,
		capture.port,
		capture.pageUrl,
	);
	return vaultForNew(labels, capture.tabId, holding);
}

function newLoginData(capture: PendingCapture): LoginEntryData {
	return pinPortedLogin({
		type: "login",
		name: capture.hostname,
		urls: [capture.origin],
		username: capture.username,
		password: capture.password,
	});
}

/** Encrypt and append a new login from a corner-prompt capture, updating index and disk. */
async function commitCornerSave(capture: PendingCapture, vaultId: string): Promise<void> {
	// Read/write THIS vault's blob and tag every crypto op with it, so an entry is never sealed under
	// one vault's key into another's file. See docs/multiple-vaults.md "Latent cross-vault callers".
	const id = globalThis.crypto.randomUUID();
	const hlc = await nextStamp();
	const login = newLoginData(capture);
	const plaintext = stampedPlaintext(id, login, undefined, hlc);
	// Sealed inside the write lock, under the key the vault has when it is written: sealed before it,
	// a key change landing meanwhile (Rotate secret, Pair again) would leave the login unreadable.
	await changeVaultEntries(vaultId, async (entries) => {
		const encryptedEntryResp = await sendToOffscreen({
			type: "CRYPTO_ENCRYPT",
			vaultId,
			payload: { plaintextJson: plaintext },
		});
		if (!encryptedEntryResp.ok || !encryptedEntryResp.data) {
			throw new Error(`encrypt new entry failed: ${encryptedEntryResp.error ?? "no data"}`);
		}
		const encEntry = encryptedEntryResp.data as Omit<EncryptedEntry, "id" | "hlc">;
		return [...entries, { id, ...encEntry, hlc, ...nextCausal({ hlc, bases: [], held: [] }) }];
	});

	addLoginEntry(vaultId, {
		type: "login",
		id,
		...loginUriProjection(login),
		name: login.name,
		username: login.username,
		password: login.password,
		subdomainMatch: login.subdomainMatch,
	} satisfies LoginIndexEntry);
	// The vault fetches its icon the next time it is open, where fetching is on.
	if (savedWantsIcon(login)) await queueIconFetch(extensionStorage, [id]).catch(() => {});
	await broadcastVaultChanged(vaultId);
}

/** Throws unless the login, as it is in the vault now, is one this capture may be written to. */
function checkUpdateTarget(
	login: EntryData,
	capture: PendingCapture,
	shownUsername: string | undefined,
): asserts login is LoginEntryData {
	if (login.type !== "login" || login.archivedAt !== undefined) {
		throw new Error("update target is not an active login");
	}
	// Parity with authorizeFill: only overwrite a login the captured hostname matches, so a
	// capture on site A can never be written into site B's entry. See docs/sec-audit-7726.md (A4).
	const sites = { ...loginUriProjection(login), subdomainMatch: login.subdomainMatch };
	if (!hostnameMatches(sites, capture.hostname, capture.port, capture.pageUrl)) {
		throw new Error("update target is not offered on this origin");
	}
	// Another account's by now, unless it has the username the card showed or the captured one. Not
	// the captured one alone: a password-change form has none, and an update may change it.
	const now = [login.username, fillUsername(login)];
	const expected = [shownUsername, capture.username || undefined];
	if (!expected.some((name) => name !== undefined && now.some((n) => sameUsername(n, name)))) {
		throw new Error("update target has another username");
	}
}

/** Overwrite an existing login's password (and username, when the capture has one) with a captured
 * credential. Goes by the login on disk: the index can be behind what sync wrote. Says "gone" when
 * it isn't there, and null when it has the credential already. */
async function commitCornerUpdate(
	capture: PendingCapture,
	vaultId: string,
	entryId: string,
	shownUsername: string | undefined,
): Promise<"update" | "gone" | null> {
	let updated: LoginEntryData | undefined;
	let gone = false;
	await changeVaultEntries(vaultId, async (entries, payload) => {
		const enc = entries.find((e) => e.id === entryId);
		if (!enc) {
			gone = true;
			return null;
		}
		const dec = await sendToOffscreen({
			type: "CRYPTO_DECRYPT",
			vaultId,
			payload: {
				ciphertext: enc.ciphertext,
				iv: enc.iv,
				wrappedDek: enc.wrappedDek,
				dekIv: enc.dekIv,
			},
		});
		if (!dec.ok || typeof dec.data !== "string") {
			throw new Error(`decrypt entry failed: ${dec.error ?? "no data"}`);
		}
		const prev = normalizeEntryData(JSON.parse(dec.data));
		checkUpdateTarget(prev, capture, shownUsername);
		// A password-change form has no username, and a login filled from its Login ID keeps its
		// Username (docs/custom-fields.md).
		const username =
			!capture.username || loginIdOf(prev.customFields) === capture.username
				? prev.username
				: capture.username;
		if (prev.password === capture.password && sameUsername(prev.username, username)) return null;
		const hlc = await nextStamp();
		const held = heldVersions(payload, enc.id);
		const v = nextVersion({ hlc, bases: [enc], held });
		// As an edit in the app: the replaced password goes into the history.
		updated = withPasswordChangelog(
			{
				...prev,
				id: enc.id,
				username,
				password: capture.password,
				// The old password's result; the detail view re-checks the new one when opened.
				breach: undefined,
				updatedAt: v.hlc.wall,
			} as Entry,
			{ ...prev, id: enc.id } as Entry,
			v.hlc.wall,
		) as LoginEntryData;
		const reenc = await sendToOffscreen({
			type: "CRYPTO_ENCRYPT",
			vaultId,
			payload: {
				plaintextJson: stampedPlaintext(enc.id, updated, { data: prev, version: enc }, v.hlc),
			},
		});
		if (!reenc.ok || !reenc.data) {
			throw new Error(`reencrypt entry failed: ${reenc.error ?? "no data"}`);
		}
		const fresh = reenc.data as Omit<EncryptedEntry, "id" | "hlc">;
		const next = { id: enc.id, ...fresh, hlc: v.hlc, ...v.causal };
		return entries.map((e) => (e === enc ? next : e));
	});
	if (gone) return "gone";
	if (!updated) return null;
	updateLoginCredentials({ vaultId, entryId }, fillUsername(updated), capture.password);
	await broadcastVaultChanged(vaultId);
	return "update";
}

/** Write an answered card into its vault, which is open. Says what it did, if anything. */
async function commitCapture({
	capture,
	vaultId,
	entryId,
	shownUsername,
	asNew,
}: CornerHandoff): Promise<"save" | "update" | null> {
	// Sync may have written since the index was built: without this a login that came in is saved
	// twice, and autofill keeps a password that changed.
	await refreshAutofillIndex(vaultId);
	let target = entryId;
	let username = shownUsername;
	if (target === undefined && !asNew) {
		// Again now: the username may have been edited, or the vault just unlocked.
		const outcome = captureOutcome(capture, [vaultId]);
		if (outcome.kind === "exact") return null;
		// Several logins and none picked: guessing one overwrites another account's password.
		if (outcome.kind === "update" && outcome.candidates.length === 1) {
			const only = outcome.candidates[0]!;
			target = splitRowId(only.id, [vaultId]).entryId;
			username = only.username;
		}
	}
	let done: "save" | "update" | "gone" | null = "gone";
	if (target !== undefined) done = await commitCornerUpdate(capture, vaultId, target, username);
	// A login picked and gone since is saved as a new one, over losing the password.
	if (done === "gone") {
		await commitCornerSave(capture, vaultId);
		done = "save";
	}
	await scheduleAutoLock(vaultId);
	return done;
}

/** Dedupe a capture and, if it warrants a prompt, stash it and show the corner card. The card is
 *  drawn only when the tab's top page is on the capture's site (`topIsSameSite`): a page that
 *  frames another site's sign-in must not get that sign-in's card, values and all, in its own
 *  document. The stash still waits for the tab to reach the site. */
async function dispatchCornerPromptForCapture(
	capture: PendingCapture,
	topIsSameSite = true,
): Promise<CornerPromptPayload | null> {
	const offerToSave = await getOfferToSavePref();
	if (!offerToSave) return null;
	if (isMutedSite(capture.hostname, await getNeverSaveSites())) return null;

	const payload = await cornerPayload(capture);
	if (!payload) {
		await clearPendingCapture(capture.tabId, capture.etld1);
		return null;
	}
	await writePendingCapture(capture);
	if (!topIsSameSite) return null;
	// SPA path: if the page navigated away, the next load's CORNER_PROMPT_QUERY picks up the stash.
	// Target the top frame (where the corner card renders) so the captured password never
	// reaches a sub-frame's content script.
	await api.tabs
		.sendMessage(capture.tabId, { type: "CORNER_PROMPT_SHOW", payload }, { frameId: 0 })
		.catch(() => {});
	return payload;
}

// --- Handlers ---

async function cornerPromptCapture(
	message: any,
	sender: chrome.runtime.MessageSender,
): Promise<MessageEnvelope> {
	// Hostname is derived from the verified sender, never the message body.
	let hostname = "";
	let origin = "";
	let port = "";
	let pageUrl: string | undefined;
	try {
		const src = sender.origin ?? sender.url ?? sender.tab?.url ?? "";
		if (src) {
			const url = new URL(src);
			hostname = url.hostname;
			origin = url.origin;
			port = effectivePort(url);
			const rawPage = sender.frameId === 0 ? (sender.tab?.url ?? sender.url) : sender.url;
			if (rawPage) {
				const parsedPage = new URL(rawPage);
				if (parsedPage.origin === url.origin) pageUrl = parsedPage.href;
			}
		}
	} catch {}
	if (!hostname) return { ok: false, error: "no verifiable origin on sender" };
	const tabId = sender.tab?.id;
	if (tabId === undefined) return { ok: true, data: null };
	const { username, password, newLogin, generated } = message.payload as {
		username: string;
		password: string;
		newLogin?: boolean;
		generated?: boolean;
	};
	if (!password) return { ok: true, data: null };
	const etld1 = registrableDomain(hostname);
	const capture: PendingCapture = {
		promptId: globalThis.crypto.randomUUID(),
		etld1,
		tabId,
		hostname,
		origin,
		port,
		pageUrl,
		username,
		password,
		capturedAt: Date.now(),
		newLogin: newLogin === true,
		generated: generated === true,
	};
	const dispatched = await dispatchCornerPromptForCapture(capture, sameSiteAsTop(sender));
	return { ok: true, data: dispatched };
}

async function cornerPromptQuery(
	_message: any,
	sender: chrome.runtime.MessageSender,
): Promise<MessageEnvelope> {
	// Page-load poll: surface a capture stashed by a previous page in this tab that navigated away.
	const scope = stashScope(sender);
	if (!scope) return { ok: true, data: null };
	const offerToSave = await getOfferToSavePref();
	if (!offerToSave) return { ok: true, data: null };
	const { tabId, etld1 } = scope;
	const capture = await readPendingCapture(tabId, etld1);
	if (!capture) return { ok: true, data: null };
	const payload = await cornerPayload(capture);
	if (!payload) {
		await clearPendingCapture(tabId, etld1);
		return { ok: true, data: null };
	}
	return { ok: true, data: payload };
}

const COMMITS = new Set<string>(["save", "save-new", "update", "save-unlock-first"]);

/** What an answered card asks for: the login it picked in its own vault, or a new one in the vault
 * picked for it. */
async function answeredCard(
	capture: PendingCapture,
	response: CornerPromptResponse,
): Promise<CornerHandoff> {
	const labels = await listedVaultLabels();
	const picked = response.chosenEntryId
		? splitRowId(response.chosenEntryId, [...labels.keys()])
		: null;
	if (response.vaultId !== undefined && !labels.has(response.vaultId)) {
		throw new Error("no such vault");
	}
	const vaultId = picked?.vaultId ?? response.vaultId ?? (await vaultForCapture(capture, labels));
	if (vaultId === null) throw new Error("no vault to save to");
	const asNew = response.action === "save-new";
	return {
		// The username stays editable on the card, so honor an edit on every path.
		capture: response.editedUsername ? { ...capture, username: response.editedUsername } : capture,
		vaultId,
		...(picked && !asNew && response.action !== "save"
			? { entryId: picked.entryId, shownUsername: response.chosenUsername }
			: {}),
		...(asNew ? { asNew } : {}),
	};
}

async function cornerPromptResponse(
	message: any,
	sender: chrome.runtime.MessageSender,
): Promise<MessageEnvelope> {
	try {
		const response = message.payload as CornerPromptResponse;
		// Tab, hostname and stash key from the verified sender (the card is drawn in the top frame
		// only); promptId guards against a stale prompt committing across an unlock cycle.
		const scope = stashScope(sender);
		const commits = COMMITS.has(response.action);
		if (!scope) return commits ? { ok: false, error: "no such prompt" } : { ok: true, data: null };
		const { tabId, etld1, hostname } = scope;
		const capture = await readPendingCapture(tabId, etld1);
		if (!capture || capture.promptId !== response.promptId) {
			// Stale or missing prompt: honor dismiss/never but commit nothing, and say a login is saved
			// only when it was.
			if (commits) {
				return (await savedPrompts()).includes(response.promptId)
					? { ok: true, data: null }
					: { ok: false, error: "no such prompt" };
			}
			if (response.action === "never") await appendNeverSaveSite(hostname);
			await clearPendingCapture(tabId, etld1);
			return { ok: true, data: null };
		}

		if (response.action === "dismiss") {
			await clearPendingCapture(tabId, etld1);
			return { ok: true, data: null };
		}
		if (response.action === "never") {
			await appendNeverSaveSite(hostname);
			await clearPendingCapture(tabId, etld1);
			return { ok: true, data: null };
		}
		if (!commits) {
			return { ok: false, error: `unknown action: ${response.action}` };
		}
		if (response.action === "update" && !response.chosenEntryId) {
			return { ok: false, error: "update missing chosenEntryId" };
		}
		const answer = await answeredCard(capture, response);
		// Parked until it's in the vault, with the username typed: it may be the only copy of the
		// password, and one that couldn't be saved is offered again in this tab.
		if (answer.capture !== capture) await writePendingCapture(answer.capture);
		if (vaultIsOpen(answer.vaultId)) {
			await commitCapture(answer);
			await settleCapture(answer.capture);
		} else {
			// Locked, or it has locked since the card came up. Unlocking it picks this up again.
			await api.storage.session.set({ [CORNER_HANDOFF_KEY]: answer });
			await openUnlockView(answer.vaultId);
		}
		return { ok: true, data: null };
	} catch (err) {
		console.error("[bramble:bg] CORNER_PROMPT_RESPONSE failed", err);
		return { ok: false, error: String(err) };
	}
}

async function cornerFlushHandoff(): Promise<MessageEnvelope> {
	// Popup signals a post-unlock flush of a parked corner-prompt handoff;
	// commit here so unlocked and unlock-first flows share one encrypt path.
	try {
		const r = await api.storage.session.get(CORNER_HANDOFF_KEY);
		const handoff = r[CORNER_HANDOFF_KEY] as CornerHandoff | undefined;
		if (!handoff) {
			return { ok: true, data: false };
		}
		// Check BEFORE consuming: a flush for another vault's unlock must leave the handoff parked for
		// its own, never destroy the only copy of the capture.
		if (!vaultIsOpen(handoff.vaultId)) {
			return { ok: false, error: "vault still locked" };
		}
		await api.storage.session.remove(CORNER_HANDOFF_KEY);
		const { capture } = handoff;
		// Its card came back with the page and was answered again, once the vault was open.
		if ((await savedPrompts()).includes(capture.promptId)) return { ok: true, data: false };
		// The corner card is long gone by the time this lands, so tell the UI that just unlocked how
		// it went. Best-effort: no receiver is fine.
		const report = (kind: string) =>
			void api.runtime
				.sendMessage({ type: "CORNER_SAVED", payload: { kind, hostname: capture.hostname } })
				.catch(() => {});
		try {
			const saved = await commitCapture(handoff);
			await settleCapture(capture);
			if (saved) report(saved);
		} catch (err) {
			report(handoff.entryId === undefined ? "not-saved" : "not-updated");
			// Has the page ask for the card again. The capture itself isn't sent: the tab may be on
			// another site by now.
			void api.tabs
				.sendMessage(capture.tabId, { type: "CORNER_PROMPT_REOFFER" }, { frameId: 0 })
				.catch(() => {});
			throw err;
		}
		return { ok: true, data: true };
	} catch (err) {
		console.error("[bramble:bg] CORNER_FLUSH_HANDOFF failed", err);
		return { ok: false, error: String(err) };
	}
}

/** True for the save card's Username frame: our corner-field.html, framed in a tab. */
function isCornerFieldFrame(sender: chrome.runtime.MessageSender): boolean {
	if (!isExtensionDocument(sender) || sender.tab?.id === undefined || !sender.frameId) return false;
	try {
		return new URL(sender.url ?? "").pathname === "/corner-field.html";
	} catch {
		return false;
	}
}

// The Username frame can't reach its card directly: Firefox gives an embedded extension frame
// no tabs API. Only the payload goes on, and only to the tab's top frame, where the card is.
async function cornerFieldRelay(
	message: any,
	sender: chrome.runtime.MessageSender,
): Promise<MessageEnvelope> {
	const tabId = sender.tab?.id;
	if (tabId === undefined || !isCornerFieldFrame(sender)) return { ok: false, error: "forbidden" };
	const reply = await api.tabs
		.sendMessage(tabId, { type: "CORNER_FIELD", payload: message.payload }, { frameId: 0 })
		.catch(() => undefined);
	return (reply as MessageEnvelope | undefined) ?? { ok: false, error: "no card" };
}

on("CORNER_PROMPT_CAPTURE", cornerPromptCapture);
on("CORNER_PROMPT_QUERY", cornerPromptQuery);
// One answer at a time, so a second one to the same card finds the first one's login saved.
const answering = namedLock("bramble:corner-answer");
on("CORNER_PROMPT_RESPONSE", (message, sender) =>
	answering(() => cornerPromptResponse(message, sender)),
);
on(
	"CORNER_FLUSH_HANDOFF",
	extensionOnly(() => answering(cornerFlushHandoff)),
);
on("CORNER_FIELD", cornerFieldRelay);
