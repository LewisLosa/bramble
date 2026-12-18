// list, search, get, totp, add, edit, rm.

import type { Entry, EntryData } from "@core/hooks/useVault";
import { DEFAULT_GENERATOR_SETTINGS, generate } from "@core/util/password-gen";
import { z } from "@core/zod";
import type { MessageDescriptor } from "@lingui/core";
import { msg, plural } from "@lingui/core/macro";
import { columns, padEnd } from "../columns";
import {
	editableFields,
	entryJson,
	entrySummary,
	entryView,
	fieldFlag,
	fieldValue,
	noSuchField,
	SECRET_FIELDS,
	searchEntries,
	totpCode,
	withField,
} from "../entries";
import { CliError } from "../i18n";
import { shellWord } from "../shell";
import { type Context, openVault, type Result } from "./context";
import { askFor, entryWord, pickEntry, tip } from "./pick";

const TYPES = ["all", "login", "card", "note", "ssh-key", "identity"] as const;

function table(rows: { name: string; detail: string }[]): string {
	const width = Math.min(40, Math.max(0, ...rows.map((r) => columns(r.name))));
	return rows.map((r) => (r.detail ? `${padEnd(r.name, width)}  ${r.detail}` : r.name)).join("\n");
}

/**
 * Over a listing, which vault it is, so `ls` is never taken for the vaults: for a person at the
 * terminal only, and on standard error, so a pipe gets just the entries.
 */
async function heading(ctx: Context, count: number, line: MessageDescriptor) {
	if (ctx.ui.pickers && count > 0) await ctx.ui.say(ctx.i18n._(line));
}

export const listArgs = z.object({ type: z.enum(TYPES).optional() });

export async function list(ctx: Context, args: z.infer<typeof listArgs>): Promise<Result> {
	const vault = await openVault(ctx);
	const found = searchEntries(ctx.session.entries(), "", args.type ?? "all").map(entrySummary);
	const vaultName = vault.name;
	const count = found.length;
	await heading(
		ctx,
		count,
		msg`${vaultName}: ${plural(count, { one: "# entry", other: "# entries" })}`,
	);
	return {
		data: { vault, entries: found },
		text: count ? table(found) : ctx.i18n._(msg`No entries in ${vaultName}.`),
	};
}

export const searchArgs = z.object({
	query: z.string().optional(),
	type: z.enum(TYPES).optional(),
});

export async function search(ctx: Context, args: z.infer<typeof searchArgs>): Promise<Result> {
	const vault = await openVault(ctx);
	const query =
		args.query ??
		(await askFor(ctx, msg`Search for:`, msg`Name what to search for: \`bramble search <text>\`.`));
	const found = searchEntries(ctx.session.entries(), query, args.type ?? "all").map(entrySummary);
	const vaultName = vault.name;
	const count = found.length;
	await heading(
		ctx,
		count,
		msg`${vaultName}: ${plural(count, { one: "# match", other: "# matches" })}`,
	);
	return {
		data: { vault, entries: found },
		text: count ? table(found) : ctx.i18n._(msg`No matches in ${vaultName}.`),
	};
}

export const getArgs = z.object({
	entry: z.string().optional(),
	field: z.string().optional(),
});

/** The whole entry, secrets masked; or one field, as it is, for `--password` and the like. */
export async function get(ctx: Context, args: z.infer<typeof getArgs>): Promise<Result> {
	await openVault(ctx);
	const { field } = args;
	const flags = field === undefined ? "" : ` ${fieldFlag(field)}`;
	const entry = await pickEntry(ctx, ctx.session.entries(), args.entry, `bramble get %${flags}`);
	if (field === undefined) {
		return { data: { entry: entryJson(entry) }, text: entryView(entry, ctx.i18n) };
	}
	const value = fieldValue(entry, field);
	if (value === undefined || (field.toLowerCase() === "totp" && !value))
		throw noSuchField(entry, field);
	return { data: { entry: { id: entry.id, name: entry.name }, field, value }, text: value };
}

export const entryArg = z.object({ entry: z.string().optional() });

