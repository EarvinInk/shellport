//! Which SSH algorithms a host may use: presets for old and strict servers, or
//! a custom choice, each algorithm with a plain risk label.

use anyhow::{bail, Result};
use russh::keys::{Algorithm, EcdsaCurve, HashAlg};
use russh::{cipher, kex, mac, Preferred};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Preset {
    /// Modern algorithms, as OpenSSH uses today.
    #[default]
    Default,
    /// Also the outdated ones that old routers and appliances need.
    Compatible,
    /// Only the strongest.
    Secure,
    Custom,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Algorithms {
    pub preset: Preset,
    /// Names chosen for `Custom` (offered strongest first).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub kex: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub host_keys: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub ciphers: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub macs: Vec<String>,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Risk {
    /// In the Secure preset.
    Strong,
    /// Fine, not the first choice.
    Ok,
    /// Outdated: only for servers that offer nothing better.
    Weak,
}
use Risk::*;

/// Best first; the order is the preference order of every preset.
const KEX: &[(kex::Name, Risk)] = &[
    (kex::MLKEM768X25519_SHA256, Strong),
    (kex::CURVE25519, Strong),
    (kex::CURVE25519_PRE_RFC_8731, Strong),
    (kex::ECDH_SHA2_NISTP256, Ok),
    (kex::ECDH_SHA2_NISTP384, Ok),
    (kex::ECDH_SHA2_NISTP521, Ok),
    (kex::DH_GEX_SHA256, Ok),
    (kex::DH_G18_SHA512, Ok),
    (kex::DH_G17_SHA512, Ok),
    (kex::DH_G16_SHA512, Ok),
    (kex::DH_G15_SHA512, Ok),
    (kex::DH_G14_SHA256, Ok),
    (kex::DH_G14_SHA1, Weak),
    (kex::DH_GEX_SHA1, Weak),
    (kex::DH_G1_SHA1, Weak),
];
const KEX_EXT: &[kex::Name] = &[
    kex::EXTENSION_SUPPORT_AS_CLIENT,
    kex::EXTENSION_OPENSSH_STRICT_KEX_AS_CLIENT,
];
const CIPHERS: &[(cipher::Name, Risk)] = &[
    (cipher::CHACHA20_POLY1305, Strong),
    (cipher::AES_256_GCM, Strong),
    (cipher::AES_128_GCM, Strong),
    (cipher::AES_256_CTR, Ok),
    (cipher::AES_192_CTR, Ok),
    (cipher::AES_128_CTR, Ok),
    (cipher::AES_256_CBC, Weak),
    (cipher::AES_192_CBC, Weak),
    (cipher::AES_128_CBC, Weak),
    (cipher::TRIPLE_DES_CBC, Weak),
];
const MACS: &[(mac::Name, Risk)] = &[
    (mac::HMAC_SHA512_ETM, Strong),
    (mac::HMAC_SHA256_ETM, Strong),
    (mac::HMAC_SHA512, Ok),
    (mac::HMAC_SHA256, Ok),
    (mac::HMAC_SHA1_ETM, Weak),
    (mac::HMAC_SHA1, Weak),
];

fn host_keys() -> Vec<(Algorithm, Risk)> {
    let ec = |curve| Algorithm::Ecdsa { curve };
    vec![
        (Algorithm::Ed25519, Strong),
        (ec(EcdsaCurve::NistP256), Strong),
        (ec(EcdsaCurve::NistP384), Strong),
        (ec(EcdsaCurve::NistP521), Strong),
        (
            Algorithm::Rsa {
                hash: Some(HashAlg::Sha512),
            },
            Strong,
        ),
        (
            Algorithm::Rsa {
                hash: Some(HashAlg::Sha256),
            },
            Strong,
        ),
        (Algorithm::Rsa { hash: None }, Weak),
    ]
}

#[derive(Serialize)]
pub struct Choice {
    name: String,
    risk: Risk,
}

/// Everything a custom choice can pick from.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    kex: Vec<Choice>,
    host_keys: Vec<Choice>,
    ciphers: Vec<Choice>,
    macs: Vec<Choice>,
}

pub fn catalog() -> Catalog {
    fn list<T: AsRef<str>>(all: &[(T, Risk)]) -> Vec<Choice> {
        all.iter()
            .map(|(n, risk)| Choice {
                name: n.as_ref().to_string(),
                risk: *risk,
            })
            .collect()
    }
    Catalog {
        kex: list(KEX),
        host_keys: list(&host_keys()),
        ciphers: list(CIPHERS),
        macs: list(MACS),
    }
}

fn custom<T: AsRef<str> + Clone>(all: &[(T, Risk)], names: &[String]) -> Vec<T> {
    all.iter()
        .filter(|(n, _)| names.iter().any(|x| x == n.as_ref()))
        .map(|(n, _)| n.clone())
        .collect()
}

