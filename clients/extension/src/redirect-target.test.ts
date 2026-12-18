import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Where a redirect points, read from the extension's own webRequest because the browser's fetch
// hides it (docs/entry-icons.md, "Fetching icons from the site").

type Listener = (d: Record<string, unknown>) => void;

const h = vi.hoisted(() => {
	const listeners = new Set<(d: Record<string, unknown>) => void>();
	const filters: unknown[] = [];
	const webRequest = {
		onHeadersReceived: {
			addListener: (fn: (d: Record<string, unknown>) => void, filter: unknown) => {
				listeners.add(fn);
				filters.push(filter);
			},
			removeListener: (fn: (d: Record<string, unknown>) => void) => listeners.delete(fn),
		},
	};
	return { listeners, filters, webRequest };
});

vi.mock("./platform-api", () => ({ api: { webRequest: h.webRequest } }));

import { extensionHttp, watchRedirect } from "./redirect-target";

const ORIGIN = "chrome-extension://abcdef";
const fire = (d: Record<string, unknown>) => {
	for (const fn of h.listeners) (fn as Listener)(d);
};
const redirect = (url: string, location: string, extra: Record<string, unknown> = {}) => ({
	url,
	statusCode: 301,
	initiator: ORIGIN,
	responseHeaders: [{ name: "Location", value: location }],
	...extra,
});

beforeEach(() => {
	vi.stubGlobal("location", { origin: ORIGIN });
});
afterEach(() => {
	vi.unstubAllGlobals();
	h.listeners.clear();
	h.filters.length = 0;
});

describe("watchRedirect", () => {
	it("reads the location of a redirect this extension asked for, made absolute", async () => {
		const watch = watchRedirect("https://shop.example/", h.webRequest as never);
		fire(redirect("https://shop.example/", "/en/"));
		expect(await watch.location(10)).toBe("https://shop.example/en/");
		watch.stop();
		expect(h.listeners.size).toBe(0);
	});

	// So the listener is handed nothing from the rest of the browser's traffic.
	it("listens only to fetches to the address's host, with no port in the pattern", () => {
		watchRedirect("https://cdn.shop.example:8443/i.png?v=2", h.webRequest as never).stop();
		expect(h.filters).toEqual([
			{ urls: ["https://cdn.shop.example/*"], types: ["xmlhttprequest"] },
		]);
	});

	it("waits for an event that comes after the reply, as Firefox's can", async () => {
		const watch = watchRedirect("https://shop.example/", h.webRequest as never);
		const pending = watch.location(1000);
		setTimeout(() => fire(redirect("https://shop.example/", "https://www.shop.example/")), 5);
		expect(await pending).toBe("https://www.shop.example/");
	});

	it("takes Firefox's originUrl for the initiator", async () => {
		vi.stubGlobal("location", { origin: "moz-extension://0f0e" });
		const watch = watchRedirect("https://shop.example/", h.webRequest as never);
		fire(
			redirect("https://shop.example/", "https://www.shop.example/", {
				initiator: undefined,
				originUrl: "moz-extension://0f0e/popup.html",
			}),
		);
		expect(await watch.location(10)).toBe("https://www.shop.example/");
	});

	it("ignores other addresses, other initiators, and replies that aren't redirects", async () => {
		const watch = watchRedirect("https://shop.example/", h.webRequest as never);
		fire(redirect("https://other.example/", "https://x.example/"));
		fire(
			redirect("https://shop.example/", "https://x.example/", {
				initiator: "https://evil.example",
			}),
		);
		fire(redirect("https://shop.example/", "https://x.example/", { statusCode: 200 }));
		fire(redirect("https://shop.example/", "https://x.example/", { responseHeaders: [] }));
		expect(await watch.location(10)).toBeNull();
	});

	it("matches an address with a fragment", async () => {
		const watch = watchRedirect("https://shop.example/i.svg#v2", h.webRequest as never);
		fire(redirect("https://shop.example/i.svg", "https://cdn.example/i.svg"));
		expect(await watch.location(10)).toBe("https://cdn.example/i.svg");
	});
});

describe("extensionHttp", () => {
	it("adds the location to the browser's opaque redirect when asked", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => {
				fire(redirect(url, "https://www.shop.example/"));
				return opaqueRedirect();
			}),
		);
		const res = await extensionHttp.send({
			method: "GET",
			url: "https://shop.example/",
			redirectTarget: true,
		});
		expect(res.status).toBe(0);
		expect(res.headers?.location).toBe("https://www.shop.example/");
		expect(h.listeners.size).toBe(0);
	});

	it("doesn't watch a request that didn't ask", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				expect(h.listeners.size).toBe(0);
				return opaqueRedirect();
			}),
		);
		const res = await extensionHttp.send({ method: "GET", url: "https://shop.example/" });
		expect(res.headers?.location).toBeUndefined();
	});
});

/** What fetch gives for a redirect under `redirect: "manual"`: status 0, no headers. */
function opaqueRedirect(): Response {
	return {
		status: 0,
		ok: false,
		headers: new Headers(),
		arrayBuffer: async () => new ArrayBuffer(0),
		body: null,
	} as unknown as Response;
}
