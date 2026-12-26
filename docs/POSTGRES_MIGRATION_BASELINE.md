# WorkshopOne — PostgreSQL-Only Migration Baseline Report

**Date:** 2026-12-23  
**Migration Branch:** `postgres-only-migration`  
**Protected Baseline Tag:** `pre-postgres-only-migration-20261223` (`872ba81`)  
**Companion Audit Document:** `docs/POSTGRES_ONLY_MIGRATION_AUDIT.md`

This report establishes the verified pre-migration baseline before any PostgreSQL-only architectural changes begin (PR 2 onward). All pre-existing test failures are recorded here so every subsequent PR strictly separates pre-existing baseline failures from newly introduced regressions.

---

## 1. Phase 0 Safety & Protection Artifacts

### 1.1 Protected Git Baseline

Three verified pre-existing local WIP changesets were validated (`19/19` targeted tests passed, `npm run typecheck` passed, `hydraulic-frontend` `tsc --noEmit` passed, secret scan clean) and committed cleanly on `main` before creating the migration tag and branch:

| Commit | Summary | Scope |
|---|---|---|
| `ad2475d` | `fix(hydraulic): harden PostgreSQL payments, labour bills, and SQL alias translation` | 13 files |
| `0e9af10` | `feat(filters): add service outside-estimate PG suggestions and backfill script` | 6 files |
| `872ba81` | `feat(fuel): add Working Fleet fuel report (SQLite + PostgreSQL + exports)` | 11 files |

- **Annotated Tag:** `pre-postgres-only-migration-20261223` at `872ba81`
- **Working Branch:** `postgres-only-migration` branched from `872ba81`
- **Remote Push Status:** Local only (not pushed; awaiting human review/approval).

### 1.2 Verified Pre-Migration Database Backup

- **Backup Command:** `node scripts/backup.js` (exit `0`)
- **Backup Bundle:** `backups/workshopone-2026-12-23T06-37-00-938Z` (gitignored, preserved locally)
- **Verification Command:** `node scripts/restore.js --verify --latest` (exit `0`, MultiDB bundle verified):
  - `core.db`: `111` tables, `25` users, `1,409` assets, integrity `OK`
  - `workshops/CW.db`: `137` tables, `3,572` job cards, integrity `OK`
  - `workshops/CEP3.db`: `137` tables, `3,572` job cards, integrity `OK` (fallback copy of `CW.db` in MultiDB)
  - `workshops/GWS.db`: `137` tables, `3,572` job cards, integrity `OK` (fallback copy of `CW.db` in MultiDB)

### 1.3 Encryption Key Inventory (Existence Verified Only — Never Committed)

| Key File (Gitignored) | Size | Purpose | Cutover Requirement |
|---|---|---|---|
| `data/mfa.key` | 65 bytes | AES-256-GCM key for TOTP MFA secrets (`src/lib/secretbox.js`) | Back up offline; decouple discovery from `DB_PATH` before removing SQLite |
| `data/hydraulic_labour_bill.key` | 64 bytes | AES-256-GCM sealing key for Hydraulic Labour Bills (`LABOUR_BILL_SECRET`) | Back up offline; preserve across PostgreSQL cutover |
| `src/hydraulic/.auth-secret` | 96 bytes | Standalone Hydraulic HMAC auth secret (unused in unified WorkshopOne mode) | Back up offline if standalone mode is ever needed |

---

## 2. Local Verification Environment

- **OS:** Windows (PowerShell 5.1)
- **Node.js:** `v24.14.0`
- **Local PostgreSQL 16 / Docker Status:** Not available on the local workstation (`psql`, `pg_dump`, `pg_restore`, and `docker` are not on `PATH`; `127.0.0.1:5432` is closed).
- **CI Execution:** PR 1 adds the `postgres-16` job (`postgres:16.4-alpine` service container) to `.github/workflows/ci.yml` so all live PostgreSQL 16 migration and integration suites execute automatically on every push and pull request.
- **Note on untracked local reference directories:** Running bare `node --test` locally picks up untracked directories outside git (such as `9632-Fuel-Merged/test/`). Baseline test execution below was explicitly scoped to the `277` tracked test files under `test/**/*.test.js`.

---

## 3. Baseline Check Results (Executed on `postgres-only-migration` @ `872ba81`)

### 3.1 Summary Table

