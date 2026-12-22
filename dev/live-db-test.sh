#!/bin/sh
# Test the database drivers against real servers in disposable containers
# (dev/docker-compose.test.yml). Needs docker.
#   dev/live-db-test.sh                      all engines
#   dev/live-db-test.sh postgres mariadb     only these
set -eu
cd "$(dirname "$0")/.."
[ $# -gt 0 ] || set -- postgres mysql mariadb
docker="docker --context ${DOCKER_CONTEXT_NAME:-default}"
services="$*"
filters=""
for s in "$@"; do
  case $s in
  postgres) services="$services pgbouncer"; filters="$filters live_db_postgres postgres_live pgbouncer_live" ;;
  mysql | mariadb) filters="$filters live_db_$s" ;;
  *) echo "unknown engine: $s" >&2; exit 2 ;;
  esac
done
for s in $services; do
  if [ -n "$($docker ps -aq --filter "name=^shellport-$s$")" ]; then
    echo "shellport-$s already exists; remove it first: docker rm -f shellport-$s" >&2
    exit 1
  fi
done
compose="$docker compose -p shellport-live-db -f $PWD/dev/docker-compose.test.yml"
trap '$compose down -v >/dev/null 2>&1' EXIT INT TERM
# shellcheck disable=SC2086
$compose up -d --quiet-pull $services
cd src-tauri
cargo test --lib --locked --no-run
# The first PostgreSQL test waits for the server; PgBouncer needs it up.
for f in $filters; do
  cargo test --lib --locked -- --ignored --nocapture "$f"
done
