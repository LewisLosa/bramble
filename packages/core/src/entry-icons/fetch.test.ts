/** @vitest-environment happy-dom */
import { describe, expect, it, vi } from "vitest";
import type { HttpRequest, HttpResponse, HttpTransport } from "../adapters/http";
import {
	type FetchedIcon,
	fetchableHost,
	fetchSiteIcon,
	IMAGE_MAX_BYTES,
	iconLinks,
	PAGE_MAX_BYTES,
} from "./fetch";

const ICON: FetchedIcon = { type: "image/webp", data: "UklGRg==" };
const text = (s: string) => new TextEncoder().encode(s);

/** A site made of `routes` (url to reply); anything else is a 404. */
function site(routes: Record<string, Partial<HttpResponse> | Error>) {
	const asked: HttpRequest[] = [];
	const http: HttpTransport = {
		async send(req) {
			asked.push(req);
			const route = routes[req.url];
			if (route instanceof Error) throw route;
			if (!route) return { status: 404, ok: false, body: new Uint8Array() };
			const status = route.status ?? 200;
			return { ok: status >= 200 && status < 300, body: new Uint8Array(), ...route, status };
		},
	};
	const encoded: Blob[] = [];
	const encode = vi.fn(async (image: Blob) => {
		encoded.push(image);
		if ((await image.text()).startsWith("bad")) throw new Error("unreadable");
		return ICON;
	});
	return { http, encode, asked, encoded, urls: () => asked.map((r) => r.url) };
}

const page = (head: string) => ({
	body: text(`<!doctype html><html><head>${head}</head><body></body></html>`),
	headers: { "content-type": "text/html" },
});
const png = { body: text("png"), headers: { "content-type": "image/png" } };

describe("fetchableHost", () => {
	it("takes a public name", () => {
		expect(fetchableHost("tiny-shop.example")).toBe("tiny-shop.example");
		expect(fetchableHost("Shop.Example.COM.")).toBe("shop.example.com");
	});

	it("refuses addresses and names only a local network knows", () => {
		for (const host of [
			"127.0.0.1",
			"0x7f.1",
			"127.1",
			"2130706433",
			"10.0.0.1",
			"[::1]",
			"::1",
			"router",
			"localhost",
			"app.localhost",
			"printer.local",
			"nas.home.arpa",
			"wiki.internal",
			"fritz.box.lan",
			"",
			"a b.example",
		]) {
			expect(fetchableHost(host), host).toBeNull();
		}
	});
});

describe("iconLinks", () => {
	const at = new URL("https://shop.example/en/");

	it("finds icons and touch icons, the smallest at least 64 px first", () => {
		const links = iconLinks(
			`<link rel="icon" href="/16.png" sizes="16x16">
			<link rel="shortcut icon" href="/favicon.ico">
			<link rel="apple-touch-icon" href="touch.png">
			<link rel="icon" href="https://cdn.example/96.png" sizes="96x96">
			<link rel="icon" type="image/svg+xml" href="/logo.svg">
			<link rel="stylesheet" href="/site.css">
			<link rel="mask-icon" href="/mask.svg">`,
			at,
		);
		expect(links.map((u) => u.href)).toEqual([
			"https://cdn.example/96.png",
			"https://shop.example/en/touch.png",
			"https://shop.example/logo.svg",
			"https://shop.example/16.png",
			"https://shop.example/favicon.ico",
		]);
	});

	it("keeps https and inline icons only, and ignores a <base>", () => {
		const links = iconLinks(
			`<base href="http://10.0.0.1/">
			<link rel="icon" href="http://shop.example/plain.png">
			<link rel="icon" href="/here.png">
			<link rel="icon" href="javascript:alert(1)">
			<link rel="icon" href="data:image/png;base64,cG5n">`,
			at,
		);
		expect(links.map((u) => u.protocol)).toEqual(["https:", "data:"]);
		expect(links[0]?.href).toBe("https://shop.example/here.png");
	});
});

