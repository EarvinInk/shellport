//! SSH connections: auth, host key verification, routes and the connection pool.

pub mod algorithms;
pub mod keysetup;
#[cfg(test)]
mod live_tests;
mod route;
pub mod tunnels;
mod x11;

use crate::state::AppState;
use crate::store::hosts::{AuthMethod, Host, Proxy};
use crate::vault::SecretKind;
use anyhow::{anyhow, bail, Context, Result};
use parking_lot::Mutex;
use russh::client::{
    self, ChannelOpenHandle, Handle, KeyboardInteractiveAuthResponse, Msg, Session,
};
use russh::keys::agent::AgentIdentity;
use russh::keys::{
    self, Certificate, HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKey,
    PublicKeyOrCertificate,
};
use russh::Channel;
use serde::Serialize;
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;
use zeroize::Zeroizing;

pub struct Client {
    app: AppHandle,
    host: String,
    port: u16,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<HostKeyDecision>>>>,
    shared: Arc<Shared>,
}

/// What this connection lets the server open towards this computer.
pub struct Shared {
    /// Remote forwards by the port the server listens on.
    remote: Mutex<HashMap<u16, Arc<tunnels::Tunnel>>>,
    agent: bool,
    x11: Option<Arc<x11::Forward>>,
}

/// User's answer to a host key prompt.
#[derive(serde::Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HostKeyDecision {
    Reject,
    /// Connect this time without touching known_hosts.
    Once,
    /// Save to known_hosts (replacing the old key when it changed).
    Trust,
}

/// `[host]:port` form used by known_hosts for non-default ports.
fn known_hosts_name(host: &str, port: u16) -> String {
    if port == 22 {
        host.to_string()
    } else {
        format!("[{host}]:{port}")
    }
}

