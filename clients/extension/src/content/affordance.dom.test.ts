/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The affordance keeps module-level state (the marks, one tracker, timers), so each test imports a
// fresh copy. The shadow roots are closed on purpose; `__shadowRootForTest` is the only way in,
// and it is what lets these tests see the mark/chip/hint at all.
const h = vi.hoisted(() => ({
	teardown: null as (() => void) | null,
	hintShown: 0,
}));

vi.mock("./content-api", () => ({
	api: { runtime: { getURL: () => "chrome-extension://test/autofill-ui.html" } },
}));
vi.mock("./detection", () => ({
	anchorIsLive: () => true,
	deepActiveElement: () => document.activeElement,
}));
vi.mock("./i18n", () => ({
	t: (key: string) => key,
}));
vi.mock("./lifecycle", () => ({
	onTeardown: (cb: () => void) => {
		h.teardown = cb;
	},
}));

type Module = typeof import("./affordance");
let mod: Module;

function box(left: number, top: number, width: number, height: number): DOMRect {
	return {
		left,
		top,
		width,
		height,
		right: left + width,
		bottom: top + height,
		x: left,
		y: top,
		toJSON: () => ({}),
	} as DOMRect;
}

const FIELD_BOX = box(10, 20, 200, 40);
// Each field answers with its own box; a field the test never placed answers FIELD_BOX.
const boxes = new Map<Element, DOMRect>();

function input(at: DOMRect = FIELD_BOX): HTMLInputElement {
	const el = document.createElement("input");
	el.type = "text";
	document.body.appendChild(el);
	boxes.set(el, at);
	return el;
}

function root(field?: HTMLInputElement): ShadowRoot {
	const r = mod.__shadowRootForTest(field);
	if (!r) throw new Error("affordance host was not created");
	return r;
}

function part<T extends Element>(selector: string, field?: HTMLInputElement): T {
	const el = root(field).querySelector<T>(selector);
	if (!el) throw new Error(`missing ${selector}`);
	return el;
}

function hostOf(field?: HTMLInputElement): HTMLElement {
	return root(field).host as HTMLElement;
}

const markHosts = () => document.querySelectorAll<HTMLElement>('div[id^="bmk-"]');

beforeEach(async () => {
	vi.resetModules();
	vi.useFakeTimers();
	document.body.innerHTML = "";
	boxes.clear();
	h.teardown = null;
	h.hintShown = 0;
	// jsdom has no layout. A field answers with its box; other elements measure 20px.
	vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
		const known = boxes.get(this);
		if (known) return known;
		if (this.tagName === "INPUT") return FIELD_BOX;
		// host-offset.ts's 0x0 probe sits on the containing block's origin, so it answers 0,0.
		const el = this as HTMLElement;
		if (el.style?.position === "absolute" && el.style.width === "0px") return box(0, 0, 0, 0);
		return { ...FIELD_BOX, width: 20, right: 30, toJSON: () => ({}) } as DOMRect;
	});
	vi.stubGlobal("requestAnimationFrame", () => 1);
	vi.stubGlobal("cancelAnimationFrame", () => {});
	mod = await import("./affordance");
	mod.affordance.onHintShown(() => {
		h.hintShown += 1;
	});
});

afterEach(() => {
	h.teardown?.();
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	Reflect.deleteProperty(document, "elementsFromPoint");
});

/** Answer hit tests at any point with `stack()`, topmost first. */
function hitTestWith(stack: () => Element[]): void {
	Object.defineProperty(document, "elementsFromPoint", {
		configurable: true,
		value: () => stack(),
	});
}

