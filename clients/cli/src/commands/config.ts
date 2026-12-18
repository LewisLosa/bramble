// config: the command-line app's own settings, kept in meta.json under `cli.` keys, so they sit
// apart from the apps' own when the folder is the desktop app's. See docs/cli.md, "Config".

import { locales } from "@core/i18n";
import { z } from "@core/zod";
import type { I18n, MessageDescriptor } from "@lingui/core";
import { msg, plural } from "@lingui/core/macro";
import { columns, padEnd } from "../columns";
import { CliError } from "../i18n";
import type { Context, Result } from "./context";

type Value = number | string;

interface Setting {
	/** Its key in meta.json; the Rust half reads both of these too (src-rust/src/agent, i18n.rs). */
	key: string;
	about: MessageDescriptor;
	fallback: Value;
	/** Whether a stored value is one it takes: one edited by hand otherwise reads as the fallback. */
	takes(stored: unknown): stored is Value;
	/** `config <name> <value>`'s value as stored, or a CliError saying what it takes. */
	parse(typed: string): Value;
	/** The value as a person reads it: "15 minutes", "auto". */
	shown(i18n: I18n, value: Value): string;
	/** What it can be, after its description in the list. */
	range(i18n: I18n): string;
}

/** A day at most: an agent holding the key until logout is a standing risk, so no "never". */
const IDLE_LOCK = { min: 1, max: 1440 };

/** "auto" follows the terminal; the rest are the languages the apps ship (core's `locales`). */
const LANGUAGES = ["auto", ...Object.keys(locales)];

/**
 * A shipped language by its code, any case; by the language alone ("pt" is pt-BR); or by the name it
 * goes by in itself, as the apps' language picker shows it ("Deutsch", "한국어").
 */
function language(typed: string): string | undefined {
	const want = typed.trim().toLowerCase().replace("_", "-");
	const base = (code: string) => code.toLowerCase().split("-")[0];
	const named = Object.entries(locales).find(([, name]) => name.toLowerCase() === want)?.[0];
	return (
		LANGUAGES.find((code) => code.toLowerCase() === want) ??
		named ??
		LANGUAGES.find((code) => base(code) === base(want))
	);
}

export const SETTINGS: Record<string, Setting> = {
	"idle-lock": {
		key: "cli.idleLockMinutes",
		about: msg`How long an unlocked vault stays open with nothing asked of it`,
		fallback: 15,
		takes: (stored): stored is number =>
			Number.isInteger(stored) &&
			(stored as number) >= IDLE_LOCK.min &&
			(stored as number) <= IDLE_LOCK.max,
		parse(typed) {
			const value = Number(typed.trim());
			if (!this.takes(value)) {
				const { min, max } = IDLE_LOCK;
				throw new CliError(msg`idle-lock takes whole minutes from ${min} to ${max}.`);
			}
			return value;
		},
		shown: (i18n, value) =>
			i18n._(msg`${plural(value as number, { one: "# minute", other: "# minutes" })}`),
		range: (i18n) => {
			const { min, max } = IDLE_LOCK;
			return i18n._(msg`${min} to ${max}`);
		},
	},
	language: {
		key: "cli.language",
		about: msg`The language bramble speaks; auto follows the terminal's`,
		fallback: "auto",
		takes: (stored): stored is string => typeof stored === "string" && LANGUAGES.includes(stored),
		parse(typed) {
			const found = language(typed);
			if (!found) {
				const languages = LANGUAGES.join(", ");
				throw new CliError(msg`There's no language called "${typed}". Languages: ${languages}.`);
			}
			return found;
		},
		shown: (_, value) => String(value),
		range: () => LANGUAGES.join(", "),
	},
};

const NAMES = Object.keys(SETTINGS).join(", ");

export const configArgs = z.object({ key: z.string().optional(), value: z.string().optional() });

async function current(ctx: Context, setting: Setting): Promise<Value> {
	const stored = await ctx.storage.getMeta<unknown>(setting.key);
	return setting.takes(stored) ? stored : setting.fallback;
}

export async function config(ctx: Context, args: z.infer<typeof configArgs>): Promise<Result> {
	if (args.key === undefined) {
		const values: Record<string, Value> = {};
		const rows: [string, string, string][] = [];
		for (const [name, setting] of Object.entries(SETTINGS)) {
			const value = await current(ctx, setting);
			values[name] = value;
			const about = ctx.i18n._(setting.about);
			const range = setting.range(ctx.i18n);
			rows.push([name, setting.shown(ctx.i18n, value), ctx.i18n._(msg`${about} (${range})`)]);
		}
		const names = Math.max(...rows.map(([name]) => columns(name)));
		const shown = Math.max(...rows.map(([, value]) => columns(value)));
		const text = rows
			.map(([name, value, about]) => `${padEnd(name, names)}  ${padEnd(value, shown)}  ${about}`)
			.join("\n");
		return { data: { config: values }, text };
	}
	const setting = Object.hasOwn(SETTINGS, args.key) ? SETTINGS[args.key] : undefined;
	if (!setting) {
		const settingName = args.key;
		const settingNames = NAMES;
		throw new CliError(msg`There's no setting called "${settingName}". Settings: ${settingNames}.`);
	}
	if (args.value === undefined) {
		const value = await current(ctx, setting);
		return { data: { key: args.key, value }, text: String(value) };
	}
	const value = setting.parse(args.value);
	await ctx.storage.setMeta(setting.key, value);
	const settingName = args.key;
	const amount = setting.shown(ctx.i18n, value);
	return {
		data: { key: settingName, value },
		text: ctx.i18n._(msg`${settingName} is ${amount}.`),
	};
}
