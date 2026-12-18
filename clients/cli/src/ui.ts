// The questions a command can ask while it runs, answered on the client's terminal (docs/cli.md,
// "Processes"). Without a terminal each one fails, naming the flag that answers it instead.

import { invoke } from "./host";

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
	confirm(prompt: string, flag: string): Promise<boolean>;
	text(prompt: string, flag: string): Promise<string>;
	/** A line shown while the command goes on (progress, the pairing symbols). */
	say(line: string): Promise<void>;
	/** Whether whoever ran the command is still there: a wait on the network checks, so a closed
	 * terminal ends it rather than holding the agent. */
	alive(): Promise<boolean>;
}

export class NeedsTerminal extends Error {
	constructor(what: string, flag: string) {
		super(`${what} needs a terminal to ask. Pass ${flag} instead.`);
	}
}

export function terminalUi(interactive: boolean, pickers = false): Ui {
	const ask = async (kind: "secret" | "confirm" | "text", prompt: string, flag: string) => {
		if (!interactive) throw new NeedsTerminal(prompt.replace(/[:?]\s*$/, ""), flag);
		return (await invoke<{ answer: string }>("ui_ask", { kind, prompt })).answer;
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
		confirm: async (prompt, flag) => /^y(es)?$/i.test((await ask("confirm", prompt, flag)).trim()),
		text: (prompt, flag) => ask("text", prompt, flag),
		say: async (line) => {
			await invoke<null>("ui_say", { line });
		},
		alive: () => invoke<boolean>("ui_alive").catch(() => false),
	};
}
