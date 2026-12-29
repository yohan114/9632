'use strict';

/**
 * PR 0C Regression Suite — Costing Accuracy, Cartesian Fan-Out, Report Reconciliation & Workshop Isolation
 *
 * Covers:
 *  - Static & unit contract checks (always run in `npm run test:unit`, zero DB required)
 *  - Live PostgreSQL 16 integration tests (run when DATABASE_URL is set):
 *    1. Zero Cartesian `job_costs` fan-out (`fleetCostCorePostgres`) + single-row snapshot replace &
 *       CLOSED job snapshot synchronization (`src/lib/costing.js`)
 *    2. `dailyWorkLabourPostgres.refreshJobCardsTotalsPg`: preserves posted CCOM `external_cost`
 *       and never double-counts external `job_parts` or `job_daily_work.external_value`
 *    3. Zero `issues + job_parts` double-counting & `service_oils.price` line-total accuracy
 *       (`batchB2Postgres.vehicleCostingSingleVehicle` & `siteSummaryPostgres.preloadMonthlyBundlePg`)
 *    4. `monthlyCostReportPostgres`: pending fabrication MRN-linked `issues` + `job_parts` dedup,
 *       section `general`/`external` sums, and Sheet 11 Row 16 Excel formula including mechanic wages
 *    5. `yearEndReportPostgres`, `workshopBudgetPostgres`, and `reportsExtrasPostgres.teardownAssetPg`:
 *       non-zero `repair_general`, `repair_external`, `service_sundry`, `service_external`;
 *       `ye.filters.service_cost` mapping & no `directFilters` double-subtraction;
 *       real `hydraulic."Invoices"` verified/pending columns
 *    6. Cross-workshop job ID isolation (`costing.js`, `GET /api/jobcards/:id`, `job_handover_pg.js`)
 *       when `cw` and `mtr` share the exact same numeric `job_cards.id`
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const ROOT = path.join(__dirname, '..');

function r2(v) {
  return Math.round((Number(v) || 0) * 100) / 100;
}

// ===========================================================================
// 1. STATIC & UNIT CONTRACT CHECKS (Always run, no DB required)
// ===========================================================================

test('PR 0C static guards: deduplicated job_costs, line-total oils, budget buckets & hydraulic columns', () => {
  const fleetCore = fs.readFileSync(path.join(ROOT, 'src/db/repos/fleetCostCorePostgres.js'), 'utf8');
  assert.doesNotMatch(
    fleetCore,
    /LEFT\s+JOIN\s+\$\{s\}\.job_costs\s+jc\s+ON\s+jc\.job_id\s*=\s*j\.id/i,
    'fleetCostCorePostgres must deduplicate job_costs joins via DISTINCT ON (job_id)'
  );
  const distinctMatches = fleetCore.match(/SELECT\s+DISTINCT\s+ON\s*\(\s*job_id\s*\)/gi) || [];
  assert.ok(distinctMatches.length >= 2, 'Expected both job_costs joins in fleetCostCorePostgres to use DISTINCT ON (job_id)');

  const siteSummary = fs.readFileSync(path.join(ROOT, 'src/db/repos/siteSummaryPostgres.js'), 'utf8');
  assert.doesNotMatch(
    siteSummary,
    /COALESCE\(so\.qty[^)]*\)\s*\*\s*COALESCE\(so\.price/i,
    'siteSummaryPostgres must sum service_oils.price directly (already line total), never qty * price'
  );

  const budgetPg = fs.readFileSync(path.join(ROOT, 'src/db/repos/workshopBudgetPostgres.js'), 'utf8');
  assert.doesNotMatch(
    budgetPg,
    /general_direct_total\s*-\s*directFilters/,
    'workshopBudgetPostgres must not double-subtract directFilters from general_direct_total'
  );
  assert.match(budgetPg, /ye\.filters\.service_cost/, 'workshopBudgetPostgres must read ye.filters.service_cost');

  const repExtras = fs.readFileSync(path.join(ROOT, 'src/db/repos/reportsExtrasPostgres.js'), 'utf8');
  assert.doesNotMatch(repExtras, /"ReconStatus"/, 'reportsExtrasPostgres must not query non-existent "ReconStatus"');
  assert.doesNotMatch(repExtras, /"TotalAmount"/, 'reportsExtrasPostgres must not query non-existent "TotalAmount"');
  assert.doesNotMatch(repExtras, /"IsVoid"/, 'reportsExtrasPostgres must not query non-existent "IsVoid"');

  const dwLabour = fs.readFileSync(path.join(ROOT, 'src/db/repos/dailyWorkLabourPostgres.js'), 'utf8');
  const refreshFn = dwLabour.slice(dwLabour.indexOf('async function refreshJobCardsTotalsPg'), dwLabour.indexOf('async function syncJobLabourForMonthPg'));
  assert.match(refreshFn, /outsourcing_cost_links/, 'refreshJobCardsTotalsPg must preserve posted CCOM external_cost');
  assert.doesNotMatch(refreshFn, /job_parts/, 'refreshJobCardsTotalsPg must not re-add job_parts into external_cost');
  assert.doesNotMatch(refreshFn, /external_value/, 'refreshJobCardsTotalsPg must not overwrite external_cost from job_daily_work.external_value');
});

test('PR 0C unit: executeCrossSchemaHandoverPg scopes outsourcing_requests & vehicle_holds by source workshop_id', async () => {
  const { executeCrossSchemaHandoverPg } = require('../src/lib/job_handover_pg');

  const runHandoverFor = async (srcSchema, oldWsId, dstSchema, newWsId) => {
    const calls = [];
    const repo = {
      async all(sql) {
        if (/information_schema\.columns/i.test(sql)) {
          return [{ column_name: 'id' }, { column_name: 'job_no' }, { column_name: 'workshop_id' }];
        }
        return [];
      },
      async get(sql, ...params) {
        if (/INSERT INTO/i.test(sql)) {
          return { id: 999, job_no: 'JOB-NEW', workshop_id: newWsId };
        }
        return null;
      },
      async run(sql, ...params) {
        calls.push({ sql, params });
        return { changes: 1 };
      },
    };
    const res = await executeCrossSchemaHandoverPg(
      repo,
      { id: 55, job_no: 'JOB-OLD', workshop_id: oldWsId },
      { srcSchema, dstSchema, newWorkshopId: newWsId, handoverReason: 'unit test' },
      {},
      { id: 7 }
    );
    return { res, calls };
  };

  // cw -> mtr: outsourcing_requests allows legacy NULL workshop_id on cw; vehicle_holds strictly scoped by oldWsId
  const cwRun = await runHandoverFor('cw', 1, 'mtr', 2);
  assert.equal(cwRun.res.newJobId, 999);
  const cwOs = cwRun.calls.find((c) => /UPDATE core\.outsourcing_requests/i.test(c.sql));
  const cwVh = cwRun.calls.find((c) => /UPDATE core\.vehicle_holds/i.test(c.sql));
  assert.ok(cwOs, 'Expected UPDATE core.outsourcing_requests');
  assert.match(cwOs.sql, /repair_job_id = \? AND \(workshop_id = \? OR workshop_id IS NULL\)/i);
  assert.deepEqual(cwOs.params, [999, 2, 55, 1]);
  assert.ok(cwVh, 'Expected UPDATE core.vehicle_holds');
  assert.match(cwVh.sql, /WHERE job_id = \? AND workshop_id = \?/i);
  assert.deepEqual(cwVh.params, [2, 999, 55, 1]);

  // mtr -> cw: strictly workshop_id = ? (never touches NULL or cw rows)
  const mtrRun = await runHandoverFor('mtr', 2, 'cw', 1);
  const mtrOs = mtrRun.calls.find((c) => /UPDATE core\.outsourcing_requests/i.test(c.sql));
  const mtrVh = mtrRun.calls.find((c) => /UPDATE core\.vehicle_holds/i.test(c.sql));
  assert.ok(mtrOs, 'Expected UPDATE core.outsourcing_requests on mtr -> cw');
  assert.match(mtrOs.sql, /WHERE repair_job_id = \? AND workshop_id = \?$/i);
  assert.deepEqual(mtrOs.params, [999, 1, 55, 2]);
  assert.ok(mtrVh, 'Expected UPDATE core.vehicle_holds on mtr -> cw');
  assert.deepEqual(mtrVh.params, [1, 999, 55, 2]);
});

// ===========================================================================
// 2. LIVE POSTGRESQL 16 INTEGRATION SUITE (Runs when DATABASE_URL is set)
// ===========================================================================

test('PR 0C PostgreSQL integration: zero fan-out, no double-counts, report reconciliation & workshop isolation', {
  skip: process.env.DATABASE_URL ? false : 'Set DATABASE_URL to isolated PostgreSQL 16 test DB',
}, async (t) => {
  const express = require('express');
  const { runtimeDb, coreDb, workshopDb, closeRuntimeDb } = require('../src/db/runtime');
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const { errorHandler } = require('../src/lib/http');
  const costing = require('../src/lib/costing');
  const jobCardsRepo = require('../src/db/repos/jobCardsRepo');
  const fleetCostCore = require('../src/db/repos/fleetCostCorePostgres');
  const dailyWorkLabour = require('../src/db/repos/dailyWorkLabourPostgres');
  const batchB2 = require('../src/db/repos/batchB2Postgres');
  const siteSummary = require('../src/db/repos/siteSummaryPostgres');
  const monthlyCostReport = require('../src/db/repos/monthlyCostReportPostgres');
  const reportsExtras = require('../src/db/repos/reportsExtrasPostgres');
  const { executeCrossSchemaHandoverPg } = require('../src/lib/job_handover_pg');

  const db = runtimeDb();
  await migratePostgres(db);
  const core = coreDb();
  const cw = db.withSchema('cw');
  const mtr = db.withSchema('mtr');

  const tag = `PR0C_${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`;

  // Resolve seeded CW and MTR workshops
  let cwWs = await core.get(`SELECT id, code, name FROM core.workshops WHERE LOWER(code) = 'cw' LIMIT 1`);
  if (!cwWs) {
    const ins = await core.run(
      `INSERT INTO core.workshops (code, name, active) VALUES ('CW', 'Central Workshop', TRUE)`,
      [],
      { returning: 'id' }
    );
    cwWs = { id: Number(ins.lastInsertRowid), code: 'CW', name: 'Central Workshop' };
  }
  let mtrWs = await core.get(`SELECT id, code, name FROM core.workshops WHERE LOWER(code) = 'mtr' LIMIT 1`);
  if (!mtrWs) {
    const ins = await core.run(
      `INSERT INTO core.workshops (code, name, active) VALUES ('MTR', 'Matara Workshop', TRUE)`,
      [],
      { returning: 'id' }
    );
    mtrWs = { id: Number(ins.lastInsertRowid), code: 'MTR', name: 'Matara Workshop' };
  }
  const cwWsId = Number(cwWs.id);
  const mtrWsId = Number(mtrWs.id);

  // Pick or insert a test admin user for FK references (created_by)
  let adminUserRow = await core.get(`SELECT id, username, full_name, workshop_id FROM core.users ORDER BY id ASC LIMIT 1`);
  let createdUserId = null;
  if (!adminUserRow) {
    const ins = await core.run(
      `INSERT INTO core.users (username, password_hash, full_name, active, workshop_id)
       VALUES (?, 'hash', 'PR0C Admin', TRUE, ?)`,
      [`pr0c_admin_${tag.toLowerCase()}`, cwWsId],
      { returning: 'id' }
    );
    createdUserId = Number(ins.lastInsertRowid);
    adminUserRow = { id: createdUserId, username: `pr0c_admin_${tag.toLowerCase()}`, full_name: 'PR0C Admin', workshop_id: cwWsId };
  }
  const adminUser = {
    id: Number(adminUserRow.id),
    username: adminUserRow.username,
    full_name: adminUserRow.full_name || 'PR0C Admin',
    role: 'admin',
    workshop_id: cwWsId,
    activeWorkshopId: cwWsId,
    store_id: cwWsId,
    capabilities: ['*'],
  };
  const mtrAdminUser = {
    ...adminUser,
    workshop_id: mtrWsId,
    activeWorkshopId: mtrWsId,
    store_id: mtrWsId,
  };
  const cwRepo = await jobCardsRepo.forUser(adminUser);
  const mtrRepo = await jobCardsRepo.forUser(mtrAdminUser);

  // Track created IDs for clean teardown
  const created = {
    assets: [],
    cwJobs: [],
    mtrJobs: [],
    cwMrns: [],
    cwMrnLines: [],
    cwGrns: [],
    cwIssues: [],
    cwServiceJobs: [],
    cwMonthlyInputs: [],
    outsrcRequests: [],
    outsrcVendors: [],
    hydMachines: [],
    hydInvoices: [],
  };

  let server;
  t.after(async () => {
    try {
      if (server) await new Promise((resolve) => server.close(resolve));
      for (const invId of created.hydInvoices) {
        await core.run(`DELETE FROM hydraulic."Invoices" WHERE "InvoiceID" = ?`, [invId]).catch(() => {});
      }
      for (const mId of created.hydMachines) {
        await core.run(`DELETE FROM hydraulic."Machines" WHERE "MachineID" = ?`, [mId]).catch(() => {});
      }
      for (const reqId of created.outsrcRequests) {
        await core.run(`DELETE FROM core.outsourcing_cost_links WHERE request_id = ?`, [reqId]).catch(() => {});
        await core.run(`DELETE FROM core.outsourcing_requests WHERE id = ?`, [reqId]).catch(() => {});
      }
      for (const vId of created.outsrcVendors) {
        await core.run(`DELETE FROM core.outsourcing_vendors WHERE id = ?`, [vId]).catch(() => {});
      }
      for (const id of created.cwMonthlyInputs) {
        await cw.run(`DELETE FROM cw.monthly_report_inputs WHERE id = ?`, [id]).catch(() => {});
      }
      for (const sjId of created.cwServiceJobs) {
        await cw.run(`DELETE FROM cw.service_oils WHERE service_id = ?`, [sjId]).catch(() => {});
        await cw.run(`DELETE FROM cw.service_filters WHERE service_id = ?`, [sjId]).catch(() => {});
        await cw.run(`DELETE FROM cw.service_jobs WHERE id = ?`, [sjId]).catch(() => {});
      }
      for (const issId of created.cwIssues) {
        await cw.run(`DELETE FROM cw.issues WHERE id = ?`, [issId]).catch(() => {});
      }
      for (const gId of created.cwGrns) {
        await cw.run(`DELETE FROM cw.grn WHERE id = ?`, [gId]).catch(() => {});
      }
      for (const mlId of created.cwMrnLines) {
        await cw.run(`DELETE FROM cw.mrn_lines WHERE id = ?`, [mlId]).catch(() => {});
      }
      for (const mId of created.cwMrns) {
        await cw.run(`DELETE FROM cw.mrn WHERE id = ?`, [mId]).catch(() => {});
      }
      for (const jId of created.cwJobs) {
        await cw.run(`DELETE FROM cw.job_costs WHERE job_id = ?`, [jId]).catch(() => {});
        await cw.run(`DELETE FROM cw.job_parts WHERE job_id = ?`, [jId]).catch(() => {});
        await cw.run(`DELETE FROM cw.job_labour WHERE job_id = ?`, [jId]).catch(() => {});
        await cw.run(`DELETE FROM cw.job_daily_work WHERE job_id = ?`, [jId]).catch(() => {});
        await cw.run(`DELETE FROM cw.job_workshop_moves WHERE job_id = ?`, [jId]).catch(() => {});
        await cw.run(`DELETE FROM cw.job_cards WHERE id = ?`, [jId]).catch(() => {});
      }
      for (const jId of created.mtrJobs) {
        await mtr.run(`DELETE FROM mtr.job_costs WHERE job_id = ?`, [jId]).catch(() => {});
        await mtr.run(`DELETE FROM mtr.job_parts WHERE job_id = ?`, [jId]).catch(() => {});
        await mtr.run(`DELETE FROM mtr.job_labour WHERE job_id = ?`, [jId]).catch(() => {});
        await mtr.run(`DELETE FROM mtr.job_daily_work WHERE job_id = ?`, [jId]).catch(() => {});
        await mtr.run(`DELETE FROM mtr.job_workshop_moves WHERE job_id = ?`, [jId]).catch(() => {});
        await mtr.run(`DELETE FROM mtr.job_cards WHERE id = ?`, [jId]).catch(() => {});
      }
      await cw.run(`DELETE FROM cw.labour_rates WHERE mechanic LIKE ?`, [`%${tag}%`]).catch(() => {});
      for (const aId of created.assets) {
        await core.run(`DELETE FROM core.vehicle_holds WHERE asset_id = ?`, [aId]).catch(() => {});
        await core.run(`DELETE FROM core.assets WHERE id = ?`, [aId]).catch(() => {});
      }
      if (createdUserId) {
        await core.run(`DELETE FROM core.users WHERE id = ?`, [createdUserId]).catch(() => {});
      }
    } finally {
      await closeRuntimeDb();
    }
  });

  async function makeAsset(suffix, extra = {}) {
    const code = `${tag}-${suffix}`;
    const res = await core.run(
      `INSERT INTO core.assets (code, code_norm, registration, ec_code, type, category, status, fleet_role)
       VALUES (?, LOWER(?), ?, ?, ?, ?, 'active', 'HIRING_FLEET')`,
      [code, code, code, code, extra.type || 'Excavator', extra.category || 'Excavator'],
      { returning: 'id' }
    );
    const id = Number(res.lastInsertRowid);
    created.assets.push(id);
    return id;
  }

  async function ensureVendor() {
    const existing = await core.get(`SELECT id FROM core.outsourcing_vendors ORDER BY id ASC LIMIT 1`).catch(() => null);
    if (existing && existing.id) return Number(existing.id);
    const ins = await core.run(
      `INSERT INTO core.outsourcing_vendors (code, name, active) VALUES (?, ?, TRUE)`,
      [`V-${tag}`, `${tag} Vendor`],
      { returning: 'id' }
    );
    const id = Number(ins.lastInsertRowid);
    created.outsrcVendors.push(id);
    return id;
  }

  const vendorId = await ensureVendor();

  // -------------------------------------------------------------------------
  // 1. ZERO CARTESIAN job_costs FAN-OUT + CLOSED SNAPSHOT SYNCHRONIZATION
  // -------------------------------------------------------------------------
  await t.test('1. Zero Cartesian job_costs fan-out & single-row closed snapshot sync', async () => {
    const assetId = await makeAsset('FANOUT');
    const jIns = await cw.run(
      `INSERT INTO cw.job_cards
         (job_no, type, status, asset_id, workshop_id, description, requested_at, completed_at, closed_at,
          labour_cost, material_cost, oil_cost, general_cost, external_cost, other_cost, total_cost)
       VALUES (?, 'repair', 'CLOSED', ?, ?, 'PR0C Fanout Check', '2029-02-05T08:00:00Z', '2029-02-10T10:00:00Z', '2029-02-10T12:00:00Z',
               5000, 10000, 0, 0, 0, 0, 15000)`,
      [`JOB-${tag}-FO`, assetId, cwWsId],
      { returning: 'id' }
    );
    const jobId = Number(jIns.lastInsertRowid);
    created.cwJobs.push(jobId);

    // Seed labour rate + daily work + part line matching Rs 5,000 + Rs 10,000 = Rs 15,000
    await cw.run(
      `INSERT INTO cw.labour_rates (mechanic, rate, effective_from) VALUES (?, 500, '2020-01-01')`,
      [`MechA-${tag}`]
    );
    await cw.run(
      `INSERT INTO cw.job_daily_work (job_id, work_date, mechanic, description, hours, is_external)
       VALUES (?, '2029-02-08', ?, 'Seal replacement', 10, FALSE)`,
      [jobId, `MechA-${tag}`]
    );
    await cw.run(
      `INSERT INTO cw.job_labour (job_id, work_date, mechanic, hours, rate, amount) VALUES (?, '2029-02-08', ?, 10, 500, 5000)`,
      [jobId, `MechA-${tag}`]
    );
    await cw.run(
      `INSERT INTO cw.job_parts (job_id, description, qty, unit_price, source_type) VALUES (?, 'Seal Kit', 2, 5000, 'external')`,
      [jobId]
    );

    // Deliberately insert THREE duplicate job_costs snapshots (2 older stale + 1 latest)
    await cw.run(
      `INSERT INTO cw.job_costs (job_id, labour_cost, material_cost, oil_cost, general_cost, external_cost, total_cost, snapshot_json)
       VALUES (?, 4000, 8000, 0, 0, 0, 12000, '{"total_cost":12000}')`,
      [jobId]
    );
    await cw.run(
      `INSERT INTO cw.job_costs (job_id, labour_cost, material_cost, oil_cost, general_cost, external_cost, total_cost, snapshot_json)
       VALUES (?, 4500, 9500, 0, 0, 0, 14000, '{"total_cost":14000}')`,
      [jobId]
    );
    await cw.run(
      `INSERT INTO cw.job_costs (job_id, labour_cost, material_cost, oil_cost, general_cost, external_cost, total_cost, snapshot_json)
       VALUES (?, 5000, 10000, 0, 0, 0, 15000, '{"total_cost":15000}')`,
      [jobId]
    );

    // Verify loadPeriodFinancials counts the job ONCE (Rs 15,000, NOT Rs 41,000!)
    const fin = await fleetCostCore.loadPeriodFinancials(adminUser, {
      fromDate: '2029-02-01',
      toDate: '2029-02-28',
      fromYm: '2029-02',
      toYm: '2029-02',
      assetId,
    });
    const acc = fin.byAsset.get(assetId);
    assert.ok(acc, 'Asset accumulator must exist');
    assert.equal(acc.job_count, 1, 'job_count must be 1 (no Cartesian fan-out across 3 job_costs rows)');
    assert.equal(r2(acc.labour_rs), 5000, 'labour_rs must use latest snapshot once');
    assert.equal(r2(acc.parts_rs), 10000, 'parts_rs must use latest snapshot once');

    // Verify buildCostTeardownVehiclePg lists the job ONCE with latest snapshot total
    const teardown = await fleetCostCore.buildCostTeardownVehiclePg(
      { user: adminUser, query: { mode: 'month', ym: '2029-02' } },
      assetId
    );
    assert.equal(teardown.jobs.length, 1, 'Teardown jobs list must contain 1 row, not 3');
    assert.equal(r2(teardown.jobs[0].total_cost), 15000);

    // snapshotJobCostAsync must replace previous snapshots (leaving strictly 1 row)
    await costing.snapshotJobCostAsync(cwRepo, jobId);
    await costing.snapshotJobCostAsync(cwRepo, jobId);
    const snapCnt = await cw.get(`SELECT COUNT(*)::int AS c FROM cw.job_costs WHERE job_id = ?`, [jobId]);
    assert.equal(snapCnt.c, 1, 'snapshotJobCostAsync must leave strictly 1 job_costs row per job');

    // Post-close adjustment + refreshJobTotalsAsync must keep CLOSED snapshot in sync (no stale drift)
    await cw.run(
      `INSERT INTO cw.job_parts (job_id, description, qty, unit_price, source_type) VALUES (?, 'Extra Hose', 1, 2500, 'external')`,
      [jobId]
    );
    await costing.refreshJobTotalsAsync(cwRepo, jobId);

    const jobRow = await cw.get(`SELECT material_cost::double precision AS material_cost, total_cost::double precision AS total_cost FROM cw.job_cards WHERE id = ?`, [jobId]);
    const snapRow = await cw.get(`SELECT material_cost::double precision AS material_cost, total_cost::double precision AS total_cost FROM cw.job_costs WHERE job_id = ? ORDER BY id DESC LIMIT 1`, [jobId]);
    const reconciled = await costing.reconciledCostAsync(cwRepo, jobId);
    assert.equal(r2(jobRow.material_cost), 12500);
    assert.equal(r2(jobRow.total_cost), 17500);
    assert.equal(r2(snapRow.material_cost), 12500, 'CLOSED job_costs snapshot must sync with refreshJobTotalsAsync');
    assert.equal(r2(snapRow.total_cost), 17500);
    assert.equal(r2(reconciled.total_cost), 17500, 'reconciledCostAsync must return updated total without stale drift');
  });

  // -------------------------------------------------------------------------
  // 2. dailyWorkLabourPostgres.refreshJobCardsTotalsPg (Preserve CCOM, No External Double-Count)
  // -------------------------------------------------------------------------
  await t.test('2. refreshJobCardsTotalsPg preserves CCOM external_cost and stops external job_parts double-count', async () => {
    const assetId = await makeAsset('DWL');
    const jIns = await cw.run(
      `INSERT INTO cw.job_cards
         (job_no, type, status, asset_id, workshop_id, description, requested_at,
          labour_cost, material_cost, oil_cost, general_cost, external_cost, other_cost, total_cost)
       VALUES (?, 'repair', 'IN_PROGRESS', ?, ?, 'PR0C DWL CCOM', '2029-03-05T08:00:00Z',
               0, 4000, 0, 0, 0, 0, 4000)`,
      [`JOB-${tag}-DWL`, assetId, cwWsId],
      { returning: 'id' }
    );
    const jobId = Number(jIns.lastInsertRowid);
    created.cwJobs.push(jobId);

    await cw.run(
      `INSERT INTO cw.job_labour (job_id, work_date, mechanic, hours, rate, amount) VALUES (?, '2029-03-06', 'Mech B', 4, 500, 2000)`,
      [jobId]
    );
    // External job_parts (already accounted for in material_cost = 4000)
    await cw.run(
      `INSERT INTO cw.job_parts (job_id, description, qty, unit_price, source_type) VALUES (?, 'Lathe Bush', 1, 4000, 'external')`,
      [jobId]
    );
    // Daily work entry with is_external = TRUE and external_value = 3500 (must NOT overwrite CCOM external_cost)
    await cw.run(
      `INSERT INTO cw.job_daily_work (job_id, work_date, mechanic, description, hours, is_external, external_value)
       VALUES (?, '2029-03-06', 'Mech B', 'Subcontracted machining', 4, TRUE, 3500)`,
      [jobId]
    );
    // Posted CCOM link = Rs 6,000
    const orIns = await core.run(
      `INSERT INTO core.outsourcing_requests (ref_no, repair_job_id, vendor_id, request_type, status, created_by, workshop_id, asset_id)
       VALUES (?, ?, ?, 'repair', 'completed', ?, ?, ?)`,
      [`CCOM-${tag}-DWL`, jobId, vendorId, adminUser.id, cwWsId, assetId],
      { returning: 'id' }
    );
    const reqId = Number(orIns.lastInsertRowid);
    created.outsrcRequests.push(reqId);
    await core.run(
      `INSERT INTO core.outsourcing_cost_links (request_id, invoice_no, invoice_date, amount, posted_to_parent)
       VALUES (?, ?, '2029-03-07', 6000, TRUE)`,
      [reqId, `INV-${tag}-DWL`]
    );

    await dailyWorkLabour.refreshJobCardsTotalsPg(cw, [jobId], 'cw');

    const row = await cw.get(
      `SELECT labour_cost::double precision AS labour_cost,
              material_cost::double precision AS material_cost,
              external_cost::double precision AS external_cost,
              total_cost::double precision AS total_cost
         FROM cw.job_cards WHERE id = ?`,
      [jobId]
    );
    assert.equal(r2(row.labour_cost), 2000);
    assert.equal(r2(row.material_cost), 4000);
    assert.equal(r2(row.external_cost), 6000, 'Posted CCOM external_cost must be preserved (never wiped or inflated by job_parts/external_value)');
    assert.equal(r2(row.total_cost), 12000, 'total_cost must be 2000 + 4000 + 6000 = 12000');
  });

  // -------------------------------------------------------------------------
  // 3. ZERO issues + job_parts DOUBLE-COUNT & service_oils.price LINE-TOTAL FIX
  // -------------------------------------------------------------------------
  await t.test('3. batchB2 & siteSummary deduplicate issues+job_parts and treat service_oils.price as line total', async () => {
    const assetId = await makeAsset('DEDUP');
    const jIns = await cw.run(
      `INSERT INTO cw.job_cards (job_no, type, status, asset_id, workshop_id, description, requested_at, completed_at)
       VALUES (?, 'repair', 'CLOSED', ?, ?, 'PR0C Dedup', '2029-04-05T08:00:00Z', '2029-04-08T10:00:00Z')`,
      [`JOB-${tag}-DD`, assetId, cwWsId],
      { returning: 'id' }
    );
    const jobId = Number(jIns.lastInsertRowid);
    created.cwJobs.push(jobId);

    // Create MRN + line + Issue (Rs 3,000)
    const mrnIns = await cw.run(
      `INSERT INTO cw.mrn (mrn_no, job_id, asset_id, requested_by, status, created_at)
       VALUES (?, ?, ?, 'Tester', 'received', '2029-04-05T08:00:00Z')`,
      [`MRN-${tag}-DD`, jobId, assetId],
      { returning: 'id' }
    );
    const mrnId = Number(mrnIns.lastInsertRowid);
    created.cwMrns.push(mrnId);

    const mlIns = await cw.run(
      `INSERT INTO cw.mrn_lines (mrn_id, description, qty, qty_received, qty_issued)
       VALUES (?, 'Hydraulic Seal', 2, 2, 2)`,
      [mrnId],
      { returning: 'id' }
    );
    const mrnLineId = Number(mlIns.lastInsertRowid);
    created.cwMrnLines.push(mrnLineId);

    const issIns = await cw.run(
      `INSERT INTO cw.issues (min_no, issue_date, job_id, asset_id, mrn_line_id, category, description, qty, unit_price, voided)
       VALUES (?, '2029-04-06', ?, ?, ?, 'Spare Parts', 'Hydraulic Seal', 2, 1500, FALSE)`,
      [`MIN-${tag}-DD`, jobId, assetId, mrnLineId],
      { returning: 'id' }
    );
    const issueId = Number(issIns.lastInsertRowid);
    created.cwIssues.push(issueId);

    // Insert mirrored job_parts rows (1 issue mirror + 1 grn mirror on same mrn_line_id) PLUS 1 genuine manual part (Rs 1,200)
    await cw.run(
      `INSERT INTO cw.job_parts (job_id, description, qty, unit_price, source_type, source_id)
       VALUES (?, 'Hydraulic Seal (issue mirror)', 2, 1500, 'issue', ?)`,
      [jobId, issueId]
    );
    await cw.run(
      `INSERT INTO cw.job_parts (job_id, description, qty, unit_price, source_type, mrn_line_id)
       VALUES (?, 'Hydraulic Seal (grn mirror)', 2, 1500, 'grn', ?)`,
      [jobId, mrnLineId]
    );
    await cw.run(
      `INSERT INTO cw.job_parts (job_id, description, qty, unit_price, source_type)
       VALUES (?, 'Manual O-Ring', 1, 1200, 'external')`,
      [jobId]
    );

    // Active service job with service_oils where qty=20, price=25000 (price is ALREADY line total Rs 25,000!)
    const sjIns = await cw.run(
      `INSERT INTO cw.service_jobs (job_no, asset_id, workshop_id, service_date, service_type, status)
       VALUES (?, ?, ?, '2029-04-12', '250Hr Service', 'ACTIVE')`,
      [`SVC-${tag}-DD1`, assetId, cwWsId],
      { returning: 'id' }
    );
    const sjId = Number(sjIns.lastInsertRowid);
    created.cwServiceJobs.push(sjId);
    await cw.run(
      `INSERT INTO cw.service_oils (service_id, oil_name, oil_type, qty, price)
       VALUES (?, '15W-40 Engine Oil', 'Engine', 20, 25000)`,
      [sjId]
    );

    // Voided service job with Rs 99,999 oil — must be excluded by both batchB2 and siteSummary
    const sjVoidIns = await cw.run(
      `INSERT INTO cw.service_jobs (job_no, asset_id, workshop_id, service_date, service_type, status)
       VALUES (?, ?, ?, '2029-04-14', 'Voided Service', 'VOIDED')`,
      [`SVC-${tag}-DD2`, assetId, cwWsId],
      { returning: 'id' }
    );
    const sjVoidId = Number(sjVoidIns.lastInsertRowid);
    created.cwServiceJobs.push(sjVoidId);
    await cw.run(
      `INSERT INTO cw.service_oils (service_id, oil_name, oil_type, qty, price)
       VALUES (?, '15W-40 Engine Oil', 'Engine', 10, 99999)`,
      [sjVoidId]
    );

    const expectedRepairTotal = 3000 + 1200 + 25000; // Rs 29,200

    const single = await batchB2.vehicleCostingSingleVehicle(adminUser, { asset_id: assetId, month: '2029-04' });
    assert.equal(r2(single.summary.workshop_repair_cost), expectedRepairTotal, 'batchB2 must not double-count mirrored job_parts');

    const bundle = await siteSummary.preloadMonthlyBundlePg({
      periodKey: '2029-04',
      start: '2029-04-01',
      end: '2029-04-30',
    });
    const siteRepairLkr = r2((bundle.repairCostMap.get(assetId) || 0) / 100);
    assert.equal(siteRepairLkr, expectedRepairTotal, 'siteSummary must equal Rs 29,200 (no issues+job_parts double-count, no qty*price 20x inflation, no voided service)');
  });

  // -------------------------------------------------------------------------
  // 4. monthlyCostReportPostgres (Pending Fab Dedup + Sheet 11 Mechanic Salary Formula)
  // -------------------------------------------------------------------------
  await t.test('4. monthlyCostReport deduplicates pending fabrication & Sheet 11 H16 includes mechanic wages', async () => {
    const assetId = await makeAsset('MCR');

    // Open fabrication job in 2029-05
    const fabIns = await cw.run(
      `INSERT INTO cw.job_cards (job_no, type, status, asset_id, workshop_id, description, requested_at)
       VALUES (?, 'fabrication', 'IN_PROGRESS', ?, ?, 'PR0C Fab Bucket', '2029-05-03T08:00:00Z')`,
      [`FAB-${tag}-01`, assetId, cwWsId],
      { returning: 'id' }
    );
    const fabJobId = Number(fabIns.lastInsertRowid);
    created.cwJobs.push(fabJobId);

    const mrnIns = await cw.run(
      `INSERT INTO cw.mrn (mrn_no, job_id, asset_id, requested_by, status, created_at)
       VALUES (?, ?, ?, 'Fab Lead', 'received', '2029-05-04T09:00:00Z')`,
      [`MRN-${tag}-FAB`, fabJobId, assetId],
      { returning: 'id' }
    );
    const mrnId = Number(mrnIns.lastInsertRowid);
    created.cwMrns.push(mrnId);

    const mlIns = await cw.run(
      `INSERT INTO cw.mrn_lines (mrn_id, description, qty, qty_received, qty_issued)
       VALUES (?, 'MS Plate 12mm', 5, 5, 5)`,
      [mrnId],
      { returning: 'id' }
    );
    const mrnLineId = Number(mlIns.lastInsertRowid);
    created.cwMrnLines.push(mrnLineId);

    // GRN-linked job_parts (Rs 5,000) + linked store issue on same mrn_line_id (Rs 5,000) + direct non-MRN issue (Rs 1,500)
    await cw.run(
      `INSERT INTO cw.job_parts (job_id, description, qty, unit_price, source_type, mrn_line_id)
       VALUES (?, 'MS Plate 12mm', 5, 1000, 'grn', ?)`,
      [fabJobId, mrnLineId]
    );
    const iss1 = await cw.run(
      `INSERT INTO cw.issues (min_no, issue_date, job_id, asset_id, mrn_line_id, category, description, qty, unit_price, voided)
       VALUES (?, '2029-05-05', ?, ?, ?, 'Steel', 'MS Plate 12mm', 5, 1000, FALSE)`,
      [`MIN-${tag}-FAB1`, fabJobId, assetId, mrnLineId],
      { returning: 'id' }
    );
    created.cwIssues.push(Number(iss1.lastInsertRowid));
    const iss2 = await cw.run(
      `INSERT INTO cw.issues (min_no, issue_date, job_id, asset_id, category, description, qty, unit_price, voided)
       VALUES (?, '2029-05-06', ?, ?, 'Welding', 'Welding Rod Box', 2, 750, FALSE)`,
      [`MIN-${tag}-FAB2`, fabJobId, assetId],
      { returning: 'id' }
    );
    created.cwIssues.push(Number(iss2.lastInsertRowid));

    // Staff salary input (Rs 100,000) + Mechanic job_labour (10h * Rs 500 = Rs 5,000) in 2029-05
    const salIns = await cw.run(
      `INSERT INTO cw.monthly_report_inputs (year, month, sheet, seq, label, project, qty, rate, amount1, workshop_id)
       VALUES (2029, 5, 'salary', 1, ?, 'Central Workshop', 25, 4000, 100000, ?)`,
      [`Staff-${tag}`, cwWsId],
      { returning: 'id' }
    );
    created.cwMonthlyInputs.push(Number(salIns.lastInsertRowid));

    await cw.run(
      `INSERT INTO cw.job_labour (job_id, work_date, mechanic, hours, rate, amount)
       VALUES (?, '2029-05-07', ?, 10, 500, 5000)`,
      [fabJobId, `Mech-${tag}`]
    );

    const req = { user: adminUser, query: { workshop_id: String(cwWsId) } };
    const ovDeps = {
      computeOverheadVehiclesSummaryPg: async () => ({ fixed: [], stays: [], summary: { fixed_count: 0, stays_count: 0, fuel_total: 0, hire_total: 0, grand_total: 0 } }),
    };
    const data = await monthlyCostReport.buildMonthlyCostDataPg(req, 2029, 5, ovDeps);

    const fabRow = (data.fabrication.pending_jobs || []).find((x) => Number(x.id) === fabJobId);
    assert.ok(fabRow, 'Pending fabrication job must appear in monthly report');
    assert.equal(r2(fabRow.material), 6500, 'Pending fabrication material must be 5000 + 1500 = 6500 (not 11500 double-count)');

    const { wb } = await monthlyCostReport.buildMonthlyCostWorkbookPg(req, 2029, 5, ovDeps);
    const wsTot = wb.getWorksheet('Total cost');
    assert.ok(wsTot, 'Sheet "Total cost" must exist');
    const h16 = wsTot.getCell('H16').value;
    assert.equal(typeof h16, 'object', 'H16 must be an Excel formula object');
    assert.match(String(h16.formula), /'Salaries Cost'!G\d+\+'Salaries Cost'!L\d+/, 'Sheet 11 H16 formula must include BOTH staff (G) and mechanic (L) salary totals');
    assert.equal(r2(h16.result), r2(data.salaries.staff_total + data.salaries.mechanic_total), 'Sheet 11 H16 cached result must equal staff + mechanic salaries');
    assert.ok(data.salaries.mechanic_total >= 5000, 'Mechanic salary total must include the Rs 5,000 mechanic entry');

    const k19 = wsTot.getCell('K19').value;
    assert.equal(r2(k19.result), r2(data.totals.grandTotal), 'Sheet 11 K19 must reconcile with d.totals.grandTotal');
  });

  // -------------------------------------------------------------------------
  // 5. yearEndReportPostgres, workshopBudgetPostgres & reportsExtrasPostgres hydraulic teardown
  // -------------------------------------------------------------------------
  await t.test('5. yearEndReport non-zero fields, workshopBudget filters/general math & hydraulic teardown', async () => {
    const assetId = await makeAsset('YEBUD');

    // Closed repair job in 2029-06 with non-zero general_cost (4500) & external_cost (7500)
    const jIns = await cw.run(
      `INSERT INTO cw.job_cards
         (job_no, type, status, asset_id, workshop_id, description, requested_at, completed_at, closed_at,
          labour_cost, material_cost, oil_cost, general_cost, external_cost, other_cost, total_cost)
       VALUES (?, 'repair', 'CLOSED', ?, ?, 'PR0C YearEnd Repair', '2029-06-02T08:00:00Z', '2029-06-10T10:00:00Z', '2029-06-10T12:00:00Z',
               3000, 12000, 0, 4500, 7500, 0, 27000)`,
      [`JOB-${tag}-YE`, assetId, cwWsId],
      { returning: 'id' }
    );
    const jobId = Number(jIns.lastInsertRowid);
    created.cwJobs.push(jobId);

    // Service job in 2029-06 with service_filters (7000), service_oils (15000), external_service_charge (8000)
    const sjIns = await cw.run(
      `INSERT INTO cw.service_jobs
         (job_no, asset_id, workshop_id, service_date, service_type, status, sundry_amount, external_service_charge)
       VALUES (?, ?, ?, '2029-06-15', '500Hr Service', 'ACTIVE', 500, 8000)`,
      [`SVC-${tag}-YE`, assetId, cwWsId],
      { returning: 'id' }
    );
    const sjId = Number(sjIns.lastInsertRowid);
    created.cwServiceJobs.push(sjId);
    await cw.run(
      `INSERT INTO cw.service_filters (service_id, category, filter_no, qty, price)
       VALUES (?, 'Oil Filter', 'LF9009', 2, 3500)`,
      [sjId]
    );
    await cw.run(
      `INSERT INTO cw.service_oils (service_id, oil_name, oil_type, qty, price)
       VALUES (?, '15W-40 Engine Oil', 'Engine', 12, 15000)`,
      [sjId]
    );

    // Direct General Item issue (Rs 3,000) AND Direct Filter issue (Rs 2,000) in 2029-06
    const issGen = await cw.run(
      `INSERT INTO cw.issues (min_no, issue_date, asset_id, category, description, qty, unit_price, voided)
       VALUES (?, '2029-06-18', ?, 'General Items', 'Cotton Waste Pack', 3, 1000, FALSE)`,
      [`MIN-${tag}-YEG`, assetId],
      { returning: 'id' }
    );
    created.cwIssues.push(Number(issGen.lastInsertRowid));
    const issFlt = await cw.run(
      `INSERT INTO cw.issues (min_no, issue_date, asset_id, category, description, qty, unit_price, voided)
       VALUES (?, '2029-06-19', ?, 'Filters', 'Fuel Filter Direct', 1, 2000, FALSE)`,
      [`MIN-${tag}-YEF`, assetId],
      { returning: 'id' }
    );
    created.cwIssues.push(Number(issFlt.lastInsertRowid));

    const req = { user: adminUser, query: { workshop_id: String(cwWsId), annualize_partial: '0' } };
    const ye = await reportsExtras.yearEndCostDataPg(req, 2029);

    assert.ok(ye.totals.repair_general >= 4500, `Expected repair_general >= 4500, got ${ye.totals.repair_general}`);
    assert.ok(ye.totals.repair_external >= 7500, `Expected repair_external >= 7500, got ${ye.totals.repair_external}`);
    assert.ok(ye.totals.service_sundry > 0, `Expected non-zero service_sundry, got ${ye.totals.service_sundry}`);
    assert.ok(ye.totals.service_external >= 8000, `Expected service_external >= 8000, got ${ye.totals.service_external}`);

    const plan = await reportsExtras.workshopBudgetPlanPg(req, 2029, 2030);
    const filtersBucket = (plan.categories || []).find((c) => c.key === 'filters');
    const generalBucket = (plan.categories || []).find((c) => c.key === 'general');
    assert.ok(filtersBucket, 'Filters cash bucket must exist');
    assert.ok(generalBucket, 'General cash bucket must exist');
    assert.ok(filtersBucket.actual_base >= 9000, `Filters bucket must include service (7000) + direct (2000), got ${filtersBucket.actual_base}`);
    assert.match(filtersBucket.note, /Service Rs\.\s*7,000/, `Filters bucket note must reflect real serviceFilters (7,000), got: ${filtersBucket.note}`);
    assert.equal(
      r2(generalBucket.actual_base),
      r2(ye.totals.general_direct_total + ye.totals.repair_general),
      'General cash bucket must equal general_direct_total + repair_general without double-subtracting directFilters'
    );

    // Hydraulic teardown on reportsExtrasPostgres.teardownAssetPg
    const hmRow = await core.get(
      `INSERT INTO hydraulic."Machines" ("Code", "Name", "Kind", "W1AssetID", "LinkStatus")
       VALUES (?, ?, 'equipment', ?, 'linked')
       RETURNING "MachineID"`,
      [`HYD-${tag}`, `Hyd Machine ${tag}`, assetId]
    );
    const machineId = Number(hmRow.MachineID);
    created.hydMachines.push(machineId);

    const hi1 = await core.get(
      `INSERT INTO hydraulic."Invoices"
         ("InvoiceNo", "InvoiceDate", "GrandTotal", "Status", "MachineID", "IsInternal", "W1CostStatus", "W1CostBasisAmount")
       VALUES (?, '2029-06-20', 18000, 'Finalized', ?, 1, 'INCLUDE_OUR_COST', 14500)
       RETURNING "InvoiceID"`,
      [`HINV-${tag}-1`, machineId]
    );
    created.hydInvoices.push(Number(hi1.InvoiceID));

    const hi2 = await core.get(
      `INSERT INTO hydraulic."Invoices"
         ("InvoiceNo", "InvoiceDate", "GrandTotal", "Status", "MachineID", "IsInternal", "W1CostStatus")
       VALUES (?, '2029-06-21', 6200, 'Finalized', ?, 1, 'PENDING_REVIEW')
       RETURNING "InvoiceID"`,
      [`HINV-${tag}-2`, machineId]
    );
    created.hydInvoices.push(Number(hi2.InvoiceID));

    const assetTd = await reportsExtras.teardownAssetPg(req, assetId);
    assert.ok(assetTd, 'teardownAssetPg must return asset teardown');
    assert.equal(r2(assetTd.buckets.hydraulic_hose), 14500, 'teardownAssetPg must read real verified hydraulic cost basis');
    assert.equal(r2(assetTd.buckets.hydraulic_hose_pending), 6200, 'teardownAssetPg must read real pending hydraulic total');
  });

  // -------------------------------------------------------------------------
  // 6. CROSS-WORKSHOP JOB ID ISOLATION (costing.js, GET /api/jobcards/:id, job_handover_pg.js)
  // -------------------------------------------------------------------------
  await t.test('6. Cross-workshop job ID isolation across cw and mtr with identical numeric job_id', async () => {
    const assetCw = await makeAsset('ISO-CW');
    const assetMtr = await makeAsset('ISO-MTR');

    // Choose a colliding numeric job_id unused in both cw.job_cards and mtr.job_cards
    const maxCw = await cw.get(`SELECT COALESCE(MAX(id), 0)::bigint AS m FROM cw.job_cards`);
    const maxMtr = await mtr.get(`SELECT COALESCE(MAX(id), 0)::bigint AS m FROM mtr.job_cards`);
    const sharedJobId = Math.max(Number(maxCw.m), Number(maxMtr.m), 88000) + 91;

    await cw.run(
      `INSERT INTO cw.job_cards (id, job_no, type, status, asset_id, workshop_id, description, requested_at)
       VALUES (?, ?, 'repair', 'IN_PROGRESS', ?, ?, 'CW Colliding Job', '2029-07-05T08:00:00Z')`,
      [sharedJobId, `JOB-${tag}-CW`, assetCw, cwWsId]
    );
    created.cwJobs.push(sharedJobId);

    await mtr.run(
      `INSERT INTO mtr.job_cards (id, job_no, type, status, asset_id, workshop_id, description, requested_at)
       VALUES (?, ?, 'repair', 'IN_PROGRESS', ?, ?, 'MTR Colliding Job', '2029-07-05T08:00:00Z')`,
      [sharedJobId, `JOB-${tag}-MTR`, assetMtr, mtrWsId]
    );
    created.mtrJobs.push(sharedJobId);

    // Attach separate CCOM requests + posted cost links to CW (Rs 9,500) and MTR (Rs 4,200) on the SAME sharedJobId
    const orCw = await core.run(
      `INSERT INTO core.outsourcing_requests (ref_no, repair_job_id, vendor_id, request_type, status, created_by, workshop_id, asset_id)
       VALUES (?, ?, ?, 'repair', 'completed', ?, ?, ?)`,
      [`CCOM-${tag}-CW`, sharedJobId, vendorId, adminUser.id, cwWsId, assetCw],
      { returning: 'id' }
    );
    const reqCwId = Number(orCw.lastInsertRowid);
    created.outsrcRequests.push(reqCwId);
    await core.run(
      `INSERT INTO core.outsourcing_cost_links (request_id, invoice_no, invoice_date, amount, posted_to_parent)
       VALUES (?, ?, '2029-07-06', 9500, TRUE)`,
      [reqCwId, `INV-${tag}-CW`]
    );

    const orMtr = await core.run(
      `INSERT INTO core.outsourcing_requests (ref_no, repair_job_id, vendor_id, request_type, status, created_by, workshop_id, asset_id)
       VALUES (?, ?, ?, 'repair', 'completed', ?, ?, ?)`,
      [`CCOM-${tag}-MTR`, sharedJobId, vendorId, adminUser.id, mtrWsId, assetMtr],
      { returning: 'id' }
    );
    const reqMtrId = Number(orMtr.lastInsertRowid);
    created.outsrcRequests.push(reqMtrId);
    await core.run(
      `INSERT INTO core.outsourcing_cost_links (request_id, invoice_no, invoice_date, amount, posted_to_parent)
       VALUES (?, ?, '2029-07-06', 4200, TRUE)`,
      [reqMtrId, `INV-${tag}-MTR`]
    );

    // Attach separate vehicle_holds rows for BOTH assets with the SAME job_id = sharedJobId
    await core.run(
      `INSERT INTO core.vehicle_holds (asset_id, workshop_id, job_id, job_no) VALUES (?, ?, ?, ?)`,
      [assetCw, cwWsId, sharedJobId, `JOB-${tag}-CW`]
    );
    await core.run(
      `INSERT INTO core.vehicle_holds (asset_id, workshop_id, job_id, job_no) VALUES (?, ?, ?, ?)`,
      [assetMtr, mtrWsId, sharedJobId, `JOB-${tag}-MTR`]
    );

    // 6a. costing.computeJobCostAsync must isolate CCOM by workshop_id
    const cwCost = await costing.computeJobCostAsync(cwRepo, sharedJobId);
    const mtrCost = await costing.computeJobCostAsync(mtrRepo, sharedJobId);
    assert.equal(r2(cwCost.external_cost), 9500, 'CW costing must see only CW CCOM (9500), never MTR (4200)');
    assert.equal(r2(mtrCost.external_cost), 4200, 'MTR costing must see only MTR CCOM (4200), never CW (9500)');

    // 6b. GET /api/jobcards/:id must isolate outsourcingRequests by workshop_id
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const wsHeader = Number(req.headers['x-test-ws'] || cwWsId);
      req.user = { ...adminUser, workshop_id: wsHeader, activeWorkshopId: wsHeader, store_id: wsHeader };
      next();
    });
    const jobcardsRouter = require('../src/routes/jobcards');
    app.use('/api/jobcards', jobcardsRouter);
    app.use(errorHandler);
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const cwResp = await fetch(`${baseUrl}/api/jobcards/${sharedJobId}`, { headers: { 'x-test-ws': String(cwWsId) } });
    assert.equal(cwResp.status, 200);
    const cwJson = await cwResp.json();
    assert.equal(cwJson.outsourcingRequests.length, 1, 'CW job detail must return only CW outsourcing request');
    assert.equal(Number(cwJson.outsourcingRequests[0].id), reqCwId);

    const mtrResp = await fetch(`${baseUrl}/api/jobcards/${sharedJobId}`, { headers: { 'x-test-ws': String(mtrWsId) } });
    assert.equal(mtrResp.status, 200);
    const mtrJson = await mtrResp.json();
    assert.equal(mtrJson.outsourcingRequests.length, 1, 'MTR job detail must return only MTR outsourcing request');
    assert.equal(Number(mtrJson.outsourcingRequests[0].id), reqMtrId);

    // 6c. executeCrossSchemaHandoverPg from mtr -> cw must update ONLY MTR's outsourcing_requests & vehicle_holds
    //     leaving CW's colliding sharedJobId records completely untouched
    const mtrJobRow = await mtr.get(`SELECT * FROM mtr.job_cards WHERE id = ?`, [sharedJobId]);
    const handover = await executeCrossSchemaHandoverPg(
      mtrRepo,
      mtrJobRow,
      { srcSchema: 'mtr', dstSchema: 'cw', newWorkshopId: cwWsId, handoverReason: 'PR0C isolation handover test' },
      {},
      mtrAdminUser
    );
    assert.equal(handover.ok, true);
    const movedJobId = Number(handover.newJobId);
    created.cwJobs.push(movedJobId);

    const orCwAfter = await core.get(`SELECT repair_job_id::bigint AS repair_job_id, workshop_id::bigint AS workshop_id FROM core.outsourcing_requests WHERE id = ?`, [reqCwId]);
    const orMtrAfter = await core.get(`SELECT repair_job_id::bigint AS repair_job_id, workshop_id::bigint AS workshop_id FROM core.outsourcing_requests WHERE id = ?`, [reqMtrId]);
    assert.equal(Number(orMtrAfter.repair_job_id), movedJobId, 'Handed-over MTR CCOM must point to new CW job id');
    assert.equal(Number(orMtrAfter.workshop_id), cwWsId);
    assert.equal(Number(orCwAfter.repair_job_id), sharedJobId, 'Unrelated CW CCOM with colliding job_id must stay untouched');
    assert.equal(Number(orCwAfter.workshop_id), cwWsId);

    const holdCwAfter = await core.get(`SELECT workshop_id::bigint AS workshop_id, job_id::bigint AS job_id FROM core.vehicle_holds WHERE asset_id = ?`, [assetCw]);
    const holdMtrAfter = await core.get(`SELECT workshop_id::bigint AS workshop_id, job_id::bigint AS job_id FROM core.vehicle_holds WHERE asset_id = ?`, [assetMtr]);
    assert.equal(Number(holdMtrAfter.job_id), movedJobId, 'Handed-over MTR vehicle_hold must point to new CW job id');
    assert.equal(Number(holdMtrAfter.workshop_id), cwWsId);
    assert.equal(Number(holdCwAfter.job_id), sharedJobId, 'Unrelated CW vehicle_hold with colliding job_id must stay untouched');
    assert.equal(Number(holdCwAfter.workshop_id), cwWsId);
  });
});
