//! Test hook (PL.6): lets a test drive the running app. Compiled only into
//! development builds, and even there off unless `SHELLPORT_TEST_SOCKET` names
//! a socket to create (readable by this user only).
//!
//! Protocol: one JSON object per line. `{"js": "return hook.screen()"}` runs
//! in the main window with `hook` from `src/lib/testHook.ts`; the answer is
//! `{"result": …}` or `{"error": "…"}`. Optional `timeoutMs` (default 10000).
use serde_json::{json, Value};
use std::os::unix::fs::PermissionsExt;
use std::time::Duration;
use tauri::{Listener, Manager};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};

pub const ENV: &str = "SHELLPORT_TEST_SOCKET";

pub fn start(app: &tauri::AppHandle) {
    let Some(path) = std::env::var_os(ENV).filter(|p| !p.is_empty()) else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // Never replaces an existing file: binding fails instead.
        let listener = match UnixListener::bind(&path) {
            Ok(l) => l,
            Err(e) => return eprintln!("test hook: {}: {e}", path.to_string_lossy()),
        };
        if let Err(e) = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)) {
            return eprintln!("test hook: {e}");
        }
        eprintln!("test hook: listening on {}", path.to_string_lossy());
        while let Ok((stream, _)) = listener.accept().await {
            tauri::async_runtime::spawn(serve(app.clone(), stream));
        }
    });
}

async fn serve(app: tauri::AppHandle, stream: UnixStream) {
    let (read, mut write) = stream.into_split();
    let mut lines = BufReader::new(read).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let reply = answer(&app, &line)
            .await
            .unwrap_or_else(|e| json!({ "error": e }));
        if write
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .is_err()
        {
            break;
        }
    }
}

async fn answer(app: &tauri::AppHandle, line: &str) -> Result<Value, String> {
    let req: Value = serde_json::from_str(line).map_err(|e| e.to_string())?;
    let js = req["js"].as_str().ok_or("missing \"js\"")?;
    let timeout = Duration::from_millis(req["timeoutMs"].as_u64().unwrap_or(10_000));
    let window = app.get_webview_window("main").ok_or("no main window")?;

    let id = uuid::Uuid::new_v4().to_string();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let want = id.clone();
    let listener = app.listen("test-hook-reply", move |ev| {
        if let Ok(mut v) = serde_json::from_str::<Value>(ev.payload()) {
            if v["id"] == want.as_str() {
                v.as_object_mut().map(|o| o.remove("id"));
                let _ = tx.send(v);
            }
        }
    });
    let sent = window.eval(script(&id, js));
    let got = tokio::time::timeout(timeout, rx.recv()).await;
    app.unlisten(listener);
    sent.map_err(|e| e.to_string())?;
    got.ok().flatten().ok_or_else(|| {
        "no answer from the window: still loading, a syntax error in the script, \
         or the UI isn't served by the dev server"
            .into()
    })
}

fn script(id: &str, js: &str) -> String {
    format!(
        "window.__shellportTest?.run({}, async () => {{ const hook = window.__shellportTest;\n{js}\n}})",
        json!(id)
    )
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_trailing_comment_does_not_swallow_the_wrapper() {
        let s = super::script("a\"b", "return 1 // done");
        assert!(s.contains(r#"run("a\"b", async"#));
        assert!(s.ends_with("// done\n})"));
    }
}
