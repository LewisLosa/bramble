// Flat `<code>.json` catalogs a Rust binary embeds: the desktop app's menus (tauri-menus.mjs) and
// the command-line app's help and prompts (cli-rust.mjs). `en.json` is the source; each locale gets
// the keys it is missing.
//
// Incremental, like the other adapters: only keys missing from a target locale are translated,
// existing translations are kept so a manual edit wins, and the file is rewritten in source-key
// order, dropping keys no longer in en.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SOURCE } from "./locales.mjs";
import { forEachLocale, translateBatch } from "./ollama.mjs";

/**
 * `guidance` is added to the language's name in the model's instructions: a string, or a function
 * of the locale's code for guidance that differs by language.
 */
export async function translateFlatJson({ title, dir, guidance }) {
	console.log(`• ${title}`);
	const srcPath = join(dir, `${SOURCE}.json`);
	if (!existsSync(srcPath)) {
		console.log(`  no source ${SOURCE}.json — skipping`);
		return;
	}
	const src = JSON.parse(readFileSync(srcPath, "utf8"));
	await forEachLocale(async ({ code, name }) => {
		const target = join(dir, `${code}.json`);
		const existing = existsSync(target) ? JSON.parse(readFileSync(target, "utf8")) : {};

		const missing = Object.keys(src).filter((key) => !existing[key]);
		const filled = {};
		if (missing.length) {
			console.log(`  ${code}: translating ${missing.length} string(s)…`);
			const said = typeof guidance === "function" ? guidance(code) : guidance;
			const results = await translateBatch(
				`${name}. ${said}`,
				missing.map((key) => src[key]),
			);
			missing.forEach((key, i) => {
				filled[key] = results[i];
			});
		} else {
			console.log(`  ${code}: up to date`);
		}

		// Rebuild in source order: reuse an existing translation, else the fresh one.
		const out = {};
		for (const key of Object.keys(src)) out[key] = existing[key] ?? filled[key];
		mkdirSync(dir, { recursive: true });
		writeFileSync(target, `${JSON.stringify(out, null, "\t")}\n`);
		if (missing.length) console.log(`  ${code}: wrote ${missing.length}`);
	});
}
