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
