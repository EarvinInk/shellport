//! End-to-end connection tests against a real OpenSSH server.
//! Run with `dev/live-test.sh`, which prepares everything they need.

use super::{algorithms::Preset, connect, get_conn, keysetup, tunnels, SshConn};
use crate::secret_source::{SecretSource, SourceKind};
use crate::state::AppState;
use crate::store::hosts::{AuthMethod, ForwardKind, Host, PortForward, Proxy};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

fn dir() -> String {
    std::env::var("LIVE_DIR").expect("run dev/live-test.sh")
}

fn save(app: &AppHandle, f: impl FnOnce(&mut Host)) -> Host {
    let mut h = Host::blank("live".into());
    h.hostname = "127.0.0.1".into();
    h.port = 2299;
    h.username = "test".into();
    h.auth = key("plain");
    f(&mut h);
    app.state::<AppState>().hosts.lock().upsert(h).unwrap()
}

fn key(name: &str) -> AuthMethod {
    AuthMethod::KeyFile {
        path: format!("~/.ssh/{name}"),
        passphrase_secret_id: None,
        passphrase_source: None,
    }
}

async fn open(app: &AppHandle, h: &Host) -> anyhow::Result<Arc<SshConn>> {
    tokio::time::timeout(
        Duration::from_secs(30),
        connect(app.clone(), h.id.clone(), 0),
    )
    .await?
}

async fn works(app: &AppHandle, what: &str, h: &Host) {
    let c = open(app, h)
        .await
        .unwrap_or_else(|e| panic!("{what}: {e:#}"));
    assert_eq!(c.exec_capture("whoami").await.unwrap(), "test\n", "{what}");
    println!("ok: {what}");
}

async fn fails(app: &AppHandle, what: &str, h: &Host, why: &str) {
    let e = format!("{:#}", open(app, h).await.err().expect(what));
    assert!(e.contains(why), "{what}: {e}");
    println!("ok: {what}: {e}");
}

fn fwd(id: &str, kind: ForwardKind, local: u16, host: &str, port: u16) -> PortForward {
    PortForward {
        id: id.into(),
        kind,
        local_port: local,
        remote_host: host.into(),
        remote_port: port,
        auto_start: false,
    }
}

async fn echoes(s: &mut TcpStream, text: &[u8]) {
    s.write_all(text).await.unwrap();
    let mut b = vec![0u8; text.len()];
    tokio::time::timeout(Duration::from_secs(10), s.read_exact(&mut b))
        .await
        .expect("no echo")
        .unwrap();
    assert_eq!(b, text);
}

