use crate::secret_source::SecretSource;
use crate::ssh::algorithms::Algorithms;
use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AuthMethod {
    /// Password stored in the vault.
    Password {
        #[serde(rename = "secretId")]
        secret_id: Option<String>,
        /// Read it from a password manager instead, each time we connect.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<SecretSource>,
    },
    /// Private key stored in the vault (secret of kind private_key).
    VaultKey {
        #[serde(rename = "secretId")]
        secret_id: Option<String>,
    },
    /// Private key file on disk, with optional passphrase from the vault.
    KeyFile {
        path: String,
        #[serde(rename = "passphraseSecretId")]
        passphrase_secret_id: Option<String>,
        /// Read the passphrase from a password manager instead.
        #[serde(
            rename = "passphraseSource",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        passphrase_source: Option<SecretSource>,
    },
    /// ssh-agent via $SSH_AUTH_SOCK.
    Agent,
}

/// Which way a forward goes.
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ForwardKind {
    /// `-L`: a port here reaches a host and port the server can see.
    #[default]
    Local,
    /// `-R`: a port on the server reaches a port on this computer.
    Remote,
    /// `-D`: a SOCKS5 proxy here; the server makes the connections.
    Dynamic,
}

/// `local_port` is always the end on this computer; `remote_host:remote_port`
/// is always the server's end (the listening address for `Remote`, unused for
/// `Dynamic`).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PortForward {
    pub id: String,
    #[serde(default)]
    pub kind: ForwardKind,
    pub local_port: u16,
    #[serde(default)]
    pub remote_host: String,
    #[serde(default)]
    pub remote_port: u16,
    #[serde(default)]
    pub auto_start: bool,
}

/// How a host is reached when it isn't direct or through a jump host.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Proxy {
    Socks5 {
        address: String,
        port: u16,
        #[serde(default)]
        username: Option<String>,
        /// Vault secret holding the proxy's password.
        #[serde(rename = "passwordSecretId", default)]
        password_secret_id: Option<String>,
    },
    /// A program whose stdin/stdout is the connection (`ProxyCommand`).
    Command { command: String },
}

