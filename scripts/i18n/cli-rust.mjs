// The command-line app's Rust half: clients/cli/src-rust/locales/<code>.json, which the binary
// embeds (src-rust/src/i18n.rs). Its `--help` text, the command menu, the picker's hints and the
// client's own errors. en.json is written from the clap definitions by the crate's tests; see
// docs/cli.md, "Localization", and flat-json.mjs for what a run keeps and rewrites.

import { translateFlatJson } from "./flat-json.mjs";
import { CLI_GUIDANCE, CLI_LOCALES_DIR } from "./locales.mjs";
import { termsFor } from "./po.mjs";

export async function run() {
	await translateFlatJson({
		title: "Command-line app (help, menu, prompts)",
		dir: CLI_LOCALES_DIR,
		guidance: (code) => `${CLI_GUIDANCE} ${termsFor(code)}`,
	});
}
