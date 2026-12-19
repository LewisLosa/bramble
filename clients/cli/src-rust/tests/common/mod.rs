//! What the tests that need a network share: the repo's Node relay (services/nostr-relay/node) and
//! mailbox server (services/mailbox), which need `node` on PATH to start.

use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::PathBuf,
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

pub struct Relay {
    child: Child,
    pub port: u16,
}

impl Drop for Relay {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub fn start_relay() -> Relay {
    let port = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../services/nostr-relay/node/relay.mjs");
    let child = Command::new("node")
        .arg(script)
        .env("PORT", port.to_string())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("node on PATH, to run the test relay");
    let relay = Relay { child, port };
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Ok(mut s) = TcpStream::connect(("127.0.0.1", port)) {
            let _ = s.write_all(b"GET /stats HTTP/1.0\r\n\r\n");
            let mut out = String::new();
            if s.read_to_string(&mut out).is_ok() && out.starts_with("HTTP/1.1 200") {
                return relay;
            }
        }
        assert!(Instant::now() < deadline, "the test relay didn't start");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[allow(dead_code)]
pub struct Mailbox {
    child: Child,
    pub url: String,
}

impl Drop for Mailbox {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// The repo's mailbox server, in memory (services/mailbox/src/test/serve.ts), as a self-hoster runs
/// one: no accounts, no token.
#[allow(dead_code)]
pub fn start_mailbox() -> Mailbox {
    start_mailbox_with(&[])
}

/// The same with the server's settings, `MAILBOX_TOKEN` for one.
#[allow(dead_code)]
pub fn start_mailbox_with(env: &[(&str, &str)]) -> Mailbox {
    use std::io::{BufRead, BufReader};
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../services/mailbox/src/test/serve.ts");
    let mut child = Command::new("node")
        .arg(script)
        .envs(env.iter().copied())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("node on PATH, to run the test mailbox");
    let stdout = child.stdout.take().unwrap();
    let (sent, got) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Some(url) = line.strip_prefix("mailbox listening on ") {
                let _ = sent.send(url.trim().to_string());
            }
        }
    });
    let url = got
        .recv_timeout(Duration::from_secs(15))
        .expect("the test mailbox didn't start");
    Mailbox { child, url }
}
