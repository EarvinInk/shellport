---
title: Security & privacy
description: How Shellport protects your servers, secrets and data.
section: Reference
order: 21
---

## No telemetry

**No telemetry, no accounts, no cloud.** Shellport only connects to the servers and Docker engines you tell it to.

## Vault encryption

Argon2id (64 MiB, 3 passes) derives the key from your master password; contents are encrypted with **XChaCha20-Poly1305**, and any tampering with the file is detected.

## Remembered vaults

Remembered vaults store the vault key in your login keyring. Any program running as you can read it while the keyring is unlocked, so leave this off on shared machines.

## Password managers

When a host or database takes its password from a password manager, Shellport stores only where to look and runs the manager's own command-line tool each time it connects. KeePassXC's database password is asked for in Shellport and kept **in memory only**, as is Bitwarden's unlocked session; both are forgotten when the vault locks, and after the auto-lock time without use.

## Copied secrets

A secret copied from the vault goes straight to the clipboard and is cleared after 30 seconds, unless you copied something else since. Clipboard history tools may keep their own copy.

## Locking the vault

The vault locks after the time you set without use, **including time asleep**, and when the screen locks or the computer goes to sleep. Turn the screen part off under **Settings** if you prefer. Connections that are already open keep working.

While Shellport runs, other programs of your user can't read its memory, and it is left out of crash dumps. Programs running as root still can.

## Pasting

Text copied from a web page can contain characters you don't see. Shellport removes control characters from everything you paste, so it can't end the shell's paste protection and run by itself. It asks first, showing the text, when you paste several lines (see the setting) or when it contains invisible characters.

## Terminal output

What a server prints is treated as untrusted:

- Oversized control sequences are cut off, so output can't freeze the app.
- Programs can never read your clipboard. Setting it (OSC 52, used by tmux and Neovim) is ignored, or asks each time if you choose so under **Settings**.
- Links ask first and name the site they really go to.

## Streamer mode

Turn it on under **Settings** or from the palette before you share your screen. It covers IP and MAC addresses, `user@host` pairs, and the host and user names you saved, in lists, terminals, editors, form fields and tooltips.

It doesn't cover the names you gave your hosts, system dialogs, names it doesn't know, or an address split over two terminal lines. Look over your screen before you go live.

## Diagnostic reports

**Settings → Create report** collects your system, settings and recent messages for a bug report, with addresses and names replaced by stand-ins such as `<host-1>`. You read it first; nothing is sent. File names and error texts from servers can still say more than you want.

## Host keys

Host keys are verified against `~/.ssh/known_hosts` (hashed names, wildcards and `@revoked` entries included). New servers show their fingerprint before anything is sent. On a **changed key** Shellport sends no password or key unless you explicitly replace the saved key.

Host certificates are accepted only from an authority you listed as `@cert-authority` for that host, for the right host name and within their dates. Anything else falls back to the ordinary fingerprint check.

## What a server can reach here

Nothing, unless you turn it on for that host: remote forwards, agent forwarding and X11 forwarding are all off by default. With X11, the server gets a one-time cookie, never your display's real one.

## Programs on this computer

ProxyCommand and the command before connecting run without a shell, so a host's name or address can't be read as a command. They are never taken from a hosts file you import, and restoring a backup lists them first.

## Production guard rails

Mark a host as a **production server** and Shellport adds a confirmation wherever a slip would hurt:

- Databases reached through it treat risky SQL as *Confirm risky*, even when the connection is set to *Off*.
- Broadcast typing and **Run on many hosts** ask before including it, every time.
- Copying files to it, extracting archives on it and switching to root on it ask first.
- Multi-line pastes into its terminals ask first (by default).

## Database connections

- Passwords are kept in the vault, never in `databases.json`.
- An SSH tunnel uses a random local port that only Shellport uses, and closes with the tab.
- Row edits are shown as SQL before they run, and are saved all together or not at all.
- A SQLite file on a server is copied to a private temporary folder that is deleted when you disconnect; the original is never written to.
- *Read-only* asks the server to refuse writes for the session. For a hard guarantee, also connect with a database role that can only read.
- After a dropped connection, Shellport reconnects but never re-runs your last query, because it might have been a write.

## Working as root

When you use *Work as root (sudo)* in the file browser, the sudo password is asked for once per session and **never stored**.

## Backups

Encrypted backups use a passphrase you choose, with the same encryption as the vault (Argon2id + XChaCha20-Poly1305). Vault secrets are included only if you tick **Include vault secrets**. Nothing is uploaded anywhere: the backup is a file you keep.

## History and logs

- **Activity** never contains passwords or other secrets, and stays on this computer.
- **Terminal logs** are off unless you turn them on for a host. They are plain text: anything shown in the terminal ends up in them (passwords you type aren't, because the terminal doesn't show them).

## Status checks

The up/down dots on hosts come from a short SSH greeting to each host's SSH port every few minutes while the window is visible, like `ssh-keyscan`. No login is attempted. Turn it off in Settings if you prefer.

## Downloads and links

- Downloads never write outside the folder you choose and never follow symlinks, even if a server sends hostile file names.
- Links in terminal output open in your browser only after you confirm, and only `http(s)` links.

## Where your data lives

Your data lives in `~/.config/shellport/`, which only you can read (folder mode `0700`, files `0600`):

| File | Holds |
|---|---|
| `hosts.json` | Saved hosts, groups and notes |
| `databases.json` | Database connections (passwords are in the vault) |
| `library.json` | The commands library and saved workspaces |
| `settings.json` | Settings |
| `session.json` | Open tabs and panes, restored on startup |
| `activity.json` | Activity history (queries, multi-host runs, transfers) |
| `vault.bin` | The encrypted vault |
| `logs/` | Terminal logs, only for hosts where you turn them on |
| `tmp/` | Copies of remote files open in your own editor |

## Reporting a vulnerability

Please report security issues privately via the [contact page](../../contact/) rather than a public issue.
