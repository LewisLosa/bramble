import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { createVault, NOT_IN_A_BREACH, openPopup, savedToList, toVaultList } from "./helpers";

// #294: the Overview's Strong counted every login that wasn't breached or reused, test / letr0237
// included. And a
// Reused badge gave no way to find the login it was about: search doesn't match passwords.

const SHARED = "Vb2Tn-9wRx-4z8Kq-Lm7P";
const UNIQUE = "Zx9-mQ2-vLp7-wK4-tR8";

async function addLogin(popup: Page, name: string, password: string) {
	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup
		.getByRole("button", { name: /^Login/ })
		.first()
		.click();
	await popup.getByLabel(/^Name$/).fill(name);
	await popup
		.getByLabel(/^Password$/)
		.first()
		.fill(password);
	await popup.getByRole("button", { name: /Save Login/i }).click();
	await savedToList(popup);
	await expect(popup.getByText(name, { exact: true })).toBeVisible();
}

test("the status bar counts weak passwords at risk, and a shared one lists its logins", async ({
	context,
	extensionId,
}) => {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await addLogin(popup, "Forum", SHARED);
	await addLogin(popup, "Game", SHARED);
	await addLogin(popup, "Test Site", "letr0237");
	await addLogin(popup, "Mail", UNIQUE);

	await expect(popup.getByRole("button", { name: /at risk/ })).toHaveText("3 at risk");
	await expect(popup.getByText("Reused", { exact: true })).toHaveCount(2);
	await expect(popup.getByText("Weak", { exact: true })).toHaveCount(1);

	// From the login: the line under the password lists the others.
	await popup.getByText("Forum", { exact: true }).click();
	await popup.getByRole("button", { name: "Another login uses this password" }).click();
	await expect(popup.getByText("Same password (2)")).toBeVisible();
	await expect(popup.getByText("Game", { exact: true })).toBeVisible();
	await expect(popup.getByText("Mail", { exact: true })).toHaveCount(0);
	await popup.getByRole("button", { name: "Show all items" }).click();
	await expect(popup.getByText("4 items", { exact: true })).toBeVisible();

	// From the list: the row's menu does the same.
	const game = popup.locator("[data-entry-row]").filter({ hasText: "Game" });
	await game.hover();
	await game.getByRole("button", { name: "More options" }).click();
	await popup.getByRole("button", { name: "Show same password" }).click();
	await expect(popup.getByText("Same password (2)")).toBeVisible();
	await expect(popup.getByText("Test Site", { exact: true })).toHaveCount(0);
});

test("a collapsed reuse group reveals acceptance on hover or keyboard focus and keeps it visible on touch", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await addLogin(popup, "Forum", SHARED);
	await addLogin(popup, "Game", SHARED);
	await popup.getByRole("button", { name: "Vault Health", pressed: false }).click();
	await popup.getByRole("button", { name: /Reused passwords/ }).click();

	const group = popup.getByRole("button", { name: /2 logins share a password/ });
	const accept = popup.getByRole("button", { name: /Accept group risk/ });
	const review = popup.getByRole("button", { name: "Review", exact: true });
	// Playwright considers fully transparent controls visible. Check the whole ancestor chain.
	const visible = () =>
		accept.evaluate((el) => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
	await review.hover();
	await review.focus();
	await expect(group).toHaveAttribute("aria-expanded", "true");
	await expect.poll(visible).toBe(true);
	await group.click();
	await review.hover();
	await review.focus();
	await expect(group).toHaveAttribute("aria-expanded", "false");
	await expect.poll(visible).toBe(false);
	await group.hover();
	await expect.poll(visible).toBe(true);
	await review.hover();
	await expect.poll(visible).toBe(false);
	await group.press("Tab");
	await expect(accept).toBeFocused();
	await expect.poll(visible).toBe(true);
	await review.focus();
	await expect.poll(visible).toBe(false);

	const cdp = await context.newCDPSession(popup);
	await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
	await expect.poll(visible).toBe(true);
	await accept.click();
	await expect(popup.getByRole("dialog")).toContainText("Accept reuse for this group?");
});

