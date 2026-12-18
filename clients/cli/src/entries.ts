// Entries as the command line sees them: found by name, read and written by field, searched with
// the apps' own query rules (app/screens/VaultHome/vault-search).

import {
	DEFAULT_SEARCH,
	filterAndSortEntries,
	type SearchableEntry,
	type TypeFilter,
} from "@core/app/screens/VaultHome/vault-search";
import type { CustomField, Entry, EntryData } from "@core/hooks/useVault";
import { parseTotp, totpAt } from "@core/util/totp";
import { tagKey } from "@core/vault/tags";
import type { I18n, MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { columns, padEnd } from "./columns";
import { CliError } from "./i18n";
import { shellWord } from "./shell";

/** An entry by id; else by name, ignoring case; else by the start of a name. Every match. */
export function matchEntries(entries: Entry[], query: string): Entry[] {
	const byId = entries.find((e) => e.id === query);
	if (byId) return [byId];
	const q = query.trim().toLowerCase();
	const exact = entries.filter((e) => e.name.toLowerCase() === q);
	return exact.length > 0 ? exact : entries.filter((e) => e.name.toLowerCase().startsWith(q));
}

/** Exactly one match, or an error listing what matched, with ids, so a script never acts on a guess. */
export function findEntry(entries: Entry[], query: string): Entry {
	const matches = matchEntries(entries, query);
	if (matches.length === 1) return matches[0] as Entry;
	if (matches.length === 0) throw new CliError(msg`No entry called "${query}".`);
	const list = matches.map((e) => `  ${e.name} (${e.id})`).join("\n");
	throw new CliError(msg`More than one entry matches "${query}"; name it by id:\n${list}`);
}

/** The fields each type shows, by the name `--field` and `--set` use, in display order. */
const FIELDS: Record<string, readonly string[]> = {
	login: ["username", "password", "url", "totp"],
	card: ["cardholder", "number", "expiry", "cvv", "brand"],
	note: [],
	identity: ["email", "phone", "company", "birthday"],
	"ssh-key": ["public-key", "private-key", "passphrase", "hosts"],
};

/** Fields shown masked in text output unless asked for by name. */
export const SECRET_FIELDS = new Set([
	"password",
	"cvv",
	"private-key",
	"passphrase",
	"totp-secret",
]);

function customKey(entry: Entry, key: string): CustomField | undefined {
	const k = key.toLowerCase();
	return entry.customFields?.find((f) => f.key.toLowerCase() === k);
}

/** A field's value as text, or undefined when the entry has no such field. `totp` is the code now. */
export function fieldValue(entry: Entry, field: string, now = Date.now()): string | undefined {
	const f = field.toLowerCase();
	if (f === "name") return entry.name;
	if (f === "id") return entry.id;
	if (f === "notes") return entry.notes ?? "";
	if (f === "tags") return (entry.tags ?? []).join(", ");
	switch (entry.type) {
		case "login":
			if (f === "username") return entry.username;
			if (f === "password") return entry.password;
			if (f === "url") return entry.urls[0] ?? "";
			if (f === "urls") return entry.urls.join("\n");
			if (f === "totp") return totpCode(entry, now)?.code ?? "";
			if (f === "totp-secret") return entry.totp ?? "";
			break;
		case "card":
			if (f === "cardholder") return entry.cardholderName;
			if (f === "number") return entry.number;
			if (f === "expiry")
				return entry.expMonth || entry.expYear ? `${entry.expMonth}/${entry.expYear}` : "";
			if (f === "cvv") return entry.cvv;
			if (f === "brand") return entry.brand ?? "";
			break;
		case "identity":
			if (f === "email") return entry.email ?? "";
			if (f === "phone") return entry.phone ?? "";
			if (f === "company") return entry.company ?? "";
			if (f === "birthday") return entry.birthday ?? "";
			break;
		case "ssh-key":
			if (f === "public-key") return entry.publicKey;
			if (f === "private-key") return entry.privateKey;
			if (f === "passphrase") return entry.passphrase ?? "";
			if (f === "hosts") return (entry.hosts ?? []).join("\n");
			break;
	}
	return customKey(entry, field)?.value;
}

export function totpCode(
	entry: Entry,
	now = Date.now(),
): { code: string; secondsLeft: number } | null {
	if (entry.type !== "login" || !entry.totp) return null;
	const parsed = parseTotp(entry.totp);
	if (!parsed) return null;
	const { code, secondsRemaining } = totpAt(parsed.totp, now);
	return { code, secondsLeft: secondsRemaining };
}

/** Every field with a value, in display order: what `--json` shows. */
export function entryFields(entry: Entry): { field: string; value: string }[] {
	const out: { field: string; value: string }[] = [];
	for (const field of FIELDS[entry.type] ?? []) {
		const value =
			field === "totp"
				? entry.type === "login"
					? (entry.totp ?? "")
					: ""
				: fieldValue(entry, field);
		if (value) out.push({ field: field === "totp" ? "totp-secret" : field, value });
	}
	for (const f of entry.customFields ?? []) out.push({ field: f.key, value: f.value });
	if (entry.notes) out.push({ field: "notes", value: entry.notes });
	if (entry.tags?.length) out.push({ field: "tags", value: entry.tags.join(", ") });
	return out;
}

/** The fields `get` has a flag of its own for, by field name: the flag, and the error without one. */
const GET_FLAGS: Record<string, { flag: string; missing(entryName: string): MessageDescriptor }> = {
	password: { flag: "--password", missing: (entryName) => msg`${entryName} has no password.` },
	username: { flag: "--username", missing: (entryName) => msg`${entryName} has no username.` },
	urls: { flag: "--website", missing: (entryName) => msg`${entryName} has no website.` },
	totp: { flag: "--totp", missing: (entryName) => msg`${entryName} has no 2FA code.` },
	notes: { flag: "--notes", missing: (entryName) => msg`${entryName} has no notes.` },
};

/** How to ask `get` for just this field. */
export function fieldFlag(field: string): string {
	return GET_FLAGS[field.toLowerCase()]?.flag ?? `--field ${shellWord(field)}`;
}

/** The error for an entry without the field asked for. */
export function noSuchField(entry: Entry, field: string): CliError {
	const entryName = entry.name;
	const missing = GET_FLAGS[field.toLowerCase()]?.missing;
	return new CliError(missing ? missing(entryName) : msg`${entryName} has no field "${field}".`);
}

const LABELS: Record<string, MessageDescriptor> = {
	username: msg`Username`,
	password: msg`Password`,
	cardholder: msg`Cardholder`,
	number: msg({ message: "Number", comment: "A payment card's number" }),
	expiry: msg`Expiry`,
	cvv: msg`CVV`,
	brand: msg({ message: "Brand", comment: "A payment card's brand, such as Visa" }),
	email: msg`Email`,
	phone: msg`Phone`,
	company: msg`Company`,
	birthday: msg`Birthday`,
	"public-key": msg`Public key`,
	"private-key": msg`Private key`,
	passphrase: msg`Passphrase`,
	hosts: msg({ message: "Hosts", comment: "The servers an SSH key is for" }),
};

const MASK = "••••••••";

/**
 * What `get` shows with no field named: each field with a value under its label, a secret masked
 * beside the flag that prints it, and a login's 2FA code rather than its key.
 */
export function entryView(entry: Entry, i18n: I18n, now = Date.now()): string {
	const rows: [string, string][] = [];
	const masked = (field: string) => `${MASK}  (${fieldFlag(field)})`;
	for (const field of FIELDS[entry.type] ?? []) {
		if (field === "url" && entry.type === "login") {
			if (entry.urls.length) {
				const label = entry.urls.length > 1 ? msg`Websites` : msg`Website`;
				rows.push([i18n._(label), entry.urls.join("\n")]);
			}
			continue;
		}
		if (field === "totp") {
			const current = totpCode(entry, now);
			if (current) {
				const { code, secondsLeft } = current;
				rows.push([i18n._(msg`2FA code`), i18n._(msg`${code}  (${secondsLeft} s left)`)]);
			}
			continue;
		}
		const value = fieldValue(entry, field);
		if (!value) continue;
		const known = LABELS[field];
		const label = known ? i18n._(known) : field;
		if (field === "number") rows.push([label, `•••• ${value.slice(-4)}  (${fieldFlag(field)})`]);
		else rows.push([label, SECRET_FIELDS.has(field) ? masked(field) : value]);
	}
	for (const f of entry.customFields ?? []) {
		if (f.value) rows.push([f.key, f.hidden || f.type === "codes" ? masked(f.key) : f.value]);
	}
	if (entry.notes) rows.push([i18n._(msg`Notes`), entry.notes]);
	if (entry.tags?.length) rows.push([i18n._(msg`Tags`), entry.tags.join(", ")]);

	const width = Math.max(0, ...rows.map(([label]) => columns(label)));
	const lines = [entry.name];
	for (const [label, value] of rows) {
		const [first, ...more] = value.split("\n");
		lines.push(`  ${padEnd(label, width)}  ${first}`);
		for (const line of more) lines.push(`  ${" ".repeat(width)}  ${line}`);
	}
	return lines.join("\n");
}

/**
 * What `edit` offers to change, with what each holds now: the name, the type's fields (set or
 * not), the custom fields, notes and tags.
 */
export function editableFields(entry: Entry): { field: string; value: string }[] {
	const own = (FIELDS[entry.type] ?? []).map((f) => (f === "totp" ? "totp-secret" : f));
	const custom = (entry.customFields ?? []).map((f) => f.key);
	return ["name", ...own, ...custom, "notes", "tags"].map((field) => ({
		field,
		value: fieldValue(entry, field) ?? "",
	}));
}

/** The entry for `--json`: its fields by name, and none of what the vault keeps for itself. */
export function entryJson(entry: Entry): Record<string, unknown> {
	const fields: Record<string, string> = {};
	for (const { field, value } of entryFields(entry)) fields[field] = value;
	return {
		id: entry.id,
		type: entry.type,
		name: entry.name,
		...(entry.type === "login" && { urls: entry.urls }),
		fields,
		...(entry.createdAt !== undefined && { createdAt: entry.createdAt }),
		...(entry.updatedAt !== undefined && { updatedAt: entry.updatedAt }),
	};
}

/** One line for a list. */
export function entrySummary(entry: Entry): {
	id: string;
	type: string;
	name: string;
	detail: string;
} {
	const detail =
		entry.type === "login"
			? [entry.username, entry.urls[0]].filter(Boolean).join("  ")
			: entry.type === "card"
				? `•••• ${entry.number.slice(-4)}`
				: "";
	return { id: entry.id, type: entry.type, name: entry.name, detail };
}

/**
 * `--set field=value` on a copy of the entry. Known fields of its type by name; any other name sets
 * a custom field of that name. `url` replaces the first address, `urls` all of them (one per comma).
 */
export function withField(entry: Entry, field: string, value: string): EntryData {
	const { id: _id, ...data } = entry;
	const f = field.toLowerCase();
	if (f === "name") return { ...data, name: value };
	if (f === "notes") return { ...data, notes: value };
	if (f === "tags") return { ...data, tags: splitList(value) };
	switch (data.type) {
		case "login":
			if (f === "username") return { ...data, username: value };
			if (f === "password") return { ...data, password: value };
			if (f === "url") return { ...data, urls: [value, ...data.urls.slice(1)].filter(Boolean) };
			if (f === "urls") return { ...data, urls: splitList(value) };
			if (f === "totp" || f === "totp-secret") return { ...data, totp: value };
			break;
		case "card":
			if (f === "cardholder") return { ...data, cardholderName: value };
			if (f === "number") return { ...data, number: value };
			if (f === "cvv") return { ...data, cvv: value };
			if (f === "brand") return { ...data, brand: value };
			if (f === "expiry") {
				const [m = "", y = ""] = value.split("/");
				return { ...data, expMonth: m.trim(), expYear: y.trim() };
			}
			break;
		case "identity":
			if (f === "email" || f === "phone" || f === "company" || f === "birthday") {
				return { ...data, [f]: value };
			}
			break;
		case "ssh-key":
			if (f === "public-key") return { ...data, publicKey: value };
			if (f === "private-key") return { ...data, privateKey: value };
			if (f === "passphrase") return { ...data, passphrase: value };
			if (f === "hosts") return { ...data, hosts: splitList(value) };
			break;
	}
	const fields = [...(data.customFields ?? [])];
	const at = fields.findIndex((c) => c.key.toLowerCase() === f);
	if (at === -1) fields.push({ key: field, value });
	else fields[at] = { ...(fields[at] as CustomField), value };
	return { ...data, customFields: fields };
}

function splitList(value: string): string[] {
	return value
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}

interface Searchable extends SearchableEntry {
	entry: Entry;
}

function searchable(entry: Entry): Searchable {
	const lower = (parts: (string | undefined)[]) => parts.filter(Boolean).join(" ").toLowerCase();
	const name = entry.name.toLowerCase();
	const detail = lower([
		...(entry.type === "login" ? [entry.username, ...entry.urls] : []),
		...(entry.type === "identity" ? [entry.email, entry.phone, entry.company] : []),
		...(entry.type === "card" ? [entry.cardholderName, entry.brand] : []),
		...(entry.customFields ?? []).filter((f) => !f.hidden).map((f) => `${f.key} ${f.value}`),
	]);
	const notes = (entry.notes ?? "").toLowerCase();
	return {
		entry,
		id: entry.id,
		name: entry.name,
		type: entry.type,
		searchText: [name, detail, notes].join(" "),
		searchTiers: [name, detail, notes],
		createdAt: entry.createdAt,
		updatedAt: entry.updatedAt,
		lastUsedAt: entry.lastUsedAt,
		archived: entry.archivedAt !== undefined,
		tagKeys: entry.tags?.map(tagKey),
	};
}

/** Live entries matching `query` (the apps' syntax, `#tag` included) and `type`, best first. */
export function searchEntries(entries: Entry[], query: string, type: TypeFilter = "all"): Entry[] {
	const items = entries.map(searchable);
	return filterAndSortEntries(items, { ...DEFAULT_SEARCH, q: query, type }).map((i) => i.entry);
}
