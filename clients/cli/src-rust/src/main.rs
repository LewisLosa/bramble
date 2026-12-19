use std::{ffi::OsString, io::IsTerminal, process::ExitCode, rc::Rc};

use bramble_cli::i18n::{tr, tr_with};
use bramble_cli::{
    cli::{self, Command},
    commands::Host,
    engine::{Engine, Stderr},
    header,
    protocol::Handled,
    BUNDLE,
};
use clap::error::ErrorKind;
use serde_json::json;

fn main() -> ExitCode {
    // Read before clap, which already says things (`--help`, a usage error) in the language.
    if std::env::args_os().any(|a| a == "--json") {
        bramble_cli::i18n::speak_english();
    }
    let mut cli = match cli::parse_from(std::env::args_os()) {
        Ok(cli) => cli,
        Err(e) => return usage(e),
    };
    if cli.command.is_none() {
        let words = match chosen_command(cli.json) {
            Ok(words) => words,
            Err(code) => return code,
        };
        // As if typed after whatever flags came first.
        let args = std::env::args_os().chain(words.into_iter().map(OsString::from));
        cli = match cli::parse_from(args) {
            Ok(cli) => cli,
            Err(e) => return usage(e),
        };
    }
    let Some(command) = cli.command else {
        return fail(cli.json, tr("no command"));
    };
    match command {
        Command::Agent => run_agent(),
        Command::Selftest => run_selftest(),
        Command::Completions { shell } => run_completions(shell),
        command => run_command(
            command,
            cli.json,
            cli.vault,
            cli.master_password,
            cli.master_password_stdin,
        ),
    }
}

/// `bramble` on its own: the command menu at a terminal, as `vp` opens its own. Otherwise the help,
/// as a usage error (or its JSON form), since a script that ran this meant something else.
fn chosen_command(json: bool) -> Result<Vec<String>, ExitCode> {
    if json {
        let error = tr("Name a command; `bramble --help` lists them.");
        println!("{}", json!({ "success": false, "error": error }));
        return Err(ExitCode::from(2));
    }
    #[cfg(unix)]
    if std::io::stdin().is_terminal() && std::io::stderr().is_terminal() {
        return match bramble_cli::client::menu::run() {
            Ok(Some(words)) => Ok(words),
            Ok(None) => Err(ExitCode::from(130)),
            Err(e) => Err(fail(
                false,
                &tr_with("the menu failed: {error}", &[("error", &e.to_string())]),
            )),
        };
    }
    let help = cli::command().render_help();
    let colour = std::io::stderr().is_terminal() && header::palette() != header::Palette::None;
    if colour {
        eprint!("{}", help.ansi());
    } else {
        eprint!("{help}");
    }
    Err(ExitCode::from(2))
}

/// With --json, a mistyped command is a JSON failure too, so a script reads one shape. Help and
/// --version print as usual.
fn usage(e: clap::Error) -> ExitCode {
    let json = std::env::args().any(|a| a == "--json");
    if json && !matches!(e.kind(), ErrorKind::DisplayHelp | ErrorKind::DisplayVersion) {
        // The message without clap's usage block, on one line.
        let rendered = e.render().to_string();
        let message = rendered.split("\n\n").next().unwrap_or("invalid arguments");
        let message = message.split_whitespace().collect::<Vec<_>>().join(" ");
        let error = message.strip_prefix("error: ").unwrap_or(&message);
        println!("{}", json!({ "success": false, "error": error }));
        return ExitCode::from(2);
    }
    e.exit()
}

fn fail(json: bool, error: &str) -> ExitCode {
    if json {
        println!("{}", json!({ "success": false, "error": error }));
    } else {
        eprintln!("bramble: {error}");
    }
    ExitCode::FAILURE
}

