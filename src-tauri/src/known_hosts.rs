//! known_hosts lookup that fails safe.
//!
//! Unlike russh's helper this treats *any* saved key for the host (of any
//! algorithm) that differs from the presented one as a change, honours
//! `@revoked`, hashed names, wildcards and tab separators, and reports an
//! unreadable matching entry as a change rather than "unknown".

use crate::glob::glob_match;
use hmac::{Hmac, KeyInit, Mac};
use russh::keys::{Certificate, HashAlg, PublicKey};
use std::path::Path;

#[derive(Debug, PartialEq, Eq)]
pub enum Verdict {
    /// The presented key is saved for this host.
    Known,
    /// Nothing is saved for this host.
    Unknown,
    /// Another key is saved for this host (or its entry can't be read).
    Changed { line: Option<usize> },
    /// The presented key is marked `@revoked`.
    Revoked { line: usize },
}

/// The name OpenSSH uses for host:port in known_hosts.
pub fn host_port(host: &str, port: u16) -> String {
    if port == 22 {
        host.to_string()
    } else {
        format!("[{host}]:{port}")
    }
}

fn hashed_matches(entry: &str, name: &str) -> bool {
    // |1|base64(salt)|base64(HMAC-SHA1(salt, name))
    let mut parts = entry.split('|').skip(2);
    let (Some(salt), Some(hash)) = (parts.next(), parts.next()) else {
        return false;
    };
    let b64 = data_encoding::BASE64;
    let (Ok(salt), Ok(hash)) = (b64.decode(salt.as_bytes()), b64.decode(hash.as_bytes())) else {
        return false;
    };
    let Ok(mut mac) = Hmac::<sha1::Sha1>::new_from_slice(&salt) else {
        return false;
    };
    mac.update(name.as_bytes());
    mac.verify_slice(&hash).is_ok()
}

/// Does a comma-separated known_hosts host field match `name`?
pub fn hosts_match(field: &str, name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    let mut hit = false;
    for entry in field.split(',') {
        if entry.starts_with("|1|") {
            hit |= hashed_matches(entry, &name);
        } else if let Some(neg) = entry.strip_prefix('!') {
            if glob_match(&neg.to_ascii_lowercase(), &name) {
                return false;
            }
        } else if glob_match(&entry.to_ascii_lowercase(), &name) {
            hit = true;
        }
    }
    hit
}

pub fn check(host: &str, port: u16, key: &PublicKey, path: &Path) -> Verdict {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Verdict::Unknown,
        // Can't tell whether a different key is saved: assume it is.
        Err(_) => return Verdict::Changed { line: None },
    };
    check_text(&host_port(host, port), key, &text)
}

pub fn check_text(name: &str, key: &PublicKey, text: &str) -> Verdict {
    let mut other: Option<usize> = None;
    let mut known = false;
    for (i, raw) in text.lines().enumerate() {
        let line_no = i + 1;
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut tok = line.split_whitespace();
        let mut first = tok.next().unwrap_or_default();
        let marker = if first.starts_with('@') {
            let m = first;
            first = tok.next().unwrap_or_default();
            Some(m)
        } else {
            None
        };
        if marker == Some("@cert-authority") || !hosts_match(first, name) {
            continue;
        }
        let _algo = tok.next();
        let parsed = tok
            .next()
            .and_then(|b| russh::keys::parse_public_key_base64(b).ok());
        match (marker, parsed) {
            (Some("@revoked"), Some(k)) if k.key_data() == key.key_data() => {
                return Verdict::Revoked { line: line_no }
            }
            (Some(_), _) => {}
            (None, Some(k)) if k.key_data() == key.key_data() => known = true,
            (None, _) => {
                other.get_or_insert(line_no);
            }
        }
    }
    match (known, other) {
        (true, _) => Verdict::Known,
        (false, Some(l)) => Verdict::Changed { line: Some(l) },
        (false, None) => Verdict::Unknown,
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum CertVerdict {
    Trusted,
    /// The certificate's key or its authority is marked `@revoked`.
    Revoked {
        line: usize,
    },
    /// Not proof of anything; judge the plain key instead.
    NotTrusted(&'static str),
}

/// Keys on lines with `marker` whose hosts match one of `names`.
fn marked<'a>(
    text: &'a str,
    marker: &'a str,
    names: &'a [&'a str],
) -> impl Iterator<Item = (usize, PublicKey)> + 'a {
    text.lines().enumerate().filter_map(move |(i, l)| {
        let mut w = l.split_whitespace();
        (w.next()? == marker).then_some(())?;
        let hosts = w.next()?;
        names.iter().any(|n| hosts_match(hosts, n)).then_some(())?;
        let k = russh::keys::parse_public_key_base64(w.nth(1)?).ok()?;
        Some((i + 1, k))
    })
}

