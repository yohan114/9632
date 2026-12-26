# WorkshopOne — Phase 1 Audit: SQLite Dependency & PostgreSQL Compatibility Report

**Repository:** `https://github.com/yohan114/9632`  
**Migration Branch:** `postgres-only-migration`  
**Protected Pre-Migration Tag:** `pre-postgres-only-migration-20261223` (`872ba81`)  
**Target Database:** PostgreSQL 16+  
**Audit Date:** 2026-12-23  
**Objective:** Convert WorkshopOne into a PostgreSQL-only production application with zero SQLite runtime option or fallback.

---

## Executive Summary

The repository already contains a substantial PostgreSQL foundation (37 async repository modules under `src/db/repos/`, a 475-table `src/db/postgres_schema.sql`, `src/db/postgres_migrate.js`, and `scripts/migrate-sqlite-to-pg.js`). However, comprehensive source inspection uncovered **nine critical blockers** that must be resolved before SQLite can be retired:

1. **Live Schema Split-Brain Between `core.*` and `cw.*`/`mtr.*` (67 Duplicated Tables):** `src/db/repos/fluidsRepo.js` routes all Fuel tables (`fuel_issues`, `fuel_tanks`, `fuel_requests`, `fuel_prices`, `settings`) to the workshop schema (`cw`/`mtr`), while 10+ PostgreSQL reporting and billing repositories (`dashboardPostgres.js`, `hireBillingPostgres.js`, `siteSummaryPostgres.js`, `fleetCostCorePostgres.js`, `singleVehicleAnnualReportPostgres.js`, `smartBillRebuilderPostgres.js`, `filtersPostgres.js`) query `core.fuel_issues` and `core.fuel_tanks`.
2. **Hydraulic Double-Entry GL, Business Audit, Idempotency & Sealing Are Skipped or Placeholder-Stubbed in PostgreSQL Mode:** Invoice finalize/cancel and payment receive/void wrap GL posting and business audit inside `if (connection._db)` (always `null` in PG). `src/db/repos/hydraulicExtraPostgres.js` hardcodes `ok: true, variance: 0, unpostedCount: 0` in reconciliation endpoints without querying `JournalEntries`, hardcodes `integrity: { valid: true }` on Labour Bills without hash-chain verification, and skips AES-256-GCM sealing on bill closure.
3. **Workshop Schema Lockout (`cw`/`mtr` Hardcoded vs Real `GWS`/`CEP3` Workshops):** `src/db/runtime.js` rejects any workshop code other than `cw` or `mtr` with HTTP `403`. Inspection of `data/core.db` shows active workshops `CW` (id=1), `GWS` (id=2, Galagedara), and `CEP3` (id=4, CEP-03), where SQLite MultiDB fell back to `workshops/CW.db` for `GWS` and `CEP3` (which also caused `backup.js` to duplicate `CW.db` into `CEP3.db` and `GWS.db`). In PostgreSQL mode, users assigned to `GWS` or `CEP3` are locked out with HTTP `403`.
4. **43 Missing Stores Endpoints in PostgreSQL Mode (HTTP 404):** `src/routes/stores.js` swaps in `src/routes/storesPostgres.js` (128 endpoints vs 173 in `stores.js`), leaving all 14 Stores Print/PDF endpoints, the entire Stock Count workflow (11 routes), the entire Disposal workflow (5 routes), global search/export, category merge, supply routes, discrepancies, and vehicle costs returning HTTP `404`.
5. **Zero Database Triggers in PostgreSQL vs 38+ Active Triggers in SQLite:** `src/db/postgres_schema.sql` contains `0` triggers, leaving immutable stock ledgers (`trg_stock_transactions_no_update/delete`), all 7 Hydraulic Labour Bill immutability triggers (`TRG_LBA_*`, `TRG_LB_*`, `TRG_LBI_*`), and MRN/store defaulting triggers unenforced at the database level.
6. **Production Endpoints Crashing or Returning False-Green Placeholders in PG Mode:** Entire SAP gateway (`/api/sap/v1/*`), `/api/meters/*` for all non-admin users (`src/routes/meters.js` imports sync `src/lib/fuel/scope.js`), Fuel reprice endpoints, Tools scrap PDF download, Hydraulic mutations in `jobs.js`/`procurement.js`/`controls.js`/`credits.js`/`ledger.js`/`invoices.js`/`assetBridge.js`, Master Dashboard `data-hygiene.xlsx` and backups, Security Posture `backup-verify` (returns `verified: true` after `SELECT COUNT(*) FROM core.users`), and Stock Cockpit `reconcile-negative`/`sync-oil-cache` (return `{ ok: true, reconciled: 0 }`).
7. **Core PostgreSQL Adapter & Shutdown Reliability Bugs:** `src/db/adapter.js` lacks `pool.on('error')`, lacks connection/idle/statement timeouts, uses non-standard backslash escaping in `translatePlaceholders`, lacks `SAVEPOINT` for nested transactions, and `src/lib/lifecycle.js` calls `process.exit(0)` synchronously without awaiting `closeRuntimeDb()`.
8. **All 7 Background Schedulers & Boot Syncs Are Skipped in PostgreSQL Mode:** Automatic backups, Daily Reports snapshots, Vehicle Document reminders, Ceypetco fuel price sync, alias reconciliation, store location seeding, and Hydraulic Labour Bill auto-generation + machine link sync are all disabled when `DATABASE_URL` / `DB_CLIENT=postgres` is set.
9. **CI Never Executed Against PostgreSQL 16 (Fixed in PR 1):** `.github/workflows/ci.yml` previously ran without a PostgreSQL service container, skipping all live PostgreSQL tests.

---

## 1. Complete SQLite Dependency Inventory

### 1.1 Production Runtime Dependencies (Must Convert or Remove)

