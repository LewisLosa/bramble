//! `bramble`, the command-line app. See docs/cli.md.

#[cfg(unix)]
pub mod agent;
pub mod cli;
#[cfg(unix)]
pub mod client;
pub mod columns;
pub mod commands;
pub mod engine;
pub mod header;
pub mod i18n;
pub mod net;
pub mod paths;
pub mod protocol;
pub mod web;

/// The TypeScript half (core included), bundled by `pnpm --filter @vault/platform-cli build`.
pub const BUNDLE: &str = include_str!(concat!(env!("OUT_DIR"), "/bramble-cli.js"));
