#!/usr/bin/env bash
# =============================================================================
# WorkshopOne Zero-Downtime Side-by-Side Staging Rehearsal (:3401)
#
# Rehearses a candidate git branch/commit against an ONLINE SQLite .backup copy
# of the live production database WITHOUT interrupting production (:3400).
#
# Usage:
#   sudo bash deploy/stage-rehearse.sh --branch main
#   sudo bash deploy/stage-rehearse.sh --branch feat/phase3b-postgres-cutover --port 3401
#   sudo bash deploy/stage-rehearse.sh --branch main --keep-running
#
# Optional smoke-test login env (for authenticated API route checks):
#   SMOKE_USERNAME=admin SMOKE_PASSWORD='...' sudo -E bash deploy/stage-rehearse.sh --branch main
# =============================================================================
set -Eeuo pipefail

PROD_APP="${PROD_APP:-/opt/workshopone-unified/app}"
PROD_DB="${PROD_DB:-/opt/workshopone-unified/data/workshopone_merged.db}"
STAGE_ROOT="${STAGE_ROOT:-/opt/workshopone-staging}"
STAGE_APP="$STAGE_ROOT/app"
STAGE_DATA="$STAGE_ROOT/data"
STAGE_DB="$STAGE_DATA/staging.db"
STAGE_PORT="${STAGE_PORT:-3401}"
SERVICE_USER="${SERVICE_USER:-workshopone}"
BRANCH="${BRANCH:-main}"
KEEP_RUNNING=0
REPO_URL=""
STAGE_PID=""

NODE_BIN="/usr/bin/node"
NPM_CMD="env PATH=/usr/bin:/bin /usr/bin/npm"
if [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node)"
  NPM_CMD="npm"
fi

say() { printf '\n\033[1m[stage] %s\033[0m\n' "$*"; }
ok()  { printf '  ok    %s\n' "$*"; }
die() { printf '\n  **  [stage] %s\n\n' "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --branch)       BRANCH="${2:-}"; shift 2 ;;
    --port)         STAGE_PORT="${2:-3401}"; shift 2 ;;
    --prod-db)      PROD_DB="${2:-}"; shift 2 ;;
    --repo)         REPO_URL="${2:-}"; shift 2 ;;
    --keep-running) KEEP_RUNNING=1; shift ;;
    -h|--help)
      sed -n '1,18p' "$0"
      exit 0
      ;;
    *) die "Unknown argument: $1" ;;
  esac
done

[ "$(id -u)" -eq 0 ] || die "Run with sudo: sudo bash $0 --branch $BRANCH"
[ -f "$PROD_DB" ]    || die "Production DB not found at $PROD_DB"
[ -n "$BRANCH" ]     || die "--branch is required"

if [ -z "$REPO_URL" ]; then
  if [ -d "$PROD_APP/.git" ]; then
    REPO_URL="$(sudo -u "$SERVICE_USER" git -C "$PROD_APP" remote get-url origin)"
  else
    REPO_URL="https://github.com/yohan114/9632.git"
  fi
fi

cleanup() {
  if [ "$KEEP_RUNNING" -eq 0 ] && [ -n "$STAGE_PID" ] && kill -0 "$STAGE_PID" 2>/dev/null; then
    kill "$STAGE_PID" 2>/dev/null || true
    wait "$STAGE_PID" 2>/dev/null || true
    ok "stopped staging process (pid $STAGE_PID)"
  fi
}
trap cleanup EXIT

say "1. Preparing staging checkout ($BRANCH -> $STAGE_APP)"
mkdir -p "$STAGE_ROOT" "$STAGE_DATA" "$STAGE_ROOT/logs" "$STAGE_ROOT/backups" "$STAGE_ROOT/uploads"
chown -R "$SERVICE_USER:$SERVICE_USER" "$STAGE_ROOT"

if [ -d "$STAGE_APP/.git" ]; then
  sudo -u "$SERVICE_USER" git -C "$STAGE_APP" fetch --quiet origin
  sudo -u "$SERVICE_USER" git -C "$STAGE_APP" checkout -B "$BRANCH" "origin/$BRANCH" --quiet
  sudo -u "$SERVICE_USER" git -C "$STAGE_APP" reset --hard "origin/$BRANCH" --quiet
else
  sudo -u "$SERVICE_USER" git clone --quiet -b "$BRANCH" "$REPO_URL" "$STAGE_APP"
fi
CANDIDATE_SHA="$(sudo -u "$SERVICE_USER" git -C "$STAGE_APP" rev-parse --short HEAD)"
ok "checked out $BRANCH @ $CANDIDATE_SHA"

