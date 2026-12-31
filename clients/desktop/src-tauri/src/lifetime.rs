//! Keeping the app alive independently of its main window.
//!
//! A launcher cannot die with the window it launches from. Tauri's default is to quit once
//! every window is destroyed, which would mean closing the vault window silently kills the
//! global hotkey and leaves no route back to the app. So the main window hides instead of
//! closing, a tray icon provides the way back, and macOS dock clicks reopen it.
//!
//! This is also the scaffolding the sync hub needs later: an always-on peer is only useful
//! if the process outlives the UI. See docs/desktop-port.md.

use tauri::{
    image::Image,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager, WebviewWindow, WebviewWindowBuilder,
};

use crate::capture_menu;
use crate::i18n;
use crate::spotlight;

pub const MAIN: &str = "main";

/// Sent to the main window as it hides; the desktop shell's `onHide` listens for it.
pub const HIDDEN_EVENT: &str = "main-hidden";

/// The tray's Quick Access item, kept so its shortcut label follows a change in Settings.
struct QuickItem(MenuItem<tauri::Wry>);

/// Show `shortcut` beside the tray's Quick Access item, or nothing when it is off.
pub fn set_quick_accelerator(app: &AppHandle, shortcut: Option<&str>) {
    if let Some(item) = app.try_state::<QuickItem>() {
        if let Err(e) = item.0.set_accelerator(shortcut) {
            log::warn!("tray shortcut label not updated: {e}");
        }
    }
}

/// Show or hide the Dock icon, following the main window.
///
/// macOS hangs this off the app's activation policy rather than off any window: `Regular`
/// means a Dock icon and a menu bar, `Accessory` means neither while still allowing windows
/// and keyboard focus. So a closed vault window leaves no Dock presence at all, and the app
/// stops appearing in Cmd+Tab, which is the shape a menu-bar-resident app is supposed to
/// have. The trade is that with no Dock icon there is nothing to click, so the tray is the
/// only route back; that is why the tray goes in first.
pub fn set_dock_visible(app: &AppHandle, visible: bool) {
    #[cfg(target_os = "macos")]
    {
        use tauri::ActivationPolicy;
        let policy = if visible {
            ActivationPolicy::Regular
        } else {
            ActivationPolicy::Accessory
        };
        if let Err(e) = app.set_activation_policy(policy) {
            log::warn!("could not change activation policy: {e}");
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        // Windows and Linux have no equivalent: taskbar presence is per-window, and the main
        // window's entry goes with it when it hides.
        let _ = (app, visible);
    }
}

/// Whether closing the vault window destroys it rather than hiding it.
///
/// Wayland only, and it is a choice between two broken things rather than a preference. Unmapping
/// a surface there costs the close button: after `hide()` and `show()` the titlebar X does nothing
/// and emits no `CloseRequested` at all, while dragging the same titlebar still works, because
/// KWin draws the decoration and performs the drag itself. Minimising instead of hiding kept the
/// button alive but was not a close: `skip_taskbar` is the EWMH `_NET_WM_STATE_SKIP_TASKBAR` hint
/// (tao hands it to `gtk_window_set_skip_taskbar_hint`), Wayland has no request it could map onto,
/// and GTK's Wayland backend silently does nothing, so the "hidden" window sat in the taskbar and
/// in GNOME's Dock looking merely minimised.
///
/// Destroying has neither problem. There is no surface to come back wrong, because the way back
/// builds a new window, and a window that no longer exists is in nobody's taskbar. See
/// `rebuild_main` for what that costs.
pub fn close_destroys() -> bool {
    wayland()
}

/// Make the vault window go away without taking the process with it.
///
/// Hiding where hiding works, destroying on Wayland (see `close_destroys`). The Dock icon goes
/// either way, and after the window rather than before: dropping to Accessory while it is still on
/// screen makes macOS reshuffle focus underneath it.
pub fn hide_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN) {
        crate::window_bounds::save(&window);
        if close_destroys() {
            let _ = window.destroy();
        } else {
            // A hidden page keeps its state, so it masks any password it is showing before it
            // comes back.
            let _ = window.emit_to(MAIN, HIDDEN_EVENT, ());
            let _ = window.hide();
        }
    }
    set_dock_visible(app, false);
}

