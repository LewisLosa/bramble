//! The background process that owns the data dir and holds the open vault. Every command reaches
//! it over the socket; nothing else touches the files. See docs/cli.md, "Processes".

mod harden;
mod peer;

use std::{
    cell::RefCell,
    fs::{File, OpenOptions},
    future::Future,
    io::Write,
    path::{Path, PathBuf},
    pin::Pin,
    rc::Rc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde_json::json;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    net::{
        unix::{OwnedReadHalf, OwnedWriteHalf},
        UnixListener, UnixStream,
    },
    sync::Mutex,
    time::Instant,
};

use crate::{
    commands::{Asker, Host, Question, Scope},
    engine::{Engine, Log},
    paths,
    protocol::{self, Handled, Request, ToAgent, ToClient},
    BUNDLE,
};

/// `bramble config idle-lock`, in minutes (src/commands/config.ts).
pub const IDLE_LOCK_KEY: &str = "cli.idleLockMinutes";
const IDLE_LOCK_MINUTES: std::ops::RangeInclusive<u64> = 1..=1440;
const IDLE_LOCK_FALLBACK_MINUTES: u64 = 15;

/// How long an unlocked vault stays open with nothing asked of it, and how long a locked agent
/// waits for another command before it exits. Each can be set in the environment (seconds), for
/// scripts and for tests; the idle lock otherwise comes from `config idle-lock`.
pub struct Timers {
    pub idle_lock_override: Option<Duration>,
    pub exit_when_locked: Duration,
}

impl Timers {
    pub fn from_env() -> Self {
        let secs = |name: &str| {
            std::env::var(name)
                .ok()
                .and_then(|v| v.parse::<u64>().ok())
                .map(Duration::from_secs)
        };
        Timers {
            idle_lock_override: secs("BRAMBLE_CLI_IDLE_LOCK_SECONDS"),
            exit_when_locked: secs("BRAMBLE_CLI_EXIT_AFTER_SECONDS")
                .unwrap_or(Duration::from_secs(10)),
        }
    }

    /// Read afresh each time the timer is set, so a change with `config` applies from the next
    /// command on. A value out of bounds (edited by hand) is ignored, not obeyed.
    pub fn idle_lock(&self, data_dir: &Path) -> Duration {
        self.idle_lock_override.unwrap_or_else(|| {
            let minutes = vault_store::get_meta(data_dir, IDLE_LOCK_KEY)
                .ok()
                .flatten()
                .and_then(|v| v.as_u64())
                .filter(|m| IDLE_LOCK_MINUTES.contains(m))
                .unwrap_or(IDLE_LOCK_FALLBACK_MINUTES);
            Duration::from_secs(minutes * 60)
        })
    }
}

/// The agent's log, beside the vaults and owner-only. Never a secret in it: requests are logged by
/// command name and caller, never their arguments.
struct FileLog(RefCell<File>);

impl Log for FileLog {
    fn write(&self, level: &str, message: &str) {
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        let _ = writeln!(self.0.borrow_mut(), "{secs} [{level}] {message}");
    }
}

pub fn run() -> Result<(), String> {
    let data_dir = paths::data_dir()?;
    std::fs::create_dir_all(&data_dir).map_err(|e| format!("{}: {e}", data_dir.display()))?;
    vault_store::restrict_dir(&data_dir)?;
    // The agent's own files, apart from the vaults (and from the desktop app's files, when the data
    // dir is the desktop's).
    let own = paths::lock_path(&data_dir);
    let own = own.parent().ok_or("no agent folder")?;
    std::fs::create_dir_all(own).map_err(|e| format!("{}: {e}", own.display()))?;
    vault_store::restrict_dir(own)?;
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(paths::lock_path(&data_dir))
        .map_err(|e| format!("agent lock: {e}"))?;
    vault_store::restrict_file(&paths::lock_path(&data_dir))?;
    if lock.try_lock().is_err() {
        // Another agent has this data dir; the client will reach that one.
        return Ok(());
    }
    harden::harden();
    // Everything the agent creates is owner-only from the start: the vaults, its log, and an
    // export, whose temporary file a writer elsewhere (core-rust's KeePass) creates itself.
    // SAFETY: a plain syscall on this process.
    unsafe {
        libc::umask(0o077);
    }
    let log_file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(paths::log_path(&data_dir))
        .map_err(|e| format!("agent log: {e}"))?;
    vault_store::restrict_file(&paths::log_path(&data_dir))?;
    let log: Rc<dyn Log> = Rc::new(FileLog(RefCell::new(log_file)));

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    let local = tokio::task::LocalSet::new();
    let result = local.block_on(
        &runtime,
        serve(data_dir, Timers::from_env(), log.clone(), lock),
    );
    if let Err(e) = &result {
        log.write("error", e);
    }
    result
}

