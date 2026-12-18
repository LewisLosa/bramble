#!/usr/bin/env node
// Fetching a site's icon follows a redirect only to a public https address, and only twice.
// Firefox half of e2e/extension/entry-icon-fetch.spec.ts: there the browser's opaque redirect gets
// its address from Chromium's webRequest, here from Firefox's, which fires a little later.
//
// Firefox reaches the faked sites through a local proxy that hands every https connection to one
// local TLS server, so the request is the real one end to end; the session accepts that server's
// self-made certificate. Manual, not CI: it wants a stock Firefox (see driver.mjs) and openssl.
//
//   pnpm --filter @vault/platform-extension build:firefox
//   FIREFOX_BINARY=/path/to/firefox node e2e/firefox/icon-fetch-redirect.mjs

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { launch, literal, OPENER_PAGE, serve, waitFor } from "./driver.mjs";

const PNG = Buffer.from(
	JSON.parse(
		readFileSync(
			new URL("../../packages/core/src/entry-icons/canvas-icons.fixture.json", import.meta.url),
			"utf8",
		),
	)["chromium-png-opaque-64"].data,
	"base64",
);

const keys = mkdtempSync(path.join(tmpdir(), "bramble-icon-tls-"));
execFileSync("openssl", [
	"req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=icons",
	"-keyout", path.join(keys, "key.pem"), "-out", path.join(keys, "cert.pem"),
], { stdio: "ignore" });

/** Every request that reached a faked site, as `https://host/path`, or `http://...` for plain. */
const asked = [];
const page = (links) =>
	`<!doctype html><head>${links.map((l) => `<link rel="icon" href="${l}" sizes="64x64">`).join("")}</head>`;
const redirect = (to) => ({ status: 302, headers: { location: to } });
const SITES = {
	"https://tiny-shop.example/": redirect("https://www.tiny-shop.example/"),
	"https://www.tiny-shop.example/": { html: page(["/icon.png"]) },
	"https://www.tiny-shop.example/icon.png": { png: true },
	"https://hops.example/": { html: page(["https://a.hops.example/i.png", "https://b.hops.example/i.png"]) },
	"https://a.hops.example/i.png": redirect("http://a.hops.example/i.png"),
	"https://b.hops.example/i.png": redirect("https://10.0.0.1/i.png"),
	"https://far.example/": redirect("https://far.example/1"),
	"https://far.example/1": redirect("https://far.example/2"),
	"https://far.example/2": redirect("https://far.example/3"),
	"https://far.example/3": { html: page(["/icon.png"]) },
};

function answer(url, res) {
	asked.push(url);
	const site = SITES[url];
	if (!site) return res.writeHead(404).end();
	if (site.status) return res.writeHead(site.status, site.headers).end();
	if (site.png) return res.writeHead(200, { "content-type": "image/png" }).end(PNG);
	res.writeHead(200, { "content-type": "text/html" }).end(site.html);
}

const tls = createTlsServer(
	{ key: readFileSync(path.join(keys, "key.pem")), cert: readFileSync(path.join(keys, "cert.pem")) },
	(req, res) => answer(`https://${req.headers.host}${req.url}`, res),
);
const proxy = createServer((req, res) => answer(req.url, res));
proxy.on("connect", (req, socket) => {
	const [host] = req.url.split(":");
	if (!/\.example$/.test(host)) {
		asked.push(`https://${req.url}/`);
		return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
	}
	socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
	tls.emit("connection", socket);
});
await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
const proxyPort = proxy.address().port;

const opener = await serve({ "*": { body: OPENER_PAGE } });
const firefox = await launch({
	prefs: {
		"network.proxy.type": 1,
		"network.proxy.http": "127.0.0.1",
		"network.proxy.http_port": proxyPort,
		"network.proxy.ssl": "127.0.0.1",
		"network.proxy.ssl_port": proxyPort,
	},
	capabilities: { acceptInsecureCerts: true },
});
let failed = 0;
const check = (ok, what) => {
	if (!ok) failed++;
	console.log(`${ok ? "pass" : "FAIL"}  ${what}`);
};

const button = (name) =>
	`[...document.querySelectorAll("button")].find((b) => !b.disabled && ${name}.test((b.getAttribute("aria-label") || b.textContent).trim()))`;
