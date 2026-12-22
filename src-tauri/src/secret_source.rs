//! Passwords and passphrases read from a password manager at connect time.
//! Shellport stores only where to look, never the secret itself.

use crate::localcmd;
use crate::lockdown::Uptime;
use crate::state::AppState;
use anyhow::{anyhow, bail, Result};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri::{AppHandle, Manager};
use zeroize::Zeroizing;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SourceKind {
    /// The desktop's keyring; `reference` is `attribute=value` pairs.
    Keyring,
    /// `pass`; `reference` is the entry's name (first line is the password).
    Pass,
    /// KeePassXC; `reference` is the entry, `database` the .kdbx file.
    Keepassxc,
    /// Bitwarden CLI; `reference` is the item's name or id.
    Bitwarden,
    /// 1Password CLI; `reference` is `op://vault/item/field`.
    Onepassword,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SecretSource {
    pub kind: SourceKind,
    pub reference: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database: Option<String>,
}

/// Time for a password manager to answer, including its own unlock prompt
/// (GPG passphrase, fingerprint).
const TIMEOUT: Duration = Duration::from_secs(120);

fn argv(words: &[&str]) -> Vec<String> {
    words.iter().map(|w| w.to_string()).collect()
}

impl SecretSource {
    pub fn validate(&self) -> Result<()> {
        let r = self.reference.trim();
        if r.is_empty() {
            bail!("say which password manager entry to use");
        }
        // Would be read as an option by the password manager's CLI.
        if r.starts_with('-') || r.contains(['\n', '\0']) {
            bail!("\"{r}\" can't be used as a password manager entry");
        }
        match self.kind {
            SourceKind::Keyring => {
                self.attributes()?;
            }
            SourceKind::Onepassword if !r.starts_with("op://") => {
                bail!("a 1Password reference looks like op://vault/item/password")
            }
            SourceKind::Keepassxc
                if self.database.as_deref().is_none_or(|d| d.trim().is_empty()) =>
            {
                bail!("choose the KeePassXC database file")
            }
            _ => {}
        }
        Ok(())
    }

    fn attributes(&self) -> Result<Vec<String>> {
        let mut out = Vec::new();
        for w in localcmd::split(self.reference.trim())? {
            match w.split_once('=') {
                Some((k, v)) if !k.is_empty() && !k.starts_with('-') && !v.is_empty() => {
                    out.extend([k.to_string(), v.to_string()])
                }
                _ => bail!(
                    "keyring entries are found by attributes, like service=myapp username=deploy"
                ),
            }
        }
        Ok(out)
    }

    fn label(&self) -> &'static str {
        match self.kind {
            SourceKind::Keyring => "the system keyring",
            SourceKind::Pass => "pass",
            SourceKind::Keepassxc => "KeePassXC",
            SourceKind::Bitwarden => "Bitwarden",
            SourceKind::Onepassword => "1Password",
        }
    }
}

/// An answer to a password manager's unlock question, kept in memory only so
/// reconnecting doesn't ask again. Forgotten with the vault's auto-lock time.
pub struct Unlocked {
    value: Zeroizing<String>,
    used: Uptime,
}

/// Forget unlocks that weren't used for as long as the vault stays open.
pub fn expire(state: &AppState) {
    let minutes = state.settings.lock().auto_lock_minutes;
    if minutes > 0 {
        let limit = Duration::from_secs(minutes as u64 * 60);
        state
            .source_unlocks
            .lock()
            .retain(|_, u| u.used.elapsed() < limit);
    }
}

fn remembered(state: &AppState, key: &str) -> Option<Zeroizing<String>> {
    expire(state);
    state.source_unlocks.lock().get_mut(key).map(|u| {
        u.used = Uptime::now();
        u.value.clone()
    })
}

fn remember(state: &AppState, key: &str, value: Zeroizing<String>) {
    state.source_unlocks.lock().insert(
        key.into(),
        Unlocked {
            value,
            used: Uptime::now(),
        },
    );
}

fn first_line(out: &[u8]) -> Result<Zeroizing<String>> {
    let text = std::str::from_utf8(out).map_err(|_| anyhow!("the entry isn't text"))?;
    let line = text.lines().next().unwrap_or("");
    if line.is_empty() {
        bail!("the entry is empty or wasn't found");
    }
    Ok(Zeroizing::new(line.to_string()))
}

async fn lookup(
    cmd: Vec<String>,
    env: &[(&str, &str)],
    stdin: Option<&str>,
) -> Result<Zeroizing<String>> {
    let r = localcmd::run(&cmd, env, stdin, TIMEOUT).await?;
    if !r.ok {
        let why = localcmd::tail(&r.stderr);
        bail!(
            "{}",
            if why.is_empty() {
                "the entry wasn't found, or it is locked".to_string()
            } else {
                why
            }
        );
    }
    first_line(&r.stdout)
}

