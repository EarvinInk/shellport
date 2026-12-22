//! X11 forwarding: programs on the server show on this computer's display.
//!
//! The server only ever sees a made-up cookie. Each connection must present
//! it, and it is swapped for the real one here, as OpenSSH does.

use anyhow::{anyhow, bail, Context, Result};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const PROTOCOL: &str = "MIT-MAGIC-COOKIE-1";

/// Where this computer's display is.
#[derive(Debug, PartialEq)]
struct Display {
    /// None: the local socket.
    host: Option<String>,
    number: u16,
    screen: u32,
}

fn parse_display(d: &str) -> Result<Display> {
    let bad = || anyhow!("this computer's DISPLAY (\"{d}\") isn't usable for X11 forwarding");
    let (host, rest) = d.rsplit_once(':').ok_or_else(bad)?;
    let (n, s) = rest.split_once('.').unwrap_or((rest, "0"));
    let number: u16 = n.parse().map_err(|_| bad())?;
    if number > u16::MAX - 6000 {
        return Err(bad());
    }
    Ok(Display {
        host: Some(host)
            .filter(|h| !h.is_empty() && *h != "unix")
            .map(String::from),
        number,
        screen: s.parse().map_err(|_| bad())?,
    })
}

/// The cookie a server may use, and the screen, for one SSH connection.
pub struct Forward {
    display: String,
    fake: [u8; 16],
    pub screen: u32,
}

impl Forward {
    pub fn new() -> Result<Forward> {
        let display = std::env::var("DISPLAY").unwrap_or_default();
        if display.is_empty() {
            bail!("X11 forwarding needs a graphical session (DISPLAY is not set)");
        }
        let mut fake = [0u8; 16];
        rand::fill(&mut fake[..]);
        Ok(Forward {
            screen: parse_display(&display)?.screen,
            display,
            fake,
        })
    }

    pub fn cookie(&self) -> String {
        data_encoding::HEXLOWER.encode(&self.fake)
    }

    /// Serve one X11 connection from the server.
    pub async fn serve<S: AsyncRead + AsyncWrite + Unpin>(&self, mut remote: S) -> Result<()> {
        let hello = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            swap_cookie(&mut remote, &self.fake, real_cookie(&self.display)),
        )
        .await
        .map_err(|_| anyhow!("an X11 program connected but sent nothing"))??;
        let d = parse_display(&self.display)?;
        match d.host {
            None => {
                let path = format!("/tmp/.X11-unix/X{}", d.number);
                let mut x = tokio::net::UnixStream::connect(&path)
                    .await
                    .with_context(|| format!("connecting to the display at {path}"))?;
                x.write_all(&hello).await?;
                let _ = tokio::io::copy_bidirectional(&mut x, &mut remote).await;
            }
            Some(h) => {
                let mut x = tokio::net::TcpStream::connect((h.as_str(), 6000 + d.number))
                    .await
                    .with_context(|| format!("connecting to the display on {h}"))?;
                x.write_all(&hello).await?;
                let _ = tokio::io::copy_bidirectional(&mut x, &mut remote).await;
            }
        }
        Ok(())
    }
}

/// This display's cookie from xauth; None when it doesn't use cookies.
async fn real_cookie(display: &str) -> Option<Vec<u8>> {
    let argv = ["xauth", "list", display].map(String::from);
    let r = crate::localcmd::run(&argv, &[], None, std::time::Duration::from_secs(5))
        .await
        .ok()?;
    let text = String::from_utf8_lossy(&r.stdout).into_owned();
    text.lines().find_map(|l| {
        let mut w = l.split_whitespace().skip(1);
        (w.next()? == PROTOCOL).then_some(())?;
        data_encoding::HEXLOWER_PERMISSIVE
            .decode(w.next()?.as_bytes())
            .ok()
    })
}

/// Read an X11 client's first message, check it carries `fake`, and return the
/// message to send to the display with `real` in its place.
async fn swap_cookie<S: AsyncRead + Unpin>(
    s: &mut S,
    fake: &[u8],
    real: impl std::future::Future<Output = Option<Vec<u8>>>,
) -> Result<Vec<u8>> {
    let mut h = [0u8; 12];
    s.read_exact(&mut h).await?;
    let big = match h[0] {
        b'B' => true,
        b'l' => false,
        _ => bail!("an X11 program sent an invalid greeting"),
    };
    let get = |i: usize| {
        let b = [h[i], h[i + 1]];
        if big {
            u16::from_be_bytes(b)
        } else {
            u16::from_le_bytes(b)
        }
    };
    let pad = |n: usize| n.div_ceil(4) * 4;
    let (nlen, dlen) = (get(6) as usize, get(8) as usize);
    if nlen > 256 || dlen > 256 {
        bail!("an X11 program sent an invalid greeting");
    }
    let mut auth = vec![0u8; pad(nlen) + pad(dlen)];
    s.read_exact(&mut auth).await?;
    let data = &auth[pad(nlen)..pad(nlen) + dlen];
    let same =
        data.len() == fake.len() && data.iter().zip(fake).fold(0u8, |d, (a, b)| d | (a ^ b)) == 0;
    if &auth[..nlen] != PROTOCOL.as_bytes() || !same {
        bail!("an X11 program on the server used the wrong cookie; it was refused");
    }
    let (name, cookie) = match real.await {
        Some(c) => (PROTOCOL.as_bytes(), c),
        None => (&b""[..], Vec::new()),
    };
    let mut out = h.to_vec();
    for (i, n) in [(6, name.len()), (8, cookie.len())] {
        let b = if big {
            (n as u16).to_be_bytes()
        } else {
            (n as u16).to_le_bytes()
        };
        out[i..i + 2].copy_from_slice(&b);
    }
    for part in [name, &cookie] {
        out.extend_from_slice(part);
        out.resize(pad(out.len()), 0);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn displays() {
        let d = |h: Option<&str>, number, screen| Display {
            host: h.map(String::from),
            number,
            screen,
        };
        assert_eq!(parse_display(":0").unwrap(), d(None, 0, 0));
        assert_eq!(parse_display("unix:1.2").unwrap(), d(None, 1, 2));
        assert_eq!(
            parse_display("localhost:10.0").unwrap(),
            d(Some("localhost"), 10, 0)
        );
        assert!(parse_display("wayland-0").is_err() && parse_display(":65000").is_err());
    }

    fn hello(cookie: &[u8]) -> Vec<u8> {
        let mut m = vec![b'l', 0, 11, 0, 0, 0, 18, 0, cookie.len() as u8, 0, 0, 0];
        m.extend(PROTOCOL.as_bytes());
        m.extend([0, 0]);
        m.extend(cookie);
        m
    }

    #[tokio::test]
    async fn only_the_right_cookie_is_swapped() {
        let fake = [7u8; 16];
        let real = vec![9u8; 16];
        let r = swap_cookie(&mut &hello(&fake)[..], &fake, async { Some(real.clone()) }).await;
        assert_eq!(r.unwrap(), hello(&real));
        let r = swap_cookie(&mut &hello(&[8; 16])[..], &fake, async { Some(real) }).await;
        assert!(r.is_err());
        // A display without cookies gets an empty login.
        let r = swap_cookie(&mut &hello(&fake)[..], &fake, async { None })
            .await
            .unwrap();
        assert_eq!(r, [b'l', 0, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    }
}