/// Bring the vault window back, from the tray or a dock click, building it again if a close
/// destroyed it. Un-minimises too: hidden and minimised are different states and the user means
/// the same thing by both.
pub fn show_main(app: &AppHandle) {
    // Before showing, so the window arrives with a Dock icon already in place rather than
    // one that pops in a frame later.
    set_dock_visible(app, true);
    let window = match app.get_webview_window(MAIN) {
        Some(window) => window,
        None => match build_main(app) {
            Ok(window) => window,
            // Nothing else can bring the UI back, so this is the one failure worth shouting
            // about: the tray still works, and every item on it would appear to do nothing.
            Err(e) => return log::error!("could not rebuild the vault window: {e}"),
        },
    };
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

/// Build the vault window, at launch and again after a close destroyed it.
///
/// From the `tauri.conf.json` entry (`create: false`, so this is the only place it is built), not
/// from a second description here, so a reopen cannot drift from a launch. Built at the bounds it
/// was left at (see `window_bounds`) rather than moved there after, which would show.
///
/// On a reopen, the cost is a webview that starts from nothing: the router is back at the vault
/// list and anything half-typed is gone. The vault does *not* relock, because the VEK lives in this
/// process and not in the webview, which is the same property that makes the spotlight panel
/// possible.
pub fn build_main(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let mut config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == MAIN)
        .cloned()
        .ok_or(tauri::Error::WebviewNotFound)?;
    crate::window_bounds::apply(app, &mut config);
    let window = WebviewWindowBuilder::from_config(app, &config)?.build()?;
    // The config protects it; the setting may say otherwise.
    crate::screen_capture::apply(app);
    Ok(window)
}

/// Whether this is a Wayland session, which is the only place a close cannot simply hide.
pub(crate) fn wayland() -> bool {
    cfg!(target_os = "linux") && std::env::var_os("WAYLAND_DISPLAY").is_some()
}

/// The menu bar icon and its menu, which is the only visible affordance that the app is
/// still running once the main window is closed.
pub fn install_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", i18n::t("tray.open"), true, None::<&str>)?;
    let quick = MenuItem::with_id(
        app,
        "quick",
        i18n::t("tray.quick"),
        true,
        spotlight::configured(app).as_deref(),
    )?;
    app.manage(QuickItem(quick.clone()));
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", i18n::t("tray.quit"), true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quick, &separator, &quit])?;
    // Between the separator and Quit.
    capture_menu::install(app, &menu, 3);

    let mut builder = TrayIconBuilder::with_id("main")
        // The product name, so nothing to translate; the items are i18n::t.
        .tooltip(i18n::APP_NAME)
        .menu(&menu)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main(app),
            "quick" => spotlight::toggle(app),
            // The only route that actually exits, now that closing the window does not.
            "quit" => app.exit(0),
            id => capture_menu::on_event(app, id),
        });

    // A template image: macOS ignores the colour and renders the alpha, so the icon inverts
    // itself against a light or dark menu bar. Shipping the app icon here would put a black
    // rounded square up there that disappears in dark mode. See scripts/make-macos-icon.mjs.
    //
    // Nobody does that inverting for us anywhere else. Ayatana draws the pixels it is given, and
    // the pixels are pure black, so on a dark Plasma panel the icon is a black smudge. Off macOS
    // the shape is therefore drawn in whichever of the two variants the theme, or on Linux the
    // Tray icon setting, calls for, and `set_tray_theme` swaps it when the theme changes.
    #[cfg(windows)]
    let white = taskbar_dark();
    #[cfg(target_os = "linux")]
    let white = crate::tray_icon::white(app);
    #[cfg(target_os = "macos")]
    let white = false;
    match Image::from_bytes(tray_icon_bytes(white)) {
        Ok(icon) => {
            // A template image on macOS; drawn as it is everywhere else.
            builder = builder.icon_templated(icon);
            #[cfg(not(target_os = "macos"))]
            {
                *tray_applied() = Some(white);
            }
        }
        // Better a tray with the default icon than no tray at all: without one there is no
        // way back to a closed window.
        Err(e) => log::warn!("tray icon unavailable, falling back: {e}"),
    }

    builder.build(app)?;
    #[cfg(windows)]
    watch_taskbar(app.clone());
    Ok(())
}

/// Where Windows keeps the taskbar's light or dark setting.
#[cfg(windows)]
const PERSONALIZE: &str = r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize";

/// Whether the Windows taskbar is dark.
///
/// Windows colours the taskbar from its own setting, separate from the apps' one and from
/// Bramble's, so a white icon for a dark Bramble sat almost invisible on a light taskbar. A
/// Windows too old to have the value has a dark taskbar.
#[cfg(windows)]
fn taskbar_dark() -> bool {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(PERSONALIZE)
        .and_then(|key| key.get_value::<u32, _>("SystemUsesLightTheme"))
        .map_or(true, |light| light == 0)
}

