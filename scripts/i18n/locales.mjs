import { resolve } from "node:path";

// One source of truth for every translation target. `code` is the Lingui/web
// catalog code; `appStore` / `android` map it to each platform's locale-dir
// convention (App Store full codes, Android `values-<qualifier>`). `name` is the
// language name fed to the model.
export const SOURCE = "en";

export const LOCALES = [
	{ code: "de", name: "German", appStore: "de-DE", android: "de" },
	{ code: "es", name: "Spanish", appStore: "es-ES", android: "es" },
	{ code: "fr", name: "French", appStore: "fr-FR", android: "fr" },
	{ code: "pt-BR", name: "Brazilian Portuguese", appStore: "pt-BR", android: "pt-rBR" },
	{ code: "it", name: "Italian", appStore: "it", android: "it" },
	{ code: "ko", name: "Korean", appStore: "ko", android: "ko" },
	{ code: "bn", name: "Bengali", appStore: "bn-BD", android: "bn" },
];

const ROOT = resolve(import.meta.dirname, "../..");
export const repo = (...p) => resolve(ROOT, ...p);

// Per-surface source locations.
export const PO_CATALOG = (code) => repo(`packages/core/src/locales/${code}/messages.po`);
// The command-line app's own Lingui catalog (lingui.config.ts). `reuse`: a message core's catalog
// already translates takes that translation before the model sees it, so the two say the same.
export const CLI_PO_CATALOG = (code) => repo(`clients/cli/src/locales/${code}/messages.po`);
// For the model, on both of the command-line app's surfaces (its catalog, its Rust strings).
export const CLI_GUIDANCE =
	"These are a command-line program's help texts, prompts and messages. Keep every {placeholder} " +
	"exactly as written, braces included, and place it where the target language wants it. Never " +
	"translate what is in backticks, command names (bramble, pair, vault create), flags " +
	"(--json, --vault), setting names (idle-lock), environment variables, file extensions or " +
	"upper-case value names (FILE, NAME). A command's one-line description in its help is a label, " +
	"like a button: write it as native help does, the infinitive or a noun phrase (\"Einen Tresor " +
	"erstellen\", \"Créer un coffre-fort\"), never addressed to the user. Prompts, errors and " +
	"messages that speak to the user use the formal imperative. An error may " +
	"start in lower case, following the program's name as Unix tools write them: keep the target " +
	"language's own capitalization all the same (German capitalizes every noun).";
export const PO_CATALOGS = [
	{ name: "core", path: PO_CATALOG },
	{ name: "cli", path: CLI_PO_CATALOG, reuse: PO_CATALOG, guidance: CLI_GUIDANCE },
];
// iOS (App Store) fastlane metadata, under the repo-root fastlane/ in an `ios/` subdir so it sits
// beside Android's. The Fastfile hands this exact path to deliver; deliver's default
// (fastlane/metadata) would reject the non-locale `ios` child.
export const FASTLANE_DIR = repo("fastlane/metadata/ios");
// App Store localizations that exist only for search: a storefront indexes them as well as its
// own language (the US store reads es-MX beside en-US), so each holds its own `own` files and
// symlinks the rest to `from`, which the translation run already keeps current.
export const APP_STORE_MIRRORS = [
	{ appStore: "es-MX", from: "es-ES", own: ["keywords.txt"] },
	// Portugal says "palavra-passe" or "password", not "senha": its own search fields, Brazil's prose.
	{ appStore: "pt-PT", from: "pt-BR", own: ["name.txt", "subtitle.txt", "keywords.txt"] },
];
// The App Store text of the in-app subscriptions, <appStore>/ like the listing: group.txt (the
// group's display name) and <product>.name.txt and <product>.description.txt per subscription,
// where <product> is its id after `app.bramble.mobile.`. `fastlane subscriptions` uploads it.
export const SUBSCRIPTIONS_DIR = repo("fastlane/subscriptions");
// Apple's help gives 30 or 35 for a name and 45 or 55 for a description, depending on the page;
// the lower ones, so either reading passes.
export const subscriptionLimit = (file) => (file.endsWith(".description.txt") ? 45 : 30);
// Android store-listing metadata, in fastlane's supply layout: `<root>/fastlane/metadata/android/
// <locale>/`, which is where every tool that consumes it looks. Locale dirs reuse the iOS
// `appStore` codes; en-US is hand-authored and the rest are AI-translated from it, see
// scripts/i18n/android-fastlane.mjs.
export const ANDROID_FASTLANE_DIR = repo("fastlane/metadata/android");
// Chrome extension _locales dir (bundled from public/). Chrome locale codes use
// underscores (pt_BR), unlike the App Store's hyphens.
export const CHROME_LOCALES_DIR = repo("clients/extension/public/_locales");
export const ANDROID_RES = repo("clients/mobile/android/app/src/main/res");
// Web store listings (Chrome Web Store + AMO). <store>/<code>/*.txt; en is the source.
export const STORE_DIR = repo("clients/extension/store");
// Tauri desktop native chrome (tray menu, macOS menu bar): flat <code>.json embedded in the
// binary. Its own surface rather than part of the Lingui catalogs because this chrome is drawn
// before any webview exists and outlives every webview on Wayland. See src-tauri/src/i18n.rs.
export const TAURI_LOCALES_DIR = repo("clients/desktop/src-tauri/locales");
// The command-line app's Rust half (--help, the command menu, the picker, the client's errors):
// flat <code>.json embedded in the binary, en.json written from the clap definitions. See
// clients/cli/src-rust/src/i18n.rs and docs/cli.md, "Localization".
export const CLI_LOCALES_DIR = repo("clients/cli/src-rust/locales");
// The "What's new" card's text, en/<target>.md and a translation of each per locale code. Bundled
// by @core (app/whats-new.ts); see docs/whats-new.md.
export const RELEASE_NOTES_DIR = repo("packages/core/src/app/release-notes");
// String Catalogs for the AutoFill extensions' UI: iOS, then macOS.
export const XCSTRINGS = [
	repo("clients/mobile/ios/App/AutoFillProbe/Localizable.xcstrings"),
	repo("clients/desktop/macos/BrambleAutoFill/Localizable.xcstrings"),
];