| Check | Command / Scope | Executed? | Result | Notes |
|---|---|---|---|---|
| Root TypeScript Typecheck | `npm run typecheck` | Yes | **PASS** (`0` errors) | Clean baseline |
| Hydraulic Frontend Typecheck | `hydraulic-frontend`: `npx tsc --noEmit` | Yes | **PASS** (`0` errors) | Clean baseline |
| Pre-Migration WIP Targeted Tests | `4` test files (`hydraulic_labour_bills_pg`, `hydraulic_payments`, `working_fleet_fuel_report`, `service_outside_backfill`) | Yes | **19 pass / 0 fail** | Clean baseline |
| PostgreSQL Unit & Mock Suites (no live PG required) | `7` test files (`attendance_day_pg`, `grn_postgres_regressions`, `hydraulic/asset_bridge_pg`, `hydraulic_labour_bills_pg`, `sqlite_to_pg_reconcile`, `stores_pg_routes`, `storekeeper_e2e_permissions`) | Yes | **27 pass / 0 fail / 1 skipped** | `1` skipped is live `DATABASE_URL` test #5 in `storekeeper_e2e_permissions.test.js` |
| CI Core Invariants | `5` test files (`capabilities`, `csp_enforced`, `public_js_syntax`, `phase5c_frontend_modularization`, `w0_groundwork`) | Yes | **35 pass / 4 fail** | All `4` failures are pre-existing (listed below) |
| Full Tracked Repo Test Suite | All `277` `test/**/*.test.js` files (`--test-reporter=tap`, duration `380.5s`) | Yes | **1,935 pass / 93 fail / 13 skipped** (`2,041` total) | `93` pre-existing failures across `36` files; `12` skipped live PG + `1` skipped Windows `SIGTERM` |
| Live PostgreSQL 16 Integration Suite | `18` PG test files in CI `postgres-16` job | **Not executed locally** | Pending CI / PG 16 instance | Wired into `.github/workflows/ci.yml` in PR 1; no local PG 16 server available |

---

## 4. Skipped Tests in Local Baseline (`13` Total)

Twelve live PostgreSQL 16 integration tests skipped because `DATABASE_URL` is unset locally, plus one Windows platform skip:

1. `test/assets_batteries_postgres.test.js` — `PostgreSQL assets/aliases/batteries integration` (`DATABASE_URL` unset)
2. `test/auth_rbac_postgres.test.js` — `PostgreSQL auth/RBAC integration` (`DATABASE_URL` unset)
3. `test/dailywork_postgres.test.js` — `PostgreSQL Daily Work create response shape...` (`DATABASE_URL` unset)
4. `test/db_adapter_postgres.test.js` — `PostgreSQL adapter supports schemas, dialect helpers...` (`DATABASE_URL` unset)
5. `test/full_server_postgres.test.js` — `Full Express server boots and serves all core modules on PostgreSQL 16` (`DATABASE_URL` unset)
6. `test/job_cards_postgres.test.js` — `PostgreSQL Job Cards integration` (`DATABASE_URL` unset)
7. `test/jobflow_requests_postgres.test.js` — `PostgreSQL job flow steps...` (`DATABASE_URL` unset)
8. `test/oil_fuel_postgres.test.js` — `PostgreSQL 16 Oil and Fuel integration` (`DATABASE_URL` unset)
9. `test/postgres_all_routes_smoke.test.js` — `Full-app PostgreSQL GET route crawler returns zero HTTP 500s` (`DATABASE_URL` unset)
10. `test/postgres_migrate.test.js` — `live PostgreSQL migration is idempotent when DATABASE_URL is supplied` (`DATABASE_URL` unset)
11. `test/storekeeper_e2e_permissions.test.js` — `5. Live PostgreSQL read-only authRepo store context verification` (`DATABASE_URL` unset)
12. `test/stores_postgres.test.js` — `PostgreSQL 16 Stores integration` (`DATABASE_URL` unset)
13. `test/lifecycle.test.js` — `a stop signal is logged with its reason...` (`Windows cannot deliver SIGTERM to a handler from here`)

All 12 PostgreSQL tests above (plus the 6 PG unit/mock suites) are now configured to execute in GitHub Actions under the `postgres-16` job in `.github/workflows/ci.yml`.

---

## 5. Pre-Existing Failing Tests Inventory (`93` Failures Across `36` Files)

All failures below exist at baseline tag `pre-postgres-only-migration-20261223` (`872ba81`) prior to any migration edits.

### 5.1 CI Core Invariant Pre-Existing Failures (`4`)

| Test File | Failure Reason |
|---|---|
| `test/capabilities.test.js` | `unknown permission "attendance.edit"` |
| `test/csp_enforced.test.js` | Inline `<script>` / `onclick="window.print()"` in 12 files (`public/app-shell.html`, `public/modules/part_number_master.js`, `reportsExtrasPostgres.js`, `singleVehicleAnnualReportPostgres.js`, `working_fleet_report_export.js`, `vehicle_annual_report_export.js`, `workshop_budget_export.js`, `year_end_report_export.js`, `reports.js`, `stores.js`) |
| `test/phase5c_frontend_modularization.test.js` | `Expected public/app.js < 24,000 lines, got 28973` |
| `test/w0_groundwork.test.js` | `STOCK_MAPPING_REQUIRED` returned on late stores issue without catalog mapping |

### 5.2 Complete Breakdown of All `36` Pre-Existing Failing Test Files

