// The questions a command can ask while it runs, answered on the client's terminal (docs/cli.md,
// "Processes"). Without a terminal each one fails, naming the flag that answers it instead.

import type { I18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { invoke } from "./host";
import { CliError } from "./i18n";

/** One row of a picker: what it shows, and what choosing it answers. */
export interface Choice {
	label: string;
	detail?: string;
	value: string;
}

export interface Ui {
	readonly interactive: boolean;
	/** Whether a missing argument may be picked from a list: a terminal, and not `--json`. */
	readonly pickers: boolean;
	/** The interactive mode's picker (docs/cli.md, "Interactive mode"). Resolves with a value. */
	select(prompt: string, choices: Choice[], flag: string): Promise<string>;
	/** Typed without echo: the master password. */
	secret(prompt: string, flag: string): Promise<string>;
	/** A yes/no question, without its `[y/N]`: the terminal's language decides the letter. */
	confirm(prompt: string, flag: string): Promise<boolean>;
	text(prompt: string, flag: string): Promise<string>;
	/** A line shown while the command goes on (progress, the pairing symbols). */
	say(line: string): Promise<void>;
	/** Whether whoever ran the command is still there: a wait on the network checks, so a closed
	 * terminal ends it rather than holding the agent. */
	alive(): Promise<boolean>;
}

/** `what` is the question, already in the terminal's language. */
export class NeedsTerminal extends CliError {
	constructor(question: string, flag: string) {
		super(msg`${question} needs a terminal to ask. Pass ${flag} instead.`);
	}
}

/** Lower case without accents, so "Si" answers as "sí" does. */
const plain = (s: string) => s.trim().toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");

/** "yes" in the terminal's language, its first letter as the short answer: [y/N], [j/N], [s/N]. */
export function yesWords(i18n: I18n): { short: string; accepted: Set<string> } {
	const yes = i18n._(
		msg({
			message: "yes",
			comment:
				"The answer to a yes/no question. Its first letter is the short answer, as y in [y/N].",
		}),
	);
	const short = [...yes][0] ?? "y";
	return { short, accepted: new Set(["y", "yes", plain(yes), plain(short)]) };
}

export function terminalUi(i18n: I18n, interactive: boolean, pickers = false): Ui {
	const ask = async (
		kind: "secret" | "confirm" | "text",
		prompt: string,
		flag: string,
		shown = prompt,
	) => {
		if (!interactive) throw new NeedsTerminal(prompt.replace(/[:?]\s*$/, ""), flag);
		return (await invoke<{ answer: string }>("ui_ask", { kind, prompt: shown })).answer;
	};
	return {
		interactive,
		pickers: interactive && pickers,
		select: async (prompt, choices, flag) => {
			if (!(interactive && pickers)) throw new NeedsTerminal(prompt, flag);
			const shown = choices.map((c) => ({
				label: c.label,
				detail: c.detail ?? "",
				value: c.value,
			}));
			return (
				await invoke<{ answer: string }>("ui_ask", { kind: "select", prompt, choices: shown })
			).answer;
		},
		secret: (prompt, flag) => ask("secret", prompt, flag),
		confirm: async (prompt, flag) => {
			const { short, accepted } = yesWords(i18n);
			return accepted.has(plain(await ask("confirm", prompt, flag, `${prompt} [${short}/N]`)));
		},
		text: (prompt, flag) => ask("text", prompt, flag),
		say: async (line) => {
			await invoke<null>("ui_say", { line });
		},
		alive: () => invoke<boolean>("ui_alive").catch(() => false),
	};
}
