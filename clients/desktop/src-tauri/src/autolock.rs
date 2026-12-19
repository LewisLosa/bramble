//! Locks the vault after the "Auto-lock timeout" of inactivity and, with "Lock when the screen
//! locks" on, when the session locks, another user takes the screen, or the computer slept. The
//! clock runs in this process, not the webview, whose timers are throttled while the window is
//! hidden (see `backup`). The two settings it runs on are held here as well (see `LockPrefs`).

use std::{
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter};

use crate::{index_store, os_session, os_session::Session, secure_store, storage, storage::ops};

pub const LOCKED_EVENT: &str = "vault://auto-locked";
/// Often enough that a locked screen has locked the vault before anyone could get past it.
const CHECK_SECONDS: u64 = 2;
const PREF: &str = "pref.autoLockMinutes";
const SCREEN_PREF: &str = "pref.lockOnScreenLock";
/// The credential-store account the two settings are kept under.
pub const PREFS_ACCOUNT: &str = "lock.prefs";
const DEFAULT_MINUTES: i64 = 15;
/// Where a stored "Immediate" (-1) lands: desktop does not offer it.
const SHORTEST_MINUTES: i64 = 5;
/// This much more time on the clock that counts sleep than on the one that doesn't, over one
/// check, means the computer slept.
const SLEPT_MS: u64 = 5_000;

/// The timeout in minutes, 0 meaning never.
fn timeout_minutes(stored: Option<&Value>) -> i64 {
    match stored.and_then(Value::as_i64) {
        Some(m) if m < 0 => SHORTEST_MINUTES,
        Some(m) => m,
        None => DEFAULT_MINUTES,
    }
}

/// The settings the lock runs on. Settings changes them through `storage_set_meta`, which hands
/// them here and to the credential store as well as to meta.json. Nothing else changes them while
/// the app runs, and a start reads the credential store, so a process rewriting meta.json changes
/// neither. Without a credential store, a start reads meta.json as before.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LockPrefs {
    minutes: i64,
    screen_lock: bool,
}

impl LockPrefs {
    fn from_meta(minutes: Option<&Value>, screen_lock: Option<&Value>) -> Self {
        Self {
            minutes: timeout_minutes(minutes),
            screen_lock: screen_lock.and_then(Value::as_bool).unwrap_or(true),
        }
    }

    /// With one setting changed, or None for a key that isn't one of them.
    fn with(self, key: &str, value: Option<&Value>) -> Option<Self> {
        match key {
            PREF => Some(Self {
                minutes: timeout_minutes(value),
                ..self
            }),
            SCREEN_PREF => Some(Self {
                screen_lock: value.and_then(Value::as_bool).unwrap_or(true),
                ..self
            }),
            _ => None,
        }
    }

    fn get(self, key: &str) -> Option<Value> {
        match key {
            PREF => Some(self.minutes.into()),
            SCREEN_PREF => Some(self.screen_lock.into()),
            _ => None,
        }
    }
}

/// None until `start` has read them.
static PREFS: Mutex<Option<LockPrefs>> = Mutex::new(None);

fn prefs() -> LockPrefs {
    PREFS
        .lock()
        .unwrap()
        .unwrap_or(LockPrefs::from_meta(None, None))
}

/// The stored copy; without one, meta.json's values, which are then stored. A store that can't be
/// read leaves meta.json in charge for this run without overwriting what it holds.
fn load(
    meta: impl Fn(&str) -> Option<Value>,
    read: impl Fn() -> Result<Option<String>, String>,
    write: impl Fn(&str) -> Result<(), String>,
) -> LockPrefs {
    let from_meta = || LockPrefs::from_meta(meta(PREF).as_ref(), meta(SCREEN_PREF).as_ref());
    let stored = match read() {
        Ok(stored) => stored,
        Err(e) => {
            log::warn!("auto-lock: settings not read from the credential store: {e}");
            return from_meta();
        }
    };
    if let Some(prefs) = stored.and_then(|raw| serde_json::from_str::<LockPrefs>(&raw).ok()) {
        return LockPrefs {
            minutes: timeout_minutes(Some(&prefs.minutes.into())),
            ..prefs
        };
    }
    let prefs = from_meta();
    if let Err(e) = write(&serde_json::to_string(&prefs).unwrap_or_default()) {
        log::warn!("auto-lock: settings not kept in the credential store: {e}");
    }
    prefs
}

