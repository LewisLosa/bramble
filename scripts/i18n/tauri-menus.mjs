// Tauri native-chrome adapter: generates clients/desktop/src-tauri/locales/<code>.json
// from the en source, which the desktop binary embeds with include_str! and resolves from the OS
// locale at startup (see src-tauri/src/i18n.rs). Covers the tray menu and the macOS menu bar,
// neither of which the webview can draw, so neither can use the Lingui catalogs. Run after editing
// en.json; see flat-json.mjs for what a run keeps and rewrites.

import { translateFlatJson } from "./flat-json.mjs";
import { TAURI_LOCALES_DIR } from "./locales.mjs";

// `{app}` and `{author}` are substituted in Rust, so the model must carry them through untouched
// while still being free to move them: German ends with the verb where Spanish needs a preposition.
const PLACEHOLDERS =
	"These are application menu items. Keep any {app} or {author} placeholder exactly as written, " +
	"including the braces, and place it where the target language wants it. Prefer the wording the " +
	"platform itself uses for standard menu commands in this language.";

export async function run() {
	await translateFlatJson({
		title: "Tauri native chrome (tray + macOS menu)",
		dir: TAURI_LOCALES_DIR,
		guidance: PLACEHOLDERS,
	});
}
