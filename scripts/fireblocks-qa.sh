#!/usr/bin/env bash
# Run from any directory. See docs/testing/fireblocks-playwright.md.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."

# Keep the application and read-only settlement checks on the same Compose database.
export FIREBLOCKS_QA_DATABASE="${FIREBLOCKS_QA_DATABASE:-sdp}"
if [[ ! "$FIREBLOCKS_QA_DATABASE" =~ ^sdp(_[a-z0-9_]{1,40})?$ ]]; then
  echo "Choose sdp or a dedicated sdp_<suffix> QA database." >&2
  exit 1
fi

qa_compose() {
  docker compose -p sdp-fireblocks-qa -f infra/postgres/docker-compose.yml \
    -f scripts/fireblocks-qa.compose.yml "$@"
}

qa_browser() (
  cd apps/sdp-web
  unset FIREBLOCKS_QA_CONFIG FIREBLOCKS_LEGACY_QUORUM
  export SOLANA_RPC_DEFAULT_DEVNET_API_KEY_URL="${SOLANA_RPC_DEFAULT_DEVNET_API_KEY_URL:-https://api.devnet.solana.com}"
  ./node_modules/.bin/playwright test --config playwright.fireblocks.config.ts "$@"
)

case "${1:-}" in
  start)
    qa_compose up -d --wait postgres redis
    export DOPPLER_CONFIG=dev
    exec scripts/doppler/run-with-config.sh bash scripts/fireblocks-qa.sh _serve
    ;;
  _serve)
    # The API re-reads this file *after* inheriting the process environment.
    if [[ -e apps/sdp-api/.env.local ]]; then
      echo "Use a clean QA worktree without apps/sdp-api/.env.local (it overrides the isolated DB)." >&2
      exit 1
    fi
    export SDP_DEPLOYMENT_MODE=local ENVIRONMENT=development
    # Never sponsor a QA movement. An accidental sync path must fail visibly.
    unset KORA_DEVNET_URL KORA_DEVNET_RPC_URL KORA_MAINNET_URL KORA_MAINNET_RPC_URL
    unset KORA_DEVNET_API_KEY KORA_MAINNET_API_KEY
    export KORA_LOCAL_STATE_DIR="$PWD/.secrets/fireblocks-qa/no-kora"
    # This database has its own lifetime. Keep its pepper stable across restarts.
    mkdir -p .secrets/fireblocks-qa
    pepper=.secrets/fireblocks-qa/pepper
    if [[ ! -f "$pepper" ]]; then
      (set -C; openssl rand -hex 32 > "$pepper")
    fi
    API_KEY_PEPPER="$(cat "$pepper")"
    export API_KEY_PEPPER
    # BYOK submissions need their own stable fingerprint key across retries.
    fingerprint=.secrets/fireblocks-qa/credential-fingerprint-pepper
    if [[ ! -f "$fingerprint" ]]; then
      (set -C; openssl rand -hex 32 > "$fingerprint")
    fi
    CREDENTIAL_FINGERPRINT_PEPPER="$(cat "$fingerprint")"
    [[ "$CREDENTIAL_FINGERPRINT_PEPPER" =~ ^[0-9a-f]{64}$ ]] || {
      echo "Invalid QA credential fingerprint pepper in $fingerprint" >&2
      exit 1
    }
    export CREDENTIAL_FINGERPRINT_PEPPER
    export DATABASE_URL="postgresql://sdp:sdp@127.0.0.1:55476/$FIREBLOCKS_QA_DATABASE" REDIS_URL=redis://127.0.0.1:56376
    export SDP_API_RESET_LOCAL_STATE=0 SDP_RELEASE_CHANNEL=experimental
    export SDP_API_PORT=8824 SDP_WORKER_PORT=8826 SDP_SAFE_PROXY_PORT=8828 PORT=3037
    export SDP_API_BASE_URL=http://127.0.0.1:8824 NEXT_PUBLIC_SDP_API_BASE_URL=http://127.0.0.1:8824
    export PUBLIC_API_ORIGIN=http://localhost:8824 NEXT_PUBLIC_SDP_WEB_URL=http://localhost:3037/
    export SAFE_PROXY_PROVIDER_TIMEOUT_MS=60000
    # Avoid accidentally connecting the browser to another checkout.
    for port in 8824 8826 3037; do
      if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
        echo "QA port $port is occupied." >&2
        exit 1
      fi
    done
    exec scripts/safe-proxy/run.sh -- ./node_modules/.bin/turbo run dev dev:worker \
      --filter=@sdp/api --filter=sdp-web --env-mode=loose --continue=never
    ;;
  stop) qa_compose stop ;;
  offline)
    qa_browser --project fireblocks-controller
    (cd packages/sdp-custody && ./node_modules/.bin/vitest run fireblocks)
    (cd apps/sdp-safe-proxy && node --import tsx --test "src/**/*.test.ts")
    (cd apps/sdp-web && TZ=UTC NODE_OPTIONS=--no-experimental-webstorage \
      ./node_modules/.bin/vitest run fireblocks wallet-setup-flow byok-actions add-connection-flow \
        rotate-credentials-modal wallet-detail-view earn-operation-review earn-deposit-section \
        earn-withdraw-section earn-movements use-onchain-send-wizard)
    (cd apps/sdp-api && ./node_modules/.bin/vitest run fireblocks)
    ;;
  login|csr|connect|preflight|review|rehearse|walk|sol|usdc|deposit|withdraw)
    export FIREBLOCKS_SANDBOX_STEP="$1"
    if [[ "$1" =~ ^(walk|sol|usdc|deposit|withdraw)$ ]]; then
      [[ "${2:-}" == --send-devnet && "${3:-}" =~ ^[a-zA-Z0-9_-]{1,64}$ ]] || {
        echo "Use $1 --send-devnet <unique-run-id> after reviewing the sandbox fixture." >&2
        exit 1
      }
      export FIREBLOCKS_SANDBOX_RUN="$3"
    fi
    unset FIREBLOCKS_SANDBOX_WALK
    if [[ "$1" == walk ]]; then
      export FIREBLOCKS_SANDBOX_WALK=1
      for step in preflight review sol usdc deposit withdraw; do
        export FIREBLOCKS_SANDBOX_STEP="$step"
        qa_browser --project fireblocks-sandbox --headed --grep "@$step$"
      done
    else
      qa_browser --project fireblocks-sandbox --headed --grep "@$1$"
    fi
    ;;
  *)
    echo "Usage: bash scripts/fireblocks-qa.sh offline|start|stop|login|csr|connect|preflight|review|rehearse|{walk|sol|usdc|deposit|withdraw} --send-devnet RUN_ID" >&2
    exit 1
    ;;
esac
