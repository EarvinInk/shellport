---
title: Docker & Podman
description: Manage containers, images, volumes and networks locally or on any SSH host.
section: Features
order: 12
---

Click the **cube** icon on the left, choose **Docker** or **Podman**, then pick **Local** or any saved SSH host.

## Local or over SSH

Shellport manages the **local Docker engine** or **any SSH host**. Remote engines are reached through your SSH connection, so no Docker port needs to be exposed.

## Podman

Podman works like Docker here: containers, logs, shells, images, volumes, networks and clean-up. There is nothing to set up. If Podman's API socket isn't running, Shellport starts `podman system service` as your user on a private socket and stops it when the connection closes or you quit.

- You see the containers of the user you sign in as. Containers run by root need a root login.
- Over SSH, the server must allow forwarding to Unix sockets (`AllowStreamLocalForwarding`, on by default in OpenSSH).
- Podman has no separate build cache, so that clean-up isn't shown.

## Containers

Containers are **grouped by Compose project**. You can start, stop, restart, pause, kill and remove them, or open a shell inside a container.

## Live logs

Follow logs for one container or for **all containers of a project, merged and colour-coded**. Merged logs open in time order. Use <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd> to search.

## Images, volumes and networks

- Pull and remove images, including from **private registries**.
- Inspect and remove volumes and networks.

## Disk usage and cleanup

The **System** tab shows disk usage and lets you prune unused data.
