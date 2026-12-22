#!/bin/sh
# Fails if the test hook (dev/app-driver.mjs) got into a build: the bundled UI
# in dist/, and any compiled files given as arguments. CI and releases run it.
set -eu
cd "$(dirname "$0")/.."
[ -d dist/assets ] || { echo "no dist/; run pnpm build first" >&2; exit 2; }
for f in dist "$@"; do
  [ -e "$f" ] || { echo "$f doesn't exist" >&2; exit 2; }
  if grep -rlaE '__shellportTe(st|rminals)|test-hook-reply|SHELLPORT_TEST_SOCKET' "$f"; then
    echo "the development test hook is in $f" >&2
    exit 1
  fi
done
echo "no test hook in: dist $*"
