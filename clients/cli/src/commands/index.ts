// Every command, by the name the Rust client sends, with the shape of its arguments. Arguments are
// checked here, so a malformed request fails with a message rather than half-running.

import type { ZodType } from "@core/zod";
import { z } from "@core/zod";
import { msg } from "@lingui/core/macro";
import { CliError } from "../i18n";
import { config, configArgs } from "./config";
import type { Context, Result } from "./context";
import * as entries from "./entries";
import { exportArgs, exportVault } from "./export";
import { generate, generateArgs } from "./generate";
import { importArgs, importFile } from "./import";
import * as mailbox from "./mailbox";
import * as sync from "./sync";
import * as vaults from "./vaults";

interface Command {
	args: ZodType;
	run(ctx: Context, args: never): Promise<Result>;
}

const none = z.object({});

export const COMMANDS: Record<string, Command> = {
	"vault.create": { args: vaults.createArgs, run: vaults.create },
	"vault.list": { args: none, run: vaults.list },
	"vault.remove": { args: vaults.removeArgs, run: vaults.remove },
	select: { args: vaults.vaultArg, run: vaults.select },
	unlock: { args: vaults.unlockArgs, run: vaults.unlock },
	lock: { args: none, run: vaults.lock },
	status: { args: none, run: vaults.status },
	list: { args: entries.listArgs, run: entries.list },
	search: { args: entries.searchArgs, run: entries.search },
	get: { args: entries.getArgs, run: entries.get },
	totp: { args: entries.entryArg, run: entries.totp },
	add: { args: entries.addArgs, run: entries.add },
	edit: { args: entries.editArgs, run: entries.edit },
	rm: { args: entries.rmArgs, run: entries.rm },
	generate: { args: generateArgs, run: generate },
	config: { args: configArgs, run: config },
	import: { args: importArgs, run: importFile },
	export: { args: exportArgs, run: exportVault },
	pair: { args: sync.pairArgs, run: sync.pair },
	sync: { args: sync.syncArgs, run: sync.syncNow },
	devices: { args: none, run: sync.devices },
	mailbox: { args: none, run: mailbox.show },
	"mailbox.account": { args: mailbox.accountArgs, run: mailbox.setAccount },
	"mailbox.server": { args: mailbox.serverArgs, run: mailbox.setServer },
	"mailbox.on": { args: none, run: mailbox.on },
	"mailbox.off": { args: none, run: mailbox.off },
	"mailbox.stop": { args: mailbox.stopArgs, run: mailbox.stop },
};

export async function runCommand(name: string, raw: unknown, ctx: Context): Promise<Result> {
	const command = COMMANDS[name];
	const commandName = name;
	if (!command) throw new CliError(msg`Unknown command ${commandName}.`);
	const parsed = command.args.safeParse(raw ?? {});
	if (!parsed.success) {
		const issues = parsed.error.issues.map((i) => i.message).join("; ");
		throw new CliError(msg`Bad arguments for ${commandName}: ${issues}`);
	}
	return command.run(ctx, parsed.data as never);
}
