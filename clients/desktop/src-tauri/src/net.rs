//! Outbound HTTP on behalf of the webview, which cannot make these requests itself.
//!
//! `tauri://localhost` is granted CORS by nothing: not an S3 endpoint, not a WebDAV server, and
//! not an API that sends no CORS headers at all. So a request to a third party is sent from here,
//! where there is no origin to refuse and no browser to enforce one.
//!
//! Every request this process makes goes through `request` (`send` reads its reply whole, up to a
//! limit), so the two rules hold once rather than per caller. Both are the same ones `@core/adapters/http` documents for the JS side:
//!
//! - **No ambient cookies.** The credential is the header the caller set and nothing else. The
//!   `cookies` feature is deliberately absent from the reqwest dependency, so there is no cookie
//!   store to accidentally enable. An open browser session for the same host has already
//!   outranked an Authorization header here once (1255ab7b).
//! - **No redirect following.** A redirect out of an API call means the session was rejected and
//!   the destination is an HTML login page; for a signed request it also moves the request off
//!   the URL that was signed. A 3xx is returned as itself.
//!
//! See docs/email-aliases.md and docs/cloud-storage-backups.md.

use std::collections::HashMap;
use std::time::Duration;

use serde::Serialize;

type Res<T> = Result<T, String>;

#[derive(Serialize)]
pub struct HttpReply {
    pub status: u16,
    /// Whole body. An API reply, a listing, or one vault blob, never a stream.
    pub body: Vec<u8>,
    /// Names lower-cased. A provider's upload session URL comes back in `location`.
    pub headers: HashMap<String, String>,
}

/// A reply as raw IPC bytes for the webview: its status and headers as JSON behind a 4-byte
/// little-endian length, then the body (`fromRaw` in the desktop's adapters/http.ts). As JSON the
/// body would be an array of numbers many times its size, which a restore's whole backup can't
/// afford.
pub fn into_raw(reply: HttpReply) -> tauri::ipc::Response {
    let head = serde_json::to_vec(&serde_json::json!({
        "status": reply.status,
        "headers": reply.headers,
    }))
    .unwrap_or_default();
    let mut out = Vec::with_capacity(4 + head.len() + reply.body.len());
    out.extend_from_slice(&(head.len() as u32).to_le_bytes());
    out.extend_from_slice(&head);
    out.extend_from_slice(&reply.body);
    tauri::ipc::Response::new(out)
}

/// Time to get a connection, everywhere. A host that accepts nothing fails fast whatever the
/// caller is doing.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);

/// An API call, with somebody waiting on it.
const API_TIMEOUT: Duration = Duration::from_secs(60);

/// The most of a reply read into memory unless the caller expects more: an API answer, a listing
/// or a mailbox message (16 MiB at most) fits with room to spare. Without it, a server could send
/// as much as it liked, and a backup run that dies with the app is due again at the next launch.
pub const REPLY_LIMIT: u64 = 32 * 1024 * 1024;

/// A vault blob over a home connection's upload. Long because a backup runs unattended, and
/// bounded at all because without it one provider that accepts a connection and then says nothing
/// would hang the run, and the caller's in-flight latch with it, until the app restarted.
pub const UPLOAD_TIMEOUT: Duration = Duration::from_secs(600);

/// Send one request and read the whole reply, refusing one over `limit` bytes.
///
/// Callers pass a parsed `Url` and the final header list, so a signed request cannot diverge
/// between what was signed and what goes out.
pub async fn send(
    method: &str,
    url: reqwest::Url,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    timeout: Duration,
    limit: u64,
) -> Res<HttpReply> {
    send_body(
        method,
        url,
        headers,
        reqwest::Body::from(body),
        timeout,
        limit,
    )
    .await
}

/// The timeout for a streamed upload of `size` bytes. Scaled, because a fixed one would cut off a
/// large backup on a slow connection however healthy it was: ten minutes, plus a second for every
/// 64 KiB, a floor no working home uplink is under.
pub fn upload_timeout_for(size: u64) -> Duration {
    UPLOAD_TIMEOUT + Duration::from_secs(size / (64 * 1024))
}