| Test File | Failing Cases | Dominant Pre-Existing Cause |
|---|---:|---|
| `test/issue_job.test.js` | 16 | Strict `STOCK_MAPPING_REQUIRED` / issue workflow contract change |
| `test/stage4a_attendance.test.js` | 10 | Attendance day response shape drift (`reading 'map'` / `'find'`) |
| `test/stores_p3_rule.test.js` | 7 | Stock count / shelf-enforcement contract drift |
| `test/hydraulic_labour_bills_summary_pdf.test.js` | 6 | Seeded synced labour bill count expectation (`Should include all 6 synced labour bills`) |
| `test/w1_attendance.test.js` | 6 | Attendance day / sign-off contract drift |
| `test/w2_partial_close.test.js` | 4 | Partial-close / strict stock mapping contract drift |
| `test/access_person_by_person.test.js` | 3 | Canonical section count (`29` sections) drifted as new sections were added |
| `test/fab_step4_stores_issuing.test.js` | 3 | Strict stock mapping / issue reversal contract |
| `test/fuel_site_rbac_and_pump_operator.test.js` | 2 | Pump operator sidebar / meters check expectations |
| `test/fuel_tank_transfers.test.js` | 2 | Required MRN PDF/Image attachment on tank transfer submission |
| `test/fuel_unified_api.test.js` | 2 | Required MRN PDF/Image attachment on tank transfer submission & physical dips |
| `test/lubricant_identity.test.js` | 2 | Stores item search fallback for uncatalogued lubricant / alias |
| `test/mrn_request.test.js` | 2 | Item search contract change |
| `test/navigation_system.test.js` | 2 | `NAV` domain group mapping & `isAttendanceAllowed is not defined` |
| `test/oil_issue_retired.test.js` | 2 | Oil drum issue via Stores stock movement contract |
| `test/stage4b_stores.test.js` | 2 | Workshop store issuing / visibility contract |
| `test/stage6_field.test.js` | 2 | Field parts return / shelf balance contract |
| `test/w3_reports.test.js` | 2 | Attendance daily report / dashboard tally contract |
| `test/access_people.test.js` | 1 | People access breakdown contract |
| `test/capabilities.test.js` | 1 | `unknown permission "attendance.edit"` |
| `test/categories.test.js` | 1 | Issue sub-category recording (`STOCK_MAPPING_REQUIRED`) |
| `test/chain_delivery_step4b.test.js` | 1 | Idempotency guard test |
| `test/csp_enforced.test.js` | 1 | Inline print handlers / `<script>` violations |
| `test/fuel_timeline_and_allocation.test.js` | 1 | `AUTO_FUEL` allocation hook expectation |
| `test/hired_vehicles_migration_070.test.js` | 1 | `D4D-01 must appear in billedDirect` |
| `test/hydraulic_warranty_repairs.test.js` | 1 | Seeded stocked inventory item with positive Cost expectation |
| `test/phase5c_frontend_modularization.test.js` | 1 | `public/app.js` line budget (`28,973` vs `< 24,000`) |
| `test/prepare_other_sites_drafts_075.test.js` | 1 | Migration 075 draft bill replacement expectation |
| `test/r3_step4_project_scope_and_ownstore.test.js` | 1 | CEP-03 project store dashboard scope |
| `test/site_costing_stage3_ui.test.js` | 1 | Cache-bust version mismatch (`app.js must use ?v=26`) |
| `test/site_isolation_step2.test.js` | 1 | Site oil ledger isolation |
| `test/site_isolation_step2c.test.js` | 1 | Item list own-store balance (`reading 'balance'`) |
| `test/site_pump_console_ui.test.js` | 1 | `navigation.js` `isPumpOnly` sidebar links |
| `test/stage_d_security_release.test.js` | 1 | `public/app.js` line budget (`28,973` vs `< 24,000`) |
| `test/vps_cutover_merge.test.js` | 1 | Windows CRLF checkout vs Linux LF check on deploy artifacts |
| `test/w0_groundwork.test.js` | 1 | `STOCK_MAPPING_REQUIRED` on late stores issue |

---

## 6. PR 1 Deliverables Checklist

- [x] Protected pre-migration baseline tagged (`pre-postgres-only-migration-20261223`) and backup verified (`backups/workshopone-2026-12-23T06-37-00-938Z`)
- [x] Dedicated branch `postgres-only-migration` created
- [x] Full Phase 1 Audit checked in (`docs/POSTGRES_ONLY_MIGRATION_AUDIT.md`)
- [x] Baseline Test & Protection Report checked in (`docs/POSTGRES_MIGRATION_BASELINE.md`)
- [x] PostgreSQL 16 CI service (`postgres:16.4-alpine`) and PG test job added to `.github/workflows/ci.yml`
- [x] Zero SQLite runtime code modified or removed in PR 1
- [x] Zero credentials, encryption keys, or production data committed
