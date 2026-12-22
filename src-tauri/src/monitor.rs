//! System monitor: one short read of `/proc` (plus `df`, `ps` and `ss`) per
//! refresh, over the connection that is already open. Nothing is installed or
//! left running on the server, and nothing is read unless the UI asks.
//!
//! Counters are returned as they are; the UI turns two samples into rates.

use crate::docker::shell_quote;
use crate::state::AppState;
use anyhow::{anyhow, bail, Context, Result};
use serde::Serialize;
use std::collections::HashMap;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::time::Duration;
use tauri::{AppHandle, Manager};

const LIMIT: Duration = Duration::from_secs(12);
/// Longest command line kept per process.
const MAX_ARGS: usize = 300;

#[derive(Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Sample {
    pub uptime: f64,
    pub hostname: String,
    pub os: String,
    pub kernel: String,
    pub load: [f64; 3],
    /// The first is all cores together.
    pub cpus: Vec<Cpu>,
    pub mem: Mem,
    pub filesystems: Vec<Fs>,
    pub disks: Vec<Disk>,
    pub nets: Vec<Net>,
    pub processes: Option<Vec<Process>>,
    pub connections: Option<Vec<Connection>>,
}

/// Clock ticks since boot.
#[derive(Serialize, Default, Debug, PartialEq)]
pub struct Cpu {
    pub total: u64,
    pub idle: u64,
    pub iowait: u64,
    pub steal: u64,
}

/// Bytes.
#[derive(Serialize, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Mem {
    pub total: u64,
    pub available: u64,
    pub swap_total: u64,
    pub swap_free: u64,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Fs {
    pub device: String,
    pub mount: String,
    pub total: u64,
    pub used: u64,
    pub available: u64,
}

/// Bytes since boot.
#[derive(Serialize, Debug, PartialEq)]
pub struct Disk {
    pub name: String,
    pub read: u64,
    pub written: u64,
}

