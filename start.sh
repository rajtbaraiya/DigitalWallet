#!/usr/bin/env sh
# Start the Digital Wallet (backend + frontend) and open it in the browser.
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Download it from https://nodejs.org (version 22.13 or newer)."
  exit 1
fi
exec node start.js "$@"
