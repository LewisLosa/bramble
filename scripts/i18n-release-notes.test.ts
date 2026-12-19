// node --test scripts/i18n-release-notes.test.ts
//
// The What's new translation: every target's note shares most of its lines, so each line goes to
// the model once per language and comes back into every note that has it, in the note's shape.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { translateNotes } from "./i18n/release-notes.mjs";

const upper = async (lines: string[]) => lines.map((l) => l.toUpperCase());

describe("translateNotes", () => {
	it("sends each line once, however many notes share it", async () => {
		const sent: string[][] = [];
		const out = await translateNotes(
			["Headline one.\n\n- Shared item.\n- Only here.", "Headline two.\n\n- Shared item."],
			async (lines: string[]) => {
				sent.push(lines);
				return upper(lines);
			},
		);
		assert.deepEqual(sent, [["Headline one.", "Shared item.", "Only here.", "Headline two."]]);
		assert.deepEqual(out, [
			"HEADLINE ONE.\n\n- SHARED ITEM.\n- ONLY HERE.",
			"HEADLINE TWO.\n\n- SHARED ITEM.",
		]);
	});

	it("keeps one list item per line when the model adds a marker or a line break", async () => {
		const out = await translateNotes(["Headline.\n\n- Item."], async () => [
			"Titel.",
			"- Eins\nzwei.",
		]);
		assert.deepEqual(out, ["Titel.\n\n- Eins zwei."]);
	});
});

describe("the app's labels a note names", () => {
	it("names each with the app's translation, not a word that only starts a sentence", async () => {
		const { labelsIn } = await import("./i18n/po.mjs");
		const words = labelsIn("de", "On Linux, turn on Fingerprint in Settings → Security.");
		assert.match(words, /"Fingerprint" is "Fingerabdruck"/);
		assert.match(words, /"Settings" is "Einstellungen"/);
		assert.doesNotMatch(words, /"On" is/);
	});
});
