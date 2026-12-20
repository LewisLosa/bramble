import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	autoLock,
	countBackgroundMessages,
	createVault,
	entryRow,
	lock,
	openExampleLogin,
	openPopup,
	savedToList,
	toVaultList,
	unlock,
} from "./helpers";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const oldValue = "letr0237";
const replacement = "letr0012";
async function seed(context: BrowserContext, extensionId: string, urls: string[]) {
	await context.route(/^https?:/, (route) => route.abort());
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup.getByRole("button", { name: /Add a new login/i }).click();
	await popup.getByLabel("Name", { exact: true }).fill("Garden");
	for (const url of urls) {
		await popup.getByRole("button", { name: /Add URL/i }).click();
		await popup.getByLabel("Website URL", { exact: true }).last().fill(url);
	}
	await popup.getByLabel("Username or email", { exact: true }).fill("alice@example.com");
	await popup.getByLabel("Password", { exact: true }).fill(oldValue);
	await popup.getByRole("button", { name: /Save Login/i }).click();
	await savedToList(popup);
	await expect(entryRow(popup, "Garden")).toBeVisible();
	return popup;
}
async function start(context: BrowserContext, extensionId: string, urls: string[]) {
	const popup = await seed(context, extensionId, urls);
	await button(popup, "Vault Health").first().click();
	await expect(button(popup, "Change password")).toHaveCount(0);
	await button(popup, "Review risks").click();
	const page = await detachedReview(context);
	await button(page, "Change password").click();
	const proposed = page.getByLabel("New password", { exact: true });
	await expect.poll(async () => !!(await proposed.inputValue())).toBe(true);
	return { page, proposed };
}
async function detachedReview(context: BrowserContext) {
	const detached = () =>
		context.pages().find((p) => !p.isClosed() && p.url().includes("detached=1"));
	await expect.poll(() => !!detached()).toBe(true);
	const page = detached()!;
	await page.setViewportSize({ width: 500, height: 600 });
	return page;
}

test("Vault Health aligns its status bar with the vault list in two panes", async ({
	context,
	extensionId,
}) => {
	const page = await openExampleLogin(context, extensionId, { detached: true });
	await page.setViewportSize({ width: 1060, height: 720 });
	const sidebar = page.locator("aside footer");
	await expect(sidebar).toBeVisible();
	await page.getByRole("button", { name: "Vault Health", pressed: false }).click();
	const health = page.locator('main[aria-label="Vault Health"] + footer');
	await expect(health).toBeVisible();
	const listBar = await sidebar.boundingBox();
	expect(await health.boundingBox()).toMatchObject({ y: listBar!.y, height: listBar!.height });
});

test("a single weak login needs a second acceptance and Escape cancels confirmation", async ({
	context,
	extensionId,
}) => {
	const popup = await seed(context, extensionId, []);
	await popup.getByRole("button", { name: "Vault Health", pressed: false }).click();
	await popup.getByRole("button", { name: /Weak passwords/ }).click();
	const accept = popup.getByRole("button", { name: /Accept weak password risk .*Garden/ });
	const confirm = popup.getByRole("button", { name: /Confirm acceptance .*Garden/ });
	await button(popup, "Review").hover();
	await expect
		.poll(() =>
			accept.evaluate((el) => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })),
		)
		.toBe(true);
	await accept.click();
	await expect(confirm).toBeFocused();
	await confirm.press("Escape");
	await expect(accept).toBeFocused();
	await accept.press("Enter");
	await confirm.press("Enter");
	await expect(button(popup, "Undo · Risk accepted · Weak password · Garden")).toBeVisible();
	// Saved with the login: the Accepted risks list shows it after a lock.
	await lock(popup);
	await unlock(popup);
	await popup.getByRole("button", { name: "Vault Health", pressed: false }).click();
	await popup.getByRole("button", { name: /Accepted risks/ }).click();
	await expect(
		popup.getByRole("button", { name: /Warn me again · Garden · Accepted/ }),
	).toBeVisible();
});

test("a detail change detaches on the chosen login, saves first and only then offers the website", async ({
	context,
	extensionId,
}) => {
	const popup = await seed(context, extensionId, ["https://example.com"]);
	await entryRow(popup, "Garden").click();
	await button(popup, "Change password").click();
	const page = await detachedReview(context);
	await expect(page.getByText(/Garden · alice@example.com/)).toBeVisible();
	await expect(page.locator("main").getByRole("link", { name: "Open website" })).toHaveCount(0);
	await page.getByLabel("New password", { exact: true }).fill(replacement);
	await button(page, "Save password").click();
	await expect(page.getByRole("heading", { name: "Password saved" })).toBeVisible();
	await expect(page.getByLabel("Previous password", { exact: true })).toHaveValue(oldValue);
	await expect(page.getByLabel("New password", { exact: true })).toHaveValue(replacement);
	await expect(page.locator("main").getByRole("link", { name: "Open website" })).toBeVisible();
	await button(page, "Done").click();
	await expect(button(page, "Edit entry")).toBeVisible();
	await button(page, "Show password").click();
	await expect(page.getByText(replacement, { exact: true })).toBeVisible();
	await page.getByRole("button", { name: /Password changed/ }).click();
	await expect(button(page, "Show previous password")).toHaveCount(1);
});