/// `lock` is the agent lock, held until this agent stops or steps aside.
async fn serve(
    data_dir: PathBuf,
    timers: Timers,
    log: Rc<dyn Log>,
    lock: std::fs::File,
) -> Result<(), String> {
    let own = protocol::program_id();
    let socket = paths::socket_path(&data_dir);
    // Ours to replace: we hold the lock, so whatever is there is a dead agent's.
    let _ = std::fs::remove_file(&socket);
    let listener = UnixListener::bind(&socket).map_err(|e| format!("{}: {e}", socket.display()))?;
    vault_store::restrict_file(&socket)?;

    let host = Rc::new(Host::new(data_dir.clone()));
    let engine = Engine::new(host.clone(), log.clone()).await?;
    engine.eval("bramble-cli.js", BUNDLE).await?;
    let drive_log = log.clone();
    let drive = engine.drive();
    tokio::task::spawn_local(async move {
        if let Err(e) = drive.await {
            drive_log.write("error", &format!("a background job failed: {e}"));
        }
    });
    log.write("info", "agent started");

    let mut unlocked = false;
    let mut deadline = Instant::now() + timers.exit_when_locked;
    let mut stepping_aside = None;
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let (stream, _) = accepted.map_err(|e| e.to_string())?;
                match peer::same_user(&stream) {
                    Err(e) => {
                        log.write("warn", &e);
                        continue;
                    }
                    Ok(pid) => match serve_connection(stream, &engine, &host, &log, &own, &peer::program(pid)).await {
                        Served::Ran(Some(now)) => unlocked = now,
                        Served::Ran(None) => {}
                        Served::OtherProgram(hang_up) => {
                            stepping_aside = Some(hang_up);
                            break;
                        }
                    },
                }
                deadline = Instant::now() + if unlocked { timers.idle_lock(&data_dir) } else { timers.exit_when_locked };
            }
            _ = tokio::time::sleep_until(deadline) => {
                if !unlocked {
                    break;
                }
                let lock = json!({ "command": "lock", "interactive": false }).to_string();
                *host.scope.borrow_mut() = Some(Scope { asker: Rc::new(Nobody), grants: vec![], writes: vec![] });
                let locked = engine.call("__brambleHandle", &lock).await;
                *host.scope.borrow_mut() = None;
                if let Err(e) = locked {
                    log.write("error", &format!("idle lock failed: {e}"));
                }
                log.write("info", "locked after the idle timeout");
                unlocked = false;
                deadline = Instant::now() + timers.exit_when_locked;
            }
        }
    }
    // In this order, so the client this agent hangs up on starts a new one when it tries again:
    // the socket gone, nothing listening, the lock free.
    let _ = std::fs::remove_file(&socket);
    drop(listener);
    drop(lock);
    drop(stepping_aside);
    log.write("info", "agent stopped");
    Ok(())
}

/// What serving one connection came to.
enum Served {
    /// Whether a vault is open now, once the command got that far.
    Ran(Option<bool>),
    /// The client is another program file, an update most likely: hang up on it without taking
    /// the request, once this agent has stepped aside, and its retry starts an agent of its own.
    OtherProgram(Writer),
}

type Reader = Rc<Mutex<Lines<BufReader<OwnedReadHalf>>>>;
type Writer = Rc<Mutex<OwnedWriteHalf>>;

async fn send(writer: &Writer, message: &ToClient) -> Result<(), String> {
    let mut line = serde_json::to_string(message).map_err(|e| e.to_string())?;
    line.push('\n');
    writer
        .lock()
        .await
        .write_all(line.as_bytes())
        .await
        .map_err(|e| format!("the client went away: {e}"))
}

async fn receive(reader: &Reader) -> Result<ToAgent, String> {
    let line = reader
        .lock()
        .await
        .next_line()
        .await
        .map_err(|e| e.to_string())?
        .ok_or("the client went away")?;
    serde_json::from_str(&line).map_err(|e| format!("bad message from the client: {e}"))
}

/// The client on this connection, answering a command's questions.
struct SocketAsker {
    reader: Reader,
    writer: Writer,
}

impl Asker for SocketAsker {
    fn ask(&self, q: Question) -> Pin<Box<dyn Future<Output = Result<String, String>>>> {
        let (reader, writer) = (self.reader.clone(), self.writer.clone());
        Box::pin(async move {
            let ask = ToClient::Ask {
                kind: q.kind,
                prompt: q.prompt,
                choices: q.choices,
            };
            send(&writer, &ask).await?;
            match receive(&reader).await? {
                ToAgent::Answer { answer } => Ok(answer),
                ToAgent::Request(_) => Err("the client sent a request instead of an answer".into()),
            }
        })
    }

    fn say(&self, line: String) -> Pin<Box<dyn Future<Output = Result<(), String>>>> {
        let writer = self.writer.clone();
        Box::pin(async move { send(&writer, &ToClient::Say { line }).await })
    }
    fn alive(&self) -> Pin<Box<dyn Future<Output = bool>>> {
        let writer = self.writer.clone();
        Box::pin(async move { send(&writer, &ToClient::Ping).await.is_ok() })
    }
}

