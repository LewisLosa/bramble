//! Agents in a temporary home each, as the tests that sync need them: running commands with --json,
//! speaking the agent's protocol as a terminal does, and pairing two of them over a relay.
#![allow(dead_code)]

use std::{
    io::{BufRead, BufReader, Write},
    os::unix::net::UnixStream,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

use serde_json::{json, Value};

pub const PW: &str = "correct horse battery staple";

pub struct Home {
    dir: tempfile::TempDir,
    /// More for every command this home runs, its agent's included.
    env: Vec<(String, String)>,
}

impl Home {
    pub fn new() -> Self {
        Self::with_env(&[])
    }

    pub fn with_env(env: &[(&str, &str)]) -> Self {
        Home {
            dir: tempfile::tempdir().unwrap(),
            env: env
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
        }
    }

    /// The bramble binary, set up for this home.
    pub fn command(&self) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_bramble"));
        command
            .env("BRAMBLE_CLI_HOME", self.data())
            .env("BRAMBLE_CLI_EXIT_AFTER_SECONDS", "1")
            .envs(self.env.iter().map(|(k, v)| (k.as_str(), v.as_str())));
        command
    }

    pub fn data(&self) -> PathBuf {
        self.dir.path().join("home")
    }

    pub fn run(&self, args: &[&str]) -> (i32, Value) {
        let out = self
            .command()
            .args(args)
            .args(["--json", "--master-password", PW])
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

    /// `run`, with `input` piped in on standard input, as `pbpaste | bramble ...` does.
    pub fn run_piped(&self, args: &[&str], input: &str) -> (i32, Value) {
        let mut child = self
            .command()
            .args(args)
            .args(["--json", "--master-password", PW])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(input.as_bytes())
            .unwrap();
        let out = child.wait_with_output().unwrap();
        let stdout = String::from_utf8_lossy(&out.stdout);
        let value = serde_json::from_str(stdout.trim())
            .unwrap_or_else(|_| panic!("{args:?}: not one JSON object: {stdout:?}"));
        (out.status.code().unwrap_or(-1), value)
    }

    pub fn ok(&self, args: &[&str]) -> Value {
        let (code, v) = self.run(args);
        assert!(code == 0 && v["success"] == true, "{args:?}: {v}");
        v
    }

    pub fn log(&self) -> String {
        std::fs::read_to_string(self.data().join("cli/agent.log")).unwrap_or_default()
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        let _ = self.run(&["lock"]);
    }
}

/// The agent's socket, spoken to as the terminal client does.
pub struct Terminal {
    reader: BufReader<UnixStream>,
    writer: UnixStream,
}

impl Terminal {
    pub fn request(data: &Path, command: &str, args: Value) -> Self {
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

    pub fn next(&mut self) -> Value {
        let mut line = String::new();
        self.reader
            .read_line(&mut line)
            .expect("the agent answered");
        assert!(!line.is_empty(), "the agent hung up");
        serde_json::from_str(&line).unwrap()
    }

    pub fn answer(&mut self, answer: &str) {
        writeln!(
            self.writer,
            "{}",
            json!({ "type": "answer", "answer": answer })
        )
        .unwrap();
    }
}

/// The short code in what the invite said: four groups of four digits, then where to find it.
pub fn short_code(said: &str) -> Option<String> {
    said.lines()
        .map(str::trim)
        .find(|l| l.len() > 19 && l[..19].chars().all(|c| c.is_ascii_digit() || c == '-'))
        .map(String::from)
}

pub fn eventually(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(45);
    while !done() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(500));
    }
}

/// What pairing B into A's vault came to: the invite's last message and what it said, and B's reply.
pub struct Paired {
    pub done: Value,
    pub said: String,
    pub joined: Value,
}

/// B joins A's open vault by the short code A shows, as `device_name`, and A's terminal approves it.
pub fn pair(a: &Home, b: &Home, relay_url: &str, device_name: &str) -> Paired {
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
                        let mut join = b.command();
                        join.args(["pair", &code, "--json", "--master-password", PW])
                            .args(["--device-name", device_name])
                            .stdin(Stdio::null());
                        joining = Some(std::thread::spawn(move || {
                            let out = join.output().unwrap();
                            String::from_utf8_lossy(&out.stdout).to_string()
                        }));
                    }
                }
            }
            "ask" => {
                assert_eq!(message["kind"], "confirm", "{message}");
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
    let joined: Value =
        serde_json::from_str(joining.expect("a code was shown").join().unwrap().trim()).unwrap();
    assert_eq!(joined["success"], true, "{joined}\nB's log:\n{}", b.log());
    Paired { done, said, joined }
}
