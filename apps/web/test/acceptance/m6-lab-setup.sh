#!/bin/sh
set -eu
umask 077
: "${M6_LAB:?Set M6_LAB to a fresh directory under /private/tmp}"
case "$M6_LAB" in /private/tmp/payblo-m6*) ;; *) echo "Use an isolated /private/tmp/payblo-m6 directory." >&2; exit 1 ;; esac
mkdir -p "$M6_LAB"
cd "$M6_LAB"

for identity in authority sponsor merchant customer other; do
  if [ ! -f "$identity.json" ]; then
    solana-keygen new --silent --no-bip39-passphrase -o "$identity.json"
  fi
done

# The public mint account uses the devnet USDC address only inside the isolated ledger.
python3 - <<'PY'
import base64
import json
import struct
with open("authority.json") as key_file:
    authority = bytes(json.load(key_file)[32:])
mint = struct.pack("<I32sQBBI32s", 1, authority, 0, 6, 1, 0, bytes(32))
account = {
    "lamports": 1461600,
    "data": [base64.b64encode(mint).decode(), "base64"],
    "owner": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    "executable": False,
    "rentEpoch": 0,
}
with open("mint.json", "w") as mint_file:
    json.dump({"pubkey": "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", "account": account}, mint_file)
PY

if [ ! -f pg/PG_VERSION ]; then
  initdb -D pg --auth=trust -U m6_local --no-locale -E UTF8
fi
if ! pg_ctl -D pg status >/dev/null; then
  pg_ctl -D pg -l pg.log -o "-h 127.0.0.1 -p 55546 -k $M6_LAB" -w start
fi
if ! psql -h 127.0.0.1 -p 55546 -U m6_local -d payblo_m6 -qc 'SELECT 1' >/dev/null 2>&1; then
  createdb -h 127.0.0.1 -p 55546 -U m6_local payblo_m6
fi

exec solana-test-validator --ledger "$M6_LAB/ledger" --bind-address 127.0.0.1 \
  --rpc-port 18896 --faucet-port 19996 --gossip-port 19096 --dynamic-port-range 19600-19700 \
  --account 4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU mint.json
