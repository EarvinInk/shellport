//! Light or dark: what the desktop prefers, and matching the parts of the
//! window that GTK draws (title bar, file dialogs) to the app's choice.

use crate::state::AppState;
use gtk::gio;
use gtk::glib;
use gtk::prelude::*;
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter, Manager};

const PORTAL: &str = "org.freedesktop.portal.Desktop";
const PATH: &str = "/org/freedesktop/portal/desktop";
const SETTINGS: &str = "org.freedesktop.portal.Settings";
const NAMESPACE: &str = "org.freedesktop.appearance";
const KEY: &str = "color-scheme";

/// GTK's own dark setting as the desktop left it, before we change it.
static GTK_PREFERS_DARK: OnceLock<bool> = OnceLock::new();

/// The portal's answer: 1 is dark, 2 is light, 0 or none is no preference.
fn decide(portal: Option<u32>, gtk_dark: bool) -> bool {
    match portal {
        Some(1) => true,
        Some(2) => false,
        // Desktops without the setting: go by the GTK theme.
        _ => gtk_dark,
    }
}

fn is_dark_name(theme: &str) -> bool {
    theme.to_lowercase().contains("dark")
}

/// The number inside however many variants the portal wrapped it in.
fn number(v: &glib::Variant) -> Option<u32> {
    let mut v = v.clone();
    while let Some(inner) = v.as_variant() {
        v = inner;
    }
    v.get::<u32>()
}

fn portal_scheme() -> Option<u32> {
    let bus = gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE).ok()?;
    let reply = bus
        .call_sync(
            Some(PORTAL),
            PATH,
            SETTINGS,
            "Read",
            Some(&(NAMESPACE, KEY).to_variant()),
            None,
            gio::DBusCallFlags::NONE,
            500,
            gio::Cancellable::NONE,
        )
        .ok()?;
    number(&reply.try_child_value(0)?)
}

fn gtk_dark() -> bool {
    let Some(s) = gtk::Settings::default() else {
        return true;
    };
    let prefers = *GTK_PREFERS_DARK.get_or_init(|| s.is_gtk_application_prefer_dark_theme());
    prefers || s.gtk_theme_name().is_some_and(|n| is_dark_name(&n))
}

/// Whether the desktop is set to dark. Call on the main thread.
pub fn system_dark() -> bool {
    decide(portal_scheme(), gtk_dark())
}

/// Apply the saved theme and interface size to the window. Call on the main thread.
pub fn apply(app: &AppHandle) {
    let (appearance, scale) = {
        let state = app.state::<AppState>();
        let s = state.settings.lock();
        (s.appearance.clone(), s.interface_scale)
    };
    let system = system_dark();
    let dark = match appearance.as_str() {
        "dark" => true,
        "light" => false,
        _ => system,
    };
    if let Some(s) = gtk::Settings::default() {
        s.set_gtk_application_prefer_dark_theme(dark);
    }
    if let Some(w) = app.get_webview_window("main") {
        if let Err(e) = w.set_zoom(f64::from(scale.clamp(70, 200)) / 100.0) {
            log::warn!("interface size: {e}");
        }
    }
    let _ = app.emit("system-theme", system);
}

/// Follow the desktop when it switches between light and dark.
pub fn watch(app: &AppHandle) {
    if let Some(s) = gtk::Settings::default() {
        let _ = gtk_dark(); // remember GTK's own setting first
        let app = app.clone();
        s.connect_gtk_theme_name_notify(move |_| apply(&app));
    }
    let app = app.clone();
    gio::bus_get(gio::BusType::Session, gio::Cancellable::NONE, move |conn| {
        let Ok(conn) = conn else { return };
        conn.signal_subscribe(
            Some(PORTAL),
            Some(SETTINGS),
            Some("SettingChanged"),
            Some(PATH),
            Some(NAMESPACE),
            gio::DBusSignalFlags::NONE,
            move |_, _, _, _, _, _| apply(&app),
        );
        // Listens for as long as the app runs.
        std::mem::forget(conn);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_portal_wins_over_the_gtk_theme() {
        assert!(decide(Some(1), false));
        assert!(!decide(Some(2), true));
        assert!(decide(Some(0), true));
        assert!(!decide(None, false));
        assert!(is_dark_name("Mint-Y-Dark-Aqua") && is_dark_name("Adwaita-dark"));
        assert!(!is_dark_name("Mint-Y"));
    }

    #[test]
    fn unwraps_nested_variants() {
        let twice = 1u32.to_variant().to_variant().to_variant();
        assert_eq!(number(&twice), Some(1));
        assert_eq!(number(&"x".to_variant()), None);
    }
}
