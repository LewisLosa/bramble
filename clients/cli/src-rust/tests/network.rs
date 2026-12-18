//! The network as the TypeScript half sees it, inside the binary's own engine: the web layer's
//! `WebSocket` over src/net/ws.rs, and `net_send` over src/net/http.rs, against the repo's Node
//! relay (services/nostr-relay/node), which a test needs `node` on PATH to start.

use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::PathBuf,
    process::{Child, Command, Stdio},
    rc::Rc,
    time::{Duration, Instant},
};

use bramble_cli::{
    commands::Host,
    engine::{Engine, Stderr},
    BUNDLE,
};
use serde_json::Value;

struct Relay {
    child: Child,
    port: u16,
}

impl Drop for Relay {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn start_relay() -> Relay {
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

const SCRIPT: &str = r#"
globalThis.__netTest = async (url) => {
	const ws = new WebSocket(url);
	await new Promise((resolve, reject) => {
		ws.onopen = resolve;
		ws.onerror = () => reject(new Error("couldn't open"));
	});
	const reply = new Promise((resolve) => { ws.onmessage = (e) => resolve(e.data); });
	ws.send(JSON.stringify(["REQ", "s1", { kinds: [20000] }]));
	const eose = await reply;
	const closed = new Promise((resolve) => { ws.onclose = (e) => resolve(`${e.code} ${e.wasClean}`); });
	ws.close(1000, "done");
	const close = await closed;

	const refused = await new Promise((resolve) => {
		const bad = new WebSocket("ws://127.0.0.1:1");
		const seen = [];
		bad.onerror = () => seen.push("error");
		bad.onclose = (e) => { seen.push(`close ${e.code}`); resolve(seen.join(", ")); };
	});

	const raw = await __host.invoke("net_send", JSON.stringify({
		method: "GET", url: url.replace(/^ws/, "http") + "/stats", headers: { accept: "application/json" },
	}));
	const len = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(0, true);
	const head = JSON.parse(new TextDecoder().decode(raw.subarray(4, 4 + len)));
	const stats = new TextDecoder().decode(raw.subarray(4 + len));
	let schemeRefused = "";
	try {
		await __host.invoke("net_send", JSON.stringify({ method: "GET", url: "file:///etc/passwd" }));
	} catch (e) {
		schemeRefused = String(e.message ?? e);
	}
	return JSON.stringify({ eose: JSON.parse(eose), close, refused, status: head.status,
		hasHeaders: Object.keys(head.headers).length > 0, stats: stats.slice(0, 7), schemeRefused });
};
"#;

#[test]
fn the_engine_reaches_a_relay_by_websocket_and_http() {
    let relay = start_relay();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let local = tokio::task::LocalSet::new();
    let out: Value = local.block_on(&runtime, async {
        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::new(
            Rc::new(Host::new(dir.path().to_path_buf())),
            Rc::new(Stderr),
        )
        .await
        .unwrap();
        engine.eval("bramble-cli.js", BUNDLE).await.unwrap();
        engine.eval("net-test.js", SCRIPT).await.unwrap();
        let url = format!("ws://127.0.0.1:{}", relay.port);
        let json = engine.call("__netTest", &url).await.unwrap();
        serde_json::from_str(&json).unwrap()
    });
    assert_eq!(out["eose"], serde_json::json!(["EOSE", "s1"]));
    assert_eq!(out["close"], "1000 true");
    assert_eq!(out["refused"], "error, close 1006");
    assert_eq!(out["status"], 200);
    assert_eq!(out["hasHeaders"], true);
    assert_eq!(out["stats"], "bramble");
    assert!(
        out["schemeRefused"]
            .as_str()
            .unwrap()
            .contains("only http and https"),
        "{out}"
    );
}
