#!/bin/sh
# End-to-end test of connections (tunnels, routes, certificates, agent, X11,
# key setup, password managers, SQLite over SFTP) against a disposable OpenSSH container.
# Needs docker, ssh-keygen, pass, gpg, nc and python3-cryptography. Uses a
# temporary HOME, config folder, ssh-agent and key ring; yours aren't touched.
set -eu
cd "$(dirname "$0")/.."
D=$(mktemp -d "${TMPDIR:-/tmp}/spl.XXXXXX")
NAME=shellport-live-sshd
export XAUTHORITY="${XAUTHORITY:-$HOME/.Xauthority}"
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}"
docker="docker --context ${DOCKER_CONTEXT_NAME:-default}"
clean() {
  $docker rm -f "$NAME" >/dev/null 2>&1 || true
  [ -n "${SK_PID:-}" ] && kill "$SK_PID" 2>/dev/null || true
  [ -n "${SSH_AGENT_PID:-}" ] && kill "$SSH_AGENT_PID" 2>/dev/null || true
  GNUPGHOME="$D/gpg" gpgconf --kill gpg-agent 2>/dev/null || true
  rm -rf "$D"
}
trap clean EXIT INT TERM
mkdir -p "$D/home/.ssh" "$D/srv" "$D/bin" "$D/gpg"
chmod 700 "$D/home/.ssh" "$D/gpg"
K="$D/home/.ssh"
q() { ssh-keygen -q -N "" "$@"; }

# Keys and certificates.
q -t ed25519 -f "$K/plain"
q -t ed25519 -f "$D/user_ca"
q -t ed25519 -f "$D/host_ca"
q -t ed25519 -f "$D/srv/host_ed"
q -t rsa -b 2048 -f "$D/srv/host_rsa"
for k in ed rsa old; do
  t=ed25519; [ $k = rsa ] && t=rsa
  q -t $t -f "$K/cert_$k"
done
ssh-keygen -q -s "$D/user_ca" -I ed -n test "$K/cert_ed.pub"
ssh-keygen -q -s "$D/user_ca" -I rsa -n test -t rsa-sha2-512 "$K/cert_rsa.pub" 2>/dev/null ||
  ssh-keygen -q -s "$D/user_ca" -I rsa -n test "$K/cert_rsa.pub"
ssh-keygen -q -s "$D/user_ca" -I old -n test -V 20200101:20200102 "$K/cert_old.pub"
ssh-keygen -q -s "$D/host_ca" -I host -h -n 127.0.0.1 "$D/srv/host_ed.pub"

# Agents: a real one with one key, and a pretend security key.
eval "$(ssh-agent -a "$D/agent" -s)" >/dev/null
ssh-add -q "$K/plain"
python3 dev/fake_sk_agent.py "$D/sk.sock" "$D/sk.pub" &
SK_PID=$!
i=0; while [ ! -f "$D/sk.pub" ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i + 1)); done

cat "$K/plain.pub" "$D/sk.pub" >"$D/srv/authorized_keys"
cp "$D/user_ca.pub" "$D/srv/user_ca.pub"
cat >"$D/srv/new.conf" <<C
Port 22
HostKey /etc/live/host_ed
HostCertificate /etc/live/host_ed-cert.pub
TrustedUserCAKeys /etc/live/user_ca.pub
AuthorizedKeysFile .ssh/authorized_keys
PasswordAuthentication yes
AllowTcpForwarding yes
AllowAgentForwarding yes
X11Forwarding yes
XAuthLocation /usr/bin/xauth
Subsystem sftp internal-sftp
C
cat >"$D/srv/old.conf" <<C
Port 23
HostKey /etc/live/host_rsa
HostKeyAlgorithms ssh-rsa
KexAlgorithms diffie-hellman-group1-sha1
Ciphers 3des-cbc
MACs hmac-sha1
C
cat >"$D/srv/start.sh" <<'C'
set -e
apk add -q --no-cache xauth xdpyinfo >/dev/null
adduser -D -s /bin/sh test
echo "test:live-password" | chpasswd 2>/dev/null
mkdir -p /etc/live /home/test/.ssh /var/empty /run/sshd
cp /srv/live/* /etc/live/
chmod 600 /etc/live/host_*
cp /etc/live/authorized_keys /home/test/.ssh/
chown -R test:test /home/test; chmod 700 /home/test/.ssh
busybox nc -lk -p 7000 -s 127.0.0.1 -e cat &
SSHD=/usr/sbin/sshd.pam
$SSHD -f /etc/live/old.conf
echo ready
exec $SSHD -D -e -f /etc/live/new.conf
C
$docker rm -f "$NAME" >/dev/null 2>&1 || true
$docker run -d --name "$NAME" -p 127.0.0.1:2299:22 -p 127.0.0.1:2298:23 \
  -v "$D/srv:/srv/live:ro" --entrypoint /bin/sh \
  lscr.io/linuxserver/openssh-server:latest /srv/live/start.sh >/dev/null
i=0
until $docker logs "$NAME" 2>&1 | grep -q '^Server listening on 0.0.0.0 port 22'; do
  i=$((i + 1)); [ $i -lt 60 ] || { $docker logs "$NAME"; exit 1; }
  sleep 0.5
done
# Port 2299 is trusted only through the host certificate authority.
echo "@cert-authority 127.0.0.1 $(cat "$D/host_ca.pub")" >"$K/known_hosts"
echo "[127.0.0.1]:2298 $(cut -d' ' -f1,2 "$D/srv/host_rsa.pub")" >>"$K/known_hosts"

# Password managers: the real pass with a throwaway key; stand-ins for others.
export GNUPGHOME="$D/gpg" PASSWORD_STORE_DIR="$D/pass"
gpg -q --batch --passphrase '' --quick-gen-key live@example.com default default never 2>/dev/null
pass init live@example.com >/dev/null 2>&1
printf 'live-password\nuser: test\n' | pass insert -m servers/live >/dev/null
cat >"$D/bin/keepassxc-cli" <<'C'
#!/bin/sh
read -r p
[ "$p" = master ] || { echo "Error while reading the database: Invalid credentials" >&2; exit 1; }
for a; do last=$a; done
[ "$1" = show ] && [ "$last" = live ] && echo live-password
C
cat >"$D/bin/bw" <<'C'
#!/bin/sh
if [ "$1" = unlock ]; then
  [ "$SHELLPORT_BW_PASSWORD" = master ] && echo session || { echo "Invalid master password." >&2; exit 1; }
elif [ "${BW_SESSION:-}" = session ]; then [ "$3" = live ] && echo live-password
else echo "Vault is locked." >&2; exit 1; fi
C
cat >"$D/bin/op" <<'C'
#!/bin/sh
[ "$1 $2" = "read op://v/live/password" ] && echo live-password
C
cat >"$D/bin/secret-tool" <<'C'
#!/bin/sh
[ "$*" = "lookup service live" ] && printf live-password
C
chmod +x "$D/bin/"*

export PATH="$D/bin:$PATH" LIVE_DIR="$D" SHELLPORT_CONFIG_DIR="$D/cfg" LIVE_CONTAINER="$NAME"
export SK_SOCK="$D/sk.sock" HOME="$D/home"
unset XDG_CONFIG_HOME XDG_DATA_HOME
cd src-tauri
cargo test --lib --locked -- --ignored --nocapture live_connections
