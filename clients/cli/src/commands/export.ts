// export: the vault as a backup file, as the apps' Export writes one, or as a KeePass database
// under a password chosen for it, as their KeePass export does. See docs/cli.md, "Import and
// export".

import { toKdbxEntries, UnexportablePasskeyError } from "@core/export/kdbx";
import { z } from "@core/zod";
import { msg, plural } from "@lingui/core/macro";
import { invoke } from "../host";
import { CliError } from "../i18n";
import { WrongPasswordError } from "../session/session";
import { type Context, masterPassword, openVault, type Result } from "./context";

export const exportArgs = z.object({
	/** Absolute: the client resolved it, and granted it for writing. */
	file: z.string(),
	format: z.enum(["bramble", "kdbx"]).optional(),
	force: z.boolean().optional(),
	filePassword: z.string().optional(),
});

/** Whether to write over the file: only when told to, or once a terminal says yes. */
async function replaces(ctx: Context, file: string, force: boolean): Promise<boolean> {
	const { exists } = await invoke<{ exists: boolean }>("fs_exists", { path: file });
	if (!exists || force) return exists;
	if (await ctx.ui.confirm(ctx.i18n._(msg`${file} already exists. Replace it?`), "--force")) {
		return true;
	}
	throw new CliError(msg`Nothing was exported.`);
}

/** The KeePass file's own password: from the flag, or typed twice. */
async function filePassword(ctx: Context, given: string | undefined): Promise<string> {
	let password = given;
	if (password === undefined) {
		password = await ctx.ui.secret(
			ctx.i18n._(msg`Password for the KeePass file:`),
			"--file-password",
		);
		const again = await ctx.ui.secret(
			ctx.i18n._(
				msg({ message: "Type it again:", comment: "Asks for the new password a second time" }),
			),
			"--file-password",
		);
		if (again !== password) {
			throw new CliError(msg`The passwords didn't match. Nothing was exported.`);
		}
	}
	if (!password) throw new CliError(msg`The KeePass file needs a password. Nothing was exported.`);
	return password;
}

export async function exportVault(ctx: Context, args: z.infer<typeof exportArgs>): Promise<Result> {
	const format = args.format ?? (/\.kdbx$/i.test(args.file) ? "kdbx" : "bramble");
	const wasOpen = ctx.session.open?.id;
	const vault = await openVault(ctx);
	const vaultName = vault.name;
	const file = args.file;
	const attachmentCount = ctx.session.attachments();
	if (attachmentCount > 0) {
		throw new CliError(
			msg`${vaultName} has attachments (${attachmentCount}), which the command-line app can't read yet, so an export from here would be missing them. Export it from the desktop app.`,
		);
	}
	const entries = ctx.session.entries();
	const data = { vault, file: args.file, format, entries: entries.length };

	if (format === "bramble") {
		const replace = await replaces(ctx, args.file, args.force ?? false);
		await invoke("fs_write", { path: args.file, replace }, await ctx.session.backup());
		return {
			data,
			text: ctx.i18n._(
				msg`Saved a backup of ${vaultName} to ${file}. It opens with the master password of ${vaultName}, in any Bramble app or with \`bramble vault create --backup-file\`.`,
			),
		};
	}

	// The entries leave under a password of the holder's choosing, so the master password is asked
	// again first, as the apps ask: unless this command has just unlocked the vault with it.
	if (wasOpen === vault.id) {
		const master = await masterPassword(
			ctx,
			ctx.i18n._(msg`Master password for ${vaultName}, to export it:`),
		);
		if (!(await ctx.session.checkPassword(master))) throw new WrongPasswordError();
	}
	let kdbx: ReturnType<typeof toKdbxEntries>;
	try {
		kdbx = toKdbxEntries(entries);
	} catch (e) {
		if (!(e instanceof UnexportablePasskeyError)) throw e;
		const entryName = e.entryName;
		throw new CliError(
			msg`A passkey on "${entryName}" is damaged and can't be written to a KeePass file. Nothing was exported.`,
		);
	}
	const replace = await replaces(ctx, args.file, args.force ?? false);
	const password = await filePassword(ctx, args.filePassword);
	await invoke("fs_save_kdbx", { path: args.file, password, entries: kdbx, replace });
	const count = entries.length;
	return {
		data,
		text: ctx.i18n._(
			msg`${plural(count, {
				one: `Exported # entry from ${vaultName} to ${file}. Anyone with the file and its password can read it: keep it safe, and delete it once you're done.`,
				other: `Exported # entries from ${vaultName} to ${file}. Anyone with the file and its password can read all of them: keep it safe, and delete it once you're done.`,
			})}`,
		),
	};
}
