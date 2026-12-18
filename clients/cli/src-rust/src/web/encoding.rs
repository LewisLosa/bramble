//! UTF-8 for the web layer's `TextEncoder` and `TextDecoder`.

/// `TextDecoder("utf-8").decode`. Invalid bytes become U+FFFD unless `fatal`, which throws instead;
/// a leading byte-order mark is dropped unless `ignore_bom`.
pub fn decode_utf8(bytes: &[u8], fatal: bool, ignore_bom: bool) -> Result<String, String> {
    let bytes = match bytes.strip_prefix(b"\xEF\xBB\xBF") {
        Some(rest) if !ignore_bom => rest,
        _ => bytes,
    };
    if fatal {
        return std::str::from_utf8(bytes)
            .map(str::to_owned)
            .map_err(|_| "The encoded data was not valid utf-8".to_string());
    }
    // Rust replaces each maximal invalid subpart with one U+FFFD, which is what the Encoding
    // Standard asks for.
    Ok(String::from_utf8_lossy(bytes).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_and_drops_the_bom() {
        assert_eq!(
            decode_utf8("\u{FEFF}hé".as_bytes(), false, false).unwrap(),
            "hé"
        );
        assert_eq!(
            decode_utf8("\u{FEFF}hé".as_bytes(), false, true).unwrap(),
            "\u{FEFF}hé"
        );
    }

    #[test]
    fn invalid_bytes_are_replaced_or_refused() {
        // A truncated three-byte sequence is one replacement, then the next character.
        assert_eq!(
            decode_utf8(b"a\xE2\x82b", false, false).unwrap(),
            "a\u{FFFD}b"
        );
        assert!(decode_utf8(b"a\xE2\x82b", true, false).is_err());
    }
}
