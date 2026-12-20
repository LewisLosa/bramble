/// <reference types="chrome" />

import type {
	CornerPromptPayload,
	CornerPromptResponse,
	LoginIndexEntry,
	SaveLoginPrompt,
	UpdateLoginPrompt,
} from "@core/adapters/autofill";
import { queueIconFetch, savedWantsIcon } from "@core/entry-icons/fetch-queue";
import type { Entry, EntryData } from "@core/hooks/useVault";
import {
	compareHlc,
	entryConflicts,
	type Hlc,
	heldVersions,
	nextCausal,
	nextVersion,
} from "@core/sync";
import { loginHosts } from "@core/vault/autofill-index";
import { fillUsername, loginIdOf } from "@core/vault/custom-fields";
import { normalizeEntryData } from "@core/vault/entry-normalize";
import { sameCredential, stampedPlaintext } from "@core/vault/parts";
import { withPasswordChangelog } from "@core/vault/password-changelog";
import type { EncryptedEntry } from "@core/vault-format";
import { type DedupeOutcome, effectivePort, hostnameMatches, registrableDomain } from "../dedupe";
import { api } from "../platform-api";
import { isExtensionDocument } from "../sender";
import { CORNER_HANDOFF_KEY } from "../session-keys";
import { extensionStorage } from "../storage";
import {
	addLoginEntry,
	dedupeCapture,
	getIndexEntry,
	hydrateAutofillIndexFromDisk,
	sameSiteAsTop,
	updateLoginCredentials,
} from "./autofill-index";
import { sendToOffscreen } from "./offscreen-client";
import { openUnlockView } from "./popout";
import { appendNeverSaveSite, getNeverSaveSites, getOfferToSavePref, isMutedSite } from "./prefs";
import { type MessageEnvelope, on } from "./router";
import {
	autofillSessionIsStable,
	autofillSessionOwner,
	autofillSessionOwnerIsCurrent,
	autofillSessionSnapshot,
	refreshActiveVaultId,
	requireActiveVaultId,
	vaultLocked,
} from "./session";
import { nextStamp } from "./sync-clock";
import { broadcastVaultChanged, changeVaultEntries } from "./vault-io";

// Session stash for an in-flight capture, keyed one per eTLD+1.
export const CAPTURE_KEY_PREFIX = "capture.pending.";

interface PendingCapture {
	promptId: string;
	etld1: string;
	/** The tab that captured it: only that tab's top frame is ever offered it. */
	tabId: number;
	hostname: string;
	/** The page's effective port, for the "exact" policy's port pin. */
	port?: string;
	username: string;
	password: string;
	capturedAt: number;
	// Only nonsecret identity and version. Never refresh an offered revision on a page-load query.
	offered?: { vaultId: string; targets: { id: string; revision: Hlc; credentialAt?: Hlc }[] };
	// Set by a signup capture: a brand-new login, so never fold it into an existing entry even if
	// one is saved for the site (dedupe matches on hostname alone). A `generated` one is the
	// exception: its password already identifies the login it was saved to.
	newLogin?: boolean;
	// Set when the password is the picker's suggestion, which is unique enough to identify a login.
	generated?: boolean;
}

interface CornerHandoff {
	intent: "save" | "update";
	capture: PendingCapture;
	chosenEntryId?: string;
}

// A parked capture is for the tab that made it, on the same registrable domain (a sign-in on
// login.example.com landing on www.example.com), and only for a few minutes. Any other tab, any
// frame inside the page, or the same tab much later gets nothing.
const CAPTURE_TTL_MS = 5 * 60 * 1000;

function captureStashKey(tabId: number, etld1: string): string {
	return `${CAPTURE_KEY_PREFIX}${tabId}.${etld1}`;
}

