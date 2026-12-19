//! Two CLI agents in one vault that are never unlocked at the same time: an entry added on one reaches
//! the other through the mailbox (the repo's in-memory server), as it does for devices that are
//! rarely online together. Setting the mailbox up from the command line, its secrets piped in. And
//! the agent hands sync to the desktop app as soon as the app wants it.
//!
//! Nothing here reaches Bramble's hosted mailbox: an account number good enough to send would.
#![cfg(unix)]

mod agents;
mod common;

use std::time::Duration;

use agents::{eventually, Home};

/// Two agents paired over a relay of their own, A having made the vault.
fn paired() -> (common::Relay, Home, Home) {
    let relay = common::start_relay();
    let a = Home::new();
    let b = Home::new();
    a.ok(&["init", "--name", "Work"]);
    agents::pair(&a, &b, &format!("ws://127.0.0.1:{}", relay.port), "Laptop");
    (relay, a, b)
}

fn mailbox_of(home: &Home) -> serde_json::Value {
    home.ok(&["mailbox"])
}

#[test]
fn an_entry_reaches_a_device_never_online_with_it_through_the_mailbox() {
    let relay = common::start_relay();
    let mailbox = common::start_mailbox();
    let a = Home::new();
    let b = Home::new();
    a.ok(&["init", "--name", "Work"]);
    agents::pair(&a, &b, &format!("ws://127.0.0.1:{}", relay.port), "Laptop");

    // The mailbox is the group's: set on A, B has it with the vault, and joins it on its own round.
    let set = a.ok(&["mailbox", "server", &mailbox.url]);
    assert_eq!(
        set["mailbox"]["url"],
        mailbox.url.trim_end_matches('/'),
        "{set}"
    );
    eventually("B to sync through the mailbox", || {
        let shown = b.run(&["mailbox"]).1;
        shown["mailbox"]["kind"] == "custom" && shown["status"] == "synced"
    });

    // From here on the two are never unlocked together, and there is no relay between them.
    drop(relay);
    b.ok(&["lock"]);
    a.ok(&["add", "login", "Offline", "--password", "o-pw"]);
    // `sync --now` waits for a mailbox round that starts after it, so one that posts the change.
    let synced = a.ok(&["sync", "--now"]);
    assert_eq!(
        synced["mailbox"],
        "synced",
        "{synced}\nA's log:\n{}",
        a.log()
    );
    a.ok(&["lock"]);

    eventually("the entry to reach B through the mailbox", || {
        b.run(&["get", "Offline", "--password"]).1["value"] == "o-pw"
    });
}

#[test]
fn the_agent_hands_sync_to_the_desktop_app_once_it_wants_it_and_takes_it_back_after() {
    let a = Home::new();
    a.ok(&["init", "--name", "Work"]);
    let data = a.data();
    // Unlocked, the agent holds the folder's sync lease.
    eventually("the agent to take the lease", || {
        vault_store::try_hold_sync(&data).unwrap().is_none()
    });
    // The desktop app wanting it: the agent lets go within a few seconds, and the app has it.
    let wants = vault_store::want_sync(&data).unwrap();
    let desktop = {
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        loop {
            if let Some(held) = vault_store::try_hold_sync(&data).unwrap() {
                break held;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "the agent kept the lease\n{}",
                a.log()
            );
            std::thread::sleep(Duration::from_millis(200));
        }
    };
    // The app locks: the agent, still unlocked, takes it back.
    drop(desktop);
    drop(wants);
    eventually("the agent to take the lease back", || {
        vault_store::try_hold_sync(&data).unwrap().is_none()
    });
}

