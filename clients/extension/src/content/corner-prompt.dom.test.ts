// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Anti-clickjacking on the passkey card: a page could fade or cover the card while it sits under
// the cursor, turning an ordinary click into consent to sign in or save a passkey.

const h = vi.hoisted(() => ({
	legible: true,
	vouched: true,
	justVouched: false,
	sent: [] as unknown[],
	// What the background answers a save with, in turn; it has it, once these run out.
	replies: [] as ({ ok: boolean; error?: string } | undefined)[],
	dir: "ltr" as "ltr" | "rtl",
}));

vi.mock("./legibility", () => ({
	EARLY_CLICK_MS: 500,
	hostIsTrustworthy: () => h.legible,
}));
vi.mock("./visibility-vouch", () => ({
	vouchVisibility: () => ({
		visible: () => h.vouched,
		justVisible: () => h.justVouched,
		stop: () => {},
	}),
}));
vi.mock("./lifecycle", () => ({
	isExtensionAlive: () => true,
	markExtensionDead: vi.fn(),
	onTeardown: vi.fn(),
	safeRequest: async (m: unknown) => {
		h.sent.push(m);
		return h.replies.length > 0 ? h.replies.shift() : { ok: true };
	},
	safeSendMessage: (m: unknown) => h.sent.push(m),
}));
vi.mock("./content-api", () => ({
	api: {
		runtime: {
			sendMessage: vi.fn(),
			getURL: (path: string) => `chrome-extension://bramble/${path}`,
		},
	},
}));
vi.mock("./i18n", () => ({ t: (k: string) => k, uiDir: () => h.dir }));

import { handleCornerField, handleCornerPromptShow } from "./corner-prompt";
import type { CornerPromptPayload } from "./types";

const prompt = {
	kind: "save-passkey" as const,
	promptId: "p1",
	hostname: "example.com",
	locked: false,
	intent: "create" as const,
	rpId: "example.com",
};

const attachShadow = Element.prototype.attachShadow;

/** Mount the card with an open shadow root, so the test can reach its buttons. */
function mount(payload: CornerPromptPayload = prompt): ShadowRoot {
	vi.spyOn(Element.prototype, "attachShadow").mockImplementation(function (this: Element) {
		return attachShadow.call(this, { mode: "open" });
	});
	handleCornerPromptShow(payload);
	const root = document.getElementById("bramble-corner-prompt")?.shadowRoot;
	if (!root) throw new Error("card not mounted");
	return root;
}

const approve = (root: ShadowRoot) =>
	root.querySelector<HTMLElement>('[data-tp-action="passkey-approve"]')?.click();

beforeEach(() => {
	vi.useFakeTimers();
	h.legible = true;
	h.vouched = true;
	h.justVouched = false;
	h.sent = [];
	h.replies = [];
	h.dir = "ltr";
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	document.body.innerHTML = "";
});

describe("the card's side", () => {
	it("sits top right, left to right, in a left-to-right language", () => {
		const root = mount();
		expect(document.getElementById("bramble-corner-prompt")?.style.right).toBe("16px");
		expect(root.querySelector(".tp-card")?.getAttribute("dir")).toBe("ltr");
	});

	it("sits top left, right to left, in a right-to-left language", () => {
		h.dir = "rtl";
		const root = mount();
		const host = document.getElementById("bramble-corner-prompt");
		expect(host?.style.left).toBe("16px");
		expect(host?.style.right).toBe("");
		expect(root.querySelector(".tp-card")?.getAttribute("dir")).toBe("rtl");
	});
});

describe("passkey card consent", () => {
	it("ignores an approve on a card the page has hidden or covered", () => {
		const root = mount();
		vi.advanceTimersByTime(1000);
		h.legible = false;
		approve(root);
		expect(h.sent).toEqual([]);
		expect(document.getElementById("bramble-corner-prompt")).not.toBeNull();
	});

	it("ignores an approve in the first moments after the card appears", () => {
		const root = mount();
		approve(root);
		expect(h.sent).toEqual([]);

		vi.advanceTimersByTime(600);
		approve(root);
		expect(h.sent).toEqual([
			{ type: "PASSKEY_PROMPT_RESPONSE", payload: { promptId: "p1", approved: true } },
		]);
	});
});

