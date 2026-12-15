#!/bin/sh
# FE-M6.4 devnet acceptance web on 127.0.0.1:3216 (the only port Tailscale Serve exposes). Same-origin API proxy to Core.
# Usage: start-web.sh <https origin> <frontend snapshot dir>
set -eu
ORIGIN="${1:?Give the HTTPS origin}"; WEB="${2:?Give the frontend snapshot}"
S="$HOME/.config/payblo/secrets/fe64-devnet-acceptance"
cd "$WEB/apps/web"
exec env PAYBLO_V2_CLUSTER=solana-devnet PAYBLO_V2_WEB_ORIGIN="$ORIGIN" PAYBLO_V2_API_ORIGIN=http://127.0.0.1:18826 \
  PAYBLO_V2_LONG_POLL=on PAYBLO_V2_PROXY_TOKEN="$(cat "$S/proxy-token")" npx next start --hostname 127.0.0.1 --port 3216