/// Repaint the tray whenever the taskbar's setting changes, waiting on the registry rather than
/// polling it.
#[cfg(windows)]
fn watch_taskbar(app: AppHandle) {
    use windows::Win32::System::Registry::{
        RegNotifyChangeKeyValue, HKEY, REG_NOTIFY_CHANGE_LAST_SET,
    };
    use winreg::{
        enums::{HKEY_CURRENT_USER, KEY_NOTIFY, KEY_READ},
        RegKey,
    };

    let spawned = std::thread::Builder::new()
        .name("tray-taskbar-theme".into())
        .spawn(move || {
            let key = match RegKey::predef(HKEY_CURRENT_USER)
                .open_subkey_with_flags(PERSONALIZE, KEY_NOTIFY | KEY_READ)
            {
                Ok(key) => key,
                Err(e) => {
                    log::warn!("taskbar theme not watched: {e}");
                    return;
                }
            };
            loop {
                // Blocks until a value under the key is written. Each wait is armed again before
                // the value is read, so a change made while repainting is not missed.
                let status = unsafe {
                    RegNotifyChangeKeyValue(
                        HKEY(key.raw_handle()),
                        false,
                        REG_NOTIFY_CHANGE_LAST_SET,
                        None,
                        false,
                    )
                };
                if status.is_err() {
                    log::warn!("taskbar theme no longer watched: {status:?}");
                    return;
                }
                set_tray_theme(&app, taskbar_dark());
            }
        });
    if let Err(e) = spawned {
        log::warn!("taskbar theme not watched: {e}");
    }
}

/// Whether the icon on the tray is the white one, once one is.
#[cfg(not(target_os = "macos"))]
fn tray_applied() -> std::sync::MutexGuard<'static, Option<bool>> {
    static APPLIED: std::sync::Mutex<Option<bool>> = std::sync::Mutex::new(None);
    APPLIED
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The same artwork in two colours: black for a light panel, white for a dark one. `tray-light`
/// is generated from `tray.png` by whitening the RGB and keeping the alpha, since the shape lives
/// entirely in the alpha channel.
fn tray_icon_bytes(white: bool) -> &'static [u8] {
    if white {
        include_bytes!("../icons/tray-light.png")
    } else {
        include_bytes!("../icons/tray.png")
    }
}

/// Repaint the tray for a light or dark surround.
///
/// Driven from the webview rather than read from the desktop, because the app already resolves
/// this: it follows the OS through `prefers-color-scheme` when the user's theme is "system", and
/// follows the user when they have picked one. Reading the desktop directly would need a portal
/// round trip and would then disagree with the app whenever those two differ.
///
/// A no-op on macOS, which does its own inverting from the template and would only be made worse
/// by being told what to do. On Windows the taskbar's own setting decides, whatever the app says
/// (see `taskbar_dark`), and on Linux a colour chosen in Settings does (see `tray_icon`).
#[cfg_attr(any(target_os = "macos", windows), allow(unused_variables))]
pub fn set_tray_theme(app: &AppHandle, dark_theme: bool) {
    #[cfg(windows)]
    paint_tray(app, taskbar_dark());
    #[cfg(target_os = "linux")]
    paint_tray(app, crate::tray_icon::white_for_theme(app, dark_theme));
}

/// Draw the white icon or the black one, if it isn't the one there.
#[cfg(not(target_os = "macos"))]
pub fn paint_tray(app: &AppHandle, white: bool) {
    // Repainting is not free on Linux. Under libayatana the icon cannot be handed over as
    // bytes, so the tray crate writes a temporary PNG and points GTK at a new icon theme
    // search path, and GTK rescans. Doing that on every call, when the frontend re-reports a
    // theme that has not changed, is how a tray icon starts costing frames.
    let mut applied = tray_applied();
    if *applied == Some(white) {
        return;
    }

    let Some(tray) = app.tray_by_id("main") else {
        return;
    };
    let started = std::time::Instant::now();
    match Image::from_bytes(tray_icon_bytes(white)) {
        Ok(icon) => {
            if let Err(e) = tray.set_icon(Some(icon)) {
                log::warn!("could not repaint the tray icon: {e}");
                return;
            }
            *applied = Some(white);
            // Timed because a stutter here is invisible in a profile taken anywhere else:
            // the work happens in the panel, not in this process.
            log::info!(
                "tray icon -> {} in {}ms",
                if white { "light" } else { "dark" },
                started.elapsed().as_millis()
            );
        }
        Err(e) => log::warn!("tray icon variant unavailable: {e}"),
    }
}
