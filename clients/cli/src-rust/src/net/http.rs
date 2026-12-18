//! HTTP for the mailbox, as core's `HttpTransport` asks (packages/core/src/adapters/http.ts): no
//! ambient cookies, no redirect following, a reply read only up to a limit. The desktop's
//! `net.rs` keeps the same rules.

use std::{collections::HashMap, sync::OnceLock, time::Duration};

use serde::Deserialize;
use serde_json::{json, Value};

use crate::commands::{args, CmdResult, Reply};

/// As the desktop's: an API answer or a mailbox message, never a whole backup here.
pub const REPLY_LIMIT: u64 = 32 * 1024 * 1024;

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Send {
    method: String,
    url: String,
    #[serde(default)]
    headers: HashMap<String, String>,
    max_bytes: Option<u64>,
    timeout_ms: Option<u64>,
}

fn client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|e| format!("HTTP client: {e}"))
        })
        .as_ref()
        .map_err(Clone::clone)
}

/// The reply as one buffer: a 4-byte little-endian length, the status and headers as JSON, then
/// the body, as the desktop sends it (`into_raw` in its net.rs).
fn raw(status: u16, headers: Value, body: &[u8]) -> Vec<u8> {
    let head = json!({ "status": status, "headers": headers }).to_string();
    let mut out = Vec::with_capacity(4 + head.len() + body.len());
    out.extend_from_slice(&(head.len() as u32).to_le_bytes());
    out.extend_from_slice(head.as_bytes());
    out.extend_from_slice(body);
    out
}

pub async fn dispatch(name: &str, raw_args: Value, body: Option<Vec<u8>>) -> CmdResult {
    match name {
        "send" => {
            let a: Send = args(raw_args)?;
            let url = reqwest::Url::parse(&a.url).map_err(|e| format!("{}: {e}", a.url))?;
            if !matches!(url.scheme(), "https" | "http") {
                return Err(format!("{}: only http and https", a.url));
            }
            let method = reqwest::Method::from_bytes(a.method.as_bytes())
                .map_err(|_| format!("{} isn't an HTTP method", a.method))?;
            let mut request = client()?
                .request(method, url)
                .timeout(a.timeout_ms.map_or(DEFAULT_TIMEOUT, Duration::from_millis));
            for (k, v) in &a.headers {
                request = request.header(k, v);
            }
            if let Some(body) = body {
                request = request.body(body);
            }
            let mut response = request.send().await.map_err(|e| e.to_string())?;
            let status = response.status().as_u16();
            let mut headers = serde_json::Map::new();
            for (k, v) in response.headers() {
                let value = v.to_str().unwrap_or_default().to_string();
                headers
                    .entry(k.as_str().to_lowercase())
                    .and_modify(|e| {
                        if let Value::String(s) = e {
                            *s = format!("{s}, {value}");
                        }
                    })
                    .or_insert(Value::String(value));
            }
            let limit = a.max_bytes.unwrap_or(REPLY_LIMIT).min(REPLY_LIMIT);
            let mut body = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|e| e.to_string())? {
                if body.len() as u64 + chunk.len() as u64 > limit {
                    return Err(format!("the reply is over {limit} bytes"));
                }
                body.extend_from_slice(&chunk);
            }
            Ok(Reply::Bytes(raw(status, Value::Object(headers), &body)))
        }
        other => Err(format!("unknown command net_{other}")),
    }
}
