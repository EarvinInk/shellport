//! How the byte stream to a host is made: directly, through a SOCKS5 proxy, or
//! through a ProxyCommand; and the hook that runs before any of them.

use crate::localcmd;
use crate::store::hosts::{Host, Proxy};
use anyhow::{anyhow, bail, Context, Result};
use std::pin::Pin;
use std::process::Stdio;
use std::task::{self, Poll};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::TcpStream;

pub trait Stream: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Stream for T {}

const CONNECT: Duration = Duration::from_secs(20);
const HOOK: Duration = Duration::from_secs(60);

/// Run the host's pre-connect hook. Host details are environment variables.
pub async fn pre_connect(host: &Host) -> Result<()> {
    let Some(cmd) = &host.pre_connect else {
        return Ok(());
    };
    let argv = localcmd::split(cmd).context("pre-connect command")?;
    let port = host.port.to_string();
    let env = [
        ("SHELLPORT_HOST", host.name.as_str()),
        ("SHELLPORT_HOSTNAME", &host.hostname),
        ("SHELLPORT_PORT", &port),
        ("SHELLPORT_USER", &host.username),
    ];
    let r = localcmd::run(&argv, &env, None, HOOK)
        .await
        .context("pre-connect command")?;
    if r.ok {
        return Ok(());
    }
    let out = format!("{}\n{}", String::from_utf8_lossy(&r.stdout), r.stderr);
    let code = r.code.map_or("a signal".into(), |c| format!("code {c}"));
    bail!(
        "the pre-connect command for {} stopped the connection (exit {code})\n{}",
        host.name,
        localcmd::tail(&out)
    )
}

async fn tcp(host: &str, port: u16) -> Result<TcpStream> {
    let s = tokio::time::timeout(CONNECT, TcpStream::connect((host, port)))
        .await
        .map_err(|_| anyhow!("timed out connecting to {host}:{port}"))?
        .with_context(|| format!("connecting to {host}:{port}"))?;
    let _ = s.set_nodelay(true);
    Ok(s)
}

/// Output of a ProxyCommand's stderr, for error messages.
pub type Stderr = Option<localcmd::Collected>;

/// Open the stream for a host that has no jump host.
pub async fn open(host: &Host, socks_password: Option<&str>) -> Result<(Box<dyn Stream>, Stderr)> {
    match &host.proxy {
        None => Ok((Box::new(tcp(&host.hostname, host.port).await?), None)),
        Some(Proxy::Socks5 {
            address,
            port,
            username,
            ..
        }) => {
            let mut s = tcp(address, *port).await.context("SOCKS5 proxy")?;
            let login = username
                .as_deref()
                .filter(|u| !u.is_empty())
                .map(|u| (u, socks_password.unwrap_or("")));
            tokio::time::timeout(CONNECT, socks5(&mut s, &host.hostname, host.port, login))
                .await
                .map_err(|_| anyhow!("the SOCKS5 proxy {address}:{port} did not answer"))?
                .with_context(|| format!("SOCKS5 proxy {address}:{port}"))?;
            Ok((Box::new(s), None))
        }
        Some(Proxy::Command { command }) => {
            let argv = proxy_argv(command, host).context("ProxyCommand")?;
            let mut c = localcmd::program(&argv);
            c.stdin(Stdio::piped());
            let mut child = c
                .spawn()
                .map_err(|e| localcmd::spawn_error(&argv[0], e))
                .context("ProxyCommand")?;
            let (err, _) = localcmd::collect(child.stderr.take());
            let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
                bail!("ProxyCommand has no input or output");
            };
            Ok((
                Box::new(ChildStream {
                    io: tokio::io::join(stdout, stdin),
                    _child: child,
                }),
                Some(err),
            ))
        }
    }
}

/// Safe to substitute into a command line, even one that ends up in `sh -c`.
fn plain(what: &str, v: &str) -> Result<()> {
    let ok = !v.is_empty()
        && !v.starts_with('-')
        && v.chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '.' | '_' | '-' | ':' | '%' | '@' | '+'));
    if !ok {
        bail!("the {what} \"{v}\" has characters that can't be used in a ProxyCommand");
    }
    Ok(())
}

/// A ProxyCommand's program and arguments, with %h, %p, %r, %n and %% filled in.
fn proxy_argv(command: &str, host: &Host) -> Result<Vec<String>> {
    // `exec` and `2>/dev/null` are common in ssh_config and mean nothing here:
    // there is no shell to replace, and stderr is kept for error messages.
    let c = command.trim();
    let c = c.strip_prefix("exec ").unwrap_or(c);
    let c = c.strip_suffix("2>/dev/null").unwrap_or(c);
    let alias = host.ssh_config_alias.as_deref().unwrap_or(&host.hostname);
    let port = host.port.to_string();
    let fill = |w: &str| -> Result<String> {
        let mut out = String::new();
        let mut it = w.chars();
        while let Some(ch) = it.next() {
            if ch != '%' {
                out.push(ch);
                continue;
            }
            let (what, v) = match it.next() {
                Some('%') => {
                    out.push('%');
                    continue;
                }
                Some('h') => ("host name", host.hostname.as_str()),
                Some('n') => ("host alias", alias),
                Some('p') => ("port", port.as_str()),
                Some('r') => ("user name", host.username.as_str()),
                other => bail!(
                    "%{} isn't supported (use %h, %p, %r, %n or %%)",
                    other.map(String::from).unwrap_or_default()
                ),
            };
            plain(what, v)?;
            out.push_str(v);
        }
        Ok(out)
    };
    localcmd::split(c)?.iter().map(|w| fill(w)).collect()
}

