# PostgreSQL 16+ Backup, Verification & Restore Guide

WorkshopOne runs exclusively on **PostgreSQL 16+** (`DATABASE_URL` mandatory). All database backups use PostgreSQL custom-format archives (`pg_dump --format=custom`) covering every schema (`core`, `cw`, `mtr`, `hydraulic`, `public`, plus dynamically provisioned workshop schemas) in a single consistent snapshot.

---

## 1. Prerequisites

- PostgreSQL 16 client tools (`pg_dump`, `pg_restore`, `psql`) installed on the application host.
- `DATABASE_URL` configured in `.env`.
- Optional: `PG_VERIFY_DATABASE_URL` pointing to a **separate, disposable** scratch database for automated live restore rehearsals (the verifier refuses to run if `PG_VERIFY_DATABASE_URL` resolves to the same database as `DATABASE_URL`).
- Optional: `BACKUP_MIRROR_DIR` pointing to a mounted external drive or offsite/network share.

Use `deploy/docker-compose.postgres.yml` for the pinned PostgreSQL 16 deployment.

---

## 2. Creating Backups

### Manual Backup (Node CLI or Shell Wrapper)

```bash
# Recommended: Node CLI (writes .dump, .sha256, .manifest.json, runs TOC check, mirrors, prunes, updates backup-status.json)
npm run backup

# Or shell wrapper
scripts/pg-backup-restore.sh backup
```

Each snapshot writes three sidecar-verified files in `BACKUP_DIR`:
1. `workshopone-<timestamp>.dump` — compressed PostgreSQL custom-format archive (`PGDMP`).
2. `workshopone-<timestamp>.dump.sha256` — SHA-256 digest of the `.dump` archive.
3. `workshopone-<timestamp>.manifest.json` — recovery manifest (timestamp, git release ID, dump byte size, SHA-256, TOC entry count, attachment count, encryption key presence flags, PostgreSQL server version).

### Automated Scheduled Backups & Tiered Retention

- Controlled by `BACKUP_INTERVAL_MINUTES` (default `30`; set `0` to disable in-process dumps when using external cron/pgBackRest).
- Executed under a PostgreSQL session advisory lock (`pg_try_advisory_lock`) in `src/lib/pg_schedulers.js` so multiple app instances never collide.
- Tiered retention (`prunePgTiered`) protects manual backups while keeping:
  - `PG_BACKUP_KEEP_RECENT` (default `24` most recent automatic dumps)
  - `PG_BACKUP_KEEP_DAILY` (default `7` daily dumps)
  - `PG_BACKUP_KEEP_WEEKLY` (default `4` weekly dumps)
  - `PG_BACKUP_KEEP_MONTHLY` (default `3` monthly dumps)

---

## 3. Verifying Backups (Non-Destructive)

```bash
# Verify the latest dump (SHA-256 + PGDMP magic header + pg_restore --list TOC)
npm run verify:backup

# Verify with a live restore rehearsal into a disposable scratch PostgreSQL database
node scripts/restore.js --verify --scratch-url "$PG_VERIFY_DATABASE_URL" --latest

# Or via shell wrapper
scripts/pg-backup-restore.sh verify
```

Verification writes the PASS/FAIL verdict to `backups/backup-status.json`, which is surfaced in:
- `GET /api/health` (for users holding `system.status`)
- `#/access?tab=security` (Security & Hardening cockpit)
- `node scripts/doctor.js`

Install the weekly systemd verification timer:

```bash
sudo cp deploy/workshopone-verify.service deploy/workshopone-verify.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now workshopone-verify.timer
```

---

## 4. Restoring a PostgreSQL Backup

> **Important:** Stop the WorkshopOne service before replacing the live database, and take a fresh safety snapshot first if PostgreSQL is still reachable.

```bash
# 1. Stop the application service
sudo systemctl stop workshopone-unified   # or: sudo systemctl stop workshopone

# 2. Verify the target dump before restoring
node scripts/restore.js --verify backups/workshopone-<timestamp>.dump

# 3. Restore (runs pg_restore --clean --if-exists --single-transaction; --yes is mandatory)
node scripts/restore.js --replace --yes backups/workshopone-<timestamp>.dump

# Or via shell wrapper:
# scripts/pg-backup-restore.sh restore backups/workshopone-<timestamp>.dump

# 4. Run read-only diagnostics and restart
npm run doctor
sudo systemctl start workshopone-unified
curl -fsS http://127.0.0.1:3400/api/health
```

---

## 5. Encryption Keys & Attachments (Critical Offsite Requirement)

PostgreSQL dumps contain **encrypted** TOTP MFA secrets and AES-256-GCM sealed Hydraulic Labour Bills, plus file references to `UPLOAD_DIR`. Always back up these three items separately and securely alongside `BACKUP_DIR`:

1. **MFA encryption key:** `MFA_SECRET_KEY` (env var) or `MFA_KEY_PATH` (default `./data/mfa.key`)
2. **Hydraulic Labour Bill sealing key:** `LABOUR_BILL_SECRET` (env var) or `HYDRAULIC_LABOUR_BILL_KEY_PATH` (default `./data/hydraulic_labour_bill.key`)
3. **Uploaded attachments:** `UPLOAD_DIR` (default `./uploads/`)

Restoring a PostgreSQL dump onto a new host without these keys will require resetting 2FA enrolment for MFA users and prevents decrypting sealed Hydraulic Labour Bills.

---

## 6. Historical SQLite Cutover & Rollback Reference

- For one-time migration of legacy SQLite files into PostgreSQL 16+, follow [`docs/POSTGRES_CUTOVER_RUNBOOK.md`](POSTGRES_CUTOVER_RUNBOOK.md).
- To roll back a failed cutover before production writes accumulate on PostgreSQL, revert the application checkout to the protected pre-migration tag (`pre-postgres-only-migration-20261223`) where SQLite runtime support still existed, and point `.env` back to the untouched archival SQLite files. After production cutover sign-off, all recovery is strictly PostgreSQL-native (`pg_restore` / WAL PITR).
