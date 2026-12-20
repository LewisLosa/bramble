// The in-field Bramble marks, the one-time hint and the pick chip. Every field with something to
// offer carries its own mark, in a closed shadow root pinned to that field; the hint and the chip
// ride the host of the field they belong to. A mark opens the list; it never fills.

import { anchorIsLive, deepActiveElement } from "./detection";
import { hostOffset } from "./host-offset";
import { t } from "./i18n";
import { onTeardown } from "./lifecycle";
import {
	endPaddingInUse,
	endPaddingWide,
	type FieldEndStyle,
	isLightInk,
	markBaseInset,
	markMetrics,
	reservedAtEnd,
} from "./mark";
import { styleShadow } from "./shadow-style";

/** One field's host and the parts of its closed shadow root, built the first time it is drawn. */
interface MarkUi {
	host: HTMLElement;
	root: ShadowRoot;
	wrap: HTMLElement;
	button: HTMLButtonElement;
	count: HTMLElement;
	pick: HTMLElement;
	chip: HTMLElement;
	name: HTMLElement;
	/** The chip's second line: what a pick couldn't fill. */
	detail: HTMLElement;
	hint: HTMLElement;
	hintText: HTMLElement;
}

interface Mark {
	field: HTMLInputElement;
	/** The page asked for this field's mark. False while its host only carries a pick chip. */
	wanted: boolean;
	count: number;
	/** A login field, which WebKit browsers draw their own AutoFill key in. */
	login: boolean;
	ui: MarkUi | null;
	/** The host is drawn: the field is live, in sight and big enough. */
	shown: boolean;
	live: boolean;
	rtl: boolean;
	lastLiveCheck: number;
	/** The geometry last written to the host, so a field that has not moved costs no write. */
	geometry: string;
	/** How many times the page took the host out and it was built again. */
	rebuilds: number;
}

const marks = new Map<HTMLInputElement, Mark>();
// A pointer event from inside a closed shadow root reaches the page retargeted to its host.
const fieldByHost = new WeakMap<Node, HTMLInputElement>();
let markAllowed = true;

// One chip and one hint at a time, on whichever field they belong to.
let pickMark: Mark | null = null;
let pickAnim: Animation | null = null;
let pickTimer: ReturnType<typeof setTimeout> | null = null;
let hintMark: Mark | null = null;
let hintTimer: ReturnType<typeof setTimeout> | null = null;

let liveHost: HTMLElement | null = null;
let liveEl: HTMLElement | null = null;

// The field the user is in. Only its mark is in the accessibility tree: every other mark is the
// same button with the same name, at the end of the page, with nothing to say which field it is
// for. A screen-reader user meets the one mark they met before marks were drawn on every field.
let engaged: HTMLInputElement | null = null;
let expanded: HTMLInputElement | null = null;

let openCb: ((field: HTMLInputElement) => void) | null = null;
let hintShownCb: (() => void) | null = null;
let ownUi: ((node: Node) => boolean) | null = null;

// The Bramble app icon (disc, ring, thorns) as a vector, so it can take the field's own ink. The
// count rides a badge at its bottom-right rather than inside the disc.
const BERRY_SVG = `<svg class="glyph" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 3.73C13.22 3.73 14.42 3.33 14.78 3.45C15.14 3.57 15.87 4.59 16.86 5.31C17.85 6.03 19.05 6.41 19.27 6.72C19.5 7.02 19.49 8.28 19.86 9.44C20.24 10.6 20.99 11.62 20.99 12C20.99 12.38 20.24 13.4 19.86 14.56C19.49 15.72 19.5 16.98 19.27 17.28C19.05 17.59 17.85 17.97 16.86 18.69C15.87 19.41 15.14 20.43 14.78 20.55C14.42 20.67 13.22 20.27 12 20.27C10.78 20.27 9.58 20.67 9.22 20.55C8.86 20.43 8.13 19.41 7.14 18.69C6.15 17.97 4.95 17.59 4.73 17.28C4.5 16.98 4.51 15.72 4.14 14.56C3.76 13.4 3.01 12.38 3.01 12C3.01 11.62 3.76 10.6 4.14 9.44C4.51 8.28 4.5 7.02 4.73 6.72C4.95 6.41 6.15 6.03 7.14 5.31C8.13 4.59 8.86 3.57 9.22 3.45C9.58 3.33 10.78 3.73 12 3.73Z"/><path fill-rule="evenodd" d="M12 2.04C13.16 2.04 14.33 1.52 15.3 1.84C16.27 2.15 16.92 3.26 17.85 3.94C18.79 4.62 20.04 4.9 20.64 5.72C21.24 6.55 21.11 7.82 21.47 8.92C21.83 10.03 22.68 10.98 22.68 12C22.68 13.02 21.83 13.97 21.47 15.08C21.11 16.18 21.24 17.45 20.64 18.28C20.04 19.1 18.79 19.38 17.85 20.06C16.92 20.74 16.27 21.85 15.3 22.16C14.33 22.48 13.16 21.96 12 21.96C10.84 21.96 9.67 22.48 8.7 22.16C7.73 21.85 7.08 20.74 6.15 20.06C5.21 19.38 3.96 19.1 3.36 18.28C2.76 17.45 2.89 16.18 2.53 15.08C2.17 13.97 1.32 13.02 1.32 12C1.32 10.98 2.17 10.03 2.53 8.92C2.89 7.82 2.76 6.55 3.36 5.72C3.96 4.9 5.21 4.62 6.15 3.94C7.08 3.26 7.73 2.15 8.7 1.84C9.67 1.52 10.84 2.04 12 2.04ZM12 2.88C13.26 2.88 14.36 2.42 15.04 2.64C15.72 2.87 16.34 3.88 17.36 4.62C18.38 5.36 19.54 5.64 19.96 6.22C20.38 6.8 20.28 7.98 20.67 9.18C21.06 10.38 21.84 11.28 21.84 12C21.84 12.72 21.06 13.62 20.67 14.82C20.28 16.02 20.38 17.2 19.96 17.78C19.54 18.36 18.38 18.64 17.36 19.38C16.34 20.12 15.72 21.13 15.04 21.36C14.36 21.58 13.26 21.12 12 21.12C10.74 21.12 9.64 21.58 8.96 21.36C8.28 21.13 7.66 20.12 6.64 19.38C5.62 18.64 4.46 18.36 4.04 17.78C3.62 17.2 3.72 16.02 3.33 14.82C2.94 13.62 2.16 12.72 2.16 12C2.16 11.28 2.94 10.38 3.33 9.18C3.72 7.98 3.62 6.8 4.04 6.22C4.46 5.64 5.62 5.36 6.64 4.62C7.66 3.88 8.28 2.87 8.96 2.64C9.64 2.42 10.74 2.88 12 2.88Z"/><path d="M11.03 1.2L12 0.4L12.97 1.2ZM17.56 2.69L18.82 2.62L19.14 3.83ZM21.97 7.74L23.03 8.42L22.57 9.59ZM22.57 14.41L23.03 15.58L21.97 16.26ZM19.14 20.17L18.82 21.38L17.56 21.31ZM12.97 22.8L12 23.6L11.03 22.8ZM6.44 21.31L5.18 21.38L4.86 20.17ZM2.03 16.26L0.97 15.58L1.43 14.41ZM1.43 9.59L0.97 8.42L2.03 7.74ZM4.86 3.83L5.18 2.62L6.44 2.69Z"/></svg>`;

