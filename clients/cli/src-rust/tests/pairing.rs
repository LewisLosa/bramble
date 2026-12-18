//! Two CLI agents in one vault: one invites over the repo's Node relay, the other joins by the short
//! code, and an entry added on one reaches the other. The invite needs a terminal (comparing the
//! symbols is the point), so this test is that terminal: it speaks the agent's protocol on its
//! socket, reads the code it shows, and answers "Do these match?" itself.
#![cfg(unix)]

mod common;

use std::{
    io::{BufRead, BufReader, Write},
    os::unix::net::UnixStream,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

use serde_json::{json, Value};

const PW: &str = "correct horse battery staple";

struct Home(tempfile::TempDir);

impl Home {
    fn new() -> Self {
        Home(tempfile::tempdir().unwrap())
    }

    fn data(&self) -> PathBuf {
        self.0.path().join("home")
    }

    fn run(&self, args: &[&str]) -> (i32, Value) {
        let out = Command::new(env!("CARGO_BIN_EXE_bramble"))
            .args(args)
            .args(["--json", "--master-password", PW])
            .env("BRAMBLE_CLI_HOME", self.data())
            .env("BRAMBLE_CLI_EXIT_AFTER_SECONDS", "1")
            .stdin(Stdio::null())
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&out.stdout);
        let value = serde_json::from_str(stdout.trim()).unwrap_or_else(|_| {
            panic!(
                "{args:?}: not one JSON object: {stdout:?}\nstderr: {}",
                String::from_utf8_lossy(&out.stderr)
            )
        });
        (out.status.code().unwrap_or(-1), value)
    }

    fn ok(&self, args: &[&str]) -> Value {
        let (code, v) = self.run(args);
        assert!(code == 0 && v["success"] == true, "{args:?}: {v}");
        v
    }

    fn log(&self) -> String {
        std::fs::read_to_string(self.data().join("cli/agent.log")).unwrap_or_default()
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        let _ = self.run(&["lock"]);
    }
}

/// The agent's socket, spoken to as the terminal client does.
struct Terminal {
    reader: BufReader<UnixStream>,
    writer: UnixStream,
}

impl Terminal {
    fn request(data: &Path, command: &str, args: Value) -> Self {
        let stream = UnixStream::connect(data.join("cli/agent.sock")).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(60)))
            .unwrap();
        let mut writer = stream.try_clone().unwrap();
        let request = json!({
            "type": "request",
            "command": command,
            "args": args,
            "interactive": true,
            "password": PW,
        });
        writeln!(writer, "{request}").unwrap();
        Terminal {
            reader: BufReader::new(stream),
            writer,
        }
    }

    fn next(&mut self) -> Value {
        let mut line = String::new();
        self.reader
            .read_line(&mut line)
            .expect("the agent answered");
        assert!(!line.is_empty(), "the agent hung up");
        serde_json::from_str(&line).unwrap()
    }

    fn answer(&mut self, answer: &str) {
        writeln!(
            self.writer,
            "{}",
            json!({ "type": "answer", "answer": answer })
        )
        .unwrap();
    }
}

/// The short code in what the invite said: four groups of four digits, then where to find it.
fn short_code(said: &str) -> Option<String> {
    said.lines()
        .map(str::trim)
        .find(|l| l.len() > 19 && l[..19].chars().all(|c| c.is_ascii_digit() || c == '-'))
        .map(String::from)
}

fn eventually(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(45);
    while !done() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(500));
    }
}

#[test]
fn a_device_joins_by_the_short_code_and_the_two_sync() {
    let relay = common::start_relay();
    let relay_url = format!("ws://127.0.0.1:{}", relay.port);
    let a = Home::new();
    let b = Home::new();
    a.ok(&["init", "--name", "Work"]);
    a.ok(&["add", "login", "GitHub", "--password", "hunter2"]);

    // Invite from A, as its terminal.
    let mut invite = Terminal::request(
        &a.data(),
        "pair",
        json!({ "invite": true, "relay": relay_url }),
    );
    let mut joining = None;
    let mut said = String::new();
    let done = loop {
        let message = invite.next();
        match message["type"].as_str().unwrap() {
            "accepted" | "ping" => {}
            "say" => {
                let line = message["line"].as_str().unwrap();
                said.push_str(line);
                said.push('\n');
                if joining.is_none() {
                    if let Some(code) = short_code(line) {
                        // B joins while A waits, as another person's device would.
                        let data = b.data();
                        joining = Some(std::thread::spawn(move || {
                            let out = Command::new(env!("CARGO_BIN_EXE_bramble"))
                                .args(["pair", &code, "--json", "--master-password", PW])
                                .args(["--device-name", "Server"])
                                .env("BRAMBLE_CLI_HOME", data)
                                .stdin(Stdio::null())
                                .output()
                                .unwrap();
                            String::from_utf8_lossy(&out.stdout).to_string()
                        }));
                    }
                }
            }
            "ask" => {
                assert_eq!(message["kind"], "confirm", "{message}");
                assert!(said.contains("Server is asking to join"), "{said}");
                invite.answer("y");
            }
            "done" | "error" => break message,
            other => panic!("unexpected {other}: {message}"),
        }
    };
    assert_eq!(
        done["type"],
        "done",
        "{done}\n{said}\nA's log:\n{}",
        a.log()
    );
    assert_eq!(done["data"]["added"], "Server");

    let joined: Value =
        serde_json::from_str(joining.expect("a code was shown").join().unwrap().trim()).unwrap();
    assert_eq!(joined["success"], true, "{joined}\nB's log:\n{}", b.log());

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