const field = (label) =>
	`[...document.querySelectorAll("input")].find((i) => i.getAttribute("aria-label") === ${literal(label)} || [...(i.labels ?? [])].some((l) => l.textContent.trim() === ${literal(label)}))`;
const tile = (name) =>
	`(() => { const row = [...document.querySelectorAll("[data-row-open]")].find((r) => r.querySelector("h4")?.textContent.trim() === ${literal(name)}); const t = row?.querySelector("[aria-hidden]"); return !t ? null : t.tagName === "IMG" ? "image " + t.src.split(",")[0] : "letter"; })()`;

try {
	const [tab] = (await firefox.contexts()).map((c) => c.context);
	const openerUrl = `http://localhost:${opener.port}/`;
	await firefox.createVault(tab, openerUrl);
	const app = await firefox.openExtensionPage(tab, openerUrl, "popup.html");
	const run = (expression) => firefox.evaluate(app, expression);
	const click = async (name) => {
		await waitFor(() => run(`!!${button(name)}`), `button ${name}`);
		await run(`${button(name)}.scrollIntoView({ block: "center" })`);
		await firefox.clickElement(app, button(name));
	};
	const fill = async (label, value) => {
		await waitFor(() => run(`!!${field(label)}`), `field ${label}`);
		await run(`${field(label)}.scrollIntoView({ block: "center" })`);
		await firefox.clickElement(app, field(label));
		await firefox.type(app, value);
	};
	const addLogin = async (name, url) => {
		await click("/^Add New/i");
		await click("/Add a new login/i");
		await fill("Name", name);
		await click("/Add URL/i");
		await fill("Website URL", url);
		await fill("Username or email", "alice@example.com");
		await fill("Password", "s3cr3t-pw-01");
		await click("/Save Login/i");
		await waitFor(() => run(`${tile(name)} !== null`), `${name} in the list`);
	};

	await click("/^Settings$/");
	await click("/^General$/");
	await click("/Toggle fetching site icons/");
	await waitFor(
		() => run(`${button("/Toggle fetching site icons/")}.getAttribute("aria-pressed") === "true"`),
		"fetching turned on",
	);
	await click("/Go back/");

	// The list is worked through in order, so Tiny Shop's icon means the others are done.
	await addLogin("Hops", "https://hops.example/login");
	await addLogin("Far", "https://far.example/login");
	await addLogin("Tiny Shop", "https://tiny-shop.example/login");
	const icon = await waitFor(
		async () => ((await run(tile("Tiny Shop")))?.startsWith("image") ? run(tile("Tiny Shop")) : null),
		"Tiny Shop's icon",
		30_000,
	).catch(() => null);
	check(icon === "image data:image/webp;base64", `Tiny Shop's redirect to www. is followed (${icon})`);
	check(
		JSON.stringify(asked.filter((u) => u.includes("tiny-shop"))) ===
			JSON.stringify([
				"https://tiny-shop.example/",
				"https://www.tiny-shop.example/",
				"https://www.tiny-shop.example/icon.png",
			]),
		"Tiny Shop: the page, www., the icon",
	);
	const hops = asked.filter((u) => u.includes("hops") || u.includes("10.0.0.1"));
	check(
		JSON.stringify(hops) ===
			JSON.stringify([
				"https://hops.example/",
				"https://a.hops.example/i.png",
				"https://b.hops.example/i.png",
				"https://hops.example/favicon.ico",
			]),
		`no redirect to plain http or a local address is followed (${hops.join(" ")})`,
	);
	const far = asked.filter((u) => u.includes("far.example"));
	check(
		JSON.stringify(far) ===
			JSON.stringify([
				"https://far.example/",
				"https://far.example/1",
				"https://far.example/2",
				"https://far.example/favicon.ico",
			]),
		`two redirects are followed, not a third (${far.join(" ")})`,
	);
	check((await run(tile("Hops"))) === "letter", "Hops keeps its letter");
	check((await run(tile("Far"))) === "letter", "Far keeps its letter");
} catch (error) {
	failed++;
	console.error(error);
} finally {
	await firefox.quit();
	await opener.close();
	proxy.close();
	tls.close();
	rmSync(keys, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
