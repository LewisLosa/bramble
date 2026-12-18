//! The cryptography behind the web layer's `crypto.subtle` and `crypto.getRandomValues`.
//!
//! Only what core calls, all with raw keys: SHA-2 digests, HMAC, HKDF and AES-GCM with a 96-bit IV
//! and a 128-bit tag. Anything else is `NotSupported`, which the web layer throws as a
//! `NotSupportedError`, so a new use in core fails loudly here instead of computing something else.

use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes128Gcm, Aes256Gcm, Nonce,
};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256, Sha384, Sha512};

/// Named after the DOMException each becomes in JavaScript.
#[derive(Debug, PartialEq, Eq)]
pub enum CryptoError {
    NotSupported(String),
    Operation(String),
}

impl CryptoError {
    pub fn dom_name(&self) -> &'static str {
        match self {
            CryptoError::NotSupported(_) => "NotSupportedError",
            CryptoError::Operation(_) => "OperationError",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            CryptoError::NotSupported(m) | CryptoError::Operation(m) => m,
        }
    }
}

type Result<T> = std::result::Result<T, CryptoError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Hash {
    Sha256,
    Sha384,
    Sha512,
}

impl Hash {
    /// Web Crypto names, which compare case-insensitively.
    pub fn parse(name: &str) -> Result<Self> {
        match name.to_ascii_uppercase().as_str() {
            "SHA-256" => Ok(Hash::Sha256),
            "SHA-384" => Ok(Hash::Sha384),
            "SHA-512" => Ok(Hash::Sha512),
            _ => Err(CryptoError::NotSupported(format!("hash {name}"))),
        }
    }
}

pub fn digest(hash: Hash, data: &[u8]) -> Vec<u8> {
    match hash {
        Hash::Sha256 => Sha256::digest(data).to_vec(),
        Hash::Sha384 => Sha384::digest(data).to_vec(),
        Hash::Sha512 => Sha512::digest(data).to_vec(),
    }
}

fn mac_error(_: hmac::digest::InvalidLength) -> CryptoError {
    CryptoError::Operation("invalid HMAC key".into())
}

/// Runs `$body` with `$m`, an HMAC keyed with `$key` under the hash `$hash` names.
macro_rules! with_hmac {
    ($hash:expr, $key:expr, |$m:ident| $body:expr) => {
        match $hash {
            Hash::Sha256 => {
                let mut $m = <Hmac<Sha256> as Mac>::new_from_slice($key).map_err(mac_error)?;
                $body
            }
            Hash::Sha384 => {
                let mut $m = <Hmac<Sha384> as Mac>::new_from_slice($key).map_err(mac_error)?;
                $body
            }
            Hash::Sha512 => {
                let mut $m = <Hmac<Sha512> as Mac>::new_from_slice($key).map_err(mac_error)?;
                $body
            }
        }
    };
}

pub fn hmac_sign(hash: Hash, key: &[u8], data: &[u8]) -> Result<Vec<u8>> {
    Ok(with_hmac!(hash, key, |m| {
        m.update(data);
        m.finalize().into_bytes().to_vec()
    }))
}

/// In constant time, as `verify` must be.
pub fn hmac_verify(hash: Hash, key: &[u8], data: &[u8], signature: &[u8]) -> Result<bool> {
    Ok(with_hmac!(hash, key, |m| {
        m.update(data);
        m.verify_slice(signature).is_ok()
    }))
}

pub fn hkdf(hash: Hash, ikm: &[u8], salt: &[u8], info: &[u8], length: usize) -> Result<Vec<u8>> {
    let mut out = vec![0u8; length];
    let too_long = |_| CryptoError::Operation("HKDF output too long".into());
    match hash {
        Hash::Sha256 => Hkdf::<Sha256>::new(Some(salt), ikm)
            .expand(info, &mut out)
            .map_err(too_long)?,
        Hash::Sha384 => Hkdf::<Sha384>::new(Some(salt), ikm)
            .expand(info, &mut out)
            .map_err(too_long)?,
        Hash::Sha512 => Hkdf::<Sha512>::new(Some(salt), ikm)
            .expand(info, &mut out)
            .map_err(too_long)?,
    }
    Ok(out)
}

const IV_BYTES: usize = 12;

fn check_iv(iv: &[u8]) -> Result<&Nonce<aes_gcm::aead::consts::U12>> {
    if iv.len() != IV_BYTES {
        return Err(CryptoError::NotSupported(format!(
            "AES-GCM with a {}-byte IV",
            iv.len()
        )));
    }
    Ok(Nonce::from_slice(iv))
}

/// Ciphertext with the 16-byte tag appended, as Web Crypto returns it.
pub fn aes_gcm_encrypt(key: &[u8], iv: &[u8], aad: &[u8], plaintext: &[u8]) -> Result<Vec<u8>> {
    let nonce = check_iv(iv)?;
    let payload = Payload {
        msg: plaintext,
        aad,
    };
    let sealed = match key.len() {
        16 => Aes128Gcm::new_from_slice(key)
            .expect("16-byte key")
            .encrypt(nonce, payload),
        32 => Aes256Gcm::new_from_slice(key)
            .expect("32-byte key")
            .encrypt(nonce, payload),
        n => {
            return Err(CryptoError::NotSupported(format!(
                "AES-GCM with a {n}-byte key"
            )))
        }
    };
    sealed.map_err(|_| CryptoError::Operation("AES-GCM encryption failed".into()))
}

