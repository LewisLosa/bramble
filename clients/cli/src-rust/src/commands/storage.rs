//! The vault files and meta.json, through the layer the desktop app uses (packages/vault-store).

use serde::Deserialize;
use serde_json::Value;
use vault_store as ops;

use super::{args, CmdResult, Host, Reply};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Vault {
    vault_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NamedVault {
    vault_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Quarantine {
    json: String,
    vault_id: Option<String>,
}

#[derive(Deserialize)]
struct Key {
    key: String,
}

#[derive(Deserialize)]
struct Token {
    token: u64,
}

#[derive(Deserialize)]
struct KeyValue {
    key: String,
    value: Value,
}

/// Tests only: a local server standing in for Bramble's hosted mailbox, from
/// BRAMBLE_TEST_HOSTED_MAILBOX. Not in a release build, so nothing there can send an account number
/// anywhere but Bramble's mailbox.
#[cfg(debug_assertions)]
fn test_hosted_mailbox() -> Option<String> {
    std::env::var("BRAMBLE_TEST_HOSTED_MAILBOX").ok()
}

#[cfg(not(debug_assertions))]
fn test_hosted_mailbox() -> Option<String> {
    None
}

pub fn dispatch(host: &Host, name: &str, raw: Value, bytes: Option<Vec<u8>>) -> CmdResult {
    let root = host.data_dir.as_path();
    let vault = |raw: Value| args::<Vault>(raw).map(|v| v.vault_id);
    match name {
        "has_vault" => Reply::json(ops::has_vault(root, vault(raw)?.as_deref())?),
        "read_vault" => Ok(Reply::Bytes(ops::read_vault(root, vault(raw)?.as_deref())?)),
        "write_vault" => {
            let blob = bytes.ok_or("write_vault needs the vault's bytes")?;
            ops::write_vault(root, &blob, vault(raw)?.as_deref())?;
            Ok(Reply::unit())
        }
        "read_vault_backup" => Ok(
            match ops::read_vault_backup(root, vault(raw)?.as_deref())? {
                Some(blob) => Reply::Bytes(blob),
                None => Reply::unit(),
            },
        ),
        "restore_vault_backup" => {
            Reply::json(ops::restore_vault_backup(root, vault(raw)?.as_deref())?)
        }
        "read_quarantine" => Reply::json(ops::read_quarantine(root, vault(raw)?.as_deref())?),
        "write_quarantine" => {
            let q: Quarantine = args(raw)?;
            ops::write_quarantine(root, &q.json, q.vault_id.as_deref())?;
            Ok(Reply::unit())
        }
        "delete_vault" => {
            ops::delete_vault(root, &args::<NamedVault>(raw)?.vault_id)?;
            Ok(Reply::unit())
        }
        "get_meta" => Reply::json(ops::get_meta(root, &args::<Key>(raw)?.key)?),
        "set_meta" => {
            let kv: KeyValue = args(raw)?;
            ops::set_meta(root, kv.key, kv.value)?;
            Ok(Reply::unit())
        }
        "remove_meta" => {
            ops::remove_meta(root, &args::<Key>(raw)?.key)?;
            Ok(Reply::unit())
        }
        // Core's withVaultWriteLock across processes: the desktop app may share these files.
        "hold_writes" => Reply::json(ops::hold_writes(root)?),
        "release_writes" => {
            ops::release_writes(args::<Token>(raw)?.token)?;
            Ok(Reply::unit())
        }
        "changed_elsewhere" => Reply::json(ops::changed_elsewhere(root)?),
        "where" => Ok(Reply::Json(serde_json::json!({
            "dataDir": root,
            "sharedWithDesktop": crate::paths::is_desktop_dir(root),
            // "macos", "linux", "windows": the desktop app's name for this device follows it.
            "os": std::env::consts::OS,
            "testHostedMailbox": test_hosted_mailbox(),
        }))),
        other => Err(format!("unknown command storage_{other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn host() -> (tempfile::TempDir, Host) {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::new(dir.path().to_path_buf());
        (dir, host)
    }

    #[test]
    fn a_vault_written_with_bytes_reads_back_as_bytes() {
        let (_dir, host) = host();
        let id = json!({ "vaultId": "v1" });
        assert_eq!(
            dispatch(&host, "has_vault", id.clone(), None),
            Ok(Reply::Json(json!(false)))
        );
        dispatch(&host, "write_vault", id.clone(), Some(b"sealed".to_vec())).unwrap();
        assert_eq!(
            dispatch(&host, "read_vault", id.clone(), None),
            Ok(Reply::Bytes(b"sealed".to_vec()))
        );
        assert_eq!(
            dispatch(&host, "read_vault_backup", id.clone(), None),
            Ok(Reply::unit())
        );
        dispatch(&host, "write_vault", id.clone(), Some(b"newer".to_vec())).unwrap();
        assert_eq!(
            dispatch(&host, "read_vault_backup", id, None),
            Ok(Reply::Bytes(b"sealed".to_vec()))
        );
    }

    #[test]
    fn writing_a_vault_without_bytes_is_refused() {
        let (_dir, host) = host();
        assert!(dispatch(&host, "write_vault", json!({}), None).is_err());
    }

    #[test]
    fn meta_round_trips() {
        let (_dir, host) = host();
        dispatch(
            &host,
            "set_meta",
            json!({ "key": "k", "value": { "a": [1, 2] } }),
            None,
        )
        .unwrap();
        assert_eq!(
            dispatch(&host, "get_meta", json!({ "key": "k" }), None),
            Ok(Reply::Json(json!({ "a": [1, 2] })))
        );
        dispatch(&host, "remove_meta", json!({ "key": "k" }), None).unwrap();
        assert_eq!(
            dispatch(&host, "get_meta", json!({ "key": "k" }), None),
            Ok(Reply::unit())
        );
    }

    #[test]
    fn ids_that_would_escape_the_vaults_dir_are_refused() {
        let (_dir, host) = host();
        assert!(dispatch(&host, "read_vault", json!({ "vaultId": "../x" }), None).is_err());
    }
}
