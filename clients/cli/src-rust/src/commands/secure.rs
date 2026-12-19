//! The desktop app's credential store, where it keeps this device's sync keys. Sharing the app's
//! folder, the CLI is that same device, so it reads them there and keeps them there (docs/cli.md,
//! "Sharing the desktop app's vaults"). The commands and the JSON in the values are the desktop's,
//! and only the two sync keys can be reached: the app keeps other secrets beside them.
//!
//! Reads are cached for the agent's life, as the desktop app caches them: macOS ties a keychain item
//! to the program that made it, so a read by another can ask for the login password.

use std::{collections::HashMap, sync::Mutex};

use serde::Deserialize;
use zeroize::Zeroizing;

use super::{args, CmdResult, Reply};

/// This device's two sync keys (core's sync/host/device-keys.ts).
const NAMES: [&str; 2] = ["sync.deviceKeypair", "sync.signingKey"];

#[derive(Deserialize)]
struct Key {
    key: String,
}

#[derive(Deserialize)]
struct KeyValue {
    key: String,
    value: String,
}

/// Looked up once: `None` inside means looked up and absent.
static CACHE: Mutex<Option<HashMap<String, Option<Zeroizing<String>>>>> = Mutex::new(None);

fn cached(key: &str) -> Option<Option<String>> {
    let guard = CACHE.lock().ok()?;
    let hit = guard.as_ref()?.get(key)?;
    Some(hit.as_ref().map(|v| v.to_string()))
}

fn remember(key: &str, value: Option<String>) {
    if let Ok(mut guard) = CACHE.lock() {
        guard
            .get_or_insert_with(HashMap::new)
            .insert(key.to_string(), value.map(Zeroizing::new));
    }
}

fn named(key: &str) -> Result<(), String> {
    if NAMES.contains(&key) {
        Ok(())
    } else {
        Err(format!("{key} is not readable or writable from here"))
    }
}

fn read(key: &str) -> Result<Option<String>, String> {
    if let Some(hit) = cached(key) {
        return Ok(hit);
    }
    let found = store::get(key)?;
    remember(key, found.clone());
    Ok(found)
}

fn write(key: &str, value: &str) -> Result<(), String> {
    store::set(key, value)?;
    remember(key, Some(value.to_string()));
    Ok(())
}

fn erase(key: &str) -> Result<(), String> {
    store::delete(key)?;
    remember(key, None);
    Ok(())
}

/// The OS credential store, on the ladder the desktop app climbs (vault-store's `credentials`).
#[cfg(not(test))]
mod store {
    use std::sync::OnceLock;

    use vault_store::credentials::{self, Tier};

    fn tier() -> Tier {
        static TIER: OnceLock<Tier> = OnceLock::new();
        *TIER.get_or_init(credentials::best_tier)
    }

    pub fn get(key: &str) -> Result<Option<String>, String> {
        credentials::get(tier(), key)
    }

    pub fn set(key: &str, value: &str) -> Result<(), String> {
        credentials::set(tier(), key, value)
    }

    pub fn delete(key: &str) -> Result<(), String> {
        credentials::delete(tier(), key)
    }
}

/// Tests never reach the machine's real store: the cache above stands in for it.
#[cfg(test)]
mod store {
    pub fn get(_: &str) -> Result<Option<String>, String> {
        Ok(None)
    }

    pub fn set(_: &str, _: &str) -> Result<(), String> {
        Ok(())
    }

    pub fn delete(_: &str) -> Result<(), String> {
        Ok(())
    }
}

/// Off the agent's thread: a first read may wait on a password prompt.
pub async fn dispatch(name: &str, raw: serde_json::Value) -> CmdResult {
    let name = name.to_string();
    tokio::task::spawn_blocking(move || match name.as_str() {
        "get" => {
            let Key { key } = args(raw)?;
            named(&key)?;
            Reply::json(read(&key)?)
        }
        "set" => {
            let KeyValue { key, value } = args(raw)?;
            named(&key)?;
            write(&key, &value)?;
            Ok(Reply::unit())
        }
        "delete" => {
            let Key { key } = args(raw)?;
            named(&key)?;
            erase(&key)?;
            Ok(Reply::unit())
        }
        other => Err(format!("unknown command secure_{other}")),
    })
    .await
    .map_err(|e| format!("credential store: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn only_the_sync_keys_are_reachable_and_a_write_reads_back() {
        let refused = dispatch("get", json!({ "key": "backup.creds:v:t" })).await;
        assert!(refused.unwrap_err().contains("not readable"));
        dispatch(
            "set",
            json!({ "key": "sync.signingKey", "value": "{\"publicKey\":\"P\"}" }),
        )
        .await
        .unwrap();
        assert_eq!(
            dispatch("get", json!({ "key": "sync.signingKey" })).await,
            Ok(Reply::Json(json!("{\"publicKey\":\"P\"}")))
        );
        dispatch("delete", json!({ "key": "sync.signingKey" }))
            .await
            .unwrap();
        assert_eq!(
            dispatch("get", json!({ "key": "sync.signingKey" })).await,
            Ok(Reply::Json(json!(null)))
        );
    }
}
