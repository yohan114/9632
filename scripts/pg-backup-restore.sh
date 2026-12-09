#!/usr/bin/env bash
set -euo pipefail

ACTION="${1:-backup}"
: "${DATABASE_URL:?DATABASE_URL is required}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
mkdir -p "$BACKUP_DIR"

case "$ACTION" in
  backup)
    OUT="$BACKUP_DIR/workshopone-$(date -u +%Y%m%dT%H%M%SZ).dump"
    pg_dump --format=custom --no-owner --no-acl "$DATABASE_URL" > "$OUT"
    sha256sum "$OUT" > "$OUT.sha256"
    echo "$OUT"
    ;;
  restore)
    INPUT="${2:?Usage: $0 restore <dump-file>}"
    test -f "$INPUT"
    pg_restore --clean --if-exists --no-owner --no-acl --dbname="$DATABASE_URL" "$INPUT"
    ;;
  *) echo "Usage: $0 [backup|restore <dump-file>]" >&2; exit 2 ;;
esac