/// Is a certificate authority trusted for this host?
pub fn has_authority(host: &str, port: u16, path: &Path) -> bool {
    let text = std::fs::read_to_string(path).unwrap_or_default();
    let full = host_port(host, port);
    let found = marked(&text, "@cert-authority", &[&full, host])
        .next()
        .is_some();
    found
}

pub fn check_cert(host: &str, port: u16, cert: &Certificate, path: &Path) -> CertVerdict {
    let text = std::fs::read_to_string(path).unwrap_or_default();
    let now = std::time::SystemTime::UNIX_EPOCH
        .elapsed()
        .map_or(0, |d| d.as_secs());
    check_cert_text(host, port, cert, &text, now)
}

fn check_cert_text(host: &str, port: u16, cert: &Certificate, text: &str, now: u64) -> CertVerdict {
    let full = host_port(host, port);
    let names = [full.as_str(), host];
    for (line, k) in marked(text, "@revoked", &names) {
        if k.key_data() == cert.public_key() || k.key_data() == cert.signature_key() {
            return CertVerdict::Revoked { line };
        }
    }
    let cas: Vec<_> = marked(text, "@cert-authority", &names)
        .map(|(_, k)| k.fingerprint(HashAlg::Sha256))
        .collect();
    let host = host.to_ascii_lowercase();
    if !cert.cert_type().is_host() {
        CertVerdict::NotTrusted("it is not a host certificate")
    } else if !cas.contains(&cert.signature_key().fingerprint(HashAlg::Sha256)) {
        CertVerdict::NotTrusted("its authority isn't trusted for this host")
    } else if cert.validate_at(now, &cas).is_err() {
        CertVerdict::NotTrusted("it has expired, isn't valid yet, or its signature is wrong")
    } else if !cert
        .valid_principals()
        .iter()
        .any(|p| glob_match(&p.to_ascii_lowercase(), &host))
    {
        CertVerdict::NotTrusted("it was issued for another host name")
    } else if !cert.critical_options().is_empty() {
        CertVerdict::NotTrusted("it has conditions Shellport doesn't know")
    } else {
        CertVerdict::Trusted
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ED: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
    const ED2: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIJdD7y3aLq454yWBdwLWbieU1ebz9/cu7/QEXn9OIeZJ";
    const ECDSA: &str = "AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBDeR/8OZYyZcN7ZafsvO5NydsVKiNGgOhtoEUCe2uE6x8vJeQ7Yk9uwPEnPVBKfvDdA/5k5Op9mkiy2HelnAVOc=";

    fn k(b: &str) -> PublicKey {
        russh::keys::parse_public_key_base64(b).unwrap()
    }

    #[test]
    fn host_certificates() {
        use crate::ssh::keysetup::generate;
        use russh::keys::ssh_key::certificate::{Builder, CertType};
        let (ca, host) = (generate("ca").unwrap(), generate("h").unwrap());
        let cert = |kind, name: &str| {
            let mut b = Builder::new([1u8; 16], host.public_key(), 1000, 2000).unwrap();
            b.cert_type(kind).unwrap();
            b.valid_principal(name).unwrap();
            b.sign(&ca).unwrap()
        };
        let good = cert(CertType::Host, "*.corp");
        let blob = |k: &russh::keys::PrivateKey| {
            let s = k.public_key().to_openssh().unwrap();
            s.split(' ').nth(1).unwrap().to_string()
        };
        let kh = format!("@cert-authority *.corp ssh-ed25519 {}\n", blob(&ca));
        let v = |c: &Certificate, name: &str, text: &str, now| {
            check_cert_text(name, 2222, c, text, now)
        };
        assert_eq!(v(&good, "a.corp", &kh, 1500), CertVerdict::Trusted);
        assert!(matches!(
            v(&good, "a.corp", &kh, 2000),
            CertVerdict::NotTrusted(_)
        ));
        assert!(matches!(
            v(&good, "a.other", &kh, 1500),
            CertVerdict::NotTrusted(_)
        ));
        assert!(matches!(
            v(&good, "a.corp", "", 1500),
            CertVerdict::NotTrusted(_)
        ));
        // A user certificate, or one for another name, proves nothing.
        for c in [
            cert(CertType::User, "*.corp"),
            cert(CertType::Host, "b.corp"),
        ] {
            assert!(matches!(
                v(&c, "a.corp", &kh, 1500),
                CertVerdict::NotTrusted(_)
            ));
        }
        for k in [&ca, &host] {
            let r = format!("{kh}@revoked * ssh-ed25519 {}\n", blob(k));
            assert_eq!(
                v(&good, "a.corp", &r, 1500),
                CertVerdict::Revoked { line: 2 }
            );
        }
    }

    #[test]
    fn known_unknown_and_changed() {
        let kh = format!("example.com ssh-ed25519 {ED}\n");
        assert_eq!(check_text("example.com", &k(ED), &kh), Verdict::Known);
        assert_eq!(check_text("other.com", &k(ED), &kh), Verdict::Unknown);
        assert_eq!(
            check_text("example.com", &k(ED2), &kh),
            Verdict::Changed { line: Some(1) }
        );
    }

    #[test]
    fn different_algorithm_counts_as_changed() {
        let kh = format!("# c\nexample.com ssh-ed25519 {ED}\n");
        assert_eq!(
            check_text("example.com", &k(ECDSA), &kh),
            Verdict::Changed { line: Some(2) }
        );
    }

    #[test]
    fn tabs_ports_wildcards_and_negation() {
        let kh =
            format!("[10.0.0.5]:2222\tssh-ed25519\t{ED}\n*.corp,!bad.corp ssh-ed25519 {ED2}\n");
        assert_eq!(check_text("[10.0.0.5]:2222", &k(ED), &kh), Verdict::Known);
        assert_eq!(check_text("a.corp", &k(ED2), &kh), Verdict::Known);
        assert_eq!(check_text("bad.corp", &k(ED2), &kh), Verdict::Unknown);
        assert_eq!(check_text("10.0.0.5", &k(ED), &kh), Verdict::Unknown);
    }

    #[test]
    fn hashed_hostnames() {
        // `ssh-keygen -H` style entry for "example.com".
        use hmac::{Hmac, KeyInit, Mac};
        let salt = [7u8; 20];
        let mut mac = Hmac::<sha1::Sha1>::new_from_slice(&salt).unwrap();
        mac.update(b"example.com");
        let b64 = data_encoding::BASE64;
        let entry = format!(
            "|1|{}|{}",
            b64.encode(&salt),
            b64.encode(&mac.finalize().into_bytes())
        );
        let kh = format!("{entry} ssh-ed25519 {ED}\n");
        assert_eq!(check_text("example.com", &k(ED), &kh), Verdict::Known);
        assert_eq!(check_text("example.org", &k(ED), &kh), Verdict::Unknown);
    }

    #[test]
    fn revoked_and_broken_entries() {
        let kh = format!("@revoked * ssh-ed25519 {ED}\nexample.com ssh-ed25519 {ED}\n");
        assert_eq!(
            check_text("example.com", &k(ED), &kh),
            Verdict::Revoked { line: 1 }
        );
        let broken = "example.com ssh-ed25519 notbase64!!\n";
        assert_eq!(
            check_text("example.com", &k(ED), broken),
            Verdict::Changed { line: Some(1) }
        );
        let ca = format!("@cert-authority * ssh-ed25519 {ED2}\n");
        assert_eq!(check_text("example.com", &k(ED), &ca), Verdict::Unknown);
    }
}
