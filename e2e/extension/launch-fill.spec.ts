import { createHash, generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	countBackgroundMessages,
	createVault,
	markOn,
	openPopup,
	seedExampleLogin,
} from "./helpers";
import { selfSignedCertificate } from "./self-signed";

// "Open website" fills that login once in the tab it opened. See docs/launch-and-fill.md.
//
// Served from a real local server (the hostnames resolve to it, see fixtures.ts), not
// context.route: Playwright can't intercept the first navigation of a tab the extension opens,
// and that first load is the feature.

let server: Server;
let port: number;
let pages: Record<string, string> = {};

const site = () => `https://launch.test:${port}`;
const sameSite = () => `https://login.launch.test:${port}`;
const other = () => `https://other-site.test:${port}`;
// The browser attached to a test trusts only this worker's ephemeral key.
const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
test.use({
	launchCertificatePin: createHash("sha256")
		.update(publicKey.export({ type: "spki", format: "der" }))
		.digest("base64"),
});

test.beforeAll(async () => {
	// Neither the key nor the certificate goes to disk.
	const key = privateKey.export({ format: "pem", type: "pkcs8" });
	const cert = selfSignedCertificate(publicKey, privateKey, [
		"launch.test",
		"login.launch.test",
		"other-site.test",
	]);
	server = createServer({ key, cert }, (req, res) => {
		const body = pages[`https://${req.headers.host}${req.url}`];
		res.writeHead(body === undefined ? 404 : 200, { "content-type": "text/html" });
		res.end(body ?? "");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	port = (server.address() as AddressInfo).port;
});
test.afterAll(() => server.close());

const USERNAME = "alice@example.com";
const PASSWORD = "s3cr3t-pw-01";

const LOGIN = `<!doctype html><html><head><title>Sign in</title></head>
<body style="margin:0;height:380px"><form action="/login">
	<input id="user" name="username" type="text" autocomplete="username" />
	<input id="pass" name="password" type="password" autocomplete="current-password" />
	<button type="submit">Sign in</button>
</form></body></html>`;

const redirectTo = (url: string) =>
	`<!doctype html><script>location.replace(${JSON.stringify(url)})</script>`;

function framed(src: string, style = "", before = ""): string {
	return `<!doctype html><html><head><title>Account</title></head>
<body style="margin:0">${before}<div style="height:40px">Account</div>
	<iframe id="f" src="${src}" frameborder="0"
		style="height:400px;width:432px;border:0;display:block;${style}"></iframe>
</body></html>`;
}

/** A vault holding the example login, then "Open website" on it. Returns the tab it opened and a
 *  count of the fill claims pages have made since. `alsoFor`: a login for another site too, listed
 *  after the one opened, so a page there has something of its own to mark. */
async function launch(
	context: BrowserContext,
	extensionId: string,
	alsoFor?: string,
): Promise<{ tab: Page; claims: () => Promise<number> }> {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup, `${site()}/`);
	if (alsoFor) await seedExampleLogin(popup, alsoFor, "Other site");
	// The shipped default, where a page draws its marks once it has the background's answer: the
	// launch fills the same in any mode, and the marks show when a page has decided.
	await popup.evaluate(() => chrome.storage.local.set({ "pref.autofillTrigger": "icon" }));
	const claims = await countBackgroundMessages(context, "AUTOFILL_LAUNCH_CLAIM");
	const [tab] = await Promise.all([
		context.waitForEvent("page"),
		popup.getByRole("link", { name: "Open website" }).first().click(),
	]);
	await tab.waitForLoadState();
	return { tab, claims };
}

/** A page that asks for no fill draws its field's mark once it has the background's answer; one
 *  that claims returns before drawing it. So a mark means the page has decided, and didn't claim. */
async function decidedWithoutClaiming(field: import("@playwright/test").Locator): Promise<void> {
	await markOn(field);
}

/** The grant is still there: the launched login's own page, opened in the same tab, fills. */
async function grantStillFills(tab: Page): Promise<void> {
	pages[`${site()}/again`] = LOGIN;
	await tab.goto(`${site()}/again`);
	await expect(tab.locator("#pass")).toHaveValue(PASSWORD);
}

test("an HTTP link opens the site normally without requesting a launch grant", async ({
	context,
	extensionId,
}) => {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	const url = "http://launch.test/";
	await context.route(url, (route) => route.fulfill({ contentType: "text/html", body: LOGIN }));
	await seedExampleLogin(popup, url);
	await popup.evaluate(() => chrome.storage.local.set({ "pref.autofillTrigger": "icon" }));
	const launches = await countBackgroundMessages(context, "AUTOFILL_LAUNCH");
	const [tab] = await Promise.all([
		context.waitForEvent("page"),
		popup.getByRole("link", { name: "Open website" }).first().click(),
	]);
	await decidedWithoutClaiming(tab.locator("#pass"));
	await expect(tab.locator("#pass")).toHaveValue("");
	expect(await launches()).toBe(0);
});

test("a launch fills the login", async ({ context, extensionId }) => {
	pages = { [`${site()}/`]: LOGIN };
	const { tab } = await launch(context, extensionId);
	await expect(tab.locator("#pass")).toHaveValue(PASSWORD);
	await expect(tab.locator("#user")).toHaveValue(USERNAME);
});

test("a launch fills after a redirect to the login page", async ({ context, extensionId }) => {
	pages = { [`${site()}/`]: redirectTo(`${site()}/login`), [`${site()}/login`]: LOGIN };
	const { tab } = await launch(context, extensionId);
	await expect(tab.locator("#pass")).toHaveValue(PASSWORD);
});

test("a reload doesn't fill again", async ({ context, extensionId }) => {
	pages = { [`${site()}/`]: LOGIN };
	const { tab } = await launch(context, extensionId);
	await expect(tab.locator("#pass")).toHaveValue(PASSWORD);
	await tab.reload();
	await decidedWithoutClaiming(tab.locator("#pass"));
	await expect(tab.locator("#pass")).toHaveValue("");
});

test("a page opened any other way doesn't fill", async ({ context, extensionId }) => {
	pages = { [`${site()}/`]: LOGIN };
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup, `${site()}/`);
	await popup.evaluate(() => chrome.storage.local.set({ "pref.autofillTrigger": "icon" }));
	const tab = await context.newPage();
	await tab.goto(`${site()}/`);
	await decidedWithoutClaiming(tab.locator("#pass"));
	await expect(tab.locator("#pass")).toHaveValue("");
});