describe("affordance: the in-field mark", () => {
	it("pins a closed shadow host to the field's box", () => {
		const field = input();
		mod.affordance.show(field);

		const host = hostOf(field);
		// Closed: the page gets null, which is what keeps the entry name unreadable.
		expect(host.shadowRoot).toBeNull();
		expect(host.style.display).toBe("block");
		expect(host.style.transform).toBe("translate3d(10px, 20px, 0)");
		expect(host.style.width).toBe("200px");
		expect(host.style.height).toBe("40px");
		expect(part(".mark", field)).toBeTruthy();
		expect(mod.affordance.hasMark(field)).toBe(true);
		expect(mod.affordance.fieldOf(host)).toBe(field);
		expect(mod.affordance.ownsNode(host)).toBe(true);
		expect(mod.affordance.ownsNode(document.body)).toBe(false);
	});

	it("draws a mark on every field it is given and takes it off the rest", () => {
		const user = input(box(10, 20, 200, 40));
		const pass = input(box(10, 80, 200, 40));
		mod.affordance.sync([
			{ field: user, count: 2 },
			{ field: pass, count: 2 },
		]);
		expect(markHosts()).toHaveLength(2);
		expect(hostOf(pass).style.transform).toBe("translate3d(10px, 80px, 0)");
		expect(user.getAttribute("aria-haspopup")).toBe("listbox");
		expect(pass.getAttribute("aria-haspopup")).toBe("listbox");

		// The username's count dropped to nothing (a typed filter that matches no login).
		mod.affordance.sync([{ field: pass, count: 2 }]);
		expect(markHosts()).toHaveLength(1);
		expect(mod.affordance.hasMark(user)).toBe(false);
		expect(mod.affordance.hasMark(pass)).toBe(true);
		// The page's own attributes come back with the mark gone.
		expect(user.hasAttribute("aria-haspopup")).toBe(false);
		expect(user.hasAttribute("aria-expanded")).toBe(false);
	});

	it("draws the number of entries on the badge from two, capped at 9+", () => {
		const field = input();
		mod.affordance.show(field, { count: 3 });
		expect(part(".count", field).getAttribute("data-tp-text")).toBe("3");

		mod.affordance.show(field, { count: 12 });
		expect(part(".count", field).getAttribute("data-tp-text")).toBe("9+");

		// One entry is what the mark itself says, so the icon has no badge.
		mod.affordance.show(field, { count: 1 });
		expect(part(".count", field).hasAttribute("data-tp-text")).toBe(false);
		// Nor does a suggestion/alias or a locked vault, which have no entry count.
		mod.affordance.show(field, { count: 0 });
		expect(part(".count", field).hasAttribute("data-tp-text")).toBe(false);
		// The count rides the button's name, which says what a click does: open the menu.
		mod.affordance.show(field, { count: 3 });
		expect(part(".mark", field).getAttribute("aria-label")).toBe("autofillShowMenu (3)");
		mod.affordance.show(field, { count: 1 });
		expect(part(".mark", field).getAttribute("aria-label")).toBe("autofillShowMenu");
		mod.affordance.show(field, { count: 0 });
		expect(part(".mark", field).getAttribute("aria-label")).toBe("autofillShowMenu");
	});

	it("writes the badge's number in whichever of black and white reads on the field's ink", () => {
		const field = input();
		// Tailwind's neutral-100: a computed colour keeps the space the page wrote it in.
		field.style.color = "oklch(0.97 0 0)";
		mod.affordance.show(field, { count: 2 });
		expect(hostOf(field).style.getPropertyValue("--mark-ink")).toBe("oklch(0.97 0 0)");
		expect(hostOf(field).style.getPropertyValue("--mark-on-ink")).toBe("#000");

		field.style.color = "oklch(0.205 0 0)";
		mod.affordance.show(field, { count: 2 });
		expect(hostOf(field).style.getPropertyValue("--mark-on-ink")).toBe("#fff");
	});

	it("puts only the mark of the field the user is in in the accessibility tree", () => {
		const user = input(box(10, 20, 200, 40));
		const pass = input(box(10, 80, 200, 40));
		mod.affordance.sync([
			{ field: user, count: 1 },
			{ field: pass, count: 1 },
		]);
		// Two identical buttons at the end of the page would say nothing about which field each is.
		expect(hostOf(user).getAttribute("aria-hidden")).toBe("true");
		expect(hostOf(pass).getAttribute("aria-hidden")).toBe("true");

		pass.focus();
		expect(hostOf(pass).hasAttribute("aria-hidden")).toBe(false);
		expect(hostOf(user).getAttribute("aria-hidden")).toBe("true");

		pass.blur();
		expect(hostOf(pass).getAttribute("aria-hidden")).toBe("true");
	});

	it("keeps aria-expanded on the field whose menu is open", () => {
		const user = input(box(10, 20, 200, 40));
		const pass = input(box(10, 80, 200, 40));
		mod.affordance.sync([
			{ field: user, count: 1 },
			{ field: pass, count: 1 },
		]);
		mod.affordance.setExpanded(user);
		expect(user.getAttribute("aria-expanded")).toBe("true");
		expect(pass.getAttribute("aria-expanded")).toBe("false");

		mod.affordance.setExpanded(pass);
		expect(user.getAttribute("aria-expanded")).toBe("false");
		expect(pass.getAttribute("aria-expanded")).toBe("true");

		mod.affordance.setExpanded(null);
		expect(pass.getAttribute("aria-expanded")).toBe("false");
	});

	it("hides the mark while something covers the field, and draws it again once it is clear", () => {
		const field = input();
		const header = document.createElement("header");
		document.body.appendChild(header);
		boxes.set(header, box(0, 0, 1000, 80));
		let stack: Element[] = [header, field];
		hitTestWith(() => stack);

		// A sticky header over the field: no mark floating on top of it.
		mod.affordance.show(field, { count: 1 });
		expect(markHosts()).toHaveLength(0);
		expect(mod.affordance.hasMark(field)).toBe(true);

		stack = [field];
		mod.affordance.show(field, { count: 1 });
		expect(hostOf(field).style.display).toBe("block");

		stack = [header, field];
		mod.affordance.show(field, { count: 1 });
		expect(hostOf(field).style.display).toBe("none");
	});

	it("draws the mark on a field in a shadow root, which WebKit lists under its host", () => {
		// Reddit's login: each field sits in a custom element's shadow root, and the element's box is
		// larger than the field. WebKit's hit test on that root puts the element first.
		const outer = document.createElement("faceplate-text-input");
		document.body.appendChild(outer);
		boxes.set(outer, box(0, 0, 400, 80));
		const shadow = outer.attachShadow({ mode: "open" });
		const field = document.createElement("input");
		shadow.appendChild(field);
		boxes.set(field, FIELD_BOX);
		const backdrop = document.createElement("div");
		document.body.appendChild(backdrop);
		boxes.set(backdrop, box(0, 0, 1000, 1000));
		let stack: Element[] = [outer, field];
		Object.defineProperty(shadow, "elementsFromPoint", {
			configurable: true,
			value: () => stack,
		});

		mod.affordance.show(field, { count: 1 });
		expect(hostOf(field).style.display).toBe("block");

		// Clipped away: the point falls through to the element and whatever is behind it.
		stack = [outer, backdrop];
		mod.affordance.show(field, { count: 1 });
		expect(hostOf(field).style.display).toBe("none");
	});

	it("looks under its own mark on a box barely wider than the mark", () => {
		// A code box, 40 by 56: the mark covers nearly all of it, so the only point inside the
		// field is under the mark itself.
		const field = input(box(10, 20, 40, 56));
		const header = document.createElement("header");
		document.body.appendChild(header);
		boxes.set(header, box(0, 0, 1000, 80));
		const points: [number, number][] = [];
		let under: Element[] = [field];
		Object.defineProperty(document, "elementsFromPoint", {
			configurable: true,
			value: (x: number, y: number) => {
				points.push([x, y]);
				const host = mod.__shadowRootForTest(field)?.host;
				return host ? [host, ...under] : under;
			},
		});

		mod.affordance.show(field, { count: 1 });
		expect(hostOf(field).style.display).toBe("block");
		// Every point it asked about was inside the field.
		for (const [x] of points) {
			expect(x).toBeGreaterThanOrEqual(10);
			expect(x).toBeLessThanOrEqual(50);
		}

		// Scrolled under the header: our own mark is on top there, and the header under it.
		under = [header, field];
		mod.affordance.show(field, { count: 1 });
		expect(hostOf(field).style.display).toBe("none");
	});

	it("counts a label over the field, a placeholder inside it, and our own menu as the field", () => {
		const field = input();
		field.id = "email";
		const label = document.createElement("label");
		label.htmlFor = "email";
		const inner = document.createElement("span");
		label.appendChild(inner);
		document.body.appendChild(label);
		// The label is wider than the field, so only its `for` makes it the field's own.
		boxes.set(inner, box(0, 0, 400, 400));
		const placeholder = document.createElement("span");
		document.body.appendChild(placeholder);
		boxes.set(placeholder, box(20, 30, 80, 20));
		const menu = document.createElement("div");
		document.body.appendChild(menu);
		boxes.set(menu, box(0, 0, 600, 600));
		mod.affordance.setOwnUi((node) => node === menu);
		let top: Element = inner;
		hitTestWith(() => [top, field]);

		for (const over of [inner, placeholder, menu]) {
			top = over;
			mod.affordance.show(field, { count: 1 });
			expect(hostOf(field).style.display).toBe("block");
		}
	});

	it("sizes the icon to the field and sits it as far from the edge as from the top", () => {
		const field = input();
		mod.affordance.show(field);
		const host = hostOf(field);
		// A 40px field: a 23px icon in a 29px button, 6px from the inline end.
		expect(host.style.getPropertyValue("--glyph-size")).toBe("23px");
		expect(host.style.getPropertyValue("--mark-size")).toBe("29px");
		expect(host.style.getPropertyValue("--mark-inset")).toBe("6px");
	});

	it("starts past the AutoFill key WebKit draws in a login field", () => {
		// WebKit, which jsdom isn't: an Apple vendor with GestureEvent.
		vi.stubGlobal("GestureEvent", class {});
		const login = input();
		const card = input(box(10, 80, 200, 40));
		mod.affordance.show(login, { count: 1, login: true });
		mod.affordance.show(card, { count: 1 });
		expect(hostOf(login).style.getPropertyValue("--mark-inset")).toBe("29px");
		expect(hostOf(card).style.getPropertyValue("--mark-inset")).toBe("6px");
	});

	it("keeps a login field's mark at the edge outside WebKit", () => {
		const field = input();
		mod.affordance.show(field, { count: 1, login: true });
		expect(hostOf(field).style.getPropertyValue("--mark-inset")).toBe("6px");
	});

	it("stacks under the menu, whichever host the page added last", () => {
		const field = input();
		mod.affordance.show(field);
		expect(hostOf(field).style.zIndex).toBe("2147483646");
	});

	it("names only generic font families, so a page's own faces never draw it", () => {
		const field = input();
		mod.affordance.show(field);
		const live = mod.__liveRootForTest();
		expect(live).not.toBeNull();
		// Constructed sheets, not <style> elements, which a page's CSP can block.
		expect([root(field), live!].map((r) => r.querySelectorAll("style").length)).toEqual([0, 0]);
		const css = [root(field), live!]
			.flatMap((r) => [...r.adoptedStyleSheets].flatMap((s) => [...s.cssRules]))
			.map((rule) => rule.cssText)
			.join("\n");
		const families = [...css.matchAll(/font-family:\s*([^;]+);/g)].flatMap((m) =>
			(m[1] ?? "").split(",").map((f) => f.trim()),
		);
		expect(families.length).toBeGreaterThan(0);
		expect(families.filter((f) => !["system-ui", "sans-serif", "inherit"].includes(f))).toEqual([]);
		expect(css).toMatch(/button\s*\{\s*font-family:\s*inherit;\s*\}/);
	});

	it("puts what a pick couldn't fill on the chip's second line, and reads both out", async () => {
		const field = input();
		mod.affordance.show(field, { count: 2 });
		mod.affordance.flash(field, "Jane", "Province not filled");
		await Promise.resolve();
		expect(root(field).querySelector(".pick-detail")!.getAttribute("data-tp-text")).toBe(
			"Province not filled",
		);
		expect(mod.__liveRootForTest()!.querySelector(".live")!.getAttribute("data-tp-text")).toBe(
			"Jane. Province not filled",
		);
		mod.affordance.flash(field, "Jane");
		expect(root(field).querySelector(".pick-detail")!.hasAttribute("data-tp-text")).toBe(false);
	});

	it("keeps the field's text in no text node of its own", async () => {
		const field = input();
		mod.affordance.show(field, { count: 3 });
		mod.affordance.flash(field, "Work account");
		mod.affordance.announce("Work account");
		await Promise.resolve();
		const drawn = root(field).querySelector(".wrap")!.textContent;
		expect(drawn).not.toContain("Work account");
		expect(drawn).not.toContain("3");
		// The live region has a host of its own, outside every mark, and draws the same way.
		const live = mod.__liveRootForTest();
		expect(live!.querySelector(".live")!.getAttribute("data-tp-text")).toBe("Work account");
		expect(live!.textContent).not.toContain("Work account");
	});

	it("reports the mark's rect for the collapse animation, and null when it is not drawn", () => {
		const field = input();
		mod.affordance.show(field);
		expect(mod.affordance.markRect(field)).not.toBeNull();
		expect(mod.affordance.markRect(input(box(10, 80, 200, 40)))).toBeNull();

		mod.affordance.setMarkAllowed(false);
		expect(mod.affordance.markRect(field)).toBeNull();
	});

	it("shows the one-time hint on the field it is asked for, and reports it once", () => {
		const user = input(box(10, 20, 200, 40));
		const pass = input(box(10, 80, 200, 40));
		mod.affordance.sync([
			{ field: user, count: 1 },
			{ field: pass, count: 1 },
		]);
		mod.affordance.hint(pass, "Saved logins for this site");

		expect(part(".hint", pass).classList.contains("show")).toBe(true);
		expect(part(".hint", user).classList.contains("show")).toBe(false);
		expect(part(".hint-text", pass).textContent).toBe("Saved logins for this site");
		expect(h.hintShown).toBe(1);

		vi.advanceTimersByTime(5000);
		expect(part(".hint", pass).classList.contains("show")).toBe(false);
	});

	it("takes every mark down in shortcut-only mode", () => {
		const user = input(box(10, 20, 200, 40));
		const pass = input(box(10, 80, 200, 40));
		mod.affordance.sync([
			{ field: user, count: 1 },
			{ field: pass, count: 1 },
		]);
		mod.affordance.setMarkAllowed(false);

		expect(markHosts()).toHaveLength(0);
		expect(mod.affordance.hasMark(user)).toBe(false);
		// And none come back from a sync while the mode draws none.
		mod.affordance.sync([{ field: user, count: 1 }]);
		expect(markHosts()).toHaveLength(0);
	});

	it("removes every host on teardown", () => {
		const user = input(box(10, 20, 200, 40));
		const pass = input(box(10, 80, 200, 40));
		mod.affordance.sync([
			{ field: user, count: 1 },
			{ field: pass, count: 1 },
		]);
		h.teardown?.();
		h.teardown = null;
		expect(document.querySelectorAll('div[id^="bm"]')).toHaveLength(0);
	});

	it("follows the fields every frame only while something moves, then checks slowly", () => {
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
			frames.push(cb);
			return frames.length;
		});
		let now = 1000;
		vi.spyOn(performance, "now").mockImplementation(() => now);
		const runFrame = () => {
			now += 33;
			frames.shift()?.(now);
		};
		const field = input(box(10, 20, 200, 40));
		mod.affordance.show(field, { count: 1 });

		// A second of frames after the mark appears, then none while nothing moves.
		let ran = 0;
		while (frames.length > 0 && ran < 100) {
			runFrame();
			ran += 1;
		}
		expect(ran).toBeGreaterThan(20);
		expect(ran).toBeLessThan(40);
		expect(frames).toHaveLength(0);

		// The slow check finds nothing and keeps sleeping.
		now += 400;
		vi.advanceTimersByTime(400);
		expect(frames).toHaveLength(0);

		// A keystroke is worth one look on the next frame, not a second of them.
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
		expect(frames).toHaveLength(1);
		runFrame();
		expect(frames).toHaveLength(0);

		// A wheel turn scrolls something, maybe inside a shadow root no scroll event leaves: the
		// marks follow every frame for a while.
		document.dispatchEvent(new WheelEvent("wheel", { deltaY: 40 }));
		let wheeled = 0;
		while (frames.length > 0 && wheeled < 100) {
			runFrame();
			wheeled += 1;
		}
		expect(wheeled).toBeGreaterThan(20);
		vi.advanceTimersByTime(400);
		expect(frames).toHaveLength(0);

		// The page moves the form: the slow check sees it and the mark follows every frame again.
		boxes.set(field, box(10, 120, 200, 40));
		now += 400;
		vi.advanceTimersByTime(400);
		expect(hostOf(field).style.transform).toBe("translate3d(10px, 120px, 0)");
		expect(frames).toHaveLength(1);
	});

	it("stops building a host again for a page that keeps taking it out", () => {
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
			frames.push(cb);
			return frames.length;
		});
		let now = 1000;
		vi.spyOn(performance, "now").mockImplementation(() => now);
		const runFrame = () => {
			now += 33;
			frames.shift()?.(now);
		};
		const field = input();
		mod.affordance.show(field, { count: 1 });
		const built = new Set<Element>();

		// The page removes every node it did not add, as soon as it appears.
		for (let i = 0; i < 6; i++) {
			const host = document.querySelector('div[id^="bmk-"]');
			if (host) {
				built.add(host);
				host.remove();
			}
			runFrame();
		}
		// Built twice more after the first, then left off the field.
		expect(built.size).toBe(3);
		expect(markHosts()).toHaveLength(0);
		// And it does not keep the page awake: the tracker settles.
		let ran = 0;
		while (frames.length > 0 && ran < 100) {
			runFrame();
			ran += 1;
		}
		expect(ran).toBeLessThan(40);
		expect(frames).toHaveLength(0);
	});

	it("drops the mark of a field the page removed", () => {
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
			frames.push(cb);
			return frames.length;
		});
		const field = input();
		mod.affordance.show(field, { count: 1 });
		expect(markHosts()).toHaveLength(1);

		field.remove();
		frames.shift()?.(performance.now() + 100);
		expect(markHosts()).toHaveLength(0);
		expect(mod.affordance.hasMark(field)).toBe(false);
	});
});

