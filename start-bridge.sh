#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ -f "$DIR/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$DIR/.env"
  set +a
fi

BRIDGE_PORT="${BRIDGE_PORT:-8790}"
export BRIDGE_PORT

if [[ -n "${HTTPS_PROXY:-${https_proxy:-}}" ]]; then
  PROXY_STATUS="detected"
else
  PROXY_STATUS="none"
fi

echo "Starting gd-dot-bridge on http://127.0.0.1:${BRIDGE_PORT}/mcp (HTTPS_PROXY=${PROXY_STATUS})"
exec node --use-env-proxy "$DIR/src/bridge-server.mjs"