#[cfg(unix)]
fn run_command(
    command: Command,
    json: bool,
    vault: Option<String>,
    password: Option<String>,
    password_stdin: bool,
) -> ExitCode {
    use bramble_cli::client;
    let password = if password_stdin {
        match client::prompt::line_from_stdin() {
            Ok(p) => Some(p),
            Err(e) => return fail(json, &e),
        }
    } else {
        password
    };
    let command = if cli::reads_stdin(&command) && !std::io::stdin().is_terminal() {
        if password_stdin {
            return fail(
                json,
                tr("Standard input carries the master password here, so it can't carry this too. Unlock first with `bramble unlock`."),
            );
        }
        match client::prompt::line_from_stdin() {
            Ok(line) => cli::with_piped(command, line),
            Err(e) => return fail(json, &e),
        }
    } else {
        command
    };
    let interactive = std::io::stdin().is_terminal() && std::io::stderr().is_terminal();
    let command = match cli::with_file(command, interactive && !json, |prompt| {
        client::prompt::ask("text", prompt)
    }) {
        Ok(command) => command,
        Err(e) => return fail(json, &e),
    };
    match cli::to_request(command, vault, password, interactive, json) {
        Ok(request) => client::run(request, json),
        Err(e) => fail(json, &e),
    }
}

#[cfg(not(unix))]
fn run_command(
    command: Command,
    json: bool,
    _: Option<String>,
    _: Option<String>,
    _: bool,
) -> ExitCode {
    let _ = command;
    fail(
        json,
        "the agent doesn't run on Windows yet (docs/cli.md, phase 4)",
    )
}

#[cfg(unix)]
fn run_agent() -> ExitCode {
    match bramble_cli::agent::run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => fail(false, &e),
    }
}

#[cfg(not(unix))]
fn run_agent() -> ExitCode {
    fail(
        false,
        "the agent doesn't run on Windows yet (docs/cli.md, phase 4)",
    )
}

/// Printed here, with no agent: the script comes from the command line's own definition.
fn run_completions(shell: Option<clap_complete::Shell>) -> ExitCode {
    if let Err(e) = cli::completions(shell, &mut std::io::stdout()) {
        return fail(false, &e);
    }
    if std::io::stdout().is_terminal() {
        let tip = tr_with(
            "Tip: save this where your shell loads completions, e.g. {zsh}, {bash} or {fish}.",
            &[
                (
                    "zsh",
                    "`bramble completions zsh > \"${fpath[1]}/_bramble\"`",
                ),
                (
                    "bash",
                    "`bramble completions bash > ~/.local/share/bash-completion/completions/bramble`",
                ),
                (
                    "fish",
                    "`bramble completions fish > ~/.config/fish/completions/bramble.fish`",
                ),
            ],
        );
        eprintln!("{tip}");
    }
    ExitCode::SUCCESS
}

fn run_selftest() -> ExitCode {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .expect("tokio runtime");
    // The command reports a failure as data, so read it: a build that can't pass must exit non-zero.
    let outcome = runtime
        .block_on(selftest())
        .and_then(|json| serde_json::from_str::<Handled>(&json).map_err(|e| e.to_string()));
    match outcome {
        Ok(Handled::Done { data, .. }) => {
            println!("{data}");
            ExitCode::SUCCESS
        }
        Ok(Handled::Failed { error, .. }) => fail(false, &error),
        Err(e) => fail(false, &e),
    }
}

async fn selftest() -> Result<String, String> {
    let dir = std::env::temp_dir().join(format!("bramble-selftest-{}", std::process::id()));
    std::fs::create_dir_all(&dir).map_err(|e| format!("temp dir: {e}"))?;
    let result = async {
        let engine = Engine::new(Rc::new(Host::new(dir.clone())), Rc::new(Stderr)).await?;
        engine.eval("bramble-cli.js", BUNDLE).await?;
        engine
            .call("__brambleHandle", r#"{"command":"selftest"}"#)
            .await
    }
    .await;
    let _ = std::fs::remove_dir_all(&dir);
    result
}