/// `send`, with any body: a buffer, or a stream read as the request goes out.
pub async fn send_body(
    method: &str,
    url: reqwest::Url,
    headers: Vec<(String, String)>,
    body: reqwest::Body,
    timeout: Duration,
    limit: u64,
) -> Res<HttpReply> {
    let res = request(method, url, headers, body, timeout).await?;
    let status = res.status().as_u16();
    let headers = res
        .headers()
        .iter()
        .filter_map(|(k, v)| Some((k.as_str().to_string(), v.to_str().ok()?.to_string())))
        .collect();
    let body = read_within(res, limit).await?;
    Ok(HttpReply {
        status,
        body,
        headers,
    })
}

/// A reply's body, refused once it is more than `limit` bytes: up front when it says so, else as
/// soon as that many have arrived.
async fn read_within(mut res: reqwest::Response, limit: u64) -> Res<Vec<u8>> {
    let too_long = || format!("the reply is over {limit} bytes");
    if res.content_length().is_some_and(|n| n > limit) {
        return Err(too_long());
    }
    let mut body = Vec::new();
    while let Some(chunk) = res
        .chunk()
        .await
        .map_err(|e| format!("response failed: {e}"))?
    {
        if (body.len() + chunk.len()) as u64 > limit {
            return Err(too_long());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// Send one request under the rules above and hand back the response unread, for a caller that
/// streams the reply somewhere rather than holding it.
pub async fn request(
    method: &str,
    url: reqwest::Url,
    headers: Vec<(String, String)>,
    body: reqwest::Body,
    timeout: Duration,
) -> Res<reqwest::Response> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(timeout)
        .build()
        .map_err(|e| format!("http client: {e}"))?;
    let mut req = client.request(
        reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| format!("http method: {e}"))?,
        url,
    );
    for (k, v) in headers {
        req = req.header(k, v);
    }
    req.body(body)
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))
}

/// Open a request whose body the webview then streams in (`stream_write`, `stream_finish`), for one
/// too large to cross the IPC whole: a mailbox attachment, already signed by the caller. The
/// declared length makes a body that comes up short fail rather than land as whole.
#[tauri::command]
pub fn http_stream_open(
    window: tauri::Window,
    method: String,
    url: String,
    headers: HashMap<String, String>,
    size: u64,
) -> Res<u32> {
    if window.label() != crate::lifetime::MAIN {
        return Err("outbound requests run from the main window only".into());
    }
    let url = reqwest::Url::parse(&url).map_err(|e| format!("http url: {e}"))?;
    Ok(crate::stream::open_http(method, url, headers.into_iter().collect(), size))
}

/// The size and time limits for one `http_send`: the caller's, where it set them (a site's icon,
/// from a host that isn't one of the user's services), never looser than an API call's.
fn limits(max_bytes: Option<u64>, timeout_ms: Option<u64>) -> (u64, Duration) {
    (
        max_bytes.map_or(REPLY_LIMIT, |m| m.min(REPLY_LIMIT)),
        timeout_ms.map_or(API_TIMEOUT, |t| Duration::from_millis(t).min(API_TIMEOUT)),
    )
}

