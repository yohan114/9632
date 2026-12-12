# Database Backup & Restore Guide

## PostgreSQL Backup and Restore

For PostgreSQL deployments, install the PostgreSQL client tools and set `DATABASE_URL`.

```bash
# Create a compressed, checksummed logical backup
scripts/pg-backup-restore.sh backup

# Restore into the configured PostgreSQL database (destructive)
scripts/pg-backup-restore.sh restore backups/workshopone-<timestamp>.dump
```

Use `deploy/docker-compose.postgres.yml` for the pinned PostgreSQL 16 deployment.

## PostgreSQL 16 Production Cutover & Rollback

### Pre-cutover Check: Legacy Orphaned `user_id` Rows

Before running `scripts/migrate-sqlite-to-pg.js`, verify that legacy SQLite tables do not contain orphaned `user_id` foreign-key references (for example, deleted or manually pruned accounts still referenced in `audit_log`, `sessions`, `user_roles`, or workshop operational tables). Remediate or null out any orphaned `user_id` rows in a staging copy of the SQLite database first so PostgreSQL foreign-key validation passes cleanly:

```bash
# Example check against SQLite core.db before cutover
sqlite3 data/core.db "SELECT COUNT(*) FROM audit_log WHERE user_id IS NOT NULL AND user_id NOT IN (SELECT id FROM users);"
# If non-zero, nullify orphaned audit references (or backfill archived user rows) on a verified backup copy:
sqlite3 data/core.db "UPDATE audit_log SET user_id = NULL WHERE user_id IS NOT NULL AND user_id NOT IN (SELECT id FROM users);"
```

### Cutover Procedure (SQLite → PostgreSQL 16)

```bash
# 1. Stop WorkshopOne and take a final SQLite backup
sudo systemctl stop workshopone
npm run backup

# 2. Start PostgreSQL 16 and verify connectivity
docker compose -f deploy/docker-compose.postgres.yml up -d
export DB_CLIENT=postgres
export DATABASE_URL="postgresql://workshopone:<password>@127.0.0.1:5432/workshopone"

# 3. Apply idempotent PostgreSQL schema migrations (core, cw, mtr, hydraulic, public)
npm run migrate

# 4. Copy SQLite data into PostgreSQL and verify row counts
node scripts/migrate-sqlite-to-pg.js

# 5. Persist DB_CLIENT=postgres and DATABASE_URL in .env, then start the server
sudo systemctl start workshopone
curl -fsS http://127.0.0.1:1949/api/health
```

### Instant Rollback Procedure (PostgreSQL → SQLite)

Because SQLite files are never deleted during cutover, rolling back requires only removing the PostgreSQL env vars and restarting:

```bash
# 1. Stop the server
sudo systemctl stop workshopone

# 2. Remove or comment out DB_CLIENT and DATABASE_URL in .env
#    (WorkshopOne defaults back to SQLite / MULTIDB when DATABASE_URL is unset)

# 3. Restore the pre-cutover SQLite snapshot if needed, then start the server
sudo systemctl start workshopone
curl -fsS http://127.0.0.1:1949/api/health
```

## SQLite Backup Mechanism

WorkshopOne ERP's backup module (`src/lib/backup.js`) creates timestamped, non-destructive snapshots using SQLite's online `.backup()` API:

- **Timestamp format**: `YYYY-MM-DDTHH-mm-ss-sssZ` (via `new Date().toISOString().replace(/[:.]/g, '-')`)
- **Single-DB mode**: `workshopone-<timestamp>.db` in `BACKUP_DIR`
- **Multi-DB mode (`MULTIDB=1`)**: `workshopone-<timestamp>/` bundle directory containing `core.db`, active workshop databases, optional `hydraulic.db`, and a SHA-256 recovery manifest
- **Retention**: Controlled by `BACKUP_RETENTION` (default: `10`)

## Restore Command

> **Important:** Always stop the WorkshopOne server before restoring a database file, and take a safety copy of the current database first.

### Single-DB Mode

```bash
# 1. Stop the server
sudo systemctl stop workshopone

# 2. Preserve the current database
cp data/workshopone.db data/workshopone.db.pre-restore.$(date +%Y%m%d%H%M%S)

# 3. Restore from a timestamped backup
cp backups/workshopone-<TIMESTAMP>.db data/workshopone.db

# 4. Start the server
sudo systemctl start workshopone
```

### Multi-DB Mode (`MULTIDB=1`)

```bash
# 1. Stop the server
sudo systemctl stop workshopone

# 2. Preserve the current data directory
cp -r data data.pre-restore.$(date +%Y%m%d%H%M%S)

# 3. Restore core.db and workshop databases from the backup bundle
cp backups/workshopone-<TIMESTAMP>/core.db data/core.db
cp -r backups/workshopone-<TIMESTAMP>/workshops/* data/workshops/

# 4. Start the server
sudo systemctl start workshopone
```
