---
title: Port forwarding & tunnels
description: Reach remote services, share a local one, or browse through a server.
section: Features
order: 14
---

Shellport does the three kinds of SSH port forwarding, per host:

| Kind | Like | What it does |
|---|---|---|
| **Local** | `ssh -L` | A port on this computer opens something the server can reach |
| **Remote** | `ssh -R` | A port on the server opens something on this computer |
| **SOCKS5** | `ssh -D` | A SOCKS5 proxy on this computer; connections come from the server |

## Add a forward

1. Edit a host and choose **Add forward** under *Port forwards*.
2. Pick the kind and the ports, for example *Local*, `15432` → `127.0.0.1:5432`.
3. Start it from the host's **⇄** icon, then connect to `localhost:15432` from your database client.

Tick **auto-start** to open it every time you connect to that host.

For PostgreSQL you can skip this: the [Databases](../databases/) panel opens its own tunnel.

## The Tunnels view

**Tunnels** at the right of the tab bar (or in the command palette) lists every running forward and database tunnel with its current speed, total traffic, uptime, open connections and last error. Saved forwards that aren't running are listed below with a **Start** button.

You can also start and stop saved forwards from the **command palette** and from the **tray icon**, which appears once a host has a forward. On GNOME the tray needs the AppIndicator extension. Turn the icon off in Settings if you don't want it.

## From a terminal

When a server prints an address such as `localhost:3000`, **Ctrl+click** it and choose **Open a tunnel to this port**. Shellport uses the same port here if it's free, and offers to open it in your browser.

## Good to know

- Local ports and SOCKS5 proxies listen on `127.0.0.1` only, so other computers can't use them.
- A remote forward on `127.0.0.1` can be used by programs on the server. Any other address needs `GatewayPorts` in the server's settings, and opens your port to that network.
- After a dropped connection, local forwards reconnect when they are next used; remote forwards reconnect on their own. **Disconnect** on the host ends its remote forwards.
- Stopping a forward closes the connections open through it.
