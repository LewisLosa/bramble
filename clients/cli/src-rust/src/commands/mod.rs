//! What the TypeScript half's `invoke` reaches.
//!
//! The names and argument shapes are the desktop app's Tauri commands, so the adapters in
//! `clients/cli/src/adapters` mirror `clients/desktop/src/adapters` and core sees the same shapes.

pub mod crypto;
pub mod fs;
pub mod lease;
pub mod secure;
pub mod storage;
pub mod sync_crypto;
pub mod ui;

use std::{cell::RefCell, future::Future, path::PathBuf, pin::Pin, rc::Rc};

use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;

/// A command's answer: JSON for most, raw bytes for vault files, which JavaScript receives as a
/// `Uint8Array` rather than a number array.
#[derive(Debug, PartialEq)]
pub enum Reply {
    Json(Value),
    Bytes(Vec<u8>),
}

pub type CmdResult = Result<Reply, String>;

impl Reply {
    pub fn unit() -> Reply {
        Reply::Json(Value::Null)
    }

    pub fn json<T: Serialize>(value: T) -> CmdResult {
        serde_json::to_value(value)
            .map(Reply::Json)
            .map_err(|e| format!("encode reply: {e}"))
    }
}

/// One call from `invoke`. A `Uint8Array` argument rides in `bytes`, never in the JSON.
pub struct Request {
    pub command: String,
    pub args: Value,
    pub bytes: Option<Vec<u8>>,
}

/// A command's question: "secret", "confirm", "text", or "select" from `choices`.
pub struct Question {
    pub kind: String,
    pub prompt: String,
    pub choices: Vec<crate::protocol::Choice>,
}

/// Answers a command's questions: the client on the other end of the agent's socket.
pub trait Asker {
    fn ask(&self, question: Question) -> Pin<Box<dyn Future<Output = Result<String, String>>>>;
    fn say(&self, line: String) -> Pin<Box<dyn Future<Output = Result<(), String>>>>;
    /// Whether whoever asked is still there: a command waiting on the network checks, so one
    /// left by a closed terminal ends rather than holding the agent.
    fn alive(&self) -> Pin<Box<dyn Future<Output = bool>>>;
}

/// What the request being served brings: who to ask, and the only files it may touch.
#[derive(Clone)]
pub struct Scope {
    pub asker: Rc<dyn Asker>,
    /// Absolute paths the client named on this command to read (`--backup-file`, `import`'s
    /// file). See docs/cli.md, Vaults.
    pub grants: Vec<PathBuf>,
    /// Absolute paths it named to create or replace (`export`'s file).
    pub writes: Vec<PathBuf>,
}

/// What every command can reach.
pub struct Host {
    /// This app's data dir: the vaults and meta.json. Never the desktop app's.
    pub data_dir: PathBuf,
    /// Set by the agent for each request, and cleared after it.
    pub scope: RefCell<Option<Scope>>,
    /// The right to sync this data dir's vaults, while held (`lease`).
    pub lease: RefCell<Option<vault_store::Held>>,
}

impl Host {
    pub fn new(data_dir: PathBuf) -> Self {
        Host {
            data_dir,
            scope: RefCell::new(None),
            lease: RefCell::new(None),
        }
    }

    /// The current request's scope, cloned so no borrow is held across an await.
    pub fn scope(&self) -> Result<Scope, String> {
        self.scope
            .borrow()
            .clone()
            .ok_or_else(|| "no request is being served".to_string())
    }
}

pub async fn dispatch(host: &Host, request: Request) -> CmdResult {
    let Request {
        command,
        args,
        bytes,
    } = request;
    if let Some(name) = command.strip_prefix("storage_") {
        return storage::dispatch(host, name, args, bytes);
    }
    if let Some(name) = command.strip_prefix("crypto_") {
        return crypto::dispatch(name, args);
    }
    if let Some(name) = command.strip_prefix("fs_") {
        return fs::dispatch(host, name, args, bytes);
    }
    if let Some(name) = command.strip_prefix("sync_") {
        return sync_crypto::dispatch(name, args).await;
    }
    if let Some(name) = command.strip_prefix("net_") {
        return crate::net::http::dispatch(name, args, bytes).await;
    }
    if let Some(name) = command.strip_prefix("lease_") {
        return lease::dispatch(host, name);
    }
    if let Some(name) = command.strip_prefix("secure_") {
        return secure::dispatch(name, args).await;
    }
    if let Some(name) = command.strip_prefix("ui_") {
        return ui::dispatch(host, name, args).await;
    }
    Err(format!("unknown command {command}"))
}

pub(crate) fn args<T: DeserializeOwned>(value: Value) -> Result<T, String> {
    serde_json::from_value(value).map_err(|e| format!("bad arguments: {e}"))
}
