//! Everything forwarded over SSH, in one list: saved `-L`, `-R` and `-D`
//! forwards, tunnels opened from terminal output, and database tunnels.

use super::{get_conn, SshConn};
use crate::state::AppState;
use crate::store::hosts::{ForwardKind, PortForward};
use anyhow::{anyhow, bail, Context, Result};
use parking_lot::Mutex;
use serde::Serialize;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering::Relaxed};
use std::sync::Arc;
use std::task::{self, Poll};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinSet;

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TunnelKind {
    Local,
    Remote,
    Dynamic,
    Database,
}

/// A running tunnel and what has gone through it.
pub struct Tunnel {
    pub host_id: String,
    pub kind: TunnelKind,
    /// The saved forward or database it belongs to (or a one-off id).
    pub owner_id: String,
    pub name: Option<String>,
    pub local_port: u16,
    pub remote_host: String,
    pub remote_port: u16,
    started: std::time::SystemTime,
    up: AtomicU64,
    down: AtomicU64,
    open: AtomicUsize,
    total: AtomicU64,
    error: Mutex<Option<String>>,
    /// Open connections; ended with the tunnel.
    conns: Mutex<JoinSet<()>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelView {
    id: String,
    host_id: String,
    kind: TunnelKind,
    owner_id: String,
    name: Option<String>,
    local_port: u16,
    remote_host: String,
    remote_port: u16,
    /// Seconds since it started.
    uptime: u64,
    /// Bytes sent to the server's side, and received from it.
    up: u64,
    down: u64,
    open: usize,
    total: u64,
    error: Option<String>,
}

impl Tunnel {
    pub fn new(
        host_id: &str,
        kind: TunnelKind,
        owner_id: &str,
        local_port: u16,
        remote: (&str, u16),
    ) -> Tunnel {
        Tunnel {
            host_id: host_id.into(),
            kind,
            owner_id: owner_id.into(),
            name: None,
            local_port,
            remote_host: remote.0.into(),
            remote_port: remote.1,
            started: std::time::SystemTime::now(),
            up: Default::default(),
            down: Default::default(),
            open: Default::default(),
            total: Default::default(),
            error: Default::default(),
            conns: Default::default(),
        }
    }

    fn view(&self, id: &str) -> TunnelView {
        TunnelView {
            id: id.into(),
            host_id: self.host_id.clone(),
            kind: self.kind,
            owner_id: self.owner_id.clone(),
            name: self.name.clone(),
            local_port: self.local_port,
            remote_host: self.remote_host.clone(),
            remote_port: self.remote_port,
            uptime: self.started.elapsed().map_or(0, |d| d.as_secs()),
            up: self.up.load(Relaxed),
            down: self.down.load(Relaxed),
            open: self.open.load(Relaxed),
            total: self.total.load(Relaxed),
            error: self.error.lock().clone(),
        }
    }

    /// Run one connection as part of this tunnel; its outcome is the
    /// tunnel's latest error (or clears it).
    fn spawn(self: &Arc<Self>, f: impl Future<Output = Result<()>> + Send + 'static) {
        let t = self.clone();
        let mut conns = self.conns.lock();
        while conns.try_join_next().is_some() {}
        conns.spawn(async move {
            if let Err(e) = f.await {
                log::warn!("tunnel connection: {e:#}");
                *t.error.lock() = Some(format!("{e:#}"));
            }
        });
    }

    /// Copy both ways between a socket on this computer and the server.
    async fn relay<L, R>(self: &Arc<Self>, local: L, mut remote: R)
    where
        L: AsyncRead + AsyncWrite + Unpin,
        R: AsyncRead + AsyncWrite + Unpin,
    {
        struct Open<'a>(&'a Tunnel);
        impl Drop for Open<'_> {
            fn drop(&mut self) {
                self.0.open.fetch_sub(1, Relaxed);
            }
        }
        *self.error.lock() = None;
        self.open.fetch_add(1, Relaxed);
        self.total.fetch_add(1, Relaxed);
        let _open = Open(self);
        // A reset by either side is an ordinary end for a relay.
        let _ = tokio::io::copy_bidirectional(
            &mut Counted {
                io: local,
                tunnel: self,
            },
            &mut remote,
        )
        .await;
    }

    pub fn close(&self) {
        self.conns.lock().abort_all();
    }
}

