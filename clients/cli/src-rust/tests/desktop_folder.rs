//! The CLI in the desktop app's folder (docs/cli.md, "Sharing the desktop app's vaults"): with an app
//! from before the sync lease it leaves sync to the app; with one that takes it, it is the app's own
//! device, with the app's keys in the OS credential store, and syncs while the app doesn't.
//!
//! A test folder is marked as the desktop's the way the app marks its own (`storage.sharedWrites`,
//! `storage.sharedSync` in meta.json). The tests that reach the credential store run only on Linux
//! and only with BRAMBLE_TEST_KEYRING=1, inside a session whose store is a throwaway one (CI's
//! gnome-keyring under dbus-run-session): on any other machine they would use its owner's.
#![cfg(unix)]

mod agents;
mod common;

use std::time::Duration;

use agents::{eventually, Home};

/// A home whose folder reads as the desktop app's: `marks` as the app writes them at startup.
fn desktop_folder(marks: &str) -> Home {
    let home = Home::new();
    std::fs::create_dir_all(home.data()).unwrap();
    std::fs::write(home.data().join("meta.json"), marks).unwrap();
    home
}

#[test]
fn an_older_desktop_app_keeps_syncing_its_vaults_alone() {
    let a = desktop_folder(r#"{"storage.sharedWrites":1}"#);
    a.ok(&["init", "--name", "Work"]);
    for args in [
        &["sync"][..],
        &["sync", "--now"],
        &["devices"],
        &["pair", "--invite"],
    ] {
        let (code, refused) = a.run(args);
        assert_ne!(code, 0, "{args:?}: {refused}");
        assert!(
            refused["error"]
                .as_str()
                .unwrap()
                .contains("Update it to sync them from here too."),
            "{args:?}: {refused}"
        );
    }
    // It never took the folder's sync lease, which such an app doesn't know of.
    assert!(
        vault_store::try_hold_sync(&a.data()).unwrap().is_some(),
        "the CLI holds a lease an older app doesn't take"
    );
}

/// On Linux with a throwaway credential store only; see the module's note.
fn keyring_tests() -> bool {
    let on = cfg!(target_os = "linux") && std::env::var_os("BRAMBLE_TEST_KEYRING").is_some();
    if !on {
        eprintln!("skipped: needs Linux and BRAMBLE_TEST_KEYRING=1 in a throwaway keyring session");
    }
    on
}

const SHARES_SYNC: &str = r#"{"storage.sharedWrites":1,"storage.sharedSync":1}"#;

/// The app's two keys gone from the store, as on a fresh install, when made and when dropped, so a
/// run neither finds an earlier run's keys nor leaves its own. Only the test that makes keys holds
/// one: the store is the session's, shared by every test in it.
struct FreshKeys;

impl FreshKeys {
    fn new() -> Self {
        Self::forget();
        FreshKeys
    }

    fn forget() {
        let tier = vault_store::credentials::best_tier();
        for name in ["sync.deviceKeypair", "sync.signingKey"] {
            vault_store::credentials::delete(tier, name).unwrap();
        }
    }
}

impl Drop for FreshKeys {
    fn drop(&mut self) {
        Self::forget();
    }
}

#[test]
fn in_the_desktop_folder_it_syncs_as_the_apps_device_with_the_apps_keys() {
    if !keyring_tests() {
        return;
    }
    let _fresh = FreshKeys::new();
    let relay = common::start_relay();
    let mailbox = common::start_mailbox();
    let a = desktop_folder(SHARES_SYNC);
    let b = Home::new();
    a.ok(&["init", "--name", "Work"]);
    agents::pair(&a, &b, &format!("ws://127.0.0.1:{}", relay.port), "Laptop");

    // The keys are the app's, in its store: none of this app's own sits beside the vault.
    let meta = std::fs::read_to_string(a.data().join("meta.json")).unwrap();
    assert!(!meta.contains("sync.deviceKeypair:"), "{meta}");
    assert!(!meta.contains("sync.signingKey:"), "{meta}");

    // A new agent reads them back, and still knows which device is this one.
    a.ok(&["lock"]);
    std::thread::sleep(Duration::from_secs(3));
    let listed = a.ok(&["devices"]);
    let devices = listed["devices"].as_array().unwrap();
    assert_eq!(devices.len(), 2, "{listed}");
    assert_eq!(
        devices.iter().filter(|d| d["thisDevice"] == true).count(),
        1,
        "{listed}\n{}",
        a.log()
    );

    // As that device it syncs through the mailbox to one never online with it.
    a.ok(&["mailbox", "server", &mailbox.url]);
    eventually("B to sync through the mailbox", || {
        b.run(&["mailbox"]).1["status"] == "synced"
    });
    drop(relay);
    b.ok(&["lock"]);
    a.ok(&["add", "login", "Offline", "--password", "o-pw"]);
    let synced = a.ok(&["sync", "--now"]);
    assert_eq!(synced["mailbox"], "synced", "{synced}\n{}", a.log());
    a.ok(&["lock"]);
    eventually("the entry to reach B through the mailbox", || {
        b.run(&["get", "Offline", "--password"]).1["value"] == "o-pw"
    });
}

#[test]
fn in_the_desktop_folder_it_leaves_sync_to_the_app_while_the_app_wants_it() {
    if !keyring_tests() {
        return;
    }
    let a = desktop_folder(SHARES_SYNC);
    a.ok(&["init", "--name", "Work"]);
    // The app unlocks: it wants to sync, and the CLI hands the lease over and says so.
    let wants = vault_store::want_sync(&a.data()).unwrap();
    let refused = |args: &[&str]| {
        let (code, out) = a.run(args);
        code != 0
            && out["error"]
                .as_str()
                .unwrap_or("")
                .contains("Lock it there")
    };
    eventually("the CLI to leave sync to the app", || {
        refused(&["sync", "--now"])
    });
    assert!(refused(&["pair", "--invite"]));
    assert!(
        vault_store::try_hold_sync(&a.data()).unwrap().is_some(),
        "the CLI kept the lease"
    );
    // The app locks: the CLI may sync again.
    drop(wants);
    eventually("the CLI to take the lease back", || {
        vault_store::try_hold_sync(&a.data()).unwrap().is_none()
    });
    assert_eq!(a.ok(&["sync", "--now"])["inGroup"], false);
}