// The same rules hold for saving a login and for rotating one: a page that fakes a login can
// otherwise get its password saved, or put over a real one, by a click aimed at something else.
describe("save and update consent", () => {
	const update = {
		kind: "update-login" as const,
		promptId: "p5",
		hostname: "example.com",
		locked: false,
		candidates: [{ id: "e1", name: "Example", username: "alice" }],
		newPassword: "pw2",
	};
	const updated = {
		type: "CORNER_PROMPT_RESPONSE",
		payload: { promptId: "p5", action: "update", chosenEntryId: "e1", chosenUsername: "alice" },
	};
	/** A pointer click (detail 1), or the click a key press on a focused button makes (detail 0). */
	const press = (root: ShadowRoot, action: string, detail: number) =>
		root
			.querySelector(`[data-tp-action="${action}"]`)
			?.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true, detail }));

	const alert = (root: ShadowRoot) => root.querySelector('[role="alert"]')?.textContent;

	it("stays up when the update is refused, says so, and takes Save as new", async () => {
		h.replies = [{ ok: false, error: "worker detail" }];
		const root = mount(update);
		vi.advanceTimersByTime(600);
		press(root, "update", 1);
		await vi.advanceTimersByTimeAsync(0);
		expect(alert(root)).toBe("loginNotUpdated");
		expect(root.textContent).not.toContain("worker detail");

		vi.advanceTimersByTime(600);
		press(root, "save-new", 1);
		await vi.advanceTimersByTimeAsync(0);
		expect(h.sent.at(-1)).toMatchObject({ payload: { promptId: "p5", action: "save-new" } });
		expect(document.getElementById("bramble-corner-prompt")).toBeNull();
	});

	// The page went into the back/forward cache with the answer on its way.
	it("asks again when the reply is lost, and closes when it was saved", async () => {
		h.replies = [undefined, { ok: true }];
		const root = mount(update);
		vi.advanceTimersByTime(600);
		press(root, "update", 1);
		await vi.advanceTimersByTimeAsync(0);
		expect(h.sent).toEqual([updated, updated]);
		expect(document.getElementById("bramble-corner-prompt")).toBeNull();
	});

	it("leaves the next card alone when an earlier one's save fails", async () => {
		h.replies = [{ ok: false }];
		const root = mount(update);
		vi.advanceTimersByTime(600);
		press(root, "update", 1);
		const next = mount({ ...update, promptId: "next" });
		await vi.advanceTimersByTimeAsync(0);
		expect(alert(next)).toBeUndefined();
	});

	it("ignores Update in the first moments after the card appears", () => {
		const root = mount(update);
		press(root, "update", 1);
		expect(h.sent).toEqual([]);
		vi.advanceTimersByTime(600);
		press(root, "update", 1);
		expect(h.sent).toEqual([updated]);
	});

	it("ignores Update on a card the page has hidden or covered", () => {
		const root = mount(update);
		vi.advanceTimersByTime(1000);
		h.legible = false;
		press(root, "update", 1);
		press(root, "save-new", 1);
		expect(h.sent).toEqual([]);
	});

	it("refuses a click the browser can't vouch for, says to use the keyboard, and takes Enter", () => {
		const root = mount(update);
		vi.advanceTimersByTime(1000);
		h.vouched = false;
		press(root, "update", 1);
		expect(h.sent).toEqual([]);
		expect(root.querySelector(".tp-hint")?.textContent).toBe("cardUseKeyboard");
		press(root, "update", 0);
		expect(h.sent).toEqual([updated]);
	});

	it("refuses a click just after the browser starts vouching, without the keyboard hint", () => {
		const root = mount(update);
		vi.advanceTimersByTime(1000);
		h.justVouched = true;
		press(root, "update", 1);
		expect(h.sent).toEqual([]);
		expect(root.querySelector(".tp-hint")).toBeNull();
		h.justVouched = false;
		press(root, "update", 1);
		expect(h.sent).toEqual([updated]);
	});

	it("restarts the clock when the page moves the card", () => {
		const root = mount(update);
		const host = document.getElementById("bramble-corner-prompt");
		if (!host) throw new Error("no card");
		let y = 16;
		vi.spyOn(host, "getBoundingClientRect").mockImplementation(
			() => ({ x: 900, y, width: 360, height: 200 }) as DOMRect,
		);
		vi.advanceTimersByTime(1000);
		// Moved under a click the page expects.
		y = 400;
		vi.advanceTimersByTime(50);
		press(root, "update", 1);
		expect(h.sent).toEqual([]);
		vi.advanceTimersByTime(600);
		press(root, "update", 1);
		expect(h.sent).toEqual([updated]);
	});

	it("restarts the clock when a hidden card is shown again", () => {
		const root = mount(update);
		vi.advanceTimersByTime(1000);
		h.legible = false;
		vi.advanceTimersToNextFrame();
		h.legible = true;
		press(root, "update", 1);
		expect(h.sent).toEqual([]);
		vi.advanceTimersByTime(600);
		press(root, "update", 1);
		expect(h.sent).toEqual([updated]);
	});

	it("refuses a click on a card moved since the last frame", () => {
		const root = mount(update);
		const host = document.getElementById("bramble-corner-prompt");
		if (!host) throw new Error("no card");
		let y = 16;
		vi.spyOn(host, "getBoundingClientRect").mockImplementation(
			() => ({ x: 900, y, width: 360, height: 200 }) as DOMRect,
		);
		vi.advanceTimersByTime(1000);
		// Moved on the way to the click, which lands before the next frame.
		y = 400;
		press(root, "update", 1);
		expect(h.sent).toEqual([]);
		vi.advanceTimersByTime(600);
		press(root, "update", 1);
		expect(h.sent).toEqual([updated]);
	});

	it("restarts the clock when a button moves inside a card that stays put", () => {
		const root = mount(update);
		const button = root.querySelector('[data-tp-action="update"]');
		if (!button) throw new Error("no Update");
		let x = 200;
		Object.defineProperty(button, "offsetLeft", { get: () => x });
		vi.advanceTimersByTime(1000);
		// The page's `direction: rtl` on the host, inherited inside, swaps the buttons' places.
		x = 20;
		vi.advanceTimersByTime(50);
		press(root, "update", 1);
		expect(h.sent).toEqual([]);
		vi.advanceTimersByTime(600);
		press(root, "update", 1);
		expect(h.sent).toEqual([updated]);
	});

	it("counts from a frame that saw the card, however long the page kept it from being drawn", () => {
		const root = mount(update);
		vi.advanceTimersByTime(1000);
		h.legible = false;
		vi.advanceTimersToNextFrame();
		// Shown, then the page holds the main thread: the click waits in the queue while no frame
		// draws the card.
		h.legible = true;
		const later = performance.now() + 800;
		vi.setSystemTime(Date.now() + 800);
		const now = vi.spyOn(performance, "now").mockReturnValue(later);
		press(root, "update", 1);
		expect(h.sent).toEqual([]);
		now.mockRestore();
		vi.advanceTimersByTime(600);
		press(root, "update", 1);
		expect(h.sent).toEqual([updated]);
	});

	it("holds Show to the same rules, as it puts the password on screen", () => {
		const root = mount({
			kind: "save-login",
			promptId: "p2",
			hostname: "example.com",
			locked: false,
			username: "alice",
			password: "pw",
		});
		const shown = () => root.querySelector<HTMLInputElement>("#tp-password")?.type === "text";
		press(root, "toggle-password", 1);
		expect(shown()).toBe(false);
		vi.advanceTimersByTime(1000);
		h.vouched = false;
		press(root, "toggle-password", 1);
		expect(shown()).toBe(false);
		expect(root.querySelector(".tp-hint")).not.toBeNull();
		h.vouched = true;
		press(root, "toggle-password", 1);
		expect(shown()).toBe(true);
	});

	it("refuses an unvouched click on a passkey card too", () => {
		const root = mount();
		vi.advanceTimersByTime(1000);
		h.vouched = false;
		press(root, "passkey-approve", 1);
		expect(h.sent).toEqual([]);
		expect(root.querySelector(".tp-hint")).not.toBeNull();
	});

	it("lets a dismiss through anyway", () => {
		const root = mount(update);
		h.vouched = false;
		h.legible = false;
		press(root, "dismiss", 1);
		expect(document.getElementById("bramble-corner-prompt")).toBeNull();
	});
});