/// Counts what passes through the local side of a tunnel.
struct Counted<'a, S> {
    io: S,
    tunnel: &'a Tunnel,
}

impl<S: AsyncRead + Unpin> AsyncRead for Counted<'_, S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut task::Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let r = Pin::new(&mut self.io).poll_read(cx, buf);
        let n = buf.filled().len() - before;
        self.tunnel.up.fetch_add(n as u64, Relaxed);
        r
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Counted<'_, S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut task::Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        let r = Pin::new(&mut self.io).poll_write(cx, buf);
        if let Poll::Ready(Ok(n)) = &r {
            self.tunnel.down.fetch_add(*n as u64, Relaxed);
        }
        r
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

pub fn forward_task_id(host_id: &str, forward_id: &str) -> String {
    format!("fwd:{host_id}:{forward_id}")
}

fn running(state: &AppState, task_id: &str) -> bool {
    state
        .tasks
        .lock()
        .get(task_id)
        .is_some_and(|h| !h.is_finished())
}

pub fn forward_active(state: &AppState, host_id: &str, forward_id: &str) -> bool {
    running(state, &forward_task_id(host_id, forward_id))
}

/// (host id, forward id) of every running forward.
pub fn active_forwards(state: &AppState) -> Vec<(String, String)> {
    state
        .tasks
        .lock()
        .iter()
        .filter(|(k, h)| k.starts_with("fwd:") && !h.is_finished())
        .filter_map(|(k, _)| {
            let mut parts = k.splitn(3, ':').skip(1);
            Some((parts.next()?.to_string(), parts.next()?.to_string()))
        })
        .collect()
}

pub fn list(state: &AppState) -> Vec<TunnelView> {
    let all: Vec<_> = state
        .tunnels
        .lock()
        .iter()
        .map(|(k, t)| (k.clone(), t.clone()))
        .collect();
    let mut v: Vec<TunnelView> = all
        .iter()
        .filter(|(id, _)| running(state, id))
        .map(|(id, t)| t.view(id))
        .collect();
    v.sort_by(|a, b| b.uptime.cmp(&a.uptime).then(a.id.cmp(&b.id)));
    v
}

/// Tell the UI and the tray that a tunnel started or stopped.
pub fn changed(app: &AppHandle) {
    let _ = app.emit("forwards-changed", ());
    crate::tray::refresh(app);
}

/// Where connections accepted on this computer go.
#[derive(Clone)]
pub enum Target {
    Fixed(String, u16),
    /// Each connection says so itself (SOCKS5).
    Socks,
}

/// Accept loop shared by saved forwards, one-off tunnels and databases: each
/// connection is relayed through the host's pooled SSH connection,
/// reconnecting transparently if it dropped.
pub fn spawn_forward_loop(
    app: AppHandle,
    task_id: String,
    listener: TcpListener,
    target: Target,
    tunnel: Tunnel,
) {
    let tunnel = Arc::new(tunnel);
    let (t, a) = (tunnel.clone(), app.clone());
    let h = tokio::spawn(async move {
        loop {
            let (sock, peer) = match listener.accept().await {
                Ok(c) => c,
                Err(e) => {
                    // Out of file handles, or the peer gave up: both pass.
                    log::warn!("tunnel accept: {e}");
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    continue;
                }
            };
            let _ = sock.set_nodelay(true);
            t.spawn(serve(a.clone(), t.clone(), sock, peer, target.clone()));
        }
    });
    let state = app.state::<AppState>();
    state.add_task(task_id.clone(), h.abort_handle());
    register(&state, task_id, tunnel);
}

fn register(state: &AppState, task_id: String, tunnel: Arc<Tunnel>) {
    if let Some(old) = state.tunnels.lock().insert(task_id, tunnel) {
        old.close();
    }
}