export async function totp(ctx: Context, args: z.infer<typeof entryArg>): Promise<Result> {
	await openVault(ctx);
	const all = ctx.session.entries();
	// Picking, only the logins with a code; named, any entry, so one without a code says so.
	const among = args.entry === undefined ? all.filter((e) => totpCode(e) !== null) : all;
	const entry = await pickEntry(ctx, among, args.entry, "bramble totp %");
	const now = totpCode(entry);
	if (!now) throw noSuchField(entry, "totp");
	return {
		data: {
			entry: { id: entry.id, name: entry.name },
			code: now.code,
			secondsLeft: now.secondsLeft,
		},
		text: now.code,
	};
}

export const addArgs = z.object({
	type: z.enum(["login", "note"]).optional(),
	name: z.string().min(1).optional(),
	username: z.string().optional(),
	urls: z.array(z.string()).optional(),
	password: z.string().optional(),
	generate: z.boolean().optional(),
	notes: z.string().optional(),
	totp: z.string().optional(),
	tags: z.array(z.string()).optional(),
});

const TYPE_CHOICES = [
	{
		label: msg`Login`,
		detail: msg`a username and password`,
		value: "login",
	},
	{
		// The apps' names for the types (app/entry-modes), and so their translations.
		label: msg`Secure note`,
		detail: msg({ message: "text", comment: "What a note entry holds" }),
		value: "note",
	},
];

/**
 * Run without a name, in a terminal, `add` asks for what a new entry usually has, then shows the
 * line that adds the same next time (never the password).
 */
export async function add(ctx: Context, args: z.infer<typeof addArgs>): Promise<Result> {
	await openVault(ctx);
	const asking = args.name === undefined;
	if (asking && !ctx.ui.pickers) {
		throw new CliError(msg`Name the entry: \`bramble add <login|note> <name>\`.`);
	}
	const t = (m: MessageDescriptor) => ctx.i18n._(m);
	const choices = TYPE_CHOICES.map((c) => ({ ...c, label: t(c.label), detail: t(c.detail) }));
	const type =
		args.type ??
		((await ctx.ui.select(t(msg`Select a type`), choices, t(msg`login or note`))) as
			| "login"
			| "note");
	const name = args.name ?? (await ctx.ui.text(t(msg`Name:`), "<name>")).trim();
	if (!name) throw new CliError(msg`The name can't be empty. Nothing was added.`);
	const entryName = name;
	let { username, urls, notes, generate: generated = false } = args;
	if (asking && type === "login") {
		username ??= (await ctx.ui.text(t(msg`Username (optional):`), "--username")).trim();
		if (!urls?.length) {
			const url = (await ctx.ui.text(t(msg`Website (optional):`), "--url")).trim();
			urls = url ? [url] : [];
		}
	}
	if (asking && type === "note") {
		notes ??= await ctx.ui.text(
			t(msg({ message: "Note:", comment: "Asks for the text of a new secure note" })),
			"--notes",
		);
	}
	const base = {
		name,
		...(notes && { notes }),
		...(args.tags?.length && { tags: args.tags }),
		createdAt: Date.now(),
		updatedAt: Date.now(),
	};
	let data: EntryData;
	if (type === "login") {
		let password = args.password;
		if (password === undefined && !generated && asking) {
			password = await ctx.ui.secret(t(msg`Password (leave empty to generate one):`), "--password");
			if (password === "") {
				password = undefined;
				generated = true;
			}
		}
		if (password === undefined && generated) password = await generate(DEFAULT_GENERATOR_SETTINGS);
		if (password === undefined) {
			password = await ctx.ui.secret(
				t(msg`Password for ${entryName}:`),
				t(msg`--password or --generate`),
			);
		}
		data = {
			...base,
			type: "login",
			username: username ?? "",
			password,
			urls: urls ?? [],
			...(args.totp && { totp: args.totp }),
		};
	} else {
		data = { ...base, type: "note" };
	}
	const entry = await ctx.session.add(data);
	if (asking) {
		const line = [
			`bramble add ${type} ${shellWord(name)}`,
			...(username ? [`-u ${shellWord(username)}`] : []),
			...(urls ?? []).map((u) => `--url ${shellWord(u)}`),
			...(generated ? ["--generate"] : []),
			// A note's text can be as secret as a password: a placeholder, not the text.
			...(type === "note" && notes ? ["--notes <text>"] : []),
		];
		await tip(ctx, line.join(" "));
	}
	return {
		data: { entry: entryJson(entry) },
		text: generated
			? t(msg`Added ${entryName}. Its password was generated.`)
			: t(msg`Added ${entryName}.`),
	};
}

