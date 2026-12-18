//! What the Rust half says (`--help`, the command menu, the picker, the client's own errors) in the
//! terminal's language. The TypeScript half has its own catalog for what commands say; the agent
//! is told the language with each request. See docs/cli.md, "Localization".
//!
//! The English is the key, as with Lingui: each `locales/<code>.json` maps an English string to its
//! translation, and anything missing falls back to the English already in the code. `en.json` is
//! written from the code by a test (`en_json_is_the_english_in_the_code`), so the help's doc
//! comments and the `tr` calls stay the one place English is written. Catalogs are embedded, so a
//! binary carries no files beside it.

use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        OnceLock,
    },
};

type Catalog = HashMap<String, String>;

/// Every language the apps ship but English, by core's codes (packages/core/src/i18n.ts).
const CATALOGS: &[(&str, &str)] = &[
    ("de", include_str!("../locales/de.json")),
    ("es", include_str!("../locales/es.json")),
    ("fr", include_str!("../locales/fr.json")),
    ("pt-BR", include_str!("../locales/pt-BR.json")),
    ("it", include_str!("../locales/it.json")),
    ("ko", include_str!("../locales/ko.json")),
    ("bn", include_str!("../locales/bn.json")),
];

/// Marks English that a `tr` call translates elsewhere, where a call can't go (a `const`), so the
/// test that writes `en.json` finds it.
#[macro_export]
macro_rules! en {
    ($english:literal) => {
        $english
    };
}

/// The terminal's language as a tag ("de_DE.UTF-8" is "de-DE"): the first of `LC_ALL`,
/// `LC_MESSAGES` and `LANG` that is set, as POSIX orders them. Empty, for English, when none is or
/// it is `C` or `POSIX`.
pub fn terminal_tag() -> String {
    tag_from(|name| std::env::var(name).ok())
}

fn tag_from(var: impl Fn(&str) -> Option<String>) -> String {
    let raw = ["LC_ALL", "LC_MESSAGES", "LANG"]
        .iter()
        .find_map(|name| var(name).filter(|v| !v.is_empty()))
        .unwrap_or_default();
    let tag = raw.split(['.', '@']).next().unwrap_or_default();
    if tag == "C" || tag == "POSIX" {
        return String::new();
    }
    tag.replace('_', "-")
}

/// `bramble config language`'s choice, kept in meta.json as the TypeScript half's `config` stores
/// it (`cli.language`): read here too, since `--help` and the menu are drawn before any agent runs.
/// None for "auto", or anything that isn't a language this build ships.
fn configured() -> Option<String> {
    let data_dir = crate::paths::data_dir().ok()?;
    let value = vault_store::get_meta(&data_dir, LANGUAGE_KEY).ok()??;
    let code = value.as_str()?;
    (code == "en" || CATALOGS.iter().any(|(c, _)| *c == code)).then(|| code.to_owned())
}

/// The meta.json key for `bramble config language`.
pub const LANGUAGE_KEY: &str = "cli.language";

/// The language chosen with `config language`, else the terminal's.
fn chosen_tag() -> String {
    configured().unwrap_or_else(terminal_tag)
}

/// A shipped language for `tag`, by core's `resolveLocale` rules: an exact match ("pt-BR"), else the
/// language alone against any shipped one ("pt" is "pt-BR", "es-419" is "es"); else English.
pub fn resolve(tag: &str) -> &'static str {
    let tag = tag.to_lowercase();
    let codes = || std::iter::once("en").chain(CATALOGS.iter().map(|(code, _)| *code));
    let language = |code: &str| code.split('-').next().unwrap_or_default().to_lowercase();
    codes()
        .find(|code| code.to_lowercase() == tag)
        .or_else(|| codes().find(|code| language(code) == language(&tag)))
        .unwrap_or("en")
}

fn catalog(code: &str) -> Catalog {
    let Some((_, raw)) = CATALOGS.iter().find(|(c, _)| *c == code) else {
        return Catalog::new();
    };
    // English is the fallback key by key, so a catalog that won't parse costs its language only.
    serde_json::from_str(raw).unwrap_or_default()
}

static ENGLISH: AtomicBool = AtomicBool::new(false);

/// English whatever the terminal's language: `--json`, so a script reads the same words in any
/// terminal. Before anything is said.
pub fn speak_english() {
    ENGLISH.store(true, Ordering::Relaxed);
}

/// The language a request asks the agent to answer in: the one chosen with `config language`, else
/// the terminal's; English for `--json`.
pub fn request_tag(json: bool) -> String {
    if json || ENGLISH.load(Ordering::Relaxed) {
        String::new()
    } else {
        chosen_tag()
    }
}

