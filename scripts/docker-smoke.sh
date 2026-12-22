#!/usr/bin/env bash
# Builds the image and checks what we ship (ADR-0012): run by CI on Linux, or by hand with
# `bash scripts/docker-smoke.sh` where Docker is installed. Leaves nothing behind.
set -euo pipefail
cd "$(dirname "$0")/.."

export COMPOSE_PROJECT_NAME=kvdb-smoke
step() { printf '\n== %s\n' "$*"; }
fail() { echo "FAILED: $*" >&2; exit 1; }
cli() { docker compose exec -T kvdb node packages/cli/dist/main.js "$@"; }

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then docker compose logs --no-color || true; fi
  docker compose down --volumes --timeout 5 || true
  exit "$status"
}
trap cleanup EXIT

step "build and start; --wait returns once both health checks pass"
docker compose up --build --detach --wait --wait-timeout 180

step "the server answers, through the CLI inside its container"
[ "$(cli PING)" = "PONG" ] || fail "PING"
cli SET greeting "hello from docker" >/dev/null
[ "$(cli --raw GET greeting)" = "hello from docker" ] || fail "GET after SET"

step "the server runs as an unprivileged user"
[ "$(docker compose exec -T kvdb id -u)" != "0" ] || fail "running as root"

step "the dashboard serves the page, the editor and live data"
curl -fsS http://127.0.0.1:7380/ | grep -q "<title>kvdb dashboard</title>" || fail "page"
curl -fsS -o /dev/null http://127.0.0.1:7380/monaco/vs/loader.js || fail "monaco"
curl -fsS http://127.0.0.1:7380/api/health | grep -q '"connected":true' || fail "health"
reply=$(curl -fsS -H 'content-type: application/json' -H 'origin: http://127.0.0.1:7380' \
  -d '{"line":"GET greeting"}' http://127.0.0.1:7380/api/command)
echo "$reply" | grep -q 'hello from docker' || fail "console: $reply"

step "the dashboard refuses another website"
code=$(curl -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' \
  -H 'origin: https://evil.example' -d '{"line":"PING"}' http://127.0.0.1:7380/api/command)
[ "$code" = "403" ] || fail "foreign origin got $code"

step "docker stop is a clean shutdown (SIGTERM reaches node), not a kill after 30 s"
start=$(date +%s)
docker compose stop kvdb
took=$(( $(date +%s) - start ))
echo "stopped in ${took}s"
[ "$took" -lt 10 ] || fail "stop took ${took}s: SIGTERM did not reach the server"
docker compose logs --no-color kvdb | grep -q "SIGTERM: finishing requests" || fail "no clean shutdown"

step "the data survives a restart, and recreating the containers (named volume)"
docker compose start kvdb
docker compose up --detach --wait --wait-timeout 120
[ "$(cli --raw GET greeting)" = "hello from docker" ] || fail "lost after restart"
docker compose down --timeout 30
docker compose up --detach --wait --wait-timeout 120
[ "$(cli --raw GET greeting)" = "hello from docker" ] || fail "lost after down and up"

step "image size"
docker image ls kvdb:local --format '{{.Repository}}:{{.Tag}} {{.Size}}'

printf '\nAll Docker checks passed.\n'
