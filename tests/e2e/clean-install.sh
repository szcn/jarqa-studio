#!/bin/sh
# Acceptance 1 - "clean install succeeds".
#
# Copies exactly what a fresh checkout would contain (tracked files plus new untracked files that
# are not git-ignored: no node_modules, no dist, no .tools, no storage) into a temp directory and
# runs, from scratch:  ./pnpm install --frozen-lockfile  ->  ./pnpm typecheck  ->  ./pnpm build
# and finally starts the server from the copy (port 8914, temp data dir) and checks /api/health.
#
# Usage:  sh tests/e2e/clean-install.sh        (run from anywhere; not part of `pnpm test:e2e`)
#         KEEP=1 sh tests/e2e/clean-install.sh (keep the temp copy for inspection)
set -eu

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/jarqa-studio-clean-install.XXXXXX")"
cleanup() {
  if [ "${KEEP:-0}" = "1" ]; then echo "[clean-install] kept: $WORK"; else rm -rf "$WORK"; fi
}
trap cleanup EXIT

echo "[clean-install] source: $REPO"
echo "[clean-install] copy:   $WORK"
cd "$REPO"
# -c tracked, -o untracked, --exclude-standard honours .gitignore; deleted files are skipped by tar.
git ls-files -co --exclude-standard -z | while IFS= read -r -d '' f; do [ -e "$f" ] && printf '%s\0' "$f"; done \
  | tar -cf - --null -T - | (cd "$WORK" && tar -xf -)

cd "$WORK"
for forbidden in node_modules .tools apps/web/dist apps/web/node_modules; do
  if [ -e "$forbidden" ]; then echo "[clean-install] FAIL: copy is not clean ($forbidden exists)"; exit 1; fi
done
echo "[clean-install] files copied: $(find . -type f | wc -l | tr -d ' ')"
echo "[clean-install] node $(node --version)"

step() {
  echo ""
  echo "[clean-install] >>> $*"
  "$@"
}
step ./pnpm install --frozen-lockfile
step ./pnpm typecheck
step ./pnpm build

test -f apps/web/dist/index.html || { echo "[clean-install] FAIL: build produced no apps/web/dist/index.html"; exit 1; }

# Smoke: the clean copy really runs (native SQLite binding built, migrations apply, SPA is served).
PORT=$(( ${STUDIO_E2E_PORT_BASE:-8911} + 3 ))
echo ""
echo "[clean-install] >>> start server from the clean copy on 127.0.0.1:$PORT"
STUDIO_HOST=127.0.0.1 STUDIO_PORT=$PORT STUDIO_DATA_DIR="$WORK/.e2e-data" STUDIO_LOG_LEVEL=warn \
  node apps/server/src/main.ts &
SERVER_PID=$!
trap 'kill $SERVER_PID 2>/dev/null || true; wait $SERVER_PID 2>/dev/null || true; cleanup' EXIT
i=0
until curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; do
  i=$((i + 1))
  if [ $i -gt 100 ]; then echo "[clean-install] FAIL: server did not answer /api/health"; exit 1; fi
  sleep 0.1
done
echo "[clean-install] health: $(curl -fsS "http://127.0.0.1:$PORT/api/health")"
echo "[clean-install] ready:  $(curl -fsS "http://127.0.0.1:$PORT/api/ready")"
curl -fsS "http://127.0.0.1:$PORT/" | grep -q '<div id="root">' || { echo "[clean-install] FAIL: SPA shell not served"; exit 1; }
kill $SERVER_PID; wait $SERVER_PID 2>/dev/null || true
echo ""
echo "[clean-install] PASS: install --frozen-lockfile, typecheck, build and server start succeeded in a clean copy"