// A box in the page's own document hands the page every key typed into it, closed shadow root
// or not. The card's Username is typed in an extension-origin frame, and the box left in the
// page takes no typing at all.
describe("the card's colours", () => {
	it("draws in the Theme setting's scheme, which with nothing stored follows the OS", () => {
		vi.stubGlobal("matchMedia", (query: string) => ({
			matches: query === "(prefers-color-scheme: dark)",
			addEventListener: () => {},
		}));
		try {
			const root = mount();
			expect(root.querySelector(".tp-card")?.classList.contains("tp-dark")).toBe(true);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe("save card username", () => {
	const save = {
		kind: "save-login" as const,
		promptId: "p2",
		hostname: "example.com",
		locked: false,
		username: "alice",
		password: "pw",
	};

	function card(payload: CornerPromptPayload = save) {
		const root = mount(payload);
		// Past the moments a click is refused in, as a person reading the card would be.
		vi.advanceTimersByTime(600);
		const box = root.querySelector<HTMLInputElement>("#tp-username");
		const frame = root.querySelector<HTMLIFrameElement>("iframe.tp-field");
		if (!box || !frame) throw new Error("card has no Username box");
		const id = new URL(frame.src).searchParams.get("id") ?? "";
		// jsdom gives a frame in a shadow root no window; this one records what the card posts.
		const pings: { type?: string; n?: number }[] = [];
		Object.defineProperty(frame, "contentWindow", {
			value: { postMessage: (m: { type?: string; n?: number }) => pings.push(m) },
		});
		const click = (action: string) =>
			root.querySelector<HTMLElement>(`[data-tp-action="${action}"]`)?.click();
		return { root, box, frame, id, pings, click };
	}

	const response = (extra: Record<string, unknown>) => ({
		type: "CORNER_PROMPT_RESPONSE",
		payload: { promptId: "p2", ...extra },
	});

	// Another host of the site (a sign-in on login. landing on www.) never had the login, so its
	// document holds neither value; only the Username frame, which it can't read, shows it.
	it("puts neither value in the page on another host than the one that captured it", () => {
		const { root, box, id } = card({ ...save, hostname: "login.example.com" });
		expect(box.value).toBe("");
		expect(box.hidden).toBe(true);
		expect(root.querySelector("#tp-password")).toBeNull();
		expect(root.querySelector('[data-tp-action="toggle-password"]')).toBeNull();
		expect(root.innerHTML).not.toContain("alice");
		expect(handleCornerField({ id, op: "open" })).toEqual({ ok: true, data: { value: "alice" } });
	});

	it("leaves a read-only box in the page and loads the frame beside it, unseen", () => {
		const { box, frame, id } = card();
		expect(box.readOnly).toBe(true);
		expect(box.value).toBe("alice");
		expect(frame.hidden).toBe(true);
		expect(frame.src).toBe(`chrome-extension://bramble/corner-field.html?id=${id}`);
		expect(id).toMatch(/^[0-9a-f]{32}$/);
	});

	it("gives the frame the captured username, and nothing to any other id", () => {
		const { id } = card();
		expect(handleCornerField({ id, op: "open" })).toEqual({ ok: true, data: { value: "alice" } });
		expect(handleCornerField({ id: "someone-else", op: "open" })).toEqual({ ok: false });
		expect(handleCornerField({ id: "someone-else", op: "value", value: "x" })).toEqual({
			ok: false,
		});
		expect(handleCornerField(undefined)).toEqual({ ok: false });
	});

	it("swaps the frame in once it reports", () => {
		const { box, frame, id } = card();
		expect(handleCornerField({ id, op: "value", value: "alice" })).toEqual({ ok: true });
		expect(frame.hidden).toBe(false);
		expect(box.hidden).toBe(true);
	});

	it("saves what the frame holds at the click", async () => {
		const { id, pings, click } = card();
		handleCornerField({ id, op: "value", value: "alice" });
		handleCornerField({ id, op: "value", value: "caro" });

		click("save");
		expect(h.sent).toEqual([]);
		expect(pings).toEqual([{ type: "CORNER_FIELD_FLUSH", n: expect.any(Number) }]);
		handleCornerField({ id, op: "value", value: "carol", flush: pings[0]?.n });
		await vi.advanceTimersByTimeAsync(0);

		expect(h.sent).toEqual([response({ action: "save", editedUsername: "carol" })]);
		expect(document.getElementById("bramble-corner-prompt")).toBeNull();
	});

	it("keeps what was typed when the save fails, for another try", async () => {
		h.replies = [{ ok: false }];
		const { root, id, pings, click } = card();
		handleCornerField({ id, op: "value", value: "carol" });
		click("save");
		handleCornerField({ id, op: "value", value: "carol", flush: pings[0]?.n });
		await vi.advanceTimersByTimeAsync(0);
		expect(root.querySelector('[role="alert"]')?.textContent).toBe("loginNotSaved");
		expect(handleCornerField({ id, op: "open" })).toEqual({ ok: true, data: { value: "carol" } });
	});

	it("saves the last text the frame pushed if it never answers", async () => {
		const { id, click } = card();
		handleCornerField({ id, op: "value", value: "carol" });

		click("save");
		await vi.advanceTimersByTimeAsync(999);
		expect(h.sent).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(h.sent).toEqual([response({ action: "save", editedUsername: "carol" })]);
	});

	it("does not wait on an answer to some other flush", async () => {
		const { id, pings, click } = card();
		handleCornerField({ id, op: "value", value: "carol" });

		click("save");
		handleCornerField({ id, op: "value", value: "stale", flush: (pings[0]?.n ?? 0) + 1 });
		await vi.advanceTimersByTimeAsync(0);
		expect(h.sent).toEqual([]);
	});

	it("takes one save, however many clicks land while it is in flight", async () => {
		const { id, pings, click } = card();
		handleCornerField({ id, op: "value", value: "carol" });

		click("save");
		click("save");
		click("dismiss");
		handleCornerField({ id, op: "value", value: "carol", flush: pings[0]?.n });
		await vi.advanceTimersByTimeAsync(0);
		expect(h.sent).toEqual([response({ action: "save", editedUsername: "carol" })]);
	});

	it("sends no edit from a card whose frame never loaded", async () => {
		const { pings, click } = card();
		click("save");
		await vi.advanceTimersByTimeAsync(0);
		expect(pings).toEqual([]);
		expect(h.sent).toEqual([response({ action: "save" })]);
	});

	it("carries the edit through an unlock too", async () => {
		const { id, pings, click } = card({ ...save, locked: true });
		handleCornerField({ id, op: "value", value: "carol" });

		click("save-unlock-first");
		handleCornerField({ id, op: "value", value: "carol", flush: pings[0]?.n });
		await vi.advanceTimersByTimeAsync(0);
		expect(h.sent).toEqual([response({ action: "save-unlock-first", editedUsername: "carol" })]);
	});

	it("hands a reloaded frame back what was typed", () => {
		const { id } = card();
		handleCornerField({ id, op: "value", value: "carol" });
		expect(handleCornerField({ id, op: "open" })).toEqual({ ok: true, data: { value: "carol" } });
	});

	it("forgets the frame with the card", async () => {
		const { id, click } = card();
		handleCornerField({ id, op: "value", value: "carol" });
		click("dismiss");
		expect(handleCornerField({ id, op: "open" })).toEqual({ ok: false });
		expect(handleCornerField({ id, op: "value", value: "late" })).toEqual({ ok: false });
	});

	it("drops a save whose card was replaced while it waited", async () => {
		const { id, click } = card();
		handleCornerField({ id, op: "value", value: "carol" });
		click("save");
		handleCornerPromptShow({ ...save, promptId: "p3" });
		await vi.advanceTimersByTimeAsync(1000);
		expect(h.sent).toEqual([]);
		expect(document.getElementById("bramble-corner-prompt")).not.toBeNull();
	});

	it("puts no frame on a card with nothing to type", () => {
		const root = mount({
			kind: "update-login",
			promptId: "p4",
			hostname: "example.com",
			locked: false,
			candidates: [{ id: "e1", name: "Example", username: "alice" }],
			newPassword: "pw2",
		});
		expect(root.querySelector("iframe")).toBeNull();
		expect(mount().querySelector("iframe")).toBeNull();
	});
});

// Two logins on one site, changed on a page with no username field (Proton's password change):
// nothing says which login changed, so the card must not pick one for the user. Picking the
// first wrote one account's new password into the other account's login.
describe("update card with two logins for the site", () => {
	const update = {
		kind: "update-login" as const,
		promptId: "p3",
		hostname: "account.proton.me",
		locked: false,
		candidates: [
			{ id: "org", name: "Proton", username: "org@proton.me" },
			{ id: "family", name: "Proton", username: "family@proton.me" },
		],
		newPassword: "new-pw",
	};

	function card(payload: CornerPromptPayload = update) {
		const root = mount(payload);
		vi.advanceTimersByTime(1000);
		const click = (action: string) =>
			root.querySelector<HTMLElement>(`[data-tp-action="${action}"]`)?.click();
		const pick = (id: string) =>
			root
				.querySelector<HTMLInputElement>(`input[name="tp-update-target"][value="${id}"]`)
				?.click();
		return { root, click, pick };
	}

	it("has no login chosen when it appears, and Update waits for one", () => {
		const { root, pick } = card();
		const button = root.querySelector<HTMLButtonElement>('[data-tp-action="update"]');
		expect(root.querySelector('input[name="tp-update-target"]:checked')).toBeNull();
		expect(button?.disabled).toBe(true);
		pick("org");
		expect(button?.disabled).toBe(false);
	});

	it("updates nothing until a login is picked", () => {
		const { click } = card();
		click("update");
		expect(h.sent).toEqual([]);
		expect(document.getElementById("bramble-corner-prompt")).not.toBeNull();
	});

	it("updates the login that was picked", () => {
		const { click, pick } = card();
		pick("family");
		click("update");
		expect(h.sent).toEqual([
			{
				type: "CORNER_PROMPT_RESPONSE",
				payload: {
					promptId: "p3",
					action: "update",
					chosenEntryId: "family",
					chosenUsername: "family@proton.me",
				},
			},
		]);
	});

	it("does not choose a login for an unlock-first update either", async () => {
		const { click } = card({ ...update, locked: true });
		click("save-unlock-first");
		await vi.advanceTimersByTimeAsync(0);
		expect(h.sent).toEqual([]);
	});
});

// Another account signed in on a site with saved logins is a save, but the menu can still turn
// the card into the site's logins to update one of them (#334).
describe("save card with the site's other logins", () => {
	const save = {
		kind: "save-login" as const,
		promptId: "p4",
		hostname: "example.com",
		locked: false,
		username: "bob@example.com",
		password: "new-pw",
		others: [
			{ id: "a", name: "Example", username: "alice@example.com" },
			{ id: "c", name: "Example", username: "carol@example.com" },
		],
	};

	function card(payload: CornerPromptPayload) {
		const root = mount(payload);
		vi.advanceTimersByTime(1000);
		const click = (action: string) =>
			root.querySelector<HTMLElement>(`[data-tp-action="${action}"]`)?.click();
		return { root, click };
	}

	/** Opens the update card from the save card's menu, as a person would. */
	async function updateCard(typed?: string) {
		const { root, click } = card(save);
		const frame = root.querySelector<HTMLIFrameElement>("iframe.tp-field");
		const id = new URL(frame?.src ?? "").searchParams.get("id") ?? "";
		const pings: { n?: number }[] = [];
		Object.defineProperty(frame, "contentWindow", {
			value: { postMessage: (m: { n?: number }) => pings.push(m) },
		});
		if (typed !== undefined) handleCornerField({ id, op: "value", value: typed });
		click("toggle-menu");
		click("update-existing");
		if (typed !== undefined)
			handleCornerField({ id, op: "value", value: typed, flush: pings[0]?.n });
		await vi.advanceTimersByTimeAsync(0);
		expect(h.sent).toEqual([]);
		const update = document.getElementById("bramble-corner-prompt")?.shadowRoot;
		if (!update) throw new Error("card not mounted");
		vi.advanceTimersByTime(1000);
		return update;
	}

	const reply = (extra: Record<string, unknown>) => [
		{ type: "CORNER_PROMPT_RESPONSE", payload: { promptId: "p4", ...extra } },
	];

	it("offers them from its menu, then updates the one picked", async () => {
		const root = await updateCard();
		const ids = [...root.querySelectorAll<HTMLInputElement>('input[name="tp-update-target"]')];
		expect(ids.map((i) => i.value)).toEqual(["a", "c"]);
		ids[1]?.click();
		root.querySelector<HTMLElement>('[data-tp-action="update"]')?.click();
		expect(h.sent).toEqual(
			reply({
				action: "update",
				chosenEntryId: "c",
				chosenUsername: "carol@example.com",
				editedUsername: "bob@example.com",
			}),
		);
	});

	it("keeps a username typed on the save card, for Update and Save as new", async () => {
		let root = await updateCard("carol.s@example.com");
		expect(root.querySelector('[data-tp-text="carol.s@example.com"]')).not.toBeNull();
		root.querySelector<HTMLInputElement>('input[value="c"]')?.click();
		root.querySelector<HTMLElement>('[data-tp-action="update"]')?.click();
		expect(h.sent).toEqual(
			reply({
				action: "update",
				chosenEntryId: "c",
				chosenUsername: "carol@example.com",
				editedUsername: "carol.s@example.com",
			}),
		);

		h.sent.length = 0;
		root = await updateCard("dave@example.com");
		root.querySelector<HTMLElement>('[data-tp-action="save-new"]')?.click();
		expect(h.sent).toEqual(reply({ action: "save-new", editedUsername: "dave@example.com" }));
	});

	it("leaves the menu as it was when there are none", () => {
		const { root, click } = card({ ...save, others: undefined });
		click("toggle-menu");
		expect(root.querySelector('[data-tp-action="update-existing"]')).toBeNull();
		expect(root.querySelector('[data-tp-action="never"]')).not.toBeNull();
	});
});

// Several vaults: a new login's card says where it goes and can change it.
describe("the vault a new login goes in", () => {
	const PERSONAL = { id: "v1", name: "Personal", color: "leaf", locked: false } as const;
	const FAMILY = { id: "v2", name: "Family", color: "sky", locked: false } as const;
	const WORK = { id: "v3", name: "Work", locked: true };
	const save = {
		kind: "save-login" as const,
		promptId: "p6",
		hostname: "example.com",
		locked: false,
		username: "bob",
		password: "pw",
		vaults: [PERSONAL, FAMILY, WORK],
		vaultId: "v1",
	};

	function card(payload: CornerPromptPayload = save) {
		const root = mount(payload);
		vi.advanceTimersByTime(600);
		const $ = (selector: string) => root.querySelector<HTMLElement>(selector);
		const click = (action: string) => $(`[data-tp-action="${action}"]`)?.click();
		const pick = (id: string) => {
			click("toggle-vaults");
			$(`[data-tp-action="pick-vault"][data-tp-value="${id}"]`)?.click();
		};
		const names = () =>
			[...root.querySelectorAll<HTMLElement>(".tp-vault-option")].map((e) => e.dataset.tpText);
		const shown = () => $(".tp-vault-pick [data-tp-text]")?.dataset.tpText;
		return { root, $, click, pick, names, shown };
	}
	const settle = () => vi.advanceTimersByTimeAsync(0);
	const replies = () => (h.sent as { payload: object }[]).map((m) => m.payload);

	it("starts on the one suggested, and saves there", async () => {
		const { $, click, shown } = card();
		expect(shown()).toBe("Personal");
		expect($(".tp-vault-pick")?.className).toBe("tp-vault-pick tp-tinted tp-tint-leaf");
		click("save");
		await settle();
		expect(replies()).toEqual([{ promptId: "p6", action: "save", vaultId: "v1" }]);
	});

	it("lists them all, says which are locked, and marks the one it has", () => {
		const { root, $, click, names } = card();
		expect(names()).toEqual([]);
		click("toggle-vaults");
		expect($(".tp-vault-pick")?.getAttribute("aria-expanded")).toBe("true");
		expect(names()).toEqual(["Personal", "Family", "Work"]);
		const rows = [...root.querySelectorAll('[data-tp-action="pick-vault"]')];
		expect(rows.map((r) => r.getAttribute("aria-current"))).toEqual(["true", "false", "false"]);
		expect(rows.map((r) => !!r.querySelector('[aria-label="vaultLocked"]'))).toEqual([
			false,
			false,
			true,
		]);
		click("toggle-vaults");
		expect(names()).toEqual([]);
		expect($(".tp-vault-pick")?.getAttribute("aria-expanded")).toBe("false");
	});

	it("saves in the one picked, keeping focus on the choice", async () => {
		const { root, $, click, pick, names, shown } = card();
		pick("v2");
		expect(shown()).toBe("Family");
		expect($(".tp-vault-pick")?.className).toContain("tp-tint-sky");
		expect(names()).toEqual([]);
		expect(root.activeElement).toBe($(".tp-vault-pick"));
		click("save");
		await settle();
		expect(replies()).toEqual([{ promptId: "p6", action: "save", vaultId: "v2" }]);
	});

	it("says a locked one is unlocked first, and takes that back for an open one", async () => {
		const { $, click, pick } = card();
		const button = () => $(".tp-btn-primary");
		pick("v3");
		expect(button()?.textContent).toBe("actionUnlockAndSave");
		pick("v2");
		expect(button()?.textContent).toBe("actionSave");
		expect(button()?.dataset.tpAction).toBe("save");
		pick("v3");
		click("save-unlock-first");
		await settle();
		expect(replies()).toEqual([{ promptId: "p6", action: "save-unlock-first", vaultId: "v3" }]);
	});

	// A page that has the click land where it likes could have a login saved where others see it.
	it("takes a pick only from a click that counts", () => {
		const { $, click, shown } = card();
		click("toggle-vaults");
		const family = $('[data-tp-value="v2"]');
		h.legible = false;
		family?.click();
		expect(shown()).toBe("Personal");
		h.legible = true;
		h.vouched = false;
		family?.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true, detail: 1 }));
		expect(shown()).toBe("Personal");
		h.vouched = true;
		family?.click();
		expect(shown()).toBe("Family");
	});

	it("doesn't take its own menu for the page moving the card", async () => {
		const { click, pick } = card();
		pick("v2");
		vi.advanceTimersByTime(20);
		click("save");
		await settle();
		expect(replies()).toEqual([{ promptId: "p6", action: "save", vaultId: "v2" }]);
	});

	it("has one menu open at a time", () => {
		const { root, click, names } = card();
		click("toggle-vaults");
		click("toggle-menu");
		expect(names()).toEqual([]);
		expect(root.querySelectorAll(".tp-menu")).toHaveLength(1);
		expect(root.querySelector('[data-tp-action="never"]')).not.toBeNull();
		click("toggle-vaults");
		expect(root.querySelectorAll(".tp-menu")).toHaveLength(1);
		expect(names()).toHaveLength(3);
		document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
		expect(root.querySelectorAll(".tp-menu")).toHaveLength(0);
	});

	it("goes with the login to Save as new on the update card", async () => {
		const others = [{ id: "v1/a", name: "Example", username: "ama", vault: PERSONAL }];
		const { click, pick } = card({ ...save, others });
		pick("v2");
		click("toggle-menu");
		click("update-existing");
		await settle();
		const update = document.getElementById("bramble-corner-prompt")?.shadowRoot;
		expect(update?.querySelector<HTMLElement>(".tp-vault-tag")?.dataset.tpText).toBe("Personal");
		vi.advanceTimersByTime(600);
		update?.querySelector<HTMLElement>('[data-tp-action="save-new"]')?.click();
		expect(replies()).toEqual([
			{
				promptId: "p6",
				action: "save-new",
				chosenEntryId: "v1/a",
				editedUsername: "bob",
				vaultId: "v2",
			},
		]);
	});

	it("is on a new passkey's card too", () => {
		const { $, click, pick } = card({ ...prompt, vaults: save.vaults, vaultId: "v1" });
		expect($(".tp-btn-primary")?.textContent).toBe("passkeySave");
		pick("v3");
		expect($(".tp-btn-primary")?.textContent).toBe("actionUnlockAndSave");
		click("passkey-approve");
		expect(replies()).toEqual([{ promptId: "p1", approved: true, vaultId: "v3" }]);
	});

	it("is not asked with one vault", async () => {
		const { $, click } = card({ ...save, vaults: undefined, vaultId: undefined });
		expect($(".tp-vault-row")).toBeNull();
		click("save");
		await settle();
		expect(replies()).toEqual([{ promptId: "p6", action: "save" }]);
	});
});

describe("save card survives the page replacing its body", () => {
	const save = {
		kind: "save-login" as const,
		promptId: "p9",
		hostname: "example.com",
		locked: false,
		username: "alice",
		password: "pw",
	};
	const CARD = "#bramble-corner-prompt";
	const flush = () => vi.advanceTimersByTimeAsync(0);
	const swapBody = async () => {
		document.body.replaceWith(document.createElement("body"));
		await flush();
	};

	it("comes back after body is replaced or rewritten", async () => {
		mount(save);
		await swapBody();
		expect(document.querySelector(CARD)).not.toBeNull();
		document.body.innerHTML = "<h1>Welcome</h1>";
		await flush();
		expect(document.querySelector(CARD)).not.toBeNull();
	});

	it("waits again before taking a save once it is put back", async () => {
		const root = mount(save);
		const click = async () => {
			root.querySelector<HTMLElement>('[data-tp-action="save"]')?.click();
			await flush();
		};
		vi.advanceTimersByTime(1000);
		await swapBody();
		await click();
		expect(h.sent).toEqual([]);
		vi.advanceTimersByTime(600);
		await click();
		expect(h.sent).toHaveLength(1);
	});

	it("stops watching a card the page has taken away for good", async () => {
		const raf = vi.spyOn(globalThis, "requestAnimationFrame");
		mount(save);
		for (let i = 0; i < 6; i++) await swapBody();
		vi.advanceTimersByTime(100);
		raf.mockClear();
		vi.advanceTimersByTime(100);
		expect(raf).not.toHaveBeenCalled();
	});

	it("waits again on a passkey card the page took out and put back itself", () => {
		const root = mount();
		const host = document.getElementById("bramble-corner-prompt");
		if (!host) throw new Error("no card");
		vi.advanceTimersByTime(1000);
		host.remove();
		vi.advanceTimersByTime(100);
		document.body.append(host);
		approve(root);
		expect(h.sent).toEqual([]);
		vi.advanceTimersByTime(600);
		approve(root);
		expect(h.sent).toHaveLength(1);
	});

	it("stays gone once the user has answered", async () => {
		const root = mount(save);
		root.querySelector<HTMLElement>('[data-tp-action="dismiss"]')?.click();
		await swapBody();
		expect(document.querySelector(CARD)).toBeNull();
	});

	it("gives up on a page that keeps removing it", async () => {
		mount(save);
		for (let i = 0; i < 6; i++) await swapBody();
		expect(document.querySelector(CARD)).toBeNull();
	});

	it("leaves a passkey card where the page put it", async () => {
		mount();
		await swapBody();
		expect(document.querySelector(CARD)).toBeNull();
	});
});