test("another site in the tab gets nothing", async ({ context, extensionId }) => {
	pages = { [`${site()}/`]: redirectTo(`${other()}/login`), [`${other()}/login`]: LOGIN };
	const { tab } = await launch(context, extensionId, `${other()}/`);
	await tab.waitForURL(`${other()}/login`);
	await decidedWithoutClaiming(tab.locator("#pass"));
	await expect(tab.locator("#pass")).toHaveValue("");
	await grantStillFills(tab);
});

test("a same-site frame fills", async ({ context, extensionId }) => {
	pages = {
		[`${site()}/`]: framed(`${sameSite()}/signin`),
		[`${sameSite()}/signin`]: LOGIN,
	};
	const { tab } = await launch(context, extensionId);
	await expect(tab.frameLocator("#f").locator("#pass")).toHaveValue(PASSWORD);
});

test("a cross-site frame doesn't fill", async ({ context, extensionId }) => {
	pages = { [`${site()}/`]: framed(`${other()}/signin`), [`${other()}/signin`]: LOGIN };
	const { tab } = await launch(context, extensionId, `${other()}/`);
	await decidedWithoutClaiming(tab.frameLocator("#f").locator("#pass"));
	await expect(tab.frameLocator("#f").locator("#pass")).toHaveValue("");
	await grantStillFills(tab);
});

test("the login's own frame doesn't fill under another site's page", async ({
	context,
	extensionId,
}) => {
	pages = {
		[`${site()}/`]: redirectTo(`${other()}/`),
		[`${other()}/`]: framed(`${site()}/signin`),
		[`${site()}/signin`]: LOGIN,
	};
	const { tab } = await launch(context, extensionId);
	await tab.waitForURL(`${other()}/`);
	await decidedWithoutClaiming(tab.frameLocator("#f").locator("#pass"));
	await expect(tab.frameLocator("#f").locator("#pass")).toHaveValue("");
	await grantStillFills(tab);
});

