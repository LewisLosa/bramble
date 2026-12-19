//! The terminal's language, end to end: `--help` from the Rust half's catalog, a command's words
//! from the TypeScript half's, and terminals in two languages on one agent. The expected text is
//! read from the catalogs, so the test holds whatever the translations say. See docs/cli.md,
//! "Localization".
#![cfg(unix)]

use std::{
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
};

const PW: &str = "correct horse battery staple";
const GERMAN: &str = "de_DE.UTF-8";
const ENGLISH: &str = "C.UTF-8";

fn manifest() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

/// The Rust half's German for `english`.
fn rust_german(english: &str) -> String {
    let path = manifest().join("locales/de.json");
    let catalog: serde_json::Map<String, serde_json::Value> =
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let text = catalog[english].as_str().unwrap().to_owned();
    assert_ne!(text, english, "de.json leaves {english:?} in English");
    text
}

/// The TypeScript half's German for `english` (a message with no quotes in it).
fn command_german(english: &str) -> String {
    let path = manifest().join("../src/locales/de/messages.po");
    let po = std::fs::read_to_string(path).unwrap();
    let at = po
        .find(&format!("msgid \"{english}\"\nmsgstr \""))
        .unwrap_or_else(|| panic!("{english:?} isn't in the German catalog"));
    let rest = &po[at + english.len() + 17..];
    let text = rest[..rest.find("\"\n").unwrap()].to_owned();
    assert!(
        !text.is_empty() && text != english,
        "{english:?} isn't translated"
    );
    text
}

/// `bramble` in a terminal whose language is `lang`, with no terminal to answer questions on.
fn bramble(home: &Path, lang: &str, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_bramble"))
        .args(args)
        .env("BRAMBLE_CLI_HOME", home)
        // Long enough for every step here to reach the same agent.
        .env("BRAMBLE_CLI_EXIT_AFTER_SECONDS", "5")
        .env_remove("BRAMBLE_MASTER_PASSWORD")
        .env_remove("LC_ALL")
        .env_remove("LC_MESSAGES")
        .env("LANG", lang)
        .stdin(Stdio::null())
        .output()
        .unwrap()
}

fn said(out: &Output) -> String {
    String::from_utf8_lossy(&out.stdout).trim_end().to_owned()
}

fn complained(out: &Output) -> String {
    String::from_utf8_lossy(&out.stderr).trim_end().to_owned()
}

#[test]
fn help_is_in_the_terminals_language() {
    let home = tempfile::tempdir().unwrap();
    let german = said(&bramble(home.path(), GERMAN, &["--help"]));
    assert!(german.contains(&rust_german("Options:")), "{german}");
    assert!(german.contains(&rust_german("Lock now")), "{german}");
    assert!(!german.contains("Lock now"), "{german}");

    let english = said(&bramble(home.path(), ENGLISH, &["--help"]));
    assert!(english.contains("Options:") && english.contains("Lock now"));

    let pair = said(&bramble(home.path(), GERMAN, &["pair", "--help"]));
    assert!(pair.contains(&rust_german("The 16-digit code your other device shows")));
    assert!(pair.contains(&rust_german("Print help")), "{pair}");
}

#[test]
fn one_agent_answers_each_terminal_in_its_own_language() {
    let home = tempfile::tempdir().unwrap();
    let created = bramble(
        home.path(),
        GERMAN,
        &[
            "vault",
            "create",
            "--name",
            "Work",
            "--master-password",
            PW,
            "--json",
        ],
    );
    assert!(created.status.success(), "{}", complained(&created));

    let locked = bramble(home.path(), GERMAN, &["lock"]);
    assert_eq!(
        said(&locked),
        command_german("{vaultName} is locked.").replace("{vaultName}", "Work")
    );
    // The same agent, a terminal in English.
    assert_eq!(
        said(&bramble(home.path(), ENGLISH, &["lock"])),
        "Nothing was unlocked."
    );
    assert_eq!(
        said(&bramble(home.path(), GERMAN, &["lock"])),
        command_german("Nothing was unlocked.")
    );

    // An error thrown where no command's context reaches, translated where the request answers.
    let wrong = bramble(
        home.path(),
        GERMAN,
        &["unlock", "--master-password", "nope"],
    );
    assert_eq!(
        complained(&wrong),
        format!("bramble: {}", command_german("Incorrect master password"))
    );
    // --json is English for scripts, in any terminal.
    let json = bramble(
        home.path(),
        GERMAN,
        &["unlock", "--master-password", "nope", "--json"],
    );
    assert!(
        said(&json).contains("\"error\":\"Incorrect master password\""),
        "{}",
        said(&json)
    );
}

#[test]
fn a_language_chosen_with_config_wins_over_the_terminals() {
    let home = tempfile::tempdir().unwrap();
    let created = bramble(
        home.path(),
        ENGLISH,
        &["init", "--master-password", PW, "--json"],
    );
    assert!(created.status.success(), "{}", complained(&created));
    let set = bramble(home.path(), ENGLISH, &["config", "language", "de"]);
    assert!(set.status.success(), "{}", complained(&set));
    assert_eq!(
        said(&bramble(home.path(), ENGLISH, &["config", "language"])),
        "de"
    );

    // An English terminal, in German: the help (the Rust half) and a command (the TypeScript's).
    let help = said(&bramble(home.path(), ENGLISH, &["--help"]));
    assert!(help.contains(&rust_german("Lock now")), "{help}");
    let _ = bramble(home.path(), ENGLISH, &["lock"]);
    assert_eq!(
        said(&bramble(home.path(), ENGLISH, &["lock"])),
        command_german("Nothing was unlocked.")
    );
    // Still English for scripts.
    let json = said(&bramble(home.path(), ENGLISH, &["lock", "--json"]));
    assert!(json.contains("\"success\":true"), "{json}");
    let wrong = said(&bramble(
        home.path(),
        ENGLISH,
        &["unlock", "--master-password", "nope", "--json"],
    ));
    assert!(wrong.contains("Incorrect master password"), "{wrong}");

    // Back to following the terminal.
    bramble(home.path(), ENGLISH, &["config", "language", "auto"]);
    assert_eq!(
        said(&bramble(home.path(), ENGLISH, &["lock"])),
        "Nothing was unlocked."
    );
}

#[test]
fn a_translated_command_line_reads_its_arguments_in_the_same_order() {
    let home = tempfile::tempdir().unwrap();
    let created = bramble(
        home.path(),
        ENGLISH,
        &["init", "--master-password", PW, "--json"],
    );
    assert!(created.status.success(), "{}", complained(&created));
    let added = bramble(
        home.path(),
        GERMAN,
        &[
            "add",
            "login",
            "GitHub",
            "-u",
            "ada",
            "-p",
            "pw",
            "--master-password",
            PW,
        ],
    );
    assert!(added.status.success(), "{}", complained(&added));
    let got = bramble(
        home.path(),
        GERMAN,
        &["get", "GitHub", "--username", "--master-password", PW],
    );
    assert_eq!(said(&got), "ada", "{}", complained(&got));
    // Locked, the agent exits rather than outlive this test's folder.
    let _ = bramble(home.path(), ENGLISH, &["lock"]);
}
