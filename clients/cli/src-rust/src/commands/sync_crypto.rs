//! The sync host's crypto: Noise, Nostr signing, roster signatures and admission, CPace and the
//! short code's seal, as the desktop exposes them (clients/desktop/src-tauri/src/sync_crypto.rs),
//! by the same names and camelCase arguments, so `src/sync-crypto.ts` mirrors the desktop's.
//!
//! The three that run Argon2id go to tokio's blocking threads: the agent serves everything on
//! one thread, and the relay's sockets and timers keep running while a pairing stretches its
//! password.

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use vault_crypto::{handshake, nostr, pake, roster_sig, short_code_kem, CryptoError};
use zeroize::Zeroizing;

use super::{args, CmdResult, Reply};

fn map<T: Serialize>(r: Result<T, CryptoError>) -> CmdResult {
    Reply::json(r.map_err(|e| e.to_string())?)
}

/// Runs `f` on a blocking thread with its arguments.
async fn blocking<A, T>(
    raw: Value,
    f: impl FnOnce(A) -> Result<T, CryptoError> + Send + 'static,
) -> CmdResult
where
    A: DeserializeOwned + Send + 'static,
    T: Serialize + Send + 'static,
{
    let a: A = args(raw)?;
    let out = tokio::task::spawn_blocking(move || f(a))
        .await
        .map_err(|e| format!("crypto thread: {e}"))?;
    map(out)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Start {
    local_priv_b64: Zeroizing<String>,
    remote_pub_b64: String,
    psk_b64: Option<Zeroizing<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Enroll {
    local_priv_b64: Zeroizing<String>,
    psk_b64: Zeroizing<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Session {
    session_id: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Read {
    session_id: u32,
    message_b64: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Encrypt {
    session_id: u32,
    plaintext: Zeroizing<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Decrypt {
    session_id: u32,
    ciphertext_b64: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Secret {
    secret_b64: Zeroizing<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NostrSign {
    secret_b64: Zeroizing<String>,
    message_hex: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NostrVerify {
    public_key_hex: String,
    message_hex: String,
    signature_hex: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RosterSign {
    secret_b64: Zeroizing<String>,
    message: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RosterVerify {
    public_key_b64: String,
    message: String,
    signature_b64: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Admission {
    password: Zeroizing<String>,
    salt_b64: String,
    #[serde(default)]
    message: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PakeStart {
    session_id: u32,
    password: Zeroizing<String>,
    salt_b64: String,
    own_static_b64: String,
    initiator: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PakeFinish {
    session_id: u32,
    peer_message_b64: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PakeVerify {
    session_id: u32,
    peer_tag_b64: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct KemSeal {
    session_id: u32,
    ek_b64: String,
    plaintext: Zeroizing<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct KemOpen {
    session_id: u32,
    kem_b64: String,
    sealed_b64: String,
}

pub async fn dispatch(name: &str, raw: Value) -> CmdResult {
    match name {
        // Noise: XXpsk3 to enroll a new device, KK once both statics are known.
        "handshake_generate_keypair" => map(handshake::handshake_generate_keypair()),
        "handshake_start_initiator" => {
            let a: Start = args(raw)?;
            map(handshake::handshake_start_initiator(
                a.local_priv_b64.to_string(),
                a.remote_pub_b64,
                a.psk_b64.map(|p| p.to_string()),
            ))
        }
        "handshake_start_responder" => {
            let a: Start = args(raw)?;
            map(handshake::handshake_start_responder(
                a.local_priv_b64.to_string(),
                a.remote_pub_b64,
                a.psk_b64.map(|p| p.to_string()),
            ))
        }
        "handshake_enroll_initiator" => {
            let a: Enroll = args(raw)?;
            map(handshake::handshake_enroll_initiator(
                a.local_priv_b64.to_string(),
                a.psk_b64.to_string(),
            ))
        }
        "handshake_enroll_responder" => {
            let a: Enroll = args(raw)?;
            map(handshake::handshake_enroll_responder(
                a.local_priv_b64.to_string(),
                a.psk_b64.to_string(),
            ))
        }
        "handshake_read" => {
            let a: Read = args(raw)?;
            map(handshake::handshake_read(a.session_id, a.message_b64))
        }
        "handshake_encrypt" => {
            let a: Encrypt = args(raw)?;
            map(handshake::handshake_encrypt(
                a.session_id,
                a.plaintext.to_string(),
            ))
        }
        "handshake_decrypt" => {
            let a: Decrypt = args(raw)?;
            map(handshake::handshake_decrypt(a.session_id, a.ciphertext_b64))
        }
        "handshake_remote_static" => {
            let a: Session = args(raw)?;
            map(handshake::handshake_remote_static(a.session_id))
        }
        "handshake_close" => {
            let a: Session = args(raw)?;
            handshake::handshake_close(a.session_id);
            Ok(Reply::unit())
        }

        // Nostr event signing, for the relay used as signaling.
        "nostr_generate_key" => map(nostr::nostr_generate_key()),
        "nostr_public_key" => {
            let a: Secret = args(raw)?;
            map(nostr::nostr_public_key(a.secret_b64.to_string()))
        }
        "nostr_sign" => {
            let a: NostrSign = args(raw)?;
            map(nostr::nostr_sign(a.secret_b64.to_string(), a.message_hex))
        }
        "nostr_verify" => {
            let a: NostrVerify = args(raw)?;
            map(nostr::nostr_verify(
                a.public_key_hex,
                a.message_hex,
                a.signature_hex,
            ))
        }

        // Ed25519 roster-entry signing, and the password-derived admission key.
        "roster_sig_generate_key" => map(roster_sig::roster_sig_generate_key()),
        "roster_sig_public_key" => {
            let a: Secret = args(raw)?;
            map(roster_sig::roster_sig_public_key(a.secret_b64.to_string()))
        }
        "roster_sign" => {
            let a: RosterSign = args(raw)?;
            map(roster_sig::roster_sign(a.secret_b64.to_string(), a.message))
        }
        "roster_verify" => {
            let a: RosterVerify = args(raw)?;
            map(roster_sig::roster_verify(
                a.public_key_b64,
                a.message,
                a.signature_b64,
            ))
        }
        "roster_admission_public_key" => {
            blocking(raw, |a: Admission| {
                roster_sig::roster_admission_public_key(a.password.to_string(), a.salt_b64)
            })
            .await
        }
        "roster_admission_sign" => {
            blocking(raw, |a: Admission| {
                roster_sig::roster_admission_sign(a.password.to_string(), a.salt_b64, a.message)
            })
            .await
        }

        // Pairing's password exchange (CPace), keyed by the enrollment session.
        "pairing_pake_start" => {
            blocking(raw, |a: PakeStart| {
                pake::pairing_pake_start(
                    a.session_id,
                    a.password.to_string(),
                    a.salt_b64,
                    a.own_static_b64,
                    a.initiator,
                )
            })
            .await
        }
        "pairing_pake_finish" => {
            let a: PakeFinish = args(raw)?;
            map(pake::pairing_pake_finish(a.session_id, a.peer_message_b64))
        }
        "pairing_pake_verify" => {
            let a: PakeVerify = args(raw)?;
            map(pake::pairing_pake_verify(a.session_id, a.peer_tag_b64))
        }

        // The short code's ML-KEM seal, keyed by the courier's session.
        "short_code_kem_keypair" => {
            let a: Session = args(raw)?;
            map(short_code_kem::short_code_kem_keypair(a.session_id))
        }
        "short_code_kem_seal" => {
            let a: KemSeal = args(raw)?;
            map(short_code_kem::short_code_kem_seal(
                a.session_id,
                a.ek_b64,
                a.plaintext.to_string(),
            ))
        }
        "short_code_kem_open" => {
            let a: KemOpen = args(raw)?;
            map(short_code_kem::short_code_kem_open(
                a.session_id,
                a.kem_b64,
                a.sealed_b64,
            ))
        }
        other => Err(format!("unknown command sync_{other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn value(reply: CmdResult) -> Value {
        match reply {
            Ok(Reply::Json(v)) => v,
            other => panic!("{other:?}"),
        }
    }

    #[tokio::test]
    async fn two_sides_enroll_over_noise_and_seal_a_message() {
        let a = value(dispatch("handshake_generate_keypair", json!({})).await);
        let b = value(dispatch("handshake_generate_keypair", json!({})).await);
        let psk = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
        let start = value(
            dispatch(
                "handshake_enroll_initiator",
                json!({ "localPrivB64": a["privateKey"], "pskB64": psk }),
            )
            .await,
        );
        let responder = value(
            dispatch(
                "handshake_enroll_responder",
                json!({ "localPrivB64": b["privateKey"], "pskB64": psk }),
            )
            .await,
        );
        let (i, r) = (start["sessionId"].clone(), responder.clone());
        let mut to_responder = start["message"].clone();
        // XX has three messages; read and answer until both are done.
        let mut responder_done = false;
        let mut initiator_done = false;
        for _ in 0..3 {
            let read = value(
                dispatch(
                    "handshake_read",
                    json!({ "sessionId": r, "messageB64": to_responder }),
                )
                .await,
            );
            responder_done = read["done"] == true;
            let Some(back) = read.get("message").filter(|m| !m.is_null()).cloned() else {
                break;
            };
            let read = value(
                dispatch(
                    "handshake_read",
                    json!({ "sessionId": i, "messageB64": back }),
                )
                .await,
            );
            initiator_done = read["done"] == true;
            match read.get("message").filter(|m| !m.is_null()) {
                Some(m) => to_responder = m.clone(),
                None => break,
            }
        }
        if !responder_done {
            let read = value(
                dispatch(
                    "handshake_read",
                    json!({ "sessionId": r, "messageB64": to_responder }),
                )
                .await,
            );
            responder_done = read["done"] == true;
        }
        assert!(initiator_done && responder_done);
        let sealed = value(
            dispatch(
                "handshake_encrypt",
                json!({ "sessionId": i, "plaintext": "hello" }),
            )
            .await,
        );
        let opened = value(
            dispatch(
                "handshake_decrypt",
                json!({ "sessionId": r, "ciphertextB64": sealed }),
            )
            .await,
        );
        assert_eq!(opened, "hello");
        for id in [i, r] {
            dispatch("handshake_close", json!({ "sessionId": id }))
                .await
                .unwrap();
        }
    }

    #[tokio::test]
    async fn roster_signatures_and_an_admission_key_on_a_blocking_thread() {
        let key = value(dispatch("roster_sig_generate_key", json!({})).await);
        let sig = value(
            dispatch(
                "roster_sign",
                json!({ "secretB64": key["secretKey"], "message": "m" }),
            )
            .await,
        );
        let ok = value(
            dispatch(
                "roster_verify",
                json!({ "publicKeyB64": key["publicKey"], "message": "m", "signatureB64": sig }),
            )
            .await,
        );
        assert_eq!(ok, true);
        let admission = dispatch(
            "roster_admission_public_key",
            json!({ "password": "pw", "saltB64": "AAAAAAAAAAAAAAAAAAAAAA==" }),
        )
        .await;
        assert!(value(admission).as_str().is_some_and(|k| !k.is_empty()));
        assert!(dispatch("nope", json!({})).await.is_err());
    }
    #[tokio::test]
    async fn every_command_the_typescript_bridge_calls_is_here() {
        let bridge = include_str!("../../../src/sync-crypto.ts");
        let mut names: Vec<&str> = bridge
            .split("invoke(\"sync_")
            .skip(1)
            .filter_map(|rest| rest.split('"').next())
            .collect();
        names.sort();
        names.dedup();
        assert_eq!(names.len(), 26, "{names:?}");
        for name in names {
            // Empty arguments: the right command refuses them; only a missing one says "unknown".
            let reply = dispatch(name, json!({})).await;
            assert!(
                !matches!(&reply, Err(e) if e.starts_with("unknown command")),
                "{name}"
            );
        }
    }
}