describe("fetchSiteIcon", () => {
	it("fetches the best icon the page names", async () => {
		const s = site({
			"https://shop.example/": page(`<link rel="apple-touch-icon" href="/touch.png">`),
			"https://shop.example/touch.png": png,
		});
		expect(await fetchSiteIcon("shop.example", s)).toEqual(ICON);
		expect(s.urls()).toEqual(["https://shop.example/", "https://shop.example/touch.png"]);
		expect(s.encoded[0]?.type).toBe("image/png");
	});

	it("caps every request's size and time", async () => {
		const s = site({
			"https://shop.example/": page(`<link rel="icon" href="/i.png">`),
			"https://shop.example/i.png": png,
		});
		await fetchSiteIcon("shop.example", s);
		expect(s.asked.map((r) => [r.method, r.maxBytes, r.timeoutMs])).toEqual([
			["GET", PAGE_MAX_BYTES, 8000],
			["GET", IMAGE_MAX_BYTES, 8000],
		]);
	});

	it("asks with the app's own browser user agent, never naming Bramble", async () => {
		const s = site({
			"https://shop.example/": page(`<link rel="icon" href="i.png">`),
			"https://shop.example/i.png": png,
		});
		await fetchSiteIcon("shop.example", s);
		expect(navigator.userAgent).toBeTruthy();
		expect(s.asked.map((r) => r.headers)).toEqual([
			{ "user-agent": navigator.userAgent },
			{ "user-agent": navigator.userAgent },
		]);
	});

	it("follows a redirect to www., reading the page's links from where it landed", async () => {
		const s = site({
			"https://shop.example/": { status: 301, headers: { location: "https://www.shop.example/" } },
			"https://www.shop.example/": page(`<link rel="icon" href="i.png">`),
			"https://www.shop.example/i.png": png,
		});
		expect(await fetchSiteIcon("shop.example", s)).toEqual(ICON);
		expect(s.urls()).toEqual([
			"https://shop.example/",
			"https://www.shop.example/",
			"https://www.shop.example/i.png",
		]);
		expect(s.asked.every((r) => r.redirectTarget)).toBe(true);
	});

	it("takes the browser's opaque redirect as one, and a relative location", async () => {
		const s = site({
			"https://shop.example/": { status: 0, headers: { location: "/en/" } },
			"https://shop.example/en/": page(""),
			"https://shop.example/favicon.ico": png,
		});
		expect(await fetchSiteIcon("shop.example", s)).toEqual(ICON);
		expect(s.urls()).toEqual([
			"https://shop.example/",
			"https://shop.example/en/",
			"https://shop.example/favicon.ico",
		]);
	});

	it("follows two redirects, not a third", async () => {
		const hop = (to: string) => ({ status: 302, headers: { location: to } });
		const s = site({
			"https://shop.example/": hop("https://www.shop.example/"),
			"https://www.shop.example/": hop("https://www.shop.example/en/"),
			"https://www.shop.example/en/": hop("https://www.shop.example/en/home"),
			"https://www.shop.example/en/home": page(`<link rel="icon" href="i.png">`),
		});
		expect(await fetchSiteIcon("shop.example", s)).toBeNull();
		expect(s.urls()).toEqual([
			"https://shop.example/",
			"https://www.shop.example/",
			"https://www.shop.example/en/",
			"https://shop.example/favicon.ico",
		]);
	});

	it("doesn't follow a redirect to plain http or a local address", async () => {
		for (const to of [
			"http://www.shop.example/",
			"https://192.168.1.1/",
			"https://router.local/",
			"https://localhost:8443/",
			"//10.0.0.1/",
		]) {
			const s = site({
				"https://shop.example/": { status: 301, headers: { location: to } },
				"https://shop.example/favicon.ico": png,
			});
			expect(await fetchSiteIcon("shop.example", s), to).toEqual(ICON);
			expect(s.urls(), to).toEqual(["https://shop.example/", "https://shop.example/favicon.ico"]);
		}
	});

	it("doesn't follow a redirect that doesn't say where, or a status that isn't one", async () => {
		const s = site({
			"https://shop.example/": { status: 0 },
			"https://shop.example/a.png": { status: 304, headers: { location: "/b.png" } },
			"https://shop.example/favicon.ico": png,
		});
		expect(await fetchSiteIcon("shop.example", s)).toEqual(ICON);
		expect(s.urls()).toEqual(["https://shop.example/", "https://shop.example/favicon.ico"]);
	});

	it("follows an icon's redirect to another site's https", async () => {
		const s = site({
			"https://shop.example/": page(`<link rel="icon" href="/i.png">`),
			"https://shop.example/i.png": {
				status: 302,
				headers: { location: "https://cdn.example/i.png" },
			},
			"https://cdn.example/i.png": png,
		});
		expect(await fetchSiteIcon("shop.example", s)).toEqual(ICON);
		expect(s.urls().at(-1)).toBe("https://cdn.example/i.png");
	});

	it("never asks a local address, even when the page names one", async () => {
		const s = site({
			"https://shop.example/": page(
				`<link rel="icon" href="https://192.168.1.1/x.png" sizes="64x64">
				<link rel="icon" href="https://printer.local/x.png" sizes="64x64">`,
			),
			"https://shop.example/favicon.ico": png,
		});
		expect(await fetchSiteIcon("shop.example", s)).toEqual(ICON);
		expect(s.urls()).toEqual(["https://shop.example/", "https://shop.example/favicon.ico"]);
		expect(await fetchSiteIcon("192.168.1.1", s)).toBeNull();
		expect(s.urls()).toHaveLength(2);
	});

	it("makes five requests at most, redirects included", async () => {
		const links = Array.from({ length: 6 }, (_, i) => `<link rel="icon" href="/${i}.png">`);
		const s = site({
			"https://shop.example/": { status: 301, headers: { location: "https://www.shop.example/" } },
			"https://www.shop.example/": page(links.join("")),
		});
		expect(await fetchSiteIcon("shop.example", s)).toBeNull();
		expect(s.urls()).toEqual([
			"https://shop.example/",
			"https://www.shop.example/",
			"https://www.shop.example/0.png",
			"https://www.shop.example/1.png",
			"https://www.shop.example/favicon.ico",
		]);
	});

	it("moves on from an icon that won't decode or a request that fails", async () => {
		const s = site({
			"https://shop.example/": page(
				`<link rel="icon" href="/bad.png" sizes="64x64"><link rel="icon" href="/huge.png" sizes="32x32">`,
			),
			"https://shop.example/bad.png": {
				body: text("bad"),
				headers: { "content-type": "image/png" },
			},
			"https://shop.example/huge.png": new Error("the reply is larger than allowed"),
			"https://shop.example/favicon.ico": png,
		});
		expect(await fetchSiteIcon("shop.example", s)).toEqual(ICON);
		expect(s.urls().at(-1)).toBe("https://shop.example/favicon.ico");
	});

	it("draws an inline icon without asking for it", async () => {
		const s = site({
			"https://shop.example/": page(
				`<link rel="icon" href="data:image/svg+xml,%3Csvg%3E%3C/svg%3E">`,
			),
		});
		expect(await fetchSiteIcon("shop.example", s)).toEqual(ICON);
		expect(s.urls()).toEqual(["https://shop.example/"]);
		expect(s.encoded[0]?.type).toBe("image/svg+xml");
	});

	it("gives an SVG its type, which it needs to draw", async () => {
		const s = site({
			"https://shop.example/": page(`<link rel="icon" href="/logo">`),
			"https://shop.example/logo": {
				body: text(`<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>`),
				headers: { "content-type": "text/plain" },
			},
		});
		await fetchSiteIcon("shop.example", s);
		expect(s.encoded[0]?.type).toBe("image/svg+xml");
	});

	it("gives up quietly when nothing answers", async () => {
		const s = site({ "https://shop.example/": new Error("timed out") });
		expect(await fetchSiteIcon("shop.example", s)).toBeNull();
		expect(s.urls()).toEqual(["https://shop.example/", "https://shop.example/favicon.ico"]);
	});
});
