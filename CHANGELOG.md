# Changelog

All notable changes to Shellport are listed here. Versions follow [semantic versioning](https://semver.org).

## [Unreleased]

### Added
- **MySQL, MariaDB and SQLite** databases, besides PostgreSQL. SQLite files open from this computer, or from a server as a read-only copy fetched over SFTP. `mysql://`, `mariadb://` and `sqlite:` connection strings work too.
- **Edit rows in the results**: change cells, add and delete rows, review the SQL, then save everything or nothing. Needs a primary key; always asks first, and is off on read-only connections.
- **SQL autocomplete** for tables and columns, following aliases and the tables in the query, and a word-wrap switch (Alt+Z).
- **Copy or export results** as CSV, JSON or INSERT statements: the selected rows or all loaded ones, to the clipboard or a file.
- **Explain**: the query plan as a tree with rows, costs and the slowest step highlighted, estimated or measured.
- **Show CREATE statement** for tables, views and functions, from the schema tree's right-click menu.
- **System monitor** beside a terminal: CPU, memory, disks and network with short graphs, and processes and connections when you ask for them. It reads the server over the connection that is already open, only while the panel is visible, and installs nothing.
- **Podman** in the containers view, on this computer and over SSH, next to Docker. If Podman's API isn't running, Shellport starts it for as long as the view is in use.
- **Command suggestions** (off by default, per host): while you type a command name, Shellport offers programs found on the server and your saved commands, with a one-line description. Tab fills in the name and never runs it. Your shell history is never read.
- Releases include a `SHA256SUMS` file to verify downloads.
- **Tunnels view**: every running port forward and database tunnel in one list, with throughput, uptime, open connections and the last error. Start and stop saved forwards there, from the palette, or from a tray icon (shown once a host has a forward; can be turned off in Settings).
- **Remote forwards** (`ssh -R`), which come back by themselves after a dropped connection, and **SOCKS5 proxies** (`ssh -D`), besides local forwards.
- Ctrl+click an address with a port in a terminal to **open a tunnel** to it.
- **Routes**: reach a host through a SOCKS5 proxy or a ProxyCommand (also read from and written to `~/.ssh/config`), besides a jump host. An optional **command before connecting**, such as a VPN check, stops the connection when it fails and shows why. Neither uses a shell.
- **OpenSSH certificates**: user certificates (found next to the key file, or chosen per host) and host certificates (`@cert-authority` in `known_hosts`).
- **FIDO2 security keys** (`ed25519-sk`, `ecdsa-sk`) through ssh-agent.
- **Agent forwarding** and **X11 forwarding** per host, off by default, each with a warning about what it lets the server do.
- **Set up key login** in the host editor: makes a key in the vault, adds it to the server, checks that it works and only then switches the host to it. Key files other users can read are pointed out and fixed in one click.
- **Passwords from a password manager**: read a host or database password, or a key's passphrase, from the system keyring, `pass`, KeePassXC, Bitwarden or 1Password each time you connect.
- **Algorithm presets** per host: Secure, Compatible (for old routers and appliances) or a custom choice with risk labels. When a server has no algorithm in common, the message says what it offers.
- **Streamer mode** (Settings or the palette): covers addresses, host names and user names on screen, in lists, terminals, editors, form fields and tooltips, for screen sharing and recordings.
- **Light theme**, for the whole app. By default it follows your desktop, also when that switches while Shellport is open; or choose light or dark in Settings or from the palette. Terminals follow along unless you chose a color set for them.
- **Interface size** from 80% to 200% (Settings).
- **Diagnostic report** for bug reports (Settings): your system, settings and recent messages, with addresses and names replaced. You see it before you save or copy it, and nothing is sent.
- **Clipboard writes from terminal programs** (OSC 52) can be allowed one at a time: Shellport shows the text and asks. Off by default.
- The licenses of all third-party software included in Shellport are listed in `THIRD_PARTY_LICENSES.md`, installed with the app and attached to each release.

### Changed
- Small text is larger and stands out more from its background, in every screen.
- Settings are grouped by subject, and the save bar appears only when something changed. The welcome screen has buttons to add or import hosts.
- In narrow windows, toolbars wrap and tables drop their less important columns instead of overlapping. The buttons beside the tabs stay in place when many tabs are open, and the active tab scrolls into view.
- A click outside a dialog no longer closes it once you have typed something in it.
- Stopping a port forward also closes the connections open through it.
- Copied vault secrets go straight to the clipboard without passing through the window, and are cleared after 30 seconds only if they are still there.
- Hosts files (JSON or CSV) never carry commands to run, password manager entries, or agent and X11 forwarding. Restoring a backup lists the programs its hosts would run on this computer.

### Fixed
- Text in scrolling areas looked bolder than the rest.
- Typing right after a dialog opened could go to the terminal behind it.
- The split buttons covered *Close* in the terminal's search box, and long menus could run off the screen.
- Letters typed quickly in the SQL, file and notes editors could disappear.
- *Run* and *Explain* right after typing could use the SQL from just before the last change. They now always use what the editor shows.

### Security
- **Pasted text can no longer run by itself.** Text copied from a web page could hide a sequence that ends the shell's paste protection, so the rest ran at once. Control characters are now removed from everything you paste.
- Middle-click and Shift+Insert pastes now follow the *Ask before pasting several lines* setting, which only covered Ctrl+Shift+V. The question shows the text, and also appears when it contains invisible characters.
- A few bytes of terminal output (a control sequence with a huge number) could freeze the whole app. Numbers and lengths in control sequences are now capped.
- The vault locks when the screen locks or the computer sleeps (can be turned off), and time asleep now counts towards the auto-lock.
- Other programs you run can no longer read Shellport's memory, where the unlocked vault's key is, and it stays out of crash dumps.
- Terminal modes a program left on end with its session, tab titles lose hidden characters, and the question before opening a link names the site it really goes to.
- The window refuses to load any page but its own.
- Channels opened by a server towards this computer are refused unless you turned on the matching feature for that host.

## [0.2.1] - 2026-11-11

### Added
- Production marker for hosts and database connections: a PROD badge on rows, tabs and the palette, and risky SQL always asks first on a production connection (or one reached through a production host).
- Command palette (Ctrl+Shift+P) for hosts, databases, open tabs and app actions, ranked by use.
- Markdown notes per host; code blocks can be copied or pasted into the host's terminal without running.
- Up/down dots for hosts (a brief SSH greeting every few minutes while visible; can be turned off in Settings).
- Hosts imported from `~/.ssh/config` stay in sync with it both ways; Shellport edits only that host's HostName, User, Port, IdentityFile and ProxyJump lines and keeps a backup.
- Import and export hosts as CSV or JSON.
- Paste a `postgres://` connection string to fill in a database connection.
- Host and database address fields clean up pasted values (`user@host:port`, `ssh://…`, trailing `/`).
- Databases: a built-in PostgreSQL client with saved connections, a schema browser, a SQL editor (Ctrl+Enter runs the script or the selection), a result grid, query cancel, row limits and server notices.
- Database connections can go through any saved SSH host (including jump hosts) over a private tunnel; passwords are kept in the vault.
- Database support is driver-based, so more engines can be added without changing the rest of the app.
- Database safety levels per connection: *Confirm risky* asks before `UPDATE`/`DELETE` without `WHERE`, `DROP` and `TRUNCATE`; *Read-only* refuses writes. Connection colours mark their tabs.
- An open-transaction indicator with Commit and Rollback, and a warning before closing a tab or deleting a connection would roll it back.
- Database connections work behind PgBouncer and Supabase poolers (detected automatically, or set per connection).
- SSH terminals reconnect automatically after sleep, network changes or server restarts; each host can choose reconnect, ask or close.
- Optional tmux sessions per host keep programs running through dropped connections.
- Encrypted backup and restore of hosts, database connections, settings and (optionally) vault secrets, in Settings.
- Split panes: several terminals in one tab, side by side or stacked, restored on startup; save open terminals as a workspace and reopen it from the palette.
- Commands library: saved commands with `{{variables}}`, for all hosts or chosen hosts and groups, optionally run in new terminals on those hosts.
- Broadcast typing to every pane of a tab, with a banner while it is on and a confirmation when a production host is included.
- Run on hosts: run one command on many hosts and see a pass/fail line and output per host (`{{host}}`, `{{user}}` and `{{name}}` are filled in per host); production hosts need confirmation every run.
- Multi-line pastes into terminals ask first (on production hosts by default; always or never in Settings).
- A notice when a command that ran 10 seconds or more finishes in a background tab (the shell prompt is back), alongside the existing notices for the bell and for long output going quiet.
- Activity: one searchable record of queries (re-run in one click), multi-host runs and transfers, optionally included in backups; per-host terminal logs (opt-in) are plain text with a timestamp on each line, and *Save terminal output…* in the palette saves a terminal's scrollback to a file.
- One transfer queue for all file browser tabs: uploads, downloads and server-to-server copies with speed and time left, pause, resume and retry (continuing where each file stopped, also after a dropped connection), and a Transfers panel in the tab bar and palette.
- Favourite folders per host in the file browser, also listed in the palette.
- A built-in editor (CodeMirror) for remote text files, host notes and SQL: syntax highlighting, search, and a warning before saving over changes made on the server meanwhile. Saves never leave a half-written file, keep permissions, and write through symlinks.
- "Open in my editor" copies a remote file to a private temp folder, opens it in your editor (set the command in Settings) and uploads every save.
- Work as root in the file browser through sudo (the password is asked for each session and never stored); production hosts ask first.
- Compress files and folders on the server (.tar.gz or .zip) and extract archives into a new folder, as cancellable tasks recorded in Activity.
- trzsz (`trz` / `tsz`) in SSH terminals, and ZModem (`rz` / `sz`) where you turn it on for a host; files go through native file dialogs.
- Ctrl+click an address, URL or archive name in terminal output to copy it, open it, or fill in the command that extracts it.

### Changed
- Query results only fetch the rows you asked for from the server, and the grid draws only the visible rows, so large results no longer freeze the window.
- Each database tab keeps its own SQL draft.
- A dropped database connection reconnects without re-running the last query.
- Terminals batch output and slow the source down when drawing falls behind, so floods of output no longer freeze the app.

## [0.1.1] - 2026-11-10

### Added
- Terminal font (JetBrains Mono) is now bundled, so the terminal looks the same on every system.

### Changed
- The vault's keyring entry is tied to its config folder, so a second Shellport profile can't overwrite or remove it.
- Merged container logs open in time order.
- The SFTP "Modified" column no longer wraps.
- `.deb` package lists a proper maintainer, and the app ID is now `io.github.earvinink.shellport`.

## 0.1.0 - 2026-11-10

First public release (superseded by 0.1.1).

- Tabbed SSH and local terminals, saved hosts in groups, ProxyJump, port forwards, 2FA logins, import from `~/.ssh/config`.
- Dual-pane SFTP file manager with recursive transfers, drag and drop, cancel, and overwrite confirmation.
- Docker management for the local engine and over SSH: Compose projects, logs, shells, images, volumes, networks, cleanup.
- Encrypted vault (Argon2id + XChaCha20-Poly1305) for passwords, keys and tokens, with optional keyring unlock and ed25519 key generation.
- Strict host-key checking against `~/.ssh/known_hosts`.

[Unreleased]: https://github.com/EarvinInk/shellport/compare/v0.2.1...HEAD
[0.2.1]: https://github.com/EarvinInk/shellport/releases/tag/v0.2.1
[0.1.1]: https://github.com/EarvinInk/shellport/releases/tag/v0.1.1

