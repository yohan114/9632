'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

function loadWithStubs({ allHandler, getHandler, wsId = 1 }) {
  const runtimePath = require.resolve(path.join(__dirname, '..', 'src', 'db', 'runtime.js'));
  const scopePath = require.resolve(path.join(__dirname, '..', 'src', 'lib', 'scope.js'));
  const targetPath = require.resolve(path.join(__dirname, '..', 'src', 'db', 'repos', 'reportsExtrasPostgres.js'));

  const origRuntime = require.cache[runtimePath];
  const origScope = require.cache[scopePath];
  const origTarget = require.cache[targetPath];

  const fakeWs = {
    schema: 'cw',
    all: async (sql, params = []) => allHandler(sql, params),
    get: async (sql, params = []) => (getHandler ? getHandler(sql, params) : null),
  };

  require.cache[runtimePath] = {
    id: runtimePath,
    filename: runtimePath,
    loaded: true,
    exports: {
      workshopDb: async () => fakeWs,
      coreDb: () => fakeWs,
    },
  };

  require.cache[scopePath] = {
    id: scopePath,
    filename: scopePath,
    loaded: true,
    exports: {
      reportWsAsync: async () => wsId,
    },
  };

  delete require.cache[targetPath];
  const mod = require(targetPath);

  const restore = () => {
    if (origRuntime) require.cache[runtimePath] = origRuntime;
    else delete require.cache[runtimePath];
    if (origScope) require.cache[scopePath] = origScope;
    else delete require.cache[scopePath];
    if (origTarget) require.cache[targetPath] = origTarget;
    else delete require.cache[targetPath];
  };

  return { mod, restore };
}

