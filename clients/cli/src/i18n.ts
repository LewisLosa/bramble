// What the CLI says, in the language of the terminal that ran the command. A Lingui instance per
// language, not one global: the agent runs commands from several terminals at once. See
// docs/cli.md, "Localization".

import { type Locale, resolveLocale } from "@core/i18n";
import { type I18n, type MessageDescriptor, type Messages, setupI18n } from "@lingui/core";
import { messages as bn } from "./locales/bn/messages";
import { messages as de } from "./locales/de/messages";
import { messages as en } from "./locales/en/messages";
import { messages as es } from "./locales/es/messages";
import { messages as fr } from "./locales/fr/messages";
import { messages as it } from "./locales/it/messages";
import { messages as ko } from "./locales/ko/messages";
import { messages as ptBR } from "./locales/pt-BR/messages";

/** Every language the apps ship, each with the CLI's catalog (compiled by `pnpm i18n:compile`). */
const CATALOGS: Record<Locale, Messages> = { en, de, es, fr, "pt-BR": ptBR, it, ko, bn };

const made = new Map<Locale, I18n>();

/** The CLI's messages for a terminal's language tag ("de-DE"; empty or unknown is English). */
export function i18nFor(tag: string | undefined): I18n {
	const locale = resolveLocale(tag);
	let i18n = made.get(locale);
	if (!i18n) {
		i18n = setupI18n({ locale, messages: { [locale]: CATALOGS[locale] } });
		made.set(locale, i18n);
	}
	return i18n;
}

/**
 * An error to show a person, thrown where no command's context reaches (the session, the vault
 * list): it carries its message, which the request translates when it answers (`errorText`). Its
 * `message` is the English, for logs and tests.
 */
export class CliError extends Error {
	constructor(readonly said: MessageDescriptor) {
		super(i18nFor("en")._(said));
	}
}

/** What the person who ran the command reads for `e`. */
export function errorText(e: unknown, i18n: I18n): string {
	if (e instanceof CliError) return i18n._(e.said);
	return e instanceof Error ? e.message : String(e);
}
