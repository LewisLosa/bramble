//! `bramble` as people run it: sends one request to the agent (starting it if it isn't running),
//! answers its questions on the terminal, and prints the result. Writes nothing in the data dir;
//! reads one setting there, the language (`crate::i18n`).

pub mod menu;
pub mod picker;
pub mod prompt;

use std::{path::Path, process::ExitCode, time::Duration};

use serde_json::{Map, Value};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
};

use crate::{
    header,
    i18n::{tr, tr_with},
    paths,
    protocol::{Request, ToAgent, ToClient},
};

/// `english` with the error that caused it in its `{error}`.
fn failed(english: &str, error: impl std::fmt::Display) -> String {
    tr_with(english, &[("error", &error.to_string())])
}

/// How long a freshly started agent gets to open its socket.
const START_WAIT: Duration = Duration::from_secs(10);

enum Outcome {
    Done { data: Value, text: String },
    Failed(String),
}

pub fn run(request: Request, json: bool) -> ExitCode {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    let outcome = runtime
        .block_on(exchange(&request))
        .unwrap_or_else(Outcome::Failed);
    print(outcome, json)
}

/// `{"success": true, ...data}` or `{"success": false, "error": ...}`, always on standard output with
/// `--json`, so a script reads one stream either way. See docs/cli.md, "Output".
fn print(outcome: Outcome, json: bool) -> ExitCode {
    match outcome {
        Outcome::Done { data, text } => {
            if json {
                let mut out = Map::new();
                out.insert("success".into(), Value::Bool(true));
                if let Value::Object(fields) = data {
                    out.extend(fields);
                }
                println!("{}", Value::Object(out));
            } else if !text.is_empty() {
                println!("{text}");
            }
            ExitCode::SUCCESS
        }
        Outcome::Failed(error) => {
            if json {
                let mut out = Map::new();
                out.insert("success".into(), Value::Bool(false));
                out.insert("error".into(), Value::String(error));
                println!("{}", Value::Object(out));
            } else {
                eprintln!("bramble: {error}");
            }
            ExitCode::FAILURE
        }
    }
}

async fn exchange(request: &Request) -> Result<Outcome, String> {
    let socket = paths::socket_path(&paths::data_dir()?);
    // Once more if the agent went away before taking the request (it was exiting as we connected).
    for attempt in 0..2 {
        let stream = connect_or_start(&socket).await?;
        match converse(stream, request).await? {
            Some(outcome) => return Ok(outcome),
            None if attempt == 0 => continue,
            None => break,
        }
    }
    Err(tr("the agent didn't take the request; see agent.log in the data dir").into())
}

/// None when the agent closed the connection before accepting the request, which is safe to retry.
async fn converse(stream: UnixStream, request: &Request) -> Result<Option<Outcome>, String> {
    let (read, mut write) = stream.into_split();
    let mut lines = BufReader::new(read).lines();
    let send = |message: &ToAgent| {
        let mut line = serde_json::to_string(message).expect("message");
        line.push('\n');
        line
    };
    if write
        .write_all(send(&ToAgent::Request(request.clone())).as_bytes())
        .await
        .is_err()
    {
        return Ok(None);
    }
    let mut accepted = false;
    loop {
        let line = match lines.next_line().await {
            Ok(Some(line)) => line,
            _ if !accepted => return Ok(None),
            _ => {
                return Err(
                    tr("the agent stopped mid-command; see agent.log in the data dir").into(),
                )
            }
        };
        match serde_json::from_str::<ToClient>(&line)
            .map_err(|e| failed(crate::en!("bad message from the agent: {error}"), e))?
        {
            ToClient::Accepted => accepted = true,
            ToClient::Say { line } => eprintln!("{line}"),
            ToClient::Ping => {}
            ToClient::Ask {
                kind,
                prompt,
                choices,
            } => {
                // Blocking is fine: there is nothing else for the client to do while someone types.
                let answer = if kind == "select" {
                    pick(&prompt, choices)
                } else {
                    prompt::ask(&kind, &prompt)?
                };
                write
                    .write_all(send(&ToAgent::Answer { answer }).as_bytes())
                    .await
                    .map_err(|e| failed(crate::en!("the agent went away: {error}"), e))?;
            }
            ToClient::Done { data, text } => return Ok(Some(Outcome::Done { data, text })),
            ToClient::Error { message } => return Ok(Some(Outcome::Failed(message))),
        }
    }
}

/// The picker, under the header the first time one shows. Ctrl+C there ends this client at once,
/// with the exit code a cancelled command has (130); the agent sees it go and runs nothing.
fn pick(prompt: &str, choices: Vec<picker::Choice>) -> String {
    use std::sync::atomic::{AtomicBool, Ordering};
    static HEADED: AtomicBool = AtomicBool::new(false);
    if !HEADED.swap(true, Ordering::Relaxed) {
        eprintln!("{}\n", header::banner(header::palette()));
    }
    match picker::run(prompt, choices, picker::LIST, "") {
        Ok(Some(choice)) => choice.value,
        Ok(None) => std::process::exit(130),
        Err(e) => {
            eprintln!(
                "bramble: {}",
                failed(crate::en!("the picker failed: {error}"), e)
            );
            std::process::exit(1);
        }
    }
}

async fn connect_or_start(socket: &Path) -> Result<UnixStream, String> {
    if let Ok(stream) = UnixStream::connect(socket).await {
        return Ok(stream);
    }
    start_agent()?;
    let deadline = tokio::time::Instant::now() + START_WAIT;
    loop {
        if let Ok(stream) = UnixStream::connect(socket).await {
            return Ok(stream);
        }
        if tokio::time::Instant::now() > deadline {
            return Err(tr("the agent didn't start; see agent.log in the data dir").into());
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// `bramble agent`, detached: its own session, so closing this terminal doesn't end it.
fn start_agent() -> Result<(), String> {
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    let exe = std::env::current_exe()
        .map_err(|e| failed(crate::en!("finding this program: {error}"), e))?;
    let mut command = Command::new(exe);
    command
        .arg("agent")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // Past standard error, whatever this client was handed and didn't close on exec: a pipe from
    // a parent that leaks one (a CI runner, `expect`) would otherwise stay open for as long as the
    // agent runs, and its reader wait on it.
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: a plain syscall writing to a local.
    let open_max = match unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } {
        0 => limit.rlim_cur.min(65_536) as libc::c_int,
        _ => 1024,
    };
    // SAFETY: setsid and fcntl are async-signal-safe and touch nothing of the parent's. Marking
    // descriptors close-on-exec, rather than closing them, leaves std's own exec-error pipe alone.
    unsafe {
        command.pre_exec(move || {
            libc::setsid();
            for fd in 3..open_max {
                libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
            }
            Ok(())
        });
    }
    command
        .spawn()
        .map_err(|e| failed(crate::en!("starting the agent: {error}"), e))?;
    Ok(())
}