/// Remove existing entries for the host via `ssh-keygen -R` (handles hashed
/// entries and leaves a `known_hosts.old` backup).
fn forget_known_host(host: &str, port: u16, path: &std::path::Path) -> Result<()> {
    let out = std::process::Command::new("ssh-keygen")
        .arg("-R")
        .arg(known_hosts_name(host, port))
        .arg("-f")
        .arg(path)
        .output()
        .context("running ssh-keygen -R")?;
    if !out.status.success() {
        bail!(
            "ssh-keygen -R failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(())
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HostKeyPrompt {
    pub request_id: String,
    pub host: String,
    pub port: u16,
    pub algorithm: String,
    pub fingerprint: String,
    /// true when known_hosts has a *different* key for this host.
    pub changed: bool,
    pub changed_line: Option<usize>,
}

fn known_hosts_file() -> std::path::PathBuf {
    crate::paths::home_dir().join(".ssh/known_hosts")
}

struct PromptGuard {
    app: AppHandle,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<HostKeyDecision>>>>,
    request_id: String,
}

impl Drop for PromptGuard {
    fn drop(&mut self) {
        self.pending.lock().remove(&self.request_id);
        let _ = self
            .app
            .emit("hostkey-prompt-done", self.request_id.clone());
    }
}

impl client::Handler for Client {
    type Error = anyhow::Error;

    async fn check_server_key(
        &mut self,
        key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let pk = key.public_key();
        let path = known_hosts_file();
        if let Some(cert) = key.certificate() {
            use crate::known_hosts::CertVerdict;
            match crate::known_hosts::check_cert(&self.host, self.port, cert, &path) {
                CertVerdict::Trusted => return Ok(true),
                CertVerdict::Revoked { line } => {
                    let _ = self.app.emit(
                        "app-error",
                        format!("{}:{} presented a host certificate that is @revoked in known_hosts (line {line}). Connection refused.", self.host, self.port),
                    );
                    return Ok(false);
                }
                // Its key can still be checked like any other.
                CertVerdict::NotTrusted(why) => {
                    log::warn!("host certificate of {} not used: {why}", self.host)
                }
            }
        }
        let (changed, changed_line) = match crate::known_hosts::check(
            &self.host, self.port, &pk, &path,
        ) {
            crate::known_hosts::Verdict::Known => return Ok(true),
            crate::known_hosts::Verdict::Unknown => (false, None),
            crate::known_hosts::Verdict::Changed { line } => (true, line),
            crate::known_hosts::Verdict::Revoked { line } => {
                let _ = self.app.emit(
                    "app-error",
                    format!("{}:{} presented a host key marked @revoked in known_hosts (line {line}). Connection refused.", self.host, self.port),
                );
                return Ok(false);
            }
        };
        let request_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.pending.lock().insert(request_id.clone(), tx);
        // However this prompt ends (answer, timeout, or the connection attempt
        // being dropped), remove it and close its dialog in the UI.
        let _guard = PromptGuard {
            app: self.app.clone(),
            pending: self.pending.clone(),
            request_id: request_id.clone(),
        };
        let prompt = HostKeyPrompt {
            request_id: request_id.clone(),
            host: self.host.clone(),
            port: self.port,
            algorithm: pk.algorithm().as_str().to_string(),
            fingerprint: pk.fingerprint(HashAlg::Sha256).to_string(),
            changed,
            changed_line,
        };
        self.app.emit("hostkey-prompt", prompt)?;
        let decision = tokio::time::timeout(Duration::from_secs(180), rx)
            .await
            .ok()
            .and_then(|r| r.ok())
            .unwrap_or(HostKeyDecision::Reject);
        self.pending.lock().remove(&request_id);
        // A changed key is either replaced after confirmation or rejected:
        // never "connect once", which would send credentials to a possible MITM.
        let decision = if changed && decision == HostKeyDecision::Once {
            HostKeyDecision::Reject
        } else {
            decision
        };
        if decision == HostKeyDecision::Trust {
            if let Some(dir) = path.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            if changed {
                if let Err(e) = forget_known_host(&self.host, self.port, &path) {
                    log::warn!("could not remove old host key: {e:#}");
                    let _ = self.app.emit(
                        "app-error",
                        format!("Could not remove the old host key: {e:#}"),
                    );
                    return Ok(false);
                }
            }
            if let Err(e) =
                keys::known_hosts::learn_known_hosts_path(&self.host, self.port, &pk, &path)
            {
                log::warn!("could not write known_hosts: {e}");
            }
        }
        Ok(decision != HostKeyDecision::Reject)
    }

    // Everything below is the server asking to reach this computer. russh
    // accepts all of it by default; only what the user turned on gets through.

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: Channel<Msg>,
        _connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<()> {
        let t = u16::try_from(connected_port)
            .ok()
            .and_then(|p| self.shared.remote.lock().get(&p).cloned());
        match t {
            Some(t) => tunnels::accept_remote(t, channel, reply),
            None => refuse(reply).await,
        }
        Ok(())
    }

    async fn server_channel_open_agent_forward(
        &mut self,
        channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<()> {
        let sock = std::env::var_os("SSH_AUTH_SOCK").filter(|_| self.shared.agent);
        let Some(sock) = sock else {
            refuse(reply).await;
            return Ok(());
        };
        tokio::spawn(async move {
            match tokio::net::UnixStream::connect(&sock).await {
                Ok(mut a) => {
                    reply.accept().await;
                    let _ = tokio::io::copy_bidirectional(&mut a, &mut channel.into_stream()).await;
                }
                Err(e) => {
                    log::warn!("agent forwarding: {e}");
                    refuse(reply).await;
                }
            }
        });
        Ok(())
    }

    async fn server_channel_open_x11(
        &mut self,
        channel: Channel<Msg>,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<()> {
        let Some(x) = self.shared.x11.clone() else {
            refuse(reply).await;
            return Ok(());
        };
        let (app, host) = (self.app.clone(), self.host.clone());
        tokio::spawn(async move {
            reply.accept().await;
            if let Err(e) = x.serve(channel.into_stream()).await {
                let _ = app.emit("app-error", format!("X11 from {host}: {e:#}"));
            }
        });
        Ok(())
    }

    async fn server_channel_open_forwarded_streamlocal(
        &mut self,
        _channel: Channel<Msg>,
        _socket_path: &str,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<()> {
        refuse(reply).await;
        Ok(())
    }

    async fn server_channel_open_session(
        &mut self,
        _channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<()> {
        refuse(reply).await;
        Ok(())
    }

    async fn server_channel_open_direct_tcpip(
        &mut self,
        _channel: Channel<Msg>,
        _host: &str,
        _port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<()> {
        refuse(reply).await;
        Ok(())
    }

    async fn server_channel_open_direct_streamlocal(
        &mut self,
        _channel: Channel<Msg>,
        _socket_path: &str,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<()> {
        refuse(reply).await;
        Ok(())
    }
}

async fn refuse(reply: ChannelOpenHandle) {
    reply
        .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
        .await;
}

pub struct SshConn {
    pub handle: Handle<Client>,
    pub host: Host,
    shared: Arc<Shared>,
    /// Program names on the server's PATH, once asked for.
    pub commands: tokio::sync::OnceCell<Vec<String>>,
    /// Keeps the jump connection alive for as long as this one lives.
    _jump: Option<Arc<SshConn>>,
}

impl SshConn {
    pub fn is_closed(&self) -> bool {
        self.handle.is_closed()
    }

    /// Offer the terminal session what the host is set to share: this
    /// computer's ssh-agent and display. Call before starting the shell.
    pub async fn share_with(&self, ch: &Channel<Msg>) -> Result<()> {
        if self.shared.agent && std::env::var_os("SSH_AUTH_SOCK").is_some() {
            ch.agent_forward(false).await?;
        }
        if let Some(x) = &self.shared.x11 {
            ch.request_x11(false, false, x11::PROTOCOL, x.cookie(), x.screen)
                .await?;
        }
        Ok(())
    }

    /// Run a command and collect stdout (stderr appended on failure).
    pub async fn exec_capture(&self, cmd: &str) -> Result<String> {
        let mut ch = self.handle.channel_open_session().await?;
        ch.exec(true, cmd).await?;
        let (out, err, code) = collect(&mut ch).await;
        if code != 0 {
            bail!("`{cmd}` failed ({code}): {}", err.trim());
        }
        Ok(out)
    }

    /// Run a POSIX shell script, whatever the login shell is, giving up after
    /// `limit`.
    pub async fn exec_script(&self, script: &str, limit: Duration) -> Result<String> {
        let run = async {
            let mut ch = self.handle.channel_open_session().await?;
            ch.exec(true, crate::monitor::sh_command(script)).await?;
            anyhow::Ok(collect(&mut ch).await)
        };
        let (out, err, code) = tokio::time::timeout(limit, run)
            .await
            .map_err(|_| anyhow!("{} took too long to answer", self.host.name))??;
        if code != 0 {
            bail!(
                "{} answered with an error ({code}): {}",
                self.host.name,
                err.trim()
            );
        }
        Ok(out)
    }
}

/// Everything a command prints, and its exit code.
async fn collect(ch: &mut Channel<Msg>) -> (String, String, u32) {
    let (mut out, mut err, mut code) = (Vec::new(), Vec::new(), 0);
    while let Some(msg) = ch.wait().await {
        match msg {
            russh::ChannelMsg::Data { data } => out.extend_from_slice(&data),
            russh::ChannelMsg::ExtendedData { data, .. } => err.extend_from_slice(&data),
            russh::ChannelMsg::ExitStatus { exit_status } => code = exit_status,
            russh::ChannelMsg::Close => break,
            _ => {}
        }
    }
    let text = |v: Vec<u8>| String::from_utf8_lossy(&v).into_owned();
    (text(out), text(err), code)
}

/// Credentials gathered before connecting so the vault lock is never held
/// across awaits.
pub(crate) enum Creds {
    Password(Zeroizing<String>),
    Key {
        key: Arc<PrivateKey>,
        /// Its certificate, or why the one next to the key can't be used.
        cert: Option<Result<Certificate, String>>,
    },
    Agent {
        /// Only this key: it lives on a security key, or has the certificate.
        only: Option<Box<PublicKey>>,
        cert: Option<Box<Certificate>>,
        /// The security key's file, to say how to load it.
        file: Option<String>,
    },
}

fn vault_secret(
    state: &AppState,
    id: Option<&str>,
    what: &str,
    host: &Host,
) -> Result<crate::vault::Secret> {
    let id = id.ok_or_else(|| anyhow!("no {what} secret selected for {}", host.name))?;
    let vault = state.vault.lock();
    if !vault.is_unlocked() {
        bail!(
            "unlock the vault to use stored credentials for {}",
            host.name
        );
    }
    Ok(vault.get(id)?.clone())
}

fn unix_now() -> u64 {
    std::time::SystemTime::UNIX_EPOCH
        .elapsed()
        .map_or(0, |d| d.as_secs())
}

/// Read a user certificate and check that it can work with `key`.
fn load_certificate(path: &std::path::Path, key: Option<&PublicKey>) -> Result<Certificate> {
    let c = Certificate::read_file(path)
        .map_err(|e| anyhow!("reading the certificate {}: {e}", path.display()))?;
    let p = path.display();
    if !c.cert_type().is_user() {
        bail!("{p} is a host certificate, not a user certificate");
    }
    if key.is_some_and(|k| k.key_data() != c.public_key()) {
        bail!("the certificate {p} belongs to a different key");
    }
    let now = unix_now();
    if now >= c.valid_before() {
        bail!("the certificate {p} has expired; ask for a new one");
    }
    if now < c.valid_after() {
        bail!("the certificate {p} isn't valid yet (check this computer's clock)");
    }
    Ok(c)
}

async fn resolve_creds(app: &AppHandle, host: &Host) -> Result<Creds> {
    let state = app.state::<AppState>();
    // A certificate chosen for the host must work; one merely found next to
    // the key file is a bonus.
    let chosen = host
        .certificate_file
        .as_deref()
        .map(crate::paths::expand_tilde);
    let hardware = |k: &PrivateKey, file: Option<String>| -> Result<Creds> {
        let pk = k.public_key().clone();
        let cert = chosen
            .as_deref()
            .map(|p| load_certificate(p, Some(&pk)))
            .transpose()?;
        Ok(Creds::Agent {
            only: Some(Box::new(pk)),
            cert: cert.map(Box::new),
            file,
        })
    };
    Ok(match &host.auth {
        AuthMethod::Password {
            source: Some(s), ..
        } => Creds::Password(crate::secret_source::fetch(app, s, &host.name).await?),
        AuthMethod::Password { secret_id, .. } => Creds::Password(Zeroizing::new(
            vault_secret(&state, secret_id.as_deref(), "password", host)?
                .value
                .clone(),
        )),
        AuthMethod::VaultKey { secret_id } => {
            let s = vault_secret(&state, secret_id.as_deref(), "key", host)?;
            if s.kind != SecretKind::PrivateKey {
                bail!("secret '{}' is not a private key", s.name);
            }
            if let Ok(k) = PrivateKey::from_openssh(s.value.as_str()) {
                if keysetup::is_hardware(&k.algorithm()) {
                    return hardware(&k, None);
                }
            }
            let k = keys::decode_secret_key(&s.value, s.passphrase.as_deref())
                .context("decoding private key")?;
            let cert = chosen
                .as_deref()
                .map(|p| load_certificate(p, Some(k.public_key())))
                .transpose()?;
            Creds::Key {
                key: Arc::new(k),
                cert: cert.map(Ok),
            }
        }
        AuthMethod::KeyFile {
            path,
            passphrase_secret_id,
            passphrase_source,
        } => {
            let p = crate::paths::expand_tilde(path);
            if let Ok(k) = PrivateKey::read_openssh_file(&p) {
                if keysetup::is_hardware(&k.algorithm()) {
                    return hardware(&k, Some(path.clone()));
                }
            }
            let pass = match (passphrase_source, passphrase_secret_id) {
                (Some(s), _) => Some(crate::secret_source::fetch(app, s, &host.name).await?),
                (None, Some(id)) => Some(Zeroizing::new(
                    vault_secret(&state, Some(id), "passphrase", host)?
                        .value
                        .clone(),
                )),
                (None, None) => None,
            };
            let k = keys::load_secret_key(&p, pass.as_deref().map(|s| s.as_str()))
                .with_context(|| format!("loading key {}", p.display()))?;
            let cert = match &chosen {
                Some(c) => Some(Ok(load_certificate(c, Some(k.public_key()))?)),
                None => {
                    let c = keysetup::default_certificate(&p);
                    c.exists().then(|| {
                        load_certificate(&c, Some(k.public_key())).map_err(|e| format!("{e:#}"))
                    })
                }
            };
            Creds::Key {
                key: Arc::new(k),
                cert,
            }
        }
        AuthMethod::Agent => match &chosen {
            Some(p) => {
                let c = load_certificate(p, None)?;
                Creds::Agent {
                    only: Some(Box::new(PublicKey::new(c.public_key().clone(), ""))),
                    cert: Some(Box::new(c)),
                    file: None,
                }
            }
            None => Creds::Agent {
                only: None,
                cert: None,
                file: None,
            },
        },
    })
}

/// Signs with a certificate's plain key: here, or in ssh-agent (which only
/// knows the key, not a certificate file it was never given).
enum CertSigner<'a> {
    Key(&'a PrivateKey),
    Agent(&'a mut keys::agent::client::AgentClient<tokio::net::UnixStream>),
}

impl russh::Signer for CertSigner<'_> {
    type Error = anyhow::Error;

    async fn auth_sign(
        &mut self,
        id: &AgentIdentity,
        hash: Option<HashAlg>,
        mut data: Vec<u8>,
    ) -> Result<Vec<u8>> {
        use russh::keys::{signature::Signer, ssh_encoding::Encode, ssh_key};
        match self {
            CertSigner::Agent(a) => {
                let plain = AgentIdentity::from(id.public_key().into_owned());
                Ok(a.sign_request(&plain, hash, data).await?)
            }
            CertSigner::Key(k) => {
                let sig: ssh_key::Signature = match k.key_data() {
                    ssh_key::private::KeypairData::Rsa(r) => (r, hash).try_sign(&data),
                    _ => k.try_sign(&data),
                }
                .map_err(|e| anyhow!("signing with the key: {e}"))?;
                let sig = sig.encode_vec()?;
                data.extend((sig.len() as u32).to_be_bytes());
                data.extend(sig);
                Ok(data)
            }
        }
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AuthPrompt {
    pub request_id: String,
    pub host: String,
    pub name: String,
    pub instructions: String,
    pub prompts: Vec<AuthPromptField>,
    /// Asked by this computer (to unlock a password manager), not the server.
    pub local: bool,
}

#[derive(Serialize, Clone)]
pub struct AuthPromptField {
    pub prompt: String,
    pub echo: bool,
}

fn is_password_prompt(p: &str) -> bool {
    let p = p.to_lowercase();
    (p.contains("password") || p.contains("passphrase"))
        && !p.contains("code")
        && !p.contains("otp")
        && !p.contains("token")
}

/// Ask the UI to answer keyboard-interactive prompts (OTP, 2FA codes, …).
async fn ask_user(
    app: &AppHandle,
    host: &str,
    name: String,
    instructions: String,
    prompts: &[russh::client::Prompt],
) -> Result<Vec<String>> {
    let prompts = prompts
        .iter()
        .map(|p| AuthPromptField {
            prompt: p.prompt.clone(),
            echo: p.echo,
        })
        .collect();
    ask(app, host, name, instructions, prompts, false).await
}

/// Ask for a password that stays on this computer.
pub async fn ask_local(
    app: &AppHandle,
    who: &str,
    name: &str,
    instructions: &str,
    prompt: &str,
) -> Result<Zeroizing<String>> {
    let field = AuthPromptField {
        prompt: prompt.into(),
        echo: false,
    };
    let mut a = ask(
        app,
        who,
        name.into(),
        instructions.into(),
        vec![field],
        true,
    )
    .await?;
    Ok(Zeroizing::new(a.pop().unwrap_or_default()))
}

async fn ask(
    app: &AppHandle,
    host: &str,
    name: String,
    instructions: String,
    prompts: Vec<AuthPromptField>,
    local: bool,
) -> Result<Vec<String>> {
    let state = app.state::<AppState>();
    let request_id = uuid::Uuid::new_v4().to_string();
    let (tx, rx) = oneshot::channel();
    state.auth_pending.lock().insert(request_id.clone(), tx);
    app.emit(
        "auth-prompt",
        AuthPrompt {
            request_id: request_id.clone(),
            host: host.to_string(),
            name,
            instructions,
            prompts,
            local,
        },
    )?;
    let answer = tokio::time::timeout(Duration::from_secs(300), rx)
        .await
        .ok()
        .and_then(|r| r.ok())
        .flatten();
    state.auth_pending.lock().remove(&request_id);
    answer.ok_or_else(|| anyhow!("authentication cancelled"))
}

/// Run keyboard-interactive auth. Password-looking prompts are answered from
/// `password` (once); anything else (verification codes) is asked of the user.
async fn keyboard_interactive(
    app: &AppHandle,
    handle: &mut Handle<Client>,
    host: &str,
    user: &str,
    password: Option<&str>,
) -> Result<bool> {
    let mut resp = handle
        .authenticate_keyboard_interactive_start(user, None)
        .await?;
    let mut password_used = false;
    for _ in 0..10 {
        match resp {
            KeyboardInteractiveAuthResponse::Success => return Ok(true),
            KeyboardInteractiveAuthResponse::Failure { .. } => return Ok(false),
            KeyboardInteractiveAuthResponse::InfoRequest {
                name,
                instructions,
                prompts,
            } => {
                let answers = if prompts.is_empty() {
                    vec![]
                } else if let (Some(pw), false) = (password, password_used) {
                    if prompts.iter().all(|p| is_password_prompt(&p.prompt)) {
                        password_used = true;
                        prompts.iter().map(|_| pw.to_string()).collect()
                    } else {
                        ask_user(app, host, name, instructions, &prompts).await?
                    }
                } else {
                    ask_user(app, host, name, instructions, &prompts).await?
                };
                resp = handle
                    .authenticate_keyboard_interactive_respond(answers)
                    .await?;
            }
        }
    }
    Ok(false)
}

fn partial_success(r: &russh::client::AuthResult) -> bool {
    matches!(
        r,
        russh::client::AuthResult::Failure {
            partial_success: true,
            ..
        }
    )
}

async fn authenticate(
    app: &AppHandle,
    handle: &mut Handle<Client>,
    host: &str,
    user: &str,
    creds: Creds,
) -> Result<()> {
    match creds {
        Creds::Password(pw) => {
            let r = handle.authenticate_password(user, pw.as_str()).await?;
            if r.success() {
                return Ok(());
            }
            // Servers that only allow keyboard-interactive, or want a second factor.
            if keyboard_interactive(app, handle, host, user, Some(pw.as_str())).await? {
                return Ok(());
            }
            bail!("password authentication failed for {user}")
        }
        Creds::Key { key, cert } => {
            let hash = handle.best_supported_rsa_hash().await?.flatten();
            let mut note = String::new();
            match cert {
                Some(Ok(c)) => {
                    let id = c.key_id().to_string();
                    let r = handle
                        .authenticate_certificate_with(user, c, hash, &mut CertSigner::Key(&key))
                        .await?;
                    if logged_in(app, handle, host, user, &r).await? {
                        return Ok(());
                    }
                    note = format!("; the certificate \"{id}\" was not accepted either");
                }
                Some(Err(why)) => note = format!("; {why}"),
                None => {}
            }
            let r = handle
                .authenticate_publickey(user, PrivateKeyWithHashAlg::new(key, hash))
                .await?;
            if logged_in(app, handle, host, user, &r).await? {
                return Ok(());
            }
            bail!("public key authentication failed for {user}{note}")
        }
        Creds::Agent { only, cert, file } => {
            let mut agent = keys::agent::client::AgentClient::connect_env()
                .await
                .context("connecting to ssh-agent (is SSH_AUTH_SOCK set?)")?;
            let mut ids = agent.request_identities().await?;
            if let Some(k) = &only {
                ids.retain(|i| i.public_key().key_data() == k.key_data());
                if ids.is_empty() {
                    match file {
                        Some(f) => bail!(
                            "this key is on a security key; add it to ssh-agent first: ssh-add {f}"
                        ),
                        None => bail!(
                            "ssh-agent doesn't have the key this host needs; add it with ssh-add"
                        ),
                    }
                }
            }
            if ids.is_empty() {
                bail!("ssh-agent has no identities loaded");
            }
            let hash = handle.best_supported_rsa_hash().await?.flatten();
            if let Some(c) = cert {
                let r = handle
                    .authenticate_certificate_with(
                        user,
                        *c,
                        hash,
                        &mut CertSigner::Agent(&mut agent),
                    )
                    .await?;
                if logged_in(app, handle, host, user, &r).await? {
                    return Ok(());
                }
            }
            for id in ids {
                let r = match id {
                    AgentIdentity::Certificate { certificate, .. } => {
                        handle
                            .authenticate_certificate_with(user, certificate, hash, &mut agent)
                            .await
                    }
                    AgentIdentity::PublicKey { key, .. } => {
                        handle
                            .authenticate_publickey_with(user, key, hash, &mut agent)
                            .await
                    }
                };
                match r {
                    Ok(r) if r.success() => return Ok(()),
                    Ok(r) if partial_success(&r) => {
                        if keyboard_interactive(app, handle, host, user, None).await? {
                            return Ok(());
                        }
                        break;
                    }
                    Ok(_) => {}
                    Err(e) => log::warn!("ssh-agent identity skipped: {e}"),
                }
            }
            bail!("no ssh-agent identity was accepted for {user}")
        }
    }
}

/// Did this finish the login, if need be after a second factor?
async fn logged_in(
    app: &AppHandle,
    handle: &mut Handle<Client>,
    host: &str,
    user: &str,
    r: &russh::client::AuthResult,
) -> Result<bool> {
    Ok(r.success()
        || partial_success(r) && keyboard_interactive(app, handle, host, user, None).await?)
}

fn client_config(host: &Host) -> Arc<client::Config> {
    let mut preferred = host.algorithms.preferred();
    // Ask for a host certificate only when an authority is trusted for this
    // host; otherwise its ordinary key is what can be checked.
    if crate::known_hosts::has_authority(&host.hostname, host.port, &known_hosts_file()) {
        preferred.host_key_certificates = preferred.key.clone();
    }
    Arc::new(client::Config {
        keepalive_interval: Some(Duration::from_secs(
            host.keepalive_secs.unwrap_or(30).max(5),
        )),
        keepalive_max: 4,
        inactivity_timeout: None,
        nodelay: true,
        preferred,
        ..Default::default()
    })
}

/// Open a fresh connection to `host_id` (recursively through jump hosts).
pub async fn connect(app: AppHandle, host_id: String, depth: u8) -> Result<Arc<SshConn>> {
    let host = app.state::<AppState>().hosts.lock().get(&host_id)?;
    connect_with(app, host, None, depth).await
}

/// `creds`: log in with these instead of the host's own.
pub(crate) fn connect_with(
    app: AppHandle,
    host: Host,
    creds: Option<Creds>,
    depth: u8,
) -> Pin<Box<dyn Future<Output = Result<Arc<SshConn>>> + Send>> {
    Box::pin(async move {
        if depth > 5 {
            bail!("ProxyJump chain is too deep (loop?)");
        }
        let state = app.state::<AppState>();
        let creds = match creds {
            Some(c) => c,
            None => resolve_creds(&app, &host).await?,
        };
        let proxy_password = match &host.proxy {
            Some(Proxy::Socks5 {
                password_secret_id: Some(id),
                ..
            }) => Some(Zeroizing::new(
                vault_secret(&state, Some(id), "proxy password", &host)?
                    .value
                    .clone(),
            )),
            _ => None,
        };
        route::pre_connect(&host).await?;
        let (stream, stderr, jump): (Box<dyn route::Stream>, route::Stderr, _) =
            match &host.jump_host_id {
                Some(jid) => {
                    let jump = get_conn(app.clone(), jid.clone(), depth + 1).await?;
                    let ch = jump
                        .handle
                        .channel_open_direct_tcpip(
                            host.hostname.clone(),
                            host.port as u32,
                            "127.0.0.1",
                            0,
                        )
                        .await
                        .with_context(|| {
                            format!("opening tunnel to {} via {}", host.hostname, jump.host.name)
                        })?;
                    (Box::new(ch.into_stream()), None, Some(jump))
                }
                None => {
                    let (s, e) =
                        route::open(&host, proxy_password.as_deref().map(|p| p.as_str())).await?;
                    (s, e, None)
                }
            };
        let x11 = if host.x11_forward {
            x11::Forward::new()
                .map_err(|e| {
                    let _ = app.emit("app-error", format!("{}: {e:#}", host.name));
                })
                .ok()
        } else {
            None
        };
        let shared = Arc::new(Shared {
            remote: Default::default(),
            agent: host.agent_forward,
            x11: x11.map(Arc::new),
        });
        let handler = Client {
            app: app.clone(),
            host: host.hostname.clone(),
            port: host.port,
            pending: state.hostkey_pending.clone(),
            shared: shared.clone(),
        };
        // The handshake may wait on the host-key dialog (up to 180 s), so
        // its limit must be longer than that.
        let mut handle = tokio::time::timeout(
            Duration::from_secs(200),
            client::connect_stream(client_config(&host), stream, handler),
        )
        .await
        .map_err(|_| {
            anyhow!(
                "SSH handshake with {}:{} timed out",
                host.hostname,
                host.port
            )
        })?
        .map_err(|e| handshake_error(e, &stderr))?;
        authenticate(&app, &mut handle, &host.name, &host.username, creds).await?;
        Ok(Arc::new(SshConn {
            handle,
            host,
            shared,
            commands: Default::default(),
            _jump: jump,
        }))
    })
}

/// Add what a ProxyCommand printed, or which setting to change.
fn handshake_error(e: anyhow::Error, stderr: &route::Stderr) -> anyhow::Error {
    if let Some(russh::Error::NoCommonAlgo { kind, ours, theirs }) = e.downcast_ref() {
        return anyhow!(
            "no {} algorithm in common with the server. It offers: {}. Shellport allows: {}. An older server may need the Compatible preset (host settings, Advanced).",
            match kind {
                russh::AlgorithmKind::Kex => "key exchange",
                russh::AlgorithmKind::Key => "host key",
                russh::AlgorithmKind::Cipher => "cipher",
                russh::AlgorithmKind::Compression => "compression",
                russh::AlgorithmKind::Mac => "integrity (MAC)",
            },
            theirs.join(", "),
            ours.join(", ")
        );
    }
    let said = stderr
        .as_ref()
        .map(|s| crate::localcmd::tail(&String::from_utf8_lossy(&s.lock())))
        .unwrap_or_default();
    if said.is_empty() {
        e
    } else {
        e.context(format!("ProxyCommand said: {said}"))
    }
}

/// Get a pooled connection for the host, connecting if needed.
pub fn get_conn(
    app: AppHandle,
    host_id: String,
    depth: u8,
) -> Pin<Box<dyn Future<Output = Result<Arc<SshConn>>> + Send>> {
    Box::pin(get_conn_inner(app, host_id, depth))
}

async fn get_conn_inner(app: AppHandle, host_id: String, depth: u8) -> Result<Arc<SshConn>> {
    // Serialise connection attempts per host, so a terminal and an SFTP pane
    // opening together share one connection (and one host-key prompt).
    let gate = app
        .state::<AppState>()
        .connecting
        .lock()
        .entry(host_id.clone())
        .or_default()
        .clone();
    let _connecting = gate.lock().await;
    {
        let state = app.state::<AppState>();
        let conns = state.conns.lock().await;
        if let Some(c) = conns.get(&host_id) {
            if !c.is_closed() {
                return Ok(c.clone());
            }
        }
    }
    let conn = connect(app.clone(), host_id.clone(), depth).await?;
    let state = app.state::<AppState>();
    state
        .conns
        .lock()
        .await
        .insert(host_id.clone(), conn.clone());
    // Start forwards marked auto-start the first time the host connects.
    for f in conn.host.forwards.iter().filter(|f| f.auto_start) {
        if !tunnels::forward_active(&state, &host_id, &f.id) {
            let fut: Pin<Box<dyn Future<Output = Result<String>> + Send>> = Box::pin(
                tunnels::start_forward(app.clone(), host_id.clone(), f.clone()),
            );
            let app2 = app.clone();
            let name = format!("{}:{}", conn.host.name, f.local_port);
            tokio::spawn(async move {
                if let Err(e) = fut.await {
                    let _ = app2.emit(
                        "app-error",
                        format!("Auto-start forward {name} failed: {e:#}"),
                    );
                }
            });
        }
    }
    Ok(conn)
}

pub async fn disconnect(state: &AppState, host_id: &str) {
    state.sftp.lock().await.remove(host_id);
    {
        let mut d = state.dockers.lock().await;
        d.remove(host_id);
        d.remove(&format!("{}{host_id}", crate::docker::PODMAN));
    }
    if let Some(c) = state.conns.lock().await.remove(host_id) {
        let _ = c
            .handle
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
    }
}

/// Ping a pooled connection; drop it if it doesn't answer within 5 seconds.
/// Returns false when the connection was dead (or is now dropped).
pub async fn probe(state: &AppState, host_id: &str) -> bool {
    let conn = state.conns.lock().await.get(host_id).cloned();
    let Some(c) = conn else { return true };
    let alive = !c.is_closed()
        && matches!(
            tokio::time::timeout(Duration::from_secs(5), c.handle.send_ping()).await,
            Ok(Ok(()))
        );
    if !alive {
        log::info!(
            "ssh connection to {} is not answering; dropping it",
            c.host.name
        );
        drop(c);
        disconnect(state, host_id).await;
    }
    alive
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forget_known_host_removes_only_that_host() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known_hosts");
        let key = "AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
        std::fs::write(
            &path,
            format!(
                "# comment\n[127.0.0.1]:2222 ssh-ed25519 {key}\nexample.com ssh-ed25519 {key}\n"
            ),
        )
        .unwrap();
        forget_known_host("127.0.0.1", 2222, &path).unwrap();
        let after = std::fs::read_to_string(&path).unwrap();
        assert!(!after.contains("[127.0.0.1]:2222"), "{after}");
        assert!(after.contains("example.com"));
        assert!(dir.path().join("known_hosts.old").exists());
    }

    #[test]
    fn password_prompt_detection() {
        assert!(is_password_prompt("Password: "));
        assert!(is_password_prompt("test@host's password:"));
        assert!(!is_password_prompt("Verification code: "));
        assert!(!is_password_prompt("One-time password (OTP): "));
    }
}
