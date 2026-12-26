#!/usr/bin/env bash
# =============================================================================
# WorkshopOne — Guarded VPS SQLite -> PostgreSQL 16+ Cutover Helper
#
# Automates docs/POSTGRES_CUTOVER_RUNBOOK.md safely on Linux VPS deployments
# (auto-detects /opt/workshopone-unified/app vs /opt/workshopone/app).
#
# Subcommands:
#   preflight   Read-only audit: checks PG 16+, takes non-destructive online
#               SQLite snapshot into /tmp, and runs migrate-sqlite-to-pg --preflight.
#   rehearse    Zero-downtime live rehearsal into an isolated staging PG DB
#               (--stage-url); runs import + verify-pg-cutover + hydraulic
#               payment reconciliation + doctor without interrupting production.
#   cutover     Guarded off-peak production cutover: validates empty PG 16+ DB
#               FIRST, broadcasts warning, freezes & archives read-only SQLite
#               snapshot + keys + .env, imports + verifies parity, switches to
#               `npm ci --omit=dev` (zero SQLite), updates .env & systemd, and
#               verifies /api/health + doctor + backup + restore --verify.
#   rollback    Emergency rollback to pre-cutover .env, systemd unit, and git
#               ref (keeps PostgreSQL database intact for forensics).
#
# Usage:
#   sudo bash deploy/pg-cutover.sh preflight --database-url postgresql://...
#   sudo bash deploy/pg-cutover.sh rehearse  --stage-url postgresql://.../workshopone_staging [--remediate-orphans]
#   sudo bash deploy/pg-cutover.sh cutover   --database-url postgresql://.../workshopone_prod \
#       --verify-url postgresql://.../workshopone_verify [--remediate-orphans]
#   sudo bash deploy/pg-cutover.sh rollback  [--archive-dir /var/backups/workshopone-pg-cutover-...]
# =============================================================================
set -Eeuo pipefail

APP="${APP:-}"
SERVICE="${SERVICE:-}"
SERVICE_USER="${SERVICE_USER:-workshopone}"
PORT="${PORT:-}"
SOURCE_DIR="${SOURCE_DIR:-}"
UPLOADS_DIR="${UPLOADS_DIR:-}"
DATABASE_URL_ARG="${DATABASE_URL:-}"
VERIFY_URL_ARG="${PG_VERIFY_DATABASE_URL:-}"
STAGE_URL_ARG="${STAGE_DATABASE_URL:-}"
ARCHIVE_DIR="${ARCHIVE_DIR:-}"
ROLLBACK_REF="${ROLLBACK_REF:-}"
TIMEZONE="${TIMEZONE:-UTC}"

AUTO_SPLIT=0
REMEDIATE_ORPHANS=0
SKIP_BROADCAST=0
BROADCAST_SECONDS=120
AUTO_YES=0
KEEP_TMP=0

NODE_BIN="/usr/bin/node"
NPM_CMD="env PATH=/usr/bin:/bin /usr/bin/npm"
if [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node)"
  NPM_CMD="npm"
fi

TMP_DIR=""

say()  { printf '\n\033[1m[pg-cutover] %s\033[0m\n' "$*"; }
ok()   { printf '  ok    %s\n' "$*"; }
warn() { printf '  warn  %s\n' "$*" >&2; }
die()  { printf '\n  **  [pg-cutover] %s\n\n' "$*" >&2; exit 1; }

cleanup_tmp() {
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ] && [ "$KEEP_TMP" -eq 0 ]; then
    rm -rf "$TMP_DIR" || true
  fi
}
trap cleanup_tmp EXIT

usage() {
  sed -n '1,29p' "$0"
  cat <<'EOF'

Options:
  --app <dir>             App directory (auto-detects /opt/workshopone-unified/app or /opt/workshopone/app)
  --service <name>        systemd service name (workshopone-unified or workshopone)
  --user <user>           Service OS user (default: workshopone)
  --source <dir>          Source SQLite data directory (default: auto-detect data/ beside app)
  --uploads <dir>         Uploads directory (default: <app>/uploads or UPLOAD_DIR from .env)
  --database-url <url>    Target production PostgreSQL 16+ DATABASE_URL
  --verify-url <url>      Optional scratch PostgreSQL DB URL for PG_VERIFY_DATABASE_URL
  --stage-url <url>       Isolated staging PostgreSQL DB URL for `rehearse`
  --timezone <tz>         Source SQLite timestamp timezone (default: UTC)
  --auto-split            Pass --auto-split for legacy monolithic workshopone.db / workshopone_merged.db
  --remediate-orphans     Pass --remediate-orphans (ONLY after reviewing preflight.json)
  --archive-dir <dir>     Archive directory for cutover snapshot or rollback source
  --rollback-ref <ref>    Git tag/SHA for rollback (default: recorded BEFORE_SHA or pre-postgres-only-migration-20261223)
  --skip-broadcast        Skip 2-minute user maintenance notice before stopping service
  --wait <seconds>        Maintenance broadcast countdown seconds (default: 120)
  --keep-tmp              Keep /tmp snapshot & JSON reports after preflight/rehearse
  --yes                   Skip interactive CUTOVER / ROLLBACK confirmation prompts
  -h, --help              Show this help
EOF
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "Required command '$1' not found on PATH."
}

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

