// config: the command-line app's own settings, kept in meta.json under `cli.` keys, so they sit
// apart from the apps' own when the folder is the desktop app's. See docs/cli.md, "Config".

import { z } from "@core/zod";
import type { MessageDescriptor } from "@lingui/core";
import { msg, plural } from "@lingui/core/macro";
import { CliError } from "../i18n";
import type { Context, Result } from "./context";

interface Setting {
	/** Its key in meta.json. The agent reads `cli.idleLockMinutes` too (src-rust/src/agent). */
	key: string;
	about: MessageDescriptor;
	/** A value with its unit ("15 minutes"). */
	amount(value: number): MessageDescriptor;
	/** Why a value was refused, with the bounds. */
	bounds(min: number, max: number): MessageDescriptor;
	fallback: number;
	min: number;
	max: number;
}

export const SETTINGS: Record<string, Setting> = {
	"idle-lock": {
		key: "cli.idleLockMinutes",
		about: msg`How long an unlocked vault stays open with nothing asked of it`,
		amount: (value) => msg`${plural(value, { one: "# minute", other: "# minutes" })}`,
		bounds: (min, max) => msg`idle-lock takes whole minutes from ${min} to ${max}.`,
		fallback: 15,
		// A day at most: an agent holding the key until logout is a standing risk, so no "never".
		min: 1,
		max: 1440,
	},
};

const NAMES = Object.keys(SETTINGS).join(", ");

export const configArgs = z.object({ key: z.string().optional(), value: z.string().optional() });

async function current(ctx: Context, setting: Setting): Promise<number> {
	const stored = await ctx.storage.getMeta<number>(setting.key);
	return Number.isInteger(stored) ? (stored as number) : setting.fallback;
}

export async function config(ctx: Context, args: z.infer<typeof configArgs>): Promise<Result> {
	if (args.key === undefined) {
		const values: Record<string, number> = {};
		const lines: string[] = [];
		for (const [name, setting] of Object.entries(SETTINGS)) {
			const value = await current(ctx, setting);
			values[name] = value;
			const { min, max } = setting;
			const about = ctx.i18n._(setting.about);
			lines.push(
				`${name}  ${ctx.i18n._(setting.amount(value))}  ${ctx.i18n._(msg`${about} (${min} to ${max})`)}`,
			);
		}
		return { data: { config: values }, text: lines.join("\n") };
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
	const value = Number(args.value.trim());
	if (!Number.isInteger(value) || value < setting.min || value > setting.max) {
		throw new CliError(setting.bounds(setting.min, setting.max));
	}
	await ctx.storage.setMeta(setting.key, value);
	const settingName = args.key;
	const amount = ctx.i18n._(setting.amount(value));
	return {
		data: { key: settingName, value },
		text: ctx.i18n._(msg`${settingName} is ${amount}.`),
	};
}