| Category | Files | Exact SQLite Dependency | Required Action |
|---|---|---|---|
| **Core DB Adapter & Runtime** | `src/db/adapter.js`, `src/db/runtime.js`, `src/db/index.js`, `src/db/multidb.js`, `src/config.js` | `better-sqlite3`, sync `get/all/run/tx`, SQLite default fallback (`DB_CLIENT \|\| (DATABASE_URL ? 'postgres' : 'sqlite')`), `DB_PATH`, `HYDRAULIC_DB`, `MULTIDB`, `ATTACH DATABASE` | Harden PG adapter & dynamic workshop resolution (PR 2); remove SQLite fallback & branches in PR 8 |
| **PostgreSQL Migration Runner** | `src/db/postgres_migrate.js` (line 6) | Top-level `require('better-sqlite3')` for legacy `ddlFromSqlite()` helper — will crash boot once `better-sqlite3` is removed | Remove `better-sqlite3` import from runtime `postgres_migrate.js` (PR 2) |
| **Server Boot & Lifecycle** | `src/server.js`, `src/lib/lifecycle.js` | `multidb.multidbMiddleware`, skipped schedulers/seeds/reconcilers, SQLite WAL checkpoint on stop, synchronous `process.exit(0)` skipping async `pool.end()` | Restore async PG schedulers under advisory locks (PR 7); await `closeRuntimeDb()` on shutdown (PR 2) |
| **Encryption Key Discovery** | `src/lib/secretbox.js` (lines 27–30) | Resolves `mfa.key` relative to `path.dirname(config.dbPath)` when `MFA_SECRET_KEY`/`MFA_KEY_PATH` unset | Decouple from `DB_PATH`; require `MFA_SECRET_KEY` or explicit `MFA_KEY_PATH` (PR 3 / PR 8) |
| **Active Context & Tenancy** | `src/lib/context.js`, `src/lib/fuel/scope.js` | `context.js` calls sync `storeLocations`/`multidb` in `storeScopeFor()`; `fuel/scope.js` calls sync `get()`/`all()` in `requireFuelAccess()` (imported directly by `src/routes/meters.js`) | Convert to async PG; switch `src/routes/meters.js` to `fuelRepo.requireFuelAccess` (PR 3) |
| **Dual/Legacy Routes (31 files)** | `assets.js`, `attendance.js`, `dailywork.js`, `dashboard.js`, `dual_auth.js`, `fabrication.js`, `field.js`, `filter_stock.js`, `filters.js`, `fleet_finance.js`, `fuel.js`, `general_stock.js`, `hire_billing.js`, `jobrequests.js`, `master_dashboard.js`, `mechanics.js`, `meters.js`, `outsourcing.js`, `projects.js`, `purchasing.js`, `reports.js`, `sap/odata.js`, `stock_cockpit.js`, `store_locations.js`, `stores.js`, `tools.js`, `tyre_battery.js`, `tyre_battery_requests.js`, `vehicle_costing.js`, `vehicle_documents.js`, `workshops.js` | Import sync `../db` and/or contain unguarded SQLite-only endpoints, 501s, placeholders, or HTML print stubs | Complete PG parity (PR 3–4); remove SQLite branches (PR 8) |
| **Sync-Only `src/lib/*` (82 files)** | See Section 2.4 | Direct `require('../db')` sync calls, `better-sqlite3`, `PRAGMA`, `datetime('now')`, `julianday()` | Convert reachable modules (backup, security_audit, daily_reports, sap_*, fuel/reprice, stock_count, disposal, etc.) to async PG; retire superseded sync libs in PR 8 |
| **Hydraulic Subsystem (28+ files)** | `src/hydraulic/db.js`, `index.js`, `assetBridge.js`, `lib/audit.js`, `lib/auditLog.js`, `lib/idempotency.js`, 10 routes + 10 services using `connection._db`, `src/db/repos/hydraulicRepo.js` | `better-sqlite3`, `connection._db.prepare()`, `connection._db.transaction()`, `Now()` local-time UDF, `PRAGMA`, `datetime('now','localtime')` | Full async PG conversion with GL posting, real reconciliation, hash-chain verification, AES-256-GCM sealing, and DB triggers (PR 5) |
| **Deploy, Ops & Packaging** | `deploy/update.sh`, `deploy/stage-rehearse.sh`, `deploy/vps-cutover.sh`, `deploy/workshopone-unified.service`, `deploy/workshopone-verify.service`, `ecosystem.config.js`, `scripts/backup.js`, `scripts/restore.js`, `scripts/doctor.js`, `scripts/admin.js`, `.env.example`, `package.json` | SQLite `PRAGMA integrity_check` in `update.sh`, SQLite `backup.js`/`restore.js` in systemd timers, `DB_PATH`/`MULTIDB=0` defaults, `better-sqlite3` in production `dependencies` | Replace with PostgreSQL ops/backups/health checks (PR 7) and PG-only packaging/docs (PR 8) |

### 1.2 Migration / Import Tooling (Isolate Outside Production Runtime)

- `scripts/migrate-sqlite-to-pg.js` — Historical SQLite-to-PostgreSQL importer & reconciler (upgrade in PR 6 for actual production topology and expanded reconciliation; keep isolated as CLI-only tool).
- `scripts/generate-pg-schema.js` — Schema baseline generator (fix type-inference bugs and transition to versioned SQL migrations in PR 2).
- `src/migrate/*` (84 files), `src/db/migrations/unique_part_numbers.js`, `src/hydraulic/migrations/*` (21 files), `src/hydraulic/migrate.js`, `src/hydraulic/lib/migrations.js` — Legacy SQLite migrations; reference only, excluded from production PG runtime.
- `src/import/tyre_battery.js`, `src/db/seed.js`, `src/db/migrate.js` — Port `seed.js` to async PG for fresh dev/test setup; make `migrate.js` PG-only in PR 8.
- `scripts/backfill_service_outside_pg.js`, `scripts/reconcile_hydraulic_payments_pg.js` — PostgreSQL maintenance CLIs (committed on baseline).
- 52 legacy one-off SQLite scripts under `scripts/` (`split_database.js`, `sync_all_live_data.js`, `vps_cutover_merge.js`, `import_production_data.js`, `fix_*.js`, `inspect_*.js`, etc.) — Quarantine from runtime and remove runtime `require('../../scripts/sync_all_live_data')` in `src/routes/master_dashboard.js`.

### 1.3 Test-Only Dependencies