assert_distinct_pg_urls() {
  "$NODE_BIN" -e '
    const a = new URL(process.argv[1]);
    const b = new URL(process.argv[2]);
    const labelA = process.argv[3] || "first";
    const labelB = process.argv[4] || "second";
    const norm = (u) => `${(u.hostname || "localhost").toLowerCase()}:${u.port || "5432"}/${decodeURIComponent(u.pathname.replace(/^\/+/, ""))}`;
    if (!/^postgres(ql)?:$/i.test(a.protocol) || !/^postgres(ql)?:$/i.test(b.protocol)) {
      console.error(`Invalid PostgreSQL URL protocol for ${labelA} or ${labelB}`);
      process.exit(2);
    }
    if (norm(a) === norm(b)) {
      console.error(`Refusing unsafe config: ${labelB} (${norm(b)}) equals ${labelA} (${norm(a)}).`);
      process.exit(3);
    }
  ' "$1" "$2" "$3" "$4"
}

check_pg16_target() {
  local pg_url="$1"
  local require_empty="${2:-0}"
  [[ "$pg_url" =~ ^postgres(ql)?:// ]] || die "Invalid PostgreSQL URL (must start with postgres:// or postgresql://)."

  local ver_num
  ver_num="$(psql "$pg_url" -Atqc 'SHOW server_version_num;' 2>/dev/null || true)"
  [ -n "$ver_num" ] || die "Cannot connect to PostgreSQL target database. Verify host, port, credentials, and that the database exists."
  if [ "$ver_num" -lt 160000 ]; then
    die "PostgreSQL 16+ is required (connected server_version_num=$ver_num)."
  fi
  ok "PostgreSQL server version_num=$ver_num (>= 160000)"

  if [ "$require_empty" -eq 1 ]; then
    local existing_tables
    existing_tables="$(psql "$pg_url" -Atqc "
      SELECT COUNT(*) FROM information_schema.tables
      WHERE table_type = 'BASE TABLE'
        AND table_schema IN ('core', 'cw', 'mtr', 'hydraulic', 'public');
    ")"
    if [ "${existing_tables:-0}" -gt 0 ]; then
      die "Target PostgreSQL database is NOT empty ($existing_tables base tables found in core/cw/mtr/hydraulic/public). Create a fresh empty DB before cutover."
    fi
    ok "target PostgreSQL database is fresh and empty"
  fi
}

auto_detect_layout() {
  local script_repo
  script_repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

  if [ -z "$APP" ]; then
    if [ -d "/opt/workshopone-unified/app" ]; then
      APP="/opt/workshopone-unified/app"
    elif [ -d "/opt/workshopone/app" ]; then
      APP="/opt/workshopone/app"
    else
      APP="$script_repo"
    fi
  fi

  if [ -z "$SERVICE" ]; then
    if [[ "$APP" == *"workshopone-unified"* ]]; then
      SERVICE="workshopone-unified"
    else
      SERVICE="workshopone"
    fi
  fi

  if [ -z "$PORT" ]; then
    PORT="$(read_env_val "$APP/.env" PORT)"
    if [ -z "$PORT" ]; then
      if [ "$SERVICE" = "workshopone-unified" ]; then PORT="3400"; else PORT="3000"; fi
    fi
  fi

  if [ -z "$UPLOADS_DIR" ]; then
    UPLOADS_DIR="$(read_env_val "$APP/.env" UPLOAD_DIR)"
    if [ -z "$UPLOADS_DIR" ]; then
      if [ -d "$(dirname "$APP")/uploads" ]; then
        UPLOADS_DIR="$(dirname "$APP")/uploads"
      else
        UPLOADS_DIR="$APP/uploads"
      fi
    elif [[ "$UPLOADS_DIR" != /* ]]; then
      UPLOADS_DIR="$APP/$UPLOADS_DIR"
    fi
  fi

  if [ -z "$SOURCE_DIR" ]; then
    if [ -d "$(dirname "$APP")/data" ] && [ "$(ls -A "$(dirname "$APP")/data" 2>/dev/null)" ]; then
      SOURCE_DIR="$(dirname "$APP")/data"
    else
      SOURCE_DIR="$APP/data"
    fi
  fi
}

# Copies a single SQLite DB safely without mutating the source file.
# Uses sqlite3 online `.backup` when online=1 (live service running), or plain cp when frozen.
copy_sqlite_file() {
  local src="$1"
  local dest="$2"
  local online="${3:-1}"
  mkdir -p "$(dirname "$dest")"
  if [ "$online" -eq 1 ] && command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "$src" ".timeout 10000" ".backup '$dest'"
  else
    cp -p "$src" "$dest"
    [ -f "$src-wal" ] && cp -p "$src-wal" "$dest-wal" || true
    [ -f "$src-shm" ] && cp -p "$src-shm" "$dest-shm" || true
  fi
}

snapshot_sqlite_source() {
  local dest_dir="$1"
  local online="${2:-1}"
  mkdir -p "$dest_dir"

  local copied_any=0
  if [ "$AUTO_SPLIT" -eq 1 ]; then
    local mono=""
    if [ -f "$SOURCE_DIR/workshopone_merged.db" ]; then
      mono="$SOURCE_DIR/workshopone_merged.db"
    elif [ -f "$SOURCE_DIR/workshopone.db" ]; then
      mono="$SOURCE_DIR/workshopone.db"
    else
      local env_db
      env_db="$(read_env_val "$APP/.env" DB_PATH)"
      [ -n "$env_db" ] && [ -f "$env_db" ] && mono="$env_db"
    fi
    [ -n "$mono" ] || die "--auto-split set but no monolithic workshopone.db or workshopone_merged.db found in $SOURCE_DIR"
    copy_sqlite_file "$mono" "$dest_dir/workshopone.db" "$online"
    copied_any=1
  else
    if [ -f "$SOURCE_DIR/core.db" ]; then
      copy_sqlite_file "$SOURCE_DIR/core.db" "$dest_dir/core.db" "$online"
      copied_any=1
    fi
    if [ -d "$SOURCE_DIR/workshops" ]; then
      mkdir -p "$dest_dir/workshops"
      shopt -s nullglob
      for wdb in "$SOURCE_DIR/workshops"/*.db; do
        copy_sqlite_file "$wdb" "$dest_dir/workshops/$(basename "$wdb")" "$online"
        copied_any=1
      done
      shopt -u nullglob
    fi
  fi

  if [ -f "$SOURCE_DIR/hydraulic.db" ]; then
    copy_sqlite_file "$SOURCE_DIR/hydraulic.db" "$dest_dir/hydraulic.db" "$online"
  fi

  [ "$copied_any" -eq 1 ] || die "No SQLite databases found in $SOURCE_DIR (pass --source <dir> or --auto-split for monolithic DB)."

  for key_name in mfa.key hydraulic_labour_bill.key; do
    if [ -f "$SOURCE_DIR/$key_name" ]; then
      cp -p "$SOURCE_DIR/$key_name" "$dest_dir/$key_name"
      chmod 0600 "$dest_dir/$key_name"
    elif [ -f "$APP/data/$key_name" ]; then
      cp -p "$APP/data/$key_name" "$dest_dir/$key_name"
      chmod 0600 "$dest_dir/$key_name"
    fi
  done

  # Lock copied DB files read-only so no tool can mutate the snapshot
  find "$dest_dir" -type f -name '*.db' -exec chmod 0444 {} +
  chown -R "$SERVICE_USER:$SERVICE_USER" "$dest_dir"
  ok "read-only SQLite snapshot created at $dest_dir"
}

ensure_migration_sqlite_reader() {
  if ! (cd "$APP" && "$NODE_BIN" -e "require('better-sqlite3')" >/dev/null 2>&1); then
    die "Historical SQLite migration scripts require devDependency 'better-sqlite3'. Run 'sudo -u $SERVICE_USER bash -c \"cd $APP && $NPM_CMD ci\"' before running preflight/rehearse (cutover handles switching back to 'npm ci --omit=dev' afterward)."
  fi
}

update_env_for_postgres() {
  local env_file="$1"
  local pg_url="$2"
  local verify_url="$3"
  local mfa_key_path="$4"
  local lb_key_path="$5"

  "$NODE_BIN" -e '
    const fs = require("fs");
    const [envFile, pgUrl, verifyUrl, mfaPath, lbPath] = process.argv.slice(1);
    const legacyDisable = new Set(["DB_PATH", "MULTIDB", "HYDRAULIC_DB", "HYDRAULIC_DB_PATH"]);
    const updates = new Map([
      ["DB_CLIENT", "postgres"],
      ["DATABASE_URL", pgUrl],
      ["HYDRAULIC_ENABLED", "1"],
    ]);
    if (verifyUrl) updates.set("PG_VERIFY_DATABASE_URL", verifyUrl);
    if (mfaPath) updates.set("MFA_KEY_PATH", mfaPath);
    if (lbPath) updates.set("HYDRAULIC_LABOUR_BILL_KEY_PATH", lbPath);

    const existing = fs.existsSync(envFile) ? fs.readFileSync(envFile, "utf8").split(/\r?\n/) : [];
    const seen = new Set();
    const out = [];
    for (const raw of existing) {
      const m = raw.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
      if (m) {
        const k = m[1];
        if (legacyDisable.has(k)) {
          out.push(`# [disabled by pg-cutover] ${raw}`);
          continue;
        }
        if (updates.has(k)) {
          out.push(`${k}=${updates.get(k)}`);
          seen.add(k);
          continue;
        }
      }
      out.push(raw);
    }
    if (out.length && out[out.length - 1] !== "") out.push("");
    for (const [k, v] of updates.entries()) {
      if (!seen.has(k)) out.push(`${k}=${v}`);
    }
    fs.writeFileSync(envFile, out.join("\n").replace(/\n?$/, "\n"), { mode: 0o600 });
  ' "$env_file" "$pg_url" "$verify_url" "$mfa_key_path" "$lb_key_path"
  chown "$SERVICE_USER:$SERVICE_USER" "$env_file"
  chmod 0600 "$env_file"
}

install_pg_systemd_units() {
  local unit_dest="/etc/systemd/system/${SERVICE}.service"
  if [ "$SERVICE" = "workshopone-unified" ]; then
    cp -f "$APP/deploy/workshopone-unified.service" "$unit_dest"
  else
    sed \
      -e "s|REPLACE_WITH_SERVICE_USER|${SERVICE_USER}|g" \
      -e "s|REPLACE_WITH_APP_DIR|${APP}|g" \
      "$APP/deploy/workshopone.service" > "$unit_dest"
  fi

  sed \
    -e "s|User=workshopone|User=${SERVICE_USER}|g" \
    -e "s|WorkingDirectory=/opt/workshopone/app|WorkingDirectory=${APP}|g" \
    -e "s|EnvironmentFile=-/opt/workshopone/app/.env|EnvironmentFile=-${APP}/.env|g" \
    -e "s|After=workshopone.service|After=${SERVICE}.service|g" \
    "$APP/deploy/workshopone-verify.service" > /etc/systemd/system/workshopone-verify.service

  cp -f "$APP/deploy/workshopone-verify.timer" /etc/systemd/system/workshopone-verify.timer
  systemctl daemon-reload
  ok "installed systemd units (${SERVICE}.service + workshopone-verify.timer)"
}

# =============================================================================
# Argument Parsing
# =============================================================================
SUBCMD="${1:-}"
[ -n "$SUBCMD" ] || { usage; exit 1; }
case "$SUBCMD" in
  -h|--help) usage; exit 0 ;;
  preflight|rehearse|cutover|rollback) shift ;;
  *) die "Unknown subcommand: $SUBCMD (expected preflight, rehearse, cutover, or rollback)" ;;
esac

while [ $# -gt 0 ]; do
  case "$1" in
    --app)               APP="${2:-}"; shift 2 ;;
    --service)           SERVICE="${2:-}"; shift 2 ;;
    --user)              SERVICE_USER="${2:-}"; shift 2 ;;
    --source)            SOURCE_DIR="${2:-}"; shift 2 ;;
    --uploads)           UPLOADS_DIR="${2:-}"; shift 2 ;;
    --database-url)      DATABASE_URL_ARG="${2:-}"; shift 2 ;;
    --verify-url)        VERIFY_URL_ARG="${2:-}"; shift 2 ;;
    --stage-url)         STAGE_URL_ARG="${2:-}"; shift 2 ;;
    --timezone)          TIMEZONE="${2:-}"; shift 2 ;;
    --auto-split)        AUTO_SPLIT=1; shift ;;
    --remediate-orphans) REMEDIATE_ORPHANS=1; shift ;;
    --archive-dir)       ARCHIVE_DIR="${2:-}"; shift 2 ;;
    --rollback-ref)      ROLLBACK_REF="${2:-}"; shift 2 ;;
    --skip-broadcast)    SKIP_BROADCAST=1; shift ;;
    --wait)              BROADCAST_SECONDS="${2:-120}"; shift 2 ;;
    --keep-tmp)          KEEP_TMP=1; shift ;;
    --yes)               AUTO_YES=1; shift ;;
    -h|--help)           usage; exit 0 ;;
    *) die "Unknown option: $1" ;;
  esac
done

[ "$(id -u)" -eq 0 ] || die "Run with sudo: sudo bash $0 $SUBCMD ..."
auto_detect_layout

for bin in git curl psql pg_dump pg_restore; do
  require_cmd "$bin"
done

NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] || die "Node.js 20+ is required (found v$NODE_MAJOR at $NODE_BIN)."

MIGRATE_FLAGS=(--timezone="$TIMEZONE")
[ "$AUTO_SPLIT" -eq 1 ] && MIGRATE_FLAGS+=(--auto-split)
[ "$REMEDIATE_ORPHANS" -eq 1 ] && MIGRATE_FLAGS+=(--remediate-orphans)

# =============================================================================
# SUBCOMMAND: preflight
# =============================================================================
if [ "$SUBCMD" = "preflight" ]; then
  say "Preflight audit (read-only, zero downtime)"
  ok "app=$APP  service=$SERVICE  source=$SOURCE_DIR  uploads=$UPLOADS_DIR"

  if [ -n "$DATABASE_URL_ARG" ]; then
    check_pg16_target "$DATABASE_URL_ARG" 1
  else
    warn "No --database-url passed; skipping PostgreSQL target check."
  fi

  ensure_migration_sqlite_reader
  TMP_DIR="$(mktemp -d /tmp/workshopone-pg-preflight-XXXXXX)"
  chmod 0755 "$TMP_DIR"
  snapshot_sqlite_source "$TMP_DIR/sqlite-snapshot" 1

  REPORT_PATH="${ARCHIVE_DIR:-$TMP_DIR}/preflight.json"
  mkdir -p "$(dirname "$REPORT_PATH")"
  PREFLIGHT_FLAGS=(--source="$TMP_DIR/sqlite-snapshot" --preflight --uploads="$UPLOADS_DIR" --report="$REPORT_PATH")
  [ "$AUTO_SPLIT" -eq 1 ] && PREFLIGHT_FLAGS+=(--auto-split)

  sudo -u "$SERVICE_USER" bash -c 'cd "$1" && shift && exec "$@"' _ "$APP" "$NODE_BIN" scripts/migrate-sqlite-to-pg.js "${PREFLIGHT_FLAGS[@]}"
  ok "preflight complete; report saved at $REPORT_PATH"
  [ "$KEEP_TMP" -eq 0 ] && [ "$REPORT_PATH" = "$TMP_DIR/preflight.json" ] && warn "Pass --keep-tmp or --archive-dir <dir> to retain preflight.json after exit."
  exit 0
fi

# =============================================================================
# SUBCOMMAND: rehearse
# =============================================================================
if [ "$SUBCMD" = "rehearse" ]; then
  [ -n "$STAGE_URL_ARG" ] || die "rehearse requires --stage-url postgresql://... pointing to a dedicated empty staging PG 16+ database."
  if [ -n "$DATABASE_URL_ARG" ]; then
    assert_distinct_pg_urls "$DATABASE_URL_ARG" "$STAGE_URL_ARG" "DATABASE_URL" "STAGE_DATABASE_URL"
  fi

  say "Zero-downtime PostgreSQL 16+ cutover rehearsal"
  check_pg16_target "$STAGE_URL_ARG" 1
  ensure_migration_sqlite_reader

  OUT_DIR="${ARCHIVE_DIR:-$(mktemp -d /tmp/workshopone-pg-rehearse-XXXXXX)}"
  if [ -z "$ARCHIVE_DIR" ]; then TMP_DIR="$OUT_DIR"; fi
  mkdir -p "$OUT_DIR"
  chown "$SERVICE_USER:$SERVICE_USER" "$OUT_DIR"

  snapshot_sqlite_source "$OUT_DIR/sqlite-snapshot" 1

  say "1. Running preflight"
  PRE_FLAGS=(--source="$OUT_DIR/sqlite-snapshot" --preflight --uploads="$UPLOADS_DIR" --report="$OUT_DIR/preflight.json")
  [ "$AUTO_SPLIT" -eq 1 ] && PRE_FLAGS+=(--auto-split)
  sudo -u "$SERVICE_USER" bash -c 'cd "$1" && shift && exec "$@"' _ "$APP" "$NODE_BIN" scripts/migrate-sqlite-to-pg.js "${PRE_FLAGS[@]}"

  say "2. Importing snapshot into isolated staging PostgreSQL DB"
  IMP_FLAGS=(--source="$OUT_DIR/sqlite-snapshot" --report="$OUT_DIR/migration_report.json" "${MIGRATE_FLAGS[@]}")
  sudo -u "$SERVICE_USER" env DATABASE_URL="$STAGE_URL_ARG" DB_CLIENT=postgres \
    bash -c 'cd "$1" && shift && exec "$@"' _ "$APP" "$NODE_BIN" scripts/migrate-sqlite-to-pg.js "${IMP_FLAGS[@]}"

  say "3. Independent post-cutover verification"
  VER_FLAGS=(--source="$OUT_DIR/sqlite-snapshot" --uploads="$UPLOADS_DIR" --migration-report="$OUT_DIR/migration_report.json" --report="$OUT_DIR/cutover_signoff.json")
  [ "$AUTO_SPLIT" -eq 1 ] && VER_FLAGS+=(--auto-split)
  sudo -u "$SERVICE_USER" env DATABASE_URL="$STAGE_URL_ARG" DB_CLIENT=postgres \
    bash -c 'cd "$1" && shift && exec "$@"' _ "$APP" "$NODE_BIN" scripts/verify-pg-cutover.js "${VER_FLAGS[@]}"

  say "4. Hydraulic payments reconciliation & doctor check"
  sudo -u "$SERVICE_USER" env DATABASE_URL="$STAGE_URL_ARG" DB_CLIENT=postgres \
    bash -c 'cd "$1" && shift && exec "$@"' _ "$APP" "$NODE_BIN" scripts/reconcile_hydraulic_payments_pg.js
  sudo -u "$SERVICE_USER" env DATABASE_URL="$STAGE_URL_ARG" DB_CLIENT=postgres \
    MFA_KEY_PATH="$OUT_DIR/sqlite-snapshot/mfa.key" \
    HYDRAULIC_LABOUR_BILL_KEY_PATH="$OUT_DIR/sqlite-snapshot/hydraulic_labour_bill.key" \
    bash -c 'cd "$1" && shift && exec "$@"' _ "$APP" "$NODE_BIN" scripts/doctor.js

  say "REHEARSAL PASSED (live service was NOT interrupted)"
  echo "  Reports in: $OUT_DIR"
  exit 0
fi

# =============================================================================
# SUBCOMMAND: cutover
# =============================================================================
if [ "$SUBCMD" = "cutover" ]; then
  [ -n "$DATABASE_URL_ARG" ] || die "cutover requires --database-url postgresql://..."
  if [ -n "$VERIFY_URL_ARG" ]; then
    assert_distinct_pg_urls "$DATABASE_URL_ARG" "$VERIFY_URL_ARG" "DATABASE_URL" "PG_VERIFY_DATABASE_URL"
  fi

  say "Pre-cutover safety gates (before interrupting live traffic)"
  check_pg16_target "$DATABASE_URL_ARG" 1
  if [ -n "$VERIFY_URL_ARG" ]; then
    check_pg16_target "$VERIFY_URL_ARG" 0
  fi

  [ -d "$APP/.git" ] || die "No git checkout found at $APP"
  [ -d "$SOURCE_DIR" ] || die "Source SQLite directory not found: $SOURCE_DIR"

  if [ "$AUTO_YES" -ne 1 ]; then
    printf '\nAbout to cut over %s (%s) from SQLite -> PostgreSQL 16+.\n' "$SERVICE" "$APP"
    printf 'Original SQLite files & .env will be archived read-only before any switch.\n'
    printf 'Type CUTOVER to proceed: '
    read -r confirm
    [ "$confirm" = "CUTOVER" ] || die "Cutover cancelled."
  fi

  STAMP="$(date -u +%Y%m%d-%H%M%S)"
  ARCHIVE_DIR="${ARCHIVE_DIR:-/var/backups/workshopone-pg-cutover-${STAMP}}"
  mkdir -p "$ARCHIVE_DIR"
  chmod 0750 "$ARCHIVE_DIR"

  BEFORE_SHA="$(sudo -u "$SERVICE_USER" git -C "$APP" rev-parse HEAD)"
  UNIT_PATH="/etc/systemd/system/${SERVICE}.service"

  # Because pg-cutover.sh runs from the PostgreSQL-only release commit, BEFORE_SHA will
  # not boot legacy SQLite unless it still had better-sqlite3 in production dependencies.
  # Record the verified pre-migration SQLite tag as the default rollback ref in that case.
  RECORDED_ROLLBACK_REF="${ROLLBACK_REF:-}"
  if [ -z "$RECORDED_ROLLBACK_REF" ]; then
    if "$NODE_BIN" -e 'const p = require(process.argv[1]); process.exit(p.dependencies && p.dependencies["better-sqlite3"] ? 0 : 1);' "$APP/package.json" 2>/dev/null; then
      RECORDED_ROLLBACK_REF="$BEFORE_SHA"
    else
      RECORDED_ROLLBACK_REF="pre-postgres-only-migration-20261223"
    fi
  fi

  if [ "$SKIP_BROADCAST" -ne 1 ] && [ -f "$APP/scripts/broadcast_maintenance.js" ]; then
    say "1. Broadcasting ${BROADCAST_SECONDS}s maintenance notice"
    sudo -u "$SERVICE_USER" env PORT="$PORT" bash -c 'cd "$1" && shift && exec "$@"' _ "$APP" "$NODE_BIN" \
      scripts/broadcast_maintenance.js "$BROADCAST_SECONDS" 'System upgrade to PostgreSQL 16 in progress. Please save your work and log out now.' || true
  fi

  say "2. Freezing live service & archiving cold SQLite snapshot ($ARCHIVE_DIR)"
  systemctl stop "$SERVICE" || true

  {
    printf 'TIMESTAMP=%q\n' "$STAMP"
    printf 'APP=%q\n' "$APP"
    printf 'SERVICE=%q\n' "$SERVICE"
    printf 'SERVICE_USER=%q\n' "$SERVICE_USER"
    printf 'PORT=%q\n' "$PORT"
    printf 'BEFORE_SHA=%q\n' "$BEFORE_SHA"
    printf 'DEFAULT_ROLLBACK_REF=%q\n' "$RECORDED_ROLLBACK_REF"
    printf 'SOURCE_DIR=%q\n' "$SOURCE_DIR"
    printf 'UPLOADS_DIR=%q\n' "$UPLOADS_DIR"
  } > "$ARCHIVE_DIR/meta.env"
  [ -f "$APP/.env" ] && cp -p "$APP/.env" "$ARCHIVE_DIR/pre-cutover.env" && chmod 0600 "$ARCHIVE_DIR/pre-cutover.env"
  [ -f "$UNIT_PATH" ] && cp -p "$UNIT_PATH" "$ARCHIVE_DIR/pre-cutover.service"

  snapshot_sqlite_source "$ARCHIVE_DIR/sqlite-snapshot" 0

  say "3. Installing migration dependencies (temporary devDependency better-sqlite3 for import)"
  sudo -u "$SERVICE_USER" bash -c "cd '$APP' && $NPM_CMD ci" 2>&1 | tail -5 | sed 's/^/  /'

  say "4. Running preflight, single-transaction import, and independent verification"
  PRE_FLAGS=(--source="$ARCHIVE_DIR/sqlite-snapshot" --preflight --uploads="$UPLOADS_DIR" --report="$ARCHIVE_DIR/preflight.json")
  [ "$AUTO_SPLIT" -eq 1 ] && PRE_FLAGS+=(--auto-split)
  sudo -u "$SERVICE_USER" bash -c 'cd "$1" && shift && exec "$@"' _ "$APP" "$NODE_BIN" scripts/migrate-sqlite-to-pg.js "${PRE_FLAGS[@]}"

  IMP_FLAGS=(--source="$ARCHIVE_DIR/sqlite-snapshot" --report="$ARCHIVE_DIR/migration_report.json" "${MIGRATE_FLAGS[@]}")
  sudo -u "$SERVICE_USER" env DATABASE_URL="$DATABASE_URL_ARG" DB_CLIENT=postgres \
    bash -c 'cd "$1" && shift && exec "$@"' _ "$APP" "$NODE_BIN" scripts/migrate-sqlite-to-pg.js "${IMP_FLAGS[@]}"

  VER_FLAGS=(--source="$ARCHIVE_DIR/sqlite-snapshot" --uploads="$UPLOADS_DIR" --migration-report="$ARCHIVE_DIR/migration_report.json" --report="$ARCHIVE_DIR/cutover_signoff.json")
  [ "$AUTO_SPLIT" -eq 1 ] && VER_FLAGS+=(--auto-split)
  sudo -u "$SERVICE_USER" env DATABASE_URL="$DATABASE_URL_ARG" DB_CLIENT=postgres \
    bash -c 'cd "$1" && shift && exec "$@"' _ "$APP" "$NODE_BIN" scripts/verify-pg-cutover.js "${VER_FLAGS[@]}"

  sudo -u "$SERVICE_USER" env DATABASE_URL="$DATABASE_URL_ARG" DB_CLIENT=postgres \
    bash -c 'cd "$1" && shift && exec "$@"' _ "$APP" "$NODE_BIN" scripts/reconcile_hydraulic_payments_pg.js
  ok "import, reconciliation, and cutover verification passed 100%"

  say "5. Switching production dependencies to npm ci --omit=dev (zero SQLite runtime)"
  sudo -u "$SERVICE_USER" bash -c "cd '$APP' && $NPM_CMD ci --omit=dev" 2>&1 | tail -5 | sed 's/^/  /'
  [ ! -d "$APP/node_modules/better-sqlite3" ] || die "better-sqlite3 unexpectedly present after npm ci --omit=dev"
  ok "production node_modules verified SQLite-free"

  say "6. Updating .env and installing PostgreSQL-only systemd units"
  MFA_KEY_DST="$APP/data/mfa.key"
  LB_KEY_DST="$APP/data/hydraulic_labour_bill.key"
  mkdir -p "$APP/data"
  for key_name in mfa.key hydraulic_labour_bill.key; do
    if [ -f "$ARCHIVE_DIR/sqlite-snapshot/$key_name" ] && [ ! -f "$APP/data/$key_name" ]; then
      cp -p "$ARCHIVE_DIR/sqlite-snapshot/$key_name" "$APP/data/$key_name"
      chown "$SERVICE_USER:$SERVICE_USER" "$APP/data/$key_name"
      chmod 0600 "$APP/data/$key_name"
    fi
  done

  update_env_for_postgres "$APP/.env" "$DATABASE_URL_ARG" "$VERIFY_URL_ARG" "$MFA_KEY_DST" "$LB_KEY_DST"
  install_pg_systemd_units

  say "7. Starting $SERVICE and verifying health, doctor, backup & restore"
  systemctl enable --now "$SERVICE" workshopone-verify.timer

  HEALTHY=0
  for _ in $(seq 1 30); do
    if curl -fsS --max-time 3 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
      HEALTHY=1
      break
    fi
    sleep 1
  done
  [ "$HEALTHY" -eq 1 ] || die "$SERVICE did not answer http://127.0.0.1:${PORT}/api/health within 30s. Inspect: journalctl -u $SERVICE -n 80 --no-pager"
  ok "http://127.0.0.1:${PORT}/api/health responding"

  sudo -u "$SERVICE_USER" bash -c "cd '$APP' && '$NODE_BIN' scripts/doctor.js"
  sudo -u "$SERVICE_USER" bash -c "cd '$APP' && '$NODE_BIN' scripts/backup.js"
  sudo -u "$SERVICE_USER" bash -c "cd '$APP' && '$NODE_BIN' scripts/restore.js --verify --latest"

  if [ -f "$APP/scripts/staging_smoke_test.js" ]; then
    SMOKE_URL="http://127.0.0.1:${PORT}" "$NODE_BIN" "$APP/scripts/staging_smoke_test.js"
  fi

  say "POSTGRESQL 16+ CUTOVER COMPLETE"
  echo "  Archive & sign-off reports: $ARCHIVE_DIR"
  echo "  Emergency rollback command: sudo bash $APP/deploy/pg-cutover.sh rollback --archive-dir $ARCHIVE_DIR"
  exit 0
fi

# =============================================================================
# SUBCOMMAND: rollback
# =============================================================================
if [ "$SUBCMD" = "rollback" ]; then
  if [ -z "$ARCHIVE_DIR" ]; then
    ARCHIVE_DIR="$(find /var/backups -maxdepth 1 -type d -name 'workshopone-pg-cutover-*' | sort | tail -n 1 || true)"
  fi
  [ -n "$ARCHIVE_DIR" ] && [ -d "$ARCHIVE_DIR" ] || die "Cutover archive directory not found. Pass --archive-dir /var/backups/workshopone-pg-cutover-..."

  if [ -f "$ARCHIVE_DIR/meta.env" ]; then
    # shellcheck disable=SC1090
    source "$ARCHIVE_DIR/meta.env"
  fi

  TARGET_REF="${ROLLBACK_REF:-${DEFAULT_ROLLBACK_REF:-pre-postgres-only-migration-20261223}}"
  if [ "$AUTO_YES" -ne 1 ]; then
    printf '\nAbout to roll back %s (%s) to ref %s using archive %s.\n' "$SERVICE" "$APP" "$TARGET_REF" "$ARCHIVE_DIR"
    printf 'PostgreSQL database will remain intact for forensic inspection.\n'
    printf 'Type ROLLBACK to proceed: '
    read -r confirm
    [ "$confirm" = "ROLLBACK" ] || die "Rollback cancelled."
  fi

  say "Rolling back $SERVICE to $TARGET_REF"
  systemctl stop "$SERVICE" || true

  if [ -f "$ARCHIVE_DIR/pre-cutover.env" ]; then
    cp -p "$ARCHIVE_DIR/pre-cutover.env" "$APP/.env"
    chown "$SERVICE_USER:$SERVICE_USER" "$APP/.env"
    chmod 0600 "$APP/.env"
    ok "restored pre-cutover .env"
  fi

  if [ -f "$ARCHIVE_DIR/pre-cutover.service" ]; then
    cp -p "$ARCHIVE_DIR/pre-cutover.service" "/etc/systemd/system/${SERVICE}.service"
    systemctl daemon-reload
    ok "restored pre-cutover systemd unit"
  fi

  sudo -u "$SERVICE_USER" git -C "$APP" fetch --tags --quiet origin || true
  sudo -u "$SERVICE_USER" git -C "$APP" checkout --quiet "$TARGET_REF"
  sudo -u "$SERVICE_USER" bash -c "cd '$APP' && $NPM_CMD ci --omit=dev" 2>&1 | tail -5 | sed 's/^/  /'

  systemctl start "$SERVICE"
  sleep 3
  curl -fsS --max-time 10 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1 \
    || die "Rolled back service did not respond on http://127.0.0.1:${PORT}/api/health — inspect journalctl -u $SERVICE"

  say "ROLLBACK COMPLETE ($SERVICE restored to $TARGET_REF; PostgreSQL DB left intact for diagnosis)"
  exit 0
fi
