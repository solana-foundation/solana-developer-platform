#!/usr/bin/env bash
# `pnpm dev:api`: the local Safe Proxy, then the API and worker that send every Privy and
# Fireblocks request through it. Runs under run-with-config.sh, so Safe Proxy reads the same
# Doppler config as the API. These exports are the run's Safe Proxy settings, as in
# scripts/kora-local/dev.sh; set SDP_SAFE_PROXY_PORT first to move it off 8791.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

export SDP_SAFE_PROXY_PORT="${SDP_SAFE_PROXY_PORT:-8791}"
export SAFE_PROXY_PROVIDER_TIMEOUT_MS=60000
export SDP_RELEASE_CHANNEL="${SDP_RELEASE_CHANNEL:-experimental}"

exec "${ROOT_DIR}/scripts/safe-proxy/run.sh" -- \
  turbo run dev dev:worker --filter=@sdp/api --env-mode=loose --continue=always