- **277 repo test files under `test/`:** `10` PG-only suites, `11` dual PG+SQLite suites, `224` SQLite-only suites, `32` pure unit/invariant suites.
- SQLite-only test suites must not be treated as proof of PostgreSQL compatibility.

### 1.4 Unused / Deprecated / Separate-Stack Code

- `backend/` (43 files), `frontend/`, `docker-compose.yml`, `deploy-merged.sh`, `deploy-merged.ps1` — Separate legacy Prisma/port-4000 stack (`workshop_erp`), distinct from the active Express application (`src/server.js`) and `deploy/docker-compose.postgres.yml`.
- `src/hydraulic/standaloneApp.js`, `src/hydraulic/routes/auth.js`, `src/hydraulic/routes/users.js`, `src/hydraulic/lib/backup.js` — Standalone Hydraulic entry & auth/backup routes bypassed in unified WorkshopOne mode (note: extract `requireRole` helper currently imported by `src/hydraulic/routes/suppliers.js` from `routes/auth.js`).
- `src/routes/access.js` line 100 (`sqliteSecurityAudit()` `501` helper) — Superseded by direct PG branches; replace both with a real async PG security posture service.

---

## 2. File-by-File PostgreSQL Compatibility Report

### 2.1 Core Database Layer (`src/db/`)

| File | Current Behaviour | PG Status | Missing Work / Bugs | Relevant PG Tests | Risk |
|---|---|---|---|---|---|
| `src/db/adapter.js` | Dual SQLite/PG adapter with `?` → `$N` translation and `withTransaction` | Partial (Bugs) | Add `pool.on('error')`, connection/idle/statement timeouts; fix SQL-standard `''` quoting & comment handling in `translatePlaceholders`; add `SAVEPOINT` for nested transactions; respect `options.returning` column name in `run()`; remove SQLite fallback in PR 8 | `db_adapter_postgres.test.js` | **Critical** |
| `src/db/runtime.js` | Singleton `runtimeDb()`, `coreDb()`, `workshopDb(user)`, `closeRuntimeDb()` | Partial (Blocker) | `workshopDb()` rejects any workshop code other than `cw`/`mtr` with HTTP `403`, breaking `GWS`, `CEP3`, and newly created workshops | `db_adapter_postgres.test.js` | **Critical** |
| `src/db/index.js` | Throws on sync `get/all/run/tx` in PG mode; provides no-op `multidb` stub | Shim Only | Retire after all production callers are async PG (PR 8) | `postgres_migrate.test.js` | High |
| `src/db/postgres_migrate.js` | Runs `postgres_schema.sql` + 7 inline patches under `pg_advisory_xact_lock` | Partial (Blocker) | Remove top-level `require('better-sqlite3')`; move to versioned SQL migration files; add triggers & fix `cancelled_by` BOOLEAN bug | `postgres_migrate.test.js` | **Critical** |
| `src/db/postgres_schema.sql` | 475 tables across 5 schemas, 526 FKs, 762 indexes | Incomplete | 0 triggers; 67 tables duplicated across `core` and `cw`/`mtr`; `cw`/`mtr` 3-table asymmetry; `outsourcing_requests.cancelled_by` is `BOOLEAN`; inconsistent Hydraulic `NUMERIC(18,6)` vs `(14,2)` and `TEXT` dates | `postgres_migrate.test.js` | **Critical** |
| `src/db/multidb.js` | SQLite multi-file router, holds, grants, workshop DB provisioning | SQLite-Only | Port `vehicle_holds`, `store_access_grants`, and integrity checks to PG (PR 2/4); retire file in PR 8 | SQLite only | High |
| `src/db/seed.js` | Demo data seeder | SQLite-Only | Port to async PG for fresh dev/test bootstrapping | None PG | Medium |
| `src/db/repos/fluidsRepo.js` | Auto-qualifies tables for `oilRepo` & `fuelRepo` | **Bug (Split-Brain)** | `shared` table set omits `fuel_tanks`, `fuel_issues`, `fuel_requests`, `fuel_prices`, `fuel_tank_dips`, `fuel_tank_transfers`, `settings` → writes to `cw.*` while 10+ repos read `core.*` | `oil_fuel_postgres.test.js` | **Critical** |
| `src/db/repos/hydraulicExtraPostgres.js` | PG repos for credits, controls, ledger, labour bills, reconciliation | **Partial (Placeholders)** | Fakes reconciliation (`variance: 0, unpostedCount: 0`); fakes labour bill `integrity: { valid: true }`; skips AES-256-GCM sealing, GL posting, and workflow state-machine/SoD checks | `hydraulic_labour_bills_pg.test.js` | **Critical** |
| `src/db/repos/hydraulicRepo.js` | PG helpers for jobs, quotations, core users, audit, asset index | Partial | Remove `require('../index')` & `GROUP_CONCAT` SQLite branch in PR 8 | `hydraulic/asset_bridge_pg.test.js` | Medium |
| `src/db/repos/outsourcingCockpitPostgres.js` | PG repo for Outsourcing & Stock Cockpit | Partial (Gaps) | Skips approval SoD, email outbox dispatch, job-card cost posting, `cancelled_by` actor stamp; hardcodes `recent_moves: []` in cockpit | Smoke only | High |
| Other 33 repos under `src/db/repos/` | Async PG implementations across all domains | PG-Ready (Schema Audit) | Align schema qualification (`core.*` vs workshop schema) for `fuel_issues`, `fuel_tanks`, `fleet_bills`, `running_chart_entries`, `settings`; audit silent catches in `hireBillingPostgres.js` & `reportsExtrasPostgres.js` | Partial PG suites | High |

### 2.2 Backend Routes (`src/routes/` — 50 Files)

