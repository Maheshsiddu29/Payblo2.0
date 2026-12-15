#!/bin/sh
# FE-M6.4: serve the devnet acceptance app privately on this Mac's tailnet HTTPS name (Tailscale Serve, never Funnel).
# Exposes ONLY http://127.0.0.1:3216. Core (18826), PostgreSQL (55546) and every lab port stay on loopback.
set -eu
TS=$(command -v tailscale || echo /Applications/Tailscale.app/Contents/MacOS/Tailscale)
[ -x "$TS" ] || { echo "Install Tailscale first (see the instructions)."; exit 1; }
DNS=$("$TS" status --json | python3 -c 'import sys,json; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))')
case "$DNS" in *.ts.net) ;; *) echo "No tailnet HTTPS name (enable MagicDNS and HTTPS in the Tailscale admin console)."; exit 1 ;; esac
ORIGIN="https://$DNS"
if "$TS" funnel status 2>/dev/null | grep -qi "funnel on"; then echo "Refusing: Funnel is on. Run: $TS funnel reset"; exit 1; fi
D=/private/tmp/payblo-m6-fe64/devnet; WEB=/private/tmp/payblo-m6-fe64/frontend-aaaa293
for port in 3216 18826; do P=$(lsof -t -nP -iTCP:$port -sTCP:LISTEN || true); [ -n "$P" ] && kill $P; done
sleep 2
nohup "$D/start-core.sh" "$ORIGIN" > "$D/core.log" 2>&1 &
for i in $(seq 1 30); do grep -q "Server listening" "$D/core.log" && break; sleep 1; done
grep -q "Server listening" "$D/core.log" || { echo "Core did not start; see $D/core.log"; exit 1; }
nohup "$D/start-web.sh" "$ORIGIN" "$WEB" > "$D/web.log" 2>&1 &
for i in $(seq 1 30); do curl -s -o /dev/null http://127.0.0.1:3216/v2 && break; sleep 1; done
"$TS" serve --bg --https=443 http://127.0.0.1:3216
"$TS" serve status
echo "$ORIGIN" > "$D/origin.txt"
echo "Payblo devnet acceptance: $ORIGIN/v2"
