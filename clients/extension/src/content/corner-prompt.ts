/// <reference types="chrome" />

import { api } from "./content-api";
import { cornerStyles } from "./html/corner-styles";
import { saveLoginBody } from "./html/save-login-body";
import { savePasskeyBody } from "./html/save-passkey-body";
import { updateLoginBody } from "./html/update-login-body";
import { t } from "./i18n";
import { EARLY_CLICK_MS, hostIsTrustworthy } from "./legibility";
import {
	isExtensionAlive,
	markExtensionDead,
	onTeardown,
	safeRequest,
	safeSendMessage,
} from "./lifecycle";
import { styleShadow } from "./shadow-style";
import { html, nest } from "./template";
import { applyTextScale, watchTextScale } from "./text-scale";
import { applyColors } from "./theme-colors";
import type { CornerPromptPayload } from "./types";
import { type VisibilityVouch, vouchVisibility } from "./visibility-vouch";

const CORNER_ID = "bramble-corner-prompt";

// The save/update card is page-level UI, so render it only in the top frame.
// Capture still runs in every frame (so logins inside an iframe, e.g. Apple ID,
// are caught); the resulting prompt is shown once, on the page itself.
const isTopFrame = (): boolean => window.top === window.self;

let cornerPromptEl: HTMLElement | null = null;
// Closed shadow root of the corner prompt; in-card DOM queries go through this.
let cornerShadow: ShadowRoot | null = null;
let currentPrompt: CornerPromptPayload | null = null;
// When a frame first found the card on screen and laid out as the frame before it did (a
// performance.now() time), or null while the last frame found it hidden, covered or moved, or none
// has looked since it appeared or was put back. A click counts only EARLY_CLICK_MS after it, so a
// page can't move, fade or relayout the card under a click already on its way. It counts from a
// frame, not from the change: a page that keeps its main thread busy holds a change off screen
// while time runs.
let cornerSteadySince: number | null = null;
// The card's box and its gated buttons' places as the last frame saw them. The buttons are measured
// too: page CSS inherited through the shadow boundary (`direction`, for one) can move them inside a
// box that stays put. Their layout, not their drawn box, which a press scales.
let cornerLayout = "";
let cornerWatch: number | null = null;

function cornerLayoutNow(): string {
	if (!cornerPromptEl || !cornerShadow) return "";
	const r = cornerPromptEl.getBoundingClientRect();
	const buttons = [...cornerShadow.querySelectorAll<HTMLElement>(CONSENT_BUTTONS)].map(
		(b) => `${b.offsetLeft},${b.offsetTop},${b.offsetWidth},${b.offsetHeight}`,
	);
	return [`${r.x},${r.y},${r.width},${r.height}`, ...buttons].join(";");
}

/** Watches the card every frame while it is in the page. It has to be seen steady afresh. */
function watchCorner(): void {
	stopCornerWatch();
	cornerSteadySince = null;
	cornerLayout = "";
	const tick = (): void => {
		cornerWatch = null;
		// Gone, for good or until it is put back and watched again.
		if (!cornerPromptEl?.isConnected) {
			cornerSteadySince = null;
			return;
		}
		const layout = cornerLayoutNow();
		if (layout !== cornerLayout || !hostIsTrustworthy(cornerPromptEl)) cornerSteadySince = null;
		else cornerSteadySince ??= performance.now();
		cornerLayout = layout;
		cornerWatch = requestAnimationFrame(tick);
	};
	cornerWatch = requestAnimationFrame(tick);
}

function stopCornerWatch(): void {
	if (cornerWatch !== null) cancelAnimationFrame(cornerWatch);
	cornerWatch = null;
}

// The save card's Username is typed in an extension-origin frame: a box in the page's own
// document, closed shadow root or not, hands the page every keystroke. See docs/autofill.md.
const FIELD_URL = api.runtime.getURL("corner-field.html");
// How long a save waits for the frame's latest text before settling for the last it pushed.
const FIELD_FLUSH_MS = 1000;

interface UsernameField {
	id: string;
	frame: HTMLIFrameElement;
	/** The read-only box, shown until the frame reports and for good where the page blocks it. */
	box: HTMLInputElement;
	/** The frame's text as last reported; null until it has loaded. */
	value: string | null;
}
let usernameField: UsernameField | null = null;
let flushCount = 0;
let pendingFlush: { n: number; done: () => void } | null = null;
// Take no other click while waiting for the Username frame or the background's reply.
let saving = false;

