#!/bin/bash
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Opening nodejs.org: install the LTS version, then double-click this file again."
  open https://nodejs.org
  read -p "Press Enter to close."
  exit 1
fi
if [ ! -d node_modules ]; then
  echo "First time: installing Orbit... (about 30 seconds)"
  npm install --no-fund --no-audit
fi
echo
echo "  Orbit is starting. Your browser will open in a few seconds."
echo "  Keep this window open while you use Orbit. Close it to stop."
echo
(sleep 4; open http://localhost:3000) &
node server.js
