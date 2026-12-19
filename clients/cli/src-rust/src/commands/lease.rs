//! The right to sync this data dir's vaults, which the desktop app shares when it is the app's
//! folder (packages/vault-store; core's sync-gate.ts). The CLI never waits for it: it takes it while
//! the desktop app doesn't want it, and gives it back as soon as the app does.

use vault_store as ops;

use super::{CmdResult, Host, Reply};

pub fn dispatch(host: &Host, name: &str) -> CmdResult {
    let root = host.data_dir.as_path();
    match name {
        "claim" => {
            if host.lease.borrow().is_some() {
                return Reply::json(true);
            }
            if ops::desktop_wants_sync(root)? {
                return Reply::json(false);
            }
            let held = ops::try_hold_sync(root)?;
            let got = held.is_some();
            *host.lease.borrow_mut() = held;
            Reply::json(got)
        }
        "release" => {
            host.lease.borrow_mut().take();
            Ok(Reply::unit())
        }
        "wanted" => Reply::json(ops::desktop_wants_sync(root)?),
        other => Err(format!("unknown command lease_{other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_lease_is_taken_while_the_desktop_app_doesnt_want_it_and_given_back() {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::new(dir.path().to_path_buf());
        assert_eq!(dispatch(&host, "claim"), Ok(Reply::Json(json!(true))));
        assert!(
            ops::try_hold_sync(dir.path()).unwrap().is_none(),
            "the desktop app could take it too"
        );
        assert_eq!(dispatch(&host, "claim"), Ok(Reply::Json(json!(true))));
        dispatch(&host, "release").unwrap();
        let wants = ops::want_sync(dir.path()).unwrap();
        assert_eq!(dispatch(&host, "wanted"), Ok(Reply::Json(json!(true))));
        assert_eq!(
            dispatch(&host, "claim"),
            Ok(Reply::Json(json!(false))),
            "taken while the desktop app wants it"
        );
        drop(wants);
        assert_eq!(dispatch(&host, "wanted"), Ok(Reply::Json(json!(false))));
        let desktop = ops::try_hold_sync(dir.path()).unwrap();
        assert_eq!(
            dispatch(&host, "claim"),
            Ok(Reply::Json(json!(false))),
            "taken while the desktop app syncs"
        );
        drop(desktop);
        assert_eq!(dispatch(&host, "claim"), Ok(Reply::Json(json!(true))));
    }
}
