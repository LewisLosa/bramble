use std::{io::IsTerminal, process::ExitCode, rc::Rc};

use bramble_cli::{
    cli::{self, Cli, Command},
    commands::Host,
    engine::{Engine, Stderr},
    protocol::Handled,
    BUNDLE,
};
use clap::{error::ErrorKind, Parser};
use serde_json::json;

fn main() -> ExitCode {
    let cli = match Cli::try_parse() {
        Ok(cli) => cli,
        Err(e) => return usage(e),
    };
    match cli.command {
        Command::Agent => run_agent(),
        Command::Selftest => run_selftest(),
        command => run_command(
            command,
            cli.json,
            cli.vault,
            cli.master_password,
            cli.master_password_stdin,
        ),
    }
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
        match client::prompt::password_from_stdin() {
            Ok(p) => Some(p),
            Err(e) => return fail(json, &e),
        }
    } else {
        password
    };
    let interactive = std::io::stdin().is_terminal() && std::io::stderr().is_terminal();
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