/** Fewer than this and there is no badge: one entry is what the mark itself says. */
const COUNT_MIN = 2;
/** More than this and the badge shows "9+". */
const COUNT_MAX = 9;

// Edge draws its own reveal button at the end of a password field. It lives inside the input, so a
// hit test sees only the field there.
const IS_EDGE =
	(navigator as { userAgentData?: { brands?: { brand: string }[] } }).userAgentData?.brands?.some(
		(b) => b.brand === "Microsoft Edge",
	) === true;

function edgeRevealShown(target: HTMLInputElement): boolean {
	if (!IS_EDGE || target.type !== "password") return false;
	try {
		// A site can turn Edge's button off with `::-ms-reveal { display: none }`.
		return getComputedStyle(target, "::-ms-reveal").display !== "none";
	} catch {
		return true;
	}
}

// Orion, on WebKit, draws its AutoFill key inside the end of a login field, out of a hit test's
// reach like Edge's button, and no style or size says it's there. WebKit names Apple as vendor;
// so does jsdom, which has no GestureEvent.
function autoFillKeyShown(target: HTMLInputElement): boolean {
	return (
		marks.get(target)?.login === true && /^Apple/.test(navigator.vendor) && "GestureEvent" in window
	);
}

function endStyle(target: HTMLInputElement, rect: DOMRect): FieldEndStyle {
	const cs = getComputedStyle(target);
	const paddingStart = Number.parseFloat(cs.paddingInlineStart) || 0;
	const paddingEnd = Number.parseFloat(cs.paddingInlineEnd) || 0;
	return {
		width: rect.width,
		rtl: cs.direction === "rtl",
		paddingStart,
		paddingEnd,
		// Only worth looking when the padding is wide enough to count.
		paddingInUse: endPaddingWide(paddingStart, paddingEnd) && endPaddingInUse(target),
		backgroundImage: cs.backgroundImage,
		backgroundRepeat: cs.backgroundRepeat,
		backgroundPositionX: cs.backgroundPositionX,
		backgroundSize: cs.backgroundSize,
		edgeReveal: edgeRevealShown(target),
		autoFillKey: autoFillKeyShown(target),
	};
}

// Inline-end insets tried in order. The first sits the mark as far from the field's edge as from
// its top and bottom, or past what the field itself draws at its end (an icon in its background,
// Edge's reveal button, end padding with a site's icon in it). The next two step past a site's
// reveal-password eye or clear button that appears once the field has a value. A site control
// under the mark would eat the click, which is what made the second pick on a filled Wells Fargo
// field do nothing.
function markInsets(target: HTMLInputElement, rect: DOMRect): number[] {
	const { button } = markMetrics(rect.height);
	const base = markBaseInset(rect.width, rect.height, reservedAtEnd(endStyle(target, rect)));
	return [base, base + button, base + 2 * button];
}

/** The first inner-end spot where nothing of the site's covers the mark's button. Probes the
 *  button's centre and four points near its edges, so a control over part of it counts too. */
function chooseInset(target: HTMLInputElement, rect: DOMRect): number {
	const root = target.getRootNode() as (Node & Partial<DocumentOrShadowRoot>) | undefined;
	const insets = markInsets(target, rect);
	const base = insets[0]!;
	if (!root || typeof root.elementFromPoint !== "function") return base;
	const { button } = markMetrics(rect.height);
	const rtl = getComputedStyle(target).direction === "rtl";
	const y = rect.top + rect.height / 2;
	const reach = button / 2 - 2;
	const free = (x: number, py: number): boolean => {
		if (py < 0 || x < 0 || x >= window.innerWidth || py >= window.innerHeight) return false;
		const top = root.elementFromPoint!(x, py);
		// The field itself, one of our own hosts, or a transparent wrapper around the field is free.
		return (
			!top || top === target || ownsNode(top) || (top instanceof Element && top.contains(target))
		);
	};
	for (const inset of insets) {
		// The mark sits at the inline end, which is the left edge in an RTL field. Step inward
		// from that edge, not from the physical right one.
		const x = rtl ? rect.left + inset + button / 2 : rect.right - inset - button / 2;
		if (rtl ? x > rect.right - 4 : x < rect.left + 4) continue;
		// Points above and below stay inside the field: a label just over it is not in the way.
		const up = Math.max(rect.top + 2, y - reach);
		const down = Math.min(rect.bottom - 2, y + reach);
		const points: [number, number][] = [
			[x, y],
			[x - reach, y],
			[x + reach, y],
			[x, up],
			[x, down],
		];
		if (points.every(([px, py]) => free(px, py))) return inset;
	}
	return base;
}

const INSET_CHECK_MS = 150;
const insetCache = new WeakMap<HTMLInputElement, { inset: number; at: number }>();

function insetFor(target: HTMLInputElement, rect: DOMRect, refresh = true): number {
	const now = performance.now();
	const cached = insetCache.get(target);
	if (cached && (!refresh || now - cached.at < INSET_CHECK_MS)) return cached.inset;
	const inset = chooseInset(target, rect);
	insetCache.set(target, { inset, at: now });
	return inset;
}

/**
 * The topmost element at a point in the field's own tree, under our marks. The caller checks that
 * the root can hit test. WebKit (Safari, Orion) lists a shadow root's host above everything inside
 * it, so a field in a shadow root read as covered by its own host. A host is drawn under what it
 * holds, so the field's hosts are passed over too.
 */
