//! Protecting what's unlocked: when the vault locks by itself, who can read
//! the app's memory, and where its window may go.

use crate::state::AppState;
use gtk::gio;
use gtk::glib;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// Time since boot, including sleep. `Instant` stands still while a laptop is
/// suspended, so a vault left open would still be open the next morning.
#[derive(Clone, Copy, Debug, PartialEq, PartialOrd)]
pub struct Uptime(Duration);

impl Uptime {
    pub fn now() -> Self {
        let mut t = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        // SAFETY: `t` is valid; CLOCK_BOOTTIME exists since Linux 2.6.39.
        unsafe { libc::clock_gettime(libc::CLOCK_BOOTTIME, &mut t) };
        Uptime(Duration::new(t.tv_sec as u64, t.tv_nsec as u32))
    }
    pub fn elapsed(&self) -> Duration {
        Self::now().0.saturating_sub(self.0)
    }
}

/// Keep other programs of this user from reading our memory (the vault's key
/// is in it), and keep it out of crash dumps. Programs we start aren't affected.
pub fn protect_memory() {
    // SAFETY: a plain flag on this process.
    if unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) } != 0 {
        log::warn!("memory protection: {}", std::io::Error::last_os_error());
    }
}

/// After the vault locked: forget borrowed unlocks and tell the window.
pub fn locked(app: &AppHandle) {
    app.state::<AppState>().source_unlocks.lock().clear();
    let _ = app.emit("vault-locked", ());
}

fn lock_now(app: &AppHandle, why: &str) {
    let state = app.state::<AppState>();
    if !state.settings.lock().lock_with_screen {
        return;
    }
    let was_open = {
        let mut v = state.vault.lock();
        let open = v.is_unlocked();
        v.lock();
        open
    };
    // Also without a vault: a password manager may be unlocked.
    let borrowed = !state.source_unlocks.lock().is_empty();
    if was_open || borrowed {
        log::info!("vault locked: {why}");
        locked(app);
    }
}

/// Lock when the desktop says the screen locked or the computer goes to sleep.
/// Call on the main thread. Without a session bus nothing happens.
pub fn watch_session(app: &AppHandle) {
    // (bus, interface, signal, why); each carries one boolean, "now on".
    const SIGNALS: &[(gio::BusType, &str, &str, &str)] = &[
        (
            gio::BusType::Session,
            "org.freedesktop.ScreenSaver",
            "ActiveChanged",
            "screen locked",
        ),
        (
            gio::BusType::Session,
            "org.gnome.ScreenSaver",
            "ActiveChanged",
            "screen locked",
        ),
        (
            gio::BusType::Session,
            "org.cinnamon.ScreenSaver",
            "ActiveChanged",
            "screen locked",
        ),
        (
            gio::BusType::Session,
            "org.mate.ScreenSaver",
            "ActiveChanged",
            "screen locked",
        ),
        (
            gio::BusType::System,
            "org.freedesktop.login1.Manager",
            "PrepareForSleep",
            "going to sleep",
        ),
    ];
    for bus in [gio::BusType::Session, gio::BusType::System] {
        let app = app.clone();
        gio::bus_get(bus, gio::Cancellable::NONE, move |conn| {
            let conn = match conn {
                Ok(c) => c,
                Err(e) => return log::warn!("screen lock watch: {e}"),
            };
            for &(_, interface, signal, why) in SIGNALS.iter().filter(|s| s.0 == bus) {
                let app = app.clone();
                conn.signal_subscribe(
                    None,
                    Some(interface),
                    Some(signal),
                    None,
                    None,
                    gio::DBusSignalFlags::NONE,
                    move |_, _, _, _, _, args: &glib::Variant| {
                        if args.try_child_value(0).and_then(|v| v.get::<bool>()) == Some(true) {
                            lock_now(&app, why);
                        }
                    },
                );
            }
            // Listens for as long as the app runs.
            std::mem::forget(conn);
        });
    }
}

/// The window shows Shellport and nothing else: a link or a dropped file must
/// never replace it with another page, which would run with its privileges.
pub fn stay_on_page() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("stay-on-page")
        .on_navigation(|w, url| {
            let ok = allowed(url, w.config().build.dev_url.as_ref());
            if !ok {
                log::warn!(
                    "blocked navigation to {}",
                    url.host_str().unwrap_or(url.scheme())
                );
            }
            ok
        })
        .build()
}

fn allowed(url: &tauri::Url, dev: Option<&tauri::Url>) -> bool {
    let ours = (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
        || url.as_str() == "about:blank";
    // The dev server counts only in development builds.
    ours || (tauri::is_dev() && dev.is_some_and(|d| d.origin() == url.origin()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_our_page_is_allowed() {
        let ok = |s: &str| allowed(&s.parse().unwrap(), None);
        assert!(ok("tauri://localhost/index.html"));
        for bad in [
            "https://example.com/",
            "http://localhost:1420/",
            "file:///etc/passwd",
            "tauri://evil/",
            "data:text/html,x",
        ] {
            assert!(!ok(bad), "{bad}");
        }
    }

    #[test]
    fn uptime_counts_sleep() {
        let boot = std::fs::read_to_string("/proc/uptime").unwrap();
        let secs: f64 = boot.split(' ').next().unwrap().parse().unwrap();
        assert!((Uptime::now().0.as_secs_f64() - secs).abs() < 2.0);
        assert!(Uptime::now().elapsed() < Duration::from_secs(1));
    }
}