| Route File | Endpoints | PG Status | Missing Work / Bugs in PG Mode | Relevant PG Tests | Risk |
|---|---|---|---|---|---|
| `auth.js`, `users.js`, `audit_logs.js`, `batteries.js`, `oil.js`, `lubricant_capacities.js`, `aliases.js`, `attendance.js`, `dailywork.js`, `fabrication.js`, `field.js`, `filter_stock.js`, `general_stock.js`, `jobflow.js`, `jobrequests.js`, `mechanics.js`, `notifications.js`, `operations.js`, `projects.js`, `store_locations.js`, `tyre_battery_requests.js`, `vehicle_costing.js`, `vehicle_documents.js`, `dual_auth.js`, `cost_teardown.js`, `fleet_finance.js`, `running_charts.js` | 290+ | **PG-Ready (Notes)** | Remove SQLite branches in PR 8; restore skipped boot/schedulers (`aliases`, `store_locations`, `vehicle_documents`); ensure `dual_auth_requests` exists in all workshop schemas (or canonical `core`); align `core`/`cw` fuel & billing reads | Mixed PG + smoke | Low–Medium |
| `access.js` | 28 | **Partial (Placeholders)** | Security Posture (`GET /security-posture`, `POST /mfa-policy`, `POST /deactivate-users`, `POST /backup-verify`) hardcodes `backup.ok = true`, `dormant = 0`, `checks = []`, skips session revocation & admin guard on deactivate, skips self-lockout guard on MFA policy, fakes `backup-verify` with `SELECT COUNT(*) FROM core.users` | `auth_rbac_postgres.test.js` | **High** |
| `assets.js` | 18 | **Partial (2 × 501)** | `POST /merge-preview` (L243) and `POST /merge` (L249) return `501`; SQLite DDL block at L586 | `assets_batteries_postgres.test.js` | **High** |
| `dashboard.js` | 4 | **Split-Brain** | Reads `core.fuel_*` while `fuelRepo` writes `cw.fuel_*` | Smoke only | **High** |
| `filters.js` | 32 | **Partial (Print Stub)** | `GET /services/:id/print.html` (L2196) returns minimal HTML stub | `service_outside_backfill.test.js` | Medium |
| `fuel.js` | 56 | **2 Crashing + Split-Brain** | `POST /prices/reprice-preview` (L1902) & `POST /prices/reprice-apply` (L1926) call sync `fuelReprice` and crash; `fuelRepo` writes `cw.*` while reporting reads `core.*`; Ceypetco scheduler skipped | `oil_fuel_postgres.test.js`, `working_fleet_fuel_report.test.js` | **Critical** |
| `fuel_tanks.js` | 8 | **Split-Brain** | Writes `cw.fuel_tanks` while other modules read `core.fuel_tanks` | `oil_fuel_postgres.test.js` | **Critical** |
| `hire_billing.js` | 40 | **Split-Brain** | Reads `core.fuel_issues` while `fuelRepo` writes `cw.fuel_issues` | Smoke only | **High** |
| `jobcards.js` | 11+ | **Handover Blocked** | `PATCH /:id` cross-workshop handover returns `409` (L1791); verify `admin_interchange` async parity | `job_cards_postgres.test.js` | **High** |
| `master_dashboard.js` | 7 | **Broken (5/7 SQLite-Only)** | `GET /cutover-status` (L172), `POST /sync-live` (L181), `GET /data-hygiene.xlsx` (L212 — swallows PG errors and exports empty sheets), `GET /backups` (L493), `POST /backups/prune` (L500) | None PG | **High** |
| `meters.js` | 5 | **Crashes for Non-Admins** | Imports sync `src/lib/fuel/scope.js` (L12) → `requireFuelAccess` crashes on `get('SELECT level FROM user_permissions...')` for every non-admin user | Admin smoke missed it | **Critical** |
| `outsourcing.js` | 20 PG | **501 + Auth Gap + Stubs** | `GET /requests/:id/pdf` returns `501` (L97); `POST /requests/:id/approve` (L83) lacks capability check in PG; `preview` returns 1-line stub; `send` skips email outbox; `post-cost` skips job-card cost link | Smoke only | **Critical** |
| `purchasing.js` | 12 | **Auth Scope Gap** | `router.param('id')` (L29–33) skips `mrnRefusal` workshop-isolation check in PG mode | Smoke only | **High** |
| `reports.js` | 75 | **3 Print Stubs** | `GET /job/:id.html` (L446), `GET /job/:id/costsheet.html` (L1207), `GET /cost-teardown/:assetId.html` (L1654) return 1-line HTML stubs; `daily_reports` scheduler skipped | Smoke only | Medium |
| `sap/index.js` + `sap/odata.js` | 13 | **100% SQLite-Only** | Every OData entity set (`Equipments`, `MaintenanceOrders`, `MaterialMaster`, `GoodsMovements`), `/sync/status`, and `/analytics/datasphere-package` crashes on sync DB | None PG | **High** |
| `stock_cockpit.js` | 8 | **2 No-Op Stubs** | `POST /reconcile-negative` (L484) and `POST /sync-oil-cache` (L490) return `{ ok: true, reconciled: 0 / synced: 0 }` without mutating data | Smoke only | **High** |
| `stores.js` + `storesPostgres.js` | 173 vs 128 | **43 Missing Routes (404)** | Print/PDF (14), Stock Counts (11), Disposals (5), Search/Export (2), Category Usage/Merge (2), Supply Routes/Pipeline/Discrepancies/Rebuild/Level/Sync/Vehicle Costs (9) all return HTTP `404` | `stores_postgres.test.js`, `stores_pg_routes.test.js`, `grn_postgres_regressions.test.js`, `storekeeper_e2e_permissions.test.js` | **Critical** |
| `tools.js` | 17 | **1 Crash + 1 Stub** | `GET /scrap-requests/:id/download.pdf` (L1013) crashes on sync `get()`; `print.html` (L996) returns 1-line HTML stub | Smoke only | **High** |
| `tyre_battery.js` | 6 | **1 Print Stub** | `GET /categories/print.html` (L69) returns stripped HTML table without totals/CSS/print toolbar | Smoke only | Low |
| `workshops.js` | 16 | **8/16 MultiDB-Only** | `GET /databases`, `POST /verify`, `GET /grants`, `GET /:id/grants`, `POST /:id/grants`, `PUT /grants/:gid/(approve\|suspend\|revoke)` (L125–189) depend on `multidb.*` | None PG | **High** |

### 2.3 Hydraulic Subsystem (`src/hydraulic/`)

