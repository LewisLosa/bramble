// The questions a command can ask while it runs, answered on the client's terminal (docs/cli.md,
// "Processes"). Without a terminal each one fails, naming the flag that answers it instead.

import { invoke } from "./host";

export interface Ui {
	readonly interactive: boolean;
	/** Typed without echo: the master password. */
	secret(prompt: string, flag: string): Promise<string>;
	confirm(prompt: string, flag: string): Promise<boolean>;
	text(prompt: string, flag: string): Promise<string>;
	/** A line shown while the command goes on (progress, the pairing symbols). */
	say(line: string): Promise<void>;
}

export class NeedsTerminal extends Error {
	constructor(what: string, flag: string) {
		super(`${what} needs a terminal to ask. Pass ${flag} instead.`);
	}
}

export function terminalUi(interactive: boolean): Ui {
	const ask = async (kind: "secret" | "confirm" | "text", prompt: string, flag: string) => {
		if (!interactive) throw new NeedsTerminal(prompt.replace(/[:?]\s*$/, ""), flag);
		return (await invoke<{ answer: string }>("ui_ask", { kind, prompt })).answer;
	};
	return {
		interactive,
		secret: (prompt, flag) => ask("secret", prompt, flag),
		confirm: async (prompt, flag) => /^y(es)?$/i.test((await ask("confirm", prompt, flag)).trim()),
		text: (prompt, flag) => ask("text", prompt, flag),
		say: async (line) => {
			await invoke<null>("ui_say", { line });
		},
	};
}