async fn serve(
    app: AppHandle,
    t: Arc<Tunnel>,
    mut sock: TcpStream,
    peer: std::net::SocketAddr,
    target: Target,
) -> Result<()> {
    let socks = matches!(target, Target::Socks);
    let (host, port) = match target {
        Target::Fixed(h, p) => (h, p),
        Target::Socks => tokio::time::timeout(Duration::from_secs(20), socks_request(&mut sock))
            .await
            .map_err(|_| anyhow!("a program connected but sent no SOCKS5 request"))??,
    };
    let opened = async {
        let conn = get_conn(app, t.host_id.clone(), 0).await?;
        let ch = conn
            .handle
            .channel_open_direct_tcpip(
                host.clone(),
                port as u32,
                peer.ip().to_string(),
                peer.port() as u32,
            )
            .await
            .map_err(|e| anyhow!("{} could not reach {host}:{port}: {e}", conn.host.name))?;
        anyhow::Ok((conn, ch))
    }
    .await;
    if socks {
        // 0 = connected, 5 = refused; the bound address isn't meaningful here.
        let code = if opened.is_ok() { 0 } else { 5 };
        sock.write_all(&[5, code, 0, 1, 0, 0, 0, 0, 0, 0]).await?;
    }
    let (_conn, ch) = opened?;
    t.relay(sock, ch.into_stream()).await;
    Ok(())
}

/// Server side of SOCKS5: no login (it only listens on 127.0.0.1), CONNECT only.
async fn socks_request<S: AsyncRead + AsyncWrite + Unpin>(s: &mut S) -> Result<(String, u16)> {
    let mut h = [0u8; 2];
    s.read_exact(&mut h).await?;
    if h[0] != 5 {
        bail!("a program used this SOCKS5 proxy with another protocol (choose SOCKS5 in it)");
    }
    let mut methods = vec![0u8; h[1] as usize];
    s.read_exact(&mut methods).await?;
    if !methods.contains(&0) {
        s.write_all(&[5, 0xff]).await?;
        bail!("a program insisted on a SOCKS5 login; this proxy needs none");
    }
    s.write_all(&[5, 0]).await?;
    let mut r = [0u8; 4];
    s.read_exact(&mut r).await?;
    let host = match r[3] {
        1 => {
            let mut a = [0u8; 4];
            s.read_exact(&mut a).await?;
            std::net::Ipv4Addr::from(a).to_string()
        }
        4 => {
            let mut a = [0u8; 16];
            s.read_exact(&mut a).await?;
            std::net::Ipv6Addr::from(a).to_string()
        }
        3 => {
            let n = s.read_u8().await?;
            let mut a = vec![0u8; n as usize];
            s.read_exact(&mut a).await?;
            String::from_utf8(a).context("invalid host name in a SOCKS5 request")?
        }
        _ => bail!("invalid SOCKS5 request"),
    };
    let port = s.read_u16().await?;
    if r[1] != 1 {
        s.write_all(&[5, 7, 0, 1, 0, 0, 0, 0, 0, 0]).await?;
        bail!("a program asked this SOCKS5 proxy for something other than a TCP connection");
    }
    Ok((host, port))
}

/// Start a saved forward. Returns its task id.
pub async fn start_forward(app: AppHandle, host_id: String, fwd: PortForward) -> Result<String> {
    let task_id = forward_task_id(&host_id, &fwd.id);
    if forward_active(&app.state::<AppState>(), &host_id, &fwd.id) {
        return Ok(task_id);
    }
    // Connect first so auth problems surface now rather than on first use.
    let conn = get_conn(app.clone(), host_id.clone(), 0).await?;
    if fwd.kind == ForwardKind::Remote {
        start_remote(&app, &task_id, conn, &fwd).await?;
        changed(&app);
        return Ok(task_id);
    }
    drop(conn);
    let listener = TcpListener::bind(("127.0.0.1", fwd.local_port))
        .await
        .with_context(|| format!("port {} is not available on 127.0.0.1", fwd.local_port))?;
    let (kind, target) = if fwd.kind == ForwardKind::Dynamic {
        (TunnelKind::Dynamic, Target::Socks)
    } else {
        (
            TunnelKind::Local,
            Target::Fixed(fwd.remote_host.clone(), fwd.remote_port),
        )
    };
    let tunnel = Tunnel::new(
        &host_id,
        kind,
        &fwd.id,
        fwd.local_port,
        (&fwd.remote_host, fwd.remote_port),
    );
    spawn_forward_loop(app.clone(), task_id.clone(), listener, target, tunnel);
    changed(&app);
    Ok(task_id)
}