function topmostAt(field: HTMLInputElement, x: number, y: number): Element | undefined {
	const root = field.getRootNode() as Node & DocumentOrShadowRoot;
	const hosts = new Set<Element>();
	for (let r: Node = root; r instanceof ShadowRoot; r = r.host.getRootNode()) hosts.add(r.host);
	return root.elementsFromPoint(x, y).find((el) => !ownsNode(el) && !hosts.has(el));
}

/**
 * Whether the field can be seen where its text sits. A mark is drawn whether or not the user is
 * in the field, so a sticky header the page scrolls over the field, or a modal's backdrop, would
 * otherwise wear marks floating on top. One hit test, in the field's text and clear of the mark
 * where there is room: the field, anything inside it, a label for it, or anything drawn within its
 * box (a placeholder, a site's own icon) counts as the field. So does our own menu, which covers the
 * mark anyway and must find it there the moment it closes.
 */
function inSight(field: HTMLInputElement, rect: DOMRect, inset: number, rtl: boolean): boolean {
	const root = field.getRootNode() as Node & Partial<DocumentOrShadowRoot>;
	// No hit testing to be had (jsdom, and any engine without CSSOM View): never hide on a
	// question we cannot ask.
	if (typeof root.elementsFromPoint !== "function") return true;
	const { button } = markMetrics(rect.height);
	const markStart = rtl ? rect.left + inset + button : rect.right - inset - button;
	const textStart = rtl ? rect.right - 3 : rect.left + 3;
	// Always inside the field. A box barely wider than its mark (a code box) has no text beside
	// it, so the point can land on the mark itself, and the test looks under our own hosts.
	const x = Math.min(rect.right - 2, Math.max(rect.left + 2, (markStart + textStart) / 2));
	const y = rect.top + rect.height / 2;
	// Nothing to hit outside the viewport; the mark rides along with a field scrolled away.
	if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return true;
	const top = topmostAt(field, x, y);
	if (!top) return false;
	if (top === field || field.contains(top) || ownUi?.(top)) return true;
	if ((top.closest("label") as HTMLLabelElement | null)?.control === field) return true;
	const box = top.getBoundingClientRect();
	return (
		box.left >= rect.left - 2 &&
		box.right <= rect.right + 2 &&
		box.top >= rect.top - 2 &&
		box.bottom <= rect.bottom + 2
	);
}

const STYLE = `
	:host {
		all: initial;
		position: absolute;
		top: 0;
		left: 0;
		z-index: 2147483646;
		pointer-events: none;
		display: none;
		contain: layout style;
	}
	.wrap {
		position: relative;
		width: 100%;
		height: 100%;
		font-family: system-ui, sans-serif;
		--ease-out: cubic-bezier(0.23, 1, 0.32, 1);
		container-type: inline-size;
	}
	button { font-family: inherit; }
	.mark {
		position: absolute;
		inset-inline-end: var(--mark-inset, 8px);
		top: 50%;
		transform: translateY(-50%);
		width: var(--mark-size, 26px);
		height: var(--mark-size, 26px);
		padding: 0;
		border: 0;
		border-radius: 7px;
		background: transparent;
		display: grid;
		place-items: center;
		cursor: pointer;
		pointer-events: auto;
		color: var(--mark-ink, #4b5563);
		transition: transform 120ms var(--ease-out), background 120ms var(--ease-out);
		animation: tp-mark-in 0.14s var(--ease-out) both;
		-webkit-tap-highlight-color: transparent;
	}
	.mark:focus-visible { outline: none; }
	.mark:active { transform: translateY(-50%) scale(0.96); }
	.no-mark .mark { display: none; }
	.berry {
		position: relative;
		display: block;
		width: var(--glyph-size, 19px);
		height: var(--glyph-size, 19px);
	}
	.glyph {
		display: block;
		width: 100%;
		height: 100%;
	}
	@media (hover: hover) and (pointer: fine) {
		.mark:hover { background: color-mix(in oklab, currentColor 10%, transparent); }
	}
	/* The number of entries the field would list, on a badge at the icon's bottom-right. The ring
	   around it is the field's side of the ink, so it reads apart from the icon on any field. */
	.count {
		--badge: max(10px, calc(var(--glyph-size, 19px) * 0.5));
		position: absolute;
		right: -22%;
		bottom: -18%;
		box-sizing: border-box;
		min-width: var(--badge);
		height: var(--badge);
		padding: 0 calc(var(--badge) * 0.18);
		border-radius: 999px;
		display: grid;
		place-items: center;
		pointer-events: none;
		background: var(--mark-ink, #000);
		color: var(--mark-on-ink, #fff);
		box-shadow: 0 0 0 1.5px var(--mark-on-ink, #fff);
		font-size: calc(var(--badge) * 0.78);
		font-weight: 700;
		line-height: 1;
		font-variant-numeric: tabular-nums;
	}
	.count:not([data-tp-text]) { display: none; }
	[data-tp-text]::before { content: attr(data-tp-text); }
	/* The entry name extends out of the mark, holds, then scrolls back into it. It sits to the
	   left of the berry, inside the field's inline end, not in a tooltip under the input. */
	.pick {
		position: absolute;
		inset-inline-end: calc(var(--mark-inset, 8px) + var(--mark-size, 26px) + 2px);
		top: 50%;
		transform: translateY(-50%);
		display: none;
		/* Leave room for the mark and at least 96px of the field's own value at 320px. */
		max-width: min(180px, calc(100% - var(--mark-inset, 8px) - 124px));
		height: 20px;
		overflow: hidden;
		border-radius: 5px;
		pointer-events: none;
	}
	.pick.show { display: block; }
	.pick-chip {
		display: flex;
		align-items: center;
		gap: 5px;
		height: 100%;
		max-width: 100%;
		padding: 0 8px;
		box-sizing: border-box;
		border: 1px solid color-mix(in oklab, var(--mark-ink, #4b5563) 16%, transparent);
		border-radius: 5px;
		background: color-mix(in oklab, var(--mark-ink, #4b5563) 10%, transparent);
		color: var(--mark-ink, #4b5563);
		font-size: 11px;
		font-weight: 600;
		line-height: 1;
		white-space: nowrap;
		box-shadow: 0 2px 8px -4px rgba(0, 0, 0, 0.25);
	}
	.pick-name { overflow: hidden; text-overflow: ellipsis; min-width: 0; }
	/* A second line, for what a pick couldn't fill: the chip grows to two lines. */
	.pick-detail { overflow: hidden; text-overflow: ellipsis; max-width: 100%; font-weight: 500; }
	.pick-detail:not([data-tp-text]) { display: none; }
	.pick.two { height: auto; }
	.pick.two .pick-chip { flex-direction: column; align-items: flex-start; gap: 2px; padding: 3px 8px; }
	.hint {
		position: absolute;
		inset-inline-end: 0;
		top: calc(100% + 6px);
		display: none;
		align-items: center;
		gap: 6px;
		max-width: 240px;
		padding: 5px 9px;
		border-radius: 7px;
		background: #fff;
		color: #17202b;
		border: 1px solid rgba(0, 0, 0, 0.14);
		box-shadow: 0 10px 26px -10px rgba(0, 0, 0, 0.35);
		font-size: 11px;
		font-weight: 500;
		line-height: 1.25;
	}
	.hint.show { display: flex; animation: tp-hint-in 0.16s var(--ease-out) both; }
	.above .hint { top: auto; bottom: calc(100% + 6px); }
	.hint .glyph { width: 12px; height: 12px; color: #17202b; flex: none; }
	/* The one-time hint is a sentence, not a keycap: German runs to 245px, over the 205px the
	   bubble has beside its icon, so let it wrap to two lines instead of overflowing. */
	.hint { white-space: normal; }
	.hint-text {
		display: -webkit-box;
		-webkit-line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
		overflow-wrap: anywhere;
	}
	@keyframes tp-mark-in { from { opacity: 0; transform: translateY(-50%) scale(0.86); } }
	@keyframes tp-hint-in { from { opacity: 0; transform: translateY(-3px); } }
	@media (prefers-reduced-motion: reduce) {
		.mark, .hint.show { animation: none; }
	}
	@media (forced-colors: active) {
		.mark, .pick-name, .hint { color: ButtonText; }
		.count { background: ButtonText; color: ButtonFace; box-shadow: 0 0 0 1.5px ButtonFace; }
		.pick-chip { background: ButtonFace; border-color: ButtonText; box-shadow: none; }
		.hint { background: Canvas; color: CanvasText; border-color: ButtonText; }
	}
	/* At 200% zoom on a 320px screen the field is ~152px wide. The chip cannot keep 124px of the
	   value and still be readable, so it overlays the value for its 2s confirmation instead. */
	@container (max-width: 240px) {
		.pick { max-width: calc(100% - var(--mark-inset, 8px) - 40px); }
	}
`;

