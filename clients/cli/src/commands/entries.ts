// list, search, get, totp, add, edit, rm.

import type { EntryData } from "@core/hooks/useVault";
import { DEFAULT_GENERATOR_SETTINGS, generate } from "@core/util/password-gen";
import { z } from "@core/zod";
import {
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
import { pickEntry, shellWord } from "./pick";

const TYPES = ["all", "login", "card", "note", "ssh-key", "identity"] as const;

function table(rows: { name: string; detail: string }[]): string {
	const width = Math.min(40, Math.max(0, ...rows.map((r) => r.name.length)));
	return rows.map((r) => (r.detail ? `${r.name.padEnd(width)}  ${r.detail}` : r.name)).join("\n");
}

export const listArgs = z.object({ type: z.enum(TYPES).optional() });

export async function list(ctx: Context, args: z.infer<typeof listArgs>): Promise<Result> {
	await openVault(ctx);
	const found = searchEntries(ctx.session.entries(), "", args.type ?? "all").map(entrySummary);
	return { data: { entries: found }, text: found.length ? table(found) : "No entries." };
}

export const searchArgs = z.object({ query: z.string(), type: z.enum(TYPES).optional() });

export async function search(ctx: Context, args: z.infer<typeof searchArgs>): Promise<Result> {
	await openVault(ctx);
	const found = searchEntries(ctx.session.entries(), args.query, args.type ?? "all").map(
		entrySummary,
	);
	return { data: { entries: found }, text: found.length ? table(found) : "No matches." };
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
	type: z.enum(["login", "note"]),
	name: z.string().min(1),
	username: z.string().optional(),
	urls: z.array(z.string()).optional(),
	password: z.string().optional(),
	generate: z.boolean().optional(),
	notes: z.string().optional(),
	totp: z.string().optional(),
	tags: z.array(z.string()).optional(),
});

export async function add(ctx: Context, args: z.infer<typeof addArgs>): Promise<Result> {
	await openVault(ctx);
	const base = {
		name: args.name,
		...(args.notes && { notes: args.notes }),
		...(args.tags?.length && { tags: args.tags }),
		createdAt: Date.now(),
		updatedAt: Date.now(),
	};
	let data: EntryData;
	if (args.type === "login") {
		let password = args.password;
		if (password === undefined && args.generate)
			password = await generate(DEFAULT_GENERATOR_SETTINGS);
		if (password === undefined) {
			password = await ctx.ui.secret(`Password for ${args.name}:`, "--password or --generate");
		}
		data = {
			...base,
			type: "login",
			username: args.username ?? "",
			password,
			urls: args.urls ?? [],
			...(args.totp && { totp: args.totp }),
		};
	} else {
		data = { ...base, type: "note" };
	}
	const entry = await ctx.session.add(data);
	return {
		data: { entry: entryJson(entry) },
		text: `Added ${entry.name}.${args.generate ? " Its password was generated." : ""}`,
	};
}

export const editArgs = z.object({
	entry: z.string().optional(),
	set: z.array(z.string()).min(1),
});

export async function edit(ctx: Context, args: z.infer<typeof editArgs>): Promise<Result> {
	await openVault(ctx);
	const sets = args.set.map((pair) => ` --set ${shellWord(pair)}`).join("");
	const entry = await pickEntry(ctx, ctx.session.entries(), args.entry, `bramble edit %${sets}`);
	let data: EntryData = entry;
	const changed: string[] = [];
	for (const pair of args.set) {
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