#[test]
fn a_server_of_ones_own_takes_its_token_from_a_pipe_and_says_when_it_is_wrong() {
    const TOKEN: &str = "piped-token-0123456789";
    let mailbox = common::start_mailbox_with(&[("MAILBOX_TOKEN", TOKEN)]);
    let (_relay, a, b) = paired();

    let (code, wrong) = a.run_piped(&["mailbox", "server", &mailbox.url], "not-the-token-0123\n");
    assert_eq!(code, 0, "{wrong}");
    assert_eq!(wrong["status"], "token_required", "{wrong}");
    let (_, none) = a.run_piped(&["mailbox", "server", &mailbox.url], "");
    assert_eq!(none["status"], "token_required", "{none}");
    assert_eq!(none["mailbox"]["kind"], "custom");

    let (_, right) = a.run_piped(&["mailbox", "server", &mailbox.url], &format!("{TOKEN}\n"));
    assert_eq!(right["status"], "synced", "{right}\nA's log:\n{}", a.log());
    // The token rides in the vault, sealed, to B, which syncs with it too.
    eventually("B to sync through the mailbox with the token", || {
        b.run(&["mailbox"]).1["status"] == "synced"
    });
    // And it is nowhere in the clear: not in the folder's metadata, not in the log.
    for home in [&a, &b] {
        let meta = std::fs::read_to_string(home.data().join("meta.json")).unwrap();
        assert!(!meta.contains(TOKEN), "the token in meta.json");
        assert!(!home.log().contains(TOKEN), "the token in the agent's log");
    }
}

#[test]
fn a_device_turns_the_mailbox_off_and_on_for_itself_and_stop_ends_it_for_all() {
    let mailbox = common::start_mailbox();
    let (_relay, a, b) = paired();
    a.ok(&["mailbox", "server", &mailbox.url]);
    eventually("B to sync through the mailbox", || {
        b.run(&["mailbox"]).1["status"] == "synced"
    });

    let off = b.ok(&["mailbox", "off"]);
    assert_eq!(off["thisDevice"], false, "{off}");
    let shown = mailbox_of(&b);
    assert_eq!(shown["thisDevice"], false, "{shown}");
    assert_eq!(shown["status"], "off", "{shown}");
    // Only B's own: A still uses it.
    assert_eq!(mailbox_of(&a)["thisDevice"], true);

    let on = b.ok(&["mailbox", "on"]);
    assert_eq!(on["status"], "synced", "{on}\nB's log:\n{}", b.log());
    assert_eq!(mailbox_of(&b)["thisDevice"], true);

    // Stopping it for every device asks first, so a script says --yes.
    let (code, asked) = a.run(&["mailbox", "stop"]);
    assert_ne!(code, 0, "{asked}");
    assert!(
        asked["error"].as_str().unwrap().contains("--yes"),
        "{asked}"
    );
    assert_eq!(a.ok(&["mailbox", "stop", "--yes"])["stopped"], true);
    assert!(mailbox_of(&a)["mailbox"].is_null());
    eventually("B to hear the mailbox stopped", || {
        b.run(&["mailbox"]).1["mailbox"].is_null()
    });
}

#[test]
fn an_account_number_comes_in_on_standard_input_and_never_beside_the_password() {
    let (_relay, a, _b) = paired();
    // Piped in, it is read and judged: this one is too short to be sent anywhere.
    let (code, short) = a.run_piped(&["mailbox", "account"], "1234\n");
    assert_ne!(code, 0);
    assert_eq!(short["error"], "An account number is 25 digits", "{short}");
    // Nothing piped and no terminal: it says how to pipe it in.
    let (_, none) = a.run(&["mailbox", "account"]);
    assert!(
        none["error"]
            .as_str()
            .unwrap()
            .contains("An account number is 25 digits")
            || none["error"]
                .as_str()
                .unwrap()
                .contains("Pipe the account number in"),
        "{none}"
    );
    // Standard input carrying the password can't carry the number too.
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_bramble"))
        .args(["mailbox", "account", "--json", "--master-password-stdin"])
        .env("BRAMBLE_CLI_HOME", a.data())
        .stdin(std::process::Stdio::null())
        .output()
        .unwrap();
    let both: serde_json::Value =
        serde_json::from_str(String::from_utf8_lossy(&out.stdout).trim()).unwrap();
    assert!(
        both["error"].as_str().unwrap().contains("bramble unlock"),
        "{both}"
    );
    assert!(mailbox_of(&a)["mailbox"].is_null(), "nothing was set");
}