// The live region has a host of its own. Inside a mark's host it would go when that host is
// hidden, and a region that is not rendered is not read.
const LIVE_STYLE = `
	.live { font-family: system-ui, sans-serif; }
	[data-tp-text]::before { content: attr(data-tp-text); }
`;

function addMark(field: HTMLInputElement, wanted: boolean): Mark {
	const mark: Mark = {
		field,
		wanted,
		count: 0,
		login: false,
		ui: null,
		shown: false,
		live: false,
		rtl: false,
		lastLiveCheck: Number.NaN,
		geometry: "",
		rebuilds: 0,
	};
	marks.set(field, mark);
	return mark;
}

function build(mark: Mark): MarkUi {
	const el = document.createElement("div");
	// Random id with its own prefix: the picker hosts use `tp-`, and the e2e helpers locate them by
	// that prefix. A mark host sharing it would shadow the picker in those selectors.
	el.id = `bmk-${Math.random().toString(36).slice(2, 10)}`;
	// One below the menu and the save prompt: an open menu covers the marks under it, whichever
	// host the page added last.
	el.style.cssText =
		"position: absolute; top: 0; left: 0; margin: 0; padding: 0; border: 0; pointer-events: none; display: none; z-index: 2147483646;";
	if (mark.field !== engaged) el.setAttribute("aria-hidden", "true");
	const root = el.attachShadow({ mode: "closed" });
	root.innerHTML = `<div class="wrap">
			<button class="mark" type="button" tabindex="-1"><span class="berry">${BERRY_SVG}<span class="count" aria-hidden="true"></span></span></button>
			<span class="pick" aria-hidden="true"><span class="pick-chip"><span class="pick-name"></span><span class="pick-detail"></span></span></span>
			<div class="hint" aria-hidden="true">${BERRY_SVG}<span class="hint-text"></span></div>
		</div>`;
	styleShadow(root, STYLE);
	(document.body ?? document.documentElement).appendChild(el);
	const part = <T extends Element>(selector: string): T => root.querySelector<T>(selector)!;
	const ui: MarkUi = {
		host: el,
		root,
		wrap: part(".wrap"),
		button: part(".mark"),
		count: part(".count"),
		pick: part(".pick"),
		chip: part(".pick-chip"),
		name: part(".pick-name"),
		detail: part(".pick-detail"),
		hint: part(".hint"),
		hintText: part(".hint-text"),
	};
	fieldByHost.set(el, mark.field);
	ui.wrap.classList.toggle("no-mark", !(mark.wanted && markAllowed));
	drawCount(ui, mark.count);
	setInk(mark.field, el);

	// preventDefault on pointerdown keeps focus where it is; focusing the field explicitly is what
	// makes the picker's arrow-key navigation work after a click on the mark of a field the user
	// was not in. The page sees a normal focus, which is what the user just asked for.
	ui.button.addEventListener("pointerdown", (e) => {
		e.preventDefault();
		e.stopPropagation();
		mark.field.focus({ preventScroll: true });
	});
	ui.button.addEventListener("click", (e) => {
		e.preventDefault();
		e.stopPropagation();
		clearHint();
		openCb?.(mark.field);
	});
	return ui;
}

// Some pages take out every node they did not add. Rebuilding on every frame would fight them
// forever and keep the tracker awake, so a mark whose host keeps going stays off that field.
const MAX_REBUILDS = 2;

/** The mark's host, built on first draw and again if the page took it out, up to a point. Null
 *  once the page has made clear it does not want it. */
function ensureUi(mark: Mark): MarkUi | null {
	if (mark.ui?.host.isConnected) return mark.ui;
	if (mark.ui) {
		if (pickMark === mark) clearPick();
		if (hintMark === mark) clearHint();
		mark.ui = null;
		mark.shown = false;
		mark.geometry = "";
		mark.rebuilds += 1;
	}
	if (mark.rebuilds > MAX_REBUILDS) return null;
	mark.ui = build(mark);
	return mark.ui;
}

