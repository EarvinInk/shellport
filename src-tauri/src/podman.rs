//! Podman, through its Docker-compatible API.
//!
//! Podman has no daemon. When its API socket isn't running, Shellport starts
//! `podman system service` on a private socket, as the login user, for as long
//! as the containers view is in use: the service ends when our side closes.

use crate::ssh::SshConn;
use anyhow::{anyhow, bail, Context, Result};
use bollard::{Docker, API_DEFAULT_VERSION};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};

/// Prints the path of Podman's own API socket, if there is one.
const FIND: &str = r#"command -v podman >/dev/null 2>&1 || { echo "@@missing"; exit 0; }
u=$(id -u)
if [ "$u" = 0 ]; then s=/run/podman/podman.sock; else s="${XDG_RUNTIME_DIR:-/run/user/$u}/podman/podman.sock"; fi
[ -S "$s" ] && echo "$s"
true"#;

/// Runs the service until stdin closes, which also happens when Shellport or
/// the connection dies.
const SERVE: &str = r#"r="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
[ -d "$r" ] && [ -w "$r" ] || r=/tmp
d=$(mktemp -d "$r/shellport-podman.XXXXXX") || exit 1
trap 'kill $p 2>/dev/null; wait $p 2>/dev/null; rm -rf "$d"' EXIT
trap 'exit 1' HUP INT TERM
podman system service --time=0 "unix://$d/podman.sock" </dev/null 2>&1 & p=$!
i=0
while [ ! -S "$d/podman.sock" ]; do
  i=$((i + 1))
  kill -0 $p 2>/dev/null && [ $i -lt 100 ] || exit 1
  sleep 0.1 2>/dev/null || sleep 1
done
echo "@@socket $d/podman.sock"
cat >/dev/null"#;

const MISSING: &str = "Podman isn't installed";

/// A running `podman system service`; ends when dropped.
pub struct Service {
    stdin: Option<Box<dyn AsyncWrite + Send + Sync + Unpin>>,
    ended: Arc<AtomicBool>,
    said: Arc<parking_lot::Mutex<String>>,
}

impl Service {
    pub fn ended(&self) -> bool {
        self.ended.load(Ordering::Relaxed)
    }

    /// Start it from the script's stdin and stdout; returns the socket path.
    async fn attach(
        stdin: Box<dyn AsyncWrite + Send + Sync + Unpin>,
        stdout: impl AsyncRead + Send + Unpin + 'static,
        keep: impl Send + 'static,
    ) -> Result<(Service, String)> {
        let mut lines = BufReader::new(stdout).lines();
        let s = Service {
            stdin: Some(stdin),
            ended: Default::default(),
            said: Default::default(),
        };
        let path = tokio::time::timeout(Duration::from_secs(20), async {
            let mut said = String::new();
            while let Some(l) = lines.next_line().await? {
                if let Some(p) = l.strip_prefix("@@socket ") {
                    return Ok(p.to_string());
                }
                said = l;
            }
            Err(anyhow!("Podman's API service could not be started. {said}"))
        })
        .await
        .context("starting Podman's API service took too long")??;
        let (ended, said) = (s.ended.clone(), s.said.clone());
        tokio::spawn(async move {
            let _keep = keep;
            while let Ok(Some(l)) = lines.next_line().await {
                let mut t = said.lock();
                if t.len() < 2000 {
                    t.push_str(l.trim());
                    t.push('\n');
                }
            }
            ended.store(true, Ordering::Relaxed);
        });
        Ok((s, path))
    }

    /// Wait until it answers.
    async fn ready(&self, docker: &Docker) -> Result<()> {
        let mut last = String::new();
        for _ in 0..40 {
            match tokio::time::timeout(Duration::from_secs(3), docker.ping()).await {
                Ok(Ok(_)) => return Ok(()),
                Ok(Err(e)) => last = e.to_string(),
                Err(_) => last = "no answer".into(),
            }
            if self.ended() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        let said = self.said.lock().trim().to_string();
        bail!(
            "Podman's API service did not answer: {}",
            if said.is_empty() { last } else { said }
        )
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        // End of input is what stops the script.
        if let (Some(mut w), Ok(rt)) = (self.stdin.take(), tokio::runtime::Handle::try_current()) {
            rt.spawn(async move {
                let _ = w.shutdown().await;
            });
        }
    }
}

fn socket_from(out: &str, place: &str) -> Result<Option<String>> {
    let l = out.lines().last().unwrap_or("").trim();
    if l == "@@missing" {
        bail!("{MISSING} on {place}");
    }
    Ok(l.starts_with('/').then(|| l.to_string()))
}

fn connect(sock: &str) -> Result<Docker> {
    Ok(Docker::connect_with_unix(sock, 120, API_DEFAULT_VERSION)?)
}

async fn answers(docker: &Docker) -> bool {
    matches!(
        tokio::time::timeout(Duration::from_secs(5), docker.ping()).await,
        Ok(Ok(_))
    )
}

pub async fn local() -> Result<(Docker, Option<Service>)> {
    let sh = |script: &str| {
        let mut c = tokio::process::Command::new("sh");
        c.arg("-c").arg(script);
        c
    };
    let out = sh(FIND).output().await?;
    if let Some(sock) = socket_from(&String::from_utf8_lossy(&out.stdout), "this computer")? {
        let d = connect(&sock)?;
        if answers(&d).await {
            return Ok((d, None));
        }
    }
    let mut child = sh(SERVE)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()?;
    let stdin = Box::new(child.stdin.take().context("no stdin")?);
    let stdout = child.stdout.take().context("no stdout")?;
    let (service, sock) = Service::attach(stdin, stdout, child).await?;
    let d = connect(&sock)?;
    service.ready(&d).await?;
    Ok((d, Some(service)))
}

/// On a server: the same, with the socket tunnelled over SSH.
pub async fn remote(
    conn: Arc<SshConn>,
) -> Result<(Docker, crate::docker::Bridge, Option<Service>)> {
    let found = conn.exec_script(FIND, Duration::from_secs(15)).await?;
    if let Some(sock) = socket_from(&found, &conn.host.name)? {
        let (d, b) = crate::docker::bridge(conn.clone(), sock).await?;
        if answers(&d).await {
            return Ok((d, b, None));
        }
    }
    let ch = conn.handle.channel_open_session().await?;
    ch.exec(true, crate::monitor::sh_command(SERVE)).await?;
    let (stdout, stdin) = tokio::io::split(ch.into_stream());
    let (service, sock) = Service::attach(Box::new(stdin), stdout, conn.clone()).await?;
    let (d, b) = crate::docker::bridge(conn, sock).await?;
    service.ready(&d).await.context(
        "Podman could not be reached (the SSH server must allow forwarding to Unix sockets: AllowStreamLocalForwarding)",
    )?;
    Ok((d, b, Some(service)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_socket_or_says_why_not() {
        assert_eq!(
            socket_from("motd\n/run/podman/podman.sock\n", "x").unwrap(),
            Some("/run/podman/podman.sock".into())
        );
        assert_eq!(socket_from("", "x").unwrap(), None);
        let e = socket_from("@@missing\n", "dev-box").unwrap_err();
        assert_eq!(e.to_string(), "Podman isn't installed on dev-box");
    }
}
