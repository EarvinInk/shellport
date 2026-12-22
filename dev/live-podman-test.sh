#!/bin/sh
# End-to-end test of Podman support: on this computer (rootless, with throwaway
# storage) and over SSH on a disposable server. Needs podman, docker and
# ssh-keygen; your own containers, images and settings aren't touched.
set -eu
cd "$(dirname "$0")/.."
D=$(mktemp -d "${TMPDIR:-/tmp}/spp.XXXXXX")
NAME=shellport-live-podman
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}"
docker="docker --context ${DOCKER_CONTEXT_NAME:-default}"
REAL_HOME=$HOME
# Rootless Podman with its own storage, settings and runtime folder.
pod() { HOME="$D/home" XDG_RUNTIME_DIR="$D/run" CONTAINERS_STORAGE_CONF="$D/storage.conf" CONTAINERS_CONF="$D/containers.conf" podman "$@"; }
clean() {
  HOME=$REAL_HOME $docker rm -fv "$NAME" >/dev/null 2>&1 || true
  pod rm -fa -t 0 >/dev/null 2>&1 || true
  pod system migrate >/dev/null 2>&1 || true
  # Files owned by container users can only be removed from inside.
  pod unshare rm -rf "$D/home/.local" "$D/run" 2>/dev/null || true
  rm -rf "$D"
}
trap clean EXIT INT TERM
mkdir -p "$D/home/.ssh" "$D/run" "$D/srv"
chmod 700 "$D/home/.ssh" "$D/run"
unset XDG_CONFIG_HOME XDG_DATA_HOME
printf '[storage]\ndriver = "vfs"\n' >"$D/storage.conf"
printf '[engine]\ncgroup_manager = "cgroupfs"\nevents_logger = "file"\n[containers]\nlog_driver = "k8s-file"\n' >"$D/containers.conf"

RUN='run -d --name live --network none --label com.docker.compose.project=shop alpine:latest sh -c'
SAY='echo hello from live; trap exit TERM; while :; do sleep 1; done'
$docker image inspect alpine:latest >/dev/null 2>&1 || $docker pull -q alpine:latest
$docker save alpine:latest -o "$D/srv/alpine.tar"

ssh-keygen -q -N "" -t ed25519 -f "$D/home/.ssh/plain"
ssh-keygen -q -N "" -t ed25519 -f "$D/srv/host"
cp "$D/home/.ssh/plain.pub" "$D/srv/authorized_keys"
cat >"$D/srv/start.sh" <<C
set -e
apk add -q --no-cache openssh-server podman >/dev/null
mkdir -p /root/.ssh && cp /srv/live/authorized_keys /root/.ssh/ && chmod -R go= /root/.ssh
cp /srv/live/host /etc/ssh/live && chmod 600 /etc/ssh/live
printf '[storage]\ndriver = "vfs"\ngraphroot = "/var/lib/containers/storage"\nrunroot = "/run/containers/storage"\n' >/etc/containers/storage.conf
printf '[engine]\ncgroup_manager = "cgroupfs"\nevents_logger = "file"\n[containers]\nlog_driver = "k8s-file"\ncgroups = "disabled"\n' >/etc/containers/containers.conf
podman load -q -i /srv/live/alpine.tar
podman $RUN '$SAY'
exec /usr/sbin/sshd -D -e -h /etc/ssh/live -o AllowTcpForwarding=yes
C
$docker rm -fv "$NAME" >/dev/null 2>&1 || true
$docker run -d --privileged --name "$NAME" -p 127.0.0.1:2297:22 -v "$D/srv:/srv/live:ro" -v /var/lib/containers alpine:latest sh /srv/live/start.sh >/dev/null

pod load -q -i "$D/srv/alpine.tar"
pod $RUN "$SAY"
i=0
until $docker logs "$NAME" 2>&1 | grep -q '^Server listening on 0.0.0.0'; do
  i=$((i + 1)); [ $i -lt 90 ] || { $docker logs "$NAME"; exit 1; }
  sleep 1
done
echo "[127.0.0.1]:2297 $(cut -d' ' -f1,2 "$D/srv/host.pub")" >"$D/home/.ssh/known_hosts"
export HOME="$D/home" XDG_RUNTIME_DIR="$D/run" CONTAINERS_STORAGE_CONF="$D/storage.conf" CONTAINERS_CONF="$D/containers.conf"
export SHELLPORT_CONFIG_DIR="$D/cfg" LIVE_DIR="$D" XAUTHORITY="${XAUTHORITY:-$REAL_HOME/.Xauthority}"
cd src-tauri
cargo test --lib --locked -- --ignored --nocapture live_podman
