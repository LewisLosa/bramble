//! The OS text size, which Settings' Text size follows under "System"; see
//! docs/display-accessibility.md. Windows has one (Accessibility, Text size: 100% to 225%), and so
//! does GNOME (Large Text, the `text-scaling-factor` setting), read through the desktop portal
//! once at setup. Nothing on macOS reaches an app, so it is always 1 there. The page asks once
//! with the command, then listens for the event.

use serde::Serialize;
use tauri::{AppHandle, Emitter};

const EVENT: &str = "display-settings";

#[derive(Serialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub struct DisplaySettings {
    text_scale: f64,
}

impl DisplaySettings {
    fn new(text_scale: f64) -> Self {
        // A broken or missing value reads as the default size, never as no text.
        let text_scale = if text_scale.is_finite() && text_scale > 0.0 {
            text_scale
        } else {
            1.0
        };
        Self { text_scale }
    }
}

#[tauri::command]
pub fn display_settings() -> DisplaySettings {
    DisplaySettings::new(platform::text_scale())
}

/// Settings' Text size when it is a step, for the macOS AutoFill sheet, which draws itself and reads
/// it from the shared container; `None` for System. Nothing else on the desktop draws outside the
/// webview, so elsewhere there is nothing to tell.
#[tauri::command]
pub fn display_share_text_size(scale: Option<f64>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if let Some(dir) = crate::autofill_provider::group_dir() {
        return write_text_size(&dir, scale);
    }
    let _ = scale;
    Ok(())
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn write_text_size(dir: &std::path::Path, scale: Option<f64>) -> Result<(), String> {
    let path = dir.join("display.json");
    match scale {
        Some(scale) => {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
            std::fs::write(&path, serde_json::json!({ "textScale": scale }).to_string())
                .map_err(|e| e.to_string())
        }
        None => match std::fs::remove_file(&path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        },
    }
}

/// Tell every window when the OS text size changes. Once, at setup.
pub fn watch(app: &AppHandle) {
    let app = app.clone();
    platform::watch(move |scale| {
        let _ = app.emit(EVENT, DisplaySettings::new(scale));
    });
}

#[cfg(windows)]
mod platform {
    use windows::{
        core::{IInspectable, Ref},
        Foundation::TypedEventHandler,
        UI::ViewManagement::UISettings,
    };

    pub fn text_scale() -> f64 {
        UISettings::new()
            .and_then(|settings| settings.TextScaleFactor())
            .unwrap_or(1.0)
    }

    pub fn watch(report: impl Fn(f64) + Send + Sync + 'static) {
        let Ok(settings) = UISettings::new() else {
            return;
        };
        let handler =
            TypedEventHandler::new(move |sender: Ref<UISettings>, _: Ref<IInspectable>| {
                if let Some(settings) = sender.as_ref() {
                    report(settings.TextScaleFactor()?);
                }
                Ok(())
            });
        // The event lives as long as the object it was added to, which is the app's lifetime.
        if settings.TextScaleFactorChanged(&handler).is_ok() {
            std::mem::forget(settings);
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use std::sync::atomic::{AtomicU64, Ordering};

    use gio::{
        glib::{error::ErrorDomain, Error, Quark, Variant, VariantTy},
        prelude::*,
        BusType, Cancellable, DBusCallFlags, DBusConnection, DBusSignalFlags,
    };

    const PORTAL: &str = "org.freedesktop.portal.Desktop";
    const PATH: &str = "/org/freedesktop/portal/desktop";
    const SETTINGS: &str = "org.freedesktop.portal.Settings";
    const NAMESPACE: &str = "org.gnome.desktop.interface";
    const KEY: &str = "text-scaling-factor";

    /// Bits of the last value read; zero (never read) is the default size.
    static SCALE: AtomicU64 = AtomicU64::new(0);

    /// The older `Read` wraps the value in a second variant.
    pub(super) fn number(value: &Variant) -> Option<f64> {
        if value.is_type(VariantTy::VARIANT) {
            value.as_variant().and_then(|inner| number(&inner))
        } else {
            value.get::<f64>()
        }
    }

    pub(super) fn read(bus: &DBusConnection) -> Option<f64> {
        read_with(|method| {
            bus.call_sync(
                Some(PORTAL),
                PATH,
                SETTINGS,
                method,
                Some(&(NAMESPACE, KEY).to_variant()),
                Some(VariantTy::new("(v)").unwrap()),
                DBusCallFlags::NONE,
                // Runs during setup: a portal that does not answer must not hold the window.
                1000,
                Cancellable::NONE,
            )
        })
    }

    pub(super) fn read_with(
        mut call: impl FnMut(&'static str) -> Result<Variant, Error>,
    ) -> Option<f64> {
        let reply = match call("ReadOne") {
            Err(e) if e.matches(UnknownMethod) => call("Read"),
            reply => reply,
        }
        .ok()?;
        number(&reply.try_child_value(0)?)
    }

    /// The domain GDBus maps `org.freedesktop.DBus.Error.UnknownMethod` into; gio 0.18 binds none.
    #[derive(Clone, Copy)]
    pub(super) struct UnknownMethod;

    impl ErrorDomain for UnknownMethod {
        fn domain() -> Quark {
            Quark::from_str("g-dbus-error-quark")
        }

        fn code(self) -> i32 {
            gio::ffi::G_DBUS_ERROR_UNKNOWN_METHOD
        }

        fn from(code: i32) -> Option<Self> {
            (code == Self.code()).then_some(Self)
        }
    }

    pub fn text_scale() -> f64 {
        f64::from_bits(SCALE.load(Ordering::Relaxed))
    }

    /// On gio's shared bus, GTK's file-picker connection: a non-dumpable app gets portal answers
    /// only on connections that called before (docs/vek-residency-hardening.md, item 3).
    pub fn watch(report: impl Fn(f64) + Send + Sync + 'static) {
        let Ok(bus) = gio::bus_get_sync(BusType::Session, Cancellable::NONE) else {
            return;
        };
        if let Some(scale) = read(&bus) {
            SCALE.store(scale.to_bits(), Ordering::Relaxed);
        }
        let _ = bus.signal_subscribe(
            Some(PORTAL),
            Some(SETTINGS),
            Some("SettingChanged"),
            Some(PATH),
            Some(NAMESPACE),
            DBusSignalFlags::NONE,
            move |_, _, _, _, _, body| {
                let key = body.try_child_value(1).and_then(|k| k.get::<String>());
                if key.as_deref() != Some(KEY) {
                    return;
                }
                if let Some(scale) = body.try_child_value(2).as_ref().and_then(number) {
                    SCALE.store(scale.to_bits(), Ordering::Relaxed);
                    report(scale);
                }
            },
        );
    }
}

#[cfg(not(any(windows, target_os = "linux")))]
mod platform {
    pub fn text_scale() -> f64 {
        1.0
    }

    pub fn watch(_report: impl Fn(f64) + Send + Sync + 'static) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unusable_scale_is_the_default_size() {
        for bad in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            assert_eq!(DisplaySettings::new(bad).text_scale, 1.0);
        }
        assert_eq!(DisplaySettings::new(1.5).text_scale, 1.5);
    }

    #[test]
    fn a_chosen_size_is_left_for_the_autofill_sheet_and_system_removes_it() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("display.json");
        write_text_size(dir.path(), Some(2.5)).unwrap();
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            r#"{"textScale":2.5}"#
        );
        write_text_size(dir.path(), None).unwrap();
        assert!(!file.exists());
        // Already System: nothing to remove, and nothing wrong.
        write_text_size(dir.path(), None).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn falls_back_to_read_only_when_read_one_is_unknown() {
        use gio::{
            glib::{self, ToVariant},
            IOErrorEnum,
        };
        use platform::UnknownMethod;
        use std::cell::RefCell;
        let run = |read_one: glib::Error| {
            let asked = RefCell::new(vec![]);
            let mut first = Some(read_one);
            let scale = platform::read_with(|method| {
                asked.borrow_mut().push(method);
                match first.take() {
                    Some(e) => Err(e),
                    None => Ok((1.5.to_variant(),).to_variant()),
                }
            });
            (asked.into_inner(), scale)
        };
        let unknown = glib::Error::new(UnknownMethod, "no ReadOne");
        assert_eq!(run(unknown), (vec!["ReadOne", "Read"], Some(1.5)));
        let slow = glib::Error::new(IOErrorEnum::TimedOut, "slow portal");
        assert_eq!(run(slow), (vec!["ReadOne"], None));
    }

    /// Desk test: the session's portal reports a missing method in the domain the fallback checks.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore]
    fn the_portal_names_a_missing_method_unknown() {
        use gio::{glib::VariantTy, BusType, Cancellable, DBusCallFlags};
        let bus = gio::bus_get_sync(BusType::Session, Cancellable::NONE).unwrap();
        let err = bus
            .call_sync(
                Some("org.freedesktop.portal.Desktop"),
                "/org/freedesktop/portal/desktop",
                "org.freedesktop.portal.Settings",
                "ReadNothing",
                None,
                Some(VariantTy::new("(v)").unwrap()),
                DBusCallFlags::NONE,
                1000,
                Cancellable::NONE,
            )
            .unwrap_err();
        assert!(err.matches(platform::UnknownMethod), "{err}");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn reads_the_scale_from_both_portal_reply_shapes() {
        use gio::glib::{ToVariant, Variant};
        let plain = 1.25.to_variant();
        assert_eq!(platform::number(&plain), Some(1.25));
        assert_eq!(platform::number(&Variant::from_variant(&plain)), Some(1.25));
        assert_eq!(platform::number(&"1.25".to_variant()), None);
    }

    /// Desk test: once non-dumpable, the portal still answers gio's shared bus and refuses a new one.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore]
    fn the_portal_still_answers_the_shared_bus_once_non_dumpable() {
        use gio::{BusType, Cancellable, DBusConnection, DBusConnectionFlags};
        use rustix::process::{set_dumpable_behavior, DumpableBehavior};
        let private = || {
            let address =
                gio::dbus_address_get_for_bus_sync(BusType::Session, Cancellable::NONE).unwrap();
            DBusConnection::for_address_sync(
                &address,
                DBusConnectionFlags::AUTHENTICATION_CLIENT
                    | DBusConnectionFlags::MESSAGE_BUS_CONNECTION,
                None,
                Cancellable::NONE,
            )
            .unwrap()
        };
        let bus = gio::bus_get_sync(BusType::Session, Cancellable::NONE).unwrap();
        let before = platform::read(&bus).expect("portal read before the switch");
        assert_eq!(platform::read(&private()), Some(before));
        set_dumpable_behavior(DumpableBehavior::NotDumpable).unwrap();
        assert_eq!(platform::read(&bus), Some(before));
        let shared = gio::bus_get_sync(BusType::Session, Cancellable::NONE).unwrap();
        assert_eq!(platform::read(&shared), Some(before));
        assert_eq!(platform::read(&private()), None);
    }

    #[test]
    fn serializes_as_the_page_reads_it() {
        let json = serde_json::to_string(&DisplaySettings::new(2.25)).unwrap();
        assert_eq!(json, r#"{"textScale":2.25}"#);
    }
}
