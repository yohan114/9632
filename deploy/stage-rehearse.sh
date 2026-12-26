#!/usr/bin/env bash
# =============================================================================
# WorkshopOne Zero-Downtime Side-by-Side PostgreSQL 16+ Staging Rehearsal (:3401)
#
# Rehearses a candidate git branch/commit against a fresh logical pg_dump copy
# of the live PostgreSQL 16+ production database restored into a dedicated
# isolated staging PostgreSQL database WITHOUT interrupting production (:3400).
#
# Usage:
#   sudo bash deploy/stage-rehearse.sh --branch main
#   sudo bash deploy/stage-rehearse.sh --branch main --stage-url postgresql://workshopone:PASS@127.0.0.1:5432/workshopone_staging
#   sudo bash deploy/stage-rehearse.sh --branch main --port 3401 --keep-running
#
# Optional smoke-test login env (for authenticated API route checks):
#   SMOKE_USERNAME=admin SMOKE_PASSWORD='...' sudo -E bash deploy/stage-rehearse.sh --branch main
# =============================================================================
set -Eeuo pipefail

PROD_APP="${PROD_APP:-}"
PROD_DATABASE_URL="${PROD_DATABASE_URL:-}"
STAGE_DATABASE_URL="${STAGE_DATABASE_URL:-}"
STAGE_ROOT="${STAGE_ROOT:-/opt/workshopone-staging}"
STAGE_APP="$STAGE_ROOT/app"
STAGE_DATA="$STAGE_ROOT/data"
STAGE_DUMP="$STAGE_DATA/staging.dump"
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

read_env_val() {
  local file="$1"
  local key="$2"
  [ -f "$file" ] || return 0
  "$NODE_BIN" -e '
    const fs = require("fs");
    const lines = fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/);
    const key = process.argv[2];
    let val = "";
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      if (line.slice(0, eq).trim() !== key) continue;
      let v = line.slice(eq + 1).trim();
      if ((v.startsWith("\"") && v.endsWith("\"")) || (v.startsWith("\x27") && v.endsWith("\x27"))) {
        v = v.slice(1, -1);
      } else {
        const hash = v.indexOf(" #");
        if (hash !== -1) v = v.slice(0, hash).trim();
      }
      val = v;
    }
    process.stdout.write(val);
  ' "$file" "$key"
}

derive_stage_url() {
  "$NODE_BIN" -e '
    const u = new URL(process.argv[1]);
    const db = decodeURIComponent(u.pathname.replace(/^\/+/, ""));
    if (!db) process.exit(1);
    const stageDb = db.endsWith("_staging") ? db : `${db}_staging`;
    u.pathname = "/" + encodeURIComponent(stageDb);
    process.stdout.write(u.toString());
  ' "$1"
}

assert_distinct_pg_urls() {
  "$NODE_BIN" -e '
    const a = new URL(process.argv[1]);
    const b = new URL(process.argv[2]);
    const norm = (u) => `${(u.hostname || "localhost").toLowerCase()}:${u.port || "5432"}/${decodeURIComponent(u.pathname.replace(/^\/+/, ""))}`;
    if (!/^postgres(ql)?:$/i.test(a.protocol) || !/^postgres(ql)?:$/i.test(b.protocol)) {
      console.error("Both production and staging URLs must use postgres:// or postgresql://");
      process.exit(2);
    }
    if (norm(a) === norm(b)) {
      console.error(`Refusing staging restore: staging DB (${norm(b)}) equals production DB (${norm(a)}).`);
      process.exit(3);
    }
  ' "$1" "$2"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --branch)       BRANCH="${2:-}"; shift 2 ;;
    --port)         STAGE_PORT="${2:-3401}"; shift 2 ;;
    --prod-app)     PROD_APP="${2:-}"; shift 2 ;;
    --prod-url)     PROD_DATABASE_URL="${2:-}"; shift 2 ;;
    --stage-url)    STAGE_DATABASE_URL="${2:-}"; shift 2 ;;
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
[ -n "$BRANCH" ]     || die "--branch is required"

for bin in git curl pg_dump pg_restore psql; do
  command -v "$bin" >/dev/null 2>&1 || die "Required tool '$bin' not found on PATH (install postgresql-client-16)."
done

if [ -z "$PROD_APP" ]; then
  if [ -d "/opt/workshopone-unified/app" ]; then
    PROD_APP="/opt/workshopone-unified/app"
  else
    PROD_APP="/opt/workshopone/app"
  fi
fi

if [ -z "$PROD_DATABASE_URL" ] && [ -f "$PROD_APP/.env" ]; then
  PROD_DATABASE_URL="$(read_env_val "$PROD_APP/.env" DATABASE_URL)"
fi
[ -n "$PROD_DATABASE_URL" ] || die "Production DATABASE_URL not found (pass --prod-url or configure DATABASE_URL in $PROD_APP/.env)."

if [ -z "$STAGE_DATABASE_URL" ]; then
  STAGE_DATABASE_URL="$(derive_stage_url "$PROD_DATABASE_URL")" || die "Unable to derive staging DATABASE_URL from production URL; pass --stage-url explicitly."
fi

assert_distinct_pg_urls "$PROD_DATABASE_URL" "$STAGE_DATABASE_URL" || die "Staging DATABASE_URL validation failed."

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

