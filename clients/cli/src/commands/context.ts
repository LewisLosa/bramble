// What every command gets, and what it gives back. See docs/cli.md, "Output".

import type { StorageAdapter } from "@core/adapters/storage";
import type { I18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { type VaultSession, WrongPasswordError } from "../session/session";
import { findVault, readVaults, selectedVault } from "../session/vaults";
import type { CliSync } from "../sync/host";
import type { Ui } from "../ui";
import { pickVault } from "./pick";

export interface Context {
	session: VaultSession;
	storage: StorageAdapter;
	ui: Ui;
	/** The command's messages, in its terminal's language. */
	i18n: I18n;
	/** `--vault`: the vault for this one command. */
	vault?: string;
	/** `--master-password` (or its stdin and environment forms), when given. */
	password?: string;
	/** Whether another process (the desktop app) wrote a vault since this one last read it. */
	changedElsewhere?: () => Promise<boolean>;
	/** The data dir in use, and whether it is the desktop app's. */
	where?: () => Promise<{ dataDir: string; sharedWithDesktop: boolean }>;
	/** The agent's sync host. */
	sync?: CliSync;
}

/** `data` is what `--json` prints after `"success": true`; `text` is what a person reads. */
export interface Result {
	data: Record<string, unknown>;
	text: string;
}

export const PASSWORD_FLAG = "--master-password";

/** How many times a terminal is asked for the master password before giving up, as sudo does. */
const TRIES = 3;

/** The master password from the flags, or asked for on the terminal. */
export async function masterPassword(ctx: Context, prompt: string): Promise<string> {
	return ctx.password ?? (await ctx.ui.secret(prompt, PASSWORD_FLAG));
}

/** The vault `--vault` names, else the selected one, else one picked (or the error saying how). */
export async function vaultFor(ctx: Context, named = ctx.vault, command = "bramble select %") {
	const vaults = await readVaults(ctx.storage);
	if (named) return findVault(vaults, named);
	return (await selectedVault(ctx.storage)) ?? pickVault(ctx, vaults, undefined, command);
}

/** The vault this command acts on, unlocked: asks for its master password when it isn't open. */
export async function openVault(ctx: Context) {
	const vault = await vaultFor(ctx);
	if (ctx.session.open?.id === vault.id) {
		// The desktop app may have written it while it sat open here.
		if (await ctx.changedElsewhere?.()) await ctx.session.reload();
		return vault;
	}
	const tries = ctx.password === undefined && ctx.ui.interactive ? TRIES : 1;
	for (let i = 0; i < tries; i++) {
		const vaultName = vault.name;
		const password = await masterPassword(ctx, ctx.i18n._(msg`Master password for ${vaultName}:`));
		if (await ctx.session.unlock(vault, password)) return vault;
		if (i < tries - 1) await ctx.ui.say(ctx.i18n._(msg`Incorrect master password. Try again.`));
	}
	throw new WrongPasswordError();
}
