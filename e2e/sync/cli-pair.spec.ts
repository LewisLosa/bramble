import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import { popupUrl } from "../extension/helpers";
import { agentSocket, CLI, type Cli, cliRunner, inviteOverAgent, sasDigits } from "./cli-helpers";
import {
	addLogin,
	test as base,
	createVault,
	EDIT_WITHIN_MS,
	enterCode,
	expect,
	expectPaired,
	gotoSync,
	inviteShort,
	type Peer,
	PW,
	RELAY_URL,
	useLocalRelay,
} from "./fixtures";

// The command-line app (docs/cli.md) and the browser extension in one vault, each pairing the
// other in, over the local relay. The CLI has no WebRTC, so everything between them goes through
// the relay, as with Firefox. The CLI keeps a folder of its own, which never touches a keychain.

/** How long the agent stays once its vaults lock: short, so each test ends with none running. */
const AGENT_EXIT_SECONDS = 2;

const test = base.extend<{ cli: Cli & { dataDir: string } }>({
	// biome-ignore lint/correctness/noEmptyPattern: Playwright requires the fixtures destructuring param.
	cli: async ({}, use) => {
		if (!existsSync(CLI)) throw new Error(`no CLI build at ${CLI}: run cargo build in its folder`);
		const dataDir = mkdtempSync(path.join(tmpdir(), "bramble-e2e-cli-"));
		const env: NodeJS.ProcessEnv = {
			...process.env,
			BRAMBLE_CLI_HOME: dataDir,
			BRAMBLE_CLI_EXIT_AFTER_SECONDS: String(AGENT_EXIT_SECONDS),
		};
		const cli = cliRunner(env, PW);
		await use({ ...cli, dataDir });
		cli.stopRunning();
		cli.run(["lock"]);
		// Gone with its socket, so nothing writes into the folder once it's deleted: within two
		// seconds of a command's terminal closing, and AGENT_EXIT_SECONDS after that.
		await expect
			.poll(() => existsSync(agentSocket(dataDir)), { timeout: (AGENT_EXIT_SECONDS + 10) * 1000 })
			.toBe(false);
		rmSync(dataDir, { recursive: true, force: true });
	},
});

/** The symbols' digits a pairing screen shows. */
async function shownDigits(page: Page): Promise<string> {
	const digits = page.locator(".font-mono.tabular-nums");
	await expect(digits).toHaveText(/^\d{4} \d{4} \d{4}$/, { timeout: 90_000 });
	return (await digits.textContent()) ?? "";
}

/** The extension's detached popup on its vault list. */
async function openPopup(ext: Pick<Peer, "context"> & { extensionId: string }): Promise<Page> {
	const popup = await ext.context.newPage();
	await popup.goto(`${popupUrl(ext.extensionId)}?detached=1`);
	await expect(popup.getByRole("button", { name: /Add New/i })).toBeVisible();
	return popup;
}

test("the CLI joins the extension's vault by its short code, and edits cross both ways", async ({
	ext,
	cli,
}) => {
	await createVault(ext.page);
	const popup = await openPopup(ext);
	await ext.page.goto(popupUrl(ext.extensionId));
	await gotoSync(ext.page);
	await useLocalRelay(ext.page);
	const short = await inviteShort(ext.page);

	let said = "";
	const joined = cli.runAside(["pair", short, "--device-name", "Build server"], (text) => {
		said = text;
	});
	await expect(ext.page.getByText(/Is this your device\?/i)).toBeVisible({ timeout: 90_000 });
	const digits = await shownDigits(ext.page);
	await expect.poll(() => sasDigits(said)).toBe(digits);
	await ext.page.getByRole("button", { name: /They match, approve/i }).click();
	const result = await joined;
	expect(result.json.success, JSON.stringify(result.json)).toBe(true);
	await expectPaired(ext.page, 2);
	await expect(ext.page.getByRole("button", { name: "Options for Build server" })).toBeVisible();

	const fromExtension = `From the extension ${Date.now().toString(36)}`;
	await addLogin(popup, fromExtension);
	await expect
		.poll(() => cli.run(["get", fromExtension, "--password"]).json.value, {
			timeout: EDIT_WITHIN_MS,
		})
		.toBe("hunter2-c0rrect-h0rse");

	const fromCli = `From the CLI ${Date.now().toString(36)}`;
	cli.ok(["add", "login", fromCli, "--username", "cli@example.com", "--password", "cli-pw"]);
	await expect(popup.getByText(fromCli)).toBeVisible({ timeout: EDIT_WITHIN_MS });
});

test("the extension joins the CLI's vault by the code it shows, once the symbols match", async ({
	ext,
	cli,
}) => {
	cli.ok(["init", "--name", "Server"]);
	cli.ok(["add", "login", "Made in the CLI", "--username", "ops@example.com", "--password", "pw"]);
	await ext.page.getByRole("button", { name: /Join a device/i }).click();

	const compared: { cli?: string; extension?: string } = {};
	const paired = await inviteOverAgent(
		cli,
		cli.dataDir,
		{ relay: RELAY_URL, password: PW },
		async (code) => {
			expect(code, "the short code must name the local relay").toContain(new URL(RELAY_URL).host);
			await enterCode(ext.page, code);
		},
		async (said) => {
			compared.cli = sasDigits(said);
			compared.extension = await shownDigits(ext.page);
			return compared.cli === compared.extension;
		},
	);
	expect(compared.cli).toBeDefined();
	expect(compared.cli).toBe(compared.extension);
	expect(paired.added).toEqual(expect.any(String));
	await expect(ext.page.getByRole("heading", { name: "Vault unlocked" })).toBeVisible({
		timeout: 90_000,
	});

	const popup = await openPopup(ext);
	await expect(popup.getByText("Made in the CLI")).toBeVisible();
	expect(cli.ok(["devices"]).devices).toHaveLength(2);
	const fromExtension = `From the extension ${Date.now().toString(36)}`;
	await addLogin(popup, fromExtension);
	await expect
		.poll(() => cli.run(["get", fromExtension, "--password"]).json.value, {
			timeout: EDIT_WITHIN_MS,
		})
		.toBe("hunter2-c0rrect-h0rse");
});