/// Bytes since boot.
#[derive(Serialize, Debug, PartialEq)]
pub struct Net {
    pub name: String,
    pub rx: u64,
    pub tx: u64,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Process {
    pub pid: u32,
    pub user: String,
    pub name: String,
    pub command: String,
    pub state: String,
    /// CPU ticks used since the process started.
    pub ticks: u64,
    /// Bytes.
    pub memory: u64,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Connection {
    pub proto: String,
    pub state: String,
    pub local: String,
    pub peer: String,
    /// Only for processes the login user may inspect.
    pub process: Option<String>,
}

const BASE: &str = r#"export LC_ALL=C
[ -r /proc/stat ] || { echo "@@unsupported"; exit 0; }
echo "@@uptime"; cat /proc/uptime
echo "@@host"; cat /proc/sys/kernel/hostname; uname -r
echo "@@os"; cat /etc/os-release 2>/dev/null
echo "@@load"; cat /proc/loadavg
echo "@@cpu"; grep '^cpu' /proc/stat
echo "@@mem"; cat /proc/meminfo
echo "@@df"; df -Pkl 2>/dev/null || df -Pk 2>/dev/null
echo "@@disk"; cat /proc/diskstats 2>/dev/null
echo "@@net"; cat /proc/net/dev
"#;

const PROCESSES: &str = r#"echo "@@page"; getconf PAGESIZE 2>/dev/null || echo 4096
echo "@@ps"; ps -eo pid,user:32,args 2>/dev/null || ps -o pid,user,args 2>/dev/null
echo "@@stat"; cat /proc/[0-9]*/stat 2>/dev/null
"#;

const CONNECTIONS: &str = r#"if command -v ss >/dev/null 2>&1; then echo "@@ss"; ss -tunap 2>/dev/null
else for p in tcp tcp6 udp udp6; do echo "@@$p"; cat /proc/net/$p 2>/dev/null; done; fi
"#;

/// Read `host_id` (None: this computer) once. Uses only a connection that is
/// already open, so an idle panel never logs in by itself.
pub async fn sample(
    app: &AppHandle,
    host_id: Option<&str>,
    processes: bool,
    connections: bool,
) -> Result<Sample> {
    let script = format!(
        "{BASE}{}{}true",
        if processes { PROCESSES } else { "" },
        if connections { CONNECTIONS } else { "" },
    );
    let out = match host_id {
        None => run_local(&script).await?,
        Some(id) => {
            let conn = app
                .state::<AppState>()
                .conns
                .lock()
                .await
                .get(id)
                .filter(|c| !c.is_closed())
                .cloned()
                .ok_or_else(|| anyhow!("Not connected. Open a terminal on this host first."))?;
            conn.exec_script(&script, LIMIT).await?
        }
    };
    parse(&out)
}

async fn run_local(script: &str) -> Result<String> {
    let mut c = tokio::process::Command::new("sh");
    c.arg("-c")
        .arg(script)
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    let out = tokio::time::timeout(LIMIT, c.output())
        .await
        .context("reading this computer took too long")??;
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// `sh -c` form of a script, whatever the login shell is.
pub fn sh_command(script: &str) -> String {
    format!("sh -c {}", shell_quote(script))
}

fn parse(out: &str) -> Result<Sample> {
    let mut parts: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut cur = "";
    for l in out.lines() {
        if let Some(k) = l.strip_prefix("@@") {
            cur = k;
            parts.entry(k).or_default();
        } else {
            parts.entry(cur).or_default().push(l);
        }
    }
    if parts.contains_key("unsupported") {
        bail!("The monitor needs a Linux server (it reads /proc).");
    }
    let get = |k: &str| parts.get(k).map(Vec::as_slice).unwrap_or_default();
    let cpus: Vec<Cpu> = get("cpu").iter().filter_map(|l| cpu(l)).collect();
    if cpus.is_empty() {
        bail!("The server sent nothing to show (its shell may be restricted).");
    }
    let nums = |l: Option<&&str>| -> Vec<f64> {
        l.map(|l| l.split_whitespace().map_while(|x| x.parse().ok()).collect())
            .unwrap_or_default()
    };
    let load = nums(get("load").first());
    let host = get("host");
    let text = |i: usize| {
        host.get(i)
            .map(|s| s.trim().to_string())
            .unwrap_or_default()
    };
    Ok(Sample {
        uptime: nums(get("uptime").first()).first().copied().unwrap_or(0.0),
        hostname: text(0),
        kernel: text(1),
        os: get("os")
            .iter()
            .find_map(|l| l.strip_prefix("PRETTY_NAME="))
            .map(|v| v.trim_matches(['"', '\'']).to_string())
            .unwrap_or_else(|| "Linux".into()),
        load: std::array::from_fn(|i| load.get(i).copied().unwrap_or(0.0)),
        cpus,
        mem: mem(get("mem")),
        filesystems: filesystems(get("df")),
        disks: disks(get("disk")),
        nets: nets(get("net")),
        processes: parts.contains_key("stat").then(|| {
            let page = get("page")
                .first()
                .and_then(|p| p.trim().parse().ok())
                .unwrap_or(4096);
            processes(get("stat"), get("ps"), page)
        }),
        connections: if parts.contains_key("ss") {
            Some(get("ss").iter().filter_map(|l| ss_line(l)).collect())
        } else if parts.contains_key("tcp") {
            Some(
                ["tcp", "tcp6", "udp", "udp6"]
                    .iter()
                    .flat_map(|p| get(p).iter().filter_map(|l| proc_net_line(p, l)))
                    .collect(),
            )
        } else {
            None
        },
    })
}

fn cpu(l: &str) -> Option<Cpu> {
    // user nice system idle iowait irq softirq steal (guest time is in user).
    let v: Vec<u64> = l
        .split_whitespace()
        .skip(1)
        .take(8)
        .map_while(|x| x.parse().ok())
        .collect();
    (v.len() >= 4).then(|| Cpu {
        total: v.iter().sum(),
        idle: v[3],
        iowait: v.get(4).copied().unwrap_or(0),
        steal: v.get(7).copied().unwrap_or(0),
    })
}

fn mem(lines: &[&str]) -> Mem {
    let kb = |k: &str| {
        lines
            .iter()
            .find_map(|l| l.strip_prefix(k)?.strip_prefix(':'))
            .and_then(|v| v.split_whitespace().next()?.parse::<u64>().ok())
            .map(|v| v * 1024)
    };
    let or0 = |k| kb(k).unwrap_or(0);
    Mem {
        total: or0("MemTotal"),
        // Kernels before 3.14 don't report MemAvailable.
        available: kb("MemAvailable")
            .unwrap_or_else(|| or0("MemFree") + or0("Buffers") + or0("Cached")),
        swap_total: or0("SwapTotal"),
        swap_free: or0("SwapFree"),
    }
}

/// Real disks only, each device once.
fn filesystems(lines: &[&str]) -> Vec<Fs> {
    const VIRTUAL: [&str; 11] = [
        "tmpfs", "devtmpfs", "udev", "overlay", "squashfs", "shm", "none", "efivarfs", "cgroup",
        "run", "dev",
    ];
    let mut v: Vec<Fs> = Vec::new();
    for l in lines {
        let f: Vec<&str> = l.split_whitespace().collect();
        let Some(pct) = f.iter().position(|x| x.ends_with('%')).filter(|i| *i >= 4) else {
            continue;
        };
        let n = |i: usize| f[i].parse::<u64>().map(|k| k * 1024);
        let (Ok(total), Ok(used), Ok(available)) = (n(pct - 3), n(pct - 2), n(pct - 1)) else {
            continue;
        };
        let (device, mount) = (f[..pct - 3].join(" "), f[pct + 1..].join(" "));
        let hidden = VIRTUAL.contains(&device.as_str())
            || device.starts_with("/dev/loop")
            || ["/proc", "/sys", "/dev", "/run", "/snap"]
                .iter()
                .any(|p| mount == *p || mount.starts_with(&format!("{p}/")));
        if total == 0 || (hidden && mount != "/") {
            continue;
        }
        match v.iter_mut().find(|x| x.device == device) {
            // The same device mounted twice: keep the shorter path.
            Some(x) if x.mount.len() > mount.len() => x.mount = mount,
            Some(_) => {}
            None => v.push(Fs {
                device,
                mount,
                total,
                used,
                available,
            }),
        }
    }
    v
}

/// Whole disks, not their partitions or the layers on top of them.
fn disks(lines: &[&str]) -> Vec<Disk> {
    let all: Vec<Disk> = lines
        .iter()
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            let sectors = |i: usize| f.get(i)?.parse::<u64>().ok().map(|s| s * 512);
            Some(Disk {
                name: f.get(2)?.to_string(),
                read: sectors(5)?,
                written: sectors(9)?,
            })
        })
        .filter(|d| {
            !["loop", "ram", "zram", "dm-", "md", "sr", "fd"]
                .iter()
                .any(|p| d.name.starts_with(p))
        })
        .collect();
    let part = |name: &str| {
        all.iter().any(|d| {
            name.strip_prefix(d.name.as_str()).is_some_and(|r| {
                let r = r.strip_prefix('p').unwrap_or(r);
                !r.is_empty() && r.bytes().all(|b| b.is_ascii_digit())
            })
        })
    };
    let keep: Vec<bool> = all.iter().map(|d| !part(&d.name)).collect();
    all.into_iter()
        .zip(keep)
        .filter_map(|(d, k)| k.then_some(d))
        .collect()
}

fn nets(lines: &[&str]) -> Vec<Net> {
    lines
        .iter()
        .filter_map(|l| {
            let (name, rest) = l.split_once(':')?;
            let f: Vec<u64> = rest
                .split_whitespace()
                .map_while(|x| x.parse().ok())
                .collect();
            Some(Net {
                name: name.trim().to_string(),
                rx: *f.first()?,
                tx: *f.get(8)?,
            })
        })
        .filter(|n| n.name != "lo" && !n.name.starts_with("veth"))
        .collect()
}

fn processes(stat: &[&str], ps: &[&str], page: u64) -> Vec<Process> {
    let named: HashMap<u32, (&str, &str)> = ps
        .iter()
        .filter_map(|l| {
            let (pid, rest) = l.trim_start().split_once(char::is_whitespace)?;
            let rest = rest.trim_start();
            let (user, args) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
            Some((pid.parse().ok()?, (user, args.trim())))
        })
        .collect();
    stat.iter()
        .filter_map(|l| {
            // The name is in parentheses and may itself contain some.
            let (head, tail) = l.rsplit_once(')')?;
            let (pid, name) = head.split_once('(')?;
            let pid: u32 = pid.trim().parse().ok()?;
            let f: Vec<&str> = tail.split_whitespace().collect();
            let n = |i: usize| f.get(i)?.parse::<u64>().ok();
            let (user, args) = named.get(&pid).copied().unwrap_or(("", ""));
            Some(Process {
                pid,
                user: user.to_string(),
                name: name.to_string(),
                command: args.chars().take(MAX_ARGS).collect(),
                state: f.first()?.to_string(),
                ticks: n(11)? + n(12)?,
                memory: n(21)? * page,
            })
        })
        .collect()
}

fn ss_line(l: &str) -> Option<Connection> {
    let f: Vec<&str> = l.split_whitespace().collect();
    let proto = *f.first()?;
    if !matches!(proto, "tcp" | "udp") {
        return None;
    }
    Some(Connection {
        proto: proto.into(),
        state: match *f.get(1)? {
            "ESTAB" => "ESTABLISHED",
            // An unconnected UDP socket is waiting for packets.
            "UNCONN" => "LISTEN",
            s => s,
        }
        .into(),
        local: f.get(4)?.to_string(),
        peer: f.get(5)?.to_string(),
        // users:(("nginx",pid=12,fd=6),…)
        process: f
            .get(6..)
            .map(|r| r.join(" "))
            .and_then(|r| Some(r.split_once("((\"")?.1.split_once('"')?.0.to_string())),
    })
}

/// One line of /proc/net/{tcp,udp}{,6}: hexadecimal, words in host order.
fn proc_net_line(proto: &str, l: &str) -> Option<Connection> {
    let f: Vec<&str> = l.split_whitespace().collect();
    let addr = |s: &str| -> Option<String> {
        let (a, p) = s.split_once(':')?;
        let port = u16::from_str_radix(p, 16).ok()?;
        let port = if port == 0 {
            "*".to_string()
        } else {
            port.to_string()
        };
        let mut bytes = Vec::new();
        for w in a.as_bytes().chunks(8) {
            let w = u32::from_str_radix(std::str::from_utf8(w).ok()?, 16).ok()?;
            bytes.extend(w.to_le_bytes());
        }
        Some(match bytes.len() {
            4 => format!(
                "{}:{port}",
                Ipv4Addr::from(<[u8; 4]>::try_from(bytes).ok()?)
            ),
            16 => {
                let ip = Ipv6Addr::from(<[u8; 16]>::try_from(bytes).ok()?);
                format!("[{ip}]:{port}")
            }
            _ => return None,
        })
    };
    let udp = proto.starts_with("udp");
    let state = match (*f.get(3)?, udp) {
        ("07", true) => "LISTEN",
        ("01", _) => "ESTABLISHED",
        ("02", _) => "SYN-SENT",
        ("03", _) => "SYN-RECV",
        ("04", _) => "FIN-WAIT-1",
        ("05", _) => "FIN-WAIT-2",
        ("06", _) => "TIME-WAIT",
        ("08", _) => "CLOSE-WAIT",
        ("09", _) => "LAST-ACK",
        ("0A", _) => "LISTEN",
        ("0B", _) => "CLOSING",
        _ => return None,
    };
    Some(Connection {
        proto: proto.trim_end_matches('6').into(),
        state: state.into(),
        local: addr(f.get(1)?)?,
        peer: addr(f.get(2)?)?,
        process: None,
    })
}

// ---------- command names for suggestions ----------

/// The login shell's PATH (rc files often extend it), then every program in it.
const PATH_COMMANDS: &str = r#"P=$("${SHELL:-/bin/sh}" -lc 'printf "\n@@%s\n" "$PATH"' </dev/null 2>/dev/null | sed -n 's/^@@//p' | tail -n 1)
[ -n "$P" ] || P=$PATH
IFS=:
for d in $P; do
  [ -n "$d" ] || continue
  for f in "$d"/*; do [ -f "$f" ] && [ -x "$f" ] && echo "${f##*/}"; done
