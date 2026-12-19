import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DESKTOP_PW, type Desktop, desk, expect, RELAY_URL, test } from "./fixtures";
import { desktopAddLogin, desktopEntryText, desktopSyncRows } from "./steps";

// The command-line app in the desktop app's folder, against the real desktop app (docs/cli.md,
// "Sharing the desktop app's vaults"). There the CLI is the app's own device, with the app's keys,
// and the two never sync at once: the app has the folder's sync lease while it is unlocked, and the
// CLI while the app is locked. A second CLI, in a folder of its own, is the other device. The mailbox
// is the real server (services/mailbox), on a port of its own.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = path.join(ROOT, "clients/cli/src-rust/target/debug/bramble");

// An app of its own: this one ends up in a sync group, with its keys changed.
test.use({ ownApp: true });

interface Run {
	code: number;
	json: Record<string, unknown>;
}

/** The CLI with --json, as the desktop app's own device or as the laptop. */
function cliIn(home: string, ownFolder?: string) {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		HOME: home,
		CFFIXED_USER_HOME: home,
		BRAMBLE_CLI_EXIT_AFTER_SECONDS: "2",
	};
	delete env.BRAMBLE_CLI_HOME;
	if (ownFolder) env.BRAMBLE_CLI_HOME = ownFolder;
	// One vault, the app's, so one master password on both devices.
	const run = (args: string[], input = ""): Run => {
		const out = spawnSync(CLI, [...args, "--json", "--master-password", DESKTOP_PW], {
			env,
			input,
			encoding: "utf8",
			timeout: 60_000,
		});
		const json = JSON.parse(out.stdout.trim() || "{}") as Record<string, unknown>;
		return { code: out.status ?? -1, json };
	};
	/** `run` without holding up this process: for a command that waits on another one here. */
	const runAside = (args: string[]): Promise<Run> =>
		new Promise((resolve, reject) => {
			const child = spawn(CLI, [...args, "--json", "--master-password", DESKTOP_PW], {
				env,
				stdio: ["ignore", "pipe", "ignore"],
			});
			let stdout = "";
			child.stdout.on("data", (chunk) => {
				stdout += chunk.toString("utf8");
			});
			child.on("error", reject);
			child.on("exit", (code) =>
				resolve({ code: code ?? -1, json: JSON.parse(stdout.trim() || "{}") }),
			);
		});
	return {
		env,
		run,
		runAside,
		ok(args: string[], input = ""): Record<string, unknown> {
			const r = run(args, input);
			if (r.code !== 0 || r.json.success !== true) {
				throw new Error(`bramble ${args.join(" ")}: ${JSON.stringify(r.json)}`);
			}
			return r.json;
		},
		/** The data dir's agent socket. */
		socket: (dataDir: string) => path.join(dataDir, "cli/agent.sock"),
	};
}

/** `pair --invite` from the desktop's folder, spoken to its agent as a terminal does, while the
 * laptop joins by the code it shows and this side approves. */
async function invite(
	desktopCli: ReturnType<typeof cliIn>,
	dataDir: string,
	join: (code: string) => Promise<Run>,
): Promise<{ added: unknown; joined: Run }> {
	desktopCli.ok(["status"]); // the agent, up
	const sock = createConnection(desktopCli.socket(dataDir));
	sock.write(
		`${JSON.stringify({
			type: "request",
			command: "pair",
			args: { invite: true, relay: RELAY_URL },
			interactive: true,
			password: DESKTOP_PW,
		})}\n`,
	);
	let buffer = "";
	let joining: Promise<Run> | null = null;
	const done = await new Promise<Record<string, unknown>>((resolve, reject) => {
		sock.on("error", reject);
		sock.on("data", (chunk) => {
			buffer += chunk.toString("utf8");
			for (let at = buffer.indexOf("\n"); at !== -1; at = buffer.indexOf("\n")) {
				const message = JSON.parse(buffer.slice(0, at)) as Record<string, string>;
				buffer = buffer.slice(at + 1);
				if (message.type === "say" && !joining) {
					const code = message.line
						.split("\n")
						.map((l) => l.trim())
						.find((l) => /^\d{4}-\d{4}-\d{4}-\d{4}/.test(l));
					if (code) joining = join(code);
				} else if (message.type === "ask") {
					sock.write(`${JSON.stringify({ type: "answer", answer: "y" })}\n`);
				} else if (message.type === "done" || message.type === "error") {
					resolve(message);
				}
			}
		});
	});
	sock.end();
	if (done.type !== "done") throw new Error(`the invite failed: ${JSON.stringify(done)}`);
	if (!joining) throw new Error("the invite showed no code");
	return { added: (done.data as { added?: unknown } | undefined)?.added, joined: await joining };
}