say "2. Installing production dependencies in staging (zero SQLite)"
sudo -u "$SERVICE_USER" bash -c "cd '$STAGE_APP' && $NPM_CMD ci --omit=dev" 2>&1 | tail -5 | sed 's/^/  /'
ok "dependencies installed"

say "3. Cloning live PostgreSQL 16+ DB into isolated staging DB (zero downtime)"
psql "$STAGE_DATABASE_URL" -v ON_ERROR_STOP=1 -c "SELECT 1;" >/dev/null 2>&1 \
  || die "Cannot connect to staging PostgreSQL DB (create it first with: sudo -u postgres createdb -O $SERVICE_USER <staging_db>)."

rm -f "$STAGE_DUMP"
pg_dump --format=custom --compress=6 --no-owner --no-privileges --file="$STAGE_DUMP" "$PROD_DATABASE_URL"
chown "$SERVICE_USER:$SERVICE_USER" "$STAGE_DUMP"
pg_restore --list "$STAGE_DUMP" >/dev/null || die "Staging pg_dump archive TOC verification failed."
ok "online logical dump verified ($STAGE_DUMP)"

# Reset only the isolated staging database schemas (never production) before restoring
psql "$STAGE_DATABASE_URL" -v ON_ERROR_STOP=1 -q <<'SQL'
DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN
    SELECT nspname FROM pg_namespace
    WHERE nspname NOT LIKE 'pg_%' AND nspname <> 'information_schema' AND nspname <> 'public'
  LOOP
    EXECUTE format('DROP SCHEMA IF EXISTS %I CASCADE', r.nspname);
  END LOOP;
END $$;
DROP SCHEMA IF EXISTS public CASCADE;
CREATE SCHEMA public;
SQL

pg_restore --no-owner --no-privileges --single-transaction -d "$STAGE_DATABASE_URL" "$STAGE_DUMP"
ok "isolated staging database restored cleanly"

# Copy encryption keys read-only into staging if present so MFA & Hydraulic seals work
for key_file in mfa.key hydraulic_labour_bill.key; do
  if [ -f "$PROD_APP/data/$key_file" ]; then
    cp -f "$PROD_APP/data/$key_file" "$STAGE_DATA/$key_file"
    chown "$SERVICE_USER:$SERVICE_USER" "$STAGE_DATA/$key_file"
    chmod 0600 "$STAGE_DATA/$key_file"
  fi
done

say "4. Writing isolated staging .env (127.0.0.1:$STAGE_PORT)"
sudo -u "$SERVICE_USER" tee "$STAGE_APP/.env" >/dev/null <<EOF
PORT=$STAGE_PORT
HOST=127.0.0.1
NODE_ENV=production
DB_CLIENT=postgres
DATABASE_URL=$STAGE_DATABASE_URL
PUBLIC_ORIGIN=http://127.0.0.1:$STAGE_PORT
UPLOAD_DIR=$STAGE_ROOT/uploads
BACKUP_DIR=$STAGE_ROOT/backups
BACKUP_INTERVAL_MINUTES=0
DISABLE_BACKUP_SCHEDULER=1
HYDRAULIC_ENABLED=1
MFA_KEY_PATH=$STAGE_DATA/mfa.key
HYDRAULIC_LABOUR_BILL_KEY_PATH=$STAGE_DATA/hydraulic_labour_bill.key
EOF
chmod 0600 "$STAGE_APP/.env"
ok "staging .env ready (isolated from live DB & live backups)"

say "5. Booting candidate server on 127.0.0.1:$STAGE_PORT"
STAGE_LOG="$STAGE_ROOT/logs/staging.log"
: > "$STAGE_LOG"
chown "$SERVICE_USER:$SERVICE_USER" "$STAGE_LOG"

sudo -u "$SERVICE_USER" bash -c "cd '$STAGE_APP' && exec '$NODE_BIN' src/server.js" >"$STAGE_LOG" 2>&1 &
STAGE_PID=$!

HEALTHY=0
for _ in $(seq 1 30); do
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
[ "$HEALTHY" -eq 1 ] || { tail -40 "$STAGE_LOG" >&2 || true; die "Staging server did not answer /api/health within 30s"; }
ok "staging answering on http://127.0.0.1:$STAGE_PORT"

say "6. Running PostgreSQL schema checks, doctor & API smoke tests against staging"
MIG_COUNT="$(psql "$STAGE_DATABASE_URL" -Atqc 'SELECT COUNT(*) FROM public.schema_migrations;')"
USER_COUNT="$(psql "$STAGE_DATABASE_URL" -Atqc 'SELECT COUNT(*) FROM core.users;')"
[ "${MIG_COUNT:-0}" -gt 0 ] || die "public.schema_migrations is empty in staging DB"
[ "${USER_COUNT:-0}" -gt 0 ] || die "core.users is empty in staging DB"
ok "PostgreSQL verified (migrations=$MIG_COUNT, users=$USER_COUNT)"

if [ -f "$STAGE_APP/scripts/doctor.js" ]; then
  sudo -u "$SERVICE_USER" bash -c "cd '$STAGE_APP' && '$NODE_BIN' scripts/doctor.js" | tail -20 | sed 's/^/  /'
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
