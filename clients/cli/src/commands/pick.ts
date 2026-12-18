// Choosing what a command acts on when it wasn't named, or was named ambiguously: from a picker in a
// terminal, as `vp` does; otherwise the error that says what to pass. See docs/cli.md, "Interactive
// mode".

import type { Entry } from "@core/hooks/useVault";
import { entrySummary, findEntry, matchEntries } from "../entries";
import { findVault, type VaultSummary } from "../session/vaults";
import type { Context } from "./context";

/** As a shell would need it typed. */
export function shellWord(word: string): string {
	return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

export async function tip(ctx: Context, line: string): Promise<void> {
	await ctx.ui.say(`Tip: run this directly with \`${line}\``);
}

/**
 * What a command was run without, typed at the terminal in the interactive mode. Otherwise `error`,
 * which says what to pass.
 */
export async function askFor(ctx: Context, prompt: string, error: string): Promise<string> {
	if (!ctx.ui.pickers) throw new Error(error);
	return ctx.ui.text(prompt, error);
}

/** How a tip names `entry`: by name when that is unambiguous, else by id. */
export function entryWord(entries: Entry[], entry: Entry): string {
	return shellWord(matchEntries(entries, entry.name).length === 1 ? entry.name : entry.id);
}

/**
 * The entry `query` names, or the one picked from `entries` (all of them, or those it matched).
 * `command` is how the tip shows the line to type next time, with the entry in place of `%`; a
 * command that asks more after this shows its own tip at the end instead (`tip: false`).
 */
export async function pickEntry(
	ctx: Context,
	entries: Entry[],
	query: string | undefined,
	command: string,
	{ tip: showTip = true } = {},
): Promise<Entry> {
	if (query !== undefined && !ctx.ui.pickers) return findEntry(entries, query);
	const among = query === undefined ? entries : matchEntries(entries, query);
	// A name that matches one entry is that entry. With none named, the picker shows even for one:
	// a password manager shouldn't print a secret nobody chose.
	if (query !== undefined && among.length === 1) return among[0] as Entry;
	if (among.length === 0) {
		throw new Error(query === undefined ? "No entries." : `No entry called "${query}".`);
	}
	if (!ctx.ui.pickers) throw new Error(`Name an entry: \`${command.replace("%", "<entry>")}\`.`);
	const choices = among.map((e) => {
		const s = entrySummary(e);
		return { label: s.name, detail: s.detail, value: s.id };
	});
	const id = await ctx.ui.select("Select an entry", choices, "an entry's name");
	const entry = among.find((e) => e.id === id) as Entry;
	if (showTip) await tip(ctx, command.replace("%", entryWord(entries, entry)));
	return entry;
}

/** The vault `query` names, or the one picked from `vaults`. */
export async function pickVault(
	ctx: Context,
	vaults: VaultSummary[],
	query: string | undefined,
	command: string,
): Promise<VaultSummary> {
	if (query !== undefined) return findVault(vaults, query);
	if (vaults.length === 0) {
		throw new Error("There's no vault on this device yet. Create one with `bramble init`.");
	}
	if (vaults.length === 1) return vaults[0] as VaultSummary;
	if (!ctx.ui.pickers) {
		throw new Error(
			`Name a vault, by number or name: \`${command.replace("%", "<vault>")}\` (\`bramble vault list\` shows them).`,
		);
	}
	const choices = vaults.map((v) => ({ label: `${v.number}  ${v.name}`, value: v.id }));
	const id = await ctx.ui.select("Select a vault", choices, "a vault's name");
	const vault = vaults.find((v) => v.id === id) as VaultSummary;
	await tip(ctx, command.replace("%", shellWord(vault.name)));
	return vault;
}