fn active() -> &'static Catalog {
    static ACTIVE: OnceLock<Catalog> = OnceLock::new();
    ACTIVE.get_or_init(|| {
        // The unit tests assert English, whatever the language of the terminal running them.
        if cfg!(test) || ENGLISH.load(Ordering::Relaxed) {
            return Catalog::new();
        }
        catalog(resolve(&chosen_tag()))
    })
}

/// `english` in the terminal's language.
pub fn tr(english: &str) -> &str {
    active().get(english).map_or(english, String::as_str)
}

/// `english` in the terminal's language, its `{name}` placeholders filled. Not a format library:
/// a count that needs a plural belongs in the TypeScript half's messages.
pub fn tr_with(english: &str, values: &[(&str, &str)]) -> String {
    fill(tr(english), values)
}

fn fill(text: &str, values: &[(&str, &str)]) -> String {
    values.iter().fold(text.to_owned(), |text, (name, value)| {
        text.replace(&format!("{{{name}}}"), value)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn the_language_comes_from_the_terminal_as_posix_orders_it() {
        let env = |pairs: &'static [(&'static str, &'static str)]| {
            move |name: &str| {
                pairs
                    .iter()
                    .find(|(n, _)| *n == name)
                    .map(|(_, v)| v.to_string())
            }
        };
        assert_eq!(tag_from(env(&[("LANG", "de_DE.UTF-8")])), "de-DE");
        assert_eq!(
            tag_from(env(&[("LANG", "de_DE.UTF-8"), ("LC_ALL", "fr_FR")])),
            "fr-FR"
        );
        assert_eq!(
            tag_from(env(&[("LANG", "de_DE"), ("LC_MESSAGES", "ko_KR.UTF-8")])),
            "ko-KR"
        );
        assert_eq!(tag_from(env(&[("LC_ALL", ""), ("LANG", "es_ES")])), "es-ES");
        assert_eq!(tag_from(env(&[("LANG", "sr_RS@latin")])), "sr-RS");
        assert_eq!(tag_from(env(&[("LANG", "C.UTF-8")])), "");
        assert_eq!(tag_from(env(&[("LC_ALL", "POSIX")])), "");
        assert_eq!(tag_from(env(&[])), "");
    }

    #[test]
    fn a_tag_resolves_to_a_shipped_language_as_core_resolves_it() {
        assert_eq!(resolve("de-DE"), "de");
        assert_eq!(resolve("pt"), "pt-BR");
        assert_eq!(resolve("pt-PT"), "pt-BR");
        assert_eq!(resolve("PT-br"), "pt-BR");
        assert_eq!(resolve("es-419"), "es");
        assert_eq!(resolve("bn-BD"), "bn");
        assert_eq!(resolve("ja-JP"), "en");
        assert_eq!(resolve(""), "en");
    }

    #[test]
    fn placeholders_are_filled_by_name_wherever_a_language_puts_them() {
        assert_eq!(
            fill(
                "{name} ist {state}",
                &[("state", "gesperrt"), ("name", "Work")]
            ),
            "Work ist gesperrt"
        );
    }

    /// A Rust string literal's text, from just after its opening quote; None for one this doesn't
    /// read (a raw string, say), which the English then can't come from.
    fn literal(source: &str) -> Option<String> {
        let mut out = String::new();
        let mut chars = source.chars();
        while let Some(c) = chars.next() {
            match c {
                '"' => return Some(out),
                '\\' => match chars.next()? {
                    'n' => out.push('\n'),
                    't' => out.push('\t'),
                    '\n' => {
                        // A line continuation: the next line's leading space isn't in the string.
                        let rest: String = chars.collect();
                        return literal(rest.trim_start()).map(|tail| out + &tail);
                    }
                    other => out.push(other),
                },
                c => out.push(c),
            }
        }
        None
    }

    /// The English the sources hand `tr`, `tr_with` and `en!` as a literal, on the call's line or
    /// the next (where rustfmt puts a long one). Not in a line comment.
    fn english_in(source: &str) -> Vec<String> {
        let mut found = vec![];
        for call in [
            concat!("tr", "("),
            concat!("tr_with", "("),
            concat!("en", "!("),
        ] {
            for (at, _) in source.match_indices(call) {
                let before = source[..at].chars().next_back();
                if before.is_some_and(|c| c.is_alphanumeric() || c == '_') {
                    continue;
                }
                let line_start = source[..at].rfind('\n').map_or(0, |n| n + 1);
                if source[line_start..at].contains("//") {
                    continue;
                }
                let rest = source[at + call.len()..].trim_start();
                if let Some(text) = rest.strip_prefix('"').and_then(literal) {
                    found.push(text);
                }
            }
        }
        found
    }

    fn rust_sources(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
        for entry in std::fs::read_dir(dir).expect("src") {
            let path = entry.expect("entry").path();
            if path.is_dir() {
                rust_sources(&path, out);
            } else if path.extension().is_some_and(|e| e == "rs") {
                out.push(path);
            }
        }
    }

    /// Every help text clap shows, from the definitions before any translation: the doc comments,
    /// and clap's own flags' text once it has built the command.
    fn help_english(command: &clap::Command, out: &mut BTreeMap<String, String>) {
        if command.is_hide_set() {
            return;
        }
        let mut add = |text: Option<&clap::builder::StyledStr>| {
            if let Some(text) = text.map(ToString::to_string).filter(|t| !t.is_empty()) {
                out.insert(text.clone(), text);
            }
        };
        add(command.get_about());
        for arg in command.get_arguments().filter(|a| !a.is_hide_set()) {
            add(arg.get_help());
            add(arg.get_long_help());
        }
        for sub in command.get_subcommands() {
            help_english(sub, out);
        }
    }

    /// `locales/en.json` is exactly the English in the code: rewrite it with
    /// `BRAMBLE_WRITE_LOCALES=1 cargo test --lib en_json`, then translate (`pnpm i18n:native`).
    #[test]
    fn en_json_is_the_english_in_the_code() {
        use clap::CommandFactory;
        let mut english = BTreeMap::new();
        let mut command = crate::cli::Cli::command();
        command.build();
        help_english(&command, &mut english);
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let mut files = vec![];
        rust_sources(&root.join("src"), &mut files);
        for file in files {
            let source = std::fs::read_to_string(&file).expect("source");
            for text in english_in(&source) {
                english.insert(text.clone(), text);
            }
        }
        let path = root.join("locales/en.json");
        if std::env::var_os("BRAMBLE_WRITE_LOCALES").is_some() {
            // Tab-indented, as Biome formats it and the translation scripts write the others.
            let mut written = Vec::new();
            let indent = serde_json::ser::PrettyFormatter::with_indent(b"\t");
            let mut out = serde_json::Serializer::with_formatter(&mut written, indent);
            serde::Serialize::serialize(&english, &mut out).expect("json");
            written.push(b'\n');
            std::fs::write(&path, &written).expect("write en.json");
            return;
        }
        // Compared as JSON, not as text: a formatter may lay it out as it likes.
        let current: BTreeMap<String, String> =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap_or_default())
                .unwrap_or_default();
        assert!(
            current == english,
            "locales/en.json isn't the English in the code: \
             BRAMBLE_WRITE_LOCALES=1 cargo test --lib en_json, then pnpm i18n:native"
        );
    }

    #[test]
    fn reads_the_english_out_of_the_calls() {
        let source = concat!(
            "let a = tr(\"Save to:\");\n",
            "// tr(\"not this, a comment\")\n",
            "let b = tr_with(\"Name \\\"{x}\\\" here\", &[]);\n",
            "let c = attr(\"nor this\");\n",
            "const D: &str = en!(\"Sync\");\n",
        );
        let mut found = english_in(source);
        found.sort();
        assert_eq!(found, ["Name \"{x}\" here", "Save to:", "Sync"]);
        assert_eq!(
            english_in("tr_with(\n    \"Run {it} now.\",\n"),
            ["Run {it} now."]
        );
    }

    /// Every catalog parses and keeps each placeholder. A key the English no longer has is left
    /// alone (it is never looked up; the next translation run drops it), and a missing one is
    /// `pnpm i18n:check`'s to report.
    #[test]
    fn every_catalog_parses_and_keeps_its_placeholders() {
        let english: BTreeMap<String, String> =
            serde_json::from_str(include_str!("../locales/en.json")).expect("en.json parses");
        fn holes(s: &str) -> Vec<&str> {
            let mut found: Vec<&str> = s
                .match_indices('{')
                .filter_map(|(at, _)| s[at..].find('}').map(|end| &s[at..at + end + 1]))
                .collect();
            found.sort();
            found
        }
        for (code, raw) in CATALOGS {
            let translated: BTreeMap<String, String> =
                serde_json::from_str(raw).unwrap_or_else(|e| panic!("{code}.json: {e}"));
            for (key, text) in translated.iter().filter(|(k, _)| english.contains_key(*k)) {
                assert_eq!(holes(key), holes(text), "{code}.json, {key:?}");
            }
        }
    }
}
