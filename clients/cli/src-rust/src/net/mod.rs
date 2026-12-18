//! The network, for sync: WebSockets to the relay, and HTTP to the mailbox. JavaScript reaches it
//! only through `__host.ws*` (engine/host.rs) and the `net_send` command. See docs/cli.md, "Sync".

pub mod http;
pub mod ws;