/// Open a one-off tunnel to a port on the server (or one it can see), on the
/// same port here when that is free. Returns the local port.
pub async fn open_adhoc(app: AppHandle, host_id: String, host: String, port: u16) -> Result<u16> {
    let host = crate::store::address::clean_host(&host)?.host;
    if port == 0 {
        bail!("a tunnel needs a port");
    }
    let state = app.state::<AppState>();
    let existing = list(&state).into_iter().find(|t| {
        t.host_id == host_id
            && t.kind == TunnelKind::Local
            && t.remote_host == host
            && t.remote_port == port
    });
    if let Some(t) = existing {
        return Ok(t.local_port);
    }
    drop(get_conn(app.clone(), host_id.clone(), 0).await?);
    let same = if port >= 1024 {
        TcpListener::bind(("127.0.0.1", port)).await.ok()
    } else {
        None
    };
    let listener = match same {
        Some(l) => l,
        None => TcpListener::bind(("127.0.0.1", 0)).await?,
    };
    let local = listener.local_addr()?.port();
    let id = format!("once-{}", uuid::Uuid::new_v4().simple());
    let tunnel = Tunnel::new(&host_id, TunnelKind::Local, &id, local, (&host, port));
    spawn_forward_loop(
        app.clone(),
        forward_task_id(&host_id, &id),
        listener,
        Target::Fixed(host, port),
        tunnel,
    );
    changed(&app);
    Ok(local)
}

pub fn stop(app: &AppHandle, task_id: &str) -> bool {
    let stopped = app.state::<AppState>().cancel_task(task_id);
    changed(app);
    stopped
}

/// Stop a host's tunnels. Remote forwards hold the connection open and restore
/// it when it drops, so at least those must end before a host is disconnected
/// on purpose.
pub fn stop_for_host(app: &AppHandle, host_id: &str, remote_only: bool) {
    let state = app.state::<AppState>();
    let ids: Vec<String> = state
        .tunnels
        .lock()
        .iter()
        .filter(|(_, t)| t.host_id == host_id && (!remote_only || t.kind == TunnelKind::Remote))
        .map(|(k, _)| k.clone())
        .collect();
    for id in &ids {
        state.cancel_task(id);
    }
    if !ids.is_empty() {
        changed(app);
    }
}

// ---------- remote forwards (-R) ----------

/// The server listens for as long as this lives.
struct Listening {
    conn: Arc<SshConn>,
    address: String,
    port: u16,
}

impl Listening {
    async fn start(conn: Arc<SshConn>, t: &Arc<Tunnel>) -> Result<Listening> {
        let (address, port) = (t.remote_host.clone(), t.remote_port);
        {
            let mut m = conn.shared.remote.lock();
            if m.contains_key(&port) {
                bail!("port {port} on {} is already forwarded", conn.host.name);
            }
            // Before asking: connections can arrive before the answer does.
            m.insert(port, t.clone());
        }
        let l = Listening {
            conn,
            address,
            port,
        };
        l.conn
            .handle
            .tcpip_forward(l.address.clone(), port as u32)
            .await
            .map_err(|e| {
                anyhow!(
                    "{} refused to listen on {}:{port} ({e}). The port may be in use, below 1024, or forwarding may be turned off there (AllowTcpForwarding).",
                    l.conn.host.name,
                    l.address
                )
            })?;
        Ok(l)
    }
}

impl Drop for Listening {
    fn drop(&mut self) {
        self.conn.shared.remote.lock().remove(&self.port);
        let (conn, address, port) = (self.conn.clone(), self.address.clone(), self.port);
        tauri::async_runtime::spawn(async move {
            let _ = conn.handle.cancel_tcpip_forward(address, port as u32).await;
        });
    }
}

/// Whether trying again later can help. Never after a refused login or key,
/// which could lock the account or keep asking the user.
fn worth_retrying(e: &anyhow::Error) -> bool {
    let s = format!("{e:#}");
    e.chain().any(|c| c.is::<std::io::Error>())
        || s.contains("timed out")
        || s.contains("pre-connect command")
        || s.contains("refused to listen")
}