/** Forget a mark and take its host off the page. */
function drop(mark: Mark): void {
	if (pickMark === mark) clearPick();
	if (hintMark === mark) clearHint();
	restoreFieldAria(mark.field);
	mark.ui?.host.remove();
	if (marks.get(mark.field) === mark) marks.delete(mark.field);
	if (marks.size === 0) stop();
}

/** Stop drawing a mark whose field is out of sight, keeping it for when the field is back. */
function conceal(mark: Mark): boolean {
	if (!mark.shown) return false;
	mark.shown = false;
	if (mark.ui) mark.ui.host.style.display = "none";
	return true;
}

const LIVE_CHECK_MS = 150;

/**
 * Pin the mark's host to the field's box, or hide it while the field cannot be seen. Returns true
 * when anything on screen changed. `liveKnown` is the picker's tracker handing over a rect it has
 * already judged.
 */
function place(mark: Mark, rect: DOMRect, liveKnown = false): boolean {
	const { field } = mark;
	if (!liveKnown) {
		// `anchorIsLive` reads computed visibility and client rects; the field's *position* is
		// followed every frame, but its liveness does not need to be. Check it at ~7Hz.
		const now = performance.now();
		if (Number.isNaN(mark.lastLiveCheck) || now - mark.lastLiveCheck >= LIVE_CHECK_MS) {
			mark.lastLiveCheck = now;
			mark.live = anchorIsLive(field, rect);
			if (mark.live) mark.rtl = getComputedStyle(field).direction === "rtl";
		}
	}
	// The field's text box can be much shorter than its visual wrapper: Yahoo's is 17.5px inside a
	// 42px control. The mark only needs enough room for its centre line, so use the same floor as
	// `isRendered`, not the control's height. A narrow field (a site's small user/password boxes
	// are often under 88px) still gets the mark: the button overlaps the text, and the user
	// types to the left of it.
	if (!mark.live || field.disabled || field.readOnly || rect.width < 34 || rect.height < 12) {
		return conceal(mark);
	}
	const inset = insetFor(field, rect);
	if (!liveKnown && !inSight(field, rect, inset, mark.rtl)) return conceal(mark);
	const ui = ensureUi(mark);
	if (!ui) return false;
	const { host } = ui;
	const offset = hostOffset(host);
	const x = rect.left + offset.x;
	const y = rect.top + offset.y;
	const above = rect.bottom + 64 > window.innerHeight;
	// Compare what was written, not what the style reads back: the browser normalizes a transform
	// (`0` comes back as `0px`), and a mismatch on every frame would keep the tracker awake.
	const geometry = `${x} ${y} ${rect.width} ${rect.height} ${inset} ${above}`;
	let changed = !mark.shown;
	if (geometry !== mark.geometry) {
		mark.geometry = geometry;
		const { glyph, button } = markMetrics(rect.height);
		host.style.transform = `translate3d(${x}px, ${y}px, 0)`;
		host.style.width = `${rect.width}px`;
		host.style.height = `${rect.height}px`;
		host.style.setProperty("--mark-inset", `${inset}px`);
		host.style.setProperty("--mark-size", `${button}px`);
		host.style.setProperty("--glyph-size", `${glyph}px`);
		ui.wrap.classList.toggle("above", above);
		changed = true;
	}
	if (!mark.shown) {
		mark.shown = true;
		host.style.display = "block";
	}
	return changed;
}

/** Place every mark. Reads every field's box before writing any host, so the writes cost one
 *  layout, not one per mark. Returns true when anything on screen changed. */
function placeAll(): boolean {
	let changed = false;
	const boxes: [Mark, DOMRect][] = [];
	for (const mark of [...marks.values()]) {
		if (!mark.field.isConnected) {
			drop(mark);
			changed = true;
			continue;
		}
		boxes.push([mark, mark.field.getBoundingClientRect()]);
	}
	for (const [mark, rect] of boxes) {
		if (place(mark, rect)) changed = true;
	}
	return changed;
}

// The marks follow their fields every frame for a moment after anything moves, then drop to a
// slow check. A loop that ran every frame for as long as a login page stayed open would keep the
// page awake, and most of the time nothing moves: a window scroll carries the hosts along with
// the page on its own.
const TRACK_FRAME_MS = 30;
const ACTIVE_MS = 1000;
// The slow check still catches a field the page moves or covers without an event we hear: a
// banner pushing the form down, a modal opening over it.
const IDLE_CHECK_MS = 400;
let raf: number | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let lastTrackFrame = 0;
let activeUntil = 0;

/** Check the fields on the next frame, and follow them every frame only if something moved. A
 *  keystroke or a click usually moves nothing, and must not keep the page awake for a second. */
function nudge(): void {
	if (marks.size === 0) return;
	if (idleTimer !== null) {
		clearTimeout(idleTimer);
		idleTimer = null;
	}
	if (raf === null) raf = requestAnimationFrame(tick);
}

/** Follow the fields every frame for a while: something is moving (a scroll, a resize). */
function wake(): void {
	if (marks.size === 0) return;
	activeUntil = performance.now() + ACTIVE_MS;
	nudge();
}

function tick(ts: number): void {
	raf = null;
	if (marks.size === 0) return;
	// The mark is a small icon pinned to a field: 30fps is plenty for following a scroll.
	if (ts - lastTrackFrame >= TRACK_FRAME_MS) {
		lastTrackFrame = ts;
		if (placeAll()) activeUntil = performance.now() + ACTIVE_MS;
	}
	if (performance.now() < activeUntil) raf = requestAnimationFrame(tick);
	else rest();
}

function rest(): void {
	// A hidden tab checks nothing; coming back into view wakes the loop.
	if (idleTimer !== null || document.hidden) return;
	idleTimer = setTimeout(() => {
		idleTimer = null;
		if (marks.size === 0) return;
		if (placeAll()) wake();
		else rest();
	}, IDLE_CHECK_MS);
}

function stop(): void {
	if (raf !== null) {
		cancelAnimationFrame(raf);
		raf = null;
	}
	if (idleTimer !== null) {
		clearTimeout(idleTimer);
		idleTimer = null;
	}
}

