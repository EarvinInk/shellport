//! One-click key login: make a key in the vault, allow it on the server, check
//! that it works, and only then switch the host to it. sshd_config is never touched.

use super::{connect_with, get_conn, Creds, SshConn};
use crate::state::AppState;
use crate::store::hosts::{AuthMethod, Host};
use crate::vault::{SecretInput, SecretKind};
use anyhow::{anyhow, bail, Context, Result};
use russh::keys::{self, ssh_key, PrivateKey};
use serde::Serialize;
use std::path::Path;
use std::sync::Arc;
use tauri::{AppHandle, Manager};
use zeroize::Zeroizing;

/// A new ed25519 key with this comment.
pub fn generate(comment: &str) -> Result<PrivateKey> {
    let mut seed = Zeroizing::new([0u8; 32]);
    rand::TryRng::try_fill_bytes(&mut rand::rngs::SysRng, seed.as_mut())
        .map_err(|e| anyhow!("no random numbers from the system: {e}"))?;
    let mut key = PrivateKey::from(ssh_key::private::Ed25519Keypair::from_seed(&seed));
    key.set_comment(comment);
    Ok(key)
}

pub fn secret_for(key: &PrivateKey, name: String, notes: &str) -> Result<SecretInput> {
    let pem = key
        .to_openssh(ssh_key::LineEnding::LF)
        .map_err(|e| anyhow!("{e}"))?;
    Ok(SecretInput {
        id: None,
        name,
        kind: SecretKind::PrivateKey,
        username: None,
        value: Some(pem.to_string()),
        passphrase: None,
        notes: notes.into(),
    })
}

/// Run a script with `sh` whatever the login shell is. It must not contain `'`.
async fn sh(conn: &SshConn, script: &str) -> Result<String> {
    debug_assert!(!script.contains('\''));
    conn.exec_capture(&format!("sh -c '{script}'")).await
}

/// `line` is an authorized_keys line made of safe characters only.
fn add_script(line: &str) -> String {
    format!(
        "umask 077; cd && mkdir -p .ssh && f=.ssh/authorized_keys && touch $f || exit 1; \
         chmod go-w .ssh $f; \
         if [ -s $f ] && [ -n \"$(tail -c 1 $f)\" ]; then echo >> $f; fi; \
         echo \"{line}\" >> $f || exit 1; \
         if command -v restorecon >/dev/null 2>&1; then restorecon -R .ssh; fi; true"
    )
}

fn remove_script(line: &str) -> String {
    format!(
        "umask 077; cd && f=.ssh/authorized_keys && t=$f.shellport.$$ && \
         {{ grep -vxF \"{line}\" $f > $t; [ $? -le 1 ]; }} && cat $t > $f; rm -f $t"
    )
}

fn safe_comment(name: &str) -> String {
    let c: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '-'
            }
        })
        .collect();
    format!("shellport-{c}")
}

pub async fn setup(app: &AppHandle, host_id: &str) -> Result<Host> {
    let state = app.state::<AppState>();
    let unlocked = || {
        if state.vault.lock().is_unlocked() {
            Ok(())
        } else {
            Err(anyhow!("unlock the vault to store the new key"))
        }
    };
    unlocked()?;
    let conn = get_conn(app.clone(), host_id.into(), 0).await?;
    let host = state.hosts.lock().get(host_id)?;
    let comment = safe_comment(&host.name);
    let key = generate(&comment)?;
    let line = key
        .public_key()
        .to_openssh()
        .map_err(|e| anyhow!("{e}"))?
        .trim()
        .to_string();
    sh(&conn, &add_script(&line))
        .await
        .context("adding the key to ~/.ssh/authorized_keys")?;

    let finish = async {
        let creds = Creds::Key {
            key: Arc::new(key.clone()),
            cert: None,
        };
        let test = connect_with(app.clone(), host.clone(), Some(creds), 0)
            .await
            .context("the server didn't accept the new key")?;
        let _ = test
            .handle
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
        unlocked()?;
        let meta = state.vault.lock().upsert(secret_for(
            &key,
            format!("{} key", host.name),
            "Made by Shellport's key setup (ed25519)",
        )?)?;
        let mut h = state.hosts.lock().get(host_id)?;
        h.auth = AuthMethod::VaultKey {
            secret_id: Some(meta.id),
        };
        h.certificate_file = None;
        state.hosts.lock().upsert(h)
    }
    .await;
    match finish {
        Ok(h) => Ok(h),
        Err(e) => {
            // Leave the server as it was.
            match sh(&conn, &remove_script(&line)).await {
                Ok(_) => Err(e.context("nothing was changed")),
                Err(r) => Err(e.context(format!(
                    "the login wasn't changed, but the unused key \"{comment}\" is still in ~/.ssh/authorized_keys ({r:#})"
                ))),
            }
        }
    }
}

