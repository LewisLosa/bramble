// vaults (and `vault` alone), vault create (and init), vault remove, select, unlock, lock, status.

import { z } from "@core/zod";
import { msg, plural } from "@lingui/core/macro";
import { CliError } from "../i18n";
import { WrongPasswordError } from "../session/session";
import { chooseVault, readVaults, selectVault, type VaultSummary } from "../session/vaults";
import { type Context, masterPassword, PASSWORD_FLAG, type Result, vaultFor } from "./context";
import { openFile } from "./files";
import { pickVault } from "./pick";

export const createArgs = z.object({
	name: z.string().optional(),
	backupFile: z.string().optional(),
});

export async function create(ctx: Context, args: z.infer<typeof createArgs>): Promise<Result> {
	// In the interactive mode a name left out is asked for; empty keeps the apps' "Vault N".
	const name =
		args.name ??
		(ctx.ui.pickers
			? (await ctx.ui.text(ctx.i18n._(msg`Vault name (optional):`), "--name")).trim()
			: "");
	if (args.backupFile) {
		const source = await openFile(args.backupFile);
		const password = await masterPassword(
			ctx,
			ctx.i18n._(msg`Master password the backup was made with:`),
		);
		const { vault, report } = await ctx.session.restore(source, name, password);
		const vaultName = vault.name;
		const notKept = report.attachmentsNotKept;
		const lines = [
			ctx.i18n._(msg`Created ${vaultName} from the backup. It's selected and unlocked.`),
		];
		if (notKept > 0) {
			lines.push(
				ctx.i18n._(
					msg`${plural(notKept, {
						one: "# attachment in the backup wasn't kept: the command-line app doesn't store attachments.",
						other:
							"# attachments in the backup weren't kept: the command-line app doesn't store attachments.",
					})}`,
				),
			);
		}
		return { data: { vault, attachmentsNotKept: notKept }, text: lines.join("\n") };
	}
	let password = ctx.password;
	if (password === undefined) {
		password = await ctx.ui.secret(ctx.i18n._(msg`New master password:`), PASSWORD_FLAG);
		const again = await ctx.ui.secret(
			ctx.i18n._(
				msg({ message: "Type it again:", comment: "Asks for the new password a second time" }),
			),
			PASSWORD_FLAG,
		);
		if (again !== password) {
			throw new CliError(msg`The passwords didn't match. Nothing was created.`);
		}
	}
	if (password.length === 0) throw new CliError(msg`The master password can't be empty.`);
	const { vault, emergencyCode } = await ctx.session.create(name, password);
	const vaultName = vault.name;
	return {
		data: { vault, emergencyCode },
		text: [
			ctx.i18n._(msg`Created ${vaultName}. It's selected and unlocked.`),
			"",
			ctx.i18n._(
				msg`Your emergency code. It opens this vault if you forget the master password, and it is shown only now: write it down and keep it somewhere safe.`,
			),
			"",
			`  ${emergencyCode}`,
		].join("\n"),
	};
}

export async function list(ctx: Context): Promise<Result> {
	const vaults = await readVaults(ctx.storage);
	const selected = await chooseVault(ctx.storage).catch(() => undefined);
	const open = ctx.session.open?.id;
	const rows = vaults.map((v) => ({
		...v,
		selected: v.id === selected?.id,
		unlocked: v.id === open,
	}));
	return { data: { vaults: rows }, text: vaultTable(ctx, rows) };
}

/** Number, name, and which is selected (`*`, as git marks its branch) and unlocked. */
function vaultTable(
	ctx: Context,
	rows: (VaultSummary & { selected: boolean; unlocked: boolean })[],
): string {
	if (rows.length === 0) {
		return ctx.i18n._(msg`No vaults on this device. Create one with \`bramble vault create\`.`);
	}
	const numbers = Math.max(...rows.map((v) => String(v.number).length));
	const names = Math.max(...rows.map((v) => v.name.length));
	const unlocked = ctx.i18n._(
		msg({ message: "unlocked", comment: "A vault's state, beside its name in the vault list" }),
	);
	return rows
		.map((v) => {
			const line = `${v.selected ? "*" : " "} ${String(v.number).padStart(numbers)}  ${v.name}`;
			return v.unlocked ? `${line.padEnd(numbers + 4 + names)}  ${unlocked}` : line;
		})
		.join("\n");
}

