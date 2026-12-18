#!/usr/bin/env node
// CI / release gate: fail if any locale catalog has missing entries. Pure and
// model-free. Covers every surface: Lingui .po, Android strings.xml, iOS
// .xcstrings, the Chrome extension _locales, the desktop app's native menus, the command-line app's
// Rust strings,
// fastlane store metadata (presence + App Store length caps), the App Store
// subscriptions' text, and the What's new card's release notes.
//
//   node scripts/i18n-check.mjs            # validate committed catalogs
//   node scripts/i18n-check.mjs --extract  # run `lingui extract` first (CI),
//                                            so newly-added source strings that
//                                            were never translated also fail
//
// Exit 0 = all locales complete; exit 1 = something is missing (with a report).

import { execSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import {
	ANDROID_FASTLANE_DIR,
	ANDROID_RES,
	APP_STORE_MIRRORS,
	CHROME_LOCALES_DIR,
	CLI_LOCALES_DIR,
	FASTLANE_DIR,
	LOCALES,
	PO_CATALOGS,
	RELEASE_NOTES_DIR,
	SUBSCRIPTIONS_DIR,
	subscriptionLimit,
	TAURI_LOCALES_DIR,
	XCSTRINGS,
} from "./i18n/locales.mjs";

const problems = [];
const note = (m) => problems.push(m);

if (process.argv.includes("--extract")) {
	console.log("running lingui extract…");
	execSync("pnpm run i18n:extract", { stdio: "inherit" });
}

// --- Lingui .po: any target locale with an empty msgstr is untranslated ---
// `\\.` before the character class is what keeps an escaped quote inside the string rather than
// ending it. The naive `"[^]*?"` reads a msgid containing \\" as stopping there; see the same
// pattern, and the bug it caused, in scripts/i18n/po.mjs.
const QUOTED = '"(?:\\\\.|[^"\\\\])*"';
const field = (name) => new RegExp(`^${name} ((?:${QUOTED}\\s*)+)`, "m");
const decode = (raw) =>
	raw
		? [...raw.matchAll(new RegExp(QUOTED, "g"))]
				.map((m) => m[0].slice(1, -1))
				.join("")
		: "";
for (const { name: catalog, path: pathFor } of PO_CATALOGS) {
	for (const { code } of LOCALES) {
		const path = pathFor(code);
		const where = catalog === "core" ? code : `${catalog} ${code}`;
		if (!existsSync(path)) {
			note(`po[${where}]: catalog missing (run pnpm i18n:extract)`);
			continue;
		}
		const blocks = readFileSync(path, "utf8")
			.split(/\n\n+/)
			.map((b) => ({
				id: decode(b.match(field("msgid"))?.[1]),
				str: decode(b.match(field("msgstr"))?.[1]),
			}));
		const missing = blocks.filter((b) => b.id && !b.str).length;
		if (missing) note(`po[${where}]: ${missing} untranslated string(s)`);
		// A msgstr ending in a backslash was cut mid-escape: the translator emitted a quote it did not
		// escape and the parser stopped there. The result is non-empty, so the emptiness check above is
		// happy while the locale ships a sentence that stops mid-word. Seen for real, in five locales
		// at once, from one source string that contained escaped double quotes. Natural-language copy
		// never ends in a backslash, so this costs no false positives.
		const truncated = blocks.filter((b) => b.id && /\\$/.test(b.str)).length;
		if (truncated) note(`po[${where}]: ${truncated} string(s) cut mid-escape (avoid quotes in source copy)`);
	}
}

// --- Android: every translatable source string present in each values-<locale> ---
const SKIP = new Set(["package_name", "custom_url_scheme", "app_name", "title_activity_main"]);
const androidNames = (xml) =>
	[...xml.matchAll(/<string\s+name="([^"]+)"([^>]*)>/g)]
		.filter(([, name, attrs]) => !SKIP.has(name) && !/translatable\s*=\s*"false"/.test(attrs))
		.map(([, name]) => name);
const androidSrc = join(ANDROID_RES, "values", "strings.xml");
if (existsSync(androidSrc)) {
	const want = androidNames(readFileSync(androidSrc, "utf8"));
	for (const { android } of LOCALES) {
		const path = join(ANDROID_RES, `values-${android}`, "strings.xml");
		const have = existsSync(path)
			? new Set([...readFileSync(path, "utf8").matchAll(/<string\s+name="([^"]+)"/g)].map((m) => m[1]))
			: new Set();
		const miss = want.filter((n) => !have.has(n));
		if (miss.length) note(`android[values-${android}]: ${miss.length} missing (${miss.slice(0, 3).join(", ")}…)`);
	}
}

// --- .xcstrings: every key has a localization for each target locale ---
for (const path of XCSTRINGS.filter((p) => existsSync(p))) {
	const cat = JSON.parse(readFileSync(path, "utf8"));
	for (const { code } of LOCALES) {
		const miss = Object.keys(cat.strings ?? {}).filter((k) => !cat.strings[k].localizations?.[code]);
		if (miss.length) note(`xcstrings[${code}] ${path}: ${miss.length} key(s) missing`);
	}
}

// --- Chrome extension _locales: every en key present (and non-empty) per locale ---
// getMessage falls back to default_locale, so a gap degrades to English silently rather
// than breaking: only this check catches it. Chrome locale dirs use underscores (pt_BR).
const chromeSrc = join(CHROME_LOCALES_DIR, "en", "messages.json");
if (existsSync(chromeSrc)) {
	const want = Object.keys(JSON.parse(readFileSync(chromeSrc, "utf8")));
	for (const { code } of LOCALES) {
		const chromeCode = code.replace("-", "_");
		const path = join(CHROME_LOCALES_DIR, chromeCode, "messages.json");
		if (!existsSync(path)) {
			note(`chrome-locales[${chromeCode}]: messages.json missing (run pnpm i18n:native)`);
			continue;
		}
		const have = JSON.parse(readFileSync(path, "utf8"));
		const miss = want.filter((k) => !have[k]?.message);
		if (miss.length) {
			note(`chrome-locales[${chromeCode}]: ${miss.length} missing (${miss.slice(0, 3).join(", ")}…)`);
		}
	}
}

// --- Tauri native chrome: every en key present per locale, placeholders intact ---
// The binary falls back to English key by key, so a gap is invisible at runtime: a German menu
// with two English items looks like a translation choice rather than a missing string. The Rust
// tests assert the same thing, this is what fails the release when a locale was never generated.
const tauriSrc = join(TAURI_LOCALES_DIR, "en.json");
if (existsSync(tauriSrc)) {
	const src = JSON.parse(readFileSync(tauriSrc, "utf8"));
	for (const { code } of LOCALES) {
		const path = join(TAURI_LOCALES_DIR, `${code}.json`);
		if (!existsSync(path)) {
			note(`tauri-locales[${code}]: ${code}.json missing (run pnpm i18n:native)`);
			continue;
		}
		const have = JSON.parse(readFileSync(path, "utf8"));
		const miss = Object.keys(src).filter((k) => !have[k]);
		if (miss.length) {
			note(`tauri-locales[${code}]: ${miss.length} missing (${miss.slice(0, 3).join(", ")}…)`);
		}
		// A dropped {app} renders as a menu item with no application name in it.
		const dropped = Object.entries(src).filter(
			([k, v]) =>
				have[k] &&
				["{app}", "{author}"].some((p) => v.includes(p) !== have[k].includes(p)),
		);
		if (dropped.length) {
			note(`tauri-locales[${code}]: placeholder lost in ${dropped.map(([k]) => k).join(", ")}`);
		}
	}
}

// --- The command-line app's Rust strings: every en key per locale, every {placeholder} kept ---
// Like the desktop's menus, the binary falls back to English key by key, so only this catches a
// gap. The placeholders are filled in Rust by name; one lost prints a sentence with a hole in it.
const cliSrc = join(CLI_LOCALES_DIR, "en.json");
if (existsSync(cliSrc)) {
	const src = JSON.parse(readFileSync(cliSrc, "utf8"));
	const holes = (s) => (s.match(/\{\w+\}/g) ?? []).sort().join(",");
	for (const { code } of LOCALES) {
		const path = join(CLI_LOCALES_DIR, `${code}.json`);
		if (!existsSync(path)) {
			note(`cli-locales[${code}]: ${code}.json missing (run pnpm i18n:native)`);
			continue;
		}
		const have = JSON.parse(readFileSync(path, "utf8"));
		const miss = Object.keys(src).filter((k) => !have[k]);
		if (miss.length) {
			note(`cli-locales[${code}]: ${miss.length} missing (${miss.slice(0, 3).join(", ")}…)`);
		}
		const dropped = Object.keys(src).filter((k) => have[k] && holes(src[k]) !== holes(have[k]));
		if (dropped.length) {
			note(`cli-locales[${code}]: placeholders changed in ${dropped.slice(0, 3).join(", ")}`);
		}
	}
}

// --- fastlane: each store-locale dir has the source files, all within caps ---
const LIMITS = { "keywords.txt": 100, "subtitle.txt": 30, "promotional_text.txt": 170, "name.txt": 30 };
const srcDir = join(FASTLANE_DIR, "en-US");
if (existsSync(srcDir)) {
	const files = readdirSync(srcDir).filter((f) => f.endsWith(".txt"));
	for (const { appStore } of [...LOCALES, ...APP_STORE_MIRRORS]) {
		const dir = join(FASTLANE_DIR, appStore);
		for (const f of files) {
			const path = join(dir, f);
			if (!existsSync(path)) {
				note(`fastlane[${appStore}]: missing ${f}`);
				continue;
			}
			const len = readFileSync(path, "utf8").trim().length;
			if (LIMITS[f] && len > LIMITS[f]) note(`fastlane[${appStore}/${f}]: ${len} > ${LIMITS[f]} char cap`);
		}
	}
	for (const { appStore, from, own } of APP_STORE_MIRRORS) {
		for (const f of files.filter((f) => !own.includes(f))) {
			const path = join(FASTLANE_DIR, appStore, f);
			if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() || readlinkSync(path) !== `../${from}/${f}`) {
				note(`fastlane[${appStore}/${f}]: should be a symlink to ../${from}/${f} (run pnpm i18n:native)`);
			}
		}
	}
}

// --- Android fastlane (store listing): each locale has the copy, within caps ---
const ANDROID_STORE_LIMITS = { "title.txt": 30, "short_description.txt": 80, "full_description.txt": 4000 };
for (const { appStore } of [{ appStore: "en-US" }, ...LOCALES]) {
	const dir = join(ANDROID_FASTLANE_DIR, appStore);
	for (const [f, limit] of Object.entries(ANDROID_STORE_LIMITS)) {
		const path = join(dir, f);
		if (!existsSync(path)) {
			note(`android-fastlane[${appStore}]: missing ${f} (run pnpm i18n:native)`);
			continue;
		}
		const len = readFileSync(path, "utf8").trim().length;
		if (len > limit) note(`android-fastlane[${appStore}/${f}]: ${len} > ${limit} char cap`);
	}
}

// --- App Store subscriptions: each locale has en-US's files, within caps (mirrors upload their source's) ---
const subsSource = join(SUBSCRIPTIONS_DIR, "en-US");
for (const f of existsSync(subsSource) ? readdirSync(subsSource).filter((f) => f.endsWith(".txt")) : []) {
	for (const { appStore } of [{ appStore: "en-US" }, ...LOCALES]) {
		const path = join(SUBSCRIPTIONS_DIR, appStore, f);
		if (!existsSync(path)) {
			note(`subscriptions[${appStore}]: missing ${f} (run pnpm i18n:native)`);
			continue;
		}
		const len = readFileSync(path, "utf8").trim().length;
		if (len > subscriptionLimit(f)) note(`subscriptions[${appStore}/${f}]: ${len} > ${subscriptionLimit(f)} char cap`);
	}
}

// --- Release notes: each locale has each target's notes, for the same release as the English ---
// The app shows English for a missing or older translation, so only this check catches the gap.
const releaseVersion = (path) =>
	existsSync(path) ? readFileSync(path, "utf8").match(/^version:\s*["']?([^"'\s]+)/m)?.[1] : undefined;
const notesSource = join(RELEASE_NOTES_DIR, "en");
for (const file of existsSync(notesSource) ? readdirSync(notesSource).filter((f) => f.endsWith(".md")) : []) {
	const version = releaseVersion(join(notesSource, file));
	for (const { code } of LOCALES) {
		const found = releaseVersion(join(RELEASE_NOTES_DIR, code, file));
		if (found !== version)
			note(`release-notes[${code}/${file}]: ${found ? `is for ${found}, not ${version}` : "missing"} (run pnpm i18n:native)`);
	}
}

if (problems.length) {
	console.error(`\n✗ i18n check failed (${problems.length} issue(s)):`);
	for (const p of problems) console.error(`  - ${p}`);
	console.error("\nRun `pnpm i18n` (web) and/or `pnpm i18n:native` (mobile/store) to fill gaps.");
	process.exit(1);
}
console.log(
	"✓ i18n check passed: all locales complete across po, android, xcstrings, chrome _locales, tauri menus, the command-line app, fastlane (iOS + Android), App Store subscriptions, release notes",
);