/// What the host editor shows about a key file.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyFileInfo {
    exists: bool,
    /// Other users can read it; OpenSSH refuses such keys.
    too_open: bool,
    /// Lives on a FIDO2 security key.
    hardware: bool,
    /// The certificate next to it, if there is one.
    certificate: Option<String>,
}

pub fn is_hardware(a: &keys::Algorithm) -> bool {
    matches!(
        a,
        keys::Algorithm::SkEd25519 | keys::Algorithm::SkEcdsaSha2NistP256
    )
}

pub fn inspect(path: &str) -> KeyFileInfo {
    use std::os::unix::fs::PermissionsExt;
    let p = crate::paths::expand_tilde(path.trim());
    let meta = std::fs::metadata(&p).ok().filter(|m| m.is_file());
    let cert = default_certificate(&p);
    KeyFileInfo {
        exists: meta.is_some(),
        too_open: meta
            .as_ref()
            .is_some_and(|m| m.permissions().mode() & 0o077 != 0),
        hardware: meta.is_some()
            && PrivateKey::read_openssh_file(&p).is_ok_and(|k| is_hardware(&k.algorithm())),
        certificate: cert.exists().then(|| cert.to_string_lossy().into_owned()),
    }
}

/// `<key>-cert.pub`, where ssh-keygen puts certificates.
pub fn default_certificate(key: &Path) -> std::path::PathBuf {
    let mut n = key.as_os_str().to_owned();
    n.push("-cert.pub");
    n.into()
}

/// Make a private key readable by its owner only. Refuses anything else.
pub fn fix_permissions(path: &str) -> Result<()> {
    use std::io::{Read, Seek};
    use std::os::unix::fs::PermissionsExt;
    let p = crate::paths::expand_tilde(path.trim());
    let mut f = std::fs::File::open(&p).with_context(|| format!("opening {}", p.display()))?;
    let mut start = String::new();
    let _ = (&mut f).take(64).read_to_string(&mut start);
    f.rewind()?;
    if !start.trim_start().starts_with("-----BEGIN ") || !start.contains("PRIVATE KEY") {
        bail!("{} is not a private key", p.display());
    }
    f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn run(home: &Path, script: &str) {
        let o = std::process::Command::new("sh")
            .args(["-c", script])
            .env("HOME", home)
            .output()
            .unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    }

    #[test]
    fn authorized_keys_is_added_to_and_restored() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join(".ssh/authorized_keys");
        let line = "ssh-ed25519 AAAAC3+/x= shellport-web";
        run(d.path(), &add_script(line));
        assert_eq!(std::fs::read_to_string(&f).unwrap(), format!("{line}\n"));
        assert_eq!(
            std::fs::metadata(&f).unwrap().permissions().mode() & 0o777,
            0o600
        );
        run(d.path(), &remove_script(line));
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "");
        // An existing last line without a newline isn't joined with ours.
        std::fs::write(&f, "# mine\nssh-rsa OLD me").unwrap();
        run(d.path(), &add_script(line));
        run(d.path(), &remove_script(line));
        assert_eq!(
            std::fs::read_to_string(&f).unwrap(),
            "# mine\nssh-rsa OLD me\n"
        );
        assert_eq!(std::fs::read_dir(d.path().join(".ssh")).unwrap().count(), 1);
        assert!(!add_script(line).contains('\''));
        assert_eq!(safe_comment("a'b $(x)"), "shellport-a-b---x-");
    }

    #[test]
    fn only_private_keys_get_new_permissions() {
        let d = tempfile::tempdir().unwrap();
        let (k, other) = (d.path().join("id"), d.path().join("notes"));
        std::fs::write(&k, "-----BEGIN OPENSSH PRIVATE KEY-----\n").unwrap();
        std::fs::write(&other, "hi").unwrap();
        std::fs::set_permissions(&k, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(inspect(k.to_str().unwrap()).too_open);
        fix_permissions(k.to_str().unwrap()).unwrap();
        assert!(!inspect(k.to_str().unwrap()).too_open);
        assert!(fix_permissions(other.to_str().unwrap()).is_err());
    }
}