/// For the agent's own requests (the idle lock): nobody to ask.
struct Nobody;

impl Asker for Nobody {
    fn ask(&self, _: Question) -> Pin<Box<dyn Future<Output = Result<String, String>>>> {
        Box::pin(async { Err("nobody to ask".to_string()) })
    }
    fn say(&self, _: String) -> Pin<Box<dyn Future<Output = Result<(), String>>>> {
        Box::pin(async { Ok(()) })
    }
    fn alive(&self) -> Pin<Box<dyn Future<Output = bool>>> {
        Box::pin(async { true })
    }
}

/// Grants must be absolute: the client resolves paths against its own working directory.
fn check_grants(grants: &[PathBuf]) -> Result<(), String> {
    match grants.iter().find(|p| !Path::is_absolute(p)) {
        Some(p) => Err(format!("{} isn't an absolute path", p.display())),
        None => Ok(()),
    }
}

/// Serves one request. Returns whether a vault is open afterwards, or None when nothing ran.
async fn serve_connection(
    stream: UnixStream,
    engine: &Engine,
    host: &Rc<Host>,
    log: &Rc<dyn Log>,
    own: &str,
    caller: &str,
) -> Served {
    let (read, write) = stream.into_split();
    let reader: Reader = Rc::new(Mutex::new(BufReader::new(read).lines()));
    let writer: Writer = Rc::new(Mutex::new(write));
    let request: Request = match receive(&reader).await {
        Ok(ToAgent::Request(r)) => r,
        Ok(ToAgent::Answer { .. }) => {
            let _ = send(
                &writer,
                &ToClient::Error {
                    message: "expected a request".into(),
                },
            )
            .await;
            return Served::Ran(None);
        }
        Err(e) => {
            log.write("warn", &e);
            return Served::Ran(None);
        }
    };
    if protocol::other_program(own, &request.program) {
        log.write(
            "info",
            &format!(
                "{} from another program file ({caller}): stepping aside",
                request.command
            ),
        );
        return Served::OtherProgram(writer);
    }
    if let Err(message) = check_grants(&request.grants).and(check_grants(&request.writes)) {
        let _ = send(&writer, &ToClient::Error { message }).await;
        return Served::Ran(None);
    }
    log.write("info", &format!("{} from {caller}", request.command));
    if send(&writer, &ToClient::Accepted).await.is_err() {
        return Served::Ran(None);
    }

    *host.scope.borrow_mut() = Some(Scope {
        asker: Rc::new(SocketAsker {
            reader: reader.clone(),
            writer: writer.clone(),
        }),
        grants: request.grants.clone(),
        writes: request.writes.clone(),
    });
    // Absent, not null, when not given: the TypeScript side reads a missing field as "ask".
    let call = crate::cli::without_nulls(json!({
        "command": request.command,
        "args": request.args,
        "interactive": request.interactive,
        "vault": request.vault,
        "password": request.password,
        "pickers": request.pickers,
        "locale": request.locale,
    }))
    .to_string();
    let outcome = engine.call("__brambleHandle", &call).await;
    *host.scope.borrow_mut() = None;

    let (message, unlocked) = match outcome.map(|json| serde_json::from_str::<Handled>(&json)) {
        Ok(Ok(Handled::Done {
            data,
            text,
            unlocked,
        })) => (ToClient::Done { data, text }, Some(unlocked)),
        Ok(Ok(Handled::Failed { error, unlocked })) => {
            (ToClient::Error { message: error }, Some(unlocked))
        }
        Ok(Err(e)) => (
            ToClient::Error {
                message: format!("bad answer from the command: {e}"),
            },
            None,
        ),
        Err(e) => {
            log.write("error", &format!("{}: {e}", request.command));
            (
                ToClient::Error {
                    message: e.lines().next().unwrap_or("failed").to_string(),
                },
                None,
            )
        }
    };
    let _ = send(&writer, &message).await;
    Served::Ran(unlocked)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_idle_lock_comes_from_config_within_bounds_unless_the_environment_sets_it() {
        let dir = tempfile::tempdir().unwrap();
        let timers = Timers {
            idle_lock_override: None,
            exit_when_locked: Duration::from_secs(10),
        };
        assert_eq!(timers.idle_lock(dir.path()), Duration::from_secs(15 * 60));
        for (stored, minutes) in [(30, 30), (0, 15), (1441, 15), (1440, 1440)] {
            vault_store::set_meta(dir.path(), IDLE_LOCK_KEY.into(), json!(stored)).unwrap();
            assert_eq!(
                timers.idle_lock(dir.path()),
                Duration::from_secs(minutes * 60),
                "{stored}"
            );
        }
        let overridden = Timers {
            idle_lock_override: Some(Duration::from_secs(2)),
            ..timers
        };
        assert_eq!(overridden.idle_lock(dir.path()), Duration::from_secs(2));
    }
}