function freePort(): Promise<number> {
	return new Promise((resolve) => {
		const server = createServer();
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			server.close(() => resolve(port));
		});
	});
}

/** The real mailbox server, as a self-hoster runs it, on a fresh data folder. */
async function startMailbox(): Promise<{ url: string; stop(): void }> {
	const port = await freePort();
	const data = mkdtempSync(path.join(tmpdir(), "bramble-cli-mailbox-"));
	const child: ChildProcess = spawn("node", [path.join(ROOT, "services/mailbox/src/node/bin.ts")], {
		env: { ...process.env, PORT: String(port), DATA_DIR: data },
		stdio: "ignore",
	});
	const url = `http://localhost:${port}`;
	await expect
		.poll(
			() =>
				fetch(`${url}/health`).then(
					(r) => r.ok,
					() => false,
				),
			{ timeout: 20_000 },
		)
		.toBe(true);
	return {
		url,
		stop() {
			child.kill();
			rmSync(data, { recursive: true, force: true });
		},
	};
}

/**
 * The app's sync keys, made readable by the CLI. macOS keeps a keychain item for the program that
 * made it, so the CLI reading the app's keys would ask for the keychain's password, which no test
 * can answer; a real install asks once (docs/cli.md, "Sharing the desktop app's vaults"). So the app
 * drops its own, new ones made with the apps' own crypto go in readable by any program
 * (`security add-generic-password -A`), and the app starts again, forgetting the ones it held.
 * Before any group: nothing else knows the old ones.
 */
async function shareTheAppsKeys(desktop: Desktop): Promise<void> {
	await desk(`
		for (const key of ["sync.deviceKeypair", "sync.signingKey"]) {
			await window.__TAURI_INTERNALS__.invoke("secure_delete", { key });
		}
	`);
	const wasm = path.join(ROOT, "clients/extension/public/wasm");
	const mod = await import(pathToFileURL(path.join(wasm, "vault_crypto.js")).href);
	await mod.default({ module_or_path: readFileSync(path.join(wasm, "vault_crypto_bg.wasm")) });
	const keys = {
		"sync.deviceKeypair": mod.handshake_generate_keypair(),
		"sync.signingKey": mod.roster_sig_generate_key(),
	};
	const env = { ...process.env, HOME: desktop.home, CFFIXED_USER_HOME: desktop.home };
	const keychain = path.join(desktop.home, "Library/Keychains/scratch.keychain-db");
	for (const [account, value] of Object.entries(keys)) {
		const args = ["-A", "-s", "app.bramble.desktop", "-a", account, "-w", JSON.stringify(value)];
		execFileSync("security", ["add-generic-password", ...args, keychain], { env, stdio: "pipe" });
	}
	await desktop.restart();
}

async function desktopLock(): Promise<void> {
	await desk(`
		await front();
		await click(/^Lock vault$/);
		await waitFor(() => find(/^Unlock Vault$/));
	`);
}

/** Unlock from the unlock screen. The debug build's key derivation can outlast one bridge call
 * (30 s) under load, so the wait for the vault is the test's, in short calls. */
async function desktopUnlock(): Promise<void> {
	await desk(`
		await front();
		await fillPasswords(${JSON.stringify(DESKTOP_PW)});
		await click(/^Unlock Vault$/);
	`);
	const end = Date.now() + 120_000;
	while (!(await desk<boolean>("return !!find(/^Add New$/);"))) {
		if (Date.now() > end) {
			// A 504 here is the app itself not answering: its main thread held, by a keychain read
			// waiting on a prompt, say. See desktop-app.log beside the results.
			const shown = await desk<string>("return text().slice(0, 600);").catch(String);
			throw new Error(`the vault didn't open after unlocking; the window shows: ${shown}`);
		}
		await new Promise((r) => setTimeout(r, 1000));
	}
}

