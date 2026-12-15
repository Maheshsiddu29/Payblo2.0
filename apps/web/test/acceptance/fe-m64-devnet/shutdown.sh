#!/bin/sh
# FE-M6.4: stop the private HTTPS exposure and the devnet acceptance runtime. The private-ledger labs keep running.
TS=$(command -v tailscale || echo /Applications/Tailscale.app/Contents/MacOS/Tailscale)
[ -x "$TS" ] && { "$TS" serve reset; "$TS" funnel reset 2>/dev/null; "$TS" serve status; }
for port in 3216 18826; do P=$(lsof -t -nP -iTCP:$port -sTCP:LISTEN || true); [ -n "$P" ] && kill $P && echo "stopped :$port"; done
# Optional, afterwards: disconnect this Mac from the tailnet with "$TS down".
