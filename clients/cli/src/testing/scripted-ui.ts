// A terminal that answers from a script, for command tests. Without answers it behaves as no
// terminal at all, as a script or a pipe would.

import { NeedsTerminal, type Ui } from "../ui";

export function scriptedUi(answers: string[] = []): Ui & { asked: string[]; said: string[] } {
	const asked: string[] = [];
	const said: string[] = [];
	const interactive = answers.length > 0;
	const next = async (prompt: string, flag: string) => {
		if (!interactive) throw new NeedsTerminal(prompt.replace(/[:?]\s*$/, ""), flag);
		asked.push(prompt);
		const answer = answers.shift();
		if (answer === undefined) throw new Error(`unscripted question: ${prompt}`);
		return answer;
	};
	return {
		interactive,
		asked,
		said,
		secret: next,
		text: next,
		confirm: async (prompt, flag) => /^y/i.test(await next(prompt, flag)),
		say: async (line) => {
			said.push(line);
		},
	};
}
