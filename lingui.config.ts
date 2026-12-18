import { defineConfig } from "@lingui/cli";
import { formatter } from "@lingui/format-po";

// Source English lives inline in the components (the macro arg is the message id).
// `extract` pulls strings into per-locale .po catalogs under core/src/locales;
// `compile` turns them into runtime JS. New locales: add the code here, re-extract.
export default defineConfig({
	sourceLocale: "en",
	locales: ["en", "de", "es", "fr", "pt-BR", "it", "ko", "bn"],
	catalogs: [
		{
			path: "<rootDir>/packages/core/src/locales/{locale}/messages",
			include: ["<rootDir>/packages/core/src"],
		},
		// The command-line app's own (docs/cli.md, "Localization"), with the symbols' names it shares
		// with the apps: scripts/i18n/po.mjs fills those from core's translations first.
		{
			path: "<rootDir>/clients/cli/src/locales/{locale}/messages",
			include: [
				"<rootDir>/clients/cli/src",
				"<rootDir>/packages/core/src/app/components/sas-emoji-names.tsx",
			],
			exclude: ["**/*.test.ts", "**/testing/**"],
		},
	],
	format: formatter({ lineNumbers: false }),
});