// A page that swaps out <body> after signup takes the card with it, so put it back until answered.
// Capped, or a page that keeps removing it would loop with us forever.
const MAX_REMOUNTS = 5;
let remounts = 0;
const remounter = new MutationObserver(() => {
	if (!cornerPromptEl || cornerPromptEl.isConnected || !document.body) return;
	if (++remounts > MAX_REMOUNTS) {
		remounter.disconnect();
		return;
	}
	document.body.appendChild(cornerPromptEl);
	watchCorner();
});

// Consent counts only on a card the user can see, and not in its first moments or just after it
// moved (a click aimed at whatever sat there before): a page could otherwise fade, cover or move
// it under the cursor. A click must also be vouched for by the browser; keys need not be, as the
// page can't focus the card. Show is held to the same, as it puts the password on screen.
const CONSENT = new Set([
	"passkey-approve",
	"passkey-pick",
	"save",
	"save-new",
	"update",
	"save-unlock-first",
	"toggle-password",
]);
const CONSENT_BUTTONS = [...CONSENT].map((a) => `[data-tp-action="${a}"]`).join();
let cornerVouch: VisibilityVouch | null = null;

function consentCounts(e: Event): boolean {
	if (!cornerPromptEl || !hostIsTrustworthy(cornerPromptEl)) return false;
	// The page took the card out and put it back itself.
	if (cornerWatch === null) {
		watchCorner();
		return false;
	}
	// Moved since the last frame: the click may be aimed at what was there.
	if (cornerLayoutNow() !== cornerLayout) return false;
	if (cornerSteadySince === null || performance.now() - cornerSteadySince < EARLY_CLICK_MS) {
		return false;
	}
	const pointer = (e as MouseEvent).detail > 0;
	if (pointer && cornerVouch) {
		if (cornerVouch.justVisible()) return false;
		if (!cornerVouch.visible()) {
			showKeyboardHint();
			return false;
		}
	}
	return true;
}

/** Under a refused click, say how to answer from the keyboard instead. */
function showKeyboardHint(): void {
	const card = cornerShadow?.querySelector(".tp-card");
	if (!card || card.querySelector(".tp-hint")) return;
	const hint = document.createElement("div");
	hint.className = "tp-hint";
	hint.setAttribute("role", "status");
	hint.textContent = t("cardUseKeyboard");
	const actions = card.querySelector(".tp-actions");
	if (actions) actions.before(hint);
	else card.append(hint);
}

function removeCornerPrompt(): void {
	remounter.disconnect();
	stopCornerWatch();
	if (cornerPromptEl) {
		cornerPromptEl.remove();
		cornerPromptEl = null;
	}
	cornerVouch?.stop();
	cornerVouch = null;
	cornerShadow = null;
	currentPrompt = null;
	usernameField = null;
	saving = false;
	pendingFlush?.done();
}

/** Picks up a save/update prompt stashed by a prior page's submit (post-navigation capture). */
export function queryCornerPrompt(): void {
	if (!isTopFrame()) return;
	if (!isExtensionAlive()) return;
	try {
		api.runtime
			.sendMessage({ type: "CORNER_PROMPT_QUERY" })
			.then((resp: { ok: boolean; data?: CornerPromptPayload | null } | undefined) => {
				if (!resp?.ok || !resp.data) return;
				handleCornerPromptShow(resp.data);
			})
			.catch(() => {});
	} catch {
		markExtensionDead();
	}
}

/** Renders the "Save New Login" card body. */
function buildSaveLoginBody(p: Extract<CornerPromptPayload, { kind: "save-login" }>): string {
	const primaryLabel = t(p.locked ? "actionUnlockAndSave" : "actionSave");
	const primaryAction = p.locked ? "save-unlock-first" : "save";
	const { username, password, hostname } = p;
	return saveLoginBody({
		username,
		password,
		hostname,
		primaryAction,
		primaryLabel,
		// Shown on another host of the site than the one that captured it (a sign-in landing on
		// www.): that page never had the login, so its document gets neither value. The Username
		// frame, which it can't read, still shows the username.
		elsewhere: location.hostname !== hostname,
	});
}

/** Renders the "Update login" card body; "Save as new" keeps existing entries instead of rotating. */
function buildUpdateLoginBody(p: Extract<CornerPromptPayload, { kind: "update-login" }>): string {
	const primaryLabel = t(p.locked ? "actionUnlockAndUpdate" : "actionUpdate");
	const primaryAction = p.locked ? "save-unlock-first" : "update";
	// >1 candidate: ask which entry to update; exactly 1: confirm the rotation.
	const title = t(p.candidates.length > 1 ? "updateExistingTitle" : "updateSavedTitle");
	return updateLoginBody({
		title,
		hostname: p.hostname,
		primaryAction,
		primaryLabel,
		candidates: p.candidates,
		newUsername: p.newUsername,
	});
}