test("a breach check the service refuses says so, and Try again gets through", async ({
	context,
	extensionId,
}) => {
	let refuse = true;
	await context.route("https://api.pwnedpasswords.com/range/*", (route) => {
		const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
		if (route.request().method() === "OPTIONS")
			return route.fulfill({ status: 204, headers: cors });
		return refuse
			? route.fulfill({ status: 429, headers: cors, body: "Too many requests" })
			: route.fulfill({
					status: 200,
					headers: cors,
					contentType: "text/plain",
					body: NOT_IN_A_BREACH,
				});
	});

	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await addLogin(popup, "Mail", UNIQUE);
	await popup.getByRole("button", { name: "Settings" }).click();
	await popup.getByRole("button", { name: "General", exact: true }).click();
	await popup.getByRole("button", { name: "Toggle breach checks" }).click();
	await popup.getByRole("button", { name: "Go back" }).click();

	await popup.getByText("Mail", { exact: true }).click();
	await expect(popup.getByText("Couldn't check for breaches")).toBeVisible();
	refuse = false;
	await popup.getByRole("button", { name: "Try again" }).click();
	await expect(popup.getByText("Checked for breaches just now")).toBeVisible();
	await toVaultList(popup);
	await popup.getByRole("button", { name: "Vault Health", pressed: false }).click();
	await expect(popup.getByRole("status").filter({ hasText: "1 of 1 checked" })).toBeVisible();
	await expect(popup.getByText(/Last breach check .+/)).toBeVisible();
});

// #314: a password the owner can't change (a PIN a site requires) stays at risk forever, so the
// count stops meaning anything. Accept risk takes it out, for that password only.
test("Accept risk takes a login out of at risk until its password changes", async ({
	context,
	extensionId,
}) => {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await addLogin(popup, "Door code", "letr0237");
	await addLogin(popup, "Mail", UNIQUE);
	const atRisk = popup.getByRole("button", { name: /at risk/ });
	await expect(atRisk).toHaveText("1 at risk");
	// The status bar counts items and logins at risk in one render, so with "2 items" on screen a
	// missing "at risk" means none, not a list that isn't drawn.
	const listShown = popup.getByText("2 items", { exact: true });
	const back = popup.getByRole("button", { name: "Go back" });
	const doorCode = popup.getByText("Door code", { exact: true });

	await doorCode.click();
	await popup.getByRole("button", { name: "Accept risk" }).click();
	await expect(popup.getByText("Weak password (risk accepted)", { exact: true })).toBeVisible();
	await back.click();
	await expect(listShown).toBeVisible();
	await expect(atRisk).toHaveCount(0);
	await expect(popup.getByText("Weak", { exact: true })).toHaveCount(0);

	await doorCode.click();
	await popup.getByRole("button", { name: "Warn me again" }).click();
	await expect(popup.getByRole("button", { name: "Accept risk" })).toBeVisible();
	await back.click();
	await expect(atRisk).toHaveText("1 at risk");
	await expect(popup.getByText("Weak", { exact: true })).toHaveCount(1);

	// A new password is a new decision.
	await doorCode.click();
	await popup.getByRole("button", { name: "Accept risk" }).click();
	await expect(popup.getByText("Weak password (risk accepted)", { exact: true })).toBeVisible();
	await popup.getByRole("button", { name: "Edit entry" }).click();
	await popup
		.getByLabel(/^Password$/)
		.first()
		.fill("letr0238");
	await popup.getByRole("button", { name: /Save Login/i }).click();
	await expect(popup.getByRole("button", { name: "Accept risk" })).toBeVisible();
	await back.click();
	await expect(atRisk).toHaveText("1 at risk");
});

test("Accept risk on a selection accepts every login in it with a warning", async ({
	context,
	extensionId,
}) => {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await addLogin(popup, "Forum", SHARED);
	await addLogin(popup, "Game", SHARED);
	await addLogin(popup, "Door code", "letr0237");
	await addLogin(popup, "Mail", UNIQUE);
	await expect(popup.getByRole("button", { name: /at risk/ })).toHaveText("3 at risk");

	await popup.getByRole("button", { name: "Select items" }).click();
	await popup.getByRole("button", { name: "Select all" }).click();
	await popup.getByRole("button", { name: "Actions" }).click();
	await popup.getByRole("menuitem", { name: "Accept risk" }).click();
	const modal = popup.getByRole("dialog");
	await expect(modal.getByText("Accept risk for 3 logins?")).toBeVisible();
	await modal.getByRole("button", { name: "Accept risk" }).click();
	await expect(modal).toHaveCount(0);
	await popup.getByRole("button", { name: "Done selecting" }).click();

	await expect(popup.getByText("4 items", { exact: true })).toBeVisible();
	await expect(popup.getByRole("button", { name: /at risk/ })).toHaveCount(0);
	await expect(popup.getByText("Reused", { exact: true })).toHaveCount(0);
	await popup.getByText("Game", { exact: true }).click();
	await expect(
		popup.getByRole("button", { name: "Another login uses this password (risk accepted)" }),
	).toBeVisible();
});
