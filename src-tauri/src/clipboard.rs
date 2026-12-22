//! Copying secrets: straight from the vault to the clipboard (they never pass
//! through the window's page), and wiped after 30 seconds if still there.

use gtk::gdk;
use tauri::AppHandle;
use zeroize::Zeroizing;

pub const WIPE_AFTER_SECS: u32 = 30;

pub fn copy_secret(app: &AppHandle, value: Zeroizing<String>) -> anyhow::Result<()> {
    app.run_on_main_thread(move || put(&gdk::SELECTION_CLIPBOARD, value, WIPE_AFTER_SECS))?;
    Ok(())
}

/// Call on the GTK thread.
fn put(selection: &gdk::Atom, value: Zeroizing<String>, wipe_after: u32) {
    let c = gtk::Clipboard::get(selection);
    c.set_text(&value);
    gtk::glib::timeout_add_seconds_local_once(wipe_after, move || {
        // Only if it's still ours: never wipe something copied since.
        c.request_text(move |c, now| {
            if now == Some(value.as_str()) {
                c.set_text("");
                c.clear();
            }
        });
    });
}

#[cfg(test)]
pub mod live {
    use super::*;

    /// Uses private selections, so the real clipboard isn't touched.
    pub fn wipes_only_its_own_text() {
        let [a, b] = ["_SHELLPORT_TEST_A", "_SHELLPORT_TEST_B"].map(gdk::Atom::intern);
        for s in [&a, &b] {
            put(s, Zeroizing::new("secret".into()), 1);
        }
        let get = |s| gtk::Clipboard::get(s).wait_for_text().map(String::from);
        assert_eq!(get(&a).as_deref(), Some("secret"));
        gtk::Clipboard::get(&b).set_text("copied later");
        let end = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while std::time::Instant::now() < end {
            gtk::main_iteration_do(false);
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert_eq!(get(&a).unwrap_or_default(), "");
        assert_eq!(get(&b).as_deref(), Some("copied later"));
        println!("ok: copied secrets are wiped, later copies are not");
    }
}
