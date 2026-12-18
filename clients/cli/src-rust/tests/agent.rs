//! The binary end to end: real `bramble` commands, each test with its own data dir and agent,
//! without a terminal (as a script runs it). The TypeScript tests
//! (clients/cli/src/commands/commands.integration.test.ts) cover the questions a terminal answers.
#![cfg(unix)]

use std::{
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

use serde_json::Value;

const PW: &str = "correct horse battery staple";

struct Home {
    dir: tempfile::TempDir,
    env: Vec<(String, String)>,
}

impl Home {
    fn new() -> Self {
        Self::with(&[])
    }

    fn with(env: &[(&str, &str)]) -> Self {
        let mut all = vec![(
            "BRAMBLE_CLI_EXIT_AFTER_SECONDS".to_string(),
            "1".to_string(),
        )];
        all.extend(env.iter().map(|(k, v)| (k.to_string(), v.to_string())));
        Home {
            dir: tempfile::tempdir().unwrap(),
            env: all,
        }
    }

    fn data(&self) -> PathBuf {
        self.dir.path().join("home")
    }

    fn command(&self, args: &[&str]) -> Command {
        self.command_from(Path::new(env!("CARGO_BIN_EXE_bramble")), args)
    }

    /// The same command, run by another copy of the program: an older build left running.
    fn command_from(&self, program: &Path, args: &[&str]) -> Command {
        let mut c = Command::new(program);
        c.args(args)
            .arg("--json")
            .current_dir(self.dir.path())
            .env("BRAMBLE_CLI_HOME", self.data())
            .env_remove("BRAMBLE_MASTER_PASSWORD")
            .stdin(Stdio::null());
        for (k, v) in &self.env {
            c.env(k, v);
        }
        c
    }

    /// Runs a command and returns its exit code and its one JSON object.
    fn run(&self, args: &[&str]) -> (i32, Value) {
        let out = self.command(args).output().unwrap();
        Self::parse(out)
    }

    fn run_with_stdin(&self, args: &[&str], stdin: &str) -> (i32, Value) {
        let mut child = self
            .command(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(stdin.as_bytes())
            .unwrap();
        Self::parse(child.wait_with_output().unwrap())
    }

    fn parse(out: std::process::Output) -> (i32, Value) {
        let stdout = String::from_utf8_lossy(&out.stdout);
        let value = serde_json::from_str(stdout.trim()).unwrap_or_else(|_| {
            panic!(
                "not one JSON object: {stdout:?}\nstderr: {}",
                String::from_utf8_lossy(&out.stderr)
            )
        });
        (out.status.code().unwrap_or(-1), value)
    }

    /// Succeeds, or fails the test with the command's error.
    fn ok(&self, args: &[&str]) -> Value {
        let (code, v) = self.run(args);
        assert!(code == 0 && v["success"] == true, "{args:?}: {v}");
        v
    }

    fn ok_from(&self, program: &Path, args: &[&str]) -> Value {
        let (code, v) = Self::parse(self.command_from(program, args).output().unwrap());
        assert!(code == 0 && v["success"] == true, "{args:?}: {v}");
        v
    }

    /// Fails, with an error containing `needle`.
    fn fails(&self, args: &[&str], needle: &str) {
        let (code, v) = self.run(args);
        assert_eq!(code, 1, "{args:?}: {v}");
        assert_eq!(v["success"], false, "{args:?}: {v}");
        let error = v["error"].as_str().unwrap_or_default();
        assert!(
            error.contains(needle),
            "{args:?}: {error:?} lacks {needle:?}"
        );
    }

    fn log(&self) -> String {
        std::fs::read_to_string(self.data().join("cli/agent.log")).unwrap_or_default()
    }
}

fn wait_for(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !done() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Lock on the way out, so this test's agent exits (after BRAMBLE_CLI_EXIT_AFTER_SECONDS).
impl Drop for Home {
    fn drop(&mut self) {
        if self.data().join("cli/agent.sock").exists() {
            let _ = self.command(&["lock"]).output();
        }
    }
}

fn id_of(v: &Value) -> String {
    v["vault"]["id"].as_str().unwrap().to_string()
}

#[test]
fn a_vault_is_made_used_and_changed_without_a_terminal() {
    let h = Home::new();
    let made = h.ok(&["init", "--name", "Personal", "--master-password", PW]);
    assert_eq!(made["vault"]["name"], "Personal");
    assert!(made["emergencyCode"].as_str().unwrap().len() >= 20);

    h.ok(&[
        "add",
        "login",
        "GitHub",
        "-u",
        "me@example.com",
        "--url",
        "https://github.com",
        "-p",
        "hunter2",
    ]);
    h.ok(&[
        "new",
        "login",
        "Bank",
        "--totp",
        "JBSWY3DPEHPK3PXP",
        "--generate",
    ]);
    let listed = h.ok(&["ls"]);
    let names: Vec<_> = listed["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["name"].clone())
        .collect();
    assert_eq!(names, ["Bank", "GitHub"]);

    assert_eq!(h.ok(&["get", "git", "--password"])["value"], "hunter2");
    assert_eq!(
        h.ok(&["show", "GitHub", "-f", "username"])["value"],
        "me@example.com"
    );
    h.ok(&[
        "edit",
        "GitHub",
        "--set",
        "password=s3cret",
        "--set",
        "Recovery=alt@example.com",
    ]);
    assert_eq!(h.ok(&["get", "GitHub", "-p"])["value"], "s3cret");
    assert_eq!(
        h.ok(&["get", "GitHub"])["entry"]["fields"]["Recovery"],
        "alt@example.com"
    );
    assert!(h.ok(&["totp", "Bank"])["code"]
        .as_str()
        .unwrap()
        .chars()
        .all(|c| c.is_ascii_digit()));
    assert_eq!(
        h.ok(&["find", "example.com"])["entries"][0]["name"],
        "GitHub"
    );

    // Left out without a terminal: no picker, and the error says what to pass.
    h.fails(&["get"], "Name an entry");
    h.fails(&["rm", "GitHub"], "--yes");
    h.ok(&["delete", "GitHub", "-y"]);
    assert_eq!(h.ok(&["list"])["entries"].as_array().unwrap().len(), 1);
    assert_eq!(h.ok(&["lock"])["vault"]["name"], "Personal");
}

#[test]
fn a_locked_vault_opens_with_the_password_from_a_flag_stdin_or_the_environment() {
    let h = Home::new();
    h.fails(&["init"], "--master-password");
    h.ok(&["vault", "create", "--name", "V", "--master-password", PW]);
    h.ok(&["lock"]);
    h.fails(&["ls"], "--master-password");
    h.fails(
        &["ls", "--master-password", "wrong"],
        "Incorrect master password",
    );

    let (code, v) = h.run_with_stdin(&["ls", "--master-password-stdin"], &format!("{PW}\n"));
    assert_eq!((code, &v["success"]), (0, &Value::Bool(true)), "{v}");
    h.ok(&["lock"]);

    let mut with_env = h.command(&["ls"]);
    with_env.env("BRAMBLE_MASTER_PASSWORD", PW);
    let (code, v) = Home::parse(with_env.output().unwrap());
    assert_eq!((code, &v["success"]), (0, &Value::Bool(true)), "{v}");
    assert_eq!(h.ok(&["status"])["unlocked"]["name"], "V");
}

#[test]
fn several_vaults_are_chosen_by_select_by_name_or_for_one_command() {
    let h = Home::new();
    h.ok(&["init", "--name", "Alpha", "--master-password", PW]);
    h.ok(&["init", "--name", "Beta", "--master-password", PW]);
    h.ok(&["add", "note", "in beta", "--master-password", PW]);
    h.ok(&["lock"]);

    h.ok(&["select", "alpha"]);
    h.ok(&["unlock", "--master-password", PW]);
    assert_eq!(h.ok(&["status"])["unlocked"]["name"], "Alpha");
    assert_eq!(h.ok(&["ls"])["entries"].as_array().unwrap().len(), 0);
    h.ok(&["unlock", "be", "--master-password", PW]);
    assert_eq!(h.ok(&["ls"])["entries"][0]["name"], "in beta");
    assert_eq!(
        h.ok(&["ls", "--vault", "Alpha", "--master-password", PW])["entries"]
            .as_array()
            .unwrap()
            .len(),
        0
    );

    let vaults = h.ok(&["vaults"]);
    assert_eq!(vaults["vaults"].as_array().unwrap().len(), 2);
    assert_eq!(vaults["vaults"][1]["number"], 2);
    h.fails(&["vault", "rm", "Beta"], "--yes");
    h.ok(&["vault", "remove", "2", "--yes"]);
    // `vault` on its own lists them too.
    assert_eq!(h.ok(&["vault"])["vaults"][0]["name"], "Alpha");
    h.fails(
        &["unlock", "Beta", "--master-password", PW],
        "No vault called",
    );
}

#[test]
fn a_vault_is_created_from_a_backup_file_named_relative_to_the_working_directory() {
    let h = Home::new();
    let made = h.ok(&["init", "--name", "Original", "--master-password", PW]);
    h.ok(&["add", "note", "kept", "--notes", "from the backup"]);
    let file = h
        .data()
        .join("vaults")
        .join(format!("{}.vlt", id_of(&made)));
    std::fs::copy(&file, h.dir.path().join("backup.vlt")).unwrap();

    h.fails(
        &[
            "vault",
            "create",
            "--name",
            "Restored",
            "--backup-file",
            "backup.vlt",
            "--master-password",
            "nope",
        ],
        "Incorrect master password",
    );
    h.fails(
        &[
            "vault",
            "create",
            "--backup-file",
            "missing.vlt",
            "--master-password",
            PW,
        ],
        "missing.vlt",
    );
    let restored = h.ok(&[
        "vault",
        "create",
        "--name",
        "Restored",
        "--backup-file=backup.vlt",
        "--master-password",
        PW,
    ]);
    assert_eq!(restored["vault"]["name"], "Restored");
    assert_ne!(id_of(&restored), id_of(&made));
    assert_eq!(
        h.ok(&["get", "kept", "--notes"])["value"],
        "from the backup"
    );
}

#[test]
fn an_idle_vault_locks_and_a_locked_agent_exits() {
    let h = Home::with(&[
        ("BRAMBLE_CLI_IDLE_LOCK_SECONDS", "1"),
        ("BRAMBLE_CLI_EXIT_AFTER_SECONDS", "2"),
    ]);
    h.ok(&["init", "--master-password", PW]);
    wait_for("the idle lock", || {
        h.log().contains("locked after the idle timeout")
    });
    assert!(h.ok(&["status"])["unlocked"].is_null());

    let quick = Home::new();
    quick.ok(&["init", "--master-password", PW]);
    quick.ok(&["lock"]);
    let socket = quick.data().join("cli/agent.sock");
    wait_for("the agent to exit", || !socket.exists());
}

#[test]
fn a_second_agent_on_the_same_data_dir_steps_aside() {
    let h = Home::new();
    h.ok(&["init", "--master-password", PW]);
    let started = Instant::now();
    let status = h.command(&["agent"]).status().unwrap();
    assert!(status.success() && started.elapsed() < Duration::from_secs(5));
    assert!(
        h.ok(&["status"])["unlocked"].is_object(),
        "the first agent still holds the vault"
    );
}

#[test]
fn the_data_dir_is_owner_only() {
    use std::os::unix::fs::PermissionsExt;
    let h = Home::new();
    h.ok(&["init", "--master-password", PW]);
    let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&h.data()), 0o700);
    assert_eq!(mode(&h.data().join("cli")), 0o700);
    for name in [
        "cli/agent.sock",
        "cli/agent.lock",
        "cli/agent.log",
        "meta.json",
        "vault-write.lock",
    ] {
        assert_eq!(mode(&h.data().join(name)), 0o600, "{name}");
    }
}

#[test]
fn usage_errors_are_json_too() {
    let h = Home::new();
    let (code, v) = h.run(&["get", "--nope"]);
    assert_eq!(code, 2);
    assert_eq!(v["success"], false);
    assert!(v["error"].as_str().unwrap().contains("--nope"), "{v}");
    // No command at all: the menu needs a terminal, so a script gets the same kind of failure.
    let (code, v) = h.run(&[]);
    assert_eq!(code, 2);
    assert!(
        v["error"].as_str().unwrap().contains("Name a command"),
        "{v}"
    );
    assert!(!h.data().exists(), "a usage error starts no agent");
}

#[test]
fn without_a_terminal_bramble_alone_prints_the_help() {
    let h = Home::new();
    // Not `h.command`, which adds --json.
    let out = Command::new(env!("CARGO_BIN_EXE_bramble"))
        .env("BRAMBLE_CLI_HOME", h.data())
        .env_remove("NO_COLOR")
        .stdin(Stdio::null())
        .output()
        .unwrap();
    let help = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(2));
    assert!(help.starts_with("Bramble - "), "{help}");
    assert!(
        help.contains("Entries:") && help.contains("Vaults:"),
        "{help}"
    );
    assert!(!help.contains('\u{1b}'), "no colour into a pipe: {help:?}");
    assert!(!h.data().exists());
}

#[test]
fn the_agent_keeps_nothing_open_that_its_client_was_handed() {
    // A pipe whose write end the client inherits, as from a parent that leaks one. Once the client
    // has exited the reader must see the end, though the agent the client started runs on.
    let h = Home::new();
    let mut fds = [0; 2];
    // SAFETY: plain syscalls on descriptors this test owns.
    unsafe {
        assert_eq!(libc::pipe(fds.as_mut_ptr()), 0);
        libc::fcntl(fds[0], libc::F_SETFD, libc::FD_CLOEXEC);
    }
    let out = h
        .command(&["init", "--master-password", PW])
        .output()
        .unwrap();
    assert!(out.status.success());
    // SAFETY: as above.
    let ready = unsafe {
        libc::close(fds[1]);
        let mut poll = libc::pollfd {
            fd: fds[0],
            events: libc::POLLIN,
            revents: 0,
        };
        libc::poll(&mut poll, 1, 3000)
    };
    let mut byte = 0u8;
    // SAFETY: as above. Read only once poll says it won't block: the end, or a byte.
    let read = match ready {
        1 => unsafe { libc::read(fds[0], (&mut byte as *mut u8).cast(), 1) },
        _ => -1,
    };
    unsafe { libc::close(fds[0]) };
    assert!(read == 0, "something still holds the pipe open");
    assert!(
        h.ok(&["status"])["unlocked"].is_object(),
        "the agent runs on"
    );
}

#[test]
fn a_vault_goes_out_as_a_backup_and_a_keepass_file_and_comes_back_in() {
    let h = Home::new();
    h.ok(&["init", "--name", "Work", "--master-password", PW]);
    h.ok(&[
        "add",
        "login",
        "GitHub",
        "-u",
        "me",
        "-p",
        "gh-pw",
        "--url",
        "https://github.com",
    ]);
    h.ok(&["add", "note", "Wifi", "--notes", "the code"]);

    // A backup, owner-only, which makes the same vault again.
    let backup = h.dir.path().join("work.bramble");
    let out = h.ok(&["export", backup.to_str().unwrap()]);
    assert_eq!(out["format"], "bramble");
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(
        std::fs::metadata(&backup).unwrap().permissions().mode() & 0o777,
        0o600
    );
    h.fails(&["export", backup.to_str().unwrap()], "--force");
    h.ok(&["export", backup.to_str().unwrap(), "--force"]);
    let restored = Home::new();
    restored.ok(&[
        "vault",
        "create",
        "--backup-file",
        backup.to_str().unwrap(),
        "--master-password",
        PW,
    ]);
    assert_eq!(
        restored.ok(&["get", "GitHub", "--password"])["value"],
        "gh-pw"
    );

    // KeePass: the master password again, then the file's own; then into another vault from it.
    let kdbx = h.dir.path().join("work.kdbx");
    let file = kdbx.to_str().unwrap();
    h.fails(
        &[
            "export",
            file,
            "--file-password",
            "fp",
            "--master-password",
            "wrong",
        ],
        "Incorrect",
    );
    assert!(!kdbx.exists());
    h.ok(&[
        "export",
        file,
        "--file-password",
        "fp",
        "--master-password",
        PW,
    ]);
    assert_eq!(
        std::fs::metadata(&kdbx).unwrap().permissions().mode() & 0o777,
        0o600
    );
    let other = Home::new();
    other.ok(&["init", "--name", "Other", "--master-password", PW]);
    other.fails(
        &["import", file, "--file-password", "nope"],
        "Wrong master password or key file",
    );
    let imported = other.ok(&["import", file, "--file-password", "fp"]);
    assert_eq!(imported["from"], "keepass");
    assert_eq!(imported["imported"], 2);
    assert_eq!(other.ok(&["get", "GitHub", "--password"])["value"], "gh-pw");
    let again = other.ok(&["import", file, "--file-password", "fp"]);
    assert_eq!(again["imported"], 0);
    assert_eq!(again["alreadyThere"], 2);
}

#[test]
fn another_managers_export_comes_in_from_the_app_named() {
    let h = Home::new();
    h.ok(&["init", "--master-password", PW]);
    let bw = h.dir.path().join("bitwarden.json");
    std::fs::write(
        &bw,
        r#"{"encrypted":false,"items":[{"type":1,"name":"Bank","login":{"uris":[{"uri":"https://bank.example"}],"username":"me","password":"b-pw","totp":"JBSWY3DPEHPK3PXP"}}]}"#,
    )
    .unwrap();
    let csv = h.dir.path().join("logins.csv");
    std::fs::write(
        &csv,
        "url,username,password,httpRealm,formActionOrigin,guid,timeCreated,timeLastUsed,timePasswordChanged\nhttps://mail.example,me,m-pw,,,{1},1,1,1\n",
    )
    .unwrap();
    h.fails(&["import", csv.to_str().unwrap()], "--from <app>");
    h.fails(&["import"], "Name the file");
    let out = h.ok(&["import", bw.to_str().unwrap(), "--from", "bitwarden"]);
    assert_eq!(out["imported"], 1);
    assert!(out["tag"].as_str().unwrap().starts_with("imported-"));
    assert_eq!(h.ok(&["totp", "Bank"])["code"].as_str().unwrap().len(), 6);
    h.ok(&["import", csv.to_str().unwrap(), "--from", "firefox"]);
    assert_eq!(
        h.ok(&["get", "mail.example", "--password"])["value"],
        "m-pw"
    );
}

#[test]
fn completions_print_without_an_agent() {
    let h = Home::new();
    let out = Command::new(env!("CARGO_BIN_EXE_bramble"))
        .args(["completions", "zsh"])
        .env("BRAMBLE_CLI_HOME", h.data())
        .output()
        .unwrap();
    assert!(out.status.success());
    assert!(String::from_utf8_lossy(&out.stdout).starts_with("#compdef bramble"));
    assert!(!h.data().exists(), "no agent started");
}

#[test]
fn config_sets_the_idle_lock_where_the_agent_reads_it() {
    let h = Home::new();
    assert_eq!(h.ok(&["config"])["config"]["idle-lock"], 15);
    h.ok(&["config", "idle-lock", "45"]);
    assert_eq!(h.ok(&["config", "idle-lock"])["value"], 45);
    // The key the TypeScript side writes is the one the agent's timer reads.
    let stored = vault_store::get_meta(&h.data(), bramble_cli::agent::IDLE_LOCK_KEY).unwrap();
    assert_eq!(stored, Some(serde_json::json!(45)));
    h.fails(&["config", "idle-lock", "0"], "from 1 to 1440");
}

#[test]
fn in_the_desktop_apps_folder_vaults_are_removed_in_the_app_only() {
    let h = Home::new();
    h.ok(&["init", "--name", "Work", "--master-password", PW]);
    // What the desktop app writes into its folder at startup (storage.rs, announce_shared_writes).
    vault_store::set_meta(
        &h.data(),
        "storage.sharedWrites".into(),
        serde_json::json!(1),
    )
    .unwrap();
    assert_eq!(h.ok(&["status"])["sharedWithDesktop"], true);
    h.fails(&["vault", "rm", "Work", "--yes"], "remove one in the app");
    assert_eq!(h.ok(&["vaults"])["vaults"][0]["name"], "Work");
}

#[test]
fn two_processes_writing_one_vault_lose_nothing_and_each_sees_the_others() {
    // A second agent on the same data dir, with its own socket and lock: the desktop app's place.
    let h = Home::with(&[("BRAMBLE_CLI_IDLE_LOCK_SECONDS", "60")]);
    h.ok(&["init", "--name", "Shared", "--master-password", PW]);
    let second_dir = h.dir.path().join("second");
    let second = |args: &[&str]| {
        let mut c = h.command(args);
        c.env("BRAMBLE_CLI_AGENT_DIR", &second_dir);
        Home::parse(c.output().unwrap())
    };
    let (code, v) = second(&["unlock", "--master-password", PW]);
    assert_eq!(code, 0, "{v}");

    const EACH: usize = 12;
    std::thread::scope(|s| {
        s.spawn(|| {
            for i in 0..EACH {
                h.ok(&["add", "note", &format!("first {i}")]);
            }
        });
        s.spawn(|| {
            for i in 0..EACH {
                let (code, v) = second(&["add", "note", &format!("second {i}")]);
                assert_eq!(code, 0, "{v}");
            }
        });
    });

    let count = |v: &Value| v["entries"].as_array().unwrap().len();
    assert_eq!(
        count(&h.ok(&["ls"])),
        2 * EACH,
        "the first agent lost or missed entries"
    );
    let (_, v) = second(&["ls"]);
    assert_eq!(
        count(&v),
        2 * EACH,
        "the second agent lost or missed entries"
    );
    let _ = second(&["lock"]);
}

/// An update replaces or moves the program file while its helper runs on with the old code. The
/// first command from the new file has that helper step aside, and starts one of its own, locked.
#[test]
fn a_helper_from_another_program_file_steps_aside_for_the_new_one() {
    let h = Home::new();
    let old = h.dir.path().join("old-bramble");
    std::fs::copy(env!("CARGO_BIN_EXE_bramble"), &old).unwrap();
    h.ok_from(&old, &["init", "--name", "Work", "--master-password", PW]);
    assert_eq!(h.ok_from(&old, &["status"])["unlocked"]["name"], "Work");

    let status = h.ok(&["status"]);
    assert!(status["unlocked"].is_null(), "{status}");
    assert!(h.log().contains("stepping aside"), "{}", h.log());

    h.ok(&["unlock", "--master-password", PW]);
    assert_eq!(h.ok(&["status"])["unlocked"]["name"], "Work");
    assert_eq!(h.log().matches("stepping aside").count(), 1, "{}", h.log());
}