| Component | PG Status | Specific Gaps / Failures | Risk |
|---|---|---|---|
| `db.js` | Fragile Translator | Regex identifier quoting; `Now()` mapped to UTC `NOW()` instead of `Asia/Colombo`; string-interpolated `sql.q`/`sql.n` in routes; SQLite branch still present | **High** |
| `index.js` | Boot Skips | `init()` returns early in PG mode (L153–157), skipping `autoSyncMachineLinks`, `backfillUnlinkedInternalInvoices`, and `startLabourBillScheduler` | **High** |
| `routes/invoices.js` | GL/Audit Skipped + 5 Crash | `finalize` & `cancel` silently skip GL posting/reversal, business audit, and idempotency (`if (connection._db)`); `reclassify`, `authorize-reclassification`, `reclassify/approve`, `reclassify/reject`, `revise` crash on `connection._db` | **Critical** |
| `routes/payments.js` | GL/Audit Skipped | Receive/reallocate/void now run in PG transactions, but GL posting/reversal and business audit are skipped (`if (connection._db)`) | **Critical** |
| `routes/labourBills.js` | Security/GL Gaps | `GET /:id/sealed` skips decryption & access audit; `pay` skips AES-256-GCM sealing & GL posting; `transitionLabourBill` skips state-machine & SoD validation; `integrity` hardcoded `valid: true`; 0 DB immutability triggers in PG | **Critical** |
| `routes/controls.js` | 6/14 Crash | `POST /assets`, `/assets/depreciation/run`, `POST /stock-takes`, `PUT /stock-takes/:id`, `POST /stock-takes/:id/post`, `POST /ledger/close-year` crash on `_db` | **Critical** |
| `routes/credits.js` | 4/7 Crash | `POST /credits/:id/refund`, `/refund/request`, `/refund/approve`, `/refund/execute` crash on `_db` | **Critical** |
| `routes/jobs.js` | 5/12 Crash | `POST /quotations`, `/quotations/:id/convert`, `/jobs/:id/invoiced`, `/jobs/:id/labour`, `/labour/pay` crash on `_db` | **High** |
| `routes/procurement.js` | 3 Crash + 1 Unposted | `GET /purchase-orders/:id` (`proc.matchReport`), `POST /goods-receipts`, `POST /supplier-payments` crash on `_db`; `POST /purchase-bills` PG branch skips GL posting & GRN status update | **Critical** |
| `routes/ledger.js` | 2/14 Crash | `POST /ledger/journals`, `POST /ledger/journals/:id/reverse` crash on `_db` | **Critical** |
| `routes/finance.js` | BOOLEAN 42804 + GL Fails | `POST/PUT /workers` write `0`/`1` into `BOOLEAN` `Workers.Active` (42804 crash); `POST/DELETE /labour` & `/expenses` fail GL posting/reversal (`_db` null) | **Critical** |
| `routes/customers.js` | 1 BOOLEAN 42804 Bug | `DELETE /machines/:id` (L208) writes `Active = 0` into `BOOLEAN` `Machines.Active` | **High** |
| `routes/reconciliation.js` | Faked Results | Delegates to `hydraulicExtraPostgres.js` placeholders returning `ok: true, variance: 0, unpostedCount: 0` | **Critical** |
| `assetBridge.js` | 3/14 Crash | `GET /api/search` (L1926), `POST /api/machines/sync-w1-links` (L1960), `POST /api/workers/sync-from-w1` (L2148) crash on `_db`/sync `w1Db` | **High** |
| 10 `_db` Services & Libs | 100% SQLite `_db` | `services/commands/finalizeInvoice.js`, `controls.js`, `glPosting.js`, `invoiceRevision.js`, `jobs.js`, `labourBills.js`, `ledger.js`, `procurement.js`, `reconciliation.js`, `lib/idempotency.js`, `lib/auditLog.js` | **Critical** |

### 2.4 Sync-Only Business Libraries (`src/lib/`)

Of 132 files in `src/lib/`: **42** are pure/DB-free, **8** are dual sync+async (`asset_merge`, `attendance_excel_import`, `audit`, `intelligence`, `scope`, `service_plan_engine`, `vehicle_documents`, `workshops`), and **82** import sync `src/db/index.js` exclusively:

- **Must convert to async PG (active runtime functionality):** `backup.js`, `backup_status.js`, `security_audit.js`, `daily_reports.js`, `daily_cost.js`, `fuel/reprice.js`, `fuel/ceypetco_sync.js` (scheduler wrapper over `async_ceypetco.js`), `vehicle_documents.js` (reminder scheduler), `asset_merge.js` (`previewMerge`/`executeMerge`), `sap_sync.js`, `sap_analytics.js`, `stock_count.js`, `disposal.js`, `stock_reconcile.js`, `stores_documents.js`, `supply_routes.js`, `chain_pipeline.js`, `pricing_queue.js`, `reorder_rebalance.js`, `outsourcing_pdf.js`, `mail_outbox.js`, `admin_interchange.js`, `context.js` (`storeScopeFor`/`assertStoreAccess`), `store_locations.js`.
- **Superseded by `src/db/repos/*` in PG (retire in PR 8 after verifying zero callers):** remaining 58 sync-only `src/lib/*` files.

---

## 3. Missing Features, HTTP 501s, Placeholders & Skipped Schedulers

### 3.1 Explicit PG Error Guards (`501` / `409` / `400`)

- `POST /api/assets/merge-preview` & `POST /api/assets/merge` → `501` (`src/routes/assets.js:243,249`)
- `GET /api/outsourcing/requests/:id/pdf` → `501` (`src/routes/outsourcing.js:97`)
- `PATCH /api/jobs/:id` workshop handover → `409` (`src/routes/jobcards.js:1791`)
- `POST/PUT /api/workshops/**/grants` → `400 Multi-database not enabled` (`src/routes/workshops.js:153-183`)
- Hydraulic `/invoices/:id/pdf`, `/job-profit/pdf`, `/labour-bills/:id/pdf`, `/labour-bills/summary/pdf` → `501 PDF_UNAVAILABLE` for non-browser API clients when `puppeteer` is not installed (`src/hydraulic/services/pdf.js`)

