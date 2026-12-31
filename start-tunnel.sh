#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ ! -f "$DIR/.env" ]]; then
  echo "ERROR: $DIR/.env not found. Copy .env.example to .env and fill in CONTROL_PLANE_TUNNEL_ID and CONTROL_PLANE_API_KEY." >&2
  exit 1
fi

set -a
# shellcheck disable=SC1091
source "$DIR/.env"
set +a

if [[ -z "${CONTROL_PLANE_TUNNEL_ID:-}" || "$CONTROL_PLANE_TUNNEL_ID" == "tunnel_replace_me" ]]; then
  echo "ERROR: CONTROL_PLANE_TUNNEL_ID is missing or still a placeholder in .env." >&2
  exit 1
fi

if [[ -z "${CONTROL_PLANE_API_KEY:-}" || "$CONTROL_PLANE_API_KEY" == "sk-replace-me" ]]; then
  echo "ERROR: CONTROL_PLANE_API_KEY is missing or still a placeholder in .env." >&2
  exit 1
fi

BIN="$DIR/bin/tunnel-client-runtime"
if [[ ! -x "$BIN" ]]; then
  echo "ERROR: $BIN not found or not executable." >&2
  exit 1
fi

BRIDGE_PORT="${BRIDGE_PORT:-8790}"
TUNNEL_HEALTH_ADDR="${TUNNEL_HEALTH_ADDR:-127.0.0.1:8791}"

export CONTROL_PLANE_TUNNEL_ID
export CONTROL_PLANE_API_KEY
export MCP_SERVER_URL="http://127.0.0.1:${BRIDGE_PORT}/mcp"
export MCP_OAUTH_DISCOVERY="disabled"
export HEALTH_LISTEN_ADDR="$TUNNEL_HEALTH_ADDR"
export ADMIN_UI_ENABLED="false"

if [[ -n "${MCP_LOOPBACK_TOKEN:-}" ]]; then
  export MCP_EXTRA_HEADERS="Authorization: env:GD_TUNNEL_AUTH"
  export GD_TUNNEL_AUTH="Bearer ${MCP_LOOPBACK_TOKEN}"
fi

echo "Starting tunnel-client-runtime for tunnel ${CONTROL_PLANE_TUNNEL_ID} -> ${MCP_SERVER_URL} (health: http://${TUNNEL_HEALTH_ADDR}/health?details=true)"
exec "$BIN" run
