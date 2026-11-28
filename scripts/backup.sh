#!/usr/bin/env bash
# FriendConnect — Safe Backup Script
# Creates a restricted (chmod 600) timestamped database + uploads archive.
#
# Usage: ./scripts/backup.sh [--include-env]
# Environment overrides:
#   FRIENDCONNECT_DIR — repository/deployment root (default: parent of scripts/)
#   BACKUP_DIR        — output directory (default: ${APP_DIR}/backups)
#   RETENTION_DAYS    — days to keep archives (default: 30)
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${FRIENDCONNECT_DIR:-$(cd "${SCRIPT_DIR}/.." && pwd)}"
BACKUP_DIR="${BACKUP_DIR:-${APP_DIR}/backups}"
RETENTION_DAYS="${RETENTION_DAYS:-30}"
INCLUDE_ENV=false

for arg in "$@"; do
  case "$arg" in
    --include-env) INCLUDE_ENV=true ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done

TIMESTAMP="$(date +%Y%m%d_%H%M%S)"
BACKUP_PATH="${BACKUP_DIR}/${TIMESTAMP}"
mkdir -p "$BACKUP_PATH"
cleanup_partial() {
  if [ -d "$BACKUP_PATH" ]; then
    rm -rf "$BACKUP_PATH"
  fi
}
trap cleanup_partial EXIT

cd "$APP_DIR"

# Safely load .env without xargs word-splitting or shell command evaluation.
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

echo "=== FriendConnect Backup ==="
echo "App dir: $APP_DIR"
echo "Time: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "Backup path: ${BACKUP_PATH}.tar.gz"

# 1. Database backup
echo "[1/3] Backing up database..."
if [[ "$DATABASE_URL" == mysql://* || "$DATABASE_URL" == mariadb://* ]]; then
  eval "$(node -e '
    const u = new URL(process.env.DATABASE_URL);
    const q = (s) => JSON.stringify(String(s));
    console.log("DB_HOST=" + q(u.hostname || "127.0.0.1"));
    console.log("DB_PORT=" + q(u.port || "3306"));
    console.log("DB_USER=" + q(decodeURIComponent(u.username || "")));
    console.log("DB_PASS=" + q(decodeURIComponent(u.password || "")));
    console.log("DB_NAME=" + q(decodeURIComponent(u.pathname.replace(/^\//, ""))));
  ')"
  # Pass password via MYSQL_PWD instead of -p"$DB_PASS" so it never leaks to `ps`.
  MYSQL_PWD="$DB_PASS" mysqldump \
    --host="$DB_HOST" \
    --port="$DB_PORT" \
    --user="$DB_USER" \
    --single-transaction \
    --routines \
    --triggers \
    "$DB_NAME" > "${BACKUP_PATH}/database.sql"
  unset DB_PASS
  echo "  OK: MySQL dump database.sql ($(du -h "${BACKUP_PATH}/database.sql" | cut -f1))"
elif [[ "$DATABASE_URL" == file:* ]]; then
  DB_REL="${DATABASE_URL#file:}"
  DB_REL="${DB_REL%%\?*}"
  if [[ "$DB_REL" == /* ]]; then
    DB_FILE="$DB_REL"
  else
    DB_FILE="${APP_DIR}/${DB_REL}"
  fi
  if [ ! -f "$DB_FILE" ]; then
    echo "  ERROR: SQLite database file not found: $DB_FILE" >&2
    exit 1
  fi
  # Online WAL-safe backup (never raw `cp` a live WAL-mode SQLite file).
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "$DB_FILE" ".timeout 10000" ".backup '${BACKUP_PATH}/database.sqlite'"
  else
    node -e '
      const Database = require("better-sqlite3");
      const src = new Database(process.argv[1], { readonly: true });
      src.backup(process.argv[2])
        .then(() => { src.close(); })
        .catch((err) => { src.close(); console.error(err); process.exit(1); });
    ' "$DB_FILE" "${BACKUP_PATH}/database.sqlite"
  fi
  echo "  OK: WAL-consistent SQLite backup database.sqlite ($(du -h "${BACKUP_PATH}/database.sqlite" | cut -f1))"
else
  echo "  WARN: DATABASE_URL is unset or unrecognized; skipping database backup" >&2
fi

# 2. Uploads backup
echo "[2/3] Backing up uploads..."
UPLOAD_SRC="${UPLOAD_DIR:-${APP_DIR}/upload}"
if [ -d "$UPLOAD_SRC" ]; then
  tar czf "${BACKUP_PATH}/uploads.tar.gz" -C "$(dirname "$UPLOAD_SRC")" "$(basename "$UPLOAD_SRC")"
  echo "  OK: uploads.tar.gz ($(du -h "${BACKUP_PATH}/uploads.tar.gz" | cut -f1))"
else
  echo "  NOTE: Upload directory not present ($UPLOAD_SRC), skipping"
fi

# 3. Config backup — NEVER archive plaintext secrets unless explicitly opted in
echo "[3/3] Configuration snapshot..."
if [ "$INCLUDE_ENV" = true ] && [ -f "${APP_DIR}/.env" ]; then
  cp "${APP_DIR}/.env" "${BACKUP_PATH}/.env.backup"
  chmod 600 "${BACKUP_PATH}/.env.backup"
  echo "  OK: .env included because --include-env was explicitly passed"
else
  echo "  OK: Plaintext .env omitted by default (pass --include-env to include)"
fi

tar czf "${BACKUP_PATH}.tar.gz" -C "$BACKUP_DIR" "$TIMESTAMP"
chmod 600 "${BACKUP_PATH}.tar.gz"
rm -rf "$BACKUP_PATH"

echo ""
echo "=== Backup complete: ${BACKUP_PATH}.tar.gz ==="
echo "Size: $(du -h "${BACKUP_PATH}.tar.gz" | cut -f1)"

if [[ "$RETENTION_DAYS" =~ ^[0-9]+$ ]] && [ "$RETENTION_DAYS" -gt 0 ]; then
  find "$BACKUP_DIR" -maxdepth 1 -name "*.tar.gz" -mtime +"$RETENTION_DAYS" -delete 2>/dev/null || true
fi
