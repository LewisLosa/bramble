import type { Frame, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { createVault, entryRow, lock, openPopup, unlock, waitOutPickerClickGuard } from "./helpers";

// Custom field types end to end (docs/custom-fields.md): a Login ID, pasted recovery codes and a
// Link, reordered from the keyboard, then a code marked used and the Login ID filled on a page.

const LOGIN_PAGE = `<!doctype html><html><head><title>login</title></head><body>
	<form>
		<input id="user" name="username" type="text" autocomplete="username" />
		<input id="pass" name="password" type="password" autocomplete="current-password" />
		<button type="submit">Sign in</button>
	</form>
</body></html>`;

const pickerFrame = (page: Page): Frame | undefined =>
	page.frames().find((f) => f.url().includes("autofill-ui.html"));

async function addField(popup: Page, name: string, type: string): Promise<number> {
	await popup.getByRole("button", { name: /Add field/i }).click();
	const index = (await popup.getByLabel("Field name", { exact: true }).count()) - 1;
	await popup.getByLabel("Field name", { exact: true }).nth(index).fill(name);
	await popup.getByLabel("Type", { exact: true }).nth(index).selectOption(type);
	return index;
}

test("a login's Login ID, recovery codes and link, from the form to the page", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);

	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup.getByRole("button", { name: /Add a new login/i }).click();
	await popup.getByLabel("Name", { exact: true }).fill("Example");
	await popup.getByRole("button", { name: /Add URL/i }).click();
	await popup.getByLabel("Website URL", { exact: true }).fill("https://example.com");
	await popup.getByLabel("Username or email", { exact: true }).fill("albert");
	await popup.getByLabel("Password", { exact: true }).fill("s3cr3t-pw-01");

	await addField(popup, "Private mail", "login-id");
	await popup.getByLabel("Value", { exact: true }).last().fill("a@example.org");
	await expect(popup.getByText("Fills the username box instead of albert")).toBeVisible();

	await addField(popup, "Backup codes", "codes");
	await popup
		.getByLabel("Paste your codes", { exact: true })
		.fill("Your backup codes\n1. 8471 2290\n2. 3306 5918\n3. 6620 1475");
	await expect(popup.getByText("3 codes found")).toBeVisible();
	await expect(popup.getByText("Your backup codes", { exact: true })).toBeVisible();

	await addField(popup, "Site", "link");
	await popup.getByLabel("Value", { exact: true }).last().fill("aeinstein@example.org");
	await expect(popup.getByText("mailto:aeinstein@example.org")).toBeVisible();

	// Site to the top, from the keyboard.
	const handle = () => popup.getByRole("button", { name: "Move Site" });
	await handle().focus();
	await popup.keyboard.press("Space");
	await popup.keyboard.press("ArrowUp");
	await expect(handle()).toBeFocused();
	await popup.keyboard.press("ArrowUp");
	await popup.keyboard.press("Space");
	await expect(popup.getByLabel("Field name", { exact: true }).first()).toHaveValue("Site");

	// Private mail below Backup codes, by dragging its handle a little way into that tall field:
	// the codes slide up out of the way before the drop.
	const grip = popup.getByRole("button", { name: "Move Private mail" });
	await grip.scrollIntoViewIfNeeded();
	const sortRows = popup.locator("[data-sort-row]");
	const from = (await grip.boundingBox())!;
	const dragged = (await sortRows.nth(1).boundingBox())!;
	const codesRow = (await sortRows.nth(2).boundingBox())!;
	expect(codesRow.height).toBeGreaterThan(dragged.height * 1.5);
	const into = codesRow.y - (dragged.y + dragged.height) + 40;
	await popup.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
	await popup.mouse.down();
	await popup.mouse.move(from.x + from.width / 2, from.y + from.height / 2 + into, { steps: 8 });
	await expect
		.poll(async () => (await sortRows.nth(2).boundingBox())!.y)
		.toBeLessThan(codesRow.y - dragged.height / 2);
	await popup.mouse.up();
	const names = popup.getByLabel("Field name", { exact: true });
	await expect(names.nth(1)).toHaveValue("Backup codes");
	await expect(names.nth(2)).toHaveValue("Private mail");

	await popup.getByRole("button", { name: /Save Login/i }).click();
	await entryRow(popup, "Example").click();

	// The details, in the order set.
	const labels = popup.locator("main p.text-xs");
	await expect(labels.filter({ hasText: /^(Site|Private mail|Backup codes)/ })).toHaveText([
		"Site",
		/^Backup codes\s*3 of 3 left$/,
		/^Private mail\s*Login ID$/,
	]);
	await expect(popup.getByRole("link", { name: "aeinstein@example.org" })).toHaveAttribute(
		"href",
		"mailto:aeinstein@example.org",
	);

	// Copy next copies without marking; Mark used saves straight away.
	await popup.getByRole("button", { name: "Copy next" }).click();
	await expect(popup.getByText("Copied code 1")).toBeVisible();
	await popup.getByRole("button", { name: "Mark used" }).click();
	await expect(popup.getByText("2 of 3 left")).toBeVisible();
	// Saved, not just shown: it survives a lock.
	await lock(popup);
	await unlock(popup);
	await entryRow(popup, "Example").click();
	await expect(popup.getByText("2 of 3 left")).toBeVisible();

	// The page's username box gets the Login ID.
	await context.route(/example\.com/, (route) =>
		route.request().resourceType() === "document"
			? route.fulfill({ body: LOGIN_PAGE, headers: { "content-type": "text/html" } })
			: route.fulfill({ status: 200, body: "" }),
	);
	const page = await context.newPage();
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await expect.poll(() => pickerFrame(page) !== undefined, { timeout: 20_000 }).toBe(true);
	const frame = pickerFrame(page)!;
	await expect(frame.locator("[data-entry-id]")).toContainText("a@example.org");
	await waitOutPickerClickGuard(page);
	await frame.locator("[data-entry-id]").click();
	await expect(page.locator("#user")).toHaveValue("a@example.org");
	await expect(page.locator("#pass")).toHaveValue("s3cr3t-pw-01");
});
