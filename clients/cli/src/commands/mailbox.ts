// mailbox: sync through a mailbox, for devices that are rarely online together
// (docs/mailbox-service.md). Which mailbox and the account number are the vault's synced settings,
// as in the apps' Mailbox card, so setting them here sets them for every device the vault reaches;
// on or off is this device's own. See docs/cli.md, "Mailbox".

import {
	type AccountRecord,
	MAILBOX_ACCOUNT_PREF_KEY,
	MAILBOX_OFF_PREF_KEY,
	MAILBOX_PREF_KEY,
	type MailboxConfig,
	type MailboxStatusRecord,
	MailboxStatusRecordSchema,
	mailboxStatusKey,
	parseMailboxServer,
	readMailboxSettings,
} from "@core/sync/mailbox";
import { accountKeyOf, parseAccountNumber } from "@core/sync/mailbox/protocol";
import { syncKeyFor } from "@core/sync/sync-keys";
import { z } from "@core/zod";
import type { I18n, MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { columns, padEnd } from "../columns";
import { CliError } from "../i18n";
import type { VaultSummary } from "../session/vaults";
import { type Context, openVault, type Result } from "./context";
import { askFor } from "./pick";
import { notSyncing, syncOf } from "./sync";

/** The open vault, in a sync group: the mailbox is the group's, so a vault in none has nothing to
 * set up, as the apps' "Add a device first" says. */
async function groupVault(ctx: Context): Promise<VaultSummary> {
	const vault = await openVault(ctx);
	if (!(await syncOf(ctx).roster.storedGroup(vault.id))) {
		throw new CliError(notSyncing(vault.name));
	}
	return vault;
}

const offKey = (vaultId: string) => syncKeyFor(MAILBOX_OFF_PREF_KEY, vaultId);

async function offHere(ctx: Context, vaultId: string): Promise<boolean> {
	return (await ctx.storage.getMeta<boolean>(offKey(vaultId))) === true;
}

/** How the last mailbox round on this device went, as it recorded it. */
export async function mailboxRecord(
	ctx: Context,
	vaultId: string,
): Promise<MailboxStatusRecord | null> {
	const parsed = MailboxStatusRecordSchema.safeParse(
		await ctx.storage.getMeta(mailboxStatusKey(vaultId)),
	);
	return parsed.success ? parsed.data : null;
}

/** When something happened, as `sync` says it. */
const when = (ms: number) => new Date(ms).toLocaleString();
/** A day, unambiguous in every language. */
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** What the last round on this device says, in the apps' words. */
export function statusLine(i18n: I18n, record: MailboxStatusRecord): string {
	switch (record.status) {
		case "synced": {
			const at = when(record.at);
			return i18n._(
				msg({
					message: `Synced ${at}`,
					comment: "The mailbox's last round on this device went through; {at} is a date and time",
				}),
			);
		}
		case "waiting":
			return i18n._(msg`Waiting for another device to add this one`);
		case "retry":
			return i18n._(msg`Can't reach the mailbox; trying again soon`);
		case "collect_only":
			return i18n._(msg`The mailbox only delivers right now`);
		case "quota_exceeded":
			return i18n._(msg`The mailbox is full`);
		case "account_required":
			return i18n._(msg`Add an account number to start the mailbox`);
		case "account_unknown":
			return i18n._(msg`The mailbox doesn't recognize this account number`);
		case "token_required":
			return i18n._(msg`The server didn't accept the access token`);
		case "https_required":
			return i18n._(msg`This device needs an https:// address for the mailbox`);
		case "untrusted_certificate":
			return i18n._(msg`This device doesn't trust the mailbox's certificate`);
		case "off":
			return i18n._(msg`Off on this device`);
	}
}

/** 1.5 GB, 12 MB: the units read the same in every language the apps ship. */
function size(bytes: number): string {
	const [unit, per] = bytes >= 1e9 ? ["GB", 1e9] : bytes >= 1e6 ? ["MB", 1e6] : ["kB", 1e3];
	return `${Number((bytes / (per as number)).toFixed(1))} ${unit}`;
}

/** The hosted account as the apps' Account section shows it. */
function accountLine(i18n: I18n, record: AccountRecord): string {
	if ("unknown" in record) return i18n._(msg`The mailbox doesn't recognize this account number`);
	const date = day(record.paidThrough);
	const paid = record.frozen
		? msg`Posting is paused for this account`
		: record.paidThrough === 0
			? msg`Not active yet`
			: record.paidThrough <= Date.now()
				? msg`Ended ${date}`
				: msg`Active until ${date}`;
	const used = size(record.usedBytes);
	const quota = size(record.quotaBytes);
	return `${i18n._(paid)} · ${i18n._(msg`${used} of ${quota} used`)}`;
}

/** The account's last known status, if it was read for the number the vault has now. */
async function accountFor(
	record: MailboxStatusRecord | null,
	number: string | null,
): Promise<AccountRecord | null> {
	if (!record?.account || !number) return null;
	return record.account.key === (await accountKeyOf(number)) ? record.account : null;
}

/** `mailbox`: which mailbox the open vault uses, how its last round went, and this device's switch. */
export async function show(ctx: Context): Promise<Result> {
	const vault = await groupVault(ctx);
	const vaultName = vault.name;
	const { config, account } = readMailboxSettings(ctx.session.settings());
	if (!config) {
		return {
			data: { vault, mailbox: null },
			text: ctx.i18n._(
				msg`${vaultName} doesn't use the mailbox. Start it with \`bramble mailbox account\`, or \`bramble mailbox server URL\` for a server of your own.`,
			),
		};
	}
	const off = await offHere(ctx, vault.id);
	const record = await mailboxRecord(ctx, vault.id);
	const known = config.kind === "hosted" ? await accountFor(record, account) : null;
	const t = (d: MessageDescriptor) => ctx.i18n._(d);
	const mailboxLabel = t(
		msg({ message: "Mailbox", comment: "A label: which mailbox the vault syncs through" }),
	);
	const statusLabel = t(
		msg({ message: "Status", comment: "A label: how the mailbox's last round went" }),
	);
	const here = off
		? t(msg({ message: "Off", comment: "This device doesn't use the mailbox" }))
		: t(msg({ message: "On", comment: "This device uses the mailbox" }));
	const rows: [string, string][] = [
		[mailboxLabel, config.kind === "hosted" ? t(msg`Hosted by Bramble`) : config.url],
		...(record ? [[statusLabel, statusLine(ctx.i18n, record)] as [string, string]] : []),
		...(known ? [[t(msg`Account`), accountLine(ctx.i18n, known)] as [string, string]] : []),
		...(config.kind === "hosted" && !account
			? [[t(msg`Account`), t(msg`Add an account number to start the mailbox`)] as [string, string]]
			: []),
		[t(msg`This device`), here],
	];
	const width = Math.max(...rows.map(([label]) => columns(label)));
	return {
		data: {
			vault,
			mailbox: config.kind === "hosted" ? { kind: "hosted" } : { kind: "custom", url: config.url },
			hasAccount: config.kind === "hosted" ? account !== null : undefined,
			thisDevice: !off,
			status: record?.status ?? null,
			lastRoundAt: record?.at ?? null,
			account: known
				? "unknown" in known
					? { unknown: true }
					: {
							paidThrough: known.paidThrough,
							frozen: known.frozen,
							usedBytes: known.usedBytes,
							quotaBytes: known.quotaBytes,
						}
				: null,
		},
		text: rows.map(([label, value]) => `${padEnd(label, width)}  ${value}`).join("\n"),
	};
}

/** A round now, so the reply says whether it worked: its status and line, or null when this app
 * isn't the one syncing, or the round took too long to wait for. */
async function roundNow(
	ctx: Context,
	vaultId: string,
): Promise<{ status: MailboxStatusRecord["status"]; line: string } | null> {
	if (!(await syncOf(ctx).mailboxRound(vaultId))) return null;
	const record = await mailboxRecord(ctx, vaultId);
	return record ? { status: record.status, line: statusLine(ctx.i18n, record) } : null;
}

async function reply(
	ctx: Context,
	vault: VaultSummary,
	data: Record<string, unknown>,
	lead: string,
): Promise<Result> {
	const round = await roundNow(ctx, vault.id);
	return {
		data: { vault, ...data, status: round?.status ?? null },
		text: round ? `${lead}\n${round.line}` : lead,
	};
}

export const accountArgs = z.object({ number: z.string().nullish() });

/** `mailbox account`: the hosted mailbox, with an account number from a pipe or typed unseen. */
export async function setAccount(ctx: Context, args: z.infer<typeof accountArgs>): Promise<Result> {
	const vault = await groupVault(ctx);
	let typed = args.number ?? undefined;
	if (typed === undefined) {
		if (!ctx.ui.interactive) {
			throw new CliError(
				msg`Pipe the account number in, as in \`bramble mailbox account < number.txt\`.`,
			);
		}
		typed = await ctx.ui.secret(ctx.i18n._(msg`Account number:`), "");
	}
	const number = parseAccountNumber(typed);
	if (!number) throw new CliError(msg`An account number is 25 digits`);
	// As the apps' sign-in: the number first, so turning the mailbox on never runs without it.
	await ctx.session.setSetting(MAILBOX_ACCOUNT_PREF_KEY, number);
	await ctx.session.setSetting(MAILBOX_PREF_KEY, { kind: "hosted" } satisfies MailboxConfig);
	const vaultName = vault.name;
	return reply(
		ctx,
		vault,
		{ mailbox: { kind: "hosted" } },
		ctx.i18n._(msg`${vaultName} syncs through the mailbox hosted by Bramble.`),
	);
}

export const serverArgs = z.object({
	url: z.string().nullish(),
	token: z.string().nullish(),
});

/** `mailbox server URL`: a mailbox server of one's own, with its access token if it has one. */
export async function setServer(ctx: Context, args: z.infer<typeof serverArgs>): Promise<Result> {
	const vault = await groupVault(ctx);
	const typed =
		args.url ??
		(await askFor(
			ctx,
			msg`Server address:`,
			msg`Name the server: \`bramble mailbox server URL\`.`,
		));
	const token =
		args.token ??
		(ctx.ui.interactive
			? await ctx.ui.secret(
					ctx.i18n._(msg`Access token, if your server uses one (Enter for none):`),
					"",
				)
			: undefined);
	const parsed = parseMailboxServer({ url: typed, token: token ?? undefined });
	if (!parsed.ok) {
		throw new CliError(
			parsed.field === "url"
				? msg`Enter just the server's address, like https://mailbox.example.com`
				: msg`A token is at least 16 letters, digits, dashes or underscores`,
		);
	}
	await ctx.session.setSetting(MAILBOX_PREF_KEY, parsed.config);
	const vaultName = vault.name;
	const url = parsed.config.kind === "custom" ? parsed.config.url : "";
	return reply(
		ctx,
		vault,
		{ mailbox: { kind: "custom", url } },
		ctx.i18n._(msg`${vaultName} syncs through the mailbox at ${url}.`),
	);
}

/** `mailbox on`: this device uses the vault's mailbox again; one the vault doesn't have yet is
 * Bramble's, as the apps' "Turn it on here" makes it. */
export async function on(ctx: Context): Promise<Result> {
	const vault = await groupVault(ctx);
	const { config } = readMailboxSettings(ctx.session.settings());
	if (!config) await ctx.session.setSetting(MAILBOX_PREF_KEY, { kind: "hosted" });
	await ctx.storage.setMeta(offKey(vault.id), false);
	const vaultName = vault.name;
	return reply(
		ctx,
		vault,
		{ thisDevice: true },
		ctx.i18n._(msg`This device uses the mailbox for ${vaultName}.`),
	);
}

/** `mailbox off`: this device stops using the mailbox; the others keep it. */
export async function off(ctx: Context): Promise<Result> {
	const vault = await groupVault(ctx);
	await ctx.storage.setMeta(offKey(vault.id), true);
	// Tells the mailbox to keep nothing more for this device.
	await syncOf(ctx).mailboxRound(vault.id);
	const vaultName = vault.name;
	return {
		data: { vault, thisDevice: false },
		text: ctx.i18n._(
			msg`This device stopped using the mailbox for ${vaultName}. Your other devices keep using it.`,
		),
	};
}

export const stopArgs = z.object({ yes: z.boolean().optional() });

/** `mailbox stop`: no device uses the mailbox any more, as the apps' "Stop using the mailbox". */
export async function stop(ctx: Context, args: z.infer<typeof stopArgs>): Promise<Result> {
	const vault = await groupVault(ctx);
	const vaultName = vault.name;
	if (!readMailboxSettings(ctx.session.settings()).config) {
		return {
			data: { vault, stopped: false },
			text: ctx.i18n._(msg`${vaultName} doesn't use the mailbox.`),
		};
	}
	const question = ctx.i18n._(
		msg`Stop using the mailbox for ${vaultName}? Every device stops syncing through it.`,
	);
	if (!args.yes && !(await ctx.ui.confirm(question, "--yes"))) {
		return { data: { vault, stopped: false }, text: ctx.i18n._(msg`Nothing was changed.`) };
	}
	await ctx.session.setSetting(MAILBOX_PREF_KEY, null);
	// One last round on the old mailbox, so devices that only it reaches hear of the stop.
	await syncOf(ctx).mailboxRound(vault.id);
	return {
		data: { vault, stopped: true },
		text: ctx.i18n._(msg`${vaultName} stopped using the mailbox on every device.`),
	};
}
