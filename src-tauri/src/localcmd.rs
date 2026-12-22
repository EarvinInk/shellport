//! Running programs on this computer for connections (pre-connect hooks,
//! ProxyCommand, password managers). Never through a shell: the command line is
//! split into words here, so host details can't be interpreted as commands.

use anyhow::{anyhow, bail, Context, Result};
use parking_lot::Mutex;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use zeroize::Zeroizing;

/// Split a command line into words: spaces, `'…'`, `"…"` and `\`.
/// Shell syntax is refused rather than passed on as if it were an argument.
pub fn split(cmd: &str) -> Result<Vec<String>> {
    if cmd.contains(['\n', '\r', '\0']) {
        bail!("the command must be a single line");
    }
    let mut words = Vec::new();
    let mut word: Option<String> = None;
    let mut chars = cmd.chars();
    while let Some(c) = chars.next() {
        match c {
            ' ' | '\t' => words.extend(word.take()),
            '\'' | '"' => {
                let w = word.get_or_insert_default();
                loop {
                    match chars.next() {
                        None => bail!("the command has an unclosed {c} quote"),
                        Some(q) if q == c => break,
                        Some('\\') if c == '"' => match chars.next() {
                            Some(e @ ('"' | '\\' | '$' | '`')) => w.push(e),
                            Some(e) => w.extend(['\\', e]),
                            None => bail!("the command has an unclosed \" quote"),
                        },
                        Some(x) => w.push(x),
                    }
                }
            }
            '\\' => match chars.next() {
                Some(e) => word.get_or_insert_default().push(e),
                None => bail!("the command ends with a backslash"),
            },
            '|' | ';' | '&' | '<' | '>' | '`' | '$' | '(' | ')' => bail!(
                "\"{c}\" needs a shell, and Shellport runs commands without one; put the command in a script and use the script's path"
            ),
            _ => word.get_or_insert_default().push(c),
        }
    }
    words.extend(word);
    if words.first().is_none_or(|w| w.is_empty()) {
        bail!("the command is empty");
    }
    words[0] = crate::paths::expand_tilde(&words[0])
        .to_string_lossy()
        .into_owned();
    Ok(words)
}

/// A program with a sane environment (an AppImage's private libraries would
/// break other programs), without a terminal, killed when dropped.
pub fn program(argv: &[String]) -> tokio::process::Command {
    let mut c = tokio::process::Command::new(&argv[0]);
    c.args(&argv[1..])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if std::env::var_os("APPDIR").is_some() {
        for k in ["LD_LIBRARY_PATH", "PYTHONHOME", "PYTHONPATH", "PERLLIB"] {
            c.env_remove(k);
        }
    }
    c
}

/// Explain a failed start in plain words.
pub fn spawn_error(program: &str, e: std::io::Error) -> anyhow::Error {
    match e.kind() {
        std::io::ErrorKind::NotFound => anyhow!("{program} was not found on this computer"),
        std::io::ErrorKind::PermissionDenied => anyhow!("{program} is not executable"),
        _ => anyhow!("starting {program}: {e}"),
    }
}

/// The most output kept from a program.
const MAX_OUTPUT: usize = 64 * 1024;

pub type Collected = Arc<Mutex<Zeroizing<Vec<u8>>>>;

/// Keep reading `r` so the program never blocks; only the first part is kept.
pub fn collect<R: AsyncRead + Unpin + Send + 'static>(
    r: Option<R>,
) -> (Collected, tokio::task::JoinHandle<()>) {
    // Allocated once, so no copies of a secret are left behind by growth.
    let out: Collected = Arc::new(Mutex::new(Zeroizing::new(Vec::with_capacity(MAX_OUTPUT))));
    let keep = out.clone();
    let h = tokio::spawn(async move {
        let Some(mut r) = r else { return };
        let mut buf = Zeroizing::new([0u8; 4096]);
        while let Ok(n) = r.read(buf.as_mut()).await {
            if n == 0 {
                break;
            }
            let mut o = keep.lock();
            let room = MAX_OUTPUT - o.len();
            o.extend_from_slice(&buf[..n.min(room)]);
        }
    });
    (out, h)
}

