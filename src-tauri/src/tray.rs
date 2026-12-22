//! A tray icon to start and stop saved port forwards. Shown only when there
//! are saved forwards (and it isn't turned off in Settings).

use crate::ssh::tunnels;
use crate::state::AppState;
use crate::store::hosts::{ForwardKind, PortForward};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager};

const ID: &str = "tunnels";
/// Longer menus are unusable; the Tunnels view has them all.
const MAX_ITEMS: usize = 30;

/// The tray library is loaded at run time and panics when it's missing.
fn supported() -> bool {
    static OK: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *OK.get_or_init(|| {
        [c"libayatana-appindicator3.so.1", c"libappindicator3.so.1"]
            .iter()
            // SAFETY: a valid C string; the handle is deliberately kept open.
            .any(|n| unsafe { !libc::dlopen(n.as_ptr(), libc::RTLD_LAZY).is_null() })
    })
}

fn label(host: &str, f: &PortForward, private: bool) -> String {
    if private {
        return format!("{host}: port {}", f.local_port);
    }
    match f.kind {
        ForwardKind::Local => format!(
            "{host}: {} → {}:{}",
            f.local_port, f.remote_host, f.remote_port
        ),
        ForwardKind::Remote => format!(
            "{host}: server {}:{} → {}",
            f.remote_host, f.remote_port, f.local_port
        ),
        ForwardKind::Dynamic => format!("{host}: SOCKS5 on {}", f.local_port),
    }
}

/// Bring the tray in line with the saved and running forwards, soon.
///
/// Never from inside the caller: on the main thread `run_on_main_thread` runs
/// its closure at once, and `rebuild` would wait forever for a lock that the
/// caller (such as `host_save`) still holds.
pub fn refresh(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let a = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Err(e) = rebuild(&a) {
                log::warn!("tray: {e}");
            }
        });
    });
}

fn rebuild(app: &AppHandle) -> tauri::Result<()> {
    let state = app.state::<AppState>();
    let hosts = state.hosts.lock().list();
    let private = state.settings.lock().streamer_mode;
    let wanted = state.settings.lock().tray_icon
        && hosts.iter().any(|h| !h.forwards.is_empty())
        && supported();
    if !wanted {
        app.remove_tray_by_id(ID);
        return Ok(());
    }
    let menu = Menu::new(app)?;
    menu.append(&MenuItem::with_id(
        app,
        "show",
        "Open Shellport",
        true,
        None::<&str>,
    )?)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    let all = hosts
        .iter()
        .flat_map(|h| h.forwards.iter().map(move |f| (h, f)));
    for (h, f) in all.take(MAX_ITEMS) {
        let id = tunnels::forward_task_id(&h.id, &f.id);
        let on = tunnels::forward_active(&state, &h.id, &f.id);
        menu.append(&CheckMenuItem::with_id(
            app,
            id,
            label(&h.name, f, private),
            true,
            on,
            None::<&str>,
        )?)?;
    }
    if let Some(t) = app.tray_by_id(ID) {
        return t.set_menu(Some(menu));
    }
    let mut b = TrayIconBuilder::with_id(ID)
        .menu(&menu)
        .tooltip("Shellport tunnels")
        .on_menu_event(|app, e| clicked(app, e.id().as_ref()));
    if let Some(i) = app.default_window_icon() {
        b = b.icon(i.clone());
    }
    b.build(app)?;
    Ok(())
}

fn show(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn clicked(app: &AppHandle, id: &str) {
    if id == "show" {
        return show(app);
    }
    let mut parts = id.splitn(3, ':').skip(1);
    let (Some(host), Some(fwd)) = (parts.next(), parts.next()) else {
        return;
    };
    let state = app.state::<AppState>();
    if tunnels::forward_active(&state, host, fwd) {
        tunnels::stop(app, id);
        return;
    }
    let Ok(h) = state.hosts.lock().get(host) else {
        return;
    };
    let Some(f) = h.forwards.into_iter().find(|f| f.id == fwd) else {
        return;
    };
    let (app, host) = (app.clone(), h.id);
    tauri::async_runtime::spawn(async move {
        if let Err(e) = tunnels::start_forward(app.clone(), host, f).await {
            // The reason (or an unlock prompt) is shown in the window.
            show(&app);
            let _ = app.emit("app-error", format!("{e:#}"));
        }
        // Also undoes the check mark GTK set by itself when starting failed.
        refresh(&app);
    });
}