/// A wrong key, IV, AAD or a changed byte all fail the same way, with no plaintext.
pub fn aes_gcm_decrypt(key: &[u8], iv: &[u8], aad: &[u8], sealed: &[u8]) -> Result<Vec<u8>> {
    let nonce = check_iv(iv)?;
    let payload = Payload { msg: sealed, aad };
    let opened = match key.len() {
        16 => Aes128Gcm::new_from_slice(key)
            .expect("16-byte key")
            .decrypt(nonce, payload),
        32 => Aes256Gcm::new_from_slice(key)
            .expect("32-byte key")
            .decrypt(nonce, payload),
        n => {
            return Err(CryptoError::NotSupported(format!(
                "AES-GCM with a {n}-byte key"
            )))
        }
    };
    opened.map_err(|_| CryptoError::Operation("AES-GCM decryption failed".into()))
}

/// The limit `getRandomValues` has in every browser.
pub const MAX_RANDOM_BYTES: usize = 65_536;

pub fn random_bytes(length: usize) -> Result<Vec<u8>> {
    let mut out = vec![0u8; length];
    getrandom::getrandom(&mut out)
        .map_err(|e| CryptoError::Operation(format!("no randomness: {e}")))?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }

    #[test]
    fn sha256_of_abc() {
        assert_eq!(
            digest(Hash::Sha256, b"abc"),
            hex("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        );
    }

    #[test]
    fn hash_names_compare_without_case() {
        assert_eq!(Hash::parse("sha-256"), Ok(Hash::Sha256));
        assert!(matches!(
            Hash::parse("SHA-1"),
            Err(CryptoError::NotSupported(_))
        ));
    }

    // RFC 4231, test case 2.
    #[test]
    fn hmac_sha256_matches_rfc_4231() {
        let mac = hmac_sign(Hash::Sha256, b"Jefe", b"what do ya want for nothing?").unwrap();
        assert_eq!(
            mac,
            hex("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843")
        );
        assert!(hmac_verify(Hash::Sha256, b"Jefe", b"what do ya want for nothing?", &mac).unwrap());
        let mut bad = mac.clone();
        bad[0] ^= 1;
        assert!(
            !hmac_verify(Hash::Sha256, b"Jefe", b"what do ya want for nothing?", &bad).unwrap()
        );
    }

    // RFC 5869, test case 1.
    #[test]
    fn hkdf_sha256_matches_rfc_5869() {
        let okm = hkdf(
            Hash::Sha256,
            &hex("0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b"),
            &hex("000102030405060708090a0b0c"),
            &hex("f0f1f2f3f4f5f6f7f8f9"),
            42,
        )
        .unwrap();
        assert_eq!(
            okm,
            hex("3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865")
        );
    }

    #[test]
    fn hkdf_refuses_more_than_it_can_expand() {
        assert!(hkdf(Hash::Sha256, b"k", b"", b"", 255 * 32 + 1).is_err());
    }

    // The GCM spec's test case 2: AES-128, zero key, zero IV, one zero block.
    #[test]
    fn aes_gcm_matches_the_spec_vector() {
        let sealed = aes_gcm_encrypt(&[0; 16], &[0; 12], &[], &[0; 16]).unwrap();
        assert_eq!(
            sealed,
            hex("0388dace60b6a392f328c2b971b2fe78ab6e47d42cec13bdf53a67b21257bddf")
        );
        assert_eq!(
            aes_gcm_decrypt(&[0; 16], &[0; 12], &[], &sealed).unwrap(),
            vec![0; 16]
        );
    }

    #[test]
    fn aes_gcm_round_trips_with_aad_and_refuses_any_change() {
        let key = [7u8; 32];
        let iv = [9u8; 12];
        let sealed = aes_gcm_encrypt(&key, &iv, b"header", b"secret").unwrap();
        assert_eq!(
            aes_gcm_decrypt(&key, &iv, b"header", &sealed).unwrap(),
            b"secret"
        );
        let mut flipped = sealed.clone();
        flipped[0] ^= 1;
        for (aad, data) in [(&b"header"[..], &flipped), (&b"other"[..], &sealed)] {
            assert_eq!(
                aes_gcm_decrypt(&key, &iv, aad, data),
                Err(CryptoError::Operation("AES-GCM decryption failed".into()))
            );
        }
    }

    #[test]
    fn aes_gcm_refuses_shapes_core_never_uses() {
        assert!(matches!(
            aes_gcm_encrypt(&[0; 24], &[0; 12], &[], b""),
            Err(CryptoError::NotSupported(_))
        ));
        assert!(matches!(
            aes_gcm_encrypt(&[0; 32], &[0; 16], &[], b""),
            Err(CryptoError::NotSupported(_))
        ));
    }

    #[test]
    fn random_bytes_are_the_length_asked_for_and_not_all_zero() {
        let a = random_bytes(32).unwrap();
        assert_eq!(a.len(), 32);
        assert_ne!(a, vec![0; 32]);
        assert_ne!(a, random_bytes(32).unwrap());
    }
}
