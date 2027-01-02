#!/usr/bin/env bash
# WorkshopOne Unified — Idempotent Off-Site DR Backup Sync via rclone.
#
# Syncs:
#   1. Latest verified PostgreSQL custom-format dump (`workshopone-pg-*.dump`) plus its
#      `.sha256`, `.manifest.json`, and `backup-status.json` -> `${RCLONE_REMOTE}/postgres/`
#   2. Application uploads directory (`UPLOAD_DIR`)         -> `${RCLONE_REMOTE}/uploads/`
#   3. Encrypted key archives ONLY (`*.age`, `*.gpg`, `*.enc`) from `KEY_BACKUP_DIR`
#      -> `${RCLONE_REMOTE}/keys/` (NEVER syncs `.env` or raw plaintext `*.key` files)
#
# Configuration (via environment or ENV_FILE; NEVER prints secrets):
#   RCLONE_REMOTE       Required remote target (e.g. b2:workshopone-dr/prod or gdrive:WorkshopOne-DR)
#   RCLONE_BIN          Path to rclone binary (default: rclone)
#   BACKUP_DIR          Local PostgreSQL backup directory (default: /opt/workshopone-unified/backups)
#   UPLOAD_DIR          Local uploads directory (default: /opt/workshopone-unified/uploads)
#   KEY_BACKUP_DIR      Optional directory of pre-encrypted key backups (*.age, *.gpg, *.enc)
#   ENV_FILE            Optional .env file to read non-secret path/remote vars (default: /opt/workshopone-unified/app/.env)
#   DRY_RUN             Set to 1 (or pass --dry-run) to preview transfers without modifying remote
#
# Usage:
#   RCLONE_REMOTE="b2:workshopone-dr/prod" bash scripts/offsite-rclone-sync.sh --dry-run
#   RCLONE_REMOTE="b2:workshopone-dr/prod" bash scripts/offsite-rclone-sync.sh

set -Eeuo pipefail

DRY_RUN="${DRY_RUN:-0}"
for arg in "$@"; do
  case "$arg" in
    --dry-run|-n)
      DRY_RUN=1
      ;;
    --help|-h)
      sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg (supported: --dry-run, --help)" >&2
      exit 2
      ;;
  esac
done

ENV_FILE="${ENV_FILE:-/opt/workshopone-unified/app/.env}"

# Read only allow-listed non-secret path/remote variables from ENV_FILE without ever printing values.
load_safe_env_var() {
  local key="$1"
  local file="$2"
  [ -f "$file" ] || return 0
  if [ -n "${!key:-}" ]; then return 0; fi
  local line val
  line=$(grep -E "^${key}=" "$file" | tail -n 1 || true)
  [ -n "$line" ] || return 0
  val="${line#*=}"
  val="${val%$'\r'}"
  val="${val%% #*}"
  val="${val#\"}"
  val="${val%\"}"
  val="${val#\'}"
  val="${val%\'}"
  if [ -n "$val" ]; then
    printf -v "$key" '%s' "$val"
  fi
}

for k in RCLONE_REMOTE RCLONE_BIN BACKUP_DIR UPLOAD_DIR KEY_BACKUP_DIR RCLONE_CONFIG; do
  load_safe_env_var "$k" "$ENV_FILE"
done

RCLONE_BIN="${RCLONE_BIN:-rclone}"
BACKUP_DIR="${BACKUP_DIR:-/opt/workshopone-unified/backups}"
UPLOAD_DIR="${UPLOAD_DIR:-/opt/workshopone-unified/uploads}"
KEY_BACKUP_DIR="${KEY_BACKUP_DIR:-}"
RCLONE_REMOTE="${RCLONE_REMOTE:-}"

if [ -z "$RCLONE_REMOTE" ]; then
  echo "ERROR: RCLONE_REMOTE is required (example: RCLONE_REMOTE='b2:workshopone-dr/prod')." >&2
  exit 2
fi
if [[ ! "$RCLONE_REMOTE" =~ ^[A-Za-z0-9._-]+:.+ ]]; then
  echo "ERROR: RCLONE_REMOTE must match '<remote>:<path>' format." >&2
  exit 2
fi
if ! command -v "$RCLONE_BIN" >/dev/null 2>&1; then
  echo "ERROR: rclone binary not found ($RCLONE_BIN)." >&2
  exit 127