function setEngaged(next: HTMLInputElement | null): void {
	if (engaged === next) return;
	const before = engaged ? marks.get(engaged)?.ui : null;
	engaged = next;
	before?.host.setAttribute("aria-hidden", "true");
	const now = next ? marks.get(next)?.ui : null;
	now?.host.removeAttribute("aria-hidden");
}

function onFocusIn(e: Event): void {
	const target = e.composedPath()[0];
	setEngaged(target instanceof HTMLInputElement ? target : null);
	nudge();
}

function onFocusOut(e: Event): void {
	if (e.composedPath()[0] === engaged) setEngaged(null);
}

/** A drag (a scrollbar, a slider) moves things for as long as it lasts; a plain move does not. */
function onPointerMove(e: Event): void {
	if ((e as PointerEvent).buttons !== 0) wake();
}

// A scroll of an inner scroller or a resize moves fields for as long as it lasts; a click or a
// keystroke may move them once. A scroll inside a shadow root never reaches `window`, but the
// wheel, touch or drag behind it does. The listeners only schedule the tracker, they never read
// the page.
const QUIET = { capture: true, passive: true } as const;
let listening = false;

function listen(): void {
	if (listening) return;
	listening = true;
	const active = deepActiveElement();
	engaged = active instanceof HTMLInputElement ? active : null;
	window.addEventListener("scroll", wake, QUIET);
	window.addEventListener("resize", wake, QUIET);
	document.addEventListener("wheel", wake, QUIET);
	document.addEventListener("touchmove", wake, QUIET);
	document.addEventListener("pointermove", onPointerMove, QUIET);
	document.addEventListener("pointerdown", nudge, QUIET);
	document.addEventListener("keydown", nudge, QUIET);
	document.addEventListener("input", nudge, QUIET);
	document.addEventListener("focusin", onFocusIn, true);
	document.addEventListener("focusout", onFocusOut, true);
	document.addEventListener("visibilitychange", nudge);
	// In place before anything is announced: a region added at the moment it speaks is missed.
	liveRegion();
}

function unlisten(): void {
	if (!listening) return;
	listening = false;
	window.removeEventListener("scroll", wake, QUIET);
	window.removeEventListener("resize", wake, QUIET);
	document.removeEventListener("wheel", wake, QUIET);
	document.removeEventListener("touchmove", wake, QUIET);
	document.removeEventListener("pointermove", onPointerMove, QUIET);
	document.removeEventListener("pointerdown", nudge, QUIET);
	document.removeEventListener("keydown", nudge, QUIET);
	document.removeEventListener("input", nudge, QUIET);
	document.removeEventListener("focusin", onFocusIn, true);
	document.removeEventListener("focusout", onFocusOut, true);
	document.removeEventListener("visibilitychange", nudge);
}

const PICK_ENTER_MS = 100;
// Deliberately slow: the entry name is a confirmation the user reads, not a transient toast.
const PICK_EXIT_MS = 2000;
const PICK_HOLD_MS = 2000;
// Reduced motion keeps the 2s read but replaces the 2s fade with a short one.
const REDUCED_EXIT_MS = 200;

function clearPick(): void {
	if (pickTimer !== null) {
		clearTimeout(pickTimer);
		pickTimer = null;
	}
	if (pickAnim) {
		pickAnim.cancel();
		pickAnim = null;
	}
	const ui = pickMark?.ui;
	if (ui) {
		ui.pick.classList.remove("show", "two");
		ui.chip.style.transform = "";
		ui.name.removeAttribute("data-tp-text");
		ui.detail.removeAttribute("data-tp-text");
	}
	pickMark = null;
}

/** The chip is done: clear it, and take down a host that was only there to carry it. */
function endPick(): void {
	const mark = pickMark;
	clearPick();
	if (mark && !mark.wanted) drop(mark);
}

function clearHint(): void {
	if (hintTimer !== null) {
		clearTimeout(hintTimer);
		hintTimer = null;
	}
	hintMark?.ui?.hint.classList.remove("show");
	hintMark = null;
}

/** Draw a mark on `field`, or update it: `count` is the number of entries the field would show,
 *  drawn on the badge, and `login` says it is a login field. */
function show(field: HTMLInputElement, opts?: { count?: number; login?: boolean }): void {
	if (!markAllowed) return;
	const mark = marks.get(field) ?? addMark(field, true);
	mark.wanted = true;
	mark.count = Math.max(0, Math.floor(opts?.count ?? 0));
	mark.login = opts?.login === true;
	decorateFieldAria(field);
	if (mark.ui) {
		mark.ui.wrap.classList.remove("no-mark");
		drawCount(mark.ui, mark.count);
		setInk(field, mark.ui.host);
	}
	listen();
	// A query answer repeats the same marks often; only a change is worth following closely. A
	// mark whose field is hidden still needs the slow check, which is what finds it shown.
	if (place(mark, field.getBoundingClientRect())) wake();
	else if (raf === null && idleTimer === null) rest();
}

/** Take `field`'s mark down. A chip still running on it finishes first. */
function hide(field: HTMLInputElement): void {
	const mark = marks.get(field);
	if (!mark?.wanted) return;
	mark.wanted = false;
	restoreFieldAria(field);
	if (pickMark === mark) {
		mark.ui?.wrap.classList.add("no-mark");
		return;
	}
	drop(mark);
}

/** Draw marks on exactly these fields; every other field loses its mark. */
function sync(
	next: ReadonlyArray<{ field: HTMLInputElement; count: number; login?: boolean }>,
): void {
	if (!markAllowed) return;
	const keep = new Set(next.map((entry) => entry.field));
	for (const mark of [...marks.values()]) {
		if (mark.wanted && !keep.has(mark.field)) hide(mark.field);
	}
	for (const { field, count, login } of next) show(field, { count, login });
}

/** Take every mark, chip and hint down. */
function clear(): void {
	for (const mark of [...marks.values()]) drop(mark);
	stop();
}

/** The one-time introduction, under the mark on `field`. The caller decides when it is due. */
function showHint(field: HTMLInputElement, text: string): void {
	const mark = marks.get(field);
	const ui = mark?.ui;
	if (!mark?.wanted || !markAllowed || !mark.shown || !ui) return;
	if (hintMark === mark && ui.hint.classList.contains("show")) return;
	clearHint();
	hintMark = mark;
	ui.hintText.textContent = text;
	ui.hint.classList.add("show");
	hintTimer = setTimeout(() => {
		hintTimer = null;
		clearHint();
	}, 5000);
	hintShownCb?.();
}

