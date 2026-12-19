//! Two CLI agents in one vault that are never unlocked at the same time: an entry added on one reaches
//! the other through the mailbox (the repo's in-memory server), as it does for devices that are
//! rarely online together. And the agent hands sync to the desktop app as soon as the app wants it.
#![cfg(unix)]

mod agents;
mod common;

use std::time::Duration;

use agents::{eventually, Home};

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