/// What Settings reads for one of the lock's settings: the copy the lock runs on. None for other
/// keys, or while `start` is still reading it.
pub fn pref_value(key: &str) -> Option<Value> {
    PREFS.try_lock().ok().and_then(|p| *p)?.get(key)
}

/// Settings wrote `key` (None: removed it). One of the lock's settings is taken and kept.
pub fn pref_written(key: &str, value: Option<&Value>) {
    let mut guard = PREFS.lock().unwrap();
    let Some(next) = guard
        .unwrap_or(LockPrefs::from_meta(None, None))
        .with(key, value)
    else {
        return;
    };
    *guard = Some(next);
    drop(guard);
    let raw = serde_json::to_string(&next).unwrap_or_default();
    if let Err(e) = secure_store::write(PREFS_ACCOUNT, &raw) {
        log::warn!("auto-lock: settings not kept in the credential store: {e}");
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Why {
    Idle,
    ScreenLocked,
    OtherUser,
    Slept,
}

impl Why {
    fn says(self) -> &'static str {
        match self {
            Why::Idle => "after inactivity",
            Why::ScreenLocked => "the screen locked",
            Why::OtherUser => "another user took the screen",
            Why::Slept => "the computer slept",
        }
    }
}

/// The computer slept between two readings of `os_session::clocks`.
fn slept(before: (u64, u64), now: (u64, u64)) -> bool {
    let with_sleep = now.0.saturating_sub(before.0);
    let without = now.1.saturating_sub(before.1);
    with_sleep.saturating_sub(without) >= SLEPT_MS
}

/// The session left the user's hands since the last check. Only a change counts, so a hint that
/// stays "locked" can't lock the vault again after every unlock.
fn session_left(before: Session, now: Session, slept: bool) -> Option<Why> {
    if slept {
        Some(Why::Slept)
    } else if now.locked == Some(true) && before.locked != Some(true) {
        Some(Why::ScreenLocked)
    } else if now.on_screen == Some(false) && before.on_screen != Some(false) {
        Some(Why::OtherUser)
    } else {
        None
    }
}

#[derive(Debug, PartialEq)]
enum Step {
    Nothing,
    /// The vault was just unlocked, which starts the clock.
    Restart,
    Lock(Why),
}

/// One check. `was_locked` is what the previous check saw; `left` is `session_left`'s answer.
fn step(
    was_locked: bool,
    locked: bool,
    prefs: LockPrefs,
    idle: Duration,
    left: Option<Why>,
) -> Step {
    if locked {
        Step::Nothing
    } else if let Some(why) = left.filter(|_| prefs.screen_lock) {
        Step::Lock(why)
    } else if was_locked {
        Step::Restart
    } else if prefs.minutes > 0 && idle >= Duration::from_secs(prefs.minutes as u64 * 60) {
        Step::Lock(Why::Idle)
    } else {
        Step::Nothing
    }
}

/// `step`, plus the wipes of a key cached for the fingerprint.
fn tick(
    was_locked: bool,
    locked: bool,
    prefs: LockPrefs,
    idle: Duration,
    left: Option<Why>,
    mut forget: impl FnMut(),
) -> Step {
    // An already locked vault takes no `Lock`; this wipes a key an idle lock cached.
    if left.is_some() {
        forget();
    }
    let step = step(was_locked, locked, prefs, idle, left);
    if step == Step::Restart {
        forget();
    }
    step
}

/// Time since `last`, both in ms since the epoch. A clock set back reads as no idle time.
fn idle(last_ms: u64, now_ms: u64) -> Duration {
    Duration::from_millis(now_ms.saturating_sub(last_ms))
}

/// When reported input happened: no later than the OS's last real input, where the OS says.
fn input_at(now_ms: u64, os_idle: Option<Duration>) -> u64 {
    os_idle.map_or(now_ms, |idle| {
        now_ms.saturating_sub(idle.as_millis().min(u64::MAX as u128) as u64)
    })
}

/// Rewrite a stored "Immediate" so the setting shows a timeout desktop actually offers.
fn migrate(root: &Path) {
    if let Ok(Some(stored)) = ops::get_meta(root, PREF) {
        if stored.as_i64().is_some_and(|m| m < 0) {
            if let Err(e) = ops::set_meta(root, PREF.into(), SHORTEST_MINUTES.into()) {
                log::warn!("auto-lock: could not rewrite Immediate: {e}");
            }
        }
    }
}

/// Wall-clock ms, not `Instant`: an `Instant` stops while the machine sleeps, and time asleep
/// has to count as inactivity.
pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

static LAST_ACTIVITY_MS: AtomicU64 = AtomicU64::new(0);

/// Record input the user gave: in either window, or a fill AutoFill served. It counts as no later
/// than the OS's last real input, so reports while nobody touches the computer don't hold the
/// vault open.
pub fn touch() {
    LAST_ACTIVITY_MS.store(input_at(now_ms(), os_session::idle()), Ordering::Relaxed);
}

/// The vault was just unlocked: the clock starts now.
pub fn restart() {
    LAST_ACTIVITY_MS.store(now_ms(), Ordering::Relaxed);
}

pub(crate) fn last_activity_ms() -> u64 {
    LAST_ACTIVITY_MS.load(Ordering::Relaxed)
}

#[tauri::command]
pub fn autolock_touch() {
    touch();
}

fn lock_now(app: &AppHandle, why: Why) {
    crate::biometric::before_lock(why == Why::Idle);
    vault_crypto::lock();
    index_store::clear();
    crate::ssh_agent::forget_keys();
    if let Err(e) = app.emit(LOCKED_EVENT, ()) {
        log::warn!("auto-lock event not delivered: {e}");
    }
    log::info!("auto-locked: {}", why.says());
}

pub fn start(app: AppHandle) {
    let root = storage::data_dir(&app).ok();
    if let Some(root) = &root {
        migrate(root);
    }
    restart();
    std::thread::spawn(move || {
        // Here, not on the main thread: a credential store can stop to ask for a password.
        {
            let mut prefs = PREFS.lock().unwrap();
            *prefs = Some(load(
                |key| {
                    root.as_deref()
                        .and_then(|r| ops::get_meta(r, key).ok().flatten())
                },
                || secure_store::read(PREFS_ACCOUNT),
                |raw| secure_store::write(PREFS_ACCOUNT, raw),
            ));
        }
        let mut was_locked = vault_crypto::is_locked();
        let mut session = os_session::session();
        let mut clocks = os_session::clocks();
        loop {
            std::thread::sleep(Duration::from_secs(CHECK_SECONDS));
            let (now_session, now_clocks) = (os_session::session(), os_session::clocks());
            let left = session_left(session, now_session, slept(clocks, now_clocks));
            (session, clocks) = (now_session, now_clocks);
            let idle = idle(last_activity_ms(), now_ms());
            crate::biometric::expire();
            let locked = vault_crypto::is_locked();
            match tick(
                was_locked,
                locked,
                prefs(),
                idle,
                left,
                crate::biometric::forget,
            ) {
                Step::Restart => restart(),
                Step::Lock(why) => lock_now(&app, why),
                Step::Nothing => {}
            }
            was_locked = vault_crypto::is_locked();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::RefCell;

    const ON: LockPrefs = LockPrefs {
        minutes: 5,
        screen_lock: true,
    };
    const OFF: LockPrefs = LockPrefs {
        minutes: 5,
        screen_lock: false,
    };

    fn at_desk() -> Session {
        Session {
            locked: Some(false),
            on_screen: Some(true),
        }
    }

    #[test]
    fn the_timeout_defaults_to_15_minutes() {
        assert_eq!(timeout_minutes(None), 15);
        assert_eq!(timeout_minutes(Some(&json!("5"))), 15);
    }

    #[test]
    fn the_timeout_is_the_stored_minutes() {
        assert_eq!(timeout_minutes(Some(&json!(30))), 30);
        assert_eq!(timeout_minutes(Some(&json!(0))), 0);
    }

    #[test]
    fn a_stored_immediate_counts_as_the_shortest_timeout() {
        assert_eq!(timeout_minutes(Some(&json!(-1))), 5);
    }

    #[test]
    fn locks_once_the_timeout_has_passed() {
        let five = Duration::from_secs(5 * 60);
        assert_eq!(
            step(false, false, ON, five - Duration::from_secs(1), None),
            Step::Nothing
        );
        assert_eq!(step(false, false, ON, five, None), Step::Lock(Why::Idle));
    }

    #[test]
    fn never_locks_under_never() {
        let never = LockPrefs { minutes: 0, ..OFF };
        assert_eq!(
            step(false, false, never, Duration::from_secs(86_400), None),
            Step::Nothing
        );
    }

    #[test]
    fn an_unlock_restarts_the_clock_instead_of_locking() {
        assert_eq!(
            step(true, false, ON, Duration::from_secs(86_400), None),
            Step::Restart
        );
    }

    #[test]
    fn a_locked_vault_is_left_alone() {
        for was_locked in [false, true] {
            assert_eq!(
                step(
                    was_locked,
                    true,
                    ON,
                    Duration::from_secs(86_400),
                    Some(Why::Slept)
                ),
                Step::Nothing
            );
        }
    }

    #[test]
    fn the_session_leaving_locks_whatever_the_timeout() {
        let never = LockPrefs { minutes: 0, ..ON };
        for why in [Why::ScreenLocked, Why::OtherUser, Why::Slept] {
            assert_eq!(
                step(false, false, never, Duration::ZERO, Some(why)),
                Step::Lock(why)
            );
            // Even when the vault was unlocked in the same few seconds.
            assert_eq!(
                step(true, false, ON, Duration::ZERO, Some(why)),
                Step::Lock(why)
            );
        }
    }

    #[test]
    fn the_session_leaving_a_locked_vault_wipes_the_cached_key() {
        for why in [Why::ScreenLocked, Why::OtherUser, Why::Slept] {
            for prefs in [ON, OFF] {
                let mut wiped = 0;
                let step = tick(true, true, prefs, Duration::ZERO, Some(why), || wiped += 1);
                assert_eq!(step, Step::Nothing);
                assert_eq!(wiped, 1, "{why:?} {prefs:?}");
            }
        }
        let mut wiped = 0;
        tick(true, true, ON, Duration::ZERO, None, || wiped += 1);
        assert_eq!(wiped, 0);
    }

    #[test]
    fn with_the_setting_off_only_the_timeout_locks() {
        assert_eq!(
            step(false, false, OFF, Duration::ZERO, Some(Why::ScreenLocked)),
            Step::Nothing
        );
        assert_eq!(
            step(true, false, OFF, Duration::ZERO, Some(Why::Slept)),
            Step::Restart
        );
    }

    #[test]
    fn the_screen_locking_or_another_user_taking_it_is_a_change() {
        let locked = Session {
            locked: Some(true),
            ..at_desk()
        };
        let away = Session {
            on_screen: Some(false),
            ..at_desk()
        };
        assert_eq!(
            session_left(at_desk(), locked, false),
            Some(Why::ScreenLocked)
        );
        assert_eq!(session_left(at_desk(), away, false), Some(Why::OtherUser));
        // A first reading that couldn't tell counts as unlocked and on screen.
        assert_eq!(
            session_left(Session::default(), locked, false),
            Some(Why::ScreenLocked)
        );
        assert_eq!(session_left(at_desk(), at_desk(), false), None);
    }

    #[test]
    fn a_session_that_stays_locked_locks_once() {
        let locked = Session {
            locked: Some(true),
            ..at_desk()
        };
        let away = Session {
            on_screen: Some(false),
            ..at_desk()
        };
        assert_eq!(session_left(locked, locked, false), None);
        assert_eq!(session_left(away, away, false), None);
        assert_eq!(session_left(locked, at_desk(), false), None);
        assert_eq!(
            session_left(Session::default(), Session::default(), false),
            None
        );
    }

    #[test]
    fn sleeping_counts_whatever_the_screen_says() {
        assert_eq!(session_left(at_desk(), at_desk(), true), Some(Why::Slept));
    }

    #[test]
    fn a_gap_between_the_clocks_is_sleep() {
        // Two seconds on both: awake.
        assert!(!slept((10_000, 9_000), (12_000, 11_000)));
        // A minute asleep: the clock that counts sleep ran 60 s ahead.
        assert!(slept((10_000, 9_000), (72_000, 11_000)));
        assert!(slept((10_000, 9_000), (17_000, 11_000)));
        assert!(!slept((10_000, 9_000), (16_999, 11_000)));
        // A check that ran late (a busy machine, App Nap) moved both clocks alike.
        assert!(!slept((10_000, 9_000), (70_000, 69_000)));
    }

    #[test]
    fn reported_input_counts_no_later_than_the_os_saw_input() {
        assert_eq!(input_at(600_000, None), 600_000);
        assert_eq!(input_at(600_000, Some(Duration::ZERO)), 600_000);
        assert_eq!(input_at(600_000, Some(Duration::from_secs(300))), 300_000);
        assert_eq!(input_at(1_000, Some(Duration::from_secs(300))), 0);
    }

    #[test]
    fn idle_time_is_wall_clock_and_never_negative() {
        assert_eq!(idle(1_000, 61_000), Duration::from_secs(60));
        assert_eq!(idle(61_000, 1_000), Duration::ZERO);
    }

    #[test]
    fn migrate_rewrites_a_stored_immediate_only() {
        let dir = tempfile::tempdir().unwrap();
        ops::set_meta(dir.path(), PREF.into(), json!(-1)).unwrap();
        migrate(dir.path());
        assert_eq!(ops::get_meta(dir.path(), PREF).unwrap(), Some(json!(5)));

        ops::set_meta(dir.path(), PREF.into(), json!(30)).unwrap();
        migrate(dir.path());
        assert_eq!(ops::get_meta(dir.path(), PREF).unwrap(), Some(json!(30)));

        let empty = tempfile::tempdir().unwrap();
        migrate(empty.path());
        assert_eq!(ops::get_meta(empty.path(), PREF).unwrap(), None);
    }

    #[test]
    fn the_settings_default_to_15_minutes_and_locking_with_the_screen() {
        assert_eq!(
            LockPrefs::from_meta(None, None),
            LockPrefs {
                minutes: 15,
                screen_lock: true
            }
        );
        assert_eq!(
            LockPrefs::from_meta(Some(&json!(0)), Some(&json!(false))),
            LockPrefs {
                minutes: 0,
                screen_lock: false
            }
        );
    }

    fn meta_of(minutes: Value, screen: Value) -> impl Fn(&str) -> Option<Value> {
        move |key| match key {
            PREF => Some(minutes.clone()),
            SCREEN_PREF => Some(screen.clone()),
            _ => None,
        }
    }

    #[test]
    fn the_stored_settings_win_over_meta_json() {
        let written = RefCell::new(None::<String>);
        let prefs = load(
            meta_of(json!(0), json!(false)),
            || Ok(Some(r#"{"minutes":30,"screenLock":true}"#.into())),
            |raw| {
                *written.borrow_mut() = Some(raw.into());
                Ok(())
            },
        );
        assert_eq!(
            prefs,
            LockPrefs {
                minutes: 30,
                screen_lock: true
            }
        );
        assert_eq!(*written.borrow(), None);
    }

    #[test]
    fn with_nothing_stored_meta_json_is_taken_once_and_stored() {
        let written = RefCell::new(None::<String>);
        let prefs = load(
            meta_of(json!(60), json!(false)),
            || Ok(None),
            |raw| {
                *written.borrow_mut() = Some(raw.into());
                Ok(())
            },
        );
        let expected = LockPrefs {
            minutes: 60,
            screen_lock: false,
        };
        assert_eq!(prefs, expected);
        let stored: LockPrefs = serde_json::from_str(written.borrow().as_deref().unwrap()).unwrap();
        assert_eq!(stored, expected);
    }

    #[test]
    fn a_store_that_cannot_be_read_is_not_overwritten() {
        let written = RefCell::new(false);
        let prefs = load(
            meta_of(json!(60), json!(true)),
            || Err("locked".into()),
            |_| {
                *written.borrow_mut() = true;
                Ok(())
            },
        );
        assert_eq!(prefs.minutes, 60);
        assert!(!*written.borrow());
    }

    #[test]
    fn a_stored_copy_that_does_not_parse_is_replaced_from_meta_json() {
        let written = RefCell::new(None::<String>);
        let prefs = load(
            meta_of(json!(30), json!(true)),
            || Ok(Some("{".into())),
            |raw| {
                *written.borrow_mut() = Some(raw.into());
                Ok(())
            },
        );
        assert_eq!(prefs.minutes, 30);
        assert!(written.borrow().is_some());
    }

    #[test]
    fn a_stored_immediate_reads_as_the_shortest_timeout() {
        let prefs = load(
            meta_of(json!(15), json!(true)),
            || Ok(Some(r#"{"minutes":-1,"screenLock":true}"#.into())),
            |_| Ok(()),
        );
        assert_eq!(prefs.minutes, 5);
    }

    #[test]
    fn settings_change_one_lock_setting_at_a_time_and_nothing_else() {
        let p = LockPrefs::from_meta(None, None);
        assert_eq!(
            p.with(PREF, Some(&json!(60))),
            Some(LockPrefs { minutes: 60, ..p })
        );
        assert_eq!(
            p.with(SCREEN_PREF, Some(&json!(false))),
            Some(LockPrefs {
                screen_lock: false,
                ..p
            })
        );
        // Removed: back to the default.
        let off = LockPrefs {
            minutes: 0,
            screen_lock: false,
        };
        assert_eq!(off.with(PREF, None).map(|p| p.minutes), Some(15));
        assert_eq!(
            off.with(SCREEN_PREF, None).map(|p| p.screen_lock),
            Some(true)
        );
        assert_eq!(p.with("pref.clipboardClearSeconds", Some(&json!(5))), None);
    }

    // The only test that touches the process's copy; the store's cache is shared, hence the lock.
    #[test]
    fn a_setting_written_is_what_settings_reads_and_what_is_kept() {
        let _g = crate::pairing::test_lock();
        pref_written(PREF, Some(&json!(30)));
        pref_written(SCREEN_PREF, Some(&json!(false)));
        pref_written("pref.clipboardClearSeconds", Some(&json!(5)));
        assert_eq!(pref_value(PREF), Some(json!(30)));
        assert_eq!(pref_value(SCREEN_PREF), Some(json!(false)));
        assert_eq!(pref_value("pref.clipboardClearSeconds"), None);
        let kept = secure_store::read(PREFS_ACCOUNT).unwrap().unwrap();
        assert_eq!(
            serde_json::from_str::<LockPrefs>(&kept).unwrap(),
            LockPrefs {
                minutes: 30,
                screen_lock: false
            }
        );
        assert_eq!(
            prefs(),
            LockPrefs {
                minutes: 30,
                screen_lock: false
            }
        );
        pref_written(PREF, None);
        assert_eq!(pref_value(PREF), Some(json!(15)));
    }

    #[test]
    fn settings_read_the_copy_the_lock_runs_on() {
        let p = LockPrefs {
            minutes: 60,
            screen_lock: false,
        };
        assert_eq!(p.get(PREF), Some(json!(60)));
        assert_eq!(p.get(SCREEN_PREF), Some(json!(false)));
        assert_eq!(p.get("pref.clipboardClearSeconds"), None);
    }
}
