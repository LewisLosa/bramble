//! `bramble`, the command-line app. See docs/cli.md.

pub mod commands;
pub mod engine;
pub mod web;

/// The TypeScript half (core included), bundled by `pnpm --filter @vault/platform-cli build`.
pub const BUNDLE: &str = include_str!(concat!(env!("OUT_DIR"), "/bramble-cli.js"));
