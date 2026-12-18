// A terminal that answers from a script, for command tests. Without answers it behaves as no
// terminal at all, as a script or a pipe would.

import { NeedsTerminal, type Ui } from "../ui";

/** A select is answered by a choice's label. `pickers: false` plays a terminal with `--json`. */
export function scriptedUi(
	answers: string[] = [],
	{ pickers = true }: { pickers?: boolean } = {},
): Ui & { asked: string[]; said: string[] } {
	const asked: string[] = [];
	const said: string[] = [];
	const interactive = answers.length > 0;
	const next = async (prompt: string, flag: string, shown = prompt) => {
		if (!interactive) throw new NeedsTerminal(prompt.replace(/[:?]\s*$/, ""), flag);
		asked.push(shown);
		const answer = answers.shift();
		if (answer === undefined) throw new Error(`unscripted question: ${prompt}`);
		return answer;
	};
	return {
		interactive,
		pickers: interactive && pickers,
		asked,
		said,
		select: async (prompt, choices, flag) => {
			if (!(interactive && pickers)) throw new NeedsTerminal(prompt, flag);
			const label = await next(prompt, flag);
			const choice = choices.find((c) => c.label === label);
			if (!choice)
				throw new Error(`no choice "${label}" among ${choices.map((c) => c.label).join(", ")}`);
			return choice.value;
		},
		secret: next,
		text: next,
		// As an English terminal shows it (ui.ts, `terminalUi`).
		confirm: async (prompt, flag) => /^y/i.test(await next(prompt, flag, `${prompt} [y/N]`)),
		say: async (line) => {
			said.push(line);
		},
		alive: async () => true,
	};
}