fn up_to<T: Clone>(all: &[(T, Risk)], worst: Risk) -> Vec<T> {
    all.iter()
        .filter(|(_, r)| (*r as u8) <= worst as u8)
        .map(|(n, _)| n.clone())
        .collect()
}

impl Algorithms {
    pub fn validate(&mut self) -> Result<()> {
        if self.preset != Preset::Custom {
            *self = Algorithms {
                preset: self.preset,
                ..Default::default()
            };
            return Result::Ok(());
        }
        for (what, n) in [
            ("key exchange", custom(KEX, &self.kex).len()),
            ("host key", custom(&host_keys(), &self.host_keys).len()),
            ("cipher", custom(CIPHERS, &self.ciphers).len()),
            ("integrity (MAC)", custom(MACS, &self.macs).len()),
        ] {
            if n == 0 {
                bail!("choose at least one {what} algorithm");
            }
        }
        Result::Ok(())
    }

    pub fn preferred(&self) -> Preferred {
        let (mut k, keys, ciphers, macs) = match self.preset {
            Preset::Default => return Preferred::DEFAULT,
            Preset::Custom => (
                custom(KEX, &self.kex),
                custom(&host_keys(), &self.host_keys),
                custom(CIPHERS, &self.ciphers),
                custom(MACS, &self.macs),
            ),
            p => {
                let worst = if p == Preset::Secure { Strong } else { Weak };
                (
                    up_to(KEX, worst),
                    up_to(&host_keys(), worst),
                    up_to(CIPHERS, worst),
                    up_to(MACS, worst),
                )
            }
        };
        k.extend_from_slice(KEX_EXT);
        Preferred {
            kex: Cow::Owned(k),
            key: Cow::Owned(keys),
            cipher: Cow::Owned(ciphers),
            mac: Cow::Owned(macs),
            ..Preferred::DEFAULT
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// russh leaves these key types out without an error at build time when
    /// its optional parts are missing from Cargo.toml.
    #[test]
    fn keys_with_a_passphrase_open() {
        let d = tempfile::tempdir().unwrap();
        for (kind, format) in [
            ("ed25519", "RFC4716"),
            ("ecdsa", "RFC4716"),
            ("rsa", "RFC4716"),
            ("ecdsa", "PKCS8"),
            ("rsa", "PEM"),
        ] {
            let f = d.path().join(format!("{kind}-{format}"));
            let made = std::process::Command::new("ssh-keygen")
                .args(["-q", "-t", kind, "-m", format, "-N", "test-phrase", "-f"])
                .arg(&f)
                .status()
                .unwrap();
            assert!(made.success(), "{kind} {format}");
            let open = |p| russh::keys::load_secret_key(&f, p);
            if let Err(e) = open(Some("test-phrase")) {
                panic!("{kind} {format}: {e}");
            }
            assert!(open(Some("wrong")).is_err(), "{kind} {format}");
        }
    }

    fn names<T: AsRef<str>>(v: &[T]) -> Vec<&str> {
        v.iter().map(|n| n.as_ref()).collect()
    }

    #[test]
    fn presets_only_offer_what_they_promise() {
        let p = |preset| {
            Algorithms {
                preset,
                ..Default::default()
            }
            .preferred()
        };
        let secure = p(Preset::Secure);
        assert!(names(&secure.kex).iter().all(|n| !n.contains("sha1")));
        assert!(names(&secure.cipher)
            .iter()
            .all(|n| n.contains("gcm") || n.contains("poly1305")));
        assert!(!names(&secure.key).contains(&"ssh-rsa"));
        // The strict-kex marker (Terrapin protection) is always offered.
        assert!(names(&secure.kex).contains(&"kex-strict-c-v00@openssh.com"));
        let old = p(Preset::Compatible);
        assert!(names(&old.kex).contains(&"diffie-hellman-group1-sha1"));
        assert!(names(&old.cipher).contains(&"3des-cbc"));
        assert_eq!(names(&old.kex)[0], "mlkem768x25519-sha256");
    }

    #[test]
    fn custom_needs_one_of_each() {
        let mut a = Algorithms {
            preset: Preset::Custom,
            kex: vec!["curve25519-sha256".into(), "nonsense".into()],
            host_keys: vec!["ssh-ed25519".into()],
            ciphers: vec!["aes256-ctr".into()],
            macs: vec![],
        };
        assert!(a.validate().is_err());
        a.macs = vec!["hmac-sha2-256".into()];
        a.validate().unwrap();
        assert_eq!(names(&a.preferred().cipher), ["aes256-ctr"]);
        assert_eq!(a.preferred().kex.len(), 3);
    }
}
