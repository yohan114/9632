# WorkshopOne — Deployment Guide (PostgreSQL 16+ Only)

One always-on Node.js 20+ service connected to a dedicated **PostgreSQL 16+** database.
Other PCs and phones on the same network (or over HTTPS via Nginx) use it through a browser —
**no client install.**

> Fill in the placeholders in **UPPERCASE** for your site — do not commit real passwords or keys.
> Migrating an existing SQLite installation? Follow [`docs/POSTGRES_CUTOVER_RUNBOOK.md`](../docs/POSTGRES_CUTOVER_RUNBOOK.md)
> and use [`deploy/pg-cutover.sh`](pg-cutover.sh) instead of starting from an empty database.

## 1. Provision PostgreSQL 16+

Install PostgreSQL 16 natively (`postgresql-16` + `postgresql-client-16`) or run the bundled compose file:

```bash
POSTGRES_PASSWORD='STRONG_PASSWORD' docker compose -f deploy/docker-compose.postgres.yml up -d
```

Create the application role, primary database, and an isolated scratch database for automated restore checks:

```bash
sudo -u postgres createuser workshopone
sudo -u postgres psql -c "ALTER USER workshopone WITH PASSWORD 'STRONG_PASSWORD';"
sudo -u postgres createdb -O workshopone workshopone
sudo -u postgres createdb -O workshopone workshopone_verify
```

Ensure `pg_dump`, `pg_restore`, and `psql` (PostgreSQL 16+) are on `PATH` for the service user.

## 2. One-time application setup

```bash
node -v                      # must be >= 20
npm ci --omit=dev            # production install (zero SQLite / zero better-sqlite3)
cp .env.example .env         # edit .env (see below)
npm run migrate              # apply PostgreSQL schemas & migrations
npm run doctor               # verify PG 16+, migrations, encryption keys, and backup readiness
```

Minimal `.env` for production (edit values for your site):

```ini
DATABASE_URL=postgresql://workshopone:STRONG_PASSWORD@127.0.0.1:5432/workshopone
PG_VERIFY_DATABASE_URL=postgresql://workshopone:STRONG_PASSWORD@127.0.0.1:5432/workshopone_verify
PORT=3000
HOST=127.0.0.1               # use 0.0.0.0 only on a private LAN; ALWAYS 127.0.0.1 behind nginx
NODE_ENV=production
TZ=Asia/Colombo
PUBLIC_ORIGIN=https://erp.edchristerp.com
HYDRAULIC_ENABLED=1
UPLOAD_DIR=./uploads
BACKUP_DIR=./backups
BACKUP_INTERVAL_MINUTES=30
BACKUP_MIRROR_DIR=/mnt/backup-drive/workshopone
```

Back up `data/mfa.key` and `data/hydraulic_labour_bill.key` offline separately from database dumps.

## 3. Run it under a process manager (restarts on crash and on boot)

**Option A — systemd (recommended on Linux VPS):**

Use [`deploy/workshopone-unified.service`](workshopone-unified.service) (for `/opt/workshopone-unified/app` on `:3400`) or [`deploy/workshopone.service`](workshopone.service) (for `/opt/workshopone/app` on `:3000`), plus the weekly restore-verification timer:

```bash
sudo cp deploy/workshopone.service /etc/systemd/system/workshopone.service
sudo cp deploy/workshopone-verify.service deploy/workshopone-verify.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now workshopone workshopone-verify.timer
```

**Option B — pm2 (Windows or Linux):**

```bash
pm2 start ecosystem.config.js
pm2 save
pm2 startup
```

| Action | systemd | pm2 |
|---|---|---|
| Status | `systemctl status workshopone` | `pm2 status` |
| Logs | `journalctl -u workshopone -f` | `pm2 logs workshopone` |
| Restart | `systemctl restart workshopone` | `pm2 restart workshopone` |
| Update safely | `sudo bash deploy/update.sh` | `git pull && npm ci --omit=dev && pm2 restart workshopone` |

## 4. Network access for other PCs & phones

1. **Behind Nginx / HTTPS (VPS):** Keep `HOST=127.0.0.1` and allow only SSH + ports 80/443 (`sudo ufw allow 'Nginx Full'`).
2. **Private workshop LAN:** Give the server a static IP or DHCP reservation, set `HOST=0.0.0.0`, and open TCP `PORT` on the LAN firewall.
3. Confirm from a phone or workstation that the login screen loads and `/api/health` returns `{"ok":true,"name":"WorkshopOne"}`.

## 5. Backups, restore checks & off-site copies

- Automatic `pg_dump --format=custom` snapshots (`workshopone-pg-*.dump` + `.sha256` + `.manifest.json`) run every `BACKUP_INTERVAL_MINUTES` with tiered retention and optional mirroring to `BACKUP_MIRROR_DIR`.
- `workshopone-verify.timer` runs `npm run verify:backup` (`scripts/restore.js --verify --latest`) weekly against `PG_VERIFY_DATABASE_URL`.
- For daily Windows off-site pulls over SSH, configure [`deploy/offsite-pull.ps1`](offsite-pull.ps1).
- See [`deploy/RUNBOOK.md`](RUNBOOK.md) for daily checks and emergency restore commands.

## Guardrails

- **Never point `PG_VERIFY_DATABASE_URL` at the live `DATABASE_URL`.**
- **Keep `data/mfa.key`, `data/hydraulic_labour_bill.key`, and `uploads/` backed up offline** alongside your PostgreSQL dumps.
- Put the server on a **UPS** so PostgreSQL shuts down cleanly during power outages.
