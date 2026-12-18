//! WebSockets for the relay (`sync/transport/mesh.ts` opens one with `new WebSocket(url)`). The web
//! layer's `WebSocket` (clients/cli/src/web/websocket.ts) is a thin class over these four calls:
//! open, wait for the next event, send, close.
//!
//! Everything runs on the agent's one thread, so a socket's halves are shared with `Rc` and a
//! tokio `Mutex`, which may be held across an await where a `RefCell` borrow may not.

use std::{cell::RefCell, collections::HashMap, rc::Rc, sync::Arc};

use futures_util::{stream::SplitSink, SinkExt, StreamExt};
use tokio::{
    net::TcpStream,
    sync::{mpsc, Mutex},
};
use tokio_tungstenite::{
    tungstenite::{
        protocol::{frame::coding::CloseCode, CloseFrame, WebSocketConfig},
        Message,
    },
    Connector, MaybeTlsStream, WebSocketStream,
};

type Stream = WebSocketStream<MaybeTlsStream<TcpStream>>;
type Sink = Rc<Mutex<SplitSink<Stream, Message>>>;
type Events = Rc<Mutex<mpsc::UnboundedReceiver<Event>>>;

/// What arrives on a socket, in order. A close is always the last.
#[derive(Debug, PartialEq)]
pub enum Event {
    Text(String),
    Binary(Vec<u8>),
    Close {
        code: u16,
        reason: String,
        clean: bool,
    },
}

struct Socket {
    sink: Sink,
    events: Events,
}

/// More than the relay and a short-code room need at once, few enough that a loop can't open
/// sockets without end.
const MAX_OPEN: usize = 16;

/// A relay message is a signalling event or a forwarded sync frame; the hosted relay takes 1 MiB.
const MAX_MESSAGE: usize = 16 * 1024 * 1024;

#[derive(Default)]
pub struct Sockets {
    open: RefCell<HashMap<u32, Socket>>,
    next_id: RefCell<u32>,
}

/// The operating system's certificate checks, as reqwest makes them for the mailbox.
fn tls() -> Result<Arc<rustls::ClientConfig>, String> {
    use rustls_platform_verifier::ConfigVerifierExt;
    rustls::ClientConfig::with_platform_verifier()
        .map(Arc::new)
        .map_err(|e| format!("TLS: {e}"))
}

impl Sockets {
    /// Connects, and starts reading. Resolves with the socket's id once it is open.
    pub async fn open(&self, url: &str) -> Result<u32, String> {
        if self.open.borrow().len() >= MAX_OPEN {
            return Err("too many WebSockets open".into());
        }
        let parsed = url::Url::parse(url).map_err(|e| format!("{url}: {e}"))?;
        let connector = match parsed.scheme() {
            "wss" => Connector::Rustls(tls()?),
            "ws" => Connector::Plain,
            other => return Err(format!("a WebSocket can't use {other}:")),
        };
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_MESSAGE))
            .max_frame_size(Some(MAX_MESSAGE));
        let (stream, _) = tokio_tungstenite::connect_async_tls_with_config(
            url,
            Some(config),
            true,
            Some(connector),
        )
        .await
        .map_err(|e| e.to_string())?;
        let (sink, mut read) = stream.split();
        let (tx, rx) = mpsc::unbounded_channel();
        tokio::task::spawn_local(async move {
            // Reading also writes the pongs tungstenite queues for the relay's pings.
            let close = loop {
                match read.next().await {
                    Some(Ok(Message::Text(text))) => {
                        let _ = tx.send(Event::Text(text.to_string()));
                    }
                    Some(Ok(Message::Binary(bytes))) => {
                        let _ = tx.send(Event::Binary(bytes.to_vec()));
                    }
                    Some(Ok(Message::Close(frame))) => {
                        break match frame {
                            Some(f) => Event::Close {
                                code: f.code.into(),
                                reason: f.reason.to_string(),
                                clean: true,
                            },
                            None => Event::Close {
                                code: 1005,
                                reason: String::new(),
                                clean: true,
                            },
                        };
                    }
                    Some(Ok(_)) => {}
                    Some(Err(e)) => {
                        break Event::Close {
                            code: 1006,
                            reason: e.to_string(),
                            clean: false,
                        }
                    }
                    None => {
                        break Event::Close {
                            code: 1006,
                            reason: String::new(),
                            clean: false,
                        }
                    }
                }
            };
            let _ = tx.send(close);
        });
        let id = {
            let mut next = self.next_id.borrow_mut();
            *next += 1;
            *next
        };
        self.open.borrow_mut().insert(
            id,
            Socket {
                sink: Rc::new(Mutex::new(sink)),
                events: Rc::new(Mutex::new(rx)),
            },
        );
        Ok(id)
    }

    fn get(&self, id: u32) -> Result<(Sink, Events), String> {
        self.open
            .borrow()
            .get(&id)
            .map(|s| (s.sink.clone(), s.events.clone()))
            .ok_or_else(|| format!("no WebSocket {id}"))
    }

    /// The next event. After a close the socket is gone.
    pub async fn next(&self, id: u32) -> Result<Event, String> {
        let (_, events) = self.get(id)?;
        let event = events.lock().await.recv().await.unwrap_or(Event::Close {
            code: 1006,
            reason: String::new(),
            clean: false,
        });
        if matches!(event, Event::Close { .. }) {
            self.open.borrow_mut().remove(&id);
        }
        Ok(event)
    }

    pub async fn send(&self, id: u32, message: Message) -> Result<(), String> {
        let (sink, _) = self.get(id)?;
        let mut sink = sink.lock().await;
        sink.send(message).await.map_err(|e| e.to_string())
    }

    /// Starts the closing handshake; the close event follows from `next`.
    pub async fn close(&self, id: u32, code: Option<u16>, reason: String) -> Result<(), String> {
        let Ok((sink, _)) = self.get(id) else {
            return Ok(());
        };
        let frame = CloseFrame {
            code: code.map_or(CloseCode::Normal, CloseCode::from),
            reason: reason.into(),
        };
        let mut sink = sink.lock().await;
        // A socket the peer already dropped has nothing to close.
        let _ = sink.send(Message::Close(Some(frame))).await;
        Ok(())
    }
}