### 3.2 Missing Stores Routes Returning HTTP 404 in PostgreSQL (43 Endpoints)

- **Print & PDF (14):** MRN, GRN, GRN-Vouchers, MIN, Issues, MTN (`print.html` + `download.pdf`), `awaiting-price/print.html`, `pending/print.html` (+ `awaiting-price/summary`).
- **Stock Counts (11):** `POST /stock/:section/count`, `POST /counts`, `GET /counts/:id`, `PUT /counts/:id/lines/:line`, `POST /counts/:id/lines`, `GET /counts/:id/find`, `POST /counts/:id/submit`, `POST /counts/:id/approve`, `POST /counts/:id/send-back`, `POST /counts/:id/cancel`, `GET /counts/:id/export.xlsx`.
- **Disposals (5):** `POST /disposals`, `GET /disposals/:id`, `PUT /disposals/:id`, `POST /disposals/:id/approve`, `POST /disposals/:id/cancel`.
- **Search, Categories & Inventory Admin (12):** `GET /search`, `GET /search/export.xlsx`, `GET /categories/:id/usage`, `POST /categories/:id/merge`, `PUT /stock/:section/level`, `POST /stock/rebuild`, `GET /pipeline/summary`, `GET /supply-routes`, `GET /discrepancies/:id`, `PATCH /discrepancies/:id`, `POST /stock-items/sync`, `GET /vehicle-costs`.

### 3.3 Placeholders, No-Ops & Minimal HTML Stubs

- `src/db/repos/hydraulicExtraPostgres.js` — Faked reconciliation (`variance: 0`, `unpostedCount: 0`) and hardcoded labour bill `integrity: { valid: true }`.
- `src/routes/access.js` — Faked Security Posture (`backup.ok: true`, `dormant: 0`, `checks: []`) and `POST /backup-verify` (`SELECT COUNT(*) FROM core.users`).
- `src/routes/stock_cockpit.js` — No-op `POST /reconcile-negative` and `POST /sync-oil-cache`.
- `src/routes/master_dashboard.js` — `GET /data-hygiene.xlsx` swallows PG errors and exports blank workbook.
- 7 HTML print stubs: `filters.js:2196`, `outsourcing.js:92`, `reports.js:446,1207,1654`, `tools.js:996`, `tyre_battery.js:69`.

### 3.4 Skipped Background Schedulers & Boot Jobs (7 Total)

1. Scheduled DB backup (`src/server.js:758`)
2. Daily Reports auto-snapshot (`src/server.js:759`)
3. Vehicle Document renewal reminders (`src/server.js:760`)
4. Ceypetco official fuel price sync (`src/server.js:761`)
5. Pending asset alias reconciliation (`src/server.js:768`)
6. Default store location seeding (`src/server.js:35`)
7. Hydraulic Labour Bill auto-generation scheduler + Machine-to-Asset auto-sync (`src/hydraulic/index.js:153`)

---

## 4. Schema, Type & Trigger Parity Report

- **Current PostgreSQL Baseline:** `475` tables (`core`: 123, `cw`: 149, `mtr`: 146, `hydraulic`: 56, `public`: 1), `526` FKs, `762` indexes, **`0` triggers**, `888` `NUMERIC` columns (`248 × NUMERIC(14,2)`, `640 × NUMERIC(18,6)`), `0` `REAL`/`DOUBLE PRECISION` columns, `132` `BOOLEAN` columns.
- **Generator Comment Note:** `scripts/generate-pg-schema.js` header comment says "through 091", while `src/db/multidb.js` applies `092`, `093`, and `094` during generation; however, the generator must be updated and retired into versioned PostgreSQL migrations in PR 2.
- **Confirmed Schema Defects:**
  1. **67 tables duplicated in both `core` and `cw`/`mtr`** — requires canonical single-schema ownership (move company-wide Fuel, Fleet Hire Billing, Outsourcing, Running Charts, Settings to `core`).
  2. **`cw` vs `mtr` 3-table asymmetry** — `dual_auth_requests`, `user_approval_limits`, `user_workshops` missing from `mtr`.
  3. **`outsourcing_requests.cancelled_by` mistyped as `BOOLEAN`** in `core`, `cw`, and `mtr` (must be `BIGINT`).
  4. **Hydraulic PascalCase precision & date inconsistency** — `SubTotal`/`GrandTotal`/`AmountPaid`/`TotalAmount`/`LineTotal` became `NUMERIC(18,6)` while `Rate`/`Amount`/`Total` became `NUMERIC(14,2)`, and `InvoiceDate`/`FinalizedAt`/`PaymentDate`/`EntryDate` remained `TEXT`.
  5. **Migrations `045`–`051` in `index.js` only** — verify all indexes and `site_storekeeper` seed exist in PostgreSQL.
- **Mandatory PL/pgSQL Triggers to Port (PR 2):**
  1. `trg_stock_transactions_no_update`, `trg_stock_transactions_no_delete` (append-only stock ledger immutability).
  2. All 7 Hydraulic Labour Bill triggers: `TRG_LBA_NoUpdate`, `TRG_LBA_NoDelete`, `TRG_LB_NoDelete`, `TRG_LB_ClosedLocked`, `TRG_LBI_InsertLocked`, `TRG_LBI_UpdateLocked`, `TRG_LBI_DeleteLocked`.
  3. `trg_mrn_target_store`, `trg_mrnl_target_store` (`BEFORE INSERT` target store defaulting).
  4. `trg_*_phys_store` / `trg_*_leg_store` (16 triggers) and `trg_*_workshop` / `trg_*_store` (14 triggers) — port as `BEFORE INSERT` triggers or explicit `DEFAULT`/`NOT NULL` constraints.

---

## 5. Migration & Data-Loss Risks