/// A program's stdin and stdout as one stream; the program ends with it.
struct ChildStream {
    io: tokio::io::Join<tokio::process::ChildStdout, tokio::process::ChildStdin>,
    _child: tokio::process::Child,
}

impl AsyncRead for ChildStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut task::Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_read(cx, buf)
    }
}

impl AsyncWrite for ChildStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut task::Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.io).poll_write(cx, buf)
    }
    fn poll_flush(
        mut self: Pin<&mut Self>,
        cx: &mut task::Context<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_flush(cx)
    }
    fn poll_shutdown(
        mut self: Pin<&mut Self>,
        cx: &mut task::Context<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_shutdown(cx)
    }
}

/// Client side of SOCKS5 (RFC 1928/1929). The proxy resolves host names.
async fn socks5<S: Stream>(
    s: &mut S,
    host: &str,
    port: u16,
    login: Option<(&str, &str)>,
) -> Result<()> {
    s.write_all(if login.is_some() {
        &[5, 2, 0, 2]
    } else {
        &[5, 1, 0]
    })
    .await?;
    let mut r = [0u8; 2];
    s.read_exact(&mut r)
        .await
        .context("it closed the connection (is it a SOCKS5 proxy?)")?;
    match (r, login) {
        ([5, 0], _) => {}
        ([5, 2], Some((u, p))) => {
            if u.len() > 255 || p.len() > 255 {
                bail!("the proxy user name or password is too long");
            }
            let mut m = zeroize::Zeroizing::new(Vec::with_capacity(3 + u.len() + p.len()));
            m.extend([1, u.len() as u8]);
            m.extend(u.as_bytes());
            m.push(p.len() as u8);
            m.extend(p.as_bytes());
            s.write_all(&m).await?;
            s.read_exact(&mut r).await?;
            if r[1] != 0 {
                bail!("it refused the user name or password");
            }
        }
        ([5, _], _) => bail!("it needs a user name and password"),
        _ => bail!("it is not a SOCKS5 proxy"),
    }
    let mut m = vec![5, 1, 0];
    match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(a)) => {
            m.push(1);
            m.extend(a.octets());
        }
        Ok(std::net::IpAddr::V6(a)) => {
            m.push(4);
            m.extend(a.octets());
        }
        Err(_) => {
            if host.len() > 255 {
                bail!("the host name is too long");
            }
            m.extend([3, host.len() as u8]);
            m.extend(host.as_bytes());
        }
    }
    m.extend(port.to_be_bytes());
    s.write_all(&m).await?;
    let mut h = [0u8; 4];
    s.read_exact(&mut h).await?;
    if h[1] != 0 {
        bail!(
            "it could not reach {host}:{port}: {}",
            match h[1] {
                2 => "not allowed by its rules",
                3 => "network unreachable",
                4 => "host unreachable",
                5 => "connection refused",
                6 => "timed out",
                _ => "general failure",
            }
        );
    }
    let len = match h[3] {
        1 => 4,
        4 => 16,
        3 => s.read_u8().await? as usize,
        _ => bail!("it sent an invalid answer"),
    };
    let mut skip = vec![0u8; len + 2];
    s.read_exact(&mut skip).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn host() -> Host {
        let mut h = Host::blank("web".into());
        h.hostname = "10.0.0.5".into();
        h.username = "deploy".into();
        h
    }

    #[test]
    fn proxy_command_words_are_filled_in() {
        let a = proxy_argv("exec ssh -W %h:%p -l %r 100%% 2>/dev/null", &host()).unwrap();
        assert_eq!(a, ["ssh", "-W", "10.0.0.5:22", "-l", "deploy", "100%"]);
        assert!(proxy_argv("nc %h %p | tee x", &host()).is_err());
        assert!(proxy_argv("nc %x", &host()).is_err());
        for bad in ["-oProxyCommand=x", "$(id)", "a`b`"] {
            let mut h = host();
            h.hostname = bad.into();
            assert!(proxy_argv("nc %h %p", &h).is_err(), "{bad}");
        }
    }

    #[tokio::test]
    async fn hook_failure_stops_with_its_output() {
        let mut h = host();
        h.pre_connect = Some("sh -c 'echo \"no VPN for $SHELLPORT_HOSTNAME\"; exit 4'".into());
        let e = pre_connect(&h).await.unwrap_err().to_string();
        assert!(
            e.contains("code 4") && e.contains("no VPN for 10.0.0.5"),
            "{e}"
        );
        h.pre_connect = Some("true".into());
        pre_connect(&h).await.unwrap();
    }

    #[tokio::test]
    async fn socks5_login_and_refusal() {
        let (mut a, mut b) = tokio::io::duplex(1024);
        let srv = tokio::spawn(async move {
            let mut m = [0u8; 4];
            b.read_exact(&mut m).await.unwrap();
            b.write_all(&[5, 2]).await.unwrap();
            let mut l = [0u8; 6];
            b.read_exact(&mut l).await.unwrap();
            assert_eq!(&l, &[1, 1, b'u', 2, b'p', b'w']);
            b.write_all(&[1, 0]).await.unwrap();
            let mut q = [0u8; 4 + 1 + 6 + 2];
            b.read_exact(&mut q).await.unwrap();
            assert_eq!(&q[3..], b"\x03\x06db.lan\x00\x16");
            b.write_all(&[5, 5, 0, 1, 0, 0, 0, 0, 0, 0]).await.unwrap();
        });
        let e = socks5(&mut a, "db.lan", 22, Some(("u", "pw")))
            .await
            .unwrap_err();
        assert!(e.to_string().contains("connection refused"), "{e}");
        srv.await.unwrap();
    }
}