done
true"#;

/// Names of the programs on the server's PATH; read once per connection.
pub async fn path_commands(app: &AppHandle, host_id: &str) -> Result<Vec<String>> {
    let conn = crate::ssh::get_conn(app.clone(), host_id.to_string(), 0).await?;
    if !conn.host.suggest_commands {
        bail!("command suggestions are off for {}", conn.host.name);
    }
    conn.commands
        .get_or_try_init(|| async {
            let out = conn
                .exec_script(PATH_COMMANDS, Duration::from_secs(20))
                .await?;
            Ok(command_names(&out))
        })
        .await
        .cloned()
}

fn command_names(out: &str) -> Vec<String> {
    let mut v: Vec<String> = out
        .lines()
        .filter(|n| {
            n.len() >= 2
                && n.len() <= 64
                && n.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._+-".contains(&b))
        })
        .map(String::from)
        .collect();
    v.sort();
    v.dedup();
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_this_computer() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let out = rt
            .block_on(run_local(&format!("{BASE}{PROCESSES}{CONNECTIONS}true")))
            .unwrap();
        let s = parse(&out).unwrap();
        assert!(s.uptime > 0.0 && s.mem.total > s.mem.available);
        assert!(s.cpus.len() >= 2 && s.cpus[0].total >= s.cpus[1].total);
        let me = std::process::id();
        let p = s.processes.unwrap();
        let p = p.iter().find(|p| p.pid == me).unwrap();
        assert!(p.memory > 0 && !p.command.is_empty());
        assert!(s.connections.is_some());
    }

    #[test]
    fn keeps_real_filesystems_once() {
        let v = filesystems(&[
            "Filesystem 1024-blocks Used Available Capacity Mounted on",
            "tmpfs 100 1 99 1% /run",
            "/dev/sda1 1000 400 600 40% /etc/hosts",
            "/dev/sda1 1000 400 600 40% /data disk",
            "/dev/loop3 100 100 0 100% /snap/core",
            "overlay 1000 400 600 40% /",
            "tank/home 50 10 40 20% /home",
        ]);
        let m: Vec<_> = v.iter().map(|f| f.mount.as_str()).collect();
        assert_eq!(m, ["/etc/hosts", "/", "/home"]);
        assert_eq!(v[0].total, 1000 * 1024);
    }

    #[test]
    fn whole_disks_only() {
        let v = disks(&[
            "259 0 nvme0n1 1 0 10 0 1 0 20 0 0 0 0",
            "259 1 nvme0n1p1 1 0 8 0 1 0 8 0 0 0 0",
            "8 0 sda 1 0 2 0 1 0 4 0 0 0 0",
            "8 1 sda1 1 0 2 0 1 0 4 0 0 0 0",
            "7 0 loop0 1 0 2 0 1 0 4 0 0 0 0",
        ]);
        let n: Vec<_> = v.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(n, ["nvme0n1", "sda"]);
        assert_eq!((v[0].read, v[0].written), (5120, 10240));
    }

    #[test]
    fn process_names_with_parentheses() {
        let v = processes(
            &[
                "7 (tmux: (srv) x) S 1 7 7 0 -1 4 1 0 0 0 30 12 0 0 20 0 1 0 5 999 3 0",
                "junk",
            ],
            &["  PID USER     COMMAND", "    7 deploy   tmux new -s srv"],
            4096,
        );
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].name, "tmux: (srv) x");
        assert_eq!((v[0].ticks, v[0].memory), (42, 3 * 4096));
        assert_eq!(
            (v[0].user.as_str(), v[0].command.as_str()),
            ("deploy", "tmux new -s srv")
        );
    }

    #[test]
    fn connections_from_ss_and_proc() {
        let c = ss_line(r#"tcp   LISTEN 0 511 0.0.0.0:80 0.0.0.0:* users:(("nginx",pid=12,fd=6),("nginx",pid=13,fd=6))"#).unwrap();
        assert_eq!(
            (c.local.as_str(), c.process.as_deref()),
            ("0.0.0.0:80", Some("nginx"))
        );
        assert!(ss_line("Netid State Recv-Q").is_none());
        let c = proc_net_line("tcp", "0: 0100007F:1F90 00000000:0000 0A 0 0 0").unwrap();
        assert_eq!(
            (c.local.as_str(), c.peer.as_str()),
            ("127.0.0.1:8080", "0.0.0.0:*")
        );
        let c = proc_net_line(
            "tcp6",
            "0: 00000000000000000000000001000000:0016 00000000000000000000000000000000:0000 0A",
        )
        .unwrap();
        assert_eq!((c.proto.as_str(), c.local.as_str()), ("tcp", "[::1]:22"));
    }

    #[test]
    fn other_systems_get_a_clear_message() {
        assert!(parse("@@unsupported\n")
            .unwrap_err()
            .to_string()
            .contains("Linux"));
        assert!(parse("This account is restricted.\n").is_err());
    }

    #[test]
    fn command_names_are_plain() {
        assert_eq!(
            command_names("ls\ngit\nls\n[\nweird name\n$(id)\ng++\n"),
            ["g++", "git", "ls"]
        );
    }
}
