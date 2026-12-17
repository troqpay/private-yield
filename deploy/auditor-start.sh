#!/bin/sh
# Writes the view key from its variable to a file only this user reads, makes a
# throwaway Stellar CLI identity that only unlocks the CLI's local storage, and
# runs the auditor. Nothing here prints a key.
set -eu
umask 077
: "${GVK_PRIVATE_KEY_JSON:?set GVK_PRIVATE_KEY_JSON}"
mkdir -p "$HOME/.privatepay"
printf '%s' "$GVK_PRIVATE_KEY_JSON" > "$HOME/.privatepay/gvk.json"
unset GVK_PRIVATE_KEY_JSON
stellar keys generate auditor-storage --overwrite >/dev/null 2>&1 || stellar keys generate auditor-storage >/dev/null
export GVK_KEY_FILE="$HOME/.privatepay/gvk.json"
export SPP_STORAGE_ACCOUNT=auditor-storage
export SPP_DATA_DIR="$HOME/.privatepay/spp"
export SPP_CIRCUITS_DIR=/app/node_modules/spp-sdk/dist/circuits
if [ -n "${SPP_BOOTNODE_URL:-}" ]; then
  spp --deployment deployments/testnet/v2 --data-dir "$SPP_DATA_DIR" --storage-account auditor-storage config set-bootnode "$SPP_BOOTNODE_URL" >/dev/null
fi
exec node services/auditor/src/main.ts