1. **Production Topology Mismatch:** `scripts/migrate-sqlite-to-pg.js` hard-requires `core.db`, `workshops/CW.db`, `workshops/MTR.db`, and `hydraulic.db`, while VPS `workshopone-unified.service` uses monolithic `workshopone_merged.db` (`MULTIDB=0`) and local `data/core.db` has workshops `CW`, `GWS`, `CEP3` sharing `CW.db`. Confirm live production topology before PR 6 rehearsal.
2. **Encryption Keys Must Be Preserved Separately:** `data/mfa.key` (`secretbox.js`), `data/hydraulic_labour_bill.key` (`LABOUR_BILL_SECRET`), and `src/hydraulic/.auth-secret` (standalone only). Back up keys offline and test decryption after restore.
3. **Sri Lanka Timezone (`Asia/Colombo`, UTC+05:30) vs UTC Drift:** `migrate-sqlite-to-pg.js` currently sets `SET LOCAL TIME ZONE 'UTC'` when importing naive local-time strings, and Hydraulic `Now()` maps to UTC `NOW()` unless session timezone / explicit `AT TIME ZONE 'Asia/Colombo'` rules are standardized.
4. **Reconciliation Coverage Gaps:** Expand `migrate-sqlite-to-pg.js` beyond its 6 current metrics to reconcile MRN/GRN/Issue/Return/MTN totals, Fuel issues/transfers, Fleet hire bills/payments, Hydraulic GL debit==credit trial balance & per-account balances, Hydraulic payments/credits/labour bills, hash-chain verification (`audit_ledger` & `LabourBillApprovals`), and uploaded attachment references.
5. **Non-Superuser FK Import & Orphaned Rows:** `SET LOCAL session_replication_role = replica` requires superuser/replication privilege; pre-audit and remediate orphaned `user_id`/`asset_id`/`mrn_id`/`job_id` references on read-only staging copies before cutover.

---

## 6. Recommended Pull-Request Sequence

| PR | Scope | Review Gate |
|---|---|---|
| **PR 1** | Phase 1 Audit Report (`docs/POSTGRES_ONLY_MIGRATION_AUDIT.md`), Baseline Report (`docs/POSTGRES_MIGRATION_BASELINE.md`), and PostgreSQL 16 CI Service (`.github/workflows/ci.yml`) | Neon XHigh + Human Approval |
| **PR 2** | PostgreSQL Adapter Hardening (`adapter.js`, `lifecycle.js`), Dynamic Workshop Tenancy (`runtime.js`), Canonical Schema Ownership (resolve 67-table split-brain), `cancelled_by` fix, Mandatory PL/pgSQL Triggers, remove `better-sqlite3` from `postgres_migrate.js` | Neon XHigh + Human Approval |
| **PR 3** | Core Module Parity Part A — 43 missing `storesPostgres.js` endpoints, `meters.js` non-admin fix, Fuel reprice, Asset Merge, real Security Posture + `secretbox.js` decoupling, Stock Cockpit reconciliation | Helium High → Neon XHigh Review |
| **PR 4** | Core Module Parity Part B — Outsourcing auth/PDF/email/cost-posting, Purchasing scope param, Job Card cross-workshop handover, Workshops grants/verify, Tools scrap PDF, Master Dashboard `data-hygiene.xlsx`, 7 HTML print sheets, SAP OData/analytics PG conversion | Helium High → Neon XHigh Review |
| **PR 5** | Hydraulic Subsystem Full PG Conversion — All 10 `_db` services & routes to async PG transactions, real double-entry GL posting/reversals, real GL-vs-subledger reconciliation, real Labour Bill hash-chain + AES-256-GCM sealing/unsealing, BOOLEAN 42804 fixes, PDF/print exports | Neon XHigh Analysis → Helium High → Neon XHigh Review |
| **PR 6** | Historical Data Migration & Full Financial Reconciliation — Upgrade `scripts/migrate-sqlite-to-pg.js` for live topology, `Asia/Colombo` timestamps, full row/aggregate/GL/hash-chain reconciliation, scratch PG 16 rehearsal | Neon XHigh Design → Helium High → Neon XHigh Review |
| **PR 7** | PostgreSQL Operations — `pg_dump`/`pg_restore` backup/verify/retention/offsite mirror, `/api/health` & Security Posture integration, restore all 7 skipped schedulers with `pg_try_advisory_lock`, update `deploy/update.sh`, systemd verify timer, `doctor.js`, `admin.js` | Helium High → Neon XHigh Review |
| **PR 8** | PostgreSQL-Only Lock-In & SQLite Runtime Removal — Mandatory `DATABASE_URL` fail-fast boot, remove SQLite fallback & `better-sqlite3` from production deps, retire `multidb.js` and sync SQLite branches, isolate one-time importer, rewrite `.env.example` / `README.md` / runbooks | Helium High → Neon XHigh Final Review |

---

## 7. Migration Completion Status (PRs 1–8 Complete)

All nine Phase 1 critical blockers have been resolved on branch `postgres-only-migration`:

