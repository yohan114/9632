#!/usr/bin/env bash
set -euo pipefail

# WorkshopOne PostgreSQL 16+ Backup, Verification, Tiered Retention & Restore CLI.
#
# Usage:
#   DATABASE_URL=... scripts/pg-backup-restore.sh backup
#   DATABASE_URL=... scripts/pg-backup-restore.sh verify [--latest|<dump-file>]
#   DATABASE_URL=... scripts/pg-backup-restore.sh restore --yes <dump-file>
#   DATABASE_URL=... scripts/pg-backup-restore.sh prune

ACTION="${1:-backup}"
: "${DATABASE_URL:?DATABASE_URL is required}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
BACKUP_MIRROR_DIR="${BACKUP_MIRROR_DIR:-}"
PG_VERIFY_DATABASE_URL="${PG_VERIFY_DATABASE_URL:-}"
mkdir -p "$BACKUP_DIR"

latest_dump() {
  ls -1t "$BACKUP_DIR"/workshopone-pg-*.dump "$BACKUP_DIR"/workshopone-*.dump 2>/dev/null | head -n 1 || true
}

verify_dump() {
  local file="$1"
  test -f "$file" || { echo "Backup file not found: $file" >&2; return 1; }
  if [ -f "${file}.sha256" ]; then
    (cd "$(dirname "$file")" && sha256sum -c "$(basename "${file}.sha256")")
  fi
  local toc_count
  toc_count=$(pg_restore --list "$file" | grep -cvE '^[[:space:]]*(;|$)' || true)
  [ "${toc_count:-0}" -gt 0 ] || { echo "Empty or corrupt pg_restore TOC in $file" >&2; return 1; }
  echo "Verified TOC: $file ($toc_count archive entries)"

  if [ -n "$PG_VERIFY_DATABASE_URL" ]; then
    if [ "$PG_VERIFY_DATABASE_URL" = "$DATABASE_URL" ]; then
      echo "Refusing rehearsal: PG_VERIFY_DATABASE_URL must differ from live DATABASE_URL" >&2
      return 1
    fi
    pg_restore --clean --if-exists --no-owner --no-acl --exit-on-error --dbname="$PG_VERIFY_DATABASE_URL" "$file"
    psql "$PG_VERIFY_DATABASE_URL" -Atc "SELECT 'scratch_users=' || COUNT(*) FROM core.users;"
  fi
}

case "$ACTION" in
  backup)
    STAMP=$(date -u +%Y-%m-%dT%H-%M-%SZ)
    OUT="$BACKUP_DIR/workshopone-pg-${STAMP}.dump"
    pg_dump --format=custom --compress=6 --no-owner --no-acl --file="$OUT" "$DATABASE_URL"
    (cd "$BACKUP_DIR" && sha256sum "$(basename "$OUT")" > "$(basename "$OUT").sha256")
    verify_dump "$OUT"
    if [ -n "$BACKUP_MIRROR_DIR" ]; then
      mkdir -p "$BACKUP_MIRROR_DIR"
      cp -f "$OUT" "${OUT}.sha256" "$BACKUP_MIRROR_DIR/"
    fi
    echo "$OUT"
    ;;
  verify)
    TARGET="${2:---latest}"
    if [ "$TARGET" = "--latest" ]; then
      TARGET=$(latest_dump)
    fi
    [ -n "$TARGET" ] || { echo "No PostgreSQL backup dumps found in $BACKUP_DIR" >&2; exit 1; }
    verify_dump "$TARGET"
    ;;
  restore)
    shift
    CONFIRM=0
    INPUT=""
    for arg in "$@"; do
      if [ "$arg" = "--yes" ]; then CONFIRM=1; else INPUT="$arg"; fi
    done
    [ "$CONFIRM" -eq 1 ] || { echo "Refusing destructive restore without --yes: $0 restore --yes <dump-file>" >&2; exit 2; }
    [ -n "$INPUT" ] || { echo "Usage: $0 restore --yes <dump-file>" >&2; exit 2; }
    verify_dump "$INPUT"
    pg_restore --clean --if-exists --no-owner --no-acl --single-transaction --exit-on-error --dbname="$DATABASE_URL" "$INPUT"
    echo "Restored: $INPUT"
    ;;
  prune)
    node -e "const p = require('./src/lib/pg_backup').prunePgTiered(process.env.BACKUP_DIR || './backups'); console.log(JSON.stringify(p));"
    ;;
  *)
    echo "Usage: $0 [backup|verify [--latest|<dump>]|restore --yes <dump>|prune]" >&2
    exit 2
    ;;
esac
