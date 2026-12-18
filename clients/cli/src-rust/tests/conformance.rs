//! Runs the conformance bundles (`pnpm --filter @vault/platform-cli build:conformance`) inside the
//! binary's own engine, with the real Rust primitives: core's sync and merge tests, so QuickJS merges
//! exactly as every other app does, and the web layer's tests. See docs/cli.md, "Testing".

use std::{fs, path::PathBuf, rc::Rc};

use bramble_cli::{
    commands::Host,
    engine::{Engine, Stderr},
};
use serde::Deserialize;

#[derive(Deserialize)]
struct Report {
    total: usize,
    skipped: usize,
    failures: Vec<Failure>,
}

#[derive(Deserialize)]
struct Failure {
    name: String,
    message: String,
}

fn run(name: &str, source: &str) -> Result<Report, String> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .map_err(|e| e.to_string())?;
    runtime.block_on(async {
        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        let host = Host {
            data_dir: dir.path().to_path_buf(),
        };
        let engine = Engine::new(host, Rc::new(Stderr)).await?;
        engine.eval(name, source).await?;
        let json = engine.call("__runConformance", "").await?;
        serde_json::from_str(&json).map_err(|e| format!("report: {e}"))
    })
}

#[test]
fn every_conformance_bundle_passes_inside_the_engine() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../dist/conformance");
    let mut files: Vec<PathBuf> = fs::read_dir(&dir)
        .unwrap_or_else(|_| {
            panic!(
                "{} is missing: run `pnpm --filter @vault/platform-cli build:conformance` first",
                dir.display()
            )
        })
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "js"))
        .collect();
    files.sort();
    assert!(
        !files.is_empty(),
        "no conformance bundles in {}",
        dir.display()
    );

    // Property tests recurse deeply; give QuickJS's 1 MB stack limit plenty of real stack under it.
    let handle = std::thread::Builder::new()
        .stack_size(16 * 1024 * 1024)
        .spawn(move || {
            let mut problems = Vec::new();
            let mut passed = 0;
            for file in &files {
                let name = file.file_name().unwrap().to_string_lossy().to_string();
                let source = fs::read_to_string(file).unwrap();
                match run(&name, &source) {
                    Ok(report) if report.total == 0 => problems.push(format!("{name}: no tests")),
                    Ok(report) => {
                        passed += report.total - report.failures.len();
                        println!(
                            "{name}: {}/{} passed{}",
                            report.total - report.failures.len(),
                            report.total,
                            if report.skipped > 0 {
                                format!(", {} skipped", report.skipped)
                            } else {
                                String::new()
                            }
                        );
                        for f in report.failures {
                            problems.push(format!("{name}: {}: {}", f.name, f.message));
                        }
                    }
                    Err(e) => problems.push(format!("{name}: {e}")),
                }
            }
            (passed, problems)
        })
        .unwrap();
    let (passed, problems) = handle.join().unwrap();
    assert!(
        problems.is_empty(),
        "{} problem(s), {passed} passed:\n{}",
        problems.len(),
        problems.join("\n")
    );
}
