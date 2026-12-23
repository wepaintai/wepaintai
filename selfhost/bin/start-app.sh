#!/bin/zsh
# Starts the built wepaintai node server. Used by the launchd agent.
# Build first with: corepack pnpm build
set -euo pipefail

REPO_DIR="${WEPAINTAI_DIR:-$HOME/apps/wepaintai}"
cd "$REPO_DIR"

# launchd has a minimal PATH; add Homebrew and nvm locations safely (no NOMATCH abort)
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null 2>&1; then
  setopt local_options null_glob
  nvm_bins=("$HOME/.nvm/versions/node"/*/bin)
  if (( ${#nvm_bins[@]} > 0 )); then
    NVM_NODE=$(printf '%s\n' "${nvm_bins[@]}" | sort -V | tail -1)
    [ -n "$NVM_NODE" ] && export PATH="$NVM_NODE:$PATH"
  fi
fi

if ! command -v node >/dev/null 2>&1; then
  print -u2 -- "start-app.sh: ERROR: node not found on PATH (Homebrew or nvm)."
  exit 1
fi

SERVER_ENTRY="$REPO_DIR/.output/server/index.mjs"
if [ ! -f "$SERVER_ENTRY" ]; then
  print -u2 -- "start-app.sh: ERROR: built server entrypoint not found at $SERVER_ENTRY. Run: cd $REPO_DIR && corepack pnpm build"
  exit 1
fi

# zsh presets $HOST to the machine hostname, so never default from it:
# binding to the hostname listens on [::1] and the tunnel (127.0.0.1) gets 502.
export HOST="${WEPAINTAI_HOST:-127.0.0.1}"
export NITRO_HOST="$HOST"
export PORT="${PORT:-3000}"
exec node "$SERVER_ENTRY"
