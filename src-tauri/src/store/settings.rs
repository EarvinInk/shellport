use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// The app's colours: "system" (follow the desktop), "light" or "dark".
    pub appearance: String,
    /// Size of the whole interface in percent.
    pub interface_scale: u16,
    /// The terminal's colours; "auto" follows the app.
    pub theme: String,
    pub font_family: String,
    pub font_size: u16,
    pub scrollback: u32,
    pub cursor_style: String,
    pub cursor_blink: bool,
    pub copy_on_select: bool,
    /// Minutes of inactivity before the vault locks itself (0 = never).
    pub auto_lock_minutes: u32,
    pub local_shell: String,
    pub docker_log_tail: u32,
    /// Reopen the previous session's tabs on startup (they connect when first shown).
    pub restore_tabs: bool,
    /// Show whether hosts are up (a brief connection to each host's SSH port
    /// every few minutes while Shellport is visible).
    pub host_status_checks: bool,
    /// Confirm multi-line pastes into terminals: "production" (only on
    /// production hosts and shells that would run each line), "always", "off".
    pub paste_guard: String,
    /// Tell me when a long burst of output stops in a background tab, or it rings the bell.
    pub background_notices: bool,
    /// Command for "Open in my editor" (e.g. `code --wait`); empty uses the desktop's default app.
    pub external_editor: String,
    /// Tray icon to start and stop saved port forwards (when there are any).
    pub tray_icon: bool,
    /// Programs in a terminal that want to set the clipboard (OSC 52): "off" or "ask".
    pub server_clipboard: String,
    /// Lock the vault when the screen locks or the computer sleeps.
    pub lock_with_screen: bool,
    /// Cover addresses, host names and user names on screen.
    pub streamer_mode: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            appearance: "system".into(),
            interface_scale: 100,
            theme: "auto".into(),
            font_family: "'JetBrains Mono', 'Fira Code', 'DejaVu Sans Mono', monospace".into(),
            font_size: 14,
            scrollback: 10000,
            cursor_style: "block".into(),
            cursor_blink: true,
            copy_on_select: false,
            auto_lock_minutes: 15,
            local_shell: std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into()),
            docker_log_tail: 500,
            restore_tabs: true,
            host_status_checks: true,
            paste_guard: "production".into(),
            background_notices: true,
            external_editor: String::new(),
            tray_icon: true,
            server_clipboard: "off".into(),
            lock_with_screen: true,
            streamer_mode: false,
        }
    }
}

impl Settings {
    pub fn load(path: &Path) -> Settings {
        let Some(raw) = std::fs::read(path)
            .ok()
            .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
        else {
            return Settings::default();
        };
        // Saved before there was a light theme: "shellport-dark" was the
        // default then, so let it follow the app like the default does now.
        let old = raw.get("appearance").is_none();
        let mut s: Settings = serde_json::from_value(raw).unwrap_or_default();
        if old && s.theme == "shellport-dark" {
            s.theme = "auto".into();
        }
        s
    }

    pub fn save(&self, path: &Path) -> Result<()> {
        if let Some(d) = path.parent() {
            std::fs::create_dir_all(d)?;
        }
        crate::paths::write_private(path, &serde_json::to_vec_pretty(self)?)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn older_files_follow_the_app_theme_but_keep_a_chosen_one() {
        let dir = std::env::temp_dir().join(format!("shellport-settings-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        let load = |json: &str| {
            std::fs::write(&path, json).unwrap();
            Settings::load(&path)
        };
        let old = load(r#"{"theme":"shellport-dark","fontSize":17}"#);
        assert_eq!(
            (old.theme.as_str(), old.appearance.as_str()),
            ("auto", "system")
        );
        assert_eq!((old.font_size, old.interface_scale), (17, 100));
        assert_eq!(load(r#"{"theme":"dracula"}"#).theme, "dracula");
        // Chosen since: stays dark in the light theme.
        let new = load(r#"{"theme":"shellport-dark","appearance":"light"}"#);
        assert_eq!(
            (new.theme.as_str(), new.appearance.as_str()),
            ("shellport-dark", "light")
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
