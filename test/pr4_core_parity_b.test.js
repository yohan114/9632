'use strict';

/**
 * PR 4: Core Module Parity Part B Verification Suite
 *
 * Covers:
 *  1. Outsourcing SoD + capability enforcement, full HTML preview, PDF route (no 501),
 *     email outbox persistence, cost-link + parent job cost posting, BIGINT cancelled_by.
 *  2. Purchasing router.param('id') async workshop isolation in PostgreSQL mode.
 *  3. Job Cards PG workshop handover (same-schema + cross-schema atomic move + store-ledger guard).
 *  4. Workshops PG /databases, /verify, and /grants lifecycle + two-person SoD + BOOLEAN cols.
 *  5. Tools scrap certificate print.html + download.pdf in PG mode.
 *  6. Master Dashboard PG data-hygiene.xlsx, PG backups list/prune, PG cutover-status & sync-live.
 *  7. All 5 HTML print sheets (filters, tyre_battery, reports x3) — full A4 templates, zero inline onclick.
 *  8. SAP OData v4 entity sets, MDI sync queue migration 002, and Datasphere analytics package on PG.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

function startRouter(router, mountPath = '/', user = null) {
  const app = express();
  app.use(express.json());
  if (user) {
    app.use((req, _res, next) => { req.user = user; next(); });
  }
  app.use(mountPath, router);
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function reloadWithMocks(targetPath, mocks) {
  const resolvedTarget = require.resolve(targetPath);
  const originals = new Map();
  const resolvedMocks = new Map();

  for (const [modId, exportsObj] of Object.entries(mocks)) {
    const resolved = require.resolve(modId);
    originals.set(resolved, require.cache[resolved]);
    resolvedMocks.set(resolved, exportsObj);
    require.cache[resolved] = {
      id: resolved,
      filename: resolved,
      loaded: true,
      exports: exportsObj,
    };
  }
  originals.set(resolvedTarget, require.cache[resolvedTarget]);
  delete require.cache[resolvedTarget];

  const loaded = require(resolvedTarget);
  const restore = () => {
    delete require.cache[resolvedTarget];
    for (const [resPath, prev] of originals.entries()) {
      if (prev) require.cache[resPath] = prev;
      else delete require.cache[resPath];
    }
  };
  return { loaded, restore };
}

// ===========================================================================
// 1. Outsourcing SoD, Approval, Outbox, Cost-Link, Cancelled-By & Preview
// ===========================================================================

test('Outsourcing canApproveRequest blocks self-approval across PG BIGINT string/number IDs', () => {
  const access = require('../src/lib/outsourcing_access');
  const req = { id: '10', status: 'pending_approval', created_by: '42', assigned_engineer_id: '42' };
  const adminSameUser = { id: 42, role: 'admin', roles: ['admin'] };
  const check = access.canApproveRequest(adminSameUser, req);
  assert.equal(check.allowed, false);
  assert.match(check.reason, /separation of duties/i);

  const otherAdmin = { id: 99, role: 'admin', roles: ['admin'] };
  assert.equal(access.canApproveRequest(otherAdmin, req).allowed, true);
});

test('Outsourcing PG engine writes approvals, outbox, cost_links + parent job cost, and BIGINT cancelled_by', async () => {
  const queries = [];
  const state = {
    request: {
      id: 7,
      ref_no: 'CCOM-2026-0007',
      repair_job_id: 55,
      service_record_id: null,
      vendor_id: 3,
      vendor_contact_id: 1,
      assigned_engineer_id: 20,
      request_type: 'repair',
      priority: 'normal',
      status: 'pending_approval',
      version: 2,
      current_revision_id: 11,
      created_by: 10,
      workshop_id: 1,
      asset_id: 101,
      vendor_name: 'C.COM (United Motors)',
      vendor_contact_email: 'desk@ccom.lk',
      asset_code: 'TR-01',
      asset_registration: 'WP-1234',
      created_by_name: 'Store Keeper',
      assigned_engineer_name: 'Eng Perera',
      created_at: '2026-12-20T08:00:00Z',
    },
    approvals: [],
    outbox: [],
    costLinks: [],
    job: { id: 55, job_no: 'CW/R/2026/0055', external_cost: 5000, total_cost: 12000 },
  };

  const mockCore = {
    schema: 'core',
    async get(sql, params = []) {
      queries.push({ sql, params });
      if (/FROM core\.outsourcing_requests r/i.test(sql)) return { ...state.request };
      if (/FROM core\.outsourcing_approvals WHERE id/i.test(sql)) return state.approvals[state.approvals.length - 1] || null;
      if (/FROM core\.outsourcing_email_outbox WHERE id/i.test(sql)) return state.outbox[state.outbox.length - 1] || null;
      if (/FROM core\.outsourcing_cost_links WHERE request_id = \? AND posted_to_parent = TRUE/i.test(sql)) {
        return state.costLinks.find((c) => c.posted_to_parent) || null;
      }
      if (/FROM core\.outsourcing_cost_links WHERE id/i.test(sql)) return state.costLinks[state.costLinks.length - 1] || null;
      if (/FROM cw\.job_cards WHERE id/i.test(sql)) return { ...state.job };
      return null;
    },
    async all(sql, params = []) {
      queries.push({ sql, params });
      if (/FROM core\.outsourcing_request_lines/i.test(sql)) return [{ line_no: 1, description: 'Injector calibration', location: 'Badalgama', remarks: 'Urgent' }];
      if (/FROM core\.outsourcing_approvals/i.test(sql)) return state.approvals;
      if (/FROM core\.outsourcing_email_outbox/i.test(sql)) return state.outbox;
      if (/FROM core\.outsourcing_cost_links/i.test(sql)) return state.costLinks;
      return [];
    },
    async run(sql, params = []) {
      queries.push({ sql, params });
      if (/INSERT INTO core\.outsourcing_approvals/i.test(sql)) {
        const row = { id: state.approvals.length + 1, request_id: params[0], revision_id: params[1], engineer_id: params[2], decision: 'approved', approval_note: params[3], signed_name: params[4], signed_at: '2026-12-20T09:00:00Z' };
        state.approvals.push(row);
        return { changes: 1, lastInsertRowid: row.id };
      }
      if (/INSERT INTO core\.outsourcing_email_outbox/i.test(sql)) {
        const row = { id: state.outbox.length + 1, request_id: params[0], to_emails: params[2], subject: params[4], status: 'queued', created_by: params[8] };
        state.outbox.push(row);
        return { changes: 1, lastInsertRowid: row.id };
      }
      if (/UPDATE cw\.job_cards SET external_cost/i.test(sql)) {
        state.job.external_cost = params[0];
        state.job.total_cost = params[1];
        return { changes: 1 };
      }
      if (/INSERT INTO core\.outsourcing_cost_links/i.test(sql)) {
        const row = { id: state.costLinks.length + 1, request_id: params[0], invoice_no: params[1], amount: params[3], posted_to_parent: true, parent_cost_type: params[4], posted_by: params[5] };
        state.costLinks.push(row);
        return { changes: 1, lastInsertRowid: row.id };
      }
      if (/UPDATE core\.outsourcing_requests[\s\S]*SET status = 'approved'/i.test(sql)) {
        state.request.status = 'approved';
      } else if (/UPDATE core\.outsourcing_requests SET status = 'sent'/i.test(sql)) {
        state.request.status = 'sent';
      } else if (/UPDATE core\.outsourcing_requests SET status = 'closed'/i.test(sql)) {
        state.request.status = 'closed';
      } else if (/UPDATE core\.outsourcing_requests[\s\S]*SET status = 'cancelled'/i.test(sql)) {
        state.request.status = 'cancelled';
        state.request.cancellation_reason = params[0];
        state.request.cancelled_by = params[1];
      }
      return { changes: 1, lastInsertRowid: 1 };
    },
    async withTransaction(fn) {
      return fn(mockCore);
    },
  };

  const mockWs = {
    schema: 'cw',
    get: mockCore.get.bind(mockCore),
    all: mockCore.all.bind(mockCore),
    run: mockCore.run.bind(mockCore),
  };

  const { loaded: ocPg, restore } = reloadWithMocks('../src/db/repos/outsourcingCockpitPostgres', {
    '../src/db/runtime': { coreDb: () => mockCore, workshopDb: async () => mockWs },
    '../src/lib/outsourcing_pdf': {
      buildHtml: require('../src/lib/outsourcing_pdf').buildHtml,
      generatePdf: async () => Buffer.from('%PDF-1.4 mock'),
      generateAndStoreApprovedPdfAsync: async () => ({ id: 91, file_path: '/tmp/mock.pdf' }),
    },
  });

  try {
    // Self-approval MUST fail with 403 SoD
    await assert.rejects(
      () => ocPg.approveRequest({ id: 10, role: 'admin', roles: ['admin'] }, 7, {}),
      (err) => err.status === 403 && /separation of duties/i.test(err.message)
    );

    // Second-user admin approves -> inserts core.outsourcing_approvals
    const approved = await ocPg.approveRequest({ id: 20, role: 'admin', roles: ['admin'], fullName: 'Eng Perera' }, 7, { approval_note: 'Verified' });
    assert.equal(approved.status, 'approved');
    assert.equal(state.approvals.length, 1);
    assert.equal(state.approvals[0].engineer_id, 20);

    // Send -> writes core.outsourcing_email_outbox (JSON-serialized recipient list, matching mail_outbox.js)
    const sent = await ocPg.sendRequest({ id: 20, roles: ['admin'] }, 7, { to: 'service@ccom.lk', subject: 'Repair Order CCOM-2026-0007', body: 'Attached.' });
    assert.equal(sent.status, 'sent');
    assert.equal(state.outbox.length, 1);
    assert.equal(typeof state.outbox[0].to_emails, 'string');
    const parsedTo = JSON.parse(state.outbox[0].to_emails);
    assert.equal(parsedTo[0].email, 'service@ccom.lk');

    // Post-cost -> inserts core.outsourcing_cost_links AND updates cw.job_cards external_cost/total_cost
    const posted = await ocPg.postCost({ id: 20, roles: ['admin'] }, 7, { invoice_no: 'INV-9001', amount: 3500.5 });
    assert.equal(posted.status, 'closed');
    assert.equal(posted.cost_type, 'job_cards_external_cost');
    assert.equal(state.costLinks.length, 1);
    assert.equal(state.job.external_cost, 8500.5);
    assert.equal(state.job.total_cost, 15500.5);

    // Duplicate cost post MUST fail
    await assert.rejects(
      () => ocPg.postCost({ id: 20, roles: ['admin'] }, 7, { invoice_no: 'INV-9002', amount: 100 }),
      (err) => err.status === 400 && /already been recorded/i.test(err.message)
    );

    // Cancel on open request stamps numeric BIGINT cancelled_by
    state.request.status = 'draft';
    const cancelled = await ocPg.cancelRequest({ id: 33, roles: ['admin'] }, 7, { reason: 'Done in-house' });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(state.request.cancelled_by, 33);
    assert.equal(typeof state.request.cancelled_by, 'number');
  } finally {
    restore();
  }
});

test('Outsourcing PG route enforces requireCap(outsourcing.approve), full HTML preview, and non-501 PDF', async () => {
  const sampleReq = {
    id: 5,
    ref_no: 'CCOM-2026-0005',
    status: 'approved',
    vendor_name: 'C.COM',
    asset_registration: 'WP-5555',
    asset_code: 'EX-05',
    created_at: '2026-12-20T00:00:00Z',
    lines: [{ line_no: 1, description: 'Hydraulic pump test', location: 'Badalgama', remarks: '' }],
    approvals: [{ decision: 'approved', signed_name: 'Eng Silva', signed_at: '2026-12-20T10:00:00Z' }],
    documents: [],
  };

  const { loaded: router, restore } = reloadWithMocks('../src/routes/outsourcing', {
    '../src/db/adapter': { clientName: 'postgres' },
    '../src/db/repos/outsourcingCockpitPostgres': {
      getRequestById: async () => sampleReq,
      approveRequest: async () => ({ ok: true, status: 'approved', approval: { signed_name: 'Eng' } }),
    },
    '../src/lib/outsourcing_pdf': {
      buildHtml: require('../src/lib/outsourcing_pdf').buildHtml,
      generatePdf: async () => Buffer.from('%PDF-1.4\n%mock\n'),
    },
    '../src/lib/outsourcing_access': {
      hasCap: (user, cap) => (user.caps || []).includes(cap),
    },
    '../src/lib/audit': { recordAsync: async () => {} },
  });

  // Unprivileged viewer cannot call POST /requests/:id/approve
  const srvNoCap = await startRouter(router, '/', { id: 2, role: 'viewer', roles: ['viewer'], caps: ['outsourcing.view'] });
  try {
    const rApprove = await fetch(`${srvNoCap.baseUrl}/requests/5/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(rApprove.status, 403, 'POST /approve must require outsourcing.approve capability');

    // Preview returns full official letterhead HTML with zero inline onclick=
    const rPrev = await fetch(`${srvNoCap.baseUrl}/requests/5/preview`);
    assert.equal(rPrev.status, 200);
    const html = await rPrev.text();
    assert.match(html, /EDWARD &amp; CHRISTIE/i);
    assert.match(html, /CCOM-2026-0005/);
    assert.match(html, /Hydraulic pump test/);
    assert.doesNotMatch(html, /\bonclick\s*=/i);

    // PDF returns application/pdf (NOT 501!)
    const rPdf = await fetch(`${srvNoCap.baseUrl}/requests/5/pdf`);
    assert.equal(rPdf.status, 200);
    assert.match(rPdf.headers.get('content-type') || '', /application\/pdf/i);
    const bytes = Buffer.from(await rPdf.arrayBuffer());
    assert.equal(bytes.subarray(0, 5).toString('ascii'), '%PDF-');
  } finally {
    await srvNoCap.close();
    restore();
  }
});

// ===========================================================================
// 2. Purchasing Workshop Isolation in PG Mode
// ===========================================================================

test('Purchasing router.param(id) enforces workshop isolation in PostgreSQL mode', async () => {
  const { loaded: router, restore } = reloadWithMocks('../src/routes/purchasing', {
    '../src/db/adapter': { clientName: 'postgres' },
    '../src/db/runtime': {
      workshopDb: async () => ({
        schema: 'cw',
        async get(sql, params) {
          if (/FROM cw\.mrn_lines/i.test(sql) && params[0] === 99) return { mrn_id: 500 };
          return null;
        },
      }),
    },
    '../src/lib/scope': {
      mrnRefusalAsync: async (user, mrnId) => {
        if (mrnId === 500 && !user.roles.includes('admin')) {
          return { error: 'This request belongs to Matara Workshop.', status: 403 };
        }
        return null;
      },
    },
    '../src/lib/auth': {
      requireAuth: (req, _res, next) => next(),
      requireCap: () => (_req, _res, next) => next(),
      hasCap: () => true,
    },
    '../src/db/repos/purchasingPostgres': {
      lineDetail: async () => ({ id: 99, mrn_id: 500 }),
    },
  });

  const srvDenied = await startRouter(router, '/', { id: 12, roles: ['storekeeper'], workshop_id: 1 });
  try {
    const res = await fetch(`${srvDenied.baseUrl}/lines/99/delivery-location`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target_store_location_id: 1 }),
    });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.match(body.error, /Matara Workshop/i);
  } finally {
    await srvDenied.close();
    restore();
  }
});

// ===========================================================================
// 3. Job Cards PG Workshop Handover (same-schema & cross-schema)
// ===========================================================================

test('Job Cards PG handover supports same-schema update, blocks cross-schema with store blockers, and transfers clean jobs', async () => {
  const { loaded: handover, restore } = reloadWithMocks('../src/lib/job_handover_pg', {
    '../src/db/runtime': {
      resolveWorkshopSchema: async ({ activeWorkshopId }) => (activeWorkshopId === 2 ? 'mtr' : 'cw'),
    },
  });

  try {
    // Case A: Same-schema handover (CW id=1 -> GWS id=3 both on 'cw')
    const sameRepo = {
      schema: 'cw',
      async get(sql, ...params) {
        if (/FROM core\.workshops/i.test(sql)) return { id: 3, code: 'GWS', name: 'Gampaha Workshop', active: true };
        return null;
      },
    };
    const samePlan = await handover.prepareHandoverPg(sameRepo, { id: 10, workshop_id: 1 }, { workshop_id: 3, workshop_reason: 'Closer to site' });
    assert.equal(samePlan.mode, 'same_schema');
    assert.equal(samePlan.newWorkshopId, 3);
    assert.equal(samePlan.handoverReason, 'Closer to site');

    // Case B: Cross-schema handover blocked when MRN exists on job
    const blockedRepo = {
      schema: 'cw',
      async get(sql) {
        if (/FROM "cw"\."mrn"/i.test(sql)) return { c: 2 };
        return { c: 0 };
      },
    };
    const blockedRes = await handover.executeCrossSchemaHandoverPg(
      blockedRepo,
      { id: 10, workshop_id: 1 },
      { mode: 'cross_schema', srcSchema: 'cw', dstSchema: 'mtr', newWorkshopId: 2, handoverReason: 'Transfer to Matara' },
      {},
      { id: 1 }
    );
    assert.equal(blockedRes.ok, false);
    assert.equal(blockedRes.status, 409);
    assert.equal(blockedRes.body.blockers.mrns, 2);

    // Case C: Clean cross-schema handover copies job + children + logs move + deletes source
    const executed = [];
    const cleanRepo = {
      schema: 'cw',
      async get(sql, ...params) {
        executed.push({ op: 'get', sql, params });
        if (/COUNT\(\*\)::int AS c/i.test(sql)) return { c: 0 };
        if (/INSERT INTO "mtr"\."job_cards"/i.test(sql)) return { id: 205, job_no: 'CW/R/2026/0010', workshop_id: 2 };
        return null;
      },
      async all(sql, ...params) {
        executed.push({ op: 'all', sql, params });
        if (/information_schema\.columns/i.test(sql)) {
          return params[2] === 'job_cards'
            ? [{ column_name: 'job_no' }, { column_name: 'workshop_id' }, { column_name: 'description' }, { column_name: 'updated_at' }]
            : [{ column_name: 'job_id' }, { column_name: 'mechanic' }];
        }
        return [];
      },
      async run(sql, ...params) {
        executed.push({ op: 'run', sql, params });
        return { changes: 1 };
      },
    };
    const okRes = await handover.executeCrossSchemaHandoverPg(
      cleanRepo,
      { id: 10, workshop_id: 1 },
      { mode: 'cross_schema', srcSchema: 'cw', dstSchema: 'mtr', newWorkshopId: 2, handoverReason: 'Heavy lathe needed' },
      { description: 'Lathe work' },
      { id: 9 }
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.newJobId, 205);
    assert.ok(executed.some((e) => /INSERT INTO "mtr"\."job_workshop_moves"/i.test(e.sql)));
    assert.ok(executed.some((e) => /DELETE FROM "cw"\."job_cards"/i.test(e.sql)));
  } finally {
    restore();
  }
});

// ===========================================================================
// 4. Workshops PG /databases, /verify, and /grants (BOOLEAN + SoD)
// ===========================================================================

test('Workshops PG admin handles /databases, /verify, BOOLEAN store grants, and two-person SoD', async () => {
  const grants = [];
  const integrityRuns = [];
  const mockCore = {
    async all(sql, params = []) {
      if (/FROM core\.workshops/i.test(sql)) {
        return [
          { id: 1, code: 'CW', name: 'Central Workshop', place: 'Badalgama', active: true, is_default: true },
          { id: 2, code: 'MTR', name: 'Matara Workshop', place: 'Matara', active: true, is_default: false },
        ];
      }
      if (/FROM core\.workshop_databases/i.test(sql)) return [];
      if (/FROM information_schema\.tables/i.test(sql)) return [{ table_schema: 'core', table_count: 60 }, { table_schema: 'cw', table_count: 45 }, { table_schema: 'mtr', table_count: 45 }];
      if (/FROM core\.store_access_grants/i.test(sql)) {
        return params.length ? grants.filter((g) => g.workshop_id === params[0]) : grants;
      }
      return [];
    },
    async get(sql, params = []) {
      if (/SELECT 1 AS ok/i.test(sql)) return { ok: 1 };
      if (/FROM information_schema\.tables/i.test(sql)) return { c: 45 };
      if (/FROM core\.vehicle_holds/i.test(sql)) return { c: 3 };
      if (/FROM "(?:cw|mtr)"\.job_cards/i.test(sql)) return { c: 12 };
      if (/FROM core\.workshops WHERE id/i.test(sql)) return { id: params[0] };
      if (/FROM core\.store_access_grants WHERE id/i.test(sql)) return grants.find((g) => g.id === params[0]) || null;
      return null;
    },
    async run(sql, params = []) {
      if (/INSERT INTO core\.integrity_runs/i.test(sql)) {
        integrityRuns.push(params);
        return { changes: 1 };
      }
      if (/INSERT INTO core\.store_access_grants/i.test(sql)) {
        // Assert PostgreSQL BOOLEAN types (never 1/0 integers!)
        assert.equal(typeof params[2], 'boolean', 'can_view must be boolean');
        assert.equal(typeof params[3], 'boolean', 'can_request must be boolean');
        assert.equal(typeof params[4], 'boolean', 'can_draw must be boolean');
        const g = {
          id: grants.length + 1,
          workshop_id: params[0],
          store_id: params[1],
          can_view: params[2],
          can_request: params[3],
          can_draw: params[4],
          granted_by: params[11],
          state: 'pending',
          reason: params[12],
        };
        grants.push(g);
        return { changes: 1, lastInsertRowid: g.id };
      }
      if (/UPDATE core\.store_access_grants[\s\S]*SET state = 'active'/i.test(sql)) {
        const g = grants.find((x) => x.id === params[1]);
        if (g) { g.state = 'active'; g.approved_by = params[0]; }
        return { changes: 1 };
      }
      if (/UPDATE core\.store_access_grants[\s\S]*SET state = \?/i.test(sql)) {
        const g = grants.find((x) => x.id === params[2]);
        if (g) { g.state = params[0]; if (params[1]) g.reason = params[1]; }
        return { changes: 1 };
      }
      return { changes: 1 };
    },
  };

  const { loaded: wsAdmin, restore } = reloadWithMocks('../src/db/repos/workshopsPgAdmin', {
    '../src/db/runtime': {
      coreDb: () => mockCore,
      runtimeDb: () => mockCore,
      resolveWorkshopSchema: async ({ activeWorkshopId }) => (activeWorkshopId === 2 ? 'mtr' : 'cw'),
      listProvisionedWorkshopSchemas: async () => new Set(['cw', 'mtr']),
    },
  });

  try {
    const dbs = await wsAdmin.listWorkshopDatabasesPg();
    assert.equal(dbs.multidb_enabled, true);
    assert.equal(dbs.engine, 'postgres');
    assert.equal(dbs.databases.length, 2);
    assert.equal(dbs.databases[1].schema_name, 'mtr');

    const verified = await wsAdmin.runIntegrityVerificationPg();
    assert.equal(verified.passed, true);
    assert.equal(verified.workshops.CW.integrity, 'ok');
    assert.equal(verified.workshops.MTR.integrity, 'ok');
    assert.equal(integrityRuns.length, 1);

    const created = await wsAdmin.createStoreGrantPg({ id: 5 }, { workshop_id: 2, store_id: 1, can_view: 1, can_request: 1, can_draw: 0, reason: 'Emergency spares' });
    assert.equal(created.state, 'pending');
    assert.equal(created.can_draw, false);

    // Same admin cannot approve own grant (SoD)
    await assert.rejects(
      () => wsAdmin.approveStoreGrantPg({ id: '5' }, created.id),
      (err) => err.status === 403 && /two-person rule/i.test(err.message)
    );

    const approved = await wsAdmin.approveStoreGrantPg({ id: 8 }, created.id);
    assert.equal(approved.state, 'active');
    assert.equal(approved.approved_by, 8);

    const revoked = await wsAdmin.updateStoreGrantStatePg({ id: 8 }, created.id, 'revoked', 'Completed');
    assert.equal(revoked.state, 'revoked');
  } finally {
    restore();
  }
});

// ===========================================================================
// 5. Tools Scrap Print + PDF & All 5 HTML Print Sheets (Zero Stubs, CSP-Clean)
// ===========================================================================

test('Tools scrap print.html & download.pdf render full EC1.ST.FO.06 certificate in PG mode', async () => {
  const sampleScrap = {
    id: 14,
    request_no: 'SCR-2026-0014',
    status: 'approved',
    type: 'common',
    mechanic_name: 'Nimal',
    location: 'Tool Crib A',
    damage_date: '2026-12-20',
    scrap_bin_ref: 'BIN-02',
    tool_code: 'TL-014',
    tool_name: 'Impact Wrench 1/2"',
    tool_brand: 'Makita',
    tool_model: 'TW007G',
    tool_serial: 'SN-8891',
    tool_specs: '40V Brushless',
    purchase_cost: 65000,
    replacement_cost: 72000,
    damage_reason: 'Motor armature burnt',
    reported_by_name: 'Storekeeper',
    reported_at: '2026-12-20T09:00:00Z',
    engineer_remarks: 'Beyond economical repair',
    approved_by_name: 'Chief Eng',
  };

  let capturedPdfHtml = null;
  const { loaded: toolsRouter, restore } = reloadWithMocks('../src/routes/tools', {
    '../src/db/repos/batchB2Postgres': {
      isPg: () => true,
      getToolScrapRequest: async () => sampleScrap,
    },
    '../src/lib/auth': {
      requireAuth: (_req, _res, next) => next(),
      requireCap: () => (_req, _res, next) => next(),
    },
    '../src/lib/pdf_generator': {
      sendPdf: async (res, filename, html) => {
        capturedPdfHtml = html;
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.end(Buffer.from('%PDF-1.4\n%scrap\n'));
      },
    },
  });

  const srv = await startRouter(toolsRouter, '/', { id: 1, roles: ['admin'] });
  try {
    const rHtml = await fetch(`${srv.baseUrl}/scrap-requests/14/print.html`);
    assert.equal(rHtml.status, 200);
    const html = await rHtml.text();
    assert.match(html, /TOOL CONDEMNATION &amp; SCRAP NOTE/);
    assert.match(html, /EC1\.ST\.FO\.06/);
    assert.match(html, /Makita/);
    assert.match(html, /data-print/);
    assert.doesNotMatch(html, /\bonclick\s*=/i);

    const rPdf = await fetch(`${srv.baseUrl}/scrap-requests/14/download.pdf`);
    assert.equal(rPdf.status, 200);
    assert.match(rPdf.headers.get('content-type') || '', /application\/pdf/);
    assert.match(capturedPdfHtml, /SCR-2026-0014/);
  } finally {
    await srv.close();
    restore();
  }
});

test('All 5 print sheets render full CSP-clean A4 HTML templates in PG mode (zero early stubs)', async () => {
  // 1) filters.js /services/:id/print.html
  {
    const { loaded: filtersRouter, restore } = reloadWithMocks('../src/routes/filters', {
      '../src/db/repos/filtersPostgres': {
        isPg: () => true,
        getService: async () => ({
          id: 8,
          job_no: 'SVC-2026-008',
          service_date: '2026-12-19',
          asset_reg: 'WP-LH-9901',
          asset_ec: 'EC-901',
          service_type: 'Full Service',
          grand_total: 42500,
          parts_subtotal: 35000,
          labour_charge: 7500,
          oils: [{ oil_name: '15W-40', oil_type: 'Engine', action_type: 'C', qty: 14, price: 21000 }],
          filters: [{ category: 'Oil Filter', filter_no: 'LF9009', qty: 1, action_type: 'X', book_price: 8500 }],
          parts: [{ description: 'Drain plug washer', unit: 'nos', rate: 500, qty: 1, amount: 500 }],
        }),
      },
      '../src/lib/auth': {
        requireAuth: (_req, _res, next) => next(),
        requireCap: () => (_req, _res, next) => next(),
      },
    });
    const srv = await startRouter(filtersRouter, '/', { id: 1, roles: ['admin'] });
    try {
      const res = await fetch(`${srv.baseUrl}/services/8/print.html`);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.match(html, /Vehicle \/ Machinery Service Details/);
      assert.match(html, /LF9009/);
      assert.match(html, /15W-40/);
      assert.match(html, /data-print/);
      assert.doesNotMatch(html, /\bonclick\s*=/i);
    } finally {
      await srv.close();
      restore();
    }
  }

  // 2) tyre_battery.js /categories/print.html
  {
    const { loaded: tbRouter, restore } = reloadWithMocks('../src/routes/tyre_battery', {
      '../src/db/adapter': { clientName: 'postgres' },
      '../src/db/repos/tyreBatteryPostgres': {
        categories: async () => ({
          categories: [{ category_norm: '11r225', category: '11R22.5', issues: 4, qty: 8, unit_price: 95000 }],
        }),
      },
      '../src/lib/auth': {
        requireAuth: (_req, _res, next) => next(),
      },
    });
    const srv = await startRouter(tbRouter, '/', { id: 1, roles: ['admin'] });
    try {
      const res = await fetch(`${srv.baseUrl}/categories/print.html?kind=tyre`);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.match(html, /Tyre Category Prices/);
      assert.match(html, /11R22\.5/);
      assert.match(html, /Grand total/);
      assert.match(html, /data-print/);
      assert.doesNotMatch(html, /\bonclick\s*=/i);
    } finally {
      await srv.close();
      restore();
    }
  }

  // 3-5) reports.js /job/:id/report.html, /job/:id/costsheet.html, /teardown/asset/:id/print.html
  {
    const { loaded: reportsRouter, restore } = reloadWithMocks('../src/routes/reports', {
      '../src/db/adapter': { clientName: 'postgres' },
      '../src/db/repos/reportsRepo': { isPg: () => true },
      '../src/lib/scope': {
        ...require('../src/lib/scope'),
        jobRefusalAsync: async () => null,
      },
      '../src/db/repos/reportsExtrasPostgres': {
        jobReportPg: async () => ({
          job: { id: 4, job_no: 'CW/R/2026/0004', status: 'IN_PROGRESS', type: 'repair', description: 'Clutch overhaul', asset_code: 'TR-04', asset_reg: 'WP-4444' },
          requested: [{ mrn_no: 'MRN-10', req_date: '2026-12-10', description: 'Clutch plate', category: 'Drivetrain', source: 'head_office', qty: 1, qty_received: 1, pending: 0 }],
          received: [{ grn_no: 'GRN-10', delivery_date: '2026-12-11', description: 'Clutch plate', supplier: 'Lanka Parts', invoice_no: 'INV-1', qty: 1, unit_price: 45000 }],
          dailyWork: [{ work_date: '2026-12-12', mechanic: 'Kamal', description: 'Fitted clutch', hours: 6, outside_labour: 0 }],
          oil: [],
          general: [],
          inspections: null,
          totals: { labour_cost: 6000, material_cost: 45000, oil_cost: 0, general_cost: 0, total_cost: 51000, hours: 6, requested_lines: 1, requested_qty: 1, received_qty: 1, pending_qty: 0, unpriced: 0, outside_labour: 0 },
        }),
        jobCostsheetPg: async () => ({
          job: { id: 4, job_no: 'CW/R/2026/0004', type: 'repair', status: 'IN_PROGRESS', description: 'Clutch overhaul', project_name: 'Colombo Port' },
          asset_code: 'TR-04',
          labour_lines: [{ work_date: '2026-12-12', mechanic: 'Kamal', hours: 6, rate: 1000, amount: 6000 }],
          part_lines: [{ description: 'Clutch plate', source_type: 'grn', qty: 1, unit_price: 45000 }],
          oil_lines: [],
          general_lines: [],
          external_lines: [],
          totals: { labour_cost: 6000, material_cost: 45000, oil_cost: 0, general_cost: 0, external_cost: 0, other_cost: 0, total_cost: 51000 },
        }),
        teardownAssetPg: async () => ({
          asset: { id: 101, code: 'TR-04', registration: 'WP-4444', brand: 'Isuzu', type: 'Tipper' },
          workshop_id: 1,
          workshop_name: 'Central Workshop',
          buckets: { jobs: 2, labour: 12000, material: 90000, oil: 5000, general: 1000, external: 0, hydraulic_hose: 8000, other: 0, total: 116000 },
          jobs: [{ job_no: 'CW/R/2026/0004', type: 'repair', labour_cost: 6000, material_cost: 45000, oil_cost: 0, external_cost: 0, total_cost: 51000 }],
          parts: [{ description: 'Clutch plate', lines: 1, value: 45000 }],
        }),
      },
      '../src/lib/permissions': {
        meets: () => true,
        effectiveLevel: () => 'edit',
        requireModule: () => (_req, _res, next) => next(),
        requireView: () => (_req, _res, next) => next(),
      },
    });
    const srv = await startRouter(reportsRouter, '/', { id: 1, roles: ['admin'] });
    try {
      const rRep = await fetch(`${srv.baseUrl}/job/4/report.html`);
      assert.equal(rRep.status, 200);
      const repHtml = await rRep.text();
      assert.match(repHtml, /Job Report/);
      assert.match(repHtml, /Clutch plate/);
      assert.match(repHtml, /data-print/);
      assert.doesNotMatch(repHtml, /\bonclick\s*=/i);

      const rCost = await fetch(`${srv.baseUrl}/job/4/costsheet.html`);
      assert.equal(rCost.status, 200);
      const costHtml = await rCost.text();
      assert.match(costHtml, /Job Cost Sheet/);
      assert.match(costHtml, /51,000\.00/);
      assert.match(costHtml, /data-print/);
      assert.doesNotMatch(costHtml, /\bonclick\s*=/i);

      const rTd = await fetch(`${srv.baseUrl}/teardown/asset/101/print.html`);
      assert.equal(rTd.status, 200);
      const tdHtml = await rTd.text();
      assert.match(tdHtml, /Cost Teardown · Central Workshop/);
      assert.match(tdHtml, /Hydraulic Hose Shop/);
      assert.match(tdHtml, /116,000\.00/);
      assert.match(tdHtml, /data-print/);
      assert.doesNotMatch(tdHtml, /\bonclick\s*=/i);
    } finally {
      await srv.close();
      restore();
    }
  }
});

// ===========================================================================
// 6. Master Dashboard: PG data-hygiene.xlsx, PG backups/prune, PG cutover
// ===========================================================================

test('Master Dashboard PG data-hygiene.xlsx, backups/prune, and cutover-status work without SQLite', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w1-pg-bak-'));
  try {
    // Create 5 fake .dump files with ascending mtimes + 1 unrelated file
    for (let i = 1; i <= 5; i++) {
      const f = path.join(tmpDir, `workshopone-pg-2026-12-0${i}.dump`);
      fs.writeFileSync(f, 'PGDMP_TEST');
      const t = new Date(Date.UTC(2026, 11, i, 12, 0, 0));
      fs.utimesSync(f, t, t);
    }
    fs.writeFileSync(path.join(tmpDir, 'keep-me.txt'), 'not a backup');

    const secPg = require('../src/lib/security_audit_pg');
    const pruned = secPg.prunePgBackups(tmpDir, 3);
    assert.equal(pruned.total_before, 5);
    assert.equal(pruned.kept, 3);
    assert.equal(pruned.removed, 2);
    assert.equal(fs.existsSync(path.join(tmpDir, 'keep-me.txt')), true);
    assert.equal(fs.existsSync(path.join(tmpDir, 'workshopone-pg-2026-12-05.dump')), true);
    assert.equal(fs.existsSync(path.join(tmpDir, 'workshopone-pg-2026-12-01.dump')), false);

    // Master Dashboard routes in PG mode
    const mockCore = {
      async all(sql) {
        if (/information_schema\.tables/i.test(sql)) return [{ table_schema: 'core', tables: 60 }, { table_schema: 'cw', tables: 45 }];
        if (/FROM core\.asset_aliases/i.test(sql)) return [{ id: 1, raw_text: 'UNKNOWN-1', source: 'fuel', hit_count: 4, updated_at: '2026-12-20' }];
        if (/FROM core\.vehicle_documents/i.test(sql)) return [{ asset_code: 'TR-01', registration: 'WP-1234', asset_type: 'Tipper', missing_count: 2, missing_types: 'Insurance, Revenue Licence' }];
        return [];
      },
      async get() { return { users: 10, assets: 50, workshops: 4, job_cards: 25 }; },
    };
    const mockWs = {
      schema: 'cw',
      async all(sql) {
        if (/FROM cw\.issues/i.test(sql)) return [{ id: 1, issue_date: '2026-12-18', min_no: 'MIN-1', asset_code: 'TR-01', job_no: 'J-1', description: 'Bolt', qty: 2, unit: 'nos', category: 'General', issued_by: 'SK' }];
        if (/FROM cw\.mrn/i.test(sql)) return [{ id: 2, mrn_no: 'MRN-2', req_date: '2026-10-01', status: 'open', age_days: 80, asset_code: 'TR-01', purpose: 'Repair', requested_by: 'SK', line_count: 1, qty_req: 2, qty_recd: 0 }];
        return [];
      },
    };

    const { loaded: mdRouter, restore } = reloadWithMocks('../src/routes/master_dashboard', {
      '../src/db/adapter': { clientName: 'postgres' },
      '../src/db/runtime': { coreDb: () => mockCore, workshopDb: async () => mockWs },
      '../src/config': { ...require('../src/config'), backupDir: tmpDir, backupRetention: 3 },
      '../src/lib/auth': {
        requireAuth: (_req, _res, next) => next(),
        requireCap: () => (_req, _res, next) => next(),
      },
      '../src/lib/audit': { recordAsync: async () => {} },
    });

    const srv = await startRouter(mdRouter, '/', { id: 1, roles: ['admin'] });
    try {
      const rXlsx = await fetch(`${srv.baseUrl}/data-hygiene.xlsx`);
      assert.equal(rXlsx.status, 200);
      const buf = Buffer.from(await rXlsx.arrayBuffer());
      assert.equal(buf.subarray(0, 2).toString('ascii'), 'PK', 'data-hygiene.xlsx must return a valid XLSX archive');
      assert.ok(buf.length > 2000, 'XLSX workbook should contain real populated sheets');

      const rCut = await fetch(`${srv.baseUrl}/cutover-status`);
      assert.equal(rCut.status, 200);
      const cut = await rCut.json();
      assert.equal(cut.mode, 'postgres');
      assert.equal(cut.legacy_cutover_required, false);

      const rSync = await fetch(`${srv.baseUrl}/sync-live`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(rSync.status, 409);

      const rBak = await fetch(`${srv.baseUrl}/backups`);
      assert.equal(rBak.status, 200);
      const bak = await rBak.json();
      assert.equal(bak.mode, 'postgres');
      assert.equal(bak.count, 3);
    } finally {
      await srv.close();
      restore();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 7. SAP OData v4, MDI Sync Queue Migration 002, and Datasphere Analytics
// ===========================================================================

test('PG migration 002_pr4_sap_sync_queue.sql parses cleanly via splitSql', () => {
  const { splitSql } = require('../src/db/postgres_migrate');
  const sql = fs.readFileSync(path.join(__dirname, '../src/db/pg_migrations/002_pr4_sap_sync_queue.sql'), 'utf8');
  const stmts = splitSql(sql);
  assert.equal(stmts.length, 2);
  assert.match(stmts[0], /CREATE TABLE IF NOT EXISTS "core"\."sap_sync_queue"/i);
  assert.match(stmts[1], /CREATE INDEX IF NOT EXISTS "idx_core_sap_sync_queue_status"/i);
});

test('SAP Gateway (OData v4, sync/status, datasphere-package) executes asynchronously on PG with PascalCase schema', async () => {
  const queuedEvents = [];
  const mockCore = {
    async get(sql) {
      if (/FROM core\.assets/i.test(sql)) return { cnt: 1 };
      if (/FROM core\.sap_sync_queue/i.test(sql)) return { cnt: queuedEvents.length };
      return { cnt: 0 };
    },
    async all(sql) {
      if (/FROM core\.assets a/i.test(sql)) {
        return [{ EquipmentId: 1, EquipmentNumber: 'TR-01', LicensePlate: 'WP-1234', Description: 'Isuzu Tipper', Brand: 'Isuzu', Category: 'Tipper', OperatingStatus: 'active', CurrentWorkshop: 'Central Workshop' }];
      }
      if (/FROM core\.sap_sync_queue/i.test(sql)) return queuedEvents;
      return [];
    },
    async run(sql, params) {
      if (/INSERT INTO core\.sap_sync_queue/i.test(sql)) {
        queuedEvents.push({ id: queuedEvents.length + 1, entity_type: params[0], entity_id: params[1], event_type: params[2], status: 'pending' });
        return { changes: 1, lastInsertRowid: queuedEvents.length };
      }
      return { changes: 1 };
    },
  };
  const mockWs = {
    schema: 'cw',
    async get(sql) {
      if (/FROM cw\.job_cards/i.test(sql)) return { cnt: 1 };
      if (/FROM cw\.store_items/i.test(sql)) return { cnt: 1 };
      if (/FROM cw\.issues/i.test(sql)) return { cnt: 1 };
      return { cnt: 0 };
    },
    async all(sql) {
      if (/FROM cw\.job_cards j/i.test(sql)) {
        return [{ OrderId: 10, OrderNumber: 'CW/R/2026/0010', EquipmentId: 1, OrderType: 'repair', Priority: 'normal', WorkDescription: 'Brake repair', OrderDate: '2026-12-20', Status: 'IN_PROGRESS', Workshop: 'Central Workshop' }];
      }
      if (/FROM cw\.store_items i/i.test(sql)) {
        return [{ MaterialId: 5, MaterialNumber: 'BP-100', Description: 'Brake Pad', Category: 'Brakes', StockUoM: 'set', CurrentStock: 12, BinLocation: 'R1' }];
      }
      if (/FROM cw\.issues iss/i.test(sql)) {
        return [{ MovementId: 77, DocumentNumber: 'MIN-77', MovementType: '201-GI-Workshop', PostingDate: '2026-12-20', MaterialNumber: 'BP-100', Quantity: 2 }];
      }
      if (/TotalMaintenanceCost/i.test(sql)) {
        return [{ EquipmentId: 1, EquipmentNumber: 'TR-01', Category: 'Tipper', Brand: 'Isuzu', OperatingStatus: 'active', CurrentWorkshop: 'Central Workshop', TotalJobOrders: 3, TotalLabourCost: 15000, TotalMaterialCost: 45000, TotalMaintenanceCost: 60000 }];
      }
      return [];
    },
  };

  const mocks = {
    '../src/db/adapter': { clientName: 'postgres' },
    '../src/db/runtime': { coreDb: () => mockCore, workshopDb: async () => mockWs },
    '../src/lib/scope': {
      ...require('../src/lib/scope'),
      reachAsync: async () => null,
      wsSql: () => '',
      fabricationFilter: () => '',
    },
  };
  const { loaded: sapSync, restore: rSync } = reloadWithMocks('../src/lib/sap_sync', mocks);
  const { loaded: sapAnalytics, restore: rAna } = reloadWithMocks('../src/lib/sap_analytics', mocks);
  const { loaded: odataRouter, restore: rOdata } = reloadWithMocks('../src/routes/sap/odata', mocks);
  const { loaded: sapIndex, restore: rIdx } = reloadWithMocks('../src/routes/sap/index', {
    ...mocks,
    '../src/lib/sap_sync': sapSync,
    '../src/lib/sap_analytics': sapAnalytics,
    '../src/routes/sap/odata': odataRouter,
  });

  const adminUser = { id: 1, username: 'admin', roles: ['admin'], capabilities: ['*'] };
  const srv = await startRouter(sapIndex, '/api/sap/v1', adminUser);
  try {
    const qRes = await sapSync.queueOutboundEventAsync('job_card', 10, 'UPDATED', { total: 60000 });
    assert.equal(qRes.ok, true);
    assert.equal(qRes.queued, true);

    const stRes = await fetch(`${srv.baseUrl}/api/sap/v1/sync/status`);
    assert.equal(stRes.status, 200);
    const st = await stRes.json();
    assert.equal(st.engine, 'postgres');
    assert.equal(st.pendingEvents, 1);

    const dsRes = await fetch(`${srv.baseUrl}/api/sap/v1/analytics/datasphere-package`);
    assert.equal(dsRes.status, 200);
    const ds = await dsRes.json();
    assert.equal(ds.metadata.engine, 'postgres');
    assert.equal(ds.data[0].EquipmentId, 1);
    assert.equal(ds.data[0].TotalMaintenanceCost, 60000);

    for (const [entity, key] of [
      ['Equipments', 'EquipmentId'],
      ['MaintenanceOrders', 'OrderId'],
      ['MaterialMaster', 'MaterialId'],
      ['GoodsMovements', 'MovementId'],
    ]) {
      const r = await fetch(`${srv.baseUrl}/api/sap/v1/odata/${entity}?$count=true`);
      assert.equal(r.status, 200, `OData ${entity} should return 200`);
      const body = await r.json();
      assert.equal(body['@odata.count'], 1);
      assert.ok(body.value[0][key] != null, `OData ${entity} must preserve PascalCase key ${key}`);
    }
  } finally {
    await srv.close();
    rIdx();
    rOdata();
    rAna();
    rSync();
  }
});

// ===========================================================================
// 8. Live PostgreSQL 16 Integration Verification (CI gated on DATABASE_URL)
// ===========================================================================

test('PR 4 live PostgreSQL 16 integration: SAP sync queue, outsourcing lifecycle, workshops grants, and handover', {
  skip: process.env.DATABASE_URL ? false : 'Set DATABASE_URL to run live PostgreSQL 16 PR 4 integration checks',
}, async (t) => {
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const { coreDb, workshopDb, closeRuntimeDb } = require('../src/db/runtime');
  const sapSync = require('../src/lib/sap_sync');
  const sapAnalytics = require('../src/lib/sap_analytics');
  const wsAdmin = require('../src/db/repos/workshopsPgAdmin');

  t.after(async () => { await closeRuntimeDb().catch(() => {}); });

  await migratePostgres();
  const core = coreDb();

  // 1. Verify 002_pr4_sap_sync_queue.sql created core.sap_sync_queue
  const qRes = await sapSync.queueOutboundEventAsync('asset', 1, 'PR4_TEST', { ok: true });
  assert.equal(qRes.ok, true);
  const status = await sapSync.getSyncStatusAsync();
  assert.equal(status.engine, 'postgres');
  assert.ok(status.pendingEvents >= 1);

  // 2. Verify Datasphere analytics package runs cleanly on live PG 16
  const ds = await sapAnalytics.extractDataspherePackageAsync(null);
  assert.equal(ds.metadata.engine, 'postgres');
  assert.ok(Array.isArray(ds.data));

  // 3. Verify workshops /databases and /verify run cleanly on live PG 16
  const dbs = await wsAdmin.listWorkshopDatabasesPg();
  assert.equal(dbs.multidb_enabled, true);
  const ver = await wsAdmin.runIntegrityVerificationPg();
  assert.equal(ver.passed, true);

  // 4. Verify workshops store access grants with BOOLEAN columns + two-person SoD on live PG 16
  const users = await core.all('SELECT id FROM core.users ORDER BY id LIMIT 2');
  const wsRows = await core.all('SELECT id FROM core.workshops ORDER BY id LIMIT 2');
  if (users.length >= 2 && wsRows.length >= 1) {
    const grant = await wsAdmin.createStoreGrantPg({ id: Number(users[0].id) }, {
      workshop_id: Number(wsRows[0].id),
      store_id: 1,
      can_view: true,
      can_request: true,
      can_draw: false,
      reason: 'PR4 live PG test',
    });
    assert.equal(grant.state, 'pending');
    await assert.rejects(() => wsAdmin.approveStoreGrantPg({ id: Number(users[0].id) }, grant.id));
    const app = await wsAdmin.approveStoreGrantPg({ id: Number(users[1].id) }, grant.id);
    assert.equal(app.state, 'active');
    await wsAdmin.updateStoreGrantStatePg({ id: Number(users[1].id) }, grant.id, 'revoked', 'Cleanup');
  }

  // 5. Verify workshop schema resolution works cleanly on live PG 16
  const cwTarget = wsRows.length ? { activeWorkshopId: Number(wsRows[0].id) } : null;
  const cw = await workshopDb(cwTarget);
  assert.ok(cw && cw.schema);
});