/// One request for the webview, with the caller's own credentials in `headers`.
///
/// Unlike `backup::backup_send` this reads no stored secret and pins no origin: the credential is
/// one the webview already holds (an alias provider's API key, unwrapped from the open vault), so
/// there is nothing here that the caller could not send itself if CORS allowed it. What it gains
/// is reach, which is why it is still restricted to the main window.
#[tauri::command]
pub async fn http_send(
    window: tauri::Window,
    method: String,
    url: String,
    headers: HashMap<String, String>,
    body: Option<Vec<u8>>,
    max_bytes: Option<u64>,
    timeout_ms: Option<u64>,
) -> Res<tauri::ipc::Response> {
    // A crate command is not gated by `capabilities/*.json` (those cover plugin permissions), so
    // without this check the always-on-top spotlight panel could reach any host on the internet,
    // and that window is deliberately the narrowest surface in the app.
    if window.label() != crate::lifetime::MAIN {
        return Err("outbound requests run from the main window only".into());
    }
    let url = reqwest::Url::parse(&url).map_err(|e| format!("http url: {e}"))?;
    let (limit, timeout) = limits(max_bytes, timeout_ms);
    send(
        &method,
        url,
        headers.into_iter().collect(),
        body.unwrap_or_default(),
        timeout,
        limit,
    )
    .await
    .map(into_raw)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A server that answers one request with `head` and then `body`, and closes.
    fn answer_once(head: String, body: Vec<u8>) -> reqwest::Url {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let _ = s.read(&mut buf).unwrap();
            let _ = s.write_all(head.as_bytes());
            let _ = s.write_all(&body);
        });
        reqwest::Url::parse(&url).unwrap()
    }

    fn get(url: reqwest::Url, limit: u64) -> Res<HttpReply> {
        tauri::async_runtime::block_on(send(
            "GET",
            url,
            vec![],
            vec![],
            Duration::from_secs(5),
            limit,
        ))
    }

    #[test]
    fn a_raw_reply_is_its_head_then_its_body() {
        let reply = HttpReply {
            status: 207,
            body: vec![0, 255, 7],
            headers: HashMap::from([("etag".to_string(), "\"x\"".to_string())]),
        };
        let Ok(tauri::ipc::InvokeResponseBody::Raw(raw)) =
            tauri::ipc::IpcResponse::body(into_raw(reply))
        else {
            panic!("not raw");
        };
        let len = u32::from_le_bytes(raw[..4].try_into().unwrap()) as usize;
        let head: serde_json::Value = serde_json::from_slice(&raw[4..4 + len]).unwrap();
        assert_eq!(head["status"], 207);
        assert_eq!(head["headers"]["etag"], "\"x\"");
        assert_eq!(&raw[4 + len..], &[0, 255, 7]);
    }

    #[test]
    fn a_reply_is_read_only_up_to_its_limit() {
        let declared = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            64u64 << 30
        );
        let refused = get(answer_once(declared, vec![]), 1024).err().unwrap();
        assert!(refused.contains("over 1024 bytes"), "{refused}");

        let undeclared = "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n".to_string();
        let refused = get(answer_once(undeclared, vec![b'x'; 4096]), 1024)
            .err()
            .unwrap();
        assert!(refused.contains("over 1024 bytes"), "{refused}");

        let fits = "HTTP/1.1 200 OK\r\nContent-Length: 1024\r\nConnection: close\r\n\r\n";
        let reply = get(answer_once(fits.to_string(), vec![b'y'; 1024]), 1024).unwrap();
        assert_eq!(reply.body, vec![b'y'; 1024]);
    }

    #[test]
    fn a_caller_can_tighten_the_limits_but_not_loosen_them() {
        assert_eq!(limits(None, None), (REPLY_LIMIT, API_TIMEOUT));
        assert_eq!(
            limits(Some(512 * 1024), Some(8000)),
            (512 * 1024, Duration::from_secs(8))
        );
        assert_eq!(
            limits(Some(u64::MAX), Some(u64::MAX)),
            (REPLY_LIMIT, API_TIMEOUT)
        );
    }

    #[test]
    fn a_reply_slower_than_the_timeout_fails() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let _ = s.read(&mut buf).unwrap();
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nab");
            std::thread::sleep(Duration::from_secs(2));
            let _ = s.write_all(b"cd");
        });
        let started = std::time::Instant::now();
        let failed = tauri::async_runtime::block_on(send(
            "GET",
            reqwest::Url::parse(&url).unwrap(),
            vec![],
            vec![],
            Duration::from_millis(300),
            REPLY_LIMIT,
        ));
        assert!(failed.is_err());
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn replies_carry_lowercased_headers() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/start", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let _ = s.read(&mut buf).unwrap();
            s.write_all(b"HTTP/1.1 200 OK\r\nLocation: https://up/s1\r\nRetry-After: 3\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .unwrap();
        });
        let reply = tauri::async_runtime::block_on(send(
            "POST",
            reqwest::Url::parse(&url).unwrap(),
            vec![],
            vec![],
            Duration::from_secs(5),
            REPLY_LIMIT,
        ))
        .unwrap();
        assert_eq!(
            reply.headers.get("location").map(String::as_str),
            Some("https://up/s1")
        );
        assert_eq!(
            reply.headers.get("retry-after").map(String::as_str),
            Some("3")
        );
    }
}
