# WorkshopOne Unified VPS Cutover Runbook (PostgreSQL 16+)

> **Superseded Notice:** The legacy SQLite merge cutover (`deploy/vps-cutover.sh` + `scripts/vps_cutover_merge.js`) has been retired. WorkshopOne is now **PostgreSQL 16+ only** (`DATABASE_URL` required; production installs run `npm ci --omit=dev` with zero `better-sqlite3` dependency).

## Active PostgreSQL 16+ Cutover & Operations Guides

| Artifact | Purpose |
|---|---|
| [`docs/POSTGRES_CUTOVER_RUNBOOK.md`](../docs/POSTGRES_CUTOVER_RUNBOOK.md) | Authoritative zero-data-loss SQLite → PostgreSQL 16+ preflight, rehearsal, cutover, and rollback runbook. |
| [`deploy/pg-cutover.sh`](./pg-cutover.sh) | Guarded PostgreSQL 16+ cutover orchestrator (`preflight`, `rehearsal`, `cutover`, `verify`). |
| [`scripts/migrate-sqlite-to-pg.js`](../scripts/migrate-sqlite-to-pg.js) | Historical read-only SQLite → PostgreSQL 16+ migrator (supports both split `MULTIDB` directories and `--auto-split` monolithic `.db` files) with full financial, GL, and hash-chain reconciliation. |
| [`scripts/verify-pg-cutover.js`](../scripts/verify-pg-cutover.js) | Post-cutover PostgreSQL 16+ schema, constraint, sequence, and integrity verifier. |
| [`docs/BACKUP_RESTORE.md`](../docs/BACKUP_RESTORE.md) | Automated `pg_dump` / `pg_restore` backup verification and recovery procedures. |

## Ready-to-Drop Deploy Configs

| File | Purpose |
|---|---|
| `deploy/workshopone-unified.service` | Production systemd unit for `/opt/workshopone-unified/app` (`User=workshopone`, `ExecStart=/usr/bin/node src/server.js`; `DATABASE_URL`, `HOST`, `PORT`, `PUBLIC_ORIGIN` live in `.env`). |
| `deploy/workshopone-verify.service` / `.timer` | Scheduled PostgreSQL backup rehearsal & integrity verifier. |
| `deploy/nginx-erp-unified.conf` | Nginx config for `erp.edchristerp.com` proxying to `http://127.0.0.1:3400` (`listen 443 ssl http2;`, Let's Encrypt TLS, `25m` uploads, WebSocket sync, `:80` → HTTPS redirect). |
| `deploy/nginx-storesdb-redirect.conf` | Post-cutover `302` redirect for `storesdb.ec-workshops.online` → `https://erp.edchristerp.com$request_uri`. |
| `deploy/nginx-fuelsystem-redirect.conf` | Post-cutover `302` redirect for `fuelsystem.ec-workshops.online` → `https://erp.edchristerp.com/#/fuel`. |
| `deploy/update.sh` | Standard PostgreSQL-aware production update script (`git pull`, `npm ci --omit=dev`, `node src/db/migrate.js`, `systemctl restart`). |

## Required Production `.env` Keys

```bash
NODE_ENV=production
HOST=127.0.0.1
PORT=3400
PUBLIC_ORIGIN=https://erp.edchristerp.com
DATABASE_URL=postgresql://workshopone:<strong-password>@127.0.0.1:5432/workshopone
PG_POOL_MAX=20
PG_STATEMENT_TIMEOUT_MS=30000
UPLOAD_DIR=/opt/workshopone-unified/uploads
BACKUP_DIR=/opt/workshopone-unified/backups
```

See [`docs/POSTGRES_CUTOVER_RUNBOOK.md`](../docs/POSTGRES_CUTOVER_RUNBOOK.md) for the complete step-by-step preflight, rehearsal, cutover, and rollback workflow.