/// Output of a command run in a terminal-like session, with what it shares.
async fn shell(c: &SshConn, cmd: &str) -> String {
    let mut ch = c.handle.channel_open_session().await.unwrap();
    c.share_with(&ch).await.unwrap();
    ch.exec(true, cmd).await.unwrap();
    let mut out = Vec::new();
    while let Some(m) = ch.wait().await {
        match m {
            russh::ChannelMsg::Data { data } | russh::ChannelMsg::ExtendedData { data, .. } => {
                out.extend_from_slice(&data)
            }
            _ => {}
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[test]
#[ignore = "needs dev/live-test.sh"]
fn live_connections() {
    let mut ctx = tauri::generate_context!();
    ctx.config_mut().app.windows.clear();
    let app = tauri::Builder::default()
        .any_thread()
        .manage(AppState::new().unwrap())
        .build(ctx)
        .unwrap();
    let app = app.handle().clone();
    crate::clipboard::live::wipes_only_its_own_text();
    tauri::async_runtime::block_on(async {
        logins(&app).await;
        routes(&app).await;
        forwards(&app).await;
        sharing(&app).await;
        algorithms(&app).await;
        sources(&app).await;
        key_setup(&app).await;
    });
}

async fn logins(app: &AppHandle) {
    // Port 2299's host key is only known through its certificate, and nobody
    // answers prompts here, so each of these also checks host certificates.
    works(app, "key file, host certificate", &save(app, |_| {})).await;
    works(
        app,
        "ed25519 certificate",
        &save(app, |h| h.auth = key("cert_ed")),
    )
    .await;
    works(
        app,
        "rsa certificate",
        &save(app, |h| h.auth = key("cert_rsa")),
    )
    .await;
    fails(
        app,
        "expired certificate",
        &save(app, |h| h.auth = key("cert_old")),
        "has expired",
    )
    .await;
    let other = save(app, |h| {
        h.certificate_file = Some("~/.ssh/cert_ed-cert.pub".into())
    });
    fails(app, "another key's certificate", &other, "different key").await;
    works(app, "ssh-agent", &save(app, |h| h.auth = AuthMethod::Agent)).await;

    let real = std::env::var("SSH_AUTH_SOCK").unwrap();
    std::env::set_var("SSH_AUTH_SOCK", std::env::var("SK_SOCK").unwrap());
    works(
        app,
        "security key (pretend)",
        &save(app, |h| h.auth = AuthMethod::Agent),
    )
    .await;
    std::env::set_var("SSH_AUTH_SOCK", real);
}

async fn routes(app: &AppHandle) {
    let cmd = |c: &str| Some(Proxy::Command { command: c.into() });
    works(
        app,
        "ProxyCommand",
        &save(app, |h| h.proxy = cmd("nc %h %p")),
    )
    .await;
    let bad = save(app, |h| {
        h.proxy = cmd("sh -c 'echo no route today >&2; exit 1'")
    });
    fails(app, "failing ProxyCommand", &bad, "no route today").await;
    fails(
        app,
        "missing ProxyCommand",
        &save(app, |h| h.proxy = cmd("no-such-x")),
        "not found",
    )
    .await;
    let hook = |c: &str| {
        save(app, |h| {
            h.pre_connect = Some(c.into());
            h.name = "hooked; $(id)".into();
        })
    };
    works(
        app,
        "pre-connect command",
        &hook("sh -c 'test \"$SHELLPORT_PORT\" = 2299'"),
    )
    .await;
    fails(
        app,
        "pre-connect failure",
        &hook("sh -c 'echo VPN is down; exit 1'"),
        "VPN is down",
    )
    .await;
    // Through our own SOCKS5 tunnel, so both ends are tested at once.
    let gate = save(app, |h| {
        h.forwards = vec![fwd("d", ForwardKind::Dynamic, 47081, "", 0)]
    });
    let id = tunnels::start_forward(app.clone(), gate.id.clone(), gate.forwards[0].clone())
        .await
        .unwrap();
    let via = |port| {
        save(app, |h| {
            h.port = port;
            h.proxy = Some(Proxy::Socks5 {
                address: "127.0.0.1".into(),
                port: 47081,
                username: None,
                password_secret_id: None,
            })
        })
    };
    let inside = via(22);
    // Port 22 inside the container is the same server.
    works(app, "SOCKS5 proxy and tunnel", &inside).await;
    fails(app, "SOCKS5 refusal", &via(9), "connection refused").await;
    assert!(tunnels::stop(app, &id));
    assert!(TcpStream::connect("127.0.0.1:47081").await.is_err());
    let _ = get_conn(app.clone(), gate.id, 0).await.unwrap();
}

async fn forwards(app: &AppHandle) {
    let state = app.state::<AppState>();
    let h = save(app, |h| {
        h.forwards = vec![
            fwd("l", ForwardKind::Local, 47001, "127.0.0.1", 7000),
            fwd("r", ForwardKind::Remote, 47002, "127.0.0.1", 7002),
        ]
    });
    let start = |i: usize| tunnels::start_forward(app.clone(), h.id.clone(), h.forwards[i].clone());
    let view = || serde_json::to_value(tunnels::list(&state)).unwrap();

    let id = start(0).await.unwrap();
    let mut s = TcpStream::connect("127.0.0.1:47001").await.unwrap();
    echoes(&mut s, b"hello").await;
    let v = &view()[0];
    assert_eq!(
        (&v["up"], &v["down"], &v["open"]),
        (&5.into(), &5.into(), &1.into()),
        "{v}"
    );
    assert!(tunnels::stop(app, &id));
    assert_eq!(
        s.read(&mut [0u8; 8]).await.unwrap_or(0),
        0,
        "stop closes open connections"
    );
    println!("ok: local forward, traffic counts, stop");

    let port = tunnels::open_adhoc(app.clone(), h.id.clone(), "127.0.0.1".into(), 7000)
        .await
        .unwrap();
    echoes(
        &mut TcpStream::connect(("127.0.0.1", port)).await.unwrap(),
        b"once",
    )
    .await;
    let again = tunnels::open_adhoc(app.clone(), h.id.clone(), "127.0.0.1".into(), 7000).await;
    assert_eq!(again.unwrap(), port, "the same tunnel is reused");
    println!("ok: one-off tunnel on {port}");

    // -R: something on the server talks to an echo server here.
    let here = TcpListener::bind("127.0.0.1:47002").await.unwrap();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = here.accept().await {
            tokio::spawn(async move {
                let (mut r, mut w) = s.split();
                let _ = tokio::io::copy(&mut r, &mut w).await;
            });
        }
    });
    let id = start(1).await.unwrap();
    const ASK: &str = "echo ping | nc -w 2 127.0.0.1 7002";
    let c = get_conn(app.clone(), h.id.clone(), 0).await.unwrap();
    assert_eq!(c.exec_capture(ASK).await.unwrap(), "ping\n");
    println!("ok: remote forward");
    // A dropped connection comes back by itself.
    let _ = c
        .handle
        .disconnect(russh::Disconnect::ByApplication, "", "en")
        .await;
    let probe = save(app, |_| {});
    let other = open(app, &probe).await.unwrap();
    let mut back = false;
    for _ in 0..20 {
        tokio::time::sleep(Duration::from_secs(1)).await;
        if other.exec_capture(ASK).await.is_ok_and(|o| o == "ping\n") {
            back = true;
            break;
        }
    }
    assert!(back, "remote forward did not return: {}", view());
    println!("ok: remote forward returns after a drop");
    // Taken port: a clear error, and nothing left behind.
    let rival = save(app, |h| {
        h.forwards = vec![fwd("x", ForwardKind::Remote, 1, "127.0.0.1", 7002)]
    });
    let e = tunnels::start_forward(app.clone(), rival.id.clone(), rival.forwards[0].clone())
        .await
        .unwrap_err();
    assert!(e.to_string().contains("refused to listen"), "{e:#}");
    tunnels::stop(app, &id);
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(
        other.exec_capture(ASK).await.is_ok_and(|o| o.is_empty())
            || other.exec_capture(ASK).await.is_err()
    );
    println!("ok: remote forward stops");
    tunnels::stop_for_host(app, &h.id, false);
    assert_eq!(view().as_array().unwrap().len(), 0);
}

async fn sharing(app: &AppHandle) {
    let off = open(app, &save(app, |_| {})).await.unwrap();
    assert_eq!(
        shell(&off, "echo \"[$SSH_AUTH_SOCK$DISPLAY]\"").await,
        "[]\n"
    );
    let on = save(app, |h| {
        h.agent_forward = true;
        h.x11_forward = true;
    });
    let on = open(app, &on).await.unwrap();
    let keys = shell(&on, "ssh-add -l").await;
    assert!(keys.contains("ED25519"), "{keys}");
    println!("ok: agent forwarding only where turned on");
    let x = shell(&on, "xdpyinfo | head -3").await;
    assert!(x.contains("name of display"), "{x}");
    println!("ok: X11 forwarding");
}

async fn algorithms(app: &AppHandle) {
    let with = |port, preset| {
        save(app, |h| {
            h.port = port;
            h.algorithms.preset = preset;
        })
    };
    fails(
        app,
        "old server, default",
        &with(2298, Preset::Default),
        "Compatible preset",
    )
    .await;
    works(
        app,
        "old server, compatible",
        &with(2298, Preset::Compatible),
    )
    .await;
    works(app, "modern server, secure", &with(2299, Preset::Secure)).await;
}

async fn sources(app: &AppHandle) {
    let with = |kind, reference: &str| {
        save(app, |h| {
            h.auth = AuthMethod::Password {
                secret_id: None,
                source: Some(SecretSource {
                    kind,
                    reference: reference.into(),
                    database: (kind == SourceKind::Keepassxc).then(|| "/x.kdbx".into()),
                }),
            }
        })
    };
    works(app, "pass", &with(SourceKind::Pass, "servers/live")).await;
    fails(
        app,
        "pass, missing entry",
        &with(SourceKind::Pass, "nope"),
        "not in the password store",
    )
    .await;
    works(
        app,
        "1Password (stand-in)",
        &with(SourceKind::Onepassword, "op://v/live/password"),
    )
    .await;
    works(
        app,
        "keyring (stand-in)",
        &with(SourceKind::Keyring, "service=live"),
    )
    .await;

    // Someone answers the unlock questions: first wrongly, then right.
    let answers = Arc::new(parking_lot::Mutex::new(vec!["master", "wrong"]));
    let (a, left) = (app.clone(), answers.clone());
    let clerk = tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let mut m = a
                .state::<AppState>()
                .auth_pending
                .lock()
                .drain()
                .collect::<Vec<_>>();
            if let Some((_, tx)) = m.pop() {
                let _ = tx.send(left.lock().pop().map(|s| vec![s.to_string()]));
            }
        }
    });
    let k = with(SourceKind::Keepassxc, "live");
    fails(
        app,
        "KeePassXC (stand-in), wrong password",
        &k,
        "Invalid credentials",
    )
    .await;
    works(app, "KeePassXC (stand-in)", &k).await;
    works(app, "KeePassXC, not asked twice", &k).await;
    answers.lock().push("master");
    let b = with(SourceKind::Bitwarden, "live");
    works(app, "Bitwarden (stand-in)", &b).await;
    works(app, "Bitwarden, not asked twice", &b).await;
    clerk.abort();
}

async fn key_setup(app: &AppHandle) {
    let state = app.state::<AppState>();
    let h = save(app, |h| {
        h.auth = AuthMethod::Password {
            secret_id: None,
            source: Some(SecretSource {
                kind: SourceKind::Pass,
                reference: "servers/live".into(),
                database: None,
            }),
        }
    });
    let e = keysetup::setup(app, &h.id).await.unwrap_err();
    assert!(e.to_string().contains("unlock the vault"), "{e:#}");
    state
        .vault
        .lock()
        .create("live test vault", Default::default())
        .unwrap();
    let before = get_conn(app.clone(), h.id.clone(), 0).await.unwrap();
    let count = "wc -l < ~/.ssh/authorized_keys";
    let n: usize = before
        .exec_capture(count)
        .await
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    let h = keysetup::setup(app, &h.id).await.unwrap();
    assert!(matches!(
        h.auth,
        AuthMethod::VaultKey { secret_id: Some(_) }
    ));
    works(app, "key setup, then login with the new key", &h).await;
    let after: usize = before
        .exec_capture(count)
        .await
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert_eq!(after, n + 1);
    assert!(std::path::Path::new(&dir()).join("cfg/vault.bin").exists());
}
