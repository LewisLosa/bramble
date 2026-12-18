import { readFileSync } from "node:fs";
import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { createVault, entryRow, openPopup, rowTile, seedExampleLogin } from "./helpers";

// Fetching a site's icon from the site (docs/entry-icons.md, "Fetching icons from the site"),
// through the real extension against a faked site: off until turned on, a redirect followed only
// to a public https address, nothing sent that names the user or Bramble.

const PNG = Buffer.from(
	JSON.parse(
		readFileSync(
			new URL("../../packages/core/src/entry-icons/canvas-icons.fixture.json", import.meta.url),
			"utf8",
		),
	)["chromium-png-opaque-64"].data,
	"base64",
);

interface Asked {
	url: string;
	headers: Record<string, string>;
}

/**
 * tiny-shop.example sends its bare domain to www., which names its icon. hops.example names two
 * icons whose hosts send them to plain http and to the local network. A /favicon.ico never shows
 * here: Playwright fails a routed request for one before the route sees it.
 */
async function fakeShop(context: BrowserContext): Promise<Asked[]> {
	const asked: Asked[] = [];
	await context.route(
		/^https?:\/\/(([a-z.]+\.)?(tiny-shop|hops)\.example|10\.0\.0\.1)\//,
		async (route) => {
			const url = route.request().url();
			asked.push({ url, headers: await route.request().allHeaders() });
			if (url === "https://tiny-shop.example/") {
				return route.fulfill({
					status: 301,
					headers: { location: "https://www.tiny-shop.example/" },
				});
			}
			if (url === "https://www.tiny-shop.example/") {
				return route.fulfill({
					contentType: "text/html",
					body: '<!doctype html><head><link rel="icon" href="/icon.png" sizes="64x64"></head>',
				});
			}
			if (url === "https://www.tiny-shop.example/icon.png") {
				return route.fulfill({ contentType: "image/png", body: PNG });
			}
			if (url === "https://hops.example/") {
				return route.fulfill({
					contentType: "text/html",
					body: `<!doctype html><head>
						<link rel="icon" href="https://a.hops.example/i.png" sizes="64x64">
						<link rel="icon" href="https://b.hops.example/i.png" sizes="128x128"></head>`,
				});
			}
			if (url === "https://a.hops.example/i.png") {
				return route.fulfill({ status: 302, headers: { location: "http://a.hops.example/i.png" } });
			}
			if (url === "https://b.hops.example/i.png") {
				return route.fulfill({ status: 302, headers: { location: "https://10.0.0.1/i.png" } });
			}
			return route.fulfill({ status: 404 });
		},
	);
	return asked;
}

async function turnOnFetching(popup: Page) {
	await popup.getByRole("button", { name: "Settings" }).click();
	await popup.getByRole("button", { name: "General", exact: true }).click();
	await popup.getByRole("button", { name: "Toggle fetching site icons" }).click();
}

test("saving a login fetches its site's icon, following its redirect to www.", async ({
	context,
	extensionId,
}) => {
	const asked = await fakeShop(context);
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await turnOnFetching(popup);
	await popup.getByRole("button", { name: "Go back" }).click();

	await seedExampleLogin(popup, "https://tiny-shop.example/login", "Tiny Shop");
	await expect.poll(() => rowTile(popup, "Tiny Shop")).toBe("image data:image/webp;base64");
	expect(asked.map((a) => a.url)).toEqual([
		"https://tiny-shop.example/",
		"https://www.tiny-shop.example/",
		"https://www.tiny-shop.example/icon.png",
	]);
	for (const { headers } of asked) {
		expect(headers).not.toHaveProperty("cookie");
		expect(headers).not.toHaveProperty("origin");
		expect(headers).not.toHaveProperty("referer");
	}
});

test("a redirect to plain http or a local address isn't followed", async ({
	context,
	extensionId,
}) => {
	const asked = await fakeShop(context);
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await turnOnFetching(popup);
	await popup.getByRole("button", { name: "Go back" }).click();

	// The list is worked through in order, so Tiny Shop's icon means Hops is done.
	await seedExampleLogin(popup, "https://hops.example/login", "Hops");
	await seedExampleLogin(popup, "https://tiny-shop.example/login", "Tiny Shop");
	await expect.poll(() => rowTile(popup, "Tiny Shop")).toBe("image data:image/webp;base64");
	expect(asked.map((a) => a.url).filter((u) => !u.includes("tiny-shop"))).toEqual([
		"https://hops.example/",
		"https://a.hops.example/i.png",
		"https://b.hops.example/i.png",
	]);
	expect(await rowTile(popup, "Hops")).toBe("letter");
});

test("nothing is fetched until it's on, then existing logins get theirs", async ({
	context,
	extensionId,
}) => {
	const asked = await fakeShop(context);
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup, "https://tiny-shop.example/login", "Tiny Shop");
	await expect(entryRow(popup, "Tiny Shop")).toBeVisible();
	expect(await rowTile(popup, "Tiny Shop")).toBe("letter");
	expect(asked).toEqual([]);

	await turnOnFetching(popup);
	expect(asked).toEqual([]);
	await popup.getByRole("button", { name: "Fetch for existing logins" }).click();
	await expect(popup.getByText("Fetching an icon for 1 login.")).toBeVisible();
	await popup.getByRole("button", { name: "Go back" }).click();
	await expect.poll(() => rowTile(popup, "Tiny Shop")).toBe("image data:image/webp;base64");
});
