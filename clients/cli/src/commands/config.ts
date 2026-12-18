// config: the command-line app's own settings, kept in meta.json under `cli.` keys, so they sit
// apart from the apps' own when the folder is the desktop app's. See docs/cli.md, "Config".

import { z } from "@core/zod";
import type { Context, Result } from "./context";

interface Setting {
	/** Its key in meta.json. The agent reads `cli.idleLockMinutes` too (src-rust/src/agent). */
	key: string;
	about: string;
	unit: string;
	fallback: number;
	min: number;
	max: number;
}

export const SETTINGS: Record<string, Setting> = {
	"idle-lock": {
		key: "cli.idleLockMinutes",
		about: "How long an unlocked vault stays open with nothing asked of it",
		unit: "minutes",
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
			values[name] = await current(ctx, setting);
			lines.push(
				`${name}  ${values[name]} ${setting.unit}  ${setting.about} (${setting.min} to ${setting.max})`,
			);
		}
		return { data: { config: values }, text: lines.join("\n") };
	}
	const setting = Object.hasOwn(SETTINGS, args.key) ? SETTINGS[args.key] : undefined;
	if (!setting) throw new Error(`There's no setting called "${args.key}". Settings: ${NAMES}.`);
	if (args.value === undefined) {
		const value = await current(ctx, setting);
		return { data: { key: args.key, value }, text: String(value) };
	}
	const value = Number(args.value.trim());
	if (!Number.isInteger(value) || value < setting.min || value > setting.max) {
		throw new Error(
			`${args.key} takes whole ${setting.unit} from ${setting.min} to ${setting.max}.`,
		);
	}
	await ctx.storage.setMeta(setting.key, value);
	return { data: { key: args.key, value }, text: `${args.key} is ${value} ${setting.unit}.` };
}
