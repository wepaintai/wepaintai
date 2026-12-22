#!/bin/zsh
# Nightly backup of the self-hosted Convex deployment.
# Exports all tables + file storage to a dated zip and prunes old ones.
# Requires selfhost/.env.convex with:
#   CONVEX_SELF_HOSTED_URL=http://127.0.0.1:3210
#   CONVEX_SELF_HOSTED_ADMIN_KEY=<from generate_admin_key.sh>
set -euo pipefail
umask 077
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
zmodload -F zsh/stat b:zstat

REPO_DIR="${WEPAINTAI_DIR:-$HOME/apps/wepaintai}"
BACKUP_DIR="${WEPAINTAI_BACKUP_DIR:-$HOME/Backups/wepaintai/selfhosted}"
KEEP=14

die() {
  print -u2 -- "backup.sh: ERROR: $*"
  exit 1
}

[ -d "$REPO_DIR" ] || die "repo checkout not found at $REPO_DIR (set WEPAINTAI_DIR)."
[ -f "$REPO_DIR/selfhost/.env.convex" ] \
  || die "$REPO_DIR/selfhost/.env.convex is missing (CONVEX_SELF_HOSTED_URL + CONVEX_SELF_HOSTED_ADMIN_KEY)."
[ -x "$REPO_DIR/node_modules/.bin/convex" ] \
  || die "Convex CLI not installed in $REPO_DIR (node_modules/.bin/convex missing). Run: cd $REPO_DIR && corepack pnpm install --frozen-lockfile"

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

LOCK_DIR="$BACKUP_DIR/.backup.lock"
LOCK_HELD=0
TMP_FILE=""

cleanup() {
  if [ -n "$TMP_FILE" ] && [ -e "$TMP_FILE" ]; then
    rm -f -- "$TMP_FILE"
  fi
  if [ "$LOCK_HELD" -eq 1 ]; then
    rm -rf -- "$LOCK_DIR"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

reclaim_stale_lock() {
  local stale_dir="$BACKUP_DIR/.backup.lock.stale.$$"
  if mv "$LOCK_DIR" "$stale_dir" 2>/dev/null; then
    rm -rf -- "$stale_dir"
  fi
}

if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  owner_pid=""
  if [ -f "$LOCK_DIR/pid" ]; then
    owner_pid="$(tr -d '[:space:]' < "$LOCK_DIR/pid" 2>/dev/null || true)"
  fi
  case "$owner_pid" in
    ''|*[!0-9]*)
      # Empty or corrupt PID file: only reclaim once the lock directory is >10s
      # old so we never race a peer still writing its pid file.
      lock_mtime="$(zstat +mtime "$LOCK_DIR" 2>/dev/null || echo 0)"
      now_epoch="$(date +%s)"
      if (( lock_mtime > 0 && now_epoch - lock_mtime > 10 )); then
        reclaim_stale_lock
      fi
      ;;
    *)
      if ! kill -0 "$owner_pid" 2>/dev/null; then
        reclaim_stale_lock
      fi
      ;;
  esac
  mkdir "$LOCK_DIR" 2>/dev/null \
    || die "another backup is already running (lock: $LOCK_DIR)."
fi
LOCK_HELD=1
print -r -- "$$" > "$LOCK_DIR/pid.tmp"
mv -f -- "$LOCK_DIR/pid.tmp" "$LOCK_DIR/pid"

cd "$REPO_DIR"

export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null 2>&1; then
  setopt local_options null_glob
  nvm_bins=("$HOME/.nvm/versions/node"/*/bin)
  if (( ${#nvm_bins[@]} > 0 )); then
    NVM_NODE=$(printf '%s\n' "${nvm_bins[@]}" | sort -V | tail -1)
    [ -n "$NVM_NODE" ] && export PATH="$NVM_NODE:$PATH"
  fi
fi

command -v node >/dev/null 2>&1 || die "node not found on PATH (Homebrew or nvm)."
command -v corepack >/dev/null 2>&1 || die "corepack not found on PATH (ships with node)."

STAMP=$(date +%Y-%m-%d_%H%M%S)
BACKUP_FILE="$BACKUP_DIR/wepaintai-$STAMP.zip"
TMP_FILE="$BACKUP_DIR/.wepaintai-$STAMP.$$.tmp.zip"

corepack pnpm exec convex export \
  --env-file "$REPO_DIR/selfhost/.env.convex" \
  --include-file-storage \
  --path "$TMP_FILE"

# Verify archive integrity before publishing the backup, recycling the backend, or pruning older zips.
if ! unzip -tq "$TMP_FILE" >/dev/null; then
  die "Backup archive failed integrity verification: $TMP_FILE"
fi

mv -f -- "$TMP_FILE" "$BACKUP_FILE"
TMP_FILE=""

# Current self-hosted Convex builds retain hundreds of MiB of anonymous memory
# after each file-storage export (get-convex/convex-backend#435). Recycle the
# backend only after the backup is safely downloaded. This causes a few seconds
# of API unavailability during the nightly maintenance window.
if [ "${RESTART_CONVEX_AFTER_BACKUP:-true}" = "true" ]; then
  cd "$REPO_DIR"
  docker compose -f selfhost/docker-compose.yml restart backend
  healthy=""
  for _ in $(seq 1 60); do
    if curl -fsS http://127.0.0.1:3210/version >/dev/null \
      && curl -fsS http://127.0.0.1:3211/health >/dev/null; then
      healthy=1
      break
    fi
    sleep 1
  done
  if [ -z "$healthy" ]; then
    echo "Backup succeeded, but Convex did not recover after restart" >&2
    exit 1
  fi
fi

# Prune: keep the most recent $KEEP backups safely even if BACKUP_DIR has spaces
setopt local_options null_glob
backups=("$BACKUP_DIR"/wepaintai-*.zip(Om))
if (( ${#backups[@]} > KEEP )); then
  prune_count=$(( ${#backups[@]} - KEEP ))
  rm -f -- "${backups[@]:0:$prune_count}"
fi

echo "Backup complete: $BACKUP_FILE"