export const editArgs = z.object({
	entry: z.string().optional(),
	set: z.array(z.string()).optional(),
});

const NEW_FIELD = "\u0000new";

/** Run without `--set`, in a terminal: pick the field, then type its new value. */
async function askChange(ctx: Context, entry: Entry): Promise<{ field: string; value: string }> {
	const t = (m: MessageDescriptor) => ctx.i18n._(m);
	const hidden = t(msg({ message: "hidden", comment: "Shown in place of a secret field's value" }));
	const choices = editableFields(entry).map(({ field, value }) => ({
		label: field,
		detail: value && SECRET_FIELDS.has(field) ? hidden : value.split("\n")[0],
		value: field,
	}));
	choices.push({ label: t(msg`New custom field`), detail: "", value: NEW_FIELD });
	let field = await ctx.ui.select(t(msg`Select a field`), choices, "--set field=value");
	if (field === NEW_FIELD)
		field = (await ctx.ui.text(t(msg`Field name:`), "--set field=value")).trim();
	if (!field) throw new CliError(msg`The field needs a name. Nothing was changed.`);
	const f = field.toLowerCase();
	if (f === "password") {
		const typed = await ctx.ui.secret(t(msg`New password (leave empty to generate one):`), "--set");
		return { field, value: typed || (await generate(DEFAULT_GENERATOR_SETTINGS)) };
	}
	const prompt = t(msg`New ${field}:`);
	const value = SECRET_FIELDS.has(f)
		? await ctx.ui.secret(prompt, "--set")
		: await ctx.ui.text(prompt, "--set");
	return { field, value };
}

export async function edit(ctx: Context, args: z.infer<typeof editArgs>): Promise<Result> {
	await openVault(ctx);
	const asking = !args.set?.length;
	if (asking && !ctx.ui.pickers) {
		throw new CliError(msg`Name a change: \`bramble edit <entry> --set field=value\`.`);
	}
	const sets = (args.set ?? []).map((pair) => ` --set ${shellWord(pair)}`).join("");
	const all = ctx.session.entries();
	const entry = await pickEntry(ctx, all, args.entry, `bramble edit %${sets}`, { tip: !asking });
	let pairs = args.set ?? [];
	if (asking) {
		const { field, value } = await askChange(ctx, entry);
		pairs = [`${field}=${value}`];
		// A secret stays out of the tip, and so out of the scrollback.
		const set = SECRET_FIELDS.has(field.toLowerCase())
			? `${shellWord(field)}=<value>`
			: shellWord(`${field}=${value}`);
		await tip(ctx, `bramble edit ${entryWord(all, entry)} --set ${set}`);
	}
	let data: EntryData = entry;
	const changed: string[] = [];
	for (const typed of pairs) {
		const at = typed.indexOf("=");
		if (at < 1) throw new CliError(msg`"${typed}" isn't field=value.`);
		const field = typed.slice(0, at);
		data = withField({ ...data, id: entry.id }, field, typed.slice(at + 1));
		changed.push(field);
	}
	const updated = await ctx.session.update(entry.id, { ...data, updatedAt: Date.now() });
	const fields = changed
		.map((field) =>
			SECRET_FIELDS.has(field.toLowerCase()) ? ctx.i18n._(msg`${field} (hidden)`) : field,
		)
		.join(", ");
	const entryName = updated.name;
	return {
		data: { entry: entryJson(updated), changed },
		text: ctx.i18n._(msg`Updated ${entryName}: ${fields}.`),
	};
}

export const rmArgs = z.object({ entry: z.string().optional(), yes: z.boolean().optional() });

export async function rm(ctx: Context, args: z.infer<typeof rmArgs>): Promise<Result> {
	await openVault(ctx);
	const entry = await pickEntry(ctx, ctx.session.entries(), args.entry, "bramble rm %");
	const entryName = entry.name;
	if (!args.yes && !(await ctx.ui.confirm(ctx.i18n._(msg`Delete ${entryName}?`), "--yes"))) {
		return { data: { deleted: false }, text: ctx.i18n._(msg`Nothing was deleted.`) };
	}
	await ctx.session.delete(entry.id);
	return {
		data: { deleted: true, entry: { id: entry.id, name: entryName } },
		text: ctx.i18n._(msg`Deleted ${entryName}.`),
	};
}