test("an HTTP address in the detail and in the queue opens the edit form on that address", async ({
	context,
	extensionId,
}) => {
	const popup = await seed(context, extensionId, [
		"https://example.com",
		"http://router.test",
		"http://other.test",
	]);
	await popup.setViewportSize({ width: 500, height: 600 });
	await entryRow(popup, "Garden").click();
	const website = popup.getByRole("button", { name: /Unsecured website:.*other.test/ });
	await website.click();
	await expect(popup.getByLabel("Website URL", { exact: true }).nth(2)).toBeFocused();
	await button(popup, "Cancel").click();
	await toVaultList(popup);
	await button(popup, "Vault Health").first().click();
	await popup.getByRole("button", { name: /Unsecured websites/ }).click();
	await button(popup, "Review").click();
	const page = await detachedReview(context);
	await button(page, "Skip").click();
	await button(page, "Review address").click();
	await expect(page.getByLabel("Website URL", { exact: true }).nth(2)).toBeFocused();
});

test("back leaves an unsaved proposal without a warning or a write", async ({
	context,
	extensionId,
}) => {
	const { page, proposed } = await start(context, extensionId, []);
	await proposed.fill(replacement);
	await button(page, "Go back").first().click();
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await expect(proposed).toHaveCount(0);
	await toVaultList(page);
	await entryRow(page, "Garden").click();
	await expect(page.getByRole("button", { name: /Password changed/ })).toHaveCount(0);
});

test("a weak replacement is saved, credited as updated and still reported", async ({
	context,
	extensionId,
}) => {
	const { page, proposed } = await start(context, extensionId, ["http://router.test"]);
	await expect(page.locator("main").getByRole("link", { name: "Open website" })).toHaveCount(0);
	await button(page, "Show current password").click();
	await expect(page.getByLabel("Current password", { exact: true })).toHaveAttribute(
		"type",
		"text",
	);
	await expect(proposed).toHaveAttribute("type", "password");
	await proposed.fill(oldValue);
	await expect(button(page, "Save password")).toBeDisabled();
	await proposed.fill(replacement);
	await button(page, "Save password").click();
	// No secure website: nothing to open, only Done.
	await expect(page.getByRole("heading", { name: "Password saved" })).toBeVisible();
	await expect(page.locator("main").getByRole("link", { name: "Open website" })).toHaveCount(0);
	await button(page, "Done").click();
	await expect(page.getByRole("heading", { name: "Still to review" })).toBeVisible();
	await expect(page.getByText(/1 login still at risk/)).toBeVisible();
	await expect(page.locator("dl div").filter({ hasText: "Updated" }).locator("dd")).toHaveText("1");
	await toVaultList(page);
	await entryRow(page, "Garden").click();
	await page.getByRole("button", { name: /Password changed/ }).click();
	await expect(button(page, "Show previous password")).toHaveCount(1);
});

test("the website opens as a plain link that never fills the saved password", async ({
	context,
	extensionId,
}) => {
	const { page, proposed } = await start(context, extensionId, [
		"http://router.test",
		"https://other.test",
		"https://example.com/account",
	]);
	await page.getByLabel("Website", { exact: true }).selectOption({ index: 2 });
	await proposed.fill(replacement);
	await button(page, "Save password").click();
	await expect(page.getByRole("heading", { name: "Password saved" })).toBeVisible();
	await context.route("https://example.com/**", (route) =>
		route.fulfill({
			contentType: "text/html",
			body: `<!doctype html><form onsubmit="event.preventDefault()">
 <input type="password" autocomplete="current-password" id="cur">
 <input type="password" autocomplete="new-password" id="new">
 <button>Change password</button></form>`,
		}),
	);
	const writes = await countBackgroundMessages(context, "VAULT_CHANGED_EXTERNAL");
	const opened = context.waitForEvent("page");
	await page.locator("main").getByRole("link", { name: "Open website" }).click();
	const site = await opened;
	await expect(site).toHaveURL("https://example.com/account");
	await site.waitForTimeout(500);
	await expect(site.locator("#cur")).toHaveValue("");
	await expect(site.locator("#new")).toHaveValue("");
	expect(await writes()).toBe(0);
});

test("a login edited in another window meanwhile is saved without losing either change", async ({
	context,
	extensionId,
}) => {
	const { page, proposed } = await start(context, extensionId, ["https://example.com"]);
	await proposed.fill(replacement);
	const other = await context.newPage();
	await openPopup(other, extensionId);
	await toVaultList(other);
	await entryRow(other, "Garden").click();
	await button(other, "Edit entry").click();
	await other.getByLabel("Name", { exact: true }).fill("Renamed");
	await other.getByRole("button", { name: /Save Login/i }).click();
	await expect(button(other, "Edit entry")).toBeVisible();
	await page.bringToFront();
	await button(page, "Save password").click();
	await expect(page.getByRole("heading", { name: "Password saved" })).toBeVisible();
	await expect(page.getByLabel("New password", { exact: true })).toHaveValue(replacement);
});

test("locking before saving drops the proposal, and locking after saving keeps both passwords", async ({
	context,
	extensionId,
}) => {
	const { page, proposed } = await start(context, extensionId, ["https://example.com"]);
	await proposed.fill(replacement);
	await lock(page);
	await unlock(page);
	await expect(proposed).toHaveCount(0);
	await toVaultList(page);
	await entryRow(page, "Garden").click();
	await expect(page.getByRole("button", { name: /Password changed/ })).toHaveCount(0);
	await button(page, "Change password").click();
	const next = page.getByLabel("New password", { exact: true });
	await expect.poll(async () => !!(await next.inputValue())).toBe(true);
	await next.fill(replacement);
	await button(page, "Save password").click();
	await expect(page.getByRole("heading", { name: "Password saved" })).toBeVisible();
	await autoLock(context, page);
	await unlock(page);
	await toVaultList(page);
	await entryRow(page, "Garden").click();
	await page.getByRole("button", { name: /Password changed/ }).click();
	await expect(button(page, "Show previous password")).toHaveCount(1);
});