pub struct Finished {
    pub ok: bool,
    pub code: Option<i32>,
    pub stdout: Zeroizing<Vec<u8>>,
    pub stderr: String,
}

/// Run a program to its end. Background processes it leaves behind (a VPN
/// daemon, say) don't hold this up, even if they keep its output open.
pub async fn run(
    argv: &[String],
    env: &[(&str, &str)],
    stdin: Option<&str>,
    timeout: Duration,
) -> Result<Finished> {
    let mut c = program(argv);
    c.envs(env.iter().copied());
    if stdin.is_some() {
        c.stdin(Stdio::piped());
    }
    let mut child = c.spawn().map_err(|e| spawn_error(&argv[0], e))?;
    let (out, out_task) = collect(child.stdout.take());
    let (err, err_task) = collect(child.stderr.take());
    if let (Some(text), Some(mut pipe)) = (stdin, child.stdin.take()) {
        // A program that exits without reading its input isn't an error here.
        let _ = pipe.write_all(text.as_bytes()).await;
        let _ = pipe.write_all(b"\n").await;
    }
    let status = tokio::time::timeout(timeout, child.wait())
        .await
        .map_err(|_| anyhow!("{} took longer than {}s", argv[0], timeout.as_secs()))?
        .with_context(|| format!("running {}", argv[0]))?;
    let _ = tokio::time::timeout(Duration::from_millis(300), async {
        let _ = tokio::join!(out_task, err_task);
    })
    .await;
    let stdout = std::mem::take(&mut *out.lock());
    let stderr = String::from_utf8_lossy(&err.lock()).trim().to_string();
    Ok(Finished {
        ok: status.success(),
        code: status.code(),
        stdout,
        stderr,
    })
}

/// The end of a program's output, short enough for a message.
pub fn tail(s: &str) -> String {
    let lines: Vec<&str> = s.trim().lines().collect();
    let t = lines[lines.len().saturating_sub(12)..].join("\n");
    let skip = t.chars().count().saturating_sub(1200);
    t.chars().skip(skip).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_words_and_quotes() {
        assert_eq!(
            split(r#"nc -X 5 -x "a b":1080 'c d' e\ f "" %h"#).unwrap(),
            ["nc", "-X", "5", "-x", "a b:1080", "c d", "e f", "", "%h"]
        );
        assert_eq!(split(r#"x "a\"b\n""#).unwrap(), ["x", r#"a"b\n"#]);
        for bad in [
            "", "  ", "a | b", "a; b", "a $(b)", "a `b`", "a 'b", "a > b", "a\nb", "a\\",
        ] {
            assert!(split(bad).is_err(), "{bad:?}");
        }
        assert!(split("~/bin/x").unwrap()[0].starts_with('/'));
    }

    #[tokio::test]
    async fn runs_with_env_stdin_and_limits() {
        let sh = |s: &str| vec!["sh".to_string(), "-c".into(), s.into()];
        let t = Duration::from_secs(5);
        let r = run(
            &sh("read x; echo $x-$V; echo bad >&2; exit 3"),
            &[("V", "$(id)")],
            Some("in"),
            t,
        )
        .await
        .unwrap();
        assert_eq!((r.ok, r.code), (false, Some(3)));
        assert_eq!(r.stdout.as_slice(), b"in-$(id)\n");
        assert_eq!(r.stderr, "bad");
        // A background process keeping stdout open doesn't hold us up.
        let start = std::time::Instant::now();
        assert!(
            run(&sh("sleep 4 & echo hi"), &[], None, t)
                .await
                .unwrap()
                .ok
        );
        assert!(start.elapsed() < Duration::from_secs(2));
        assert!(run(&sh("sleep 4"), &[], None, Duration::from_millis(100))
            .await
            .is_err());
        assert!(run(&["no-such-program-x".into()], &[], None, t)
            .await
            .err()
            .unwrap()
            .to_string()
            .contains("not found"));
    }
}
