#!/bin/sh
# Starts the v2 payment API in a container.
#
# Platforms mount secret files with modes and owners the image cannot choose
# (often root-owned), and the fee-payer loader refuses a key readable by
# anyone but its owner. When V2_FEE_PAYER_MOUNT_DIR names the mounted
# directory, its fee-payer.json and fee-payer.binding.json are copied into a
# fresh directory owned by the unprivileged `node` user (700, files 600) and
# V2_FEE_PAYER_KEYPAIR_PATH points at the copy. The loader then still checks
# the binding's cluster and address.
#
# The same applies to the USD settlement collection binding: when
# V2_USD_COLLECTION_MOUNT_DIR names its mounted directory, only
# collection-wallet.binding.json is copied (600) and
# V2_USD_COLLECTION_BINDING_PATH points at the copy. The server needs the
# binding only; a mounted collection key is refused and the API does not start.
#
# The script starts as root only to read the mounts, then drops to `node`
# before the API starts; the API never runs as root. Nothing here prints key
# material.
set -eu

run_user=node

if [ -n "${V2_FEE_PAYER_MOUNT_DIR:-}" ]; then
  umask 077
  private_dir=$(mktemp -d /tmp/payblo-fee-payer.XXXXXX)
  cp "$V2_FEE_PAYER_MOUNT_DIR/fee-payer.json" "$private_dir/fee-payer.json"
  cp "$V2_FEE_PAYER_MOUNT_DIR/fee-payer.binding.json" "$private_dir/fee-payer.binding.json"
  chmod 700 "$private_dir"
  chmod 600 "$private_dir/fee-payer.json" "$private_dir/fee-payer.binding.json"
  if [ "$(id -u)" = "0" ]; then
    chown -R "$run_user:$run_user" "$private_dir"
  fi
  V2_FEE_PAYER_KEYPAIR_PATH="$private_dir/fee-payer.json"
  export V2_FEE_PAYER_KEYPAIR_PATH
  unset V2_FEE_PAYER_MOUNT_DIR
fi

if [ -n "${V2_USD_COLLECTION_MOUNT_DIR:-}" ]; then
  if [ -e "$V2_USD_COLLECTION_MOUNT_DIR/collection-wallet.json" ]; then
    echo "v2-start: the collection key must never be mounted; refusing to start" >&2
    exit 1
  fi
  umask 077
  collection_dir=$(mktemp -d /tmp/payblo-collection.XXXXXX)
  cp "$V2_USD_COLLECTION_MOUNT_DIR/collection-wallet.binding.json" "$collection_dir/collection-wallet.binding.json"
  chmod 700 "$collection_dir"
  chmod 600 "$collection_dir/collection-wallet.binding.json"
  if [ "$(id -u)" = "0" ]; then
    chown -R "$run_user:$run_user" "$collection_dir"
  fi
  V2_USD_COLLECTION_BINDING_PATH="$collection_dir/collection-wallet.binding.json"
  export V2_USD_COLLECTION_BINDING_PATH
  unset V2_USD_COLLECTION_MOUNT_DIR
fi

if [ "$(id -u)" = "0" ]; then
  exec setpriv --reuid="$run_user" --regid="$run_user" --init-groups --no-new-privs -- node apps/api/dist/v2/server.js
fi
exec node apps/api/dist/v2/server.js
