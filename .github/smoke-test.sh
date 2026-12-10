#!/usr/bin/env bash
# Boot an image with CDP and MCP enabled and check that every service actually
# answers: web UI, CDP, the MCP gateway (right secret -> MCP initialize works,
# anything else -> 404). Fails fast if s6 cannot even build its service graph,
# which is what an upstream service rename looks like.
#
# Usage: .github/smoke-test.sh <image> [timeout_seconds]

set -Eeuo pipefail

IMAGE="${1:?usage: smoke-test.sh <image> [timeout_seconds]}"
TIMEOUT="${2:-240}"
NAME="chrome-smoke-$$"
BASE="${SMOKE_PORT_BASE:-23000}"
P_WEB=$((BASE + 0))
P_MCP=$((BASE + 2))
P_CDP=$((BASE + 222))
SECRET="$(od -An -tx1 -N24 /dev/urandom | tr -d ' \n')"

cleanup() {
  local rc=$?
  if (( rc != 0 )); then
    echo "---- container logs (last 150 lines) ----"
    docker logs --tail 150 "$NAME" 2>&1 | sed "s/${SECRET}/<secret>/g" || true
  fi
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  exit "$rc"
}
trap cleanup EXIT

docker run -d --name "$NAME" \
  --shm-size 1g \
  --security-opt seccomp=unconfined \
  -e PUID=1000 -e PGID=1000 \
  -e ENABLE_CDP=true \
  -e ENABLE_MCP=true \
  -e MCP_SECRET_PATH="$SECRET" \
  -p "127.0.0.1:${P_WEB}:3000" \
  -p "127.0.0.1:${P_MCP}:3002" \
  -p "127.0.0.1:${P_CDP}:9222" \
  "$IMAGE" >/dev/null

deadline=$((SECONDS + TIMEOUT))

assert_alive() {
  if [[ "$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null)" != "true" ]]; then
    echo "FAIL: container stopped" >&2
    exit 1
  fi
  if docker logs "$NAME" 2>&1 | grep -q 's6-rc-compile: fatal'; then
    echo "FAIL: s6 could not compile its service graph" >&2
    exit 1
  fi
}

wait_for() {
  local desc="$1"; shift
  until "$@"; do
    assert_alive
    if (( SECONDS >= deadline )); then
      echo "FAIL: timed out waiting for ${desc}" >&2
      exit 1
    fi
    sleep 3
  done
  echo "ok: ${desc}"
}

web_up() {
  local code
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:${P_WEB}/" || true)"
  [[ "$code" != "000" ]]
}

cdp_up() {
  curl -sf --max-time 5 "http://127.0.0.1:${P_CDP}/json/version" | grep -q '"Browser"'
}

mcp_initialize() {
  curl -s --max-time 10 \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke-test","version":"1"}}}' \
    "http://127.0.0.1:${P_MCP}/$1/mcp" || true
}

mcp_up() {
  mcp_initialize "$SECRET" | grep -q '"serverInfo"'
}

status_of() {
  curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:${P_MCP}$1" || true
}

wait_for "web UI on :3000" web_up
wait_for "CDP on :9222" cdp_up
wait_for "MCP initialize via secret path on :3002" mcp_up

wrong="$(od -An -tx1 -N24 /dev/urandom | tr -d ' \n')"
for path in "/" "/mcp" "/${wrong}/mcp" "/${SECRET}"; do
  code="$(status_of "$path")"
  shown="${path//${SECRET}/<secret>}"
  if [[ "$code" != "404" ]]; then
    echo "FAIL: ${shown} returned ${code}, expected 404" >&2
    exit 1
  fi
  echo "ok: ${shown} -> 404"
done

echo "smoke test passed"