/** A mailbox round in the desktop app, as its Mailbox card's "Sync now" runs one. */
async function desktopMailboxRound(): Promise<string> {
	return desk<string>(`
		const { mailboxDriver } = await import("/src/sync/mailbox.ts");
		return await mailboxDriver.syncNow();
	`);
}

test("the CLI in the desktop app's folder is the app's device, and the two take turns", async ({
	desktop,
}) => {
	test.setTimeout(420_000);
	if (!existsSync(CLI)) throw new Error(`no CLI build at ${CLI}: run cargo build in its folder`);
	const dataDir = path.join(desktop.home, "Library/Application Support/app.bramble.desktop");
	const here = cliIn(desktop.home);
	const laptopFolder = path.join(desktop.home, "laptop");
	const laptop = cliIn(desktop.home, laptopFolder);
	const mailbox = await startMailbox();
	await shareTheAppsKeys(desktop);
	try {
		// The CLI finds the app's vault in the app's own folder.
		const vaults = here.ok(["vaults"]).vaults as unknown[];
		expect(vaults).toHaveLength(1);

		// While the app is unlocked it syncs, so the CLI doesn't.
		await desktopUnlock();
		const refused = here.run(["pair", "--invite", "--relay", RELAY_URL]);
		expect(String(refused.json.error)).toContain("Lock it there");

		// The app locked: the CLI pairs the laptop into the app's vault, as the app's device.
		await desktopLock();
		const paired = await invite(here, dataDir, (code) =>
			laptop.runAside(["pair", code, "--device-name", "Laptop", "--name", "Work"]),
		);
		expect(paired.added).toBe("Laptop");
		expect(paired.joined.json.success).toBe(true);
		const devices = here.ok(["devices"]).devices as { name: string; thisDevice: boolean }[];
		expect(devices.find((d) => d.thisDevice)?.name).toBe("Mac desktop");
		expect(devices.map((d) => d.name)).toContain("Laptop");

		// And syncs: an entry made here reaches the laptop; the mailbox is set up for the group.
		here.ok(["add", "login", "From the CLI", "--password", "cli-pw"]);
		await expect
			.poll(() => laptop.run(["get", "From the CLI", "--password"]).json.value, { timeout: 60_000 })
			.toBe("cli-pw");
		const set = here.ok(["mailbox", "server", mailbox.url]);
		expect(set.status).toBe("synced");
		await expect
			.poll(() => laptop.run(["mailbox"]).json.status, { timeout: 60_000 })
			.toBe("synced");

		// The app unlocks: it wants to sync, the CLI hands it the lease, and the app syncs with the
		// laptop as the same device, with the keys the CLI used.
		await desktopUnlock();
		await expect
			.poll(() => String(here.run(["sync", "--now"]).json.error), { timeout: 30_000 })
			.toContain("Lock it there");
		laptop.ok(["add", "login", "From the laptop", "--password", "laptop-pw"]);
		await expect
			.poll(() => desktopEntryText("From the laptop"), { timeout: 60_000 })
			.toContain("From the laptop");
		expect((await desktopSyncRows()).devices).toBe(1);
		await desk("await click(/^Go to vault$/);");
		// And it carries on with the device's mailbox, where the CLI left it.
		expect(await desktopMailboxRound()).toBe("synced");

		// Through the mailbox, with nobody online together: the app posts as the device...
		laptop.ok(["lock"]);
		await desktopAddLogin("Desk via mailbox", { password: "desk-mb-pw" });
		expect(await desktopMailboxRound()).toBe("synced");
		await desktopLock();
		here.ok(["lock"]);
		await expect
			.poll(() => laptop.run(["get", "Desk via mailbox", "--password"]).json.value, {
				timeout: 60_000,
			})
			.toBe("desk-mb-pw");
		// ...and the CLI, while the app stays locked, takes what the laptop posted.
		laptop.ok(["add", "login", "Laptop via mailbox", "--password", "lap-mb-pw"]);
		expect(laptop.ok(["sync", "--now"]).mailbox).toBe("synced");
		laptop.ok(["lock"]);
		await expect
			.poll(() => here.run(["get", "Laptop via mailbox", "--password"]).json.value, {
				timeout: 60_000,
			})
			.toBe("lap-mb-pw");
	} finally {
		here.run(["lock"]);
		laptop.run(["lock"]);
		mailbox.stop();
	}
});