fi
if [ ! -d "$BACKUP_DIR" ]; then
  echo "ERROR: BACKUP_DIR does not exist: $BACKUP_DIR" >&2
  exit 1
fi

REMOTE_BASE="${RCLONE_REMOTE%/}"
RCLONE_COMMON=(
  --checksum
  --fast-list
  --transfers 4
  --checkers 8
  --retries 3
  --low-level-retries 10
  --exclude '.env'
  --exclude '.env.*'
  --exclude '*.key'
  --exclude '*.pem'
  --exclude '*.tmp'
  --exclude '*.part'
)
if [ "$DRY_RUN" = "1" ]; then
  RCLONE_COMMON+=(--dry-run)
fi

log() {
  printf '[offsite-sync %s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

# 1. Locate & validate newest PostgreSQL custom-format dump
LATEST_DUMP=$(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'workshopone-pg-*.dump' -size +16c | LC_ALL=C sort | tail -n 1 || true)
if [ -z "$LATEST_DUMP" ]; then
  echo "ERROR: No non-empty PostgreSQL dump (workshopone-pg-*.dump) found in $BACKUP_DIR" >&2
  exit 1
fi

MAGIC=$(head -c 5 "$LATEST_DUMP" 2>/dev/null || true)
if [ "$MAGIC" != "PGDMP" ]; then
  echo "ERROR: Latest dump does not start with valid PGDMP header: $(basename "$LATEST_DUMP")" >&2
  exit 1
fi

if [ -f "${LATEST_DUMP}.sha256" ]; then
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$BACKUP_DIR" && sha256sum -c "$(basename "${LATEST_DUMP}.sha256")" >/dev/null)
    log "SHA-256 verified for $(basename "$LATEST_DUMP")"
  fi
fi

DUMP_NAME="$(basename "$LATEST_DUMP")"
log "Syncing latest verified PostgreSQL dump ($DUMP_NAME) -> ${REMOTE_BASE}/postgres/ (dry_run=${DRY_RUN})"

PG_INCLUDE=(--include "$DUMP_NAME")
[ -f "${LATEST_DUMP}.sha256" ] && PG_INCLUDE+=(--include "${DUMP_NAME}.sha256")
[ -f "${LATEST_DUMP}.manifest.json" ] && PG_INCLUDE+=(--include "${DUMP_NAME}.manifest.json")
[ -f "${BACKUP_DIR}/backup-status.json" ] && PG_INCLUDE+=(--include "backup-status.json")
PG_INCLUDE+=(--exclude "*")

"$RCLONE_BIN" copy "$BACKUP_DIR" "${REMOTE_BASE}/postgres" "${PG_INCLUDE[@]}" "${RCLONE_COMMON[@]}"

# 2. Non-destructive copy of uploads (preserves off-site copies against local accidental deletion)
if [ -d "$UPLOAD_DIR" ]; then
  log "Syncing uploads ($UPLOAD_DIR) -> ${REMOTE_BASE}/uploads/ (dry_run=${DRY_RUN})"
  "$RCLONE_BIN" copy "$UPLOAD_DIR" "${REMOTE_BASE}/uploads" "${RCLONE_COMMON[@]}"
else
  log "Skipping uploads (directory not present: $UPLOAD_DIR)"
fi

# 3. Encrypted key archive backup ONLY (*.age, *.gpg, *.enc — strictly excludes plaintext *.key and .env)
if [ -n "$KEY_BACKUP_DIR" ]; then
  if [ ! -d "$KEY_BACKUP_DIR" ]; then
    echo "ERROR: KEY_BACKUP_DIR configured but does not exist: $KEY_BACKUP_DIR" >&2
    exit 1
  fi
  log "Syncing encrypted key archives ($KEY_BACKUP_DIR) -> ${REMOTE_BASE}/keys/ (dry_run=${DRY_RUN})"
  "$RCLONE_BIN" copy "$KEY_BACKUP_DIR" "${REMOTE_BASE}/keys" \
    --include '*.age' \
    --include '*.gpg' \
    --include '*.enc' \
    --exclude '*' \
    "${RCLONE_COMMON[@]}"
else
  log "KEY_BACKUP_DIR not set; skipping encrypted key archive sync"
fi

log "Off-site DR sync completed successfully (dry_run=${DRY_RUN})"