/** The badge on the icon: how many entries this field would show, once there is a choice. */
function drawCount(ui: MarkUi, n: number): void {
	const text = n > COUNT_MAX ? `${COUNT_MAX}+` : String(n);
	if (n >= COUNT_MIN) ui.count.dataset.tpText = text;
	else ui.count.removeAttribute("data-tp-text");
	// The count is `aria-hidden` inside the button, so put it in the accessible name too: a
	// screen-reader user should know how many entries the mark offers before opening it.
	ui.button.setAttribute(
		"aria-label",
		n >= COUNT_MIN ? `${t("autofillShowMenu")} (${text})` : t("autofillShowMenu"),
	);
}

function setVar(host: HTMLElement, name: string, value: string): void {
	if (host.style.getPropertyValue(name) !== value) host.style.setProperty(name, value);
}

/** The mark takes the field's own ink. The chip slides in from the inline end, which in RTL is on
 *  the other side of the berry, so its hidden offset is negative there. */
function setInk(field: HTMLInputElement, host: HTMLElement): void {
	let ink = "#000";
	let shift = "100%";
	try {
		const cs = getComputedStyle(field);
		if (cs.color && cs.color !== "transparent") ink = cs.color;
		if (cs.direction === "rtl") shift = "-100%";
	} catch {
		// Keep the defaults.
	}
	setVar(host, "--mark-ink", ink);
	setVar(host, "--mark-on-ink", isLightInk(ink) ? "#000" : "#fff");
	setVar(host, "--pick-shift", shift);
}

function liveRegion(): { el: HTMLElement; fresh: boolean } | null {
	if (liveHost?.isConnected && liveEl) return { el: liveEl, fresh: false };
	liveHost?.remove();
	const host = document.createElement("div");
	host.id = `bml-${Math.random().toString(36).slice(2, 10)}`;
	// Visually hidden, never `display: none`.
	host.style.cssText =
		"position: absolute; top: 0; left: 0; width: 1px; height: 1px; margin: -1px; padding: 0; border: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; pointer-events: none;";
	const root = host.attachShadow({ mode: "closed" });
	root.innerHTML = `<span class="live" role="status" aria-live="polite" aria-atomic="true"></span>`;
	styleShadow(root, LIVE_STYLE);
	(document.body ?? document.documentElement).appendChild(host);
	liveHost = host;
	liveEl = root.querySelector<HTMLElement>(".live");
	return liveEl ? { el: liveEl, fresh: true } : null;
}

/**
 * Announce a short confirmation through the visually hidden live region. Clearing first makes a
 * repeated identical message (the same entry picked twice) announce again instead of being
 * swallowed as an unchanged node.
 */
function announce(text: string): void {
	if (!text) return;
	const region = liveRegion();
	if (!region) return;
	const { el, fresh } = region;
	el.removeAttribute("data-tp-text");
	const say = () => {
		el.dataset.tpText = text;
	};
	// A region added this moment is not being watched yet; give it a beat before it speaks.
	if (fresh) setTimeout(say, 100);
	else queueMicrotask(say);
}

// A field with a mark is a real combobox. The menu lives in an iframe (or a closed shadow root),
// so `aria-controls`/`aria-activedescendant` cannot reference its rows across the boundary; the
// open/closed state rides `aria-expanded` and the active row is announced through the live region
// instead. Save the page's own values and put them back when the mark goes.
type SavedAria = { haspopup: string | null; expanded: string | null };
const savedAria = new WeakMap<HTMLInputElement, SavedAria>();

function decorateFieldAria(field: HTMLInputElement): void {
	if (savedAria.has(field)) return;
	const saved = {
		haspopup: field.getAttribute("aria-haspopup"),
		expanded: field.getAttribute("aria-expanded"),
	};
	savedAria.set(field, saved);
	field.setAttribute("aria-haspopup", "listbox");
	if (saved.expanded === null) field.setAttribute("aria-expanded", "false");
}

function restoreFieldAria(field: HTMLInputElement): void {
	const saved = savedAria.get(field);
	if (!saved) return;
	if (saved.haspopup === null) field.removeAttribute("aria-haspopup");
	else field.setAttribute("aria-haspopup", saved.haspopup);
	if (saved.expanded === null) field.removeAttribute("aria-expanded");
	else field.setAttribute("aria-expanded", saved.expanded);
	savedAria.delete(field);
	if (expanded === field) expanded = null;
}

/** The field whose menu is open, or null once it closes. */
function setExpanded(field: HTMLInputElement | null): void {
	if (expanded && expanded !== field && savedAria.has(expanded)) {
		expanded.setAttribute("aria-expanded", "false");
	}
	expanded = field;
	if (field && savedAria.has(field)) field.setAttribute("aria-expanded", "true");
}

/** True when a page click at viewport (x, y) lands inside the mark's button on `target`.
 *  The host is the click target when it is there; this covers the moment it is not (a menu is
 *  collapsing, or the pointer just arrived on the field), where the click reaches the input. */
function markZoneAt(rect: DOMRect, rtl: boolean, x: number, y: number, inset: number): boolean {
	const { button } = markMetrics(rect.height);
	const edge = rtl ? rect.left + inset : rect.right - inset;
	const centerY = rect.top + rect.height / 2;
	const inX = rtl ? x >= edge && x <= edge + button : x >= edge - button && x <= edge;
	return inX && y >= centerY - button / 2 && y <= centerY + button / 2;
}

function isMarkZone(target: HTMLInputElement, x: number, y: number): boolean {
	const rect = target.getBoundingClientRect();
	const rtl = getComputedStyle(target).direction === "rtl";
	return markZoneAt(rect, rtl, x, y, insetFor(target, rect));
}

/** The mark's zone on a field the menu covers. A click on a row there switches the menu to the
 *  field; the row's own open button keeps its click (content.ts `onOpenEntry`). A field without a
 *  drawn mark has no zone: there is nothing there to click (a code's later boxes, the quiet
 *  modes), so a click on the row over it is a pick. */
function isMarkSwitchZone(target: HTMLInputElement, x: number, y: number): boolean {
	const mark = marks.get(target);
	if (!mark?.wanted || !markAllowed || !mark.shown) return false;
	const rect = target.getBoundingClientRect();
	const rtl = getComputedStyle(target).direction === "rtl";
	// The menu covers the field here; reuse the inset the mark was last drawn at rather than
	// hit-testing through the menu.
	return markZoneAt(rect, rtl, x, y, insetFor(target, rect, false));
}