| PR | Status | Delivered Changes |
|---|---|---|
| **PR 1** | Complete | Phase 1 Audit (`docs/POSTGRES_ONLY_MIGRATION_AUDIT.md`), Baseline (`docs/POSTGRES_MIGRATION_BASELINE.md`), and PostgreSQL 16 CI service (`.github/workflows/ci.yml`). |
| **PR 2** | Complete | Hardened `src/db/adapter.js` (timeouts, `pool.on('error')`, SQL-standard `?` → `$N`, nested `SAVEPOINT`s), dynamic workshop schema resolution (`src/db/runtime.js` + `ensureWorkshopSchema`), canonical `core` schema ownership, and `001_pr2_parity_types_and_triggers.sql` (`cancelled_by` `BIGINT`, `cw`↔`mtr` parity, append-only `stock_transactions`, all 7 Hydraulic Labour Bill triggers). |
| **PR 3** | Complete | Core Module Parity Part A: all 43 missing `storesPostgres` endpoints, `meters.js` non-admin fix, Fuel async reprice, Asset Merge, real Security Posture + `secretbox.js` decoupling, Stock Cockpit reconciliation. |
| **PR 4** | Complete | Core Module Parity Part B: Outsourcing PG workflow + PDF/email/cost-posting, Purchasing async workshop param isolation, Job Card handover, Workshops PG admin/grants/verify, Tools scrap PDF, Master Dashboard `data-hygiene.xlsx` + backups, 5 HTML print sheets, SAP OData v4 + `002_pr4_sap_sync_queue.sql`. |
| **PR 5** | Complete | Hydraulic Subsystem full async PG conversion across all routes/services, `003_pr5_hydraulic_parity.sql`, real double-entry GL posting/reversals, real GL-vs-subledger reconciliation, SHA-256 hash-chain verification + AES-256-GCM sealing/unsealing, `BOOLEAN` 42804 fixes, Chrome/Edge PDF fallback. |
| **PR 6** | Complete | `004_pr6_schema_gap_parity.sql`, upgraded `scripts/migrate-sqlite-to-pg.js` (multi-workshop + `--auto-split`, `--preflight`, UTC timestamp preservation, `--remediate-orphans`, 30+ reconciliation metrics, Hydraulic GL & hash-chain integrity, sequence verification), `scripts/verify-pg-cutover.js`, `docs/POSTGRES_CUTOVER_RUNBOOK.md`. |
| **PR 7** | Complete | `src/lib/pg_backup.js` (`pg_dump --format=custom`, SHA-256, TOC + scratch rehearsal, tiered retention, mirror), `src/lib/pg_schedulers.js` (`pg_try_advisory_lock` restoring all 7 background jobs), live PG `/api/health`, PG `doctor.js`/`admin.js`/`backup.js`/`restore.js`/`update.sh`/`workshopone-verify.service`. |
| **PR 8** | Complete | PostgreSQL-only lock-in: mandatory `DATABASE_URL` fail-fast config (`src/config.js`, `src/db/adapter.js`, `src/server.js`), SQLite runtime removed from `src/db/*`, `src/hydraulic/db.js`, `src/lib/backup.js`, `src/lib/security_audit.js`, `scripts/*`, `deploy/*`; `better-sqlite3` moved from `dependencies` to `devDependencies` (offline historical importer & test fixtures only); `.env.example`, `README.md`, `docs/BACKUP_RESTORE.md`, and CI updated. |

### Archive Policy for One-Time Importer
- `scripts/migrate-sqlite-to-pg.js` remains isolated as a dev/cutover CLI tool (`better-sqlite3` in `devDependencies` only). Production deployments installed with `npm ci --omit=dev` contain **zero** SQLite runtime packages.
- Legacy SQLite files in `data/` are kept untouched as read-only historical archive until final post-cutover retention sign-off.

---

## 8. PR 9 — Full PostgreSQL 16+ System Conversion & Hardening Audit

Following PRs 1–8, a comprehensive end-to-end audit was executed across all schemas, migrations, repositories, routes, libraries, Hydraulic subsystem modules, scripts, and tests to eliminate every remaining silent PostgreSQL bug and legacy SQLite artifact:

1. **Schema & Constraint Repair (`postgres_schema.sql` + `006_pr9_schema_constraints_and_parity.sql`):**
   - Fixed all 724 `DO $$` `pg_constraint` guards in `src/db/postgres_schema.sql` to scope checks by `AND conrelid = '"<schema>"."<table>"'::regclass`, restoring all 318 previously skipped `UNIQUE` and `FOREIGN KEY` constraints across `cw`, `mtr`, and dynamic workshop schemas.
   - Added `006_pr9_schema_constraints_and_parity.sql` to normalize `workshops.separate` → `workshops_separate`, provision `workshop_annual_budgets`, deduplicate `daily_report_snapshots`, and expose `wo_ensure_workshop_pr9_parity(p_schema)` invoked by `ensureWorkshopSchema()`.
2. **Live PostgreSQL Runtime Bug Fixes:**
   - Fixed canonical `core.*` table qualifications (`core.vehicle_hiring_revenue`, `core.assets`, `core.settings`), `vehicleDocumentsPostgres.getAssetComplianceMap` + Fuel Alert 7, `async_operations.js` dead `require('./issue')` auto-pricing, `batchB2Postgres.js` workshop-scoped `fabrication_categories`, `jobcards.js` `current_project_id`, `hire_billing.js` missing `emitter`, and `reports.js` duplicate `GET /cost/by-project`.
   - Ported `src/lib/admin_interchange.js`, `src/lib/mechanics.js` (`syncJobLabourForMonthAsync`), and `src/lib/running_charts.js` / `running_charts_resolver.js` / `running_charts_sync.js` to native async PostgreSQL 16+.
3. **Complete SQLite Runtime Purge:**
   - Removed all dead SQLite branches across all 51 routes in `src/routes/`, all `src/hydraulic/` routes/services/bridges, and all kept `src/lib/` modules; deleted 55 unreachable SQLite-only library files, 5 unused standalone Hydraulic SQLite files, 4 legacy SQLite schema files, `src/migrate/` (84 files), `src/db/migrations/unique_part_numbers.js`, `scripts/generate-pg-schema.js`, 63 obsolete SQLite scripts, and `deploy/vps-cutover.sh`.
   - Removed `translateDialect()` from `src/db/adapter.js` (zero SQLite dialect translation required at runtime).
   - Preserved `scripts/migrate-sqlite-to-pg.js` (with `pgType` inlined), `scripts/verify-pg-cutover.js`, `scripts/split_database.js`, `deploy/pg-cutover.sh`, fail-fast shims (`src/db/index.js`, `src/db/multidb.js`), and `better-sqlite3` strictly in `devDependencies`.
4. **Test Suite & CI Overhaul:**
   - Removed 237 obsolete SQLite-only `.test.js` files and the retired `test/hydraulic/helpers/appHarness.js`, leaving 48 clean PostgreSQL and pure-unit test suites (plus `test/helpers/open_job.js` and `test/hydraulic/helpers/legacy_migrate/`).
   - Added `test/pr9_full_pg_conversion_audit.test.js` (offline static zero-SQLite invariants + live PostgreSQL 16+ migration 006 / constraint / runtime regression checks), updated `test/postgres_migrate.test.js`, `test/db_adapter_postgres.test.js`, `test/pr8_postgres_only_lockin.test.js`, `test/storekeeper_e2e_permissions.test.js`, and `test/site_costing_stage3_ui.test.js`.
   - Standardized `package.json` (`test`, `test:unit`, `test:pg`) and `.github/workflows/ci.yml` around the consolidated PostgreSQL 16+ and unit suites.
