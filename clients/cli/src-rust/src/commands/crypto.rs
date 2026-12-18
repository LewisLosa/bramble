//! The vault crypto core, as the desktop app exposes it (clients/desktop/src-tauri/src/crypto.rs).
//!
//! Thin wrappers over `vault_crypto`, linked natively. The vault key lives in this process and is
//! never handed to JavaScript: `export_vek` exists for pairing only, as on the desktop.

use serde::Deserialize;
use serde_json::Value;
use vault_crypto::{CryptoError, EncryptedPayload, PortableVault, WrappedFileKey};
use zeroize::Zeroizing;

use super::{args, CmdResult, Reply};

/// Core's messages are already sanitized (no key material), so they pass through as they are.
fn map<T: serde::Serialize>(r: Result<T, CryptoError>) -> CmdResult {
    Reply::json(r.map_err(|e| e.to_string())?)
}

/// The core hands a new key back to its caller; this process keeps it loaded, so the copy goes.
fn wipe(vek_b64: String) {
    drop(Zeroizing::new(vek_b64));
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VekB64 {
    vek_b64: Zeroizing<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WrapPassword {
    password: Zeroizing<String>,
    salt_b64: String,
    slot_id_b64: String,
    magic_version: Vec<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnwrapPassword {
    password: Zeroizing<String>,
    salt_b64: String,
    slot_id_b64: String,
    verifier_b64: String,
    wrap_iv_b64: String,
    wrapped_vek_b64: String,
    magic_version: Vec<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VerifyPassword {
    password: Zeroizing<String>,
    salt_b64: String,
    slot_id_b64: String,
    verifier_b64: String,
    magic_version: Vec<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlaintextJson {
    plaintext_json: String,
}

#[derive(Deserialize)]
struct Payload {
    payload: EncryptedPayload,
}

#[derive(Deserialize)]
struct Payloads {
    payloads: Vec<EncryptedPayload>,
}

#[derive(Deserialize)]
struct Plaintext {
    plaintext: String,
}

#[derive(Deserialize)]
struct VekSealed {
    iv: String,
    ciphertext: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MailboxKey {
    group_key_b64: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MailboxSeal {
    group_key_b64: String,
    aad: String,
    plaintext: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MailboxOpen {
    group_key_b64: String,
    aad: String,
    sealed_b64: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SealPortable {
    entries_json: String,
    password: Zeroizing<String>,
    magic_version: Vec<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenPortable {
    password: Zeroizing<String>,
    file: PortableVault,
    magic_version: Vec<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenBackup {
    password: Zeroizing<String>,
    file: PortableVault,
    magic_version: Vec<u8>,
    entries: Vec<EncryptedPayload>,
    files: Vec<WrappedFileKey>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pkcs8 {
    pkcs8_b64: Zeroizing<String>,
}

pub fn dispatch(name: &str, raw: Value) -> CmdResult {
    match name {
        "is_locked" => Reply::json(vault_crypto::is_locked()),
        "lock" => {
            vault_crypto::lock();
            Ok(Reply::unit())
        }
        "generate_vek" => map(vault_crypto::generate_vek().map(wipe)),
        "unlock_with_vek" => {
            let a: VekB64 = args(raw)?;
            map(vault_crypto::unlock_with_vek(a.vek_b64.to_string()))
        }
        "export_vek" => map(vault_crypto::export_vek()),
        "generate_salt" => map(vault_crypto::generate_salt()),
        "generate_slot_id" => map(vault_crypto::generate_slot_id()),
        "wrap_vek_password" => {
            let a: WrapPassword = args(raw)?;
            map(vault_crypto::wrap_vek_password(
                a.password.to_string(),
                a.salt_b64,
                a.slot_id_b64,
                a.magic_version,
            ))
        }
        "unwrap_vek_password" => {
            let a: UnwrapPassword = args(raw)?;
            map(vault_crypto::unwrap_vek_password(
                a.password.to_string(),
                a.salt_b64,
                a.slot_id_b64,
                a.verifier_b64,
                a.wrap_iv_b64,
                a.wrapped_vek_b64,
                a.magic_version,
            ))
        }
        "verify_password_slot" => {
            let a: VerifyPassword = args(raw)?;
            map(vault_crypto::verify_password_slot(
                a.password.to_string(),
                a.salt_b64,
                a.slot_id_b64,
                a.verifier_b64,
                a.magic_version,
            ))
        }
        "encrypt_entry" => map(vault_crypto::encrypt_entry(
            args::<PlaintextJson>(raw)?.plaintext_json,
        )),
        "decrypt_entry" => {
            let p = args::<Payload>(raw)?.payload;
            map(vault_crypto::decrypt_entry(
                p.ciphertext,
                p.iv,
                p.wrapped_dek,
                p.dek_iv,
            ))
        }
        // One call for the whole vault; an entry that fails is null, in order.
        "decrypt_entries" => map(vault_crypto::decrypt_entries_core(
            &args::<Payloads>(raw)?.payloads,
        )),
        "encrypt_with_vek" => map(vault_crypto::encrypt_with_vek(
            args::<Plaintext>(raw)?.plaintext,
        )),
        "decrypt_with_vek" => {
            let a: VekSealed = args(raw)?;
            map(vault_crypto::decrypt_with_vek(a.iv, a.ciphertext))
        }
        "mailbox_id" => map(vault_crypto::mailbox::mailbox_id(
            args::<MailboxKey>(raw)?.group_key_b64,
        )),
        "mailbox_seal" => {
            let a: MailboxSeal = args(raw)?;
            map(vault_crypto::mailbox::mailbox_seal(
                a.group_key_b64,
                a.aad,
                a.plaintext,
            ))
        }
        "mailbox_open" => {
            let a: MailboxOpen = args(raw)?;
            map(vault_crypto::mailbox::mailbox_open(
                a.group_key_b64,
                a.aad,
                a.sealed_b64,
            ))
        }
        // A .bramble file, under a key made for that file alone, never the vault's.
        "seal_portable_vault" => {
            let a: SealPortable = args(raw)?;
            map(vault_crypto::seal_portable_vault(
                a.entries_json,
                a.password.to_string(),
                a.magic_version,
            ))
        }
        // null is a wrong password, not an error.
        "open_portable_vault" => {
            let a: OpenPortable = args(raw)?;
            map(vault_crypto::open_portable_vault(
                a.password.to_string(),
                a.file,
                a.magic_version,
            ))
        }
        // A full backup merged into the open vault, as `import` from a .bramble does. None for a
        // wrong password.
        "open_vault_backup" => {
            let a: OpenBackup = args(raw)?;
            map(vault_crypto::open_vault_backup(
                a.password.to_string(),
                a.file,
                a.magic_version,
                a.entries,
                a.files,
            ))
        }
        // A passkey from another manager's export, so an import keeps it rather than dropping it.
        "passkey_import_pkcs8" => {
            let a: Pkcs8 = args(raw)?;
            map(vault_crypto::passkey_import_pkcs8(a.pkcs8_b64.to_string()))
        }
        other => Err(format!("unknown command crypto_{other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn value(r: CmdResult) -> Value {
        match r.unwrap() {
            Reply::Json(v) => v,
            Reply::Bytes(_) => panic!("expected JSON"),
        }
    }

    // One test, because the vault key is process-wide state and tests run in parallel.
    #[test]
    fn a_password_slot_unlocks_and_entries_round_trip() {
        let magic = json!([86, 76, 84, 49]);
        value(dispatch("generate_vek", json!({})));
        let salt = value(dispatch("generate_salt", json!({})));
        let slot = value(dispatch("generate_slot_id", json!({})));
        let wrapped = value(dispatch(
            "wrap_vek_password",
            json!({ "password": "pw", "saltB64": salt, "slotIdB64": slot, "magicVersion": magic }),
        ));
        let sealed = value(dispatch(
            "encrypt_entry",
            json!({ "plaintextJson": "{\"n\":1}" }),
        ));
        dispatch("lock", json!({})).unwrap();
        assert_eq!(value(dispatch("is_locked", json!({}))), json!(true));

        let unwrap = |password: &str| {
            value(dispatch(
                "unwrap_vek_password",
                json!({
                    "password": password, "saltB64": salt, "slotIdB64": slot,
                    "verifierB64": wrapped["verifier"], "wrapIvB64": wrapped["wrapIv"],
                    "wrappedVekB64": wrapped["wrappedVek"], "magicVersion": magic,
                }),
            ))
        };
        assert_eq!(unwrap("wrong"), json!(false));
        assert_eq!(unwrap("pw"), json!(true));
        assert_eq!(
            value(dispatch(
                "decrypt_entries",
                json!({ "payloads": [sealed, sealed] })
            )),
            json!(["{\"n\":1}", "{\"n\":1}"])
        );
        dispatch("lock", json!({})).unwrap();
        assert!(dispatch("decrypt_entry", json!({ "payload": sealed })).is_err());
    }

    #[test]
    fn unknown_commands_and_bad_arguments_are_errors() {
        assert!(dispatch("nope", json!({})).is_err());
        assert!(dispatch("encrypt_entry", json!({ "wrong": 1 })).is_err());
    }
}
