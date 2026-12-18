//! A command's questions and progress lines, passed to whoever asked (the client on the socket).

use serde::Deserialize;
use serde_json::{json, Value};

use super::{args, CmdResult, Host, Reply};

#[derive(Deserialize)]
struct Ask {
    kind: String,
    prompt: String,
}

#[derive(Deserialize)]
struct Say {
    line: String,
}

pub async fn dispatch(host: &Host, name: &str, raw: Value) -> CmdResult {
    let asker = host.scope()?.asker;
    match name {
        "ask" => {
            let a: Ask = args(raw)?;
            if !matches!(a.kind.as_str(), "secret" | "confirm" | "text") {
                return Err(format!("no question kind {}", a.kind));
            }
            let answer = asker.ask(a.kind, a.prompt).await?;
            Ok(Reply::Json(json!({ "answer": answer })))
        }
        "say" => {
            asker.say(args::<Say>(raw)?.line).await?;
            Ok(Reply::unit())
        }
        other => Err(format!("unknown command ui_{other}")),
    }
}
