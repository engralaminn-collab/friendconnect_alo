#!/usr/bin/env bash
# FriendConnect — Safe Restore Script
# Restores database + uploads from a backup archive created by scripts/backup.sh.
#
# Usage: ./scripts/restore.sh <backup-file.tar.gz> [--dry-run] [--restore-env] [--force]
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${FRIENDCONNECT_DIR:-$(cd "${SCRIPT_DIR}/.." && pwd)}"
BACKUP_FILE=""
DRY_RUN=false
RESTORE_ENV=false
FORCE=false

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=true ;;
    --restore-env) RESTORE_ENV=true ;;
    --force) FORCE=true ;;
    -*) echo "Unknown option: $arg" >&2; exit 2 ;;
    *)
      if [ -z "$BACKUP_FILE" ]; then BACKUP_FILE="$arg"
      else echo "Unexpected extra argument: $arg" >&2; exit 2
      fi
      ;;
  esac
done

if [ -z "$BACKUP_FILE" ]; then
  echo "Usage: ./scripts/restore.sh <backup-file.tar.gz> [--dry-run] [--restore-env]"
  echo "Available backups:"
  ls -1 "${APP_DIR}/backups/"*.tar.gz 2>/dev/null || echo "  (none)"
  exit 1
fi

if [ ! -f "$BACKUP_FILE" ]; then
  echo "ERROR: Backup file not found: $BACKUP_FILE" >&2
  exit 1
fi

TEMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$TEMP_DIR"
}
trap cleanup EXIT

tar xzf "$BACKUP_FILE" -C "$TEMP_DIR"
BACKUP_ROOT="$(find "$TEMP_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
if [ -z "$BACKUP_ROOT" ]; then
  echo "ERROR: Archive does not contain a valid backup directory" >&2
  exit 1
fi

echo "=== FriendConnect Restore ==="
echo "App dir: $APP_DIR"
echo "Archive: $BACKUP_FILE"
echo "Contents:"
ls -la "$BACKUP_ROOT"

if [ "$DRY_RUN" = true ]; then
  echo "DRY RUN complete — no files or databases were modified."
  exit 0
fi

echo "WARNING: This will OVERWRITE current database and uploads data."
read -r -p "Are you sure? (type YES to continue): " CONFIRM
if [ "$CONFIRM" != "YES" ]; then
  echo "Aborted."
  exit 0
fi

cd "$APP_DIR"

load_env_file() {
  local env_file="$1"
  [ -f "$env_file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*(#|$) ]] && continue
    [[ "$line" =~ ^[[:space:]]*export[[:space:]]+ ]] && line="${line#*export }"
    if [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      local key="${BASH_REMATCH[1]}"
      local val="${BASH_REMATCH[2]}"
      if [[ "$val" =~ ^\"(.*)\"$ ]]; then
        val="${BASH_REMATCH[1]}"
      elif [[ "$val" =~ ^\'(.*)\'$ ]]; then
        val="${BASH_REMATCH[1]}"
      fi
      export "${key}=${val}"
    fi
  done < "$env_file"
}

load_env_file "${APP_DIR}/.env"
DATABASE_URL="${DATABASE_URL:-}"

# 1. Restore database
echo "[1/3] Restoring database..."
if [ -f "${BACKUP_ROOT}/database.sql" ]; then
  eval "$(node -e '
    const u = new URL(process.env.DATABASE_URL);
    const q = (s) => JSON.stringify(String(s));
    console.log("DB_HOST=" + q(u.hostname || "127.0.0.1"));
    console.log("DB_PORT=" + q(u.port || "3306"));
    console.log("DB_USER=" + q(decodeURIComponent(u.username || "")));
    console.log("DB_PASS=" + q(decodeURIComponent(u.password || "")));
    console.log("DB_NAME=" + q(decodeURIComponent(u.pathname.replace(/^\//, ""))));
  ')"
  MYSQL_PWD="$DB_PASS" mysql \
    --host="$DB_HOST" \
    --port="$DB_PORT" \
    --user="$DB_USER" \
    "$DB_NAME" < "${BACKUP_ROOT}/database.sql"
  unset DB_PASS
  echo "  OK: MySQL restored"
elif [ -f "${BACKUP_ROOT}/database.sqlite" ]; then
  DB_REL="${DATABASE_URL#file:}"
  DB_REL="${DB_REL%%\?*}"
  if [[ "$DB_REL" == /* ]]; then
    DB_FILE="$DB_REL"
  else
    DB_FILE="${APP_DIR}/${DB_REL}"
  fi
  mkdir -p "$(dirname "$DB_FILE")"
  # Guard against replacing a live SQLite database while app/socket still holds it open.
  if [ "$FORCE" != true ] && [ -f "$DB_FILE" ]; then
    OPEN_PIDS=""
    if command -v fuser >/dev/null 2>&1; then
      OPEN_PIDS="$(fuser "$DB_FILE" "${DB_FILE}-wal" "${DB_FILE}-shm" 2>/dev/null || true)"
    elif command -v lsof >/dev/null 2>&1; then
      OPEN_PIDS="$(lsof -t "$DB_FILE" "${DB_FILE}-wal" "${DB_FILE}-shm" 2>/dev/null || true)"
    fi
    if [ -n "$OPEN_PIDS" ]; then
      echo "ERROR: SQLite database is currently open by running process(es): $OPEN_PIDS" >&2
      echo "Stop the app and socket server before restoring to avoid WAL/SHM corruption (or pass --force only if you are certain)." >&2
      exit 1
    fi
  fi
  # Remove stale WAL/SHM sidecars so SQLite does not replay old transactions over restored DB
  rm -f "${DB_FILE}-wal" "${DB_FILE}-shm"
  cp "${BACKUP_ROOT}/database.sqlite" "$DB_FILE"
  echo "  OK: SQLite restored to $DB_FILE"
fi

# 2. Restore uploads
echo "[2/3] Restoring uploads..."
if [ -f "${BACKUP_ROOT}/uploads.tar.gz" ]; then
  UPLOAD_TARGET="${UPLOAD_DIR:-${APP_DIR}/upload}"
  mkdir -p "$(dirname "$UPLOAD_TARGET")"
  tar xzf "${BACKUP_ROOT}/uploads.tar.gz" -C "$(dirname "$UPLOAD_TARGET")"
  echo "  OK: Uploads restored"
fi

# 3. Restore config (opt-in only)
echo "[3/3] Configuration..."
if [ "$RESTORE_ENV" = true ] && [ -f "${BACKUP_ROOT}/.env.backup" ]; then
  cp "${BACKUP_ROOT}/.env.backup" "${APP_DIR}/.env"
  chmod 600 "${APP_DIR}/.env"
  echo "  OK: .env restored"
else
  echo "  OK: .env left untouched (pass --restore-env to overwrite)"
fi

echo ""
echo "=== Restore complete ==="
echo "Restart the application processes to pick up restored data."
