//! `bramble` on its own, in a terminal: the command menu, as `vp` (Vite+) shows its own. Choosing
//! a command runs it as if typed, so whatever it is missing is asked for next. See docs/cli.md,
//! "Interactive mode".

use std::io;

use super::picker::{self, Choice};
use crate::{cli, header, i18n::tr};

/// The menu's rows, in the order `--help` groups them: `vault` as its two, `mailbox` as itself and
/// its five, and `init` and `completions` left out. A row's value is the command's words, space-separated.
pub fn choices(command: &clap::Command) -> Vec<Choice> {
    let row = |words: String, sub: &clap::Command, aliases: Vec<String>| Choice {
        label: words.clone(),
        detail: sub.get_about().map(|a| a.to_string()).unwrap_or_default(),
        value: words,
        keywords: aliases,
    };
    let mut rows = vec![];
    for name in cli::GROUPS.iter().flat_map(|(_, names)| names.iter()) {
        let Some(sub) = command.find_subcommand(name) else {
            continue;
        };
        // `init` is `vault create` too; `completions` prints a script, for a file, not a screen.
        if matches!(*name, "init" | "completions") {
            continue;
        }
        // `mailbox` on its own shows where the mailbox stands; `vault` on its own is `vaults`.
        if *name == "mailbox" {
            rows.push(row(name.to_string(), sub, vec![]));
        }
        if sub.has_subcommands() {
            for inner in sub.get_subcommands().filter(|c| !c.is_hide_set()) {
                let words = format!("{name} {}", inner.get_name());
                let aliases = inner
                    .get_visible_aliases()
                    .map(|a| format!("{name} {a}"))
                    .collect();
                rows.push(row(words, inner, aliases));
            }
        } else {
            let aliases = sub.get_visible_aliases().map(String::from).collect();
            rows.push(row(name.to_string(), sub, aliases));
        }
        // Adding a device is its own row: nobody looks for it under "pair".
        if *name == "pair" {
            rows.push(Choice {
                label: "pair --invite".into(),
                detail: tr("Add another device to the open vault: it enters the code shown here")
                    .into(),
                value: "pair --invite".into(),
                keywords: vec!["invite".into(), "add".into()],
            });
        }
    }
    rows
}

/// The chosen command's words, or None when cancelled with Ctrl+C.
pub fn run() -> io::Result<Option<Vec<String>>> {
    let rows = choices(&cli::command());
    let banner = header::banner(header::palette());
    Ok(
        picker::run(tr("Select a command"), rows, picker::MENU, &banner)?
            .map(|choice| choice.value.split(' ').map(String::from).collect()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_every_command_once_in_the_help_order() {
        let rows = choices(&cli::command());
        let labels: Vec<&str> = rows.iter().map(|c| c.label.as_str()).collect();
        assert_eq!(
            labels,
            [
                "get",
                "totp",
                "search",
                "list",
                "add",
                "edit",
                "rm",
                "generate",
                "vaults",
                "unlock",
                "lock",
                "status",
                "select",
                "vault create",
                "vault remove",
                "import",
                "export",
                "pair",
                "pair --invite",
                "sync",
                "devices",
                "mailbox",
                "mailbox account",
                "mailbox server",
                "mailbox on",
                "mailbox off",
                "mailbox stop",
                "config",
            ]
        );
        let list = rows.iter().find(|c| c.label == "list").unwrap();
        assert_eq!(list.keywords, ["ls"]);
        assert_eq!(list.detail, "List entries");
        let vault_rm = rows.iter().find(|c| c.label == "vault remove").unwrap();
        assert_eq!(vault_rm.keywords, ["vault rm"]);
    }

    #[test]
    fn every_row_runs_as_typed() {
        for row in choices(&cli::command()) {
            let words = std::iter::once("bramble").chain(row.value.split(' '));
            let parsed = cli::parse_from(words).unwrap_or_else(|e| panic!("{}: {e}", row.value));
            assert!(parsed.command.is_some(), "{}", row.value);
        }
    }

    fn typed(query: &str) -> Vec<String> {
        let mut state = picker::State::menu(choices(&cli::command()), 20);
        for c in query.chars() {
            state.key(picker::Key::Char(c));
        }
        state
            .matches
            .iter()
            .map(|&i| state.choice(i).label.clone())
            .collect()
    }

    #[test]
    fn typing_matches_the_start_of_a_name_or_a_short_form_as_vp_does() {
        assert_eq!(typed("g"), ["get", "generate"]);
        assert_eq!(typed("show"), ["get"]);
        // `ls` is entries only; the vaults are `vaults`.
        assert_eq!(typed("ls"), ["list"]);
        assert_eq!(typed("vault"), ["vaults", "vault create", "vault remove"]);
        // A word inside a name counts, after the names it starts (`rm` is also `remove`).
        assert_eq!(typed("re"), ["rm", "vault remove"]);
        assert_eq!(typed("cr"), ["vault create"]);
        assert_eq!(typed("rm"), ["rm", "vault remove"]);
        assert_eq!(typed("vault r"), ["vault remove"]);
        assert!(typed("x").is_empty());
    }
}