function sendCornerResponse(action: "dismiss" | "never"): void {
	if (!currentPrompt) return;
	safeSendMessage({
		type: "CORNER_PROMPT_RESPONSE",
		payload: { promptId: currentPrompt.promptId, action },
	});
}

/** Only a positive acknowledgment dismisses the card; the notice never shows errors or values. */
async function submitLogin(
	action: "save" | "save-new" | "update" | "save-unlock-first",
	chosenEntryId?: string,
): Promise<void> {
	const prompt = currentPrompt;
	const card = cornerShadow?.querySelector<HTMLElement>(".tp-card");
	if (!prompt || !card) return;
	saving = true;
	if (prompt.kind === "save-login") {
		await flushUsernameField();
		if (!cornerShadow?.contains(card)) return;
	}
	const result = await safeRequest<{ ok: boolean }>({
		type: "CORNER_PROMPT_RESPONSE",
		payload: {
			promptId: prompt.promptId,
			action,
			...(chosenEntryId ? { chosenEntryId } : {}),
			...replyUsername(),
		},
	});
	if (!cornerShadow?.contains(card)) return;
	if (result?.ok === true) {
		removeCornerPrompt();
		return;
	}
	currentPrompt = null;
	usernameField = null;
	stopCornerWatch();
	cornerVouch?.stop();
	cornerVouch = null;
	const notice =
		prompt.kind === "save-login" && !chosenEntryId ? "loginNotSaved" : "loginNotUpdated";
	card.innerHTML = html`<div class="tp-head"><div role="alert">${t(notice)}</div><button class="tp-close" data-tp-action="dismiss" aria-label="${t("notNow")}">×</button></div>`;
	card.querySelector("button")?.addEventListener("click", removeCornerPrompt);
}

// Passkey cards reply on their own channel: the create()/get() call is blocking on
// the background, which resolves the pending proxy request from this message. On approve,
// include the picked login id (or "new") when the card is a create picker.
function sendPasskeyResponse(approved: boolean, explicitChoice?: string): void {
	if (!currentPrompt) return;
	// The row-click flow passes the picked value directly; the button flow (no list) reads a
	// checked radio if present (there is none when there's nothing to choose).
	let choice = explicitChoice;
	if (approved && choice === undefined) {
		choice = cornerShadow?.querySelector<HTMLInputElement>(
			'input[name="tp-passkey-target"]:checked',
		)?.value;
	}
	safeSendMessage({
		type: "PASSKEY_PROMPT_RESPONSE",
		payload: { promptId: currentPrompt.promptId, approved, ...(choice ? { choice } : {}) },
	});
}

function closeOverflowMenu(): void {
	cornerShadow?.querySelector(".tp-menu")?.remove();
}

/** Loads the Username frame beside the card's read-only box, which stays if the page blocks it. */
function mountUsernameField(shadow: ShadowRoot): void {
	const box = shadow.querySelector<HTMLInputElement>("#tp-username");
	if (!box) return;
	// Unguessable, so a copy of the frame a page embeds itself has no card to talk to.
	const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
		b.toString(16).padStart(2, "0"),
	).join("");
	const frame = document.createElement("iframe");
	frame.className = "tp-field";
	frame.title = t("fieldUsername");
	frame.setAttribute("scrolling", "no");
	frame.hidden = true;
	frame.src = `${FIELD_URL}?id=${id}`;
	box.after(frame);
	usernameField = { id, frame, box, value: null };
}

/** A message from the Username frame, relayed by the background. */
export function handleCornerField(payload: unknown): { ok: boolean; data?: { value: string } } {
	const p = payload as { id?: unknown; op?: unknown; value?: unknown; flush?: unknown } | undefined;
	const field = usernameField;
	if (!field || currentPrompt?.kind !== "save-login" || p?.id !== field.id) return { ok: false };
	if (p.op === "open") {
		// A frame the page made reload gets back what the user had typed.
		return { ok: true, data: { value: field.value ?? currentPrompt.username } };
	}
	if (p.op !== "value" || typeof p.value !== "string") return { ok: false };
	if (field.value === null) {
		// Its first report: the frame is live, so it takes the box's place and size.
		field.frame.style.height = `${field.box.offsetHeight || 38}px`;
		field.frame.hidden = false;
		field.box.hidden = true;
	}
	field.value = p.value;
	if (pendingFlush && p.flush === pendingFlush.n) pendingFlush.done();
	return { ok: true };
}