test('dailyProgressPg groups work rows by job_id with mechanics[] and tasks[], matches case-insensitive closed/pending, and joins requested/received', async () => {
  const { mod, restore } = loadWithStubs({
    allHandler: async (sql) => {
      if (sql.includes('SELECT w.id, CAST(w.work_date AS TEXT)')) {
        return [
          {
            id: 1,
            work_date: '2026-12-17',
            job_id: 101,
            job_no: 'JC-0101',
            asset_code: 'HEX-17',
            asset_reg: 'WP-1234',
            asset_ec: 'EC-17',
            mechanic: 'Ruwan, Anura',
            description: 'Replaced hydraulic hose',
            hours: 4.5,
            is_external: false,
            external_value: 0,
          },
          {
            id: 2,
            work_date: '2026-12-17',
            job_id: 101,
            job_no: 'JC-0101',
            asset_code: 'HEX-17',
            asset_reg: 'WP-1234',
            asset_ec: 'EC-17',
            mechanic: 'Ruwan',
            description: 'Pressure tested boom',
            hours: 2,
            is_external: true,
            external_value: 3500,
          },
        ];
      }
      if (sql.includes('FROM cw.job_labour jl')) {
        return [{ job_id: 101, mechanic: 'Ruwan', hours: 6.5, rate: 1000, amount: 6500 }];
      }
      if (sql.includes('FROM cw.issues i')) {
        return [{ id: 1, description: 'Hydraulic Seal', qty: 2, unit_price: 500, total_cost: 1000, job_no: 'JC-0101', asset_code: 'HEX-17' }];
      }
      if (sql.includes('FROM cw.stock_ledger sl')) {
        return [{ id: 1, product: 'HYD-68', unit: 'L', qty: 20, unit_price: 900, asset_code: 'HEX-17', job_no: 'JC-0101' }];
      }
      if (sql.includes('FROM cw.grn g')) {
        return [{ id: 20, grn_no: 'GRN-01', mrn_no: 'MRN-2026-001', asset_code: 'HEX-17', description: 'O-Ring Kit', qty: 2, supplier: 'ABC Hydraulics', source: 'local_purchase', unit_price: 1500 }];
      }
      if (sql.includes("LOWER(COALESCE(j.status, '')) IN ('closed', 'completed')")) {
        return [{ id: 101, job_no: 'JC-0101', asset_code: 'HEX-17', asset_reg: 'WP-1234', asset_ec: 'EC-17', status: 'closed', description: 'Hydraulic leak', total_cost: 12000 }];
      }
      if (sql.includes('LEFT(CAST(j.requested_at AS TEXT), 10) = ?')) {
        return [{ id: 102, job_no: 'JC-0102', asset_code: 'LB-02', asset_reg: '', asset_ec: 'EC-02', status: 'open', description: 'Starter motor' }];
      }
      if (sql.includes('FROM cw.mrn_lines ml')) {
        return [{ id: 10, mrn_no: 'MRN-2026-001', asset_code: 'HEX-17', description: 'O-Ring Kit', category: 'Hydraulics', qty: 2, source: 'head_office' }];
      }
      if (sql.includes("NOT IN ('closed', 'completed', 'rejected', 'cancelled')")) {
        return [{ id: 102, job_no: 'JC-0102', asset_code: 'LB-02', asset_reg: '', asset_ec: 'EC-02', status: 'in_progress', description: 'Starter motor', since: '2026-12-10', age_days: 7, last_work: '2026-12-16' }];
      }
      return [];
    },
    getHandler: async (sql) => {
      if (sql.includes('COUNT(*)::int AS c')) return { c: 42 };
      if (sql.includes('FROM core.workshops')) return { name: 'Central Workshop' };
      return null;
    },
  });

  try {
    const req = { user: { id: 1, role: 'admin' }, query: { date: '2026-12-17' } };
    const rep = await mod.dailyProgressPg(req);

    assert.equal(rep.date, '2026-12-17');
    assert.equal(rep.jobs.length, 1);
    assert.equal(rep.jobs[0].job_no, 'JC-0101');
    assert.deepEqual(rep.jobs[0].mechanics, ['Ruwan', 'Anura']);
    assert.equal(rep.jobs[0].tasks.length, 2);
    assert.equal(rep.jobs[0].tasks[0].description, 'Replaced hydraulic hose');
    assert.equal(rep.jobs[0].tasks[1].description, 'Pressure tested boom');
    assert.equal(rep.jobs[0].hours, 6.5);
    assert.equal(rep.jobs[0].labour, 6500);
    assert.equal(rep.jobs[0].external_value, 3500);

    assert.equal(rep.closed.length, 1);
    assert.equal(rep.opened.length, 1);
    assert.equal(rep.pending.length, 1);
    assert.equal(rep.pending[0].age_days, 7);
    assert.equal(rep.pending[0].last_work, '2026-12-16');

    assert.equal(rep.requested.length, 1);
    assert.equal(rep.requested[0].mrn_no, 'MRN-2026-001');
    assert.equal(rep.requested[0].description, 'O-Ring Kit');

    assert.equal(rep.received.length, 1);
    assert.equal(rep.received[0].supplier, 'ABC Hydraulics');
    assert.equal(rep.received[0].unit_price, 1500);

    assert.equal(rep.totals.jobs, 1);
    assert.equal(rep.totals.hours, 6.5);
    assert.equal(rep.totals.labour, 6500);
    assert.equal(rep.totals.material, 1000);
    assert.equal(rep.totals.oil, 18000);
    assert.equal(rep.totals.external, 3500);
    assert.equal(rep.totals.grand, 29000);
    assert.equal(rep.totals.open_total, 42);
    assert.equal(rep.totals.received_value, 3000);

    const html = await mod.dailyProgressPrintHtmlPg(req, '2026-12-17');
    assert.match(html, /Daily Progress 2026-12-17/);
    assert.match(html, /JC-0101/);
    assert.match(html, /Ruwan, Anura/);
    assert.match(html, /MRN-2026-001/);
    assert.match(html, /ABC Hydraulics/);
  } finally {
    restore();
  }
});
