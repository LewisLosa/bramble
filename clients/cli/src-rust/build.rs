//! Embeds the TypeScript half. It is built by vite, not cargo, so a missing bundle is an error
//! that says how to make it rather than a confusing `include_str!` failure.

use std::{env, fs, path::PathBuf};

fn main() {
    let bundle = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../dist/bramble-cli.js");
    println!("cargo:rerun-if-changed={}", bundle.display());
    if !bundle.exists() {
        panic!(
            "{} is missing: run `pnpm --filter @vault/platform-cli build` first",
            bundle.display()
        );
    }
    let out = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR")).join("bramble-cli.js");
    fs::copy(&bundle, out).expect("copy the bundle");
}
