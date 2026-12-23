---
title: Hosts & SSH terminals
description: Save hosts in groups, choose how to sign in, and work in tabbed terminals.
section: Features
order: 10
---

## Terminals

- Tabbed **SSH** and **local** terminals with search, light and dark colours.
- **Hide the sidebar** with <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>B</kbd> when you want the whole window for the terminal.
- Links in terminal output open in your browser only after you confirm, and only `http(s)` links.

## System monitor

Hover a terminal and click the **pulse** icon, or choose **System monitor** in the command palette. A panel beside the terminal shows CPU, memory, disks and network, with **Processes** and **Connections** tabs. With split panes it follows the pane you are working in, and it works for local terminals too.

It reads the server every three seconds over the connection you already have, only while the panel is visible. Nothing is installed on the server. It needs Linux there.

## Command suggestions

Tick **Suggest commands while typing** in a host's settings, and Shellport offers command names as you type at the prompt: programs found on that server and your saved commands, each with a one-line description.

- <kbd>Tab</kbd> fills in the first one. <kbd>↓</kbd> and <kbd>↑</kbd> choose another, and <kbd>Enter</kbd> then fills it in. It never runs a command for you.
- <kbd>Esc</kbd> hides the list until the next command. If you just keep typing, <kbd>Enter</kbd> works as always.
- The list of programs is read once per connection. Your shell history is never read, and nothing you type is sent anywhere else.

Descriptions come from [tldr-pages](https://tldr.sh) (CC BY 4.0) and are built into the app.

## When the connection drops

After sleep, a Wi-Fi change or a server restart, SSH terminals **reconnect on their own**, waiting a little longer between attempts (1, 2, 5, 10, then every 30 seconds) and pausing while you're offline. A banner shows the countdown with **Reconnect now** and **Stop**. Each host can instead **ask** before reconnecting or **close the tab**: see *When the connection drops* in the host editor.

### Keep work running with tmux

Tick **Keep sessions alive with tmux** on a host and each terminal tab runs inside its own tmux session on the server. If the connection drops, your programs keep running, and reconnecting (or reopening Shellport) picks up exactly where you were. Closing the tab ends its tmux session. The server needs `tmux` installed; without it you get a normal shell and a short notice.

## Saved hosts

Save hosts in **groups** (Production, Staging, …) with colours and tags. Each host can have a **startup command**, for example `cd /srv/app`.

## Signing in

Shellport supports four ways to authenticate:

- a **password**,
- a **key stored in the vault**,
- a **key file** on disk,
- **ssh-agent**.

A password (or a key file's passphrase) can also come from a **password manager** each time you connect: the system keyring, `pass`, KeePassXC, Bitwarden or 1Password. Shellport stores only the entry's name. The manager's command-line tool must be installed (`secret-tool`, `pass`, `keepassxc-cli`, `bw` or `op`); **Check** tells you whether the entry can be read. See [Security](../security/#password-managers).

**Two-factor (keyboard-interactive) logins** such as one-time codes are supported too.

### Set up key login

For a host that uses a password, open it and choose **Set up key login**. Shellport makes a new key in your vault, adds it to `~/.ssh/authorized_keys` on the server, checks that it works, and then switches the host to it. If the check fails, the key is removed again and nothing changes. The server's own settings are never touched.

### Certificates

If your team signs keys with an SSH certificate authority, put the certificate next to the key file (`id_ed25519-cert.pub`) and it is used by itself, or choose it under *Certificate* in the host editor. An expired certificate is named in the error message.

For **host certificates**, add the authority to `~/.ssh/known_hosts`, and servers with a certificate from it connect without a fingerprint question:

```
@cert-authority *.example.com ssh-ed25519 AAAA…
```

### FIDO2 security keys

Keys such as `ed25519-sk` work through ssh-agent: run `ssh-add ~/.ssh/id_ed25519_sk` once per login, then use the host with that key file or with *ssh-agent*. Touch the key when it blinks.

### Forward your ssh-agent

**Forward my ssh-agent** lets `ssh` and `git` on the server use the keys on this computer. While you are connected, anyone with root on that server can use them too, so it is off by default. To reach another machine, a jump host is safer.

## Routes

Under *Connection*, choose how to reach the host:

- **Direct**.
- **Jump host (ProxyJump)**: through another saved host. Shellport chains the connection for you.
- **SOCKS5 proxy**, with an optional user name and password. The proxy looks up the host name.
- **Command (ProxyCommand)**: a program whose input and output are the connection, for example `cloudflared access ssh --hostname %h`. `%h`, `%p`, `%r` and `%n` stand for the host, port, user and alias.

**Run before connecting** starts a program on this computer first, for example a script that checks the VPN. If it fails, Shellport doesn't connect and shows its output. The program gets `SHELLPORT_HOST`, `SHELLPORT_HOSTNAME`, `SHELLPORT_PORT` and `SHELLPORT_USER` as environment variables.

Commands run **without a shell**: quotes work, but pipes, `$variables` and `;` don't. Put those in a script.

## Old and strict servers

*Algorithms* in the host editor picks what the connection may use: **Default** (modern), **Secure** (only the strongest), **Compatible** (also outdated ones, for old routers and appliances) or **Custom**, where each algorithm has a risk label.

## Graphical programs (X11)

**Forward X11** shows the server's graphical programs on your display. The server needs `xauth` and `X11Forwarding yes`. This is trusted forwarding, like `ssh -Y`: programs there can see your other windows and what you type, so use it only with servers you fully trust.

## Import from ~/.ssh/config

Click the **import** icon in the Hosts panel. Shellport understands `Include`, `Host *` defaults, `ProxyJump` and `ProxyCommand`, so most setups come across with no extra work.

Hosts imported from `~/.ssh/config` stay **in sync** with it (*Keep in sync with ~/.ssh/config* in the host editor):

- Changes you make in the file show up when Shellport regains focus.
- Saving a host in Shellport rewrites only that host's `HostName`, `User`, `Port`, `IdentityFile`, `ProxyJump` and `ProxyCommand` lines. Comments, indentation, other settings and other hosts are left exactly as they were, and the previous file is kept as `config.shellport-backup`.
- Passwords and vault keys stay in Shellport; the file never gets secrets.
- Hosts defined in an `Include`d file are read but not written; edit them in that file.

## Import and export as CSV or JSON

In the import dialog, **Import a file…** accepts a Shellport JSON export or a CSV with a `hostname` column (`name`, `user`, `port`, `group`, `key_file`, `jump_host`, `tags` and `production` are optional). **Export all hosts** writes JSON or CSV. Exports never contain passwords or keys. Commands to run, password manager entries, and agent and X11 forwarding are left out both ways, so a hosts file from someone else can't run anything on your computer.

## Production servers, notes and status

- Tick **Production server** to mark a host: it shows a PROD badge in the sidebar, on its tabs and in the palette, and databases reached through it treat risky statements as *Confirm risky* even when set to *Off*.
- **Notes** (the notebook icon on a host) hold Markdown. Code blocks have **Copy** and **Paste in terminal**; pasting never presses Enter for you.
- The dot on a host's icon shows whether its SSH port answers. Shellport checks every few minutes while the window is visible, by sending a short SSH greeting, like `ssh-keyscan`. Turn it off in Settings if your servers' intrusion-prevention tools object.
- **Ctrl+Shift+P** opens the command palette for any host, database, tab or action. (Ctrl+K is left alone: in a terminal it deletes to the end of the line.)
