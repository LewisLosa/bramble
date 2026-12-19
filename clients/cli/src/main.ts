// The TypeScript half of `bramble`, run by QuickJS inside the Rust binary. The web layer comes
// first, so it exists before any core module's top-level code runs. See docs/cli.md.

import "./web/globals";
import { setProcessWriteLock } from "@core/vault/write-lock";
import { cliCrypto } from "./adapters/crypto";
import { cliStorage } from "./adapters/storage";
import { runCommand } from "./commands";
import { invoke } from "./host";
import { errorText, i18nFor } from "./i18n";
import { selftest } from "./selftest";
import { VaultSession } from "./session/session";
import { createCliSync } from "./sync/host";
import { terminalUi } from "./ui";

/** One request from the Rust half (src-rust/src/protocol.rs). */
interface Request {
	command: string;
	args?: unknown;
	/** Whether the client has a terminal to answer questions on. */
	interactive?: boolean;
	/** A missing argument may be picked from a list (a terminal, and not `--json`). */
	pickers?: boolean;
	/** `--vault`. */
	vault?: string | null;
	/** `--master-password`, from the flag, standard input or the environment. */
	password?: string | null;
	/** The terminal's language ("de-DE"), from its environment; empty for English. */
	locale?: string;
}

/** The agent's one session: one open vault at a time, its key in Rust. */
const session = new VaultSession(cliStorage, cliCrypto);

const where = () =>
	invoke<{
		dataDir: string;
		sharedWithDesktop: boolean;
		os: string;
		/** A debug build's stand-in for the hosted mailbox, for tests; never in a release. */
		testHostedMailbox: string | null;
	}>("storage_where");

/** The folder in use doesn't change while the agent runs. */
let folderInUse: ReturnType<typeof where> | null = null;
const folder = () => {
	folderInUse ??= where();
	return folderInUse;
};

/** Sync and the mailbox, while a vault is unlocked: in the desktop app's folder, while the app
 * isn't syncing it (docs/cli.md, "Sharing the desktop app's vaults"). */
const sync = createCliSync({ storage: cliStorage, session, folder });
sync.start();

// The desktop app may share these vault files: core's write lock also takes the one across
// processes, for the whole read-merge-write. See docs/cli.md, "Sharing the desktop app's vaults".
setProcessWriteLock({
	acquire: async () => {
		const token = await invoke<number>("storage_hold_writes");
		return async () => {
			await invoke<null>("storage_release_writes", { token });
		};
	},
});

/**
 * Resolves to `{ data, text, unlocked }`, or `{ error, unlocked }` when the command failed: the agent
 * follows `unlocked` either way, since a command can fail after it unlocked the vault.
 */
async function handle(requestJson: string): Promise<string> {
	const request = JSON.parse(requestJson) as Request;
	const i18n = i18nFor(request.locale);
	try {
		if (request.command === "selftest") {
			const report = await selftest();
			return JSON.stringify({ data: report, text: "ok", unlocked: false });
		}
		const result = await runCommand(request.command, request.args, {
			session,
			storage: cliStorage,
			ui: terminalUi(i18n, request.interactive === true, request.pickers === true),
			i18n,
			// Null and absent both mean "not given".
			vault: request.vault ?? undefined,
			password: request.password ?? undefined,
			changedElsewhere: () => invoke<boolean>("storage_changed_elsewhere"),
			where,
			sync,
		});
		return JSON.stringify({ ...result, unlocked: session.open !== undefined });
	} catch (e) {
		return JSON.stringify({ error: errorText(e, i18n), unlocked: session.open !== undefined });
	}
}

(globalThis as { __brambleHandle?: typeof handle }).__brambleHandle = handle;
