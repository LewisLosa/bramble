use std::{process::ExitCode, rc::Rc};

use bramble_cli::{
    commands::Host,
    engine::{Engine, Stderr},
    BUNDLE,
};
use clap::{Parser, Subcommand};

#[derive(Parser)]
#[command(
    name = "bramble",
    version,
    about = "Bramble password manager, on the command line"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Checks this build: creates a vault in a temporary folder, saves to it, locks it and opens
    /// it again, through the same code every command uses.
    #[command(hide = true)]
    Selftest,
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .expect("tokio runtime");
    let result = match cli.command {
        Command::Selftest => runtime.block_on(selftest()),
    };
    match result {
        Ok(out) => {
            println!("{out}");
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("bramble: {e}");
            ExitCode::FAILURE
        }
    }
}

async fn selftest() -> Result<String, String> {
    let dir = std::env::temp_dir().join(format!("bramble-selftest-{}", std::process::id()));
    std::fs::create_dir_all(&dir).map_err(|e| format!("temp dir: {e}"))?;
    let result = async {
        let engine = Engine::new(
            Host {
                data_dir: dir.clone(),
            },
            Rc::new(Stderr),
        )
        .await?;
        engine.eval("bramble-cli.js", BUNDLE).await?;
        engine
            .call("__brambleHandle", r#"{"command":"selftest"}"#)
            .await
    }
    .await;
    let _ = std::fs::remove_dir_all(&dir);
    result
}
