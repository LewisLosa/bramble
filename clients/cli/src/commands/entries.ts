// list, search, get, totp, add, edit, rm.

import type { Entry, EntryData } from "@core/hooks/useVault";
import { DEFAULT_GENERATOR_SETTINGS, generate } from "@core/util/password-gen";
import { z } from "@core/zod";
import {
	editableFields,
	entryFields,
	entryJson,
	entrySummary,
	fieldValue,
	primaryField,
	SECRET_FIELDS,
	searchEntries,
	totpCode,
	withField,
} from "../entries";
import { type Context, openVault, type Result } from "./context";
import { askFor, entryWord, pickEntry, shellWord, tip } from "./pick";

const TYPES = ["all", "login", "card", "note", "ssh-key", "identity"] as const;

function table(rows: { name: string; detail: string }[]): string {
	const width = Math.min(40, Math.max(0, ...rows.map((r) => r.name.length)));
	return rows.map((r) => (r.detail ? `${r.name.padEnd(width)}  ${r.detail}` : r.name)).join("\n");
}

/**
 * Over a listing, which vault it is, so `ls` is never taken for the vaults: for a person at the
 * terminal only, and on standard error, so a pipe gets just the entries.
 */
async function heading(ctx: Context, vault: string, count: number, one: string, many: string) {
	if (ctx.ui.pickers && count > 0)
		await ctx.ui.say(`${vault}: ${count} ${count === 1 ? one : many}`);
}

export const listArgs = z.object({ type: z.enum(TYPES).optional() });

export async function list(ctx: Context, args: z.infer<typeof listArgs>): Promise<Result> {
	const vault = await openVault(ctx);
	const found = searchEntries(ctx.session.entries(), "", args.type ?? "all").map(entrySummary);
	await heading(ctx, vault.name, found.length, "entry", "entries");
	return {
		data: { vault, entries: found },
		text: found.length ? table(found) : `No entries in ${vault.name}.`,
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
		(await askFor(ctx, "Search for:", "Name what to search for: `bramble search <text>`."));
	const found = searchEntries(ctx.session.entries(), query, args.type ?? "all").map(entrySummary);
	await heading(ctx, vault.name, found.length, "match", "matches");
	return {
		data: { vault, entries: found },
		text: found.length ? table(found) : `No matches in ${vault.name}.`,
	};
}

export const getArgs = z.object({
	entry: z.string().optional(),
	field: z.string().optional(),
	full: z.boolean().optional(),
});

export async function get(ctx: Context, args: z.infer<typeof getArgs>): Promise<Result> {
	await openVault(ctx);
	const flags = args.full ? " --full" : args.field ? ` --field ${shellWord(args.field)}` : "";
	const entry = await pickEntry(ctx, ctx.session.entries(), args.entry, `bramble get %${flags}`);
	if (args.full) {
		const lines = [
			entry.name,
			...entryFields(entry).map(({ field, value }) => `${field}: ${value}`),
		];
		return { data: { entry: entryJson(entry) }, text: lines.join("\n") };
	}
	const field = args.field ?? primaryField(entry);
	const value = fieldValue(entry, field);
	if (value === undefined) throw new Error(`${entry.name} has no field "${field}".`);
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
	if (!now) throw new Error(`${entry.name} has no 2FA code.`);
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
	{ label: "Login", detail: "a username and password", value: "login" },
	{ label: "Note", detail: "text", value: "note" },
];

/**
 * Run without a name, in a terminal, `add` asks for what a new entry usually has, then shows the
 * line that adds the same next time (never the password).
 */
export async function add(ctx: Context, args: z.infer<typeof addArgs>): Promise<Result> {
	await openVault(ctx);
	const asking = args.name === undefined;
	if (asking && !ctx.ui.pickers) {
		throw new Error("Name the entry: `bramble add <login|note> <name>`.");
	}
	const type =
		args.type ??
		((await ctx.ui.select("Select a type", TYPE_CHOICES, "login or note")) as "login" | "note");
	const name = args.name ?? (await ctx.ui.text("Name:", "<name>")).trim();
	if (!name) throw new Error("The name can't be empty. Nothing was added.");
	let { username, urls, notes, generate: generated = false } = args;
	if (asking && type === "login") {
		username ??= (await ctx.ui.text("Username (optional):", "--username")).trim();
		if (!urls?.length) {
			const url = (await ctx.ui.text("Address (optional):", "--url")).trim();
			urls = url ? [url] : [];
		}
	}
	if (asking && type === "note") notes ??= await ctx.ui.text("Note:", "--notes");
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
			password = await ctx.ui.secret("Password (leave empty to generate one):", "--password");
			if (password === "") {
				password = undefined;
				generated = true;
			}
		}
		if (password === undefined && generated) password = await generate(DEFAULT_GENERATOR_SETTINGS);
		if (password === undefined) {
			password = await ctx.ui.secret(`Password for ${name}:`, "--password or --generate");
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
		text: `Added ${entry.name}.${generated ? " Its password was generated." : ""}`,
	};
}