/// What a terminal does when its connection drops unexpectedly.
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum OnDisconnect {
    #[default]
    Reconnect,
    Ask,
    Close,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Host {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub group: String,
    pub hostname: String,
    #[serde(default = "default_port")]
    pub port: u16,
    pub username: String,
    pub auth: AuthMethod,
    /// Connect through another saved host (ProxyJump).
    #[serde(default)]
    pub jump_host_id: Option<String>,
    /// Remote Docker socket path (defaults to /var/run/docker.sock).
    #[serde(default)]
    pub docker_socket: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub forwards: Vec<PortForward>,
    #[serde(default)]
    pub keepalive_secs: Option<u64>,
    /// Command to run after login (e.g. `cd /srv && exec bash`).
    #[serde(default)]
    pub startup_command: Option<String>,
    #[serde(default)]
    pub on_disconnect: OnDisconnect,
    /// Run each terminal inside a tmux session that survives disconnects.
    #[serde(default)]
    pub tmux_session: bool,
    /// A production server: risky actions on it always ask first.
    #[serde(default)]
    pub production: bool,
    /// Markdown notes about this host.
    #[serde(default)]
    pub notes: Option<String>,
    /// Kept in sync with this `Host` entry of `~/.ssh/config`.
    #[serde(default)]
    pub ssh_config_alias: Option<String>,
    /// Save each terminal session's output (plain text) to a log file.
    #[serde(default)]
    pub log_terminal: bool,
    /// Folders on this host saved as favourites in the file browser.
    #[serde(default)]
    pub favorite_paths: Vec<String>,
    /// Watch terminal output for ZModem (`rz`/`sz`) transfers. Off by default:
    /// stray ZModem bytes in output could otherwise pop up a file dialog.
    #[serde(default)]
    pub zmodem: bool,
    /// Suggest command names while typing in this host's terminals (reads the
    /// names on the server's PATH once per connection).
    #[serde(default)]
    pub suggest_commands: bool,
    /// SOCKS5 proxy or ProxyCommand (never together with `jump_host_id`).
    #[serde(default)]
    pub proxy: Option<Proxy>,
    /// Local command run before connecting; a failure stops the connection.
    #[serde(default)]
    pub pre_connect: Option<String>,
    /// OpenSSH user certificate for the key (default: `<key file>-cert.pub`).
    #[serde(default)]
    pub certificate_file: Option<String>,
    /// Let programs on the server use this computer's ssh-agent.
    #[serde(default)]
    pub agent_forward: bool,
    /// Show the server's graphical programs on this computer's display.
    #[serde(default)]
    pub x11_forward: bool,
    #[serde(default)]
    pub algorithms: Algorithms,
}

impl Host {
    /// A host with nothing filled in but its name.
    pub fn blank(name: String) -> Host {
        Host {
            id: String::new(),
            name,
            group: String::new(),
            hostname: String::new(),
            port: 22,
            username: String::new(),
            auth: AuthMethod::Agent,
            jump_host_id: None,
            docker_socket: None,
            tags: vec![],
            color: None,
            forwards: vec![],
            keepalive_secs: None,
            startup_command: None,
            on_disconnect: Default::default(),
            tmux_session: false,
            production: false,
            notes: None,
            ssh_config_alias: None,
            log_terminal: false,
            favorite_paths: Vec::new(),
            zmodem: false,
            suggest_commands: false,
            proxy: None,
            pre_connect: None,
            certificate_file: None,
            agent_forward: false,
            x11_forward: false,
            algorithms: Default::default(),
        }
    }

    /// Programs on this computer that connecting to this host starts.
    pub fn local_commands(&self) -> Vec<String> {
        let mut v: Vec<String> = self.pre_connect.clone().into_iter().collect();
        if let Some(Proxy::Command { command }) = &self.proxy {
            v.push(command.clone());
        }
        v
    }
}

/// Check and tidy the route, hook, certificate, algorithms and forwards.
fn validate_connection(host: &mut Host) -> Result<()> {
    let blank = |s: &Option<String>| s.as_deref().is_none_or(|v| v.trim().is_empty());
    if blank(&host.pre_connect) {
        host.pre_connect = None;
    }
    if blank(&host.certificate_file) {
        host.certificate_file = None;
    }
    if let Some(c) = &mut host.pre_connect {
        *c = c.trim().to_string();
        crate::localcmd::split(c)?;
    }
    match &mut host.proxy {
        Some(Proxy::Command { command }) => {
            *command = command.trim().to_string();
            crate::localcmd::split(command)?;
        }
        Some(Proxy::Socks5 { address, port, .. }) => {
            let a = super::address::clean_host(address)?;
            *address = a.host;
            if let Some(p) = a.port {
                *port = p;
            }
            if *port == 0 {
                bail!("the SOCKS5 proxy needs a port");
            }
        }
        None => {}
    }
    if host.proxy.is_some() {
        host.jump_host_id = None;
    }
    match &host.auth {
        AuthMethod::Password {
            source: Some(s), ..
        }
        | AuthMethod::KeyFile {
            passphrase_source: Some(s),
            ..
        } => s.validate()?,
        _ => {}
    }
    host.algorithms.validate()?;
    for f in &mut host.forwards {
        f.remote_host = f.remote_host.trim().to_string();
        if f.local_port == 0 {
            bail!("a port forward needs a local port");
        }
        if f.kind != ForwardKind::Dynamic && (f.remote_port == 0 || f.remote_host.is_empty()) {
            bail!("a port forward needs the server's address and port");
        }
    }
    Ok(())
}

fn default_port() -> u16 {
    22
}

#[derive(Default, Serialize, Deserialize)]
struct HostsFile {
    hosts: Vec<Host>,
}

pub struct HostStore {
    path: PathBuf,
    hosts: Vec<Host>,
}

impl HostStore {
    pub fn load(path: PathBuf) -> Result<Self> {
        let hosts = if path.exists() {
            let f: HostsFile = serde_json::from_slice(&std::fs::read(&path)?)?;
            f.hosts
        } else {
            Vec::new()
        };
        Ok(HostStore { path, hosts })
    }

    fn save(&self) -> Result<()> {
        if let Some(d) = self.path.parent() {
            std::fs::create_dir_all(d)?;
        }
        let f = HostsFile {
            hosts: self.hosts.clone(),
        };
        crate::paths::write_private(&self.path, &serde_json::to_vec_pretty(&f)?)?;
        Ok(())
    }

    pub fn list(&self) -> Vec<Host> {
        let mut v = self.hosts.clone();
        v.sort_by(|a, b| {
            (a.group.to_lowercase(), a.name.to_lowercase())
                .cmp(&(b.group.to_lowercase(), b.name.to_lowercase()))
        });
        v
    }

    pub fn get(&self, id: &str) -> Result<Host> {
        match self.hosts.iter().find(|h| h.id == id) {
            Some(h) => Ok(h.clone()),
            None => bail!("host not found"),
        }
    }

    pub fn upsert(&mut self, mut host: Host) -> Result<Host> {
        let addr = super::address::clean_host(&host.hostname)?;
        host.hostname = addr.host;
        if host.username.trim().is_empty() {
            if let Some(u) = addr.user {
                host.username = u;
            }
        }
        if let Some(p) = addr.port {
            host.port = p;
        }
        if let Some(a) = host.ssh_config_alias.as_deref() {
            if !super::ssh_config_edit::valid_alias(a) {
                bail!("\"{a}\" can't be used as a name in ~/.ssh/config (no spaces or wildcards)");
            }
        }
        host.notes = host.notes.filter(|n| !n.trim().is_empty());
        if host.name.trim().is_empty() {
            host.name = host.hostname.clone();
        }
        if host.id.is_empty() {
            host.id = uuid::Uuid::new_v4().to_string();
        }
        if host.jump_host_id.as_deref() == Some(host.id.as_str()) {
            bail!("a host cannot jump through itself");
        }
        validate_connection(&mut host)?;
        for f in host.forwards.iter_mut() {
            if f.id.is_empty() {
                f.id = uuid::Uuid::new_v4().to_string();
            }
        }
        match self.hosts.iter_mut().find(|h| h.id == host.id) {
            Some(h) => *h = host.clone(),
            None => self.hosts.push(host.clone()),
        }
        self.save()?;
        Ok(host)
    }

    pub fn delete(&mut self, id: &str) -> Result<()> {
        self.hosts.retain(|h| h.id != id);
        for h in self.hosts.iter_mut() {
            if h.jump_host_id.as_deref() == Some(id) {
                h.jump_host_id = None;
            }
        }
        self.save()
    }

    pub fn has(&self, id: &str) -> bool {
        self.hosts.iter().any(|h| h.id == id)
    }

    /// Add hosts from a backup, keeping their ids; existing ids are skipped.
    pub fn merge(&mut self, hosts: Vec<Host>) -> Result<usize> {
        let mut n = 0;
        for h in hosts {
            if !self.has(&h.id) {
                self.hosts.push(h);
                n += 1;
            }
        }
        if n > 0 {
            self.save()?;
        }
        Ok(n)
    }

    /// Store changed copies of existing hosts as they are (no validation),
    /// e.g. values refreshed from `~/.ssh/config`.
    pub fn replace_all(&mut self, changed: Vec<Host>) -> Result<()> {
        if changed.is_empty() {
            return Ok(());
        }
        for c in changed {
            if let Some(h) = self.hosts.iter_mut().find(|h| h.id == c.id) {
                *h = c;
            }
        }
        self.save()
    }

    /// Add many hosts at once, skipping ones whose name already exists.
    pub fn import(&mut self, hosts: Vec<Host>) -> Result<usize> {
        let mut n = 0;
        for mut h in hosts {
            if self.hosts.iter().any(|e| e.name == h.name) {
                continue;
            }
            h.id = uuid::Uuid::new_v4().to_string();
            self.hosts.push(h);
            n += 1;
        }
        self.save()?;
        Ok(n)
    }
}
