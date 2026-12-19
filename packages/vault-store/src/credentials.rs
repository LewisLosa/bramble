//! The operating system's credential store, where the desktop app keeps this device's sync keys,
//! and where the CLI reads them when it shares the app's folder (docs/cli.md, "Sharing the desktop
//! app's vaults"). One service name and one way of picking the store, so the two apps always look
//! in the same place. Caching, and which names each app may touch, stay with each app.

use serde::Serialize;

pub type Res<T> = Result<T, String>;

/// Shared with the desktop app's browser link, which was there first.
pub const SERVICE: &str = "app.bramble.desktop";

/// Which store is answering on this machine.
///
/// A ladder rather than a yes/no, because Linux has two mechanisms and a session may have either,
/// both, or neither, and because the difference is visible to the user as *when their backups
/// run*. The app climbs it and never asks: choosing between these needs knowledge of what a given
/// distribution's Secret Service guarantees versus what a kernel keyring does, which is not a
/// judgement to hand to someone who just wants their vault backed up. See
/// docs/cloud-storage-backups.md.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Tier {
    /// The platform's own credential store: Keychain, Credential Manager, or Secret Service.
    Os,
    /// Linux kernel keyutils. Not at-rest storage: the key is linked into the session keyring and
    /// the per-UID persistent keyring, so it outlives an app restart and even a logout (subject to
    /// the persistent keyring's expiry, refreshed on every access), but not a reboot. The answer
    /// for sessions with no Secret Service on the bus: minimal window managers, headless boxes.
    Kernel,
    /// Nothing usable. Callers fall back to keeping secrets under the vault key.
    None,
}

/// Build an entry against a specific tier's backend.
///
/// Two functions rather than one with cfg'd arms. Off Linux there is a single backend and no
/// builder in the picture, so every arm of that match returned, leaving `builder` with nothing
/// to infer a type from: E0282, and a macOS build that could not compile at all while Linux was
/// fine. The tiers only branch on Linux, so that is the only place a match belongs.
#[cfg(not(target_os = "linux"))]
pub fn entry(tier: Tier, account: &str) -> Res<keyring::Entry> {
    match tier {
        Tier::None => Err("no credential store on this system".into()),
        // Keychain or Credential Manager: the same store either way, so the tier picks nothing.
        Tier::Os | Tier::Kernel => keyring::Entry::new(SERVICE, account)
            .map_err(|e| format!("credential store unavailable: {e}")),
    }
}

#[cfg(target_os = "linux")]
pub fn entry(tier: Tier, account: &str) -> Res<keyring::Entry> {
    let builder = match tier {
        Tier::Os => keyring::secret_service::default_credential_builder(),
        Tier::Kernel => keyring::keyutils::default_credential_builder(),
        Tier::None => return Err("no credential store on this system".into()),
    };
    let credential = builder
        .build(None, SERVICE, account)
        .map_err(|e| format!("credential store unavailable: {e}"))?;
    Ok(keyring::Entry::new_with_credential(credential))
}

/// The value kept under `account`, or None for none.
pub fn get(tier: Tier, account: &str) -> Res<Option<String>> {
    match entry(tier, account)?.get_password() {
        Ok(raw) => Ok(Some(raw)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("credential store read: {e}")),
    }
}

pub fn set(tier: Tier, account: &str, value: &str) -> Res<()> {
    entry(tier, account)?
        .set_password(value)
        .map_err(|e| format!("credential store write: {e}"))
}

/// Deleting what isn't there is not an error.
pub fn delete(tier: Tier, account: &str) -> Res<()> {
    match entry(tier, account)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("credential store delete: {e}")),
    }
}

/// Does this backend answer at all? Reads a name that is never written, so nothing is created:
/// "no such entry" is the healthy response, and anything else means the store is not usable.
fn probes_ok(tier: Tier) -> bool {
    matches!(
        entry(tier, PROBE).map(|e| e.get_password()),
        Ok(Ok(_)) | Ok(Err(keyring::Error::NoEntry))
    )
}

/// A name that is never written, used only to ask a backend whether it is there.
const PROBE: &str = ".probe";

/// The best store this machine offers. Each call probes, so callers resolve it once: the answer
/// does not change while a process runs (a keyring appearing mid-session is rare enough to be
/// worth a restart).
pub fn best_tier() -> Tier {
    for candidate in [Tier::Os, Tier::Kernel] {
        // On anything but Linux the two candidates are the same backend, so one probe decides.
        if !cfg!(target_os = "linux") && candidate == Tier::Kernel {
            break;
        }
        if probes_ok(candidate) {
            return candidate;
        }
    }
    Tier::None
}
