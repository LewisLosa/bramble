//! A command's questions and progress lines, passed to whoever asked (the client on the socket).

use serde::Deserialize;
use serde_json::{json, Value};

use super::{args, CmdResult, Host, Question, Reply};
use crate::protocol::Choice;

#[derive(Deserialize)]
struct Ask {
    kind: String,
    prompt: String,
    #[serde(default)]
    choices: Vec<Choice>,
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
            if !matches!(a.kind.as_str(), "secret" | "confirm" | "text" | "select") {
                return Err(format!("no question kind {}", a.kind));
            }
            if a.kind == "select" && a.choices.is_empty() {
                return Err("nothing to choose from".into());
            }
            let answer = asker
                .ask(Question {
                    kind: a.kind,
                    prompt: a.prompt,
                    choices: a.choices,
                })
                .await?;
            Ok(Reply::Json(json!({ "answer": answer })))
        }
        "say" => {
            asker.say(args::<Say>(raw)?.line).await?;
            Ok(Reply::unit())
        }
        "alive" => Ok(Reply::Json(json!(asker.alive().await))),
        other => Err(format!("unknown command ui_{other}")),
    }
}
