#!/usr/bin/env bash
# Usage: scripts/safe-proxy/run.sh -- <command> [args...]
#
# Runs <command> with the local Safe Proxy (apps/sdp-safe-proxy/src/local.ts, the package's
# `dev` entry) listening on 127.0.0.1:SDP_SAFE_PROXY_PORT, where sdp-api off Cloud Run sends every
# Privy and Fireblocks request. Safe Proxy must answer /health/ready before <command> starts, and
# stops when it exits. Safe Proxy reads the provider credentials, SDP_RELEASE_CHANNEL and
# SAFE_PROXY_PROVIDER_TIMEOUT_MS from this environment, so run it under the same Doppler config
# as the API it serves. Its log is printed when either one fails.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STATE_DIR="${ROOT_DIR}/.secrets/safe-proxy"
LOG_FILE="${STATE_DIR}/safe-proxy.log"
READY_TIMEOUT_SECONDS=60

if [ "${1:-}" = "--" ]; then
  shift
fi

if [ "$#" -eq 0 ]; then
  echo "Usage: scripts/safe-proxy/run.sh -- <command> [args...]" >&2
  exit 1
fi

for name in SDP_SAFE_PROXY_PORT SDP_RELEASE_CHANNEL SAFE_PROXY_PROVIDER_TIMEOUT_MS; do
  if [ -z "${!name:-}" ]; then
    echo "${name} must be set to start Safe Proxy." >&2
    exit 1
  fi
done

port="${SDP_SAFE_PROXY_PORT}"
ready_url="http://127.0.0.1:${port}/health/ready"

# Another listener on the port would answer the readiness check in Safe Proxy's place.
if (exec 3<>"/dev/tcp/127.0.0.1/${port}") 2>/dev/null; then
  echo "Port ${port} is already in use; Safe Proxy cannot listen on it." >&2
  exit 1
fi

print_log() {
  echo "----- Safe Proxy log (${LOG_FILE#"${ROOT_DIR}"/}) -----" >&2
  tail -n 200 "${LOG_FILE}" >&2 || true
  echo "----- end of Safe Proxy log -----" >&2
}

mkdir -p "${STATE_DIR}"
: >"${LOG_FILE}"
(cd "${ROOT_DIR}/apps/sdp-safe-proxy" && exec node --import tsx src/local.ts) >"${LOG_FILE}" 2>&1 &
safe_proxy_pid=$!

stop_safe_proxy() {
  local status=$?
  kill "${safe_proxy_pid}" >/dev/null 2>&1 || true
  wait "${safe_proxy_pid}" 2>/dev/null || true
  if [ "${status}" -ne 0 ]; then
    print_log
  fi
  exit "${status}"
}
trap stop_safe_proxy EXIT

ready=""
for _ in $(seq 1 "${READY_TIMEOUT_SECONDS}"); do
  if ! kill -0 "${safe_proxy_pid}" >/dev/null 2>&1; then
    echo "Safe Proxy exited before it was ready." >&2
    exit 1
  fi
  if curl -fsS "${ready_url}" >/dev/null 2>&1; then
    ready="yes"
    break
  fi
  sleep 1
done

if [ -z "${ready}" ]; then
  echo "Safe Proxy did not answer ${ready_url} within ${READY_TIMEOUT_SECONDS}s." >&2
  exit 1
fi
echo "Safe Proxy is ready on 127.0.0.1:${port}."

"$@"
