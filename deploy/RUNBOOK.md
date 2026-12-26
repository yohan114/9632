# WorkshopOne — Operator Runbook (PostgreSQL 16+)

A one-page guide for whoever runs the WorkshopOne server day to day.

## The essentials

| Item | Value |
|---|---|
| App URL (share with the team) | `https://erp.edchristerp.com` (or `http://SERVER_IP:PORT` on LAN) |
| Database engine | PostgreSQL 16+ (`DATABASE_URL` in `.env`; single DB with schemas `core`, `cw`, `mtr`, `hydraulic`, `public`) |
| Process manager | `systemd` (`workshopone-unified.service` / `workshopone.service`) or `pm2` |
| Automated backups | `backups/workshopone-pg-*.dump` (+ `.sha256` and `.manifest.json`), mirrored to `BACKUP_MIRROR_DIR` |
| Weekly restore check | `workshopone-verify.timer` → `scripts/restore.js --verify --latest` (uses `PG_VERIFY_DATABASE_URL`) |
| Encryption keys (back up separately!) | `data/mfa.key` (TOTP secrets) and `data/hydraulic_labour_bill.key` (Hydraulic Labour Bill seals) |

## Daily 2-minute health check

1. **Server & PostgreSQL up?** Open the app URL or run:
   ```bash
   sudo systemctl status workshopone-unified postgresql --no-pager
   sudo -u workshopone bash -c 'cd /opt/workshopone-unified/app && npm run doctor'
   ```
   If the app doesn't answer: `sudo systemctl restart workshopone-unified` (or `pm2 restart workshopone`).
2. **Backups current & verified?** Newest `.dump` file in `backups/` is dated today/this hour and `backup-status.json` reports `"ok": true`:
   ```bash
   ls -lt /opt/workshopone-unified/backups/workshopone-pg-*.dump | head
   sudo -u workshopone bash -c 'cd /opt/workshopone-unified/app && npm run verify:backup'
   ```
3. **Anything stuck?** Log in → Dashboard → **"Awaiting Price (blocked)"**.
   Those job cards can't close until every line is priced — chase the prices.
4. **Resolver Queues empty?** Dashboard → Alias Queue. Link any pending
   vehicle or mechanic names so their costs land on the right asset/rate.

## Common tasks

**Add or manage users** (on the server):
```bash
npm run admin -- add-user jsmith 'TempPass1' storekeeper "J. Smith"
# roles: admin | storekeeper | transport_manager | operational_manager | workshop | manager | viewer
# the user is forced to set their own password at first login
npm run admin -- set-password jsmith 'TempPass2'
npm run admin -- list
```

**Take a PostgreSQL backup now:**
```bash
npm run backup
# writes backups/workshopone-pg-<timestamp>.dump + .sha256 + .manifest.json
```

**Run diagnostics:**
```bash
npm run doctor
```

**Restart & view logs:**
```bash
sudo systemctl restart workshopone-unified
sudo journalctl -u workshopone-unified -n 100 --no-pager
```

**Restore from a PostgreSQL backup** (only if the DB is lost/corrupt):
```bash
# 1. Verify checksum, PGDMP header, TOC, and scratch-DB restore (non-destructive):
npm run restore -- --verify --latest

# 2. Stop the app server, then restore inside a single transaction (requires --yes):
sudo systemctl stop workshopone-unified
npm run restore -- --replace --yes --latest
sudo systemctl start workshopone-unified
npm run doctor
```

*(Shell wrapper alternative: `bash scripts/pg-backup-restore.sh backup|verify|restore`.)*

## Golden rules

- **Never run WorkshopOne without `DATABASE_URL` pointing to PostgreSQL 16+.** The runtime fails fast if `DATABASE_URL` is missing or invalid; SQLite runtime fallback has been removed.
- **Keep `data/mfa.key`, `data/hydraulic_labour_bill.key`, and `uploads/` backed up separately** from PostgreSQL dumps. A `.dump` file restores all database tables, not encryption key files or uploaded attachments.
- **Keep legacy pre-cutover SQLite files archived read-only** — never delete historical snapshots until owner sign-off.
- **Put the server on a UPS** and pull daily off-site copies via `deploy/offsite-pull.ps1` (which verifies `PGDMP` headers and SHA-256 checksums on both ends).
- **Never trust a backup you haven't restored** — keep `workshopone-verify.timer` enabled with `PG_VERIFY_DATABASE_URL` configured.