export const editArgs = z.object({
	entry: z.string().optional(),
	set: z.array(z.string()).optional(),
});

const NEW_FIELD = "\u0000new";

/** Run without `--set`, in a terminal: pick the field, then type its new value. */
async function askChange(ctx: Context, entry: Entry): Promise<{ field: string; value: string }> {
	const choices = editableFields(entry).map(({ field, value }) => ({
		label: field,
		detail: value && SECRET_FIELDS.has(field) ? "hidden" : value.split("\n")[0],
		value: field,
	}));
	choices.push({ label: "New custom field", detail: "", value: NEW_FIELD });
	let field = await ctx.ui.select("Select a field", choices, "--set field=value");
	if (field === NEW_FIELD) field = (await ctx.ui.text("Field name:", "--set field=value")).trim();
	if (!field) throw new Error("The field needs a name. Nothing was changed.");
	const f = field.toLowerCase();
	if (f === "password") {
		const typed = await ctx.ui.secret("New password (leave empty to generate one):", "--set");
		return { field, value: typed || (await generate(DEFAULT_GENERATOR_SETTINGS)) };
	}
	const prompt = `New ${field}:`;
	const value = SECRET_FIELDS.has(f)
		? await ctx.ui.secret(prompt, "--set")
		: await ctx.ui.text(prompt, "--set");
	return { field, value };
}

export async function edit(ctx: Context, args: z.infer<typeof editArgs>): Promise<Result> {
	await openVault(ctx);
	const asking = !args.set?.length;
	if (asking && !ctx.ui.pickers) {
		throw new Error("Name a change: `bramble edit <entry> --set field=value`.");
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
	for (const pair of pairs) {
		const at = pair.indexOf("=");
		if (at < 1) throw new Error(`"${pair}" isn't field=value.`);
		const field = pair.slice(0, at);
		data = withField({ ...data, id: entry.id }, field, pair.slice(at + 1));
		changed.push(field);
	}
	const updated = await ctx.session.update(entry.id, { ...data, updatedAt: Date.now() });
	const shown = changed.map((f) => (SECRET_FIELDS.has(f.toLowerCase()) ? `${f} (hidden)` : f));
	return {
		data: { entry: entryJson(updated), changed },
		text: `Updated ${updated.name}: ${shown.join(", ")}.`,
	};
}

export const rmArgs = z.object({ entry: z.string().optional(), yes: z.boolean().optional() });

export async function rm(ctx: Context, args: z.infer<typeof rmArgs>): Promise<Result> {
	await openVault(ctx);
	const entry = await pickEntry(ctx, ctx.session.entries(), args.entry, "bramble rm %");
	if (!args.yes && !(await ctx.ui.confirm(`Delete ${entry.name}? [y/N]`, "--yes"))) {
		return { data: { deleted: false }, text: "Nothing was deleted." };
	}
	await ctx.session.delete(entry.id);
	return {
		data: { deleted: true, entry: { id: entry.id, name: entry.name } },
		text: `Deleted ${entry.name}.`,
	};
}
