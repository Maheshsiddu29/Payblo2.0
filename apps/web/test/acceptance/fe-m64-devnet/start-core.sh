#!/bin/sh
# FE-M6.4 real-devnet physical acceptance: Core fc0e313 on 127.0.0.1:18826, its own database, the dedicated
# faucet-funded devnet fee payer (local signing), two independent devnet RPC endpoints. No fiat, conversion or lending.
# Usage: start-core.sh <https origin, e.g. https://mac.tailnet.ts.net>
set -eu
ORIGIN="${1:?Give the HTTPS origin}"
S="$HOME/.config/payblo/secrets/fe64-devnet-acceptance"
CORE=/private/tmp/payblo-m6/core-fc0e313/apps/api
RPC_URLS=$(grep '^V2_RPC_URLS=' "$S/v2-devnet.env" | cut -d= -f2-)
MIGRATIONS=014_v2_payments.sql,015_v2_usd_settlement.sql,016_v2_lending.sql,017_v2_payment_codes.sql,018_v2_latency_instrumentation.sql,019_v2_operation_integrity.sql,020_v2_remittance_recipients.sql,021_v2_remittance_settlement.sql,022_v2_payout_authorizations.sql,023_v2_beneficiary_registrations.sql,024_v2_price_protection.sql
cd "$CORE"
exec env -i PATH="$PATH" HOME="$HOME" NODE_ENV=production \
  V2_CLUSTER=solana-devnet V2_MAINNET_ENABLED=false V2_RPC_URLS="$RPC_URLS" \
  V2_FEE_PAYER_KEYPAIR_PATH="$S/fee-payer.json" V2_SIGNING_ENVIRONMENT=local \
  DATABASE_URL=postgres://m6_local@127.0.0.1:55546/payblo_fe64_devnet V2_DATABASE_NAME=payblo_fe64_devnet \
  DATABASE_MIGRATIONS_APPROVED="$MIGRATIONS" \
  V2_WEB_ORIGIN="$ORIGIN" V2_PROXY_TOKEN="$(cat "$S/proxy-token")" PORT=18826 V2_LISTEN_HOST=127.0.0.1 \
  node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON src/v2/server.ts