/// Read the secret. `who` names the host or database in prompts and errors.
pub async fn fetch(app: &AppHandle, s: &SecretSource, who: &str) -> Result<Zeroizing<String>> {
    s.validate()?;
    fetch_inner(app, s, who)
        .await
        .map_err(|e| anyhow!("reading the password for {who} from {}: {e:#}", s.label()))
}

async fn fetch_inner(app: &AppHandle, s: &SecretSource, who: &str) -> Result<Zeroizing<String>> {
    let state = app.state::<AppState>();
    let r = s.reference.trim();
    match s.kind {
        SourceKind::Keyring => {
            let mut cmd = argv(&["secret-tool", "lookup"]);
            cmd.extend(s.attributes()?);
            lookup(cmd, &[], None).await
        }
        SourceKind::Pass => lookup(argv(&["pass", "show", r]), &[], None).await,
        SourceKind::Onepassword => lookup(argv(&["op", "read", r]), &[], None).await,
        SourceKind::Keepassxc => {
            let db = crate::paths::expand_tilde(s.database.as_deref().unwrap_or("").trim())
                .to_string_lossy()
                .into_owned();
            let key = format!("keepassxc:{db}");
            let (pw, fresh) = match remembered(&state, &key) {
                Some(p) => (p, false),
                None => (
                    crate::ssh::ask_local(
                        app,
                        who,
                        "Unlock KeePassXC",
                        &format!("Shellport needs an entry from {db}."),
                        "Database password",
                    )
                    .await?,
                    true,
                ),
            };
            let cmd = argv(&[
                "keepassxc-cli",
                "show",
                "--quiet",
                "--show-protected",
                "--attributes",
                "Password",
                &db,
                r,
            ]);
            let got = lookup(cmd, &[], Some(&pw)).await;
            match &got {
                Ok(_) if fresh => remember(&state, &key, pw),
                Ok(_) => {}
                Err(_) => {
                    state.source_unlocks.lock().remove(&key);
                }
            }
            got
        }
        SourceKind::Bitwarden => {
            const KEY: &str = "bitwarden";
            let get = argv(&["bw", "get", "password", r, "--nointeraction"]);
            if let Some(sess) = remembered(&state, KEY) {
                match lookup(get.clone(), &[("BW_SESSION", &sess)], None).await {
                    Ok(v) => return Ok(v),
                    Err(e) if e.to_string().contains("locked") => {
                        state.source_unlocks.lock().remove(KEY);
                    }
                    Err(e) => return Err(e),
                }
            } else {
                match lookup(get.clone(), &[], None).await {
                    Ok(v) => return Ok(v),
                    Err(e) if e.to_string().contains("locked") => {}
                    Err(e) => return Err(e),
                }
            }
            let pw = crate::ssh::ask_local(
                app,
                who,
                "Unlock Bitwarden",
                "The Bitwarden CLI is locked.",
                "Bitwarden master password",
            )
            .await?;
            let sess = lookup(
                argv(&[
                    "bw",
                    "unlock",
                    "--raw",
                    "--passwordenv",
                    "SHELLPORT_BW_PASSWORD",
                ]),
                &[("SHELLPORT_BW_PASSWORD", &pw)],
                None,
            )
            .await?;
            let got = lookup(get, &[("BW_SESSION", &sess)], None).await;
            remember(&state, KEY, sess);
            got
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn src(kind: SourceKind, reference: &str) -> SecretSource {
        SecretSource {
            kind,
            reference: reference.into(),
            database: None,
        }
    }

    #[test]
    fn references_are_checked() {
        assert!(src(SourceKind::Pass, "servers/web").validate().is_ok());
        assert!(src(SourceKind::Pass, "--help").validate().is_err());
        assert!(src(SourceKind::Pass, " ").validate().is_err());
        assert!(src(SourceKind::Onepassword, "web").validate().is_err());
        assert!(src(SourceKind::Keepassxc, "web").validate().is_err());
        let k = src(SourceKind::Keyring, "service='my app' username=deploy");
        assert_eq!(
            k.attributes().unwrap(),
            ["service", "my app", "username", "deploy"]
        );
        assert!(src(SourceKind::Keyring, "myapp").validate().is_err());
    }

    #[test]
    fn only_the_first_line_is_the_password() {
        assert_eq!(first_line(b"pw 1\nuser: x\n").unwrap().as_str(), "pw 1");
        assert!(first_line(b"\nuser: x\n").is_err());
        assert!(first_line(b"").is_err());
    }
}
