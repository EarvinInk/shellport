<div align="center">

<img src="public/logo.svg" alt="Shellport logo" width="96" height="96">

# Shellport

**SSH, SFTP, Docker and databases in one native Linux app.**

Terminals, file transfers, containers, databases and an encrypted secrets vault, all in a single fast desktop window.

**[Website](https://earvinink.github.io/shellport/)** · **[Documentation](https://earvinink.github.io/shellport/docs/)** · **[Download](https://earvinink.github.io/shellport/download/)**

[![Latest release](https://img.shields.io/github/v/release/EarvinInk/shellport?color=8b5cf6&label=download)](https://github.com/EarvinInk/shellport/releases/latest)
[![Platform: Linux](https://img.shields.io/badge/platform-Linux%20x86__64-8b5cf6)](#install)
[![License: MIT](https://img.shields.io/badge/license-MIT-8b5cf6)](LICENSE)

<img src="docs/screenshots/terminal.png" alt="Shellport showing saved hosts grouped by environment and an SSH session" width="900">

</div>

---

## Contents

- [What Shellport offers](#what-shellport-offers)
- [Install](#install)
- [Getting started](#getting-started)
- [Keyboard shortcuts](#keyboard-shortcuts)
- [Security and privacy](#security-and-privacy)
- [Current limits](#current-limits)
- [Uninstall](#uninstall)
- [Build from source](#build-from-source)
- [Contributing](#contributing)
- [License](#license)

## What Shellport offers

### Terminals and saved hosts

- Tabbed **SSH** and **local** terminals with search, light and dark colours.
- **Reconnects on its own** after sleep, Wi-Fi changes or server restarts (per host: reconnect, ask, or close the tab).
- Optional **tmux sessions** per host, so programs keep running through a dropped connection and reconnecting picks up where you left off.
- Stays responsive when a command floods the terminal with output.
- Save hosts in **groups** (Production, Staging, …) with colours and tags, and mark production servers: they get a **PROD** badge everywhere, and databases reached through them always confirm risky statements.
- **Command palette** (Ctrl+Shift+P): jump to any host, database, tab or action, most used first.
- **Notes per host** in Markdown; commands in them can be copied or pasted into the host's terminal (never run on their own).
- **Up/down dots** show which hosts are reachable (a brief check every few minutes; can be turned off).
- Sign in with a **password, a key in the vault, a key file, or ssh-agent**, including **OpenSSH certificates** and **FIDO2 security keys** (through ssh-agent).
- **Set up key login** in one click: a new key in the vault, added to the server and checked before the host switches to it.
- Read passwords from **the system keyring, `pass`, KeePassXC, Bitwarden or 1Password** at connect time instead of storing them.
- **Two-factor (keyboard-interactive) logins**, e.g. one-time codes.
- **Jump hosts (ProxyJump), SOCKS5 proxies and ProxyCommand**: reach private servers through a bastion or proxy, with an optional check (such as "is the VPN up?") before connecting.
- **Tunnels**: local, remote and SOCKS5 forwards (`ssh -L`, `-R`, `-D`) and database tunnels in one list with live traffic; start and stop them there, from the palette or from the tray.
- **System monitor** beside a terminal: CPU, memory, disks, network, processes and connections, read only while the panel is open and with nothing to install on the server.
- **Command suggestions** per host (off by default): program names found on the server and your saved commands, with a short description. Tab fills in the name; nothing runs until you press Enter.
- **Agent and X11 forwarding** per host (off by default), and **algorithm presets** for old or strict servers.
- **Import from `~/.ssh/config`** (including `Include`, `Host *` defaults, `ProxyJump` and `ProxyCommand`), and keep those hosts **in sync both ways**: edits in the file show up in Shellport, and edits in Shellport change only that host's lines, keeping your comments and other settings.
- **Import and export hosts as CSV or JSON** (no secrets in the file).
- A **startup command** per host, e.g. `cd /srv/app`.
- **Hide the sidebar** (Ctrl+Shift+B) when you want the whole window for the terminal.

### Work across servers

- **Split panes**: several terminals in one tab, side by side or stacked, restored on startup. Save your open terminals as a **workspace** and reopen it from the palette.
- **Commands library**: saved commands with `{{variables}}` (e.g. `{{service:nginx}}`), for all hosts or chosen hosts and groups. Paste them (never pressing Enter for you), or run them in every new terminal on those hosts.
- **Broadcast typing** to every pane of a tab, with a banner while it's on.
- **Run on hosts**: one command on many hosts at once, with a pass/fail line and output per host ("28 of 29 OK"). `{{host}}`, `{{user}}` and `{{name}}` are filled in per host.
- Production hosts always ask before broadcasting or running a command on them.
- **Multi-line pastes ask first** (on production hosts by default; always or never in Settings), and a notice tells you when a long command finishes in a background tab.
- **Ctrl+click** an address, URL or archive name in terminal output to copy it, open it, open a tunnel to it, or paste the command that extracts it.
- **Activity & history**: one searchable local record of database queries (re-run in one click), multi-host runs and transfers. Opt-in **terminal logs** per host (plain text, a timestamp on each line), and *Save terminal output…* for a terminal's scrollback.

### SFTP file manager

<img src="docs/screenshots/sftp.png" alt="Dual-pane SFTP file manager with local files on the left and the server on the right" width="900">

- **Dual-pane** local ↔ remote browser.
- **One transfer queue** for every tab: upload, download and **copy between servers**, with speed, time left, **pause, resume and retry** (a dropped connection continues where it stopped). Asks before overwriting local files or files on another server.
- **Edit remote files** in the built-in editor (with syntax highlighting), or **open them in your own editor** and every save is uploaded. If the file changed on the server meanwhile, Shellport asks before replacing it.
- **Work as root** with sudo (the password is asked for each session and never stored), and **compress or extract** archives on the server.
- **trzsz** (`trz` / `tsz`) in SSH terminals, and ZModem (`rz` / `sz`) where you turn it on for a host.
- **Favourite folders** per host, also in the command palette.
- **Drag and drop** files from your desktop file manager to upload.
- Create folders, rename, change permissions (chmod), and delete on the server.

### Docker and Podman, local or over SSH

<img src="docs/screenshots/docker.png" alt="Docker view listing the containers of a Compose project with ports and actions" width="900">

- Manage the **local Docker engine** or **any SSH host** (no Docker port needs to be exposed).
- **Podman** works the same way, locally and over SSH, without setting up its API service.
- Containers **grouped by Compose project**; start, stop, restart, pause, kill and remove, or open a shell inside a container.
- **Live logs** for one container or **all containers of a project, merged and colour-coded**:

<img src="docs/screenshots/logs.png" alt="Merged, colour-coded logs from all containers of a Compose project" width="900">

- **Images, volumes and networks**: pull and remove images (including from private registries); inspect and remove volumes and networks.
- **Disk usage and cleanup** (prune) in the System tab.

### Databases

- Built-in client for **PostgreSQL, MySQL, MariaDB and SQLite**: saved connections, a lazy **schema browser** (schemas, tables, views, functions, columns with types and primary keys), a **SQL editor** and a **result grid**.
- **Autocomplete** for tables and columns that follows aliases and the tables in your query.
- **Edit rows** in the grid: changes wait until you have reviewed the SQL, then all of them are saved or none.
- **Explain** shows the query plan as a tree with the slowest step highlighted; *Show CREATE statement* gives a table's definition.
- **Copy or export** rows as CSV, JSON or INSERT statements.
- Open a **SQLite file** on this computer, or look into one on a server through a read-only copy.
- Connect **directly or through any saved SSH host**. The tunnel is private to Shellport (an ephemeral port on 127.0.0.1) and honours jump hosts.
- Passwords live in the **vault**; TLS modes from *disable* to *verify-full*.
- Run whole scripts or just the selection (Ctrl+Enter), **cancel** long queries, cap rows per statement, see server notices.
- Paste a **connection string** (`postgres://`, `mysql://`, `sqlite:`) to fill in a connection; its password goes to the vault.
- **Safe on production**: per connection, choose *Confirm risky* (asks before `UPDATE`/`DELETE` without `WHERE`, `DROP`, `TRUNCATE`) or *Read-only*; the connection's colour marks its tabs.
- An **open-transaction** indicator with Commit / Rollback, and a warning before closing a tab would roll it back.
- Large results stay fast: only the requested rows leave the server, and the grid draws just what is on screen.
- Works behind **PgBouncer / Supabase poolers**, and reconnects after a dropped connection without re-running your query.

### Encrypted vault

<img src="docs/screenshots/vault.png" alt="The vault holding passwords and an ed25519 private key" width="900">

- Keep **passwords, private keys and API tokens** in one encrypted file, protected by a master password.
- **Generate ed25519 keys** and copy the public key for a server's `authorized_keys`.
- **Auto-lock** after a period of inactivity.
- Optionally **remember the vault** in your login keyring (GNOME Keyring / KWallet) so it unlocks when you log in.
- **Encrypted backup & restore** (Settings): hosts, database connections, settings and, if you choose, vault secrets in one passphrase-protected file, for moving to a new machine. No account or cloud involved.

### Safe by default

<img src="docs/screenshots/hostkey.png" alt="Unknown host key prompt showing the server's SHA256 fingerprint" width="900">

- Every server's identity is checked against `~/.ssh/known_hosts`. New servers show their fingerprint before anything is sent; a **changed key** is blocked with a clear warning.
- See [Security and privacy](#security-and-privacy) for details.

## Install

Shellport runs on 64-bit Linux (x86_64). It's developed and tested on Linux Mint 22, and should work on Ubuntu 22.04+, Debian 12+ and other current distributions that ship WebKitGTK 4.1.

Download the latest version from the **[Releases page](https://github.com/EarvinInk/shellport/releases/latest)**. There are two formats:

| File | Best for | Size |
|---|---|---|
| `Shellport_<version>_amd64.deb` | Ubuntu, Debian, Linux Mint, Pop!_OS | ~7 MB |
| `Shellport_<version>_amd64.AppImage` | Any distribution, no install needed | ~85 MB |

### Option A: .deb package (recommended on Ubuntu/Debian/Mint)

1. Download `Shellport_<version>_amd64.deb` from the [Releases page](https://github.com/EarvinInk/shellport/releases/latest).
2. Open a terminal in your Downloads folder and run:

   ```bash
   sudo apt install ./Shellport_*_amd64.deb
   ```

   apt installs the two system libraries Shellport needs (WebKitGTK and GTK) if they aren't already present.
3. Open **Shellport** from your applications menu, or run `shellport` in a terminal.

To update, download the newer `.deb` and run the same command.

### Option B: AppImage (any distribution)

1. Download `Shellport_<version>_amd64.AppImage` from the [Releases page](https://github.com/EarvinInk/shellport/releases/latest).
2. Make it executable and run it:

   ```bash
   chmod +x Shellport_*_amd64.AppImage
   ./Shellport_*_amd64.AppImage
   ```

   You can also right-click the file → **Properties** → **Permissions** → *Allow executing file as program*, then double-click it.

> **AppImage won't start?** AppImages need FUSE 2. Install it with
> `sudo apt install libfuse2t64` (Ubuntu 24.04+) or `sudo apt install libfuse2` (Ubuntu 22.04 / Debian).

### Verify your download (optional)

Releases include a `SHA256SUMS` file. Download it into the same folder as the package and run:

```bash
sha256sum --check --ignore-missing SHA256SUMS
```

It should print `OK` next to the file you downloaded.

## Getting started

1. **Create your vault.** On first launch, open the **Vault** (shield icon on the left) and choose a master password. It encrypts everything you store and **cannot be recovered**, so keep it safe. Tick *Unlock automatically via system keyring* if you don't want to type it after every login.
2. **Add your servers.** Either:
   - click **+** in the Hosts panel and fill in name, address, user and how to sign in, or
   - click the **import** icon next to it to bring in hosts from your `~/.ssh/config`.
3. **Connect.** Double-click a host. The first time, Shellport shows the server's fingerprint; check it and choose **Trust & connect**.
4. **Transfer files.** Hover a host and click the **folder** icon to open SFTP. Select a file or folder and use **Upload** / **Download**, or drag files in from your desktop.
5. **Manage containers.** Click the **cube** icon on the left, then pick **Local** or any SSH host.
6. **Open a database.** Click the **cylinder** icon on the left, then **+**. Enter the database host as the SSH server sees it (often `127.0.0.1`), pick the SSH host under *SSH tunnel*, and click **Test connection**. Double-click the saved entry to browse tables and run SQL.
7. **Forward a port.** Hover a host, click the **⇄** icon and add a forward, e.g. local `15432` → `127.0.0.1:5432` to reach a remote database.
8. **Make it yours.** Light or dark theme, interface size, font, cursor, auto-lock time and more are under **Settings** (gear icon).

## Keyboard shortcuts

| Shortcut | Action |
|---|---|
| Ctrl+Shift+T | New local terminal |
| Ctrl+Shift+W | Close tab |
| Ctrl+PgUp / Ctrl+PgDn | Previous / next tab |
| Ctrl+Shift+B | Show / hide the sidebar |
| Ctrl+Shift+P | Command palette |
| Ctrl+Shift+C / Ctrl+Shift+V | Copy / paste in the terminal |
| Ctrl+Shift+F | Search in the terminal or logs |
| Ctrl+S | Save (remote file editor) |
| Ctrl+Enter | Run the SQL script or selection (database tab) |
| Alt+Z | Wrap long lines in the SQL editor |
| Ctrl+click in terminal output | Copy or open an address, URL or archive name |
| Middle-click a tab | Close it |

## Security and privacy

- **No telemetry, no accounts, no cloud.** Shellport only connects to the servers and Docker engines you tell it to.
- **Vault encryption:** Argon2id (64 MiB, 3 passes) derives the key from your master password; contents are encrypted with XChaCha20-Poly1305, and any tampering with the file is detected.
- **Remembered vaults** store the vault key in your login keyring. Any program running as you can read it while the keyring is unlocked, so leave this off on shared machines.
- **Host keys** are verified against `~/.ssh/known_hosts` (hashed names, wildcards and `@revoked` entries included). On a changed key Shellport sends no password or key unless you explicitly replace the saved key.
- **Downloads** never write outside the folder you choose and never follow symlinks, even if a server sends hostile file names.
- **Links** in terminal output open in your browser only after you confirm, and only `http(s)` links.
- **Pasting** strips control characters, so copied text can't run by itself, and asks before several lines or invisible characters. **Terminal output** can't freeze the app, read your clipboard, or write to it without asking.
- **The vault locks** after inactivity, when the screen locks and when the computer sleeps. Other programs can't read Shellport's memory.
- **Streamer mode** covers addresses, host names and user names on screen. **Diagnostic reports** replace them, and are only saved where you choose.
- Your data lives in `~/.config/shellport/`, readable only by you (folder mode 0700, files 0600): hosts (`hosts.json`), database connections (`databases.json`), saved commands and workspaces (`library.json`), settings, open tabs (`session.json`), Activity history (`activity.json`) and the vault (`vault.bin`), plus opt-in terminal logs in `logs/`.

Found a security issue? Please report it privately via [GitHub security advisories](https://github.com/EarvinInk/shellport/security/advisories/new) rather than a public issue.

## Current limits

Connections:

- FIDO2 security keys work through ssh-agent only (`ssh-add` the key first), and have been tested with a software stand-in, not a real key.
- Password managers are read through their command-line tools (`secret-tool`, `pass`, `keepassxc-cli`, `bw`, `op`), which must be installed. Only `pass` has been tested with the real tool so far.
- ProxyCommand and the command before connecting run without a shell: put pipes and variables in a script. ProxyCommand understands `%h`, `%p`, `%r`, `%n` and `%%`.
- X11 forwarding is "trusted", like `ssh -Y`: programs on the server get full access to your display.
- The tray icon needs a desktop that shows tray icons (GNOME needs the AppIndicator extension).
- Hosts behind a proxy show no up/down dot.

Servers and containers:

- The system monitor and command suggestions need a Linux server with an ordinary shell. Program names in the connections list need `ss` on the server and show only for your own processes unless you sign in as root.
- Podman shows the containers of the user you sign in as. Containers run by root need a root login. Over SSH, the server must allow forwarding to Unix sockets (OpenSSH does by default).
- Command suggestions follow common shell prompts (ending in `$`, `#`, `%`, `>` or `❯`); with an unusual prompt they may not appear.

Databases:

- Editing rows needs a primary key and a plain `SELECT` from one table. It isn't available for views, behind a PostgreSQL pooler, or for MySQL tables without transactions, and binary columns can't be changed. Rows are matched by primary key only: a value someone else changed meanwhile is overwritten.
- Exports contain the rows that were loaded, up to the row limit.
- A SQLite file on a server opens as a read-only copy, up to 1 GB, and doesn't follow later changes until you reconnect.
- *Explain and measure* works for queries that only read, on PostgreSQL, MariaDB and MySQL 8.0.18 or later. SQLite plans have no costs.
- The `DELIMITER` command of the MySQL client isn't understood.

Streamer mode:

- It covers addresses, `user@host` pairs, and the host and user names you saved. It doesn't know other names, such as a server's name in a prompt that isn't one you saved, and an address split over two terminal lines stays visible.
- The names you gave your hosts, system dialogs (such as the paste and link questions) and the tray menu's host names aren't covered.

Files and transfers:

- The built-in editor opens text files up to 5 MB; larger or binary files can be downloaded or opened in your own editor (up to 200 MB).
- "Open in my editor" isn't available while working as root.
- trzsz and ZModem transfers show their progress in the terminal, not in the transfer queue, and can't be paused. They run at a few MB/s; SFTP is much faster for big files.
- ZModem (`rz` / `sz`) is off by default and hasn't yet been tested against lrzsz on a real server.
- Uploads replace files of the same name on the server without asking (downloads and server-to-server copies ask first).
- Extracting an archive always creates a new folder named after it, so an archive that already holds one top-level folder ends up one level deeper.

## Uninstall

```bash
sudo apt remove shellport
```

For the AppImage, just delete the file. Your hosts, database connections, history, settings and vault stay in `~/.config/shellport/`; delete that folder too if you want to remove everything (this permanently deletes your vault).

## Build from source

You need Rust (stable), Node.js 20+ with pnpm, and the WebKitGTK development packages:

```bash
sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev libdbus-1-dev
```

```bash
git clone https://github.com/EarvinInk/shellport.git
cd shellport
pnpm install
pnpm tauri dev                                   # run in development
pnpm tauri build --bundles deb,appimage          # → src-tauri/target/release/bundle/
```

Run the tests with `cd src-tauri && cargo test`. A full release build needs about 5 GB of free disk space.

Official downloads are built by GitHub Actions ([`.github/workflows/release.yml`](.github/workflows/release.yml)) on Ubuntu 22.04, so they run on that release and newer. Packages you build yourself only run on your distribution version or newer. To publish a release, bump the version in `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and `package.json`, then push a matching tag (`git tag v0.2.0 && git push origin v0.2.0`). The workflow creates a draft release with both packages attached for you to review and publish.

<details>
<summary>Test servers and project layout</summary>

Disposable test targets (SSH on `127.0.0.1:2222`, user `test`, password `shellport-test` or key `dev/test_ed25519`):

```bash
ssh-keygen -t ed25519 -N "" -f dev/test_ed25519   # first time only
docker compose -f dev/docker-compose.test.yml up -d
cd src-tauri && cargo run --example smoke          # headless protocol smoke test
cd src-tauri && cargo test --lib -- --ignored postgres_live   # database driver against the test Postgres
dev/live-db-test.sh                                # all database drivers; or name some: postgres mysql mariadb
```

The compose file also starts PgBouncer in transaction mode on `127.0.0.1:56432` (for `cargo test --lib -- --ignored pgbouncer_live`) and PostgreSQL with demo data (user, password and database `shellport` / `shellport-test` / `shellport`). It is published on `127.0.0.1:55432` for direct connections, and is reachable as host `postgres`, port `5432` through the SSH test host.

```
src-tauri/src/
  vault/          encrypted vault + keyring integration
  store/          hosts.json, databases.json, settings.json, ~/.ssh/config parser
  db/             database client: engine-neutral traits, registry, drivers/,
                  row edits, query plans
  ssh/            connections, auth, host keys, ProxyJump, port forwards
  known_hosts.rs  known_hosts verification
  term.rs         local PTY / SSH shell / docker exec sessions
  sftp.rs         file browsing and transfers
  monitor.rs      system monitor readings, program names for suggestions
  podman.rs       starts and reaches Podman's API
  docker*.rs      local + remote Docker (socket tunnel or CLI fallback)
  commands.rs     the command surface the UI calls
src/              React UI (views/, components/, lib/ipc.ts)
dev/              test containers and icon generator
```

**Adding a database engine.** Drivers never see SSH: the session layer opens the tunnel and hands them a plain local address. To add one:
1. add a variant to `DbEngine` in `src-tauri/src/db/mod.rs`;
2. implement `DbDriver` and `DbSession` in `src-tauri/src/db/drivers/<engine>.rs` (`postgres.rs` is the reference; `sqlite.rs` shows a file-based engine);
3. map it in `src-tauri/src/db/registry.rs`;
4. add its entry (default port, TLS modes, extra fields) to `src/lib/dbEngines.ts`.

Profiles store engine-specific settings in `options`, so the store, tunnel, commands, tabs and result grid need no changes.

Built with [Tauri 2](https://tauri.app) (Rust) and React, using [russh](https://github.com/Eugeny/russh), [tokio-postgres](https://github.com/sfackler/rust-postgres), [mysql_async](https://github.com/blackbeam/mysql_async), [rusqlite](https://github.com/rusqlite/rusqlite), [bollard](https://github.com/fussybeaver/bollard) and [xterm.js](https://xtermjs.org).

</details>

## Contributing

Bug reports, ideas and pull requests are welcome. Read the [contributing guide](CONTRIBUTING.md) to get set up, and ask questions or share ideas in [Discussions](https://github.com/EarvinInk/shellport/discussions). Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE) © 2026 The Shellport authors

Shellport includes third-party software under its own licenses (mostly MIT and Apache-2.0); see [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md). The file is also installed with the app.
