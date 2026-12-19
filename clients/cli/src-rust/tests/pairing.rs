//! Two CLI agents in one vault: one invites over the repo's Node relay, the other joins by the short
//! code, and an entry added on one reaches the other. The invite needs a terminal (comparing the
//! symbols is the point), so this test is that terminal: it speaks the agent's protocol on its
//! socket, reads the code it shows, and answers "Do these match?" itself.
#![cfg(unix)]

mod agents;
mod common;

use std::{
    process::{Command, Stdio},
    time::Duration,
};

use agents::{eventually, short_code, Home, Terminal};
use serde_json::{json, Value};

#[test]
fn a_device_joins_by_the_short_code_and_the_two_sync() {
    let relay = common::start_relay();
    let relay_url = format!("ws://127.0.0.1:{}", relay.port);
    let a = Home::new();
    let b = Home::new();
    a.ok(&["init", "--name", "Work"]);
    a.ok(&["add", "login", "GitHub", "--password", "hunter2"]);

    let paired = agents::pair(&a, &b, &relay_url, "Server");
    assert!(
        paired.said.contains("Server is asking to join"),
        "{}",
        paired.said
    );
    assert_eq!(paired.done["data"]["added"], "Server");

    // B has the vault as A sent it, and each lists the other.
    assert_eq!(b.ok(&["get", "GitHub", "--password"])["value"], "hunter2");
    let listed = a.ok(&["devices"]);
    let names: Vec<&str> = listed["devices"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["name"].as_str().unwrap())
        .collect();
    assert!(names.contains(&"Server"), "{listed}");
    assert_eq!(b.ok(&["devices"])["devices"].as_array().unwrap().len(), 2);

    // An entry added on A reaches B while both are unlocked.
    a.ok(&["add", "login", "Mail", "--password", "m-pw"]);
    eventually("the new entry to reach B", || {
        b.run(&["get", "Mail", "--password"]).1["value"] == "m-pw"
    });
}

#[test]
fn an_invite_whose_terminal_closed_frees_the_agent() {
    let relay = common::start_relay();
    let a = Home::new();
    a.ok(&["init", "--name", "Work"]);
    let mut invite = Terminal::request(
        &a.data(),
        "pair",
        json!({ "invite": true, "relay": format!("ws://127.0.0.1:{}", relay.port) }),
    );
    loop {
        let message = invite.next();
        if message["type"] == "say" && short_code(message["line"].as_str().unwrap()).is_some() {
            break;
        }
    }
    drop(invite);

    // Waiting for a device, the agent finds the terminal gone and ends the invite, rather than
    // serving nothing else until it expires.
    let data = a.data();
    let (sent, got) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let out = Command::new(env!("CARGO_BIN_EXE_bramble"))
            .args(["status", "--json"])
            .env("BRAMBLE_CLI_HOME", data)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        let _ = sent.send(String::from_utf8_lossy(&out.stdout).to_string());
    });
    let status: Value = serde_json::from_str(
        got.recv_timeout(Duration::from_secs(15))
            .expect("the agent answered while the invite's terminal was gone")
            .trim(),
    )
    .unwrap();
    assert_eq!(status["success"], true, "{status}");
}