/** Resolves once the frame has reported its text as of now, or after FIELD_FLUSH_MS. */
function flushUsernameField(): Promise<void> {
	const win =
		usernameField && usernameField.value !== null ? usernameField.frame.contentWindow : null;
	if (!win) return Promise.resolve();
	return new Promise((resolve) => {
		const n = ++flushCount;
		const timer = setTimeout(done, FIELD_FLUSH_MS);
		function done(): void {
			clearTimeout(timer);
			if (pendingFlush?.n === n) pendingFlush = null;
			resolve();
		}
		pendingFlush = { n, done };
		// Carries only a counter, so "*" is fine.
		win.postMessage({ type: "CORNER_FIELD_FLUSH", n }, "*");
	});
}

/** The Username box's text, or the username an update card shows, which may have been typed on
 *  the save card it came from. */
function replyUsername(): { editedUsername?: string } {
	const typed =
		usernameField?.value ??
		(currentPrompt?.kind === "update-login" ? currentPrompt.newUsername : undefined);
	return typed === undefined ? {} : { editedUsername: typed };
}

/** The save card's menu: the same sign-in as an update to one of the site's logins. */
async function updateExisting(
	prompt: Extract<CornerPromptPayload, { kind: "save-login" }>,
): Promise<void> {
	saving = true;
	await flushUsernameField();
	if (currentPrompt !== prompt || !prompt.others?.length) return;
	handleCornerPromptShow({
		kind: "update-login",
		promptId: prompt.promptId,
		hostname: prompt.hostname,
		locked: prompt.locked,
		candidates: prompt.others,
		newPassword: prompt.password,
		newUsername: usernameField?.value ?? prompt.username,
	});
}

/** The update card's login: the one picked, or the only one offered. */
function chosenUpdateTarget(shadow: ShadowRoot): string | undefined {
	return (
		shadow.querySelector<HTMLInputElement>('input[name="tp-update-target"]:checked') ??
		shadow.querySelector<HTMLInputElement>('input[type="hidden"][name="tp-update-target"]')
	)?.value;
}

/** Enables the update card's button once a login is picked. */
function handleUpdateTargetPicked(): void {
	if (!cornerShadow || !chosenUpdateTarget(cornerShadow)) return;
	const primary = cornerShadow.querySelector<HTMLButtonElement>(".tp-btn-primary");
	if (primary) primary.disabled = false;
}

/** Delegated click handler for all action buttons inside the corner-prompt card. */
function handleCornerCardClick(e: Event): void {
	if (saving) return;
	const target = e.target;
	if (!(target instanceof HTMLElement)) return;
	const actionEl = target.closest<HTMLElement>("[data-tp-action]");
	// Any click that isn't the overflow toggle or the menu itself closes an open menu.
	if (actionEl?.dataset.tpAction !== "toggle-menu") {
		if (!target.closest(".tp-menu")) closeOverflowMenu();
	}
	if (!actionEl || !cornerShadow?.contains(actionEl)) return;
	const action = actionEl.dataset.tpAction;
	if (!action || !currentPrompt) return;
	if (CONSENT.has(action) && !consentCounts(e)) return;

	if (action === "toggle-password") {
		const pw = cornerShadow.querySelector<HTMLInputElement>("#tp-password");
		if (!pw) return;
		pw.type = pw.type === "password" ? "text" : "password";
		actionEl.textContent = t(pw.type === "password" ? "toggleShow" : "toggleHide");
		return;
	}
	if (action === "toggle-menu") {
		const existing = cornerShadow.querySelector(".tp-menu");
		if (existing) {
			existing.remove();
			return;
		}
		const menu = document.createElement("div");
		menu.className = "tp-menu";
		const update =
			currentPrompt.kind === "save-login" && currentPrompt.others?.length
				? html`<button data-tp-action="update-existing">${t("menuUpdateExisting")}</button>`
				: "";
		menu.innerHTML = html`${nest(update)}<button data-tp-action="never">${t("menuNeverForSite")}</button>`;
		const actions = cornerShadow.querySelector(".tp-actions");
		(actions ?? cornerShadow).appendChild(menu);
		return;
	}

	if (action === "update-existing") {
		if (currentPrompt.kind === "save-login") void updateExisting(currentPrompt);
		return;
	}
	if (action === "save" || action === "save-new") {
		// Save as new skips dedupe, even when the site has just one login.
		void submitLogin(action);
		return;
	}
	if (action === "update" || action === "save-unlock-first") {
		const chosenEntryId = chosenUpdateTarget(cornerShadow);
		if (currentPrompt.kind === "update-login" && !chosenEntryId) return;
		void submitLogin(action, chosenEntryId);
		return;
	}
	if (action === "passkey-pick") {
		// Clicking an account row acts immediately (sign in / attach) with that choice.
		sendPasskeyResponse(true, actionEl.dataset.tpValue);
		removeCornerPrompt();
		return;
	}
	if (action === "passkey-approve") {
		sendPasskeyResponse(true);
		removeCornerPrompt();
		return;
	}
	if (action === "passkey-dismiss") {
		sendPasskeyResponse(false);
		removeCornerPrompt();
		return;
	}
	if (action === "dismiss") {
		sendCornerResponse("dismiss");
		removeCornerPrompt();
		return;
	}
	if (action === "never") {
		sendCornerResponse("never");
		removeCornerPrompt();
		return;
	}
}