// Keep stash read/modify/write together so no query or response races a first offer back in.
let stashTail: Promise<void> = Promise.resolve();
function withStash<T>(op: () => Promise<T>): Promise<T> {
	const run = stashTail.then(op, op);
	stashTail = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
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

async function writePendingCapture(capture: PendingCapture, generation: number): Promise<boolean> {
	if (!autofillSessionIsStable(generation)) return false;
	const key = captureStashKey(capture.tabId, capture.etld1);
	await api.storage.session.set({ [key]: capture });
	// Lock clears handoffs outside this queue, including during a pending set.
	if (autofillSessionIsStable(generation)) return true;
	await api.storage.session.remove(key);
	return false;
}

function clearPendingCapture(tabId: number, etld1: string, promptId?: string): Promise<void> {
	return withStash(async () => {
		if (promptId && (await readPendingCapture(tabId, etld1))?.promptId !== promptId) return;
		await api.storage.session.remove(captureStashKey(tabId, etld1));
	});
}

/** Dedupe outcome for a capture. A signup forces a fresh save unless its suggestion is already saved. */
function captureOutcome(capture: PendingCapture): DedupeOutcome {
	if (capture.newLogin && !capture.generated) return { kind: "save" };
	const outcome = dedupeCapture(capture.hostname, capture.username, capture.password, capture.port);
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

/** A reload's first unlocked offer binds the prompt; a later query never widens it. */
function bindOffer(capture: PendingCapture, outcome: DedupeOutcome): PendingCapture {
	if (capture.offered || vaultLocked()) return capture;
	const candidates =
		outcome.kind === "update"
			? outcome.candidates
			: outcome.kind === "save"
				? outcome.others
				: undefined;
	const targets =
		candidates?.flatMap(({ id, revision, credentialAt }) =>
			revision ? [{ id, revision, credentialAt }] : [],
		) ?? [];
	return { ...capture, offered: { vaultId: requireActiveVaultId(), targets } };
}

function buildCornerPayload(
	capture: PendingCapture,
	outcome: DedupeOutcome,
	locked: boolean,
): CornerPromptPayload | null {
	if (outcome.kind === "exact") return null;
	const choices = (logins: LoginIndexEntry[]) =>
		logins.map((c) => ({ id: c.id, name: c.name, username: c.username }));
	if (outcome.kind === "save") {
		const payload: SaveLoginPrompt = {
			kind: "save-login",
			promptId: capture.promptId,
			hostname: capture.hostname,
			locked,
			username: capture.username,
			password: capture.password,
			...(outcome.others?.length ? { others: choices(outcome.others) } : {}),
		};
		return payload;
	}
	const payload: UpdateLoginPrompt = {
		kind: "update-login",
		promptId: capture.promptId,
		hostname: capture.hostname,
		locked,
		candidates: choices(outcome.candidates),
		newPassword: capture.password,
		newUsername: capture.username,
	};
	return payload;
}

function newLoginPlaintext(capture: PendingCapture, editedUsername?: string): string {
	const username = editedUsername ?? capture.username;
	return JSON.stringify({
		type: "login",
		name: capture.hostname,
		urls: [`https://${capture.hostname}`],
		username,
		password: capture.password,
	});
}

/** Encrypt and append a new login from a corner-prompt capture, updating index and disk. */
async function commitCornerSave(
	capture: PendingCapture,
	editedUsername: string | undefined,
): Promise<void> {
	// The active vault: read/write ITS blob and tag every crypto op with it, so a save while the
	// active vault isn't the primary can't seal an entry under the active VEK into the primary's
	// blob. See docs/multiple-vaults.md "Latent cross-vault callers".
	const vaultId = requireActiveVaultId();
	const id = globalThis.crypto.randomUUID();
	const hlc = await nextStamp();
	const plaintext = stampedPlaintext(
		id,
		JSON.parse(newLoginPlaintext(capture, editedUsername)) as EntryData,
		undefined,
		hlc,
	);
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

	const username = editedUsername ?? capture.username;
	await addLoginEntry({
		type: "login",
		id,
		revision: hlc,
		credentialAt: hlc,
		hostnames: [capture.hostname],
		name: capture.hostname,
		username,
		password: capture.password,
	} satisfies LoginIndexEntry);
	// The vault fetches its icon the next time it is open, where fetching is on.
	const login = { type: "login", urls: [`https://${capture.hostname}`] };
	if (savedWantsIcon(login)) await queueIconFetch(extensionStorage, [id]).catch(() => {});
	await broadcastVaultChanged();
}

class StaleUpdate extends Error {
	constructor() {
		super("The login changed or is no longer available");
	}
}
class NotSaved extends Error {}
/** Refuse to restamp a login, or promote a stale capture, after a save from another window. */
async function commitCornerUpdate(
	capture: PendingCapture,
	chosenEntryId: string,
): Promise<boolean> {
	const indexEntry = getIndexEntry(chosenEntryId);
	if (indexEntry?.type !== "login") {
		throw new StaleUpdate();
	}
	// A password-change form has no username field, so the capture's username is empty; keep the
	// entry's existing username in that case rather than blanking it (only the password rotates).
	const username = capture.username || indexEntry.username;
	// Parity with authorizeFill: only overwrite a login the captured hostname matches, so a
	// capture on site A can never be written into site B's entry. See docs/sec-audit-7726.md (A4).
	if (!hostnameMatches(indexEntry, capture.hostname, capture.port)) {
		throw new Error("update target is not offered on this origin");
	}
	const owner = autofillSessionOwner();
	const indexed = indexEntry.revision;
	if (!owner || !indexed) throw new StaleUpdate();
	const { vaultId } = owner;
	const offer = capture.offered?.targets.find((c) => c.id === chosenEntryId);
	if (!offer || capture.offered?.vaultId !== vaultId) throw new StaleUpdate();
	const expected = offer.revision;
	const checkSession = () => {
		if (!autofillSessionOwnerIsCurrent(owner)) throw new StaleUpdate();
	};
	let revision: Hlc | undefined;
	await changeVaultEntries(
		vaultId,
		async (entries, payload) => {
			checkSession();
			const index = entries.findIndex((e) => e.id === chosenEntryId);
			const enc = entries[index];
			if (!enc || entryConflicts(payload).has(chosenEntryId)) throw new StaleUpdate();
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
			checkSession();
			if (
				prev.type !== "login" ||
				prev.archivedAt !== undefined ||
				fillUsername(prev) !== indexEntry.username
			)
				throw new StaleUpdate();
			const { hostnames, ports } = loginHosts(prev.urls);
			if (
				!hostnameMatches(
					{ ...indexEntry, hostnames, ports, subdomainMatch: prev.subdomainMatch },
					capture.hostname,
					capture.port,
				)
			)
				throw new StaleUpdate();
			if (prev.password === capture.password && prev.username === username) return null;
			if (
				((compareHlc(enc.hlc, expected) !== 0 || compareHlc(indexed, expected) !== 0) &&
					!sameCredential(prev, enc, { hlc: expected }, offer.credentialAt)) ||
				prev.password !== indexEntry.password ||
				prev.name !== indexEntry.name
			)
				throw new StaleUpdate();
			const hlc = await nextStamp();
			const held = heldVersions(payload, enc.id);
			const v = nextVersion({ hlc, bases: [enc], held });
			// As an edit in the app: the replaced password goes into the history.
			const updated: EntryData = withPasswordChangelog(
				{
					...prev,
					id: enc.id,
					// A login filled from its Login ID keeps its Username (docs/custom-fields.md).
					username:
						prev.type === "login" && loginIdOf(prev.customFields) === username
							? prev.username
							: username,
					password: capture.password,
					// The old password's result; the detail view re-checks the new one when opened.
					breach: undefined,
					updatedAt: v.hlc.wall,
				} as Entry,
				{ ...prev, id: enc.id } as Entry,
				v.hlc.wall,
			);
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
			revision = v.hlc;
			entries[index] = { id: enc.id, ...fresh, hlc: v.hlc, ...v.causal };
			return entries;
		},
		checkSession,
	);
	if (!revision) return false;
	// Committed on disk: a lock now only skips the index update, it doesn't undo the save.
	if (autofillSessionOwnerIsCurrent(owner))
		updateLoginCredentials(chosenEntryId, username, capture.password, revision);
	await broadcastVaultChanged();
	return true;
}

/** Respect a locked capture's first offer; a vanished update target never becomes a new login. */
async function commitAfterUnlock(
	capture: PendingCapture,
	chosenEntryId?: string,
): Promise<"save" | "update" | null> {
	const outcome = captureOutcome(capture);
	if (outcome.kind === "exact") return null;
	if (chosenEntryId && outcome.kind !== "update") throw new StaleUpdate();
	if (outcome.kind === "update" && (chosenEntryId || outcome.candidates.length === 1)) {
		const targetId = chosenEntryId ?? outcome.candidates[0]!.id;
		const parked = await withStash(() => readPendingCapture(capture.tabId, capture.etld1));
		if (parked && parked.promptId !== capture.promptId) throw new StaleUpdate();
		const offer = parked?.offered
			? { ...capture, offered: parked.offered }
			: bindOffer(capture, outcome);
		return (await commitCornerUpdate(offer, targetId)) ? "update" : null;
	}
	// Several logins and none picked: guessing one overwrites another account's password.
	await commitCornerSave(capture, undefined).catch((cause: unknown) => {
		// A failed new login reads differently from a failed update.
		throw new NotSaved("new login not saved", { cause });
	});
	return "save";
}

/** Dedupe a capture and, if it warrants a prompt, stash it and show the corner card. The card is
 *  drawn only when the tab's top page is on the capture's site (`topIsSameSite`): a page that
 *  frames another site's sign-in must not get that sign-in's card, values and all, in its own
 *  document. The stash still waits for the tab to reach the site. */
async function dispatchCornerPromptForCapture(
	capture: PendingCapture,
	topIsSameSite = true,
): Promise<CornerPromptPayload | null> {
	const generation = autofillSessionSnapshot();
	const offerToSave = await getOfferToSavePref();
	if (!offerToSave) return null;
	if (isMutedSite(capture.hostname, await getNeverSaveSites())) return null;

	await hydrateAutofillIndexFromDisk();
	if (!autofillSessionIsStable(generation)) return null;
	const locked = vaultLocked();
	const outcome = captureOutcome(capture);
	const payload = buildCornerPayload(capture, outcome, locked);
	if (!payload) {
		await clearPendingCapture(capture.tabId, capture.etld1);
		return null;
	}
	const offered = bindOffer(capture, outcome);
	if (!(await withStash(() => writePendingCapture(offered, generation)))) return null;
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
	let port = "";
	try {
		const src = sender.origin ?? sender.url ?? sender.tab?.url ?? "";
		if (src) {
			const url = new URL(src);
			hostname = url.hostname;
			port = effectivePort(url);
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
		port,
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
	const generation = autofillSessionSnapshot();
	const offerToSave = await getOfferToSavePref();
	if (!offerToSave) return { ok: true, data: null };
	const { tabId, etld1 } = scope;
	// Recheck inside the serialized operation: a lock, response or replacement may have raced the read.
	const parked = await withStash(() => readPendingCapture(tabId, etld1));
	if (!parked || !autofillSessionIsStable(generation)) return { ok: true, data: null };
	await hydrateAutofillIndexFromDisk();
	return withStash(async () => {
		const capture = await readPendingCapture(tabId, etld1);
		if (capture?.promptId !== parked.promptId || !autofillSessionIsStable(generation))
			return { ok: true, data: null };
		const outcome = captureOutcome(capture);
		const payload = buildCornerPayload(capture, outcome, vaultLocked());
		if (!payload) {
			await api.storage.session.remove(captureStashKey(tabId, etld1));
			return { ok: true, data: null };
		}
		const offered = bindOffer(capture, outcome);
		if (offered !== capture && !(await writePendingCapture(offered, generation)))
			return { ok: true, data: null };
		return { ok: true, data: payload };
	});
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
		if (!scope) return { ok: false, error: "no prompt for sender" };
		const { tabId, etld1, hostname } = scope;
		const capture = await withStash(() => readPendingCapture(tabId, etld1));
		if (!capture || capture.promptId !== response.promptId) {
			// Never acknowledge a write we couldn't associate with its capture.
			if (response.action !== "dismiss" && response.action !== "never") throw new StaleUpdate();
			if (response.action === "never") await appendNeverSaveSite(hostname);
			await clearPendingCapture(tabId, etld1);
			return { ok: true, data: null };
		}

		if (response.action === "dismiss") {
			await clearPendingCapture(tabId, etld1, capture.promptId);
			return { ok: true, data: null };
		}
		if (response.action === "never") {
			await appendNeverSaveSite(hostname);
			await clearPendingCapture(tabId, etld1, capture.promptId);
			return { ok: true, data: null };
		}
		if (response.action === "save-unlock-first") {
			// The username stays editable on the locked card, so honor an edit on both paths.
			const unlockCapture: PendingCapture = response.editedUsername
				? { ...capture, username: response.editedUsername }
				: capture;
			// Fast path: if already unlocked, commit directly instead of routing through the popup.
			if (!vaultLocked()) {
				await hydrateAutofillIndexFromDisk();
				try {
					await commitAfterUnlock(unlockCapture, response.chosenEntryId);
				} finally {
					await clearPendingCapture(tabId, etld1, capture.promptId);
				}
				return { ok: true, data: null };
			}
			const handoff: CornerHandoff = {
				intent: response.chosenEntryId ? "update" : "save",
				capture: unlockCapture,
				chosenEntryId: response.chosenEntryId,
			};
			await api.storage.session.set({ [CORNER_HANDOFF_KEY]: handoff });
			await openUnlockView();
			return { ok: true, data: null };
		}
		if (response.action === "save") {
			await hydrateAutofillIndexFromDisk();
			const editedCapture: PendingCapture = response.editedUsername
				? { ...capture, username: response.editedUsername }
				: capture;
			const outcome = captureOutcome(editedCapture);
			try {
				if (outcome.kind === "exact") {
					// no-op
				} else if (outcome.kind === "update" && outcome.candidates.length === 1) {
					// Unambiguous match upgrades to update; multiple candidates means user chose Save.
					await commitCornerUpdate(editedCapture, outcome.candidates[0]!.id);
				} else {
					await commitCornerSave(editedCapture, undefined);
				}
			} finally {
				// Always clear, else a lingering stash re-surfaces the card on every reload.
				await clearPendingCapture(tabId, etld1, capture.promptId);
			}
			return { ok: true, data: null };
		}
		if (response.action === "save-new") {
			// "Save as new" on the update card: the user overruled dedupe, so don't re-run it.
			await hydrateAutofillIndexFromDisk();
			try {
				await commitCornerSave(capture, response.editedUsername || undefined);
			} finally {
				await clearPendingCapture(tabId, etld1, capture.promptId);
			}
			return { ok: true, data: null };
		}
		if (response.action === "update") {
			if (!response.chosenEntryId) {
				return { ok: false, error: "update missing chosenEntryId" };
			}
			await hydrateAutofillIndexFromDisk();
			try {
				await commitCornerUpdate(
					response.editedUsername ? { ...capture, username: response.editedUsername } : capture,
					response.chosenEntryId,
				);
			} finally {
				await clearPendingCapture(tabId, etld1, capture.promptId);
			}
			return { ok: true, data: null };
		}
		return { ok: false, error: `unknown action: ${response.action}` };
	} catch (err) {
		if (err instanceof StaleUpdate) return { ok: false, error: err.message };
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
		// The popup fires this the moment its unwrap resolves, but the background mirrors the
		// active vault id from a storage event, which can still be in flight. Re-read it so a
		// freshly-unlocked vault isn't misread as locked.
		await refreshActiveVaultId();
		await hydrateAutofillIndexFromDisk();
		// Check BEFORE consuming: a flush that lands early must leave the handoff parked for the
		// next one (unlock / popup reopen), never destroy the only copy of the capture.
		if (vaultLocked()) {
			return { ok: false, error: "vault still locked" };
		}
		// Committing now: clear first so a racing duplicate flush cannot double-write.
		await api.storage.session.remove(CORNER_HANDOFF_KEY);
		let saved: "save" | "update" | null;
		try {
			saved = await commitAfterUnlock(handoff.capture, handoff.chosenEntryId);
		} catch (err) {
			const created = err instanceof NotSaved;
			if (!(err instanceof StaleUpdate))
				console.error("[bramble:bg] CORNER_FLUSH_HANDOFF commit failed", err);
			// Notify the unlocking view without the capture, the target or any worker error.
			void api.runtime
				.sendMessage({ type: created ? "CORNER_NOT_SAVED" : "CORNER_NOT_UPDATED" })
				.catch(() => {});
			return { ok: false, error: created ? "login not saved" : "login not updated" };
		} finally {
			await clearPendingCapture(
				handoff.capture.tabId,
				handoff.capture.etld1,
				handoff.capture.promptId,
			);
		}
		// The corner card is long gone by the time this lands, so tell the UI that just unlocked
		// to confirm it. Best-effort: no receiver is fine.
		if (saved) {
			void api.runtime
				.sendMessage({
					type: "CORNER_SAVED",
					payload: { kind: saved, hostname: handoff.capture.hostname },
				})
				.catch(() => {});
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
on("CORNER_PROMPT_RESPONSE", cornerPromptResponse);
on("CORNER_FLUSH_HANDOFF", cornerFlushHandoff);
on("CORNER_FIELD", cornerFieldRelay);
