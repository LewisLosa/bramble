//! WHATWG URL parsing for the web layer's `URL` and `URLSearchParams`.
//!
//! The `url` crate implements the URL Standard, and its `quirks` module is the standard's getters
//! and setters, so `URL` here behaves as a browser's does instead of approximating it.

use serde::Serialize;
use url::{form_urlencoded, quirks, Url};

/// Every component `URL` exposes, read in one call so JavaScript holds a plain snapshot.
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct UrlParts {
    pub href: String,
    pub origin: String,
    pub protocol: String,
    pub username: String,
    pub password: String,
    pub host: String,
    pub hostname: String,
    pub port: String,
    pub pathname: String,
    pub search: String,
    pub hash: String,
}

impl From<&Url> for UrlParts {
    fn from(url: &Url) -> Self {
        UrlParts {
            href: quirks::href(url).to_string(),
            origin: quirks::origin(url),
            protocol: quirks::protocol(url).to_string(),
            username: quirks::username(url).to_string(),
            password: quirks::password(url).to_string(),
            host: quirks::host(url).to_string(),
            hostname: quirks::hostname(url).to_string(),
            port: quirks::port(url).to_string(),
            pathname: quirks::pathname(url).to_string(),
            search: quirks::search(url).to_string(),
            hash: quirks::hash(url).to_string(),
        }
    }
}

/// `new URL(input, base)`. The error is the TypeError's message.
pub fn parse(input: &str, base: Option<&str>) -> Result<UrlParts, String> {
    let parsed = match base {
        Some(base) => Url::parse(base)
            .map_err(|e| format!("Invalid base URL: {e}"))?
            .join(input),
        None => Url::parse(input),
    };
    parsed
        .map(|url| UrlParts::from(&url))
        .map_err(|e| format!("Invalid URL: {e}"))
}

/// A setter on an existing URL. Setters that the standard ignores on bad input leave the URL as it
/// was, as browsers do; only `href` throws.
pub fn set(href: &str, component: &str, value: &str) -> Result<UrlParts, String> {
    let mut url = Url::parse(href).map_err(|e| format!("Invalid URL: {e}"))?;
    match component {
        "href" => quirks::set_href(&mut url, value).map_err(|e| format!("Invalid URL: {e}"))?,
        "protocol" => drop(quirks::set_protocol(&mut url, value)),
        "username" => drop(quirks::set_username(&mut url, value)),
        "password" => drop(quirks::set_password(&mut url, value)),
        "host" => drop(quirks::set_host(&mut url, value)),
        "hostname" => drop(quirks::set_hostname(&mut url, value)),
        "port" => drop(quirks::set_port(&mut url, value)),
        "pathname" => quirks::set_pathname(&mut url, value),
        "search" => quirks::set_search(&mut url, value),
        "hash" => quirks::set_hash(&mut url, value),
        other => return Err(format!("no URL component {other}")),
    }
    Ok(UrlParts::from(&url))
}

/// `application/x-www-form-urlencoded`, as `URLSearchParams` parses it.
pub fn form_parse(input: &str) -> Vec<(String, String)> {
    let input = input.strip_prefix('?').unwrap_or(input);
    form_urlencoded::parse(input.as_bytes())
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect()
}

/// And as it serializes, spaces as `+`.
pub fn form_serialize(pairs: &[(String, String)]) -> String {
    form_urlencoded::Serializer::new(String::new())
        .extend_pairs(pairs)
        .finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_every_component() {
        let u = parse("wss://user:pw@relay.example.com:8443/a/b?x=1#frag", None).unwrap();
        assert_eq!(u.protocol, "wss:");
        assert_eq!(u.username, "user");
        assert_eq!(u.password, "pw");
        assert_eq!(u.host, "relay.example.com:8443");
        assert_eq!(u.hostname, "relay.example.com");
        assert_eq!(u.port, "8443");
        assert_eq!(u.pathname, "/a/b");
        assert_eq!(u.search, "?x=1");
        assert_eq!(u.hash, "#frag");
        assert_eq!(u.origin, "wss://relay.example.com:8443");
    }

    #[test]
    fn default_ports_and_empty_parts_read_as_empty() {
        let u = parse("https://example.com:443/?#", None).unwrap();
        assert_eq!(u.port, "");
        assert_eq!(u.search, "");
        assert_eq!(u.hash, "");
        assert_eq!(u.href, "https://example.com/?#");
    }

    #[test]
    fn resolves_against_a_base() {
        assert_eq!(
            parse("../c?y", Some("https://h.example/a/b/"))
                .unwrap()
                .href,
            "https://h.example/a/c?y"
        );
    }

    #[test]
    fn refuses_what_is_not_a_url() {
        assert!(parse("not a url", None).is_err());
        assert!(parse("x", Some("also not")).is_err());
    }

    #[test]
    fn hosts_are_lowercased_and_punycoded() {
        let u = parse("https://BÜCHER.example/", None).unwrap();
        assert_eq!(u.hostname, "xn--bcher-kva.example");
    }

    #[test]
    fn setters_follow_the_standard() {
        let href = "https://example.com/path?q=1#h";
        assert_eq!(
            set(href, "search", "a=b").unwrap().href,
            "https://example.com/path?a=b#h"
        );
        assert_eq!(
            set(href, "hash", "").unwrap().href,
            "https://example.com/path?q=1"
        );
        assert_eq!(
            set(href, "host", "other.test:81").unwrap().href,
            "https://other.test:81/path?q=1#h"
        );
        // A bad port is ignored, not thrown.
        assert_eq!(set(href, "port", "nope").unwrap().href, href);
        assert!(set(href, "href", "::").is_err());
    }

    #[test]
    fn form_encoding_round_trips() {
        let pairs = form_parse("?a=1&b=two+words&c=%E2%9C%93&d");
        assert_eq!(
            pairs,
            vec![
                ("a".into(), "1".into()),
                ("b".into(), "two words".into()),
                ("c".into(), "✓".into()),
                ("d".into(), "".into()),
            ]
        );
        assert_eq!(form_serialize(&pairs), "a=1&b=two+words&c=%E2%9C%93&d=");
    }
}