/**
 * The entry name as an extension of the mark: it extends out of the berry, holds, then scrolls
 * back into it and hides. Transform only, so the field's own text and the menu are untouched.
 * A field with no mark (the quiet modes, or a field with nothing to offer) gets a host for the
 * chip alone, gone when the chip is.
 */
function flash(field: HTMLInputElement, name: string, detail?: string): void {
	const mark = marks.get(field) ?? addMark(field, false);
	listen();
	place(mark, field.getBoundingClientRect());
	const ui = mark.ui;
	if (!mark.shown || !ui) {
		if (!mark.wanted) drop(mark);
		return;
	}
	clearHint();
	const previous = pickMark;
	clearPick();
	if (previous && previous !== mark && !previous.wanted) drop(previous);
	pickMark = mark;
	ui.wrap.classList.toggle("no-mark", !(mark.wanted && markAllowed));
	ui.name.dataset.tpText = name;
	if (detail) ui.detail.dataset.tpText = detail;
	else ui.detail.removeAttribute("data-tp-text");
	ui.pick.classList.toggle("two", !!detail);
	ui.pick.classList.add("show");
	// The live region is the screen-reader confirmation; the chip is the visual one.
	announce(detail ? `${name}. ${detail}` : name);
	nudge();
	const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
	const shift = window.getComputedStyle(ui.chip).getPropertyValue("--pick-shift").trim() || "100%";
	const enter = reduced ? 0 : PICK_ENTER_MS;
	const hold = PICK_HOLD_MS;
	const exit = reduced ? REDUCED_EXIT_MS : PICK_EXIT_MS;
	const total = enter + hold + exit;
	if (typeof ui.chip.animate === "function") {
		if (reduced) {
			// No slide: keep the 2s read, then a short fade.
			pickAnim = ui.chip.animate(
				[{ opacity: 1 }, { opacity: 1, offset: (enter + hold) / total }, { opacity: 0 }],
				{ duration: total, easing: "ease-out", fill: "forwards" },
			);
		} else {
			pickAnim = ui.chip.animate(
				[
					{ transform: `translateX(${shift})` },
					{ transform: "translateX(0)", offset: enter / total },
					{ transform: "translateX(0)", offset: (enter + hold) / total },
					{ transform: `translateX(${shift})` },
				],
				{ duration: total, easing: "cubic-bezier(0.4, 0, 0.2, 1)", fill: "forwards" },
			);
		}
		const anim = pickAnim;
		anim.onfinish = () => {
			if (pickAnim === anim) endPick();
		};
	}
	// The timer is the fallback (and the only path in jsdom): end the chip even if WAAPI is
	// throttled.
	pickTimer = setTimeout(() => {
		pickTimer = null;
		endPick();
	}, total + 60);
}

/** Icon mode draws marks; the other modes draw none, but the pick chip still reports a fill. */
function setMarkAllowed(allowed: boolean): void {
	markAllowed = allowed;
	if (!allowed) clear();
}

function ownsNode(node: Node): boolean {
	if (liveHost && (node === liveHost || liveHost.contains(node))) return true;
	for (const mark of marks.values()) {
		const host = mark.ui?.host;
		if (host && (node === host || host.contains(node))) return true;
	}
	return false;
}

onTeardown(() => {
	clear();
	unlisten();
	liveHost?.remove();
	liveHost = null;
	liveEl = null;
});

/** The in-field affordance facade. */
export const affordance = {
	/** Draw marks on exactly these fields, each with its badge count. */
	sync,
	show,
	hide,
	/** Every mark, chip and hint off the page: autofill switched off, or the page going away. */
	clear,
	hint: showHint,
	dismissHint: clearHint,
	flash,
	dismissPick: endPick,
	setMarkAllowed,
	/** Reflect the open menu's field on the field for screen readers; null once it closes. */
	setExpanded,
	isMarkZone,
	isMarkSwitchZone,
	/** Announce a picker row or a fill through the persistent live region. */
	announce,
	/** Check the fields on the next frame: the page just changed around them. */
	track: nudge,
	/** The picker's tracker reads its field's rect every frame while a menu is open; the field's
	 *  mark takes the same rect, so the two move together. */
	reposition(field: HTMLInputElement, rect: DOMRect): void {
		const mark = marks.get(field);
		if (mark) place(mark, rect, true);
	},
	/** True while `field` carries a mark. */
	hasMark: (field: HTMLInputElement): boolean => markAllowed && marks.get(field)?.wanted === true,
	/** The field whose mark host `node` is: a pointer event's retargeted target. */
	fieldOf: (node: Node): HTMLInputElement | null => fieldByHost.get(node) ?? null,
	/** True when `node` is one of our hosts (a pointer event's retargeted target). */
	ownsNode,
	/** What sits on top at a point over `field`, looking under our hosts and the field's own. */
	topmostAt,
	/** The viewport rect of `field`'s mark, for a menu that collapses back into it. Null when the
	 *  field has no mark drawn (the quiet modes, a hidden field), so the caller can close
	 *  instantly. */
	markRect: (field: HTMLInputElement | null): DOMRect | null => {
		const mark = field ? marks.get(field) : undefined;
		if (!mark?.wanted || !markAllowed || !mark.shown || !mark.ui?.host.isConnected) return null;
		return mark.ui.button.getBoundingClientRect();
	},
	onOpen(cb: (field: HTMLInputElement) => void): void {
		openCb = cb;
	},
	onHintShown(cb: () => void): void {
		hintShownCb = cb;
	},
	/** Our own menu over a field, which does not count as covering it. */
	setOwnUi(test: (node: Node) => boolean): void {
		ownUi = test;
	},
};

/**
 * Test seam: a mark's closed shadow root, which `host.shadowRoot` hides from the page by design.
 * Only code that can import this module reaches it; the page still cannot.
 */
export function __shadowRootForTest(field?: HTMLInputElement): ShadowRoot | null {
	const mark = field ? marks.get(field) : marks.values().next().value;
	return mark?.ui?.root ?? null;
}

/** Test seam: the live region's closed shadow root. */
export function __liveRootForTest(): ShadowRoot | null {
	return liveEl?.getRootNode() instanceof ShadowRoot ? (liveEl.getRootNode() as ShadowRoot) : null;
}