say "2. Installing dependencies in staging"
sudo -u "$SERVICE_USER" bash -c "cd '$STAGE_APP' && $NPM_CMD ci --omit=dev" 2>&1 | tail -5 | sed 's/^/  /'
ok "dependencies installed"

say "3. Taking online SQLite .backup snapshot of live DB (zero downtime)"
rm -f "$STAGE_DB" "$STAGE_DB-wal" "$STAGE_DB-shm"
sqlite3 "$PROD_DB" ".timeout 10000" ".backup '$STAGE_DB'"
chown "$SERVICE_USER:$SERVICE_USER" "$STAGE_DB"
IC="$(sudo -u "$SERVICE_USER" sqlite3 "$STAGE_DB" 'PRAGMA integrity_check;')"
[ "$IC" = "ok" ] || die "Staging snapshot integrity_check failed: $IC"
ok "snapshot verified ($STAGE_DB, integrity_check=ok)"

say "4. Writing isolated staging .env (127.0.0.1:$STAGE_PORT)"
sudo -u "$SERVICE_USER" tee "$STAGE_APP/.env" >/dev/null <<EOF
PORT=$STAGE_PORT
HOST=127.0.0.1
NODE_ENV=production
PUBLIC_ORIGIN=http://127.0.0.1:$STAGE_PORT
MULTIDB=0
DB_PATH=$STAGE_DB
UPLOAD_DIR=$STAGE_ROOT/uploads
BACKUP_DIR=$STAGE_ROOT/backups
BACKUP_INTERVAL_MINUTES=0
DISABLE_BACKUP_SCHEDULER=1
HYDRAULIC_ENABLED=0
EOF
ok "staging .env ready (isolated from live DB & live backups)"

say "5. Booting candidate server on 127.0.0.1:$STAGE_PORT"
STAGE_LOG="$STAGE_ROOT/logs/staging.log"
: > "$STAGE_LOG"
chown "$SERVICE_USER:$SERVICE_USER" "$STAGE_LOG"

sudo -u "$SERVICE_USER" bash -c "cd '$STAGE_APP' && exec '$NODE_BIN' src/server.js" >"$STAGE_LOG" 2>&1 &
STAGE_PID=$!

HEALTHY=0
for _ in $(seq 1 25); do
  if ! kill -0 "$STAGE_PID" 2>/dev/null; then
    tail -40 "$STAGE_LOG" >&2 || true
    die "Staging server crashed during startup. See $STAGE_LOG"
  fi
  if curl -fsS --max-time 3 "http://127.0.0.1:$STAGE_PORT/api/health" >/dev/null 2>&1; then
    HEALTHY=1
    break
  fi
  sleep 1
done
[ "$HEALTHY" -eq 1 ] || { tail -40 "$STAGE_LOG" >&2 || true; die "Staging server did not answer /api/health within 25s"; }
ok "staging answering on http://127.0.0.1:$STAGE_PORT"

say "6. Running DB doctor & API smoke tests against staging"
POST_IC="$(sudo -u "$SERVICE_USER" sqlite3 "$STAGE_DB" 'PRAGMA integrity_check;')"
[ "$POST_IC" = "ok" ] || die "Post-migration staging integrity_check failed: $POST_IC"
ok "post-migration integrity_check=ok"

if [ -f "$STAGE_APP/scripts/doctor.js" ]; then
  sudo -u "$SERVICE_USER" bash -c "cd '$STAGE_APP' && '$NODE_BIN' scripts/doctor.js" | tail -15 | sed 's/^/  /'
  ok "scripts/doctor.js passed"
fi

SMOKE_SCRIPT="$STAGE_APP/scripts/staging_smoke_test.js"
if [ ! -f "$SMOKE_SCRIPT" ] && [ -f "$PROD_APP/scripts/staging_smoke_test.js" ]; then
  SMOKE_SCRIPT="$PROD_APP/scripts/staging_smoke_test.js"
fi
if [ -f "$SMOKE_SCRIPT" ]; then
  SMOKE_URL="http://127.0.0.1:$STAGE_PORT" "$NODE_BIN" "$SMOKE_SCRIPT"
  ok "staging API smoke tests passed"
else
  echo "  warn  staging_smoke_test.js not present on candidate branch; ran /api/health only"
fi

say "STAGING PASSED ($BRANCH @ $CANDIDATE_SHA on 127.0.0.1:$STAGE_PORT)"
if [ "$KEEP_RUNNING" -eq 1 ]; then
  echo "  Staging left running at http://127.0.0.1:$STAGE_PORT (pid $STAGE_PID, log: $STAGE_LOG)."
  echo "  Stop later with: sudo kill $STAGE_PID"
fi