async fn start_remote(
    app: &AppHandle,
    task_id: &str,
    conn: Arc<SshConn>,
    fwd: &PortForward,
) -> Result<()> {
    let host_id = conn.host.id.clone();
    let tunnel = Arc::new(Tunnel::new(
        &host_id,
        TunnelKind::Remote,
        &fwd.id,
        fwd.local_port,
        (&fwd.remote_host, fwd.remote_port),
    ));
    let mut listening = Some(Listening::start(conn, &tunnel).await?);
    let (a, t) = (app.clone(), tunnel.clone());
    let h = tokio::spawn(async move {
        while let Some(l) = listening.take() {
            while !l.conn.is_closed() {
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
            drop(l);
            *t.error.lock() = Some("connection lost; reconnecting".into());
            for wait in [1, 2, 5, 10].into_iter().chain(std::iter::repeat(30)) {
                tokio::time::sleep(Duration::from_secs(wait)).await;
                let r = match get_conn(a.clone(), host_id.clone(), 0).await {
                    Ok(c) => Listening::start(c, &t).await,
                    Err(e) => Err(e),
                };
                match r {
                    Ok(l) => {
                        *t.error.lock() = None;
                        listening = Some(l);
                        break;
                    }
                    Err(e) if worth_retrying(&e) => {
                        *t.error.lock() = Some(format!("reconnecting: {e:#}"));
                    }
                    Err(e) => {
                        let _ = a.emit(
                            "app-error",
                            format!("Remote forward on port {} stopped: {e:#}", t.remote_port),
                        );
                        break;
                    }
                }
            }
        }
        changed(&a);
    });
    let state = app.state::<AppState>();
    state.add_task(task_id.into(), h.abort_handle());
    register(&state, task_id.into(), tunnel);
    Ok(())
}

/// A connection arrived at a port the server listens on for us.
pub fn accept_remote(
    t: Arc<Tunnel>,
    channel: russh::Channel<russh::client::Msg>,
    reply: russh::client::ChannelOpenHandle,
) {
    let tunnel = t.clone();
    t.spawn(async move {
        let port = tunnel.local_port;
        match TcpStream::connect(("127.0.0.1", port)).await {
            Ok(sock) => {
                let _ = sock.set_nodelay(true);
                reply.accept().await;
                tunnel.relay(sock, channel.into_stream()).await;
                Ok(())
            }
            Err(e) => {
                reply.reject(russh::ChannelOpenFailure::ConnectFailed).await;
                Err(anyhow!(
                    "nothing answered on this computer's port {port}: {e}"
                ))
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn socks_server_reads_names_and_refuses_others() {
        let (mut a, mut b) = tokio::io::duplex(256);
        a.write_all(&[5, 2, 2, 0, 5, 1, 0, 3, 6]).await.unwrap();
        a.write_all(b"db.lan\x15\x38").await.unwrap();
        assert_eq!(
            socks_request(&mut b).await.unwrap(),
            ("db.lan".into(), 5432)
        );
        let mut r = [0u8; 2];
        a.read_exact(&mut r).await.unwrap();
        assert_eq!(r, [5, 0]);
        // SOCKS4 and BIND.
        let (mut a, mut b) = tokio::io::duplex(256);
        a.write_all(&[4, 1]).await.unwrap();
        assert!(socks_request(&mut b).await.is_err());
        let (mut a, mut b) = tokio::io::duplex(256);
        a.write_all(&[5, 1, 0, 5, 2, 0, 1, 1, 2, 3, 4, 0, 80])
            .await
            .unwrap();
        assert!(socks_request(&mut b).await.is_err());
    }

    #[tokio::test]
    async fn relays_are_counted_and_end_with_the_tunnel() {
        let t = Arc::new(Tunnel::new("h", TunnelKind::Local, "f", 1, ("x", 2)));
        let (mut app, local) = tokio::io::duplex(64);
        let (remote, mut srv) = tokio::io::duplex(64);
        let t2 = t.clone();
        t.spawn(async move {
            t2.relay(local, remote).await;
            Ok(())
        });
        app.write_all(b"hello").await.unwrap();
        let mut b = [0u8; 5];
        srv.read_exact(&mut b).await.unwrap();
        srv.write_all(b"ok").await.unwrap();
        app.read_exact(&mut b[..2]).await.unwrap();
        let v = t.view("id");
        assert_eq!((v.up, v.down, v.open, v.total), (5, 2, 1, 1));
        t.close();
        assert_eq!(app.read(&mut b).await.unwrap(), 0);
        assert_eq!(t.view("id").open, 0);
    }

    #[test]
    fn refused_logins_are_not_retried() {
        let io = anyhow::Error::from(std::io::Error::other("x")).context("connecting");
        assert!(worth_retrying(&io));
        assert!(!worth_retrying(&anyhow!(
            "password authentication failed for x"
        )));
        assert!(!worth_retrying(&anyhow!(
            "unlock the vault to use stored credentials"
        )));
    }
}
