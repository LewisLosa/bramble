// Lingui .po catalog adapter: fills empty msgstr entries for each target locale.
// Run after `lingui extract`, before `lingui compile`. Idempotent.

import { readFileSync, writeFileSync } from "node:fs";
import { PO_CATALOG, PO_CATALOGS } from "./locales.mjs";
import { forEachLocale, translateBatch } from "./ollama.mjs";

// One .po quoted string. `\\.` before the character class is what makes an escaped quote part of
// the string instead of the end of it: with a plain `"[^]*?"`, a msgid containing \\" is read as
// ending there, the translator is handed a sentence cut off mid-clause, and it dutifully
// translates the fragment. That shipped truncated copy in five locales before it was noticed, so
// this pattern is the fix and `i18n-check` now fails on the symptom too.
const QUOTED = '"(?:\\\\.|[^"\\\\])*"';
const field = (name) => new RegExp(`^${name} ((?:${QUOTED}\\s*)+)`, "m");

function parsePo(text) {
	return text.split(/\n\n+/).map((block) => ({
		block,
		msgid: decode(block.match(field("msgid"))?.[1]),
		msgstr: decode(block.match(field("msgstr"))?.[1]),
		// What `msg({ comment })` told the translator; not Lingui's own placeholder notes.
		comment: block
			.split("\n")
			.filter((line) => line.startsWith("#. ") && !line.startsWith("#. placeholder "))
			.map((line) => line.slice(3))
			.join(" "),
	}));
}

function decode(raw) {
	if (!raw) return "";
	return [...raw.matchAll(new RegExp(QUOTED, "g"))]
		.map((m) => m[0].slice(1, -1))
		.join("")
		.replace(/\\n/g, "\n")
		.replace(/\\"/g, '"')
		.replace(/\\\\/g, "\\");
}

function encode(str) {
	return `"${str.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
}

/**
 * Core messages that carry the words every surface shares: the vault, the master password, the
 * device. Handed to the model with their translations for a catalog translated after core's, so it
 * writes "Master-Passwort" as the apps do and not a coinage of its own ("Masterpasswort").
 */
const TERMS = [
	"Master password",
	"Emergency code",
	"Lock vault",
	"Delete entry",
	"Edit entry",
	"This device",
	"Devices",
	"Sync",
	"Pair again",
	"Restore a backup",
	"Security key",
	"Passkeys",
	"Username",
	"Password",
	"2FA code",
	"Notes",
	"Attachments",
	"Website",
	"Mailbox",
	"Account number",
];

/** The shared words in core's translation for `code`, as an instruction for the model. */
export function termsFor(code) {
	const known = translationsIn(PO_CATALOG(code));
	const pairs = TERMS.filter((t) => known.has(t)).map((t) => `"${t}" is "${known.get(t)}"`);
	return pairs.length
		? `Use the words the app already uses in this language, as in: ${pairs.join("; ")}. ` +
				"They are written there as labels: inside a sentence, capitalize them as the " +
				"language's grammar does (German capitalizes every noun; the others write them in " +
				"lower case unless they begin the sentence)."
		: "";
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether `text` names the label `id`: several words in any case, or one word that doesn't
 * just begin a sentence ("On Linux" names no "On" toggle). */
function names(text, id) {
	const label = id.replace(/[.!?]$/, "");
	if (label.length < 3 || /[{}<>%\n]/.test(label)) return false;
	if (label.includes(" ")) return new RegExp(`\\b${escape(label)}\\b`, "i").test(text);
	return new RegExp(`(?<![.!?:]\\s|^|\\n|- )\\b${escape(label)}\\b`).test(text);
}

/**
 * The app's labels that `text` names, with core's translation for `code`, as an instruction: prose
 * about the app (release notes, the store's text) then calls a setting what the app calls it.
 */
export function labelsIn(code, text, { quoted = true } = {}) {
	const pairs = [...translationsIn(PO_CATALOG(code))]
		.filter(([id, str]) => id !== str && names(text, id))
		.map(([id, str]) => `"${id.replace(/[.!?]$/, "")}" is "${str.replace(/[.!?]$/, "")}"`);
	return pairs.length
		? `The app's own labels this text names are, in this language: ${pairs.join("; ")}. ` +
				(quoted
					? "Call each what the app calls it, and quote a setting's name the way this language quotes."
					: "Call each what the app calls it.")
		: "";
}

/** Each msgid's translation in another catalog of the same locale; empty when it has none. */
function translationsIn(path) {
	try {
		return new Map(
			parsePo(readFileSync(path, "utf8"))
				.filter((b) => b.msgid && b.msgstr)
				.map((b) => [b.msgid, b.msgstr]),
		);
	} catch {
		return new Map();
	}
}

export async function run() {
	for (const catalog of PO_CATALOGS) await runCatalog(catalog);
}

async function runCatalog({ name: catalog, path: pathFor, reuse, guidance }) {
	console.log(`• Lingui catalog: ${catalog} (.po)`);
	await forEachLocale(async ({ code, name }) => {
		const path = pathFor(code);
		let text;
		try {
			text = readFileSync(path, "utf8");
		} catch {
			console.log(`  ${code}: no catalog yet (run lingui extract) — skipping`);
			return;
		}
		const blocks = parsePo(text);
		const pending = blocks.filter((b) => b.msgid && !b.msgstr);
		if (!pending.length) {
			console.log(`  ${code}: up to date`);
			return;
		}
		// The same English already translated in `reuse` keeps that translation: one term per
		// language across the apps ("caja fuerte"), and the pairing symbols named alike everywhere.
		const known = reuse ? translationsIn(reuse(code)) : new Map();
		const reused = pending.filter((b) => known.has(b.msgid));
		const asked = pending.filter((b) => !known.has(b.msgid));
		if (reused.length) console.log(`  ${code}: ${reused.length} string(s) from the core catalog`);
		if (asked.length) console.log(`  ${code}: translating ${asked.length} string(s)…`);
		// Core's own words too: a new core message calls the vault what the catalog already does,
		// and a label it names ("Copy short code") what that label already says.
		const named = labelsIn(code, asked.map((b) => b.msgid).join("\n"), { quoted: false });
		const language = [name, guidance, termsFor(code), named].filter(Boolean).join(". ");
		// A message with a translator's comment ("Note", the entry type, not a remark) goes on its
		// own, with the comment: a batch would hand every string the same context.
		const plain = asked.filter((b) => !b.comment);
		const commented = asked.filter((b) => b.comment);
		const translations = plain.length
			? await translateBatch(
					language,
					plain.map((b) => b.msgid),
				)
			: [];
		const filledWith = new Map([
			...reused.map((b) => [b, known.get(b.msgid)]),
			...plain.map((b, i) => [b, translations[i]]),
		]);
		for (const b of commented) {
			const [one] = await translateBatch(`${language}. About this text: ${b.comment}`, [b.msgid]);
			filledWith.set(b, one);
		}
		let out = text;
		for (const [b, translation] of filledWith) {
			const filled = b.block.replace(
				new RegExp(`^msgstr (?:${QUOTED}\\s*)+`, "m"),
				`msgstr ${encode(translation)}`,
			);
			out = out.replace(b.block, filled);
		}
		writeFileSync(path, out);
		console.log(`  ${code}: wrote ${pending.length}`);
	});
}
