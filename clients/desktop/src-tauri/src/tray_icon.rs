//! Which of the two tray icons Linux gets (#404). Automatic goes by Bramble's theme, which is wrong
//! where the panel has a colour of its own: GNOME's top bar is dark under a light theme too.

use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::AppHandle;

use crate::{
    lifetime,
    storage::{self, ops},
};

/// The colour chosen in Settings, on this device only.
const PREF: &str = "pref.trayIcon";

/// Bramble's theme when a window last reported it. A launch with no window, which on Wayland is
/// every autostart since hiding destroys the webview, goes by it (#335).
const DARK_PREF: &str = "tray.dark";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TrayIcon {
    #[default]
    Auto,
    White,
    Black,
}

impl TrayIcon {
    fn is_white(self, dark_theme: bool) -> bool {
        match self {
            Self::Auto => dark_theme,
            Self::White => true,
            Self::Black => false,
        }
    }
}

fn chosen(root: &Path) -> TrayIcon {
    ops::get_meta(root, PREF)
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default()
}

fn stored_dark(root: &Path) -> bool {
    ops::get_meta(root, DARK_PREF)
        .ok()
        .flatten()
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

fn white_at(root: &Path) -> bool {
    chosen(root).is_white(stored_dark(root))
}

/// Whether to draw the white icon before any window has reported its theme.
pub fn white(app: &AppHandle) -> bool {
    storage::data_dir(app).is_ok_and(|root| white_at(&root))
}

/// Whether to draw the white icon now that Bramble's theme is `dark`. The theme is kept even under
/// a chosen colour, so going back to automatic is right at once.
pub fn white_for_theme(app: &AppHandle, dark: bool) -> bool {
    storage::data_dir(app).map_or(dark, |root| report(&root, dark))
}

fn report(root: &Path, dark: bool) -> bool {
    if stored_dark(root) != dark {
        if let Err(e) = ops::set_meta(root, DARK_PREF.into(), dark.into()) {
            log::warn!("tray theme not remembered: {e}");
        }
    }
    chosen(root).is_white(dark)
}

#[tauri::command]
pub fn tray_icon(app: AppHandle) -> TrayIcon {
    storage::data_dir(&app).map_or_else(|_| TrayIcon::default(), |root| chosen(&root))
}

#[tauri::command]
pub fn tray_set_icon(app: AppHandle, icon: TrayIcon) -> Result<(), String> {
    let root = storage::data_dir(&app).map_err(|e| e.to_string())?;
    ops::set_meta(&root, PREF.into(), json!(icon)).map_err(|e| e.to_string())?;
    lifetime::paint_tray(&app, white_at(&root));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set(root: &Path, key: &str, value: serde_json::Value) {
        ops::set_meta(root, key.into(), value).unwrap();
    }

    #[test]
    fn automatic_starts_in_the_theme_last_reported() {
        let root = tempfile::tempdir().unwrap();
        assert!(!white_at(root.path()));
        set(root.path(), DARK_PREF, json!(true));
        assert!(white_at(root.path()));
        set(root.path(), DARK_PREF, json!(false));
        assert!(!white_at(root.path()));
    }

    #[test]
    fn a_chosen_colour_holds_whatever_the_theme() {
        let root = tempfile::tempdir().unwrap();
        for (icon, white) in [(TrayIcon::White, true), (TrayIcon::Black, false)] {
            set(root.path(), PREF, json!(icon));
            for dark in [false, true] {
                assert_eq!(report(root.path(), dark), white);
                assert_eq!(white_at(root.path()), white);
            }
        }
    }

    #[test]
    fn going_back_to_automatic_uses_the_theme_reported_meanwhile() {
        let root = tempfile::tempdir().unwrap();
        assert!(!report(root.path(), false));
        set(root.path(), PREF, json!(TrayIcon::Black));
        report(root.path(), true);
        set(root.path(), PREF, json!(TrayIcon::Auto));
        assert!(white_at(root.path()));
    }

    #[test]
    fn a_colour_it_does_not_know_counts_as_automatic() {
        let root = tempfile::tempdir().unwrap();
        set(root.path(), DARK_PREF, json!(true));
        for value in [json!("green"), json!(7), json!(null)] {
            set(root.path(), PREF, value);
            assert_eq!(chosen(root.path()), TrayIcon::Auto);
            assert!(white_at(root.path()));
        }
    }
}
