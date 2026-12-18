//! What the client and the agent say to each other: one JSON object per line. See docs/cli.md,
//! "Processes".

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// One row of a picker: what it shows, and what choosing it answers.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Choice {
    pub label: String,
    #[serde(default)]
    pub detail: String,
    pub value: String,
    /// Other words that find it as its label does: a command's short forms.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub keywords: Vec<String>,
}

/// Client to agent.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ToAgent {
    Request(Request),
    Answer { answer: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    /// A name from clients/cli/src/commands/index.ts.
    pub command: String,
    pub args: Value,
    /// Whether the client has a terminal to answer questions on.
    pub interactive: bool,
    /// `--vault`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault: Option<String>,
    /// `--master-password`, or the same from standard input or the environment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    /// Absolute paths named on this command, the only files it may read.
    #[serde(default)]
    pub grants: Vec<PathBuf>,
    /// Absolute paths named on this command that it may create or replace: `export`'s file.
    #[serde(default)]
    pub writes: Vec<PathBuf>,
    /// A missing argument may be chosen from a picker: a terminal, and not `--json`.
    #[serde(default)]
    pub pickers: bool,
}

/// Agent to client.
#[derive(Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ToClient {
    /// The agent took the request. A client that loses the connection before this may send it
    /// again; after it, the command may have run.
    Accepted,
    /// A question; the client answers with `ToAgent::Answer`. A "select" carries its choices and
    /// is answered with the chosen one's value.
    Ask {
        kind: String,
        prompt: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        choices: Vec<Choice>,
    },
    /// A line to show while the command goes on.
    Say {
        line: String,
    },
    Done {
        data: Value,
        text: String,
    },
    Error {
        message: String,
    },
}

/// What the TypeScript half's `__brambleHandle` resolves to. `unlocked` is whether a vault is open
/// afterwards, success or not, which the agent's timers follow.
#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum Handled {
    Done {
        data: Value,
        text: String,
        unlocked: bool,
    },
    Failed {
        error: String,
        unlocked: bool,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn messages_are_tagged_by_type() {
        let line = serde_json::to_string(&ToClient::Ask {
            kind: "secret".into(),
            prompt: "Master password:".into(),
            choices: vec![],
        })
        .unwrap();
        assert_eq!(
            line,
            r#"{"type":"ask","kind":"secret","prompt":"Master password:"}"#
        );
        let req: ToAgent = serde_json::from_value(json!({
            "type": "request", "command": "get", "args": { "entry": "x" }, "interactive": false
        }))
        .unwrap();
        match req {
            ToAgent::Request(r) => {
                assert_eq!(r.command, "get");
                assert!(r.grants.is_empty() && r.vault.is_none() && r.password.is_none());
            }
            _ => panic!("not a request"),
        }
    }
}