export const removeArgs = z.object({ vault: z.string().optional(), yes: z.boolean().optional() });

/**
 * Refused in the desktop app's folder. The app keeps things for a vault outside these files (its
 * Touch ID key, backup credentials in the system's credential store, the browser link, AutoFill's
 * copy), which only its own removal clears; and a running app with the vault open would write its
 * file back. See docs/cli.md, "Sharing the desktop app's vaults".
 */
export async function remove(ctx: Context, args: z.infer<typeof removeArgs>): Promise<Result> {
	if ((await ctx.where?.())?.sharedWithDesktop) {
		throw new CliError(
			msg`These are the desktop app's vaults: remove one in the app, which also clears what it keeps for the vault outside this folder (its Touch ID key, saved backup credentials, browser link). Nothing was removed.`,
		);
	}
	const vault = await pickVault(
		ctx,
		await readVaults(ctx.storage),
		args.vault,
		"bramble vault rm %",
	);
	const vaultName = vault.name;
	if (!args.yes) {
		await ctx.ui.say(
			ctx.i18n._(
				msg`This removes ${vaultName} from this device. Other devices in its sync group keep it.`,
			),
		);
		const typed = await ctx.ui.text(
			ctx.i18n._(msg`Type the vault's name to confirm (${vaultName}):`),
			"--yes",
		);
		if (typed.trim() !== vaultName) {
			throw new CliError(msg`The name didn't match. Nothing was removed.`);
		}
	}
	await ctx.session.remove(vault);
	return { data: { vault }, text: ctx.i18n._(msg`Removed ${vaultName} from this device.`) };
}

export const vaultArg = z.object({ vault: z.string().optional() });

export async function select(ctx: Context, args: z.infer<typeof vaultArg>): Promise<Result> {
	const vault = await pickVault(ctx, await readVaults(ctx.storage), args.vault, "bramble select %");
	await selectVault(ctx.storage, vault.id);
	const vaultName = vault.name;
	return { data: { vault }, text: ctx.i18n._(msg`${vaultName} is selected.`) };
}

export const unlockArgs = z.object({ vault: z.string().optional() });

export async function unlock(ctx: Context, args: z.infer<typeof unlockArgs>): Promise<Result> {
	const vault = await vaultFor(ctx, args.vault ?? ctx.vault, "bramble unlock %");
	const vaultName = vault.name;
	if (ctx.session.open?.id === vault.id) {
		// Unlocking selects, open already or not, so the next command uses this one.
		await selectVault(ctx.storage, vault.id);
		return { data: { vault }, text: ctx.i18n._(msg`${vaultName} is already unlocked.`) };
	}
	const password = await masterPassword(ctx, ctx.i18n._(msg`Master password for ${vaultName}:`));
	if (!(await ctx.session.unlock(vault, password))) throw new WrongPasswordError();
	return { data: { vault }, text: ctx.i18n._(msg`${vaultName} is unlocked.`) };
}

export async function lock(ctx: Context): Promise<Result> {
	const was = ctx.session.open;
	await ctx.session.lock();
	const vaultName = was?.name ?? "";
	return {
		data: { vault: was ?? null },
		text: was ? ctx.i18n._(msg`${vaultName} is locked.`) : ctx.i18n._(msg`Nothing was unlocked.`),
	};
}

export async function status(ctx: Context): Promise<Result> {
	const open = ctx.session.open ?? null;
	const selected = await chooseVault(ctx.storage).catch(() => undefined);
	const where = await ctx.where?.();
	// The open vault's name, else the selected one's: whichever the line names.
	const vaultName = (open ?? selected)?.name ?? "";
	const lines = [
		open
			? ctx.i18n._(msg`${vaultName} is unlocked.`)
			: selected
				? ctx.i18n._(msg`Locked. Selected: ${vaultName}.`)
				: ctx.i18n._(msg`Locked.`),
		...(where?.sharedWithDesktop ? [ctx.i18n._(msg`Using the desktop app's vaults.`)] : []),
	];
	return {
		data: { unlocked: open, selected: selected ?? null, ...where },
		text: lines.join("\n"),
	};
}