/** Mounts the save/update corner prompt in the top-right of the page. */
export function handleCornerPromptShow(payload: CornerPromptPayload): void {
	// CORNER_PROMPT_SHOW is broadcast to every frame in the tab; only the top
	// frame paints the card (sub-frames would render it inside the iframe).
	if (!isTopFrame()) return;
	removeCornerPrompt();
	currentPrompt = payload;

	const root = document.createElement("div");
	root.id = CORNER_ID;
	// Inline so we don't depend on the inner stylesheet loading first. pointer-events: modals set
	// `body { pointer-events: none }`, which the host would inherit.
	root.style.cssText =
		"position: fixed; top: 16px; right: 16px; z-index: 2147483647; pointer-events: auto;";
	// Closed shadow root: keeps the captured credential out of page-readable DOM.
	const shadow = root.attachShadow({ mode: "closed" });
	let body: string;
	if (payload.kind === "save-login") {
		body = buildSaveLoginBody(payload);
	} else if (payload.kind === "update-login") {
		body = buildUpdateLoginBody(payload);
	} else {
		let label: string;
		if (payload.intent === "get") label = t(payload.locked ? "passkeyUnlockUse" : "passkeyUse");
		else if (payload.existingLoginName)
			label = t(payload.locked ? "passkeyUnlockAdd" : "passkeyAdd");
		else label = t(payload.locked ? "actionUnlockAndSave" : "passkeySave");
		body = savePasskeyBody({
			rpId: payload.rpId,
			rpName: payload.rpName,
			userName: payload.userName,
			intent: payload.intent,
			existingLoginName: payload.existingLoginName,
			candidates: payload.candidates,
			passkeyChoices: payload.passkeyChoices,
			primaryLabel: label,
			locked: payload.locked,
			requester: payload.requester,
			pageOrigin: location.origin,
		});
	}
	// The card's box styling lives on the inner .tp-card (not :host) so a host
	// page's CSS reset can't reach it; the shadow boundary keeps it encapsulated.
	shadow.innerHTML = `<div class="tp-card">${body}</div>`;
	styleShadow(shadow, cornerStyles);
	applyColors(shadow.querySelector(".tp-card") as HTMLElement);
	watchTextScale();
	applyTextScale(shadow, shadow.querySelector(".tp-card") as HTMLElement);
	shadow.addEventListener("click", handleCornerCardClick, true);
	if (payload.kind === "update-login") shadow.addEventListener("change", handleUpdateTargetPicked);
	if (payload.kind === "save-login") mountUsernameField(shadow);

	cornerPromptEl = root;
	cornerShadow = shadow;
	document.body.appendChild(root);
	cornerVouch = vouchVisibility(root);
	watchCorner();
	// Passkey cards are left alone: their consent rules assume the card was never moved.
	if (payload.kind === "save-login" || payload.kind === "update-login") {
		remounts = 0;
		remounter.observe(document, { childList: true, subtree: true });
	}
}

// Clicking outside the card closes the overflow menu but keeps the card (so the
// captured credential isn't lost).
document.addEventListener(
	"mousedown",
	(e) => {
		if (!cornerPromptEl) return;
		const target = e.target;
		if (!(target instanceof Node)) return;
		if (!cornerPromptEl.contains(target)) closeOverflowMenu();
	},
	true,
);

onTeardown(removeCornerPrompt);
