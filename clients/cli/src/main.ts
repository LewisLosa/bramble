// The TypeScript half of `bramble`, run by QuickJS inside the Rust binary. The web layer comes
// first, so it exists before any core module's top-level code runs. See docs/cli.md.

import "./web/globals";
import { cliCrypto } from "./adapters/crypto";
import { cliStorage } from "./adapters/storage";
import { runCommand } from "./commands";
import { selftest } from "./selftest";
import { VaultSession } from "./session/session";
import { terminalUi } from "./ui";

/** One request from the Rust half (src-rust/src/protocol.rs). */
interface Request {
	command: string;
	args?: unknown;
	/** Whether the client has a terminal to answer questions on. */
	interactive?: boolean;
	/** `--vault`. */
	vault?: string | null;
	/** `--master-password`, from the flag, standard input or the environment. */
	password?: string | null;
}

/** The agent's one session: one open vault at a time, its key in Rust. */
const session = new VaultSession(cliStorage, cliCrypto);

/**
 * Resolves to `{ data, text, unlocked }`, or `{ error, unlocked }` when the command failed: the agent
 * follows `unlocked` either way, since a command can fail after it unlocked the vault.
 */
async function handle(requestJson: string): Promise<string> {
	const request = JSON.parse(requestJson) as Request;
	try {
		if (request.command === "selftest") {
			const report = await selftest();
			return JSON.stringify({ data: report, text: "ok", unlocked: false });
		}
		const result = await runCommand(request.command, request.args, {
			session,
			storage: cliStorage,
			ui: terminalUi(request.interactive === true),
			// Null and absent both mean "not given".
			vault: request.vault ?? undefined,
			password: request.password ?? undefined,
		});
		return JSON.stringify({ ...result, unlocked: session.open !== undefined });
	} catch (e) {
		const error = e instanceof Error ? e.message : String(e);
		return JSON.stringify({ error, unlocked: session.open !== undefined });
	}
}

(globalThis as { __brambleHandle?: typeof handle }).__brambleHandle = handle;