test("a frame the user can't see doesn't fill", async ({ context, extensionId }) => {
	pages = {
		[`${site()}/`]: framed(`${sameSite()}/signin`, "opacity:0"),
		[`${sameSite()}/signin`]: LOGIN,
	};
	const { tab, claims } = await launch(context, extensionId);
	// The frame asks, and the top page, which can see it isn't drawn, says no.
	await expect.poll(claims).toBeGreaterThan(0);
	await expect(tab.frameLocator("#f").locator("#pass")).toHaveValue("");
	await grantStillFills(tab);
});

test("a frame yields to a password field on the top page", async ({ context, extensionId }) => {
	// Already filled in, so the top page can't claim and the frame is the only one asking.
	const topForm = `<form action="/login">
		<input id="pass" name="password" type="password" value="typed" autocomplete="current-password" /></form>`;
	pages = {
		[`${site()}/`]: framed(`${sameSite()}/signin`, "", topForm),
		[`${sameSite()}/signin`]: LOGIN,
	};
	const { tab, claims } = await launch(context, extensionId);
	// The frame asks, and the top page, which has a password field of its own, says no.
	await expect.poll(claims).toBeGreaterThan(0);
	await expect(tab.frameLocator("#f").locator("#pass")).toHaveValue("");
	await grantStillFills(tab);
});

test("a password prompt the user clicked through to doesn't fill", async ({
	context,
	extensionId,
}) => {
	pages = {
		[`${site()}/`]: `<!doctype html><body><a id="go" href="/confirm">Delete account</a></body>`,
		[`${site()}/confirm`]: LOGIN,
	};
	const { tab } = await launch(context, extensionId);
	await tab.locator("#go").click();
	await tab.waitForURL(`${site()}/confirm`);
	await decidedWithoutClaiming(tab.locator("#pass"));
	await expect(tab.locator("#pass")).toHaveValue("");
});

test("a frame nested inside another site's frame doesn't fill", async ({
	context,
	extensionId,
}) => {
	const inner = `<!doctype html><body style="margin:0"><iframe id="inner" src="${sameSite()}/signin"
		frameborder="0" style="height:400px;width:432px;border:0;display:block"></iframe></body>`;
	pages = {
		[`${site()}/`]: framed(`${other()}/partner`),
		[`${other()}/partner`]: inner,
		[`${sameSite()}/signin`]: LOGIN,
	};
	const { tab } = await launch(context, extensionId);
	const nested = tab.frameLocator("#f").frameLocator("#inner").locator("#pass");
	await decidedWithoutClaiming(nested);
	await expect(nested).toHaveValue("");
	await grantStillFills(tab);
});

test("a change-password form doesn't fill", async ({ context, extensionId }) => {
	pages = {
		[`${site()}/`]: `<!doctype html><body><form action="/account">
			<input id="pass" name="old" type="password" autocomplete="current-password" />
			<input name="new" type="password" autocomplete="new-password" />
			<input name="confirm" type="password" autocomplete="new-password" /></form></body>`,
	};
	const { tab } = await launch(context, extensionId);
	await decidedWithoutClaiming(tab.locator("#pass"));
	await expect(tab.locator("#pass")).toHaveValue("");
});

test("the top page's form wins over a frame's", async ({ context, extensionId }) => {
	const topForm = `<form action="/login">
		<input id="user" name="username" autocomplete="username" />
		<input id="pass" name="password" type="password" autocomplete="current-password" /></form>`;
	pages = {
		[`${site()}/`]: framed(`${sameSite()}/signin`, "", topForm),
		[`${sameSite()}/signin`]: LOGIN,
	};
	const { tab } = await launch(context, extensionId);
	await expect(tab.locator("#pass")).toHaveValue(PASSWORD);
	await expect(tab.frameLocator("#f").locator("#pass")).toHaveValue("");
});
