# WorkshopOne — PostgreSQL 16 Historical Data Cutover Runbook

This runbook defines the repeatable, non-destructive procedure for migrating historical WorkshopOne + Hydraulic SQLite databases into a fresh PostgreSQL 16+ database with full row-count, financial, stock, GL, hash-chain, and attachment verification.

## 1. Non-Negotiable Safety Rules

1. **Never mutate live SQLite production files.** Always copy production files to a read-only staging snapshot (`sqlite-backup/`) and verify checksums first.
2. **Never overwrite a non-empty PostgreSQL target database.** `scripts/migrate-sqlite-to-pg.js` refuses to proceed if any table in `core`, `cw`, `mtr`, `hydraulic`, or `public` contains rows.
3. **Preserve encryption keys alongside database backups:**
   - `data/mfa.key` (64 hex chars — AES-256-GCM key for user TOTP MFA secrets)
   - `data/hydraulic_labour_bill.key` (64 hex chars — AES-256-GCM key for closed Hydraulic Labour Bill archives)
   - `uploads/` directory (vehicle documents, asset gallery photos, evidence & inspection attachments)

## 2. Supported Source Topologies

### Standard MULTIDB Layout (Default)
```text
sqlite-backup/
  core.db
  hydraulic.db
  mfa.key
  hydraulic_labour_bill.key
  workshops/
    CW.db
    MTR.db
    [<EXTRA_WORKSHOP>.db]   # Optional extra workshop DBs are auto-discovered & provisioned
```

### Legacy Monolithic Layout
If a legacy deployment still uses a single `workshopone.db` (plus optional `hydraulic.db`), pass `--auto-split`. The importer splits a **read-only copy** into an isolated temporary directory without modifying the original file.

## 3. Step-by-Step Cutover Procedure

> **Turnkey VPS Helper:** On Linux VPS deployments you can automate Steps 1–6 (including `preflight`, zero-downtime `rehearse`, guarded `cutover`, and emergency `rollback`) with [`deploy/pg-cutover.sh`](../deploy/pg-cutover.sh):
> ```bash
> sudo bash deploy/pg-cutover.sh preflight --database-url "postgresql://..."
> sudo bash deploy/pg-cutover.sh rehearse  --stage-url "postgresql://.../workshopone_staging"
> sudo bash deploy/pg-cutover.sh cutover   --database-url "postgresql://.../workshopone_prod" \
>   --verify-url "postgresql://.../workshopone_verify"
> ```
> Manual commands for each step are documented below.

### Step 1 — Freeze Writes & Snapshot Production Files
1. Stop the WorkshopOne Node service so SQLite WAL frames flush cleanly (`PRAGMA wal_checkpoint(TRUNCATE)`).
2. Copy `data/core.db`, `data/workshops/*.db`, `data/hydraulic.db`, `data/mfa.key`, `data/hydraulic_labour_bill.key`, and `uploads/` to a timestamped read-only directory (e.g. `/var/backups/workshopone-cutover-YYYYMMDD/`).
3. Mark the snapshot files read-only (`chmod 0444 *.db workshops/*.db`).

### Step 2 — Run Read-Only Pre-Flight Audit
```bash
node scripts/migrate-sqlite-to-pg.js \
  --source=/var/backups/workshopone-cutover-YYYYMMDD \
  --preflight \
  --uploads=./uploads \
  --report=/var/backups/workshopone-cutover-YYYYMMDD/preflight.json
```
Review `preflight.json`:
- Every database must report `"integrityOk": true`.
- Inspect `realForeignKeyViolations` (legacy SQLite `ALTER TABLE RENAME` artifacts targeting `__fk_old_*` are separated into `legacyRenameForeignKeyArtifacts` and do not block PostgreSQL import).
- Confirm `keys` reports `present: true, valid: true` for both `mfa.key` and `hydraulic_labour_bill.key`.
- Confirm `attachments.missingOnDisk` is `0` (or review and account for every missing path before cutover).

### Step 3 — Prepare a Fresh PostgreSQL 16 Database
```bash
createdb -O workshopone workshopone_prod
```
Ensure PostgreSQL 16+ is running with UTF-8 encoding and sufficient disk space (minimum 3× SQLite total size).

### Step 4 — Execute Rehearsal / Cutover Import
Use `--timezone=UTC` (the default) so `datetime('now')` UTC timestamps and Hydraulic `LabourBillApprovals.At` SHA-256 hash chains preserve exact timestamp parity.

If Step 2 identified documented legacy deleted-user orphans (such as `core.audit_log.user_id` or `core.store_location_access.user_id`) and the remediation plan is approved by the owner, include `--remediate-orphans` so the importer logs every remediated row in `remediationLog` instead of failing FK validation:

```bash
DATABASE_URL="postgresql://workshopone:STRONG_PASSWORD@127.0.0.1:5432/workshopone_prod" \
  node scripts/migrate-sqlite-to-pg.js \
  --source=/var/backups/workshopone-cutover-YYYYMMDD \
  --timezone=UTC \
  --report=/var/backups/workshopone-cutover-YYYYMMDD/migration_report.json
  # Add --remediate-orphans ONLY after reviewing preflight.json and obtaining approval
```

The importer executes inside a **single PostgreSQL transaction** and automatically rolls back on any failure:
1. Applies `src/db/postgres_schema.sql` + inline migrations + `src/db/pg_migrations/001..004`.
2. Loads all tables preserving explicit IDs (`OVERRIDING SYSTEM VALUE`).
3. Reconciles 100% of table row counts + decimal-exact financial, stock, fuel, fleet, job-card, MRN/GRN/MTN, tyre/battery, and Hydraulic GL aggregates.
4. Verifies all PostgreSQL foreign-key constraints across all schemas.
5. Verifies Hydraulic double-entry GL balance (`SUM(Debit) = SUM(Credit)` per `JournalID`) and Hydraulic Labour Bill SHA-256 hash chains + AES-256-GCM seals.
6. Resets every identity/serial sequence and verifies `nextval > MAX(id)` across every table.

### Step 5 — Independent Read-Only Post-Cutover Verification
```bash
DATABASE_URL="postgresql://workshopone:STRONG_PASSWORD@127.0.0.1:5432/workshopone_prod" \
  node scripts/verify-pg-cutover.js \
  --source=/var/backups/workshopone-cutover-YYYYMMDD \
  --uploads=./uploads \
  --migration-report=/var/backups/workshopone-cutover-YYYYMMDD/migration_report.json \
  --report=/var/backups/workshopone-cutover-YYYYMMDD/cutover_signoff.json
```
Confirm `"ok": true` and archive `cutover_signoff.json` for owner sign-off.

### Step 6 — Hydraulic Payments Audit (Optional Post-Cutover Sanity Check)
```bash
DB_CLIENT=postgres DATABASE_URL="postgresql://..." \
  node scripts/reconcile_hydraulic_payments_pg.js
```

## 4. Rollback Plan
Because the original SQLite files were never modified and remain archived read-only:
1. Stop the PostgreSQL-backed Node service.
2. Restore the previous release tag (`pre-postgres-only-migration-20261223`) and original environment pointing to the preserved SQLite files.
3. Keep the PostgreSQL staging/target database intact for forensic diagnosis before retrying cutover.