describe("affordance: switching fields through the menu", () => {
	// The menu can lie over another field. A click on a row there switches fields only where that
	// field shows a mark: a code's later boxes have none, and a pick over them must stay a pick.
	it("has a switch zone only on a field that carries a mark", () => {
		const marked = input();
		const bare = input();
		mod.affordance.show(marked);
		const x = FIELD_BOX.right - 6 - 14;
		const y = FIELD_BOX.top + 20;
		expect(mod.affordance.isMarkSwitchZone(marked, x, y)).toBe(true);
		expect(mod.affordance.isMarkSwitchZone(bare, x, y)).toBe(false);
	});
});

describe("affordance: the pick chip", () => {
	it("shows the entry name", () => {
		const field = input();
		mod.affordance.flash(field, "Work account");
		expect(part(".pick-name", field).getAttribute("data-tp-text")).toBe("Work account");
	});

	it("still shows the chip in shortcut-only mode, then takes its host down", () => {
		const field = input();
		mod.affordance.setMarkAllowed(false);
		mod.affordance.flash(field, "Work account");

		expect(part(".pick", field).classList.contains("show")).toBe(true);
		expect(part(".wrap", field).classList.contains("no-mark")).toBe(true);

		vi.advanceTimersByTime(5000);
		expect(markHosts()).toHaveLength(0);
	});

	it("finishes on a field whose mark went while it ran", () => {
		const field = input();
		mod.affordance.show(field, { count: 1 });
		mod.affordance.flash(field, "Work account");
		mod.affordance.sync([]);

		// The chip finishes its read; the berry is gone already.
		expect(part(".pick", field).classList.contains("show")).toBe(true);
		expect(part(".wrap", field).classList.contains("no-mark")).toBe(true);
		vi.advanceTimersByTime(5000);
		expect(markHosts()).toHaveLength(0);
	});
});

describe("RTL", () => {
	it("mirrors the chip slide and the mark zone", () => {
		const el = input();
		el.style.direction = "rtl";
		mod.affordance.show(el, { count: 1 });
		expect(hostOf(el).style.getPropertyValue("--pick-shift")).toBe("-100%");
		// The mark sits at the inline end: the left edge in RTL.
		expect(mod.affordance.isMarkZone(el, FIELD_BOX.left + 6 + 14, FIELD_BOX.top + 20)).toBe(true);
		expect(mod.affordance.isMarkZone(el, FIELD_BOX.right - 6 - 14, FIELD_BOX.top + 20)).toBe(false);
	});
});
