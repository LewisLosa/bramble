//! What the TypeScript half's `invoke` reaches.
//!
//! The names and argument shapes are the desktop app's Tauri commands, so the adapters in
//! `clients/cli/src/adapters` mirror `clients/desktop/src/adapters` and core sees the same shapes.

pub mod crypto;
pub mod storage;

use std::path::PathBuf;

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

/// What every command can reach.
pub struct Host {
    /// This app's data dir: the vaults and meta.json. Never the desktop app's.
    pub data_dir: PathBuf,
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
    Err(format!("unknown command {command}"))
}

pub(crate) fn args<T: DeserializeOwned>(value: Value) -> Result<T, String> {
    serde_json::from_value(value).map_err(|e| format!("bad arguments: {e}"))
}
