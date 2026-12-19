// Release notes adapter: translates the "What's new" card's text (docs/whats-new.md),
// release-notes/en/<target>.md, into release-notes/<code>/<target>.md. Whole-file staleness
// comes from source-hash: a locale is rewritten when the English it came from changed. The
// front matter is copied, not translated, so a translation names the release its English does.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RELEASE_NOTES_DIR, SOURCE } from "./locales.mjs";
import { forEachLocale, translateBatch } from "./ollama.mjs";
import { labelsIn, termsFor } from "./po.mjs";
import { flushSources, recordSource, sourceChanged } from "./source-hash.mjs";

const RULES =
	"These are the lines of release notes shown inside the app: headlines and list items. " +
	"Translate each as one line. Keep product and service names (Bramble, Firefox, Safari, " +
	"1Password, KeePass, KeePassXC, Google Drive, Dropbox, Catppuccin, mSecure) as they are.";

/** The front matter block and the text under it. */
export function splitFrontMatter(md) {
	const m = md.match(/^---\n[\s\S]*?\n---\n/);
	return m ? { front: m[0], body: md.slice(m[0].length).trim() } : { front: "", body: md.trim() };
}

const text = (line) => line.replace(/^- /, "");

/**
 * Translate note bodies line by line. Most lines are shared between targets, so each distinct
 * line goes to `translate` once and comes back into every body that has it, in that body's
 * shape: the list markers and blank lines are the English's, never the model's.
 */
export async function translateNotes(bodies, translate) {
	const lines = [...new Set(bodies.flatMap((body) => body.split("\n").filter(Boolean).map(text)))];
	const out = await translate(lines);
	const translated = new Map(lines.map((line, i) => [line, text(out[i].trim()).replace(/\s*\n\s*/g, " ")]));
	return bodies.map((body) =>
		body
			.split("\n")
			.map((line) => line && `${line.startsWith("- ") ? "- " : ""}${translated.get(text(line))}`)
			.join("\n"),
	);
}

export async function run() {
	console.log("• Release notes (the What's new card)");
	const src = join(RELEASE_NOTES_DIR, SOURCE);
	if (!existsSync(src)) {
		console.log(`  no ${SOURCE}/ source — skipping`);
		return;
	}
	const sources = readdirSync(src)
		.filter((f) => f.endsWith(".md"))
		.map((file) => ({ file, en: readFileSync(join(src, file), "utf8") }));
	try {
		await forEachLocale(async ({ code, name }) => {
			mkdirSync(join(RELEASE_NOTES_DIR, code), { recursive: true });
			const stale = sources
				.map((s) => ({ ...s, target: join(RELEASE_NOTES_DIR, code, s.file) }))
				.filter(({ target, en }) => !existsSync(target) || sourceChanged(target, en));
			if (!stale.length) {
				console.log(`  ${code}: up to date`);
				return;
			}
			const notes = stale.map(({ en }) => splitFrontMatter(en));
			const words = [termsFor(code), labelsIn(code, notes.map((n) => n.body).join("\n"))];
			const bodies = await translateNotes(
				notes.map((n) => n.body),
				(lines) => translateBatch([name, RULES, ...words].filter(Boolean).join(" "), lines),
			);
			stale.forEach(({ target, en }, i) => {
				writeFileSync(target, `${notes[i].front}\n${bodies[i]}\n`);
				recordSource(target, en);
			});
			console.log(`  ${code}: wrote ${stale.length} file(s)`);
		});
	} finally {
		flushSources();
	}
}
