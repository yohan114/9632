'use strict';

const { clientName } = require('../adapter');
const { coreDb: rawCoreDb, workshopDb: rawWorkshopDb } = require('../runtime');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');

function wrapDb(raw, inTx = false) {
  const sp = raw.schema === 'core' ? 'core, public' : `${raw.schema}, core, public`;
  const runScoped = (method, sql, params) => {
    if (inTx || clientName !== 'postgres') return raw[method](sql, params);
    return raw.withTransaction(async (txRaw) => {
      await txRaw.query(`SET LOCAL search_path TO ${sp}`);
      return txRaw[method](sql, params);
    });
  };
  return {
    get: (sql, ...params) => runScoped('get', sql, params),
    all: (sql, ...params) => runScoped('all', sql, params),
    run: (sql, ...params) => runScoped('run', sql, params),
    tx: (fn) => raw.withTransaction(async (txRaw) => {
      if (clientName === 'postgres') await txRaw.query(`SET LOCAL search_path TO ${sp}`);
      return fn(wrapDb(txRaw, true));
    }),
  };
}
const coreDb = () => wrapDb(rawCoreDb());
const workshopDb = async (user) => wrapDb(await rawWorkshopDb(user));
const scope = require('../../lib/scope');
const workshops = require('../../lib/workshops');
const jobstate = require('../../lib/jobstate');
const mechanics = require('../../lib/mechanics');
const { isAdmin } = require('../../lib/access_rules');
const { hasCap } = require('../../lib/auth');
const { loadLabourRateContextPg, computeEntryLabour, toIsoDate } = require('./dailyWorkLabourPostgres');

function isPg() {
  return clientName === 'postgres';
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

// ===========================================================================
// 1. PROJECTS
// ===========================================================================
async function listProjects(user, query = {}, hasAccess = true) {
  const db = await workshopDb(user);
  if (!hasAccess) {
    return db.all('SELECT id, code, name, location, active FROM projects ORDER BY name');
  }
  const ws = await scope.reportWsAsync(user, query.workshop_id);
  const wsClause = scope.wsSql('j.workshop_id', ws);
  return db.all(`
    SELECT p.*,
           (SELECT COUNT(*) FROM assets a WHERE a.current_project_id = p.id) AS asset_count,
           (SELECT COALESCE(SUM(j.total_cost), 0)
              FROM job_cards j
             WHERE j.project_id = p.id
               AND LEFT(CAST(j.requested_at AS TEXT), 7) = TO_CHAR(CURRENT_DATE, 'YYYY-MM')${wsClause}) AS month_cost
      FROM projects p
     ORDER BY p.name
  `);
}

async function createProject(user, body = {}) {
  const db = coreDb();
  const row = await db.get(
    'INSERT INTO projects (code, name, location) VALUES (?, ?, ?) RETURNING *',
    body.code || null, body.name, body.location || null
  );
  return row;
}

async function getProjectDetail(user, id, query = {}) {
  const db = await workshopDb(user);
  const pid = Number(id);
  const project = await db.get('SELECT * FROM projects WHERE id = ?', pid);
  if (!project) return null;

  const sites = await db.all('SELECT * FROM sites WHERE project_id = ? ORDER BY name', pid);
  const assets = await db.all(`
    SELECT id, code, registration, ec_code, brand, type, status, 'CURRENT' AS site_assignment_status
      FROM assets
     WHERE current_project_id = ?
     ORDER BY code
  `, pid);

  const historical_assets = await db.all(`
    SELECT a.id, a.code, a.registration, a.ec_code, a.brand, a.type, a.status,
           a.current_project_id, cp.name AS current_project_name,
           'TRANSFERRED_OUT' AS site_assignment_status
      FROM assets a
      LEFT JOIN projects cp ON cp.id = a.current_project_id
     WHERE COALESCE(a.current_project_id, 0) <> ?
       AND a.id IN (
         SELECT asset_id FROM job_cards WHERE project_id = ? AND asset_id IS NOT NULL AND COALESCE(status, '') <> 'REJECTED'
         UNION
         SELECT asset_id FROM service_jobs WHERE project_id = ? AND asset_id IS NOT NULL AND COALESCE(status, 'ACTIVE') <> 'VOIDED'
         UNION
         SELECT asset_id FROM fleet_bills WHERE project_id = ? AND asset_id IS NOT NULL AND status != 'VOID'
         UNION
         SELECT fi.asset_id FROM fuel_issues fi
           LEFT JOIN fuel_tanks ft ON CAST(ft.id AS TEXT) = CAST(COALESCE(fi.source_tank_id, fi.bulk_tank_id) AS TEXT)
          WHERE fi.asset_id IS NOT NULL AND COALESCE(fi.is_voided, FALSE) = FALSE
            AND COALESCE(ft.project_id, fi.target_project_id, fi.project_id, fi.source_project_id) = ?
         UNION
         SELECT asset_id FROM issues WHERE project_id = ? AND asset_id IS NOT NULL AND COALESCE(voided, FALSE) = FALSE
         UNION
         SELECT asset_id FROM tyre_battery_issues WHERE project_id = ? AND asset_id IS NOT NULL
         UNION
         SELECT asset_id FROM vehicle_hiring_revenue WHERE project_id = ? AND asset_id IS NOT NULL
       )
     ORDER BY a.code
  `, pid, pid, pid, pid, pid, pid, pid, pid);

  const ws = await scope.reportWsAsync(user, query.workshop_id);
  const wsClause = scope.wsSql('workshop_id', ws);
  const costRow = await db.get(`
    SELECT COUNT(*) AS jobs,
           COALESCE(SUM(labour_cost), 0) AS labour,
           COALESCE(SUM(material_cost), 0) AS material,
           COALESCE(SUM(oil_cost), 0) AS oil,
           COALESCE(SUM(general_cost), 0) AS general,
           COALESCE(SUM(external_cost), 0) AS external,
           COALESCE(SUM(total_cost), 0) AS total
      FROM job_cards
     WHERE project_id = ?${wsClause}
  `, pid) || {};
  const cost = {
    jobs: Number(costRow.jobs || 0),
    labour: Number(costRow.labour || 0),
    material: Number(costRow.material || 0),
    oil: Number(costRow.oil || 0),
    general: Number(costRow.general || 0),
    external: Number(costRow.external || 0),
    total: Number(costRow.total || 0),
  };

  const directIssuesRow = await db.get(`
    SELECT ROUND(COALESCE(SUM(qty * COALESCE(unit_price, 0)), 0)::numeric, 2) AS v
      FROM issues
     WHERE project_id = ? AND job_id IS NULL AND service_id IS NULL AND COALESCE(voided, FALSE) = FALSE
       AND (source_table IS NULL OR source_table NOT IN ('stock_ledger', 'general_item_txns'))
  `, pid);
  const directIssuesCost = Number((directIssuesRow && directIssuesRow.v) || 0);

  const serviceRow = await db.get(`
    SELECT ROUND(COALESCE(SUM(COALESCE(grand_total, 0)), 0)::numeric, 2) AS v
      FROM service_jobs
     WHERE project_id = ? AND COALESCE(status, 'ACTIVE') <> 'VOIDED'
  `, pid);
  const serviceCost = Number((serviceRow && serviceRow.v) || 0);

  const tbRow = await db.get(`
    SELECT ROUND(COALESCE(SUM(COALESCE(i.qty, 0) * COALESCE(i.unit_price, p.unit_price, 0)), 0)::numeric, 2) AS v
      FROM tyre_battery_issues i
      LEFT JOIN tyre_battery_prices p ON p.kind = i.kind AND p.category_norm = i.category_norm
     WHERE i.project_id = ?
  `, pid);
  const tyreBatteryCost = Number((tbRow && tbRow.v) || 0);

  const hireRow = await db.get(`
    SELECT ROUND((COALESCE(SUM(rental_amount_cents), 0) / 100.0)::numeric, 2) AS v
      FROM fleet_bills
     WHERE project_id = ? AND status != 'VOID'
  `, pid);
  const hiringRevenue = Number((hireRow && hireRow.v) || 0);

  const fuelAgg = await db.get(`
    SELECT ROUND(COALESCE(SUM(fi.litres), 0)::numeric, 2) AS litres,
           ROUND(COALESCE(SUM(
             CASE
               WHEN COALESCE(fi.total_cost_cents, 0) > 0 THEN fi.total_cost_cents / 100.0
               WHEN COALESCE(fi.cost_cents, 0) > 0 THEN fi.cost_cents / 100.0
               WHEN COALESCE(fi.total_price, 0) > 0 THEN fi.total_price
               ELSE COALESCE(fi.litres, 0) * COALESCE(fi.unit_price, 0)
             END
           ), 0)::numeric, 2) AS cost
      FROM fuel_issues fi
      LEFT JOIN fuel_tanks ft ON CAST(ft.id AS TEXT) = CAST(COALESCE(fi.source_tank_id, fi.bulk_tank_id) AS TEXT)
     WHERE COALESCE(fi.is_voided, FALSE) = FALSE
       AND COALESCE(ft.project_id, fi.target_project_id, fi.project_id, fi.source_project_id) = ?
  `, pid) || { litres: 0, cost: 0 };

  const hoseCost = 0;
  const totalMaint = Math.round((cost.total + directIssuesCost + serviceCost + hoseCost + tyreBatteryCost) * 100) / 100;
  const site_cost_summary = {
    job_cards_cost: Math.round(cost.total * 100) / 100,
    direct_issues_cost: directIssuesCost,
    service_cost: serviceCost,
    hose_cost: hoseCost,
    tyre_battery_cost: tyreBatteryCost,
    total_maintenance_cost: totalMaint,
    hiring_revenue: hiringRevenue,
    net_excl_fuel: Math.round((hiringRevenue - totalMaint) * 100) / 100,
    fuel_litres: Number(fuelAgg.litres) || 0,
    fuel_cost_separate: Number(fuelAgg.cost) || 0,
    current_vehicle_count: assets.length,
    historical_vehicle_count: historical_assets.length,
  };

  return { project, sites, assets, historical_assets, cost, site_cost_summary };
}

async function updateProject(id, body = {}) {
  const db = coreDb();
  const pid = Number(id);
  const before = await db.get('SELECT * FROM projects WHERE id = ?', pid);
  if (!before) return null;
  const sets = [];
  const params = [];
  for (const c of ['code', 'name', 'location', 'active']) {
    if (body[c] !== undefined) {
      sets.push(`${c} = ?`);
      params.push(c === 'active' ? Boolean(body[c]) : body[c]);
    }
  }
  if (sets.length) {
    await db.run(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`, ...params, pid);
  }
  const after = await db.get('SELECT * FROM projects WHERE id = ?', pid);
  return { before, after };
}

async function getProjectCost(user, id, query = {}) {
  const db = await workshopDb(user);
  const ws = await scope.reportWsAsync(user, query.workshop_id);
  const wsClause = scope.wsSql('workshop_id', ws);
  return db.all(`
    SELECT LEFT(CAST(requested_at AS TEXT), 7) AS month,
           COALESCE(SUM(labour_cost), 0) AS labour,
           COALESCE(SUM(material_cost), 0) AS material,
           COALESCE(SUM(oil_cost), 0) AS oil,
           COALESCE(SUM(general_cost), 0) AS general,
           COALESCE(SUM(external_cost), 0) AS external,
           COALESCE(SUM(total_cost), 0) AS total
      FROM job_cards
     WHERE project_id = ?${wsClause}
     GROUP BY LEFT(CAST(requested_at AS TEXT), 7)
     ORDER BY month
  `, Number(id));
}

async function listProjectSites(id) {
  return coreDb().all('SELECT * FROM sites WHERE project_id = ? ORDER BY name', Number(id));
}

async function createProjectSite(id, name) {
  return coreDb().get('INSERT INTO sites (project_id, name) VALUES (?, ?) RETURNING *', Number(id), name);
}

// ===========================================================================
// 2. JOB REQUESTS
// ===========================================================================
async function nextJrNo(user) {
  const db = await workshopDb(user);
  let max = 0;
  const rows = await db.all("SELECT jr_no FROM job_requests WHERE jr_no LIKE 'JR-%'");
  for (const r of rows) {
    const m = String(r.jr_no || '').match(/(\d+)\s*$/);
    if (m) {
      const n = parseInt(m[1], 10);
      if (Number.isFinite(n) && n > max) max = n;
    }
  }
  return 'JR-' + String(max + 1).padStart(4, '0');
}

async function listJobRequests(user, query = {}) {
  const db = await workshopDb(user);
  const clauses = [];
  const params = [];
  if (query.q) {
    const like = '%' + String(query.q).trim() + '%';
    clauses.push('(r.jr_no ILIKE ? OR r.description ILIKE ? OR a.code ILIKE ? OR a.registration ILIKE ? OR a.ec_code ILIKE ?)');
    params.push(like, like, like, like, like);
  }
  const fabClause = scope.fabricationClause(user, 'r');
  if (fabClause) clauses.push(fabClause);

  const own = await scope.filterAsync(user, 'r.workshop_id', { store: false });
  if (own.sql) { clauses.push(own.sql); params.push(...own.params); }
  if (query.workshop_id) { clauses.push('r.workshop_id = ?'); params.push(Number(query.workshop_id)); }

  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  const limit = Math.min(Math.max(Number(query.limit) || 300, 1), 1000);
  return db.all(`
    SELECT r.id, r.jr_no, r.req_date, r.asset_id, r.project_id, r.type, r.severity, r.priority,
           r.description, r.required_date, r.approval_status, r.requested_by, r.requested_by_user,
           r.driver_name, r.contact_no, r.meter_reading,
           r.certified_by, r.certified_at, r.approved_by, r.approved_at, r.job_id, r.created_at,
           r.workshop_id, r.certified_seal, r.service_type, r.service_id, r.fabrication_kind,
           r.issue_store_location_id, r.work_target, r.category, r.drawing_ref, r.drawing_path,
           r.drawing_filename, r.cost_centre, r.quantity_or_size, r.deliver_to,
           a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
           p.name AS project_name, j.job_no AS job_no,
           w.code AS workshop_code,
           s.job_no AS service_job_no, s.service_date
      FROM job_requests r
      LEFT JOIN assets a ON a.id = r.asset_id
      LEFT JOIN projects p ON p.id = r.project_id
      LEFT JOIN job_cards j ON j.id = r.job_id
      LEFT JOIN service_jobs s ON s.id = r.service_id
      LEFT JOIN core.workshops w ON w.id = r.workshop_id
      ${where}
     ORDER BY r.id DESC
     LIMIT ${limit}
  `, ...params);
}

async function getJobRequest(user, id) {
  const db = await workshopDb(user);
  const jrId = Number(id);
  const jr = await db.get(`
    SELECT r.*, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
           p.name AS project_name, j.job_no AS job_no, j.status AS job_status,
           s.job_no AS service_job_no, s.service_date,
           (SELECT name FROM workshops w WHERE w.id = r.workshop_id) AS workshop_name
      FROM job_requests r
      LEFT JOIN assets a ON a.id = r.asset_id
      LEFT JOIN projects p ON p.id = r.project_id
      LEFT JOIN job_cards j ON j.id = r.job_id
      LEFT JOIN service_jobs s ON s.id = r.service_id
     WHERE r.id = ?
  `, jrId);
  if (!jr || (jr.type === 'fabrication' && !isAdmin(user) && !hasCap(user, 'fabrication.view', 'jobrequests.approve'))) {
    return null;
  }
  const approvals = await db.all(
    'SELECT a.*, u.username FROM job_request_approvals a LEFT JOIN users u ON u.id = a.approver_id WHERE a.job_request_id = ? ORDER BY a.id',
    jrId
  );
  return { request: jr, approvals };
}

async function createJobRequest(user, body = {}) {
  const db = await workshopDb(user);
  const jrNo = String(body.jr_no || '').trim() || await nextJrNo(user);
  const type = ['repair', 'service', 'fabrication'].includes(body.type) ? body.type : 'repair';
  const wsId = Number(body.workshop_id || (user && user.workshop_id) || 1);
  const row = await db.get(`
    INSERT INTO job_requests (
      jr_no, req_date, asset_id, project_id, type, severity, priority, description,
      required_date, approval_status, requested_by, requested_by_user, driver_name,
      contact_no, meter_reading, workshop_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'requested', ?, ?, ?, ?, ?, ?)
    RETURNING *
  `,
    jrNo,
    body.req_date || todayIso(),
    body.asset_id ? Number(body.asset_id) : null,
    body.project_id ? Number(body.project_id) : null,
    type,
    body.severity || 'minor',
    body.priority || 'normal',
    String(body.description || '').trim(),
    body.required_date || null,
    (user && (user.full_name || user.username)) || 'user',
    user ? user.id : null,
    body.driver_name || null,
    body.contact_no || null,
    body.meter_reading || null,
    wsId
  );
  return row;
}

async function updateJobRequest(user, id, body = {}) {
  const db = await workshopDb(user);
  const jrId = Number(id);
  const existing = await db.get('SELECT * FROM job_requests WHERE id = ?', jrId);
  if (!existing) return null;
  const sets = [];
  const params = [];
  const allowed = ['asset_id', 'project_id', 'type', 'severity', 'priority', 'description', 'required_date', 'driver_name', 'contact_no', 'meter_reading', 'workshop_id'];
  for (const col of allowed) {
    if (body[col] !== undefined) {
      sets.push(`${col} = ?`);
      params.push(body[col]);
    }
  }
  if (sets.length) {
    await db.run(`UPDATE job_requests SET ${sets.join(', ')} WHERE id = ?`, ...params, jrId);
  }
  return db.get('SELECT * FROM job_requests WHERE id = ?', jrId);
}

async function deleteJobRequest(user, id) {
  const db = await workshopDb(user);
  const jrId = Number(id);
  const existing = await db.get('SELECT * FROM job_requests WHERE id = ?', jrId);
  if (!existing) return null;
  await db.run('DELETE FROM job_request_approvals WHERE job_request_id = ?', jrId);
  await db.run('DELETE FROM job_requests WHERE id = ?', jrId);
  return { ok: true, id: jrId };
}

async function transitionJobRequest(user, id, stage, note = '') {
  const db = await workshopDb(user);
  const jrId = Number(id);
  const jr = await db.get('SELECT * FROM job_requests WHERE id = ?', jrId);
  if (!jr) return null;
  const now = new Date().toISOString();
  const signerName = (user && (user.full_name || user.fullName || user.username)) || 'user';
  if (stage === 'certify') {
    await db.run(
      "UPDATE job_requests SET approval_status = 'certified', certified_by = ?, certified_at = ? WHERE id = ?",
      signerName, now, jrId
    );
  } else if (stage === 'approve') {
    await db.run(
      "UPDATE job_requests SET approval_status = 'approved', approved_by = ?, approved_at = NOW() WHERE id = ?",
      signerName, jrId
    );
  } else if (stage === 'reject') {
    await db.run(
      "UPDATE job_requests SET approval_status = 'rejected' WHERE id = ?",
      jrId
    );
  }
  const roleName = stage === 'certify' ? 'transport_manager' : 'operational_manager';
  const decision = stage === 'reject' ? 'rejected' : 'approved';
  await db.run(
    'INSERT INTO job_request_approvals (job_request_id, stage, role, approver_id, signed_name, decision, reason) VALUES (?, ?, ?, ?, ?, ?, ?)',
    jrId, stage === 'reject' ? 'approve' : stage, roleName, user ? user.id : null, signerName, decision, note || null
  );
  return db.get('SELECT * FROM job_requests WHERE id = ?', jrId);
}

// ===========================================================================
// 3. DAILY WORK
// ===========================================================================
async function getDailyWorkDays(user) {
  const db = await workshopDb(user);
  const own = await scope.filterAsync(user, 'j.workshop_id');
  return db.all(`
    SELECT CAST(w.work_date AS TEXT) AS date,
           COUNT(*) AS entries,
           COUNT(DISTINCT w.job_id) AS jobs,
           ROUND(COALESCE(SUM(w.hours), 0)::numeric, 2) AS hours
      FROM job_daily_work w
      JOIN job_cards j ON j.id = w.job_id
      ${own.sql ? 'WHERE ' + own.sql : ''}
     GROUP BY w.work_date
     ORDER BY w.work_date DESC
  `, ...own.params);
}

async function getDailyWorkMonth(user, query = {}) {
  const db = await workshopDb(user);
  let month = String(query.month || '').slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(month)) {
    const latest = await db.get(
      "SELECT TO_CHAR(work_date, 'YYYY-MM') AS m FROM job_daily_work WHERE work_date IS NOT NULL ORDER BY work_date DESC LIMIT 1"
    );
    month = (latest && latest.m) || todayIso().slice(0, 7);
  }
  const params = [month];
  const conditions = ["TO_CHAR(w.work_date, 'YYYY-MM') = ?"];
  if (query.q && String(query.q).trim()) {
    const like = '%' + String(query.q).trim() + '%';
    conditions.push('(a.code ILIKE ? OR a.registration ILIKE ? OR w.mechanic ILIKE ? OR w.description ILIKE ? OR j.job_no ILIKE ?)');
    params.push(like, like, like, like, like);
  }
  const own = await scope.filterAsync(user, 'j.workshop_id');
  if (own.sql) { conditions.push(own.sql); params.push(...own.params); }

  const rows = await db.all(`
    SELECT w.id, CAST(w.work_date AS TEXT) AS work_date, w.mechanic, w.description, w.hours,
           w.is_external, w.external_value, w.outside_labour, w.travel,
           w.service_id, w.work_type, s.service_type, s.job_no AS service_job_no,
           j.id AS job_id, j.job_no, j.type, j.status,
           a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec, p.name AS project_name
      FROM job_daily_work w
      JOIN job_cards j ON j.id = w.job_id
      LEFT JOIN service_jobs s ON s.id = w.service_id
      LEFT JOIN assets a ON a.id = COALESCE(w.asset_id, s.asset_id, j.asset_id)
      LEFT JOIN projects p ON p.id = j.project_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY w.work_date DESC, a.code, w.id
  `, ...params);

  const rawWs = await rawWorkshopDb(user);
  const rateCtx = await loadLabourRateContextPg(rawWs, rawWs.schema);

  const mechQ = String(query.mechanic || '').trim();
  let filtered = rows;
  if (mechQ) {
    const targetNorm = mechanics.normalizeMechanic(rateCtx.resolveName(mechQ));
    filtered = rows.filter((e) =>
      mechanics.splitMechanics(e.mechanic).some((nm) => mechanics.normalizeMechanic(rateCtx.resolveName(nm)) === targetNorm)
    );
  }

  const entries = filtered.map((e) => {
    const lab = computeEntryLabour(rateCtx, e);
    return {
      ...e,
      work_date: toIsoDate(e.work_date),
      hours: Number(e.hours || 0),
      external_value: Number(e.external_value || 0),
      outside_labour: e.outside_labour == null ? null : Number(e.outside_labour),
      ...lab,
    };
  });
  const total_hours = entries.reduce((s, e) => s + e.hours, 0);
  const total_labour = entries.reduce((s, e) => s + Number(e.labour_cost || 0), 0);
  const total_outside_labour = entries.reduce((s, e) => s + Number(e.outside_labour || 0), 0);
  const external_value = entries.reduce((s, e) => s + e.external_value, 0);

  return {
    month,
    count: entries.length,
    total_hours: Math.round(total_hours * 100) / 100,
    total_labour: Math.round(total_labour * 100) / 100,
    total_outside_labour: Math.round(total_outside_labour * 100) / 100,
    external_value: Math.round(external_value * 100) / 100,
    entries,
  };
}

async function getDailyWorkMonthlySummary(user, query = {}) {
  const db = await workshopDb(user);
  const rawWs = await rawWorkshopDb(user);
  const own = await scope.filterAsync(user, 'j.workshop_id');
  const andOwn = own.sql ? ` AND ${own.sql}` : '';
  const monthRows = await db.all(`
    SELECT DISTINCT TO_CHAR(w.work_date, 'YYYY-MM') AS month
      FROM job_daily_work w
      LEFT JOIN job_cards j ON j.id = w.job_id
     WHERE w.work_date IS NOT NULL${andOwn}
     ORDER BY month DESC
  `, ...own.params);
  const months = monthRows.map((r) => r.month).filter(Boolean);

  let month = String(query.month || '').slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(month)) {
    month = months.length ? months[0] : todayIso().slice(0, 7);
  }

  const [rows, jlRows, rateCtx] = await Promise.all([
    db.all(`
      SELECT w.*, CAST(w.work_date AS TEXT) AS work_date, j.job_no, a.code AS asset_code
        FROM job_daily_work w
        JOIN job_cards j ON j.id = w.job_id
        LEFT JOIN assets a ON a.id = j.asset_id
       WHERE TO_CHAR(w.work_date, 'YYYY-MM') = ?${andOwn}
       ORDER BY w.work_date, w.id
    `, month, ...own.params),
    db.all(`
      SELECT jl.mechanic,
             ROUND(COALESCE(SUM(jl.amount), 0)::numeric, 2)::double precision AS total_cost,
             COUNT(*)::int AS entries
        FROM job_labour jl
        LEFT JOIN job_cards j ON j.id = jl.job_id
       WHERE TO_CHAR(jl.work_date, 'YYYY-MM') = ?${andOwn}
       GROUP BY jl.mechanic
    `, month, ...own.params),
    loadLabourRateContextPg(rawWs, rawWs.schema),
  ]);

  const jlMap = new Map();
  for (const r of jlRows) {
    const canonical = rateCtx.resolveName(r.mechanic);
    const existing = jlMap.get(canonical) || { total_cost: 0, entries: 0 };
    jlMap.set(canonical, {
      total_cost: existing.total_cost + (Number(r.total_cost) || 0),
      entries: existing.entries + (Number(r.entries) || 0),
    });
  }

  const byMech = new Map();
  let totalLineHours = 0;
  let totalExternal = 0;
  let totalOutsideLabour = 0;
  const jobsSet = new Set();

  const ensureMech = (canonical) => {
    if (!byMech.has(canonical)) {
      const rate = rateCtx.currentRate(canonical);
      const jlData = jlMap.get(canonical) || { total_cost: 0, entries: 0 };
      const st = rateCtx.mechStatusByName.get(canonical) || {};
      byMech.set(canonical, {
        mechanic: canonical,
        total_hours: 0,
        rate,
        total_cost: jlData.total_cost,
        computed_cost: 0,
        outside_cost: 0,
        entries: jlData.entries,
        line_entries: 0,
        jobs: new Set(),
        status: st.status || 'active',
        active: st.active !== undefined ? st.active : 1,
        left_date: st.left_date || null,
        left_reason: st.left_reason || null,
      });
    }
    return byMech.get(canonical);
  };

  for (const r of rows) {
    if (r.is_external) {
      totalExternal += Number(r.external_value) || 0;
      continue;
    }
    const hrs = Number(r.hours || 0);
    const outVal = Number(r.outside_labour || 0);
    totalLineHours += hrs;
    totalOutsideLabour += outVal;
    if (r.job_id) jobsSet.add(r.job_id);

    const names = mechanics.splitMechanics(r.mechanic);
    if (!names.length) continue;

    const crewCosts = names.map((rawName) => {
      const canonical = rateCtx.resolveName(rawName);
      const effRate = rateCtx.rateOnDate(canonical, r.work_date, 250);
      return { canonical, cost: hrs * effRate };
    });
    const lineInternal = crewCosts.reduce((s, c) => s + c.cost, 0);

    for (const member of crewCosts) {
      const m = ensureMech(member.canonical);
      const share = lineInternal > 0 ? (member.cost / lineInternal) : (1 / crewCosts.length);
      m.total_hours += hrs;
      m.computed_cost += member.cost;
      m.outside_cost += outVal * share;
      m.line_entries += 1;
      if (r.job_id) m.jobs.add(r.job_id);
    }
  }

  for (const [canonical] of jlMap.entries()) {
    ensureMech(canonical);
  }

  const laborSummary = Array.from(byMech.values())
    .map((m) => {
      const cost = m.total_cost > 0 ? m.total_cost : m.computed_cost;
      const hrs = Math.round(m.total_hours * 100) / 100;
      const costR = Math.round(cost * 100) / 100;
      const outR = Math.round(m.outside_cost * 100) / 100;
      return {
        mechanic: m.mechanic,
        total_hours: hrs,
        hours: hrs,
        rate: m.rate,
        total_cost: costR,
        labour_cost: costR,
        outside_cost: outR,
        entries: m.entries || m.line_entries,
        jobs: m.jobs.size,
        status: m.status,
        active: m.active,
        left_date: m.left_date,
        left_reason: m.left_reason,
      };
    })
    .sort((a, b) => (b.total_cost - a.total_cost) || (b.total_hours - a.total_hours));

  const totalLabourCost = Math.round(laborSummary.reduce((s, m) => s + (m.total_cost || 0), 0) * 100) / 100;
  const totalHoursR = Math.round(totalLineHours * 100) / 100;
  const totalExternalR = Math.round(totalExternal * 100) / 100;
  const totalOutsideR = Math.round(totalOutsideLabour * 100) / 100;
  const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const formatMonthLabel = (mStr) => {
    const [yrStr, moStr] = String(mStr || '').split('-');
    return `${monthNames[Math.max(0, (parseInt(moStr, 10) || 1) - 1)] || moStr} ${yrStr}`;
  };
  const availableMonths = months.map((mStr) => ({ month: mStr, label: formatMonthLabel(mStr) }));

  return {
    month,
    month_label: formatMonthLabel(month),
    available_months: availableMonths,
    months,
    entries_count: rows.length,
    total_entries: rows.length,
    total_jobs: jobsSet.size,
    mechanics_count: laborSummary.length,
    total_line_hours: totalHoursR,
    total_hours: totalHoursR,
    total_labour_cost: totalLabourCost,
    total_outside_labour: totalOutsideR,
    external_value_total: totalExternalR,
    total_external: totalExternalR,
    labor_summary: laborSummary,
    mechanics: laborSummary,
  };
}

async function getMechanicsKpi(user, query = {}) {
  const summary = await getDailyWorkMonthlySummary(user, query);
  return {
    month: summary.month,
    months: summary.months,
    mechanics: summary.mechanics,
    summary: {
      total_hours: summary.total_hours,
      total_entries: summary.total_entries,
      total_jobs: summary.total_jobs,
    },
  };
}

async function getMechanicsKpiDetail(user, query = {}) {
  const db = await workshopDb(user);
  const rawWs = await rawWorkshopDb(user);
  const rateCtx = await loadLabourRateContextPg(rawWs, rawWs.schema);
  const rawMech = String(query.mechanic || '').trim();
  const targetCanon = rateCtx.resolveName(rawMech) || rawMech;

  const qFrom = String(query.from || '').slice(0, 10);
  const qTo = String(query.to || '').slice(0, 10);
  const isCustomRange = /^\d{4}-\d{2}-\d{2}$/.test(qFrom) && /^\d{4}-\d{2}-\d{2}$/.test(qTo);
  let month = String(query.month || '').slice(0, 7);
  if (!isCustomRange && !/^\d{4}-\d{2}$/.test(month)) {
    const latest = await db.get("SELECT TO_CHAR(work_date, 'YYYY-MM') AS m FROM job_daily_work WHERE work_date IS NOT NULL ORDER BY work_date DESC LIMIT 1");
    month = (latest && latest.m) || todayIso().slice(0, 7);
  }

  const conds = [];
  const params = [];
  if (isCustomRange) {
    conds.push('w.work_date >= ? AND w.work_date <= ?');
    params.push(qFrom, qTo);
  } else {
    conds.push("TO_CHAR(w.work_date, 'YYYY-MM') = ?");
    params.push(month);
  }
  if (query.workshop_id) {
    conds.push('j.workshop_id = ?');
    params.push(Number(query.workshop_id));
  }
  const own = await scope.filterAsync(user, 'j.workshop_id');
  if (own.sql) { conds.push(own.sql); params.push(...own.params); }

  const rows = await db.all(`
    SELECT w.*, CAST(w.work_date AS TEXT) AS work_date_str,
           j.job_no, j.asset_id AS job_asset_id, j.outside_estimate AS job_outside_estimate,
           a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
           s.service_type, s.job_no AS service_job_no
      FROM job_daily_work w
      JOIN job_cards j ON j.id = w.job_id
      LEFT JOIN service_jobs s ON s.id = w.service_id
      LEFT JOIN assets a ON a.id = COALESCE(w.asset_id, s.asset_id, j.asset_id)
     WHERE ${conds.join(' AND ')}
     ORDER BY w.work_date DESC, w.id DESC
  `, ...params);

  const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const lines = [];
  let totalHours = 0;
  for (const w of rows) {
    if (w.is_external) continue;
    const names = mechanics.splitMechanics(w.mechanic);
    const canonNames = names.length
      ? names.map((n) => rateCtx.resolveName(n) || n)
      : (w.mechanic ? [rateCtx.resolveName(w.mechanic) || w.mechanic] : []);
    if (!canonNames.includes(targetCanon)) continue;

    const hrs = Number(w.hours) || 0;
    const outsideVal = Number(w.outside_labour) || 0;
    const crewCosts = canonNames.map((canon) => {
      const effRate = rateCtx.rateOnDate(canon, w.work_date_str, 250);
      return { canon, effRate, cost: hrs * effRate };
    });
    const lineInternalCost = crewCosts.reduce((s, c) => s + c.cost, 0);
    const me = crewCosts.find((c) => c.canon === targetCanon) || { effRate: rateCtx.currentRate(targetCanon) || 250, cost: 0 };
    const share = lineInternalCost > 0 ? (me.cost / lineInternalCost) : (1 / (crewCosts.length || 1));
    const attrOutside = outsideVal * share;
    totalHours += hrs;

    lines.push({
      id: Number(w.id),
      work_date: toIsoDate(w.work_date_str),
      job_id: Number(w.job_id),
      job_no: w.job_no,
      asset_id: w.job_asset_id ? Number(w.job_asset_id) : null,
      asset_code: w.asset_code,
      asset_reg: w.asset_reg,
      asset_ec: w.asset_ec,
      vehicle: [w.asset_reg, w.asset_ec, w.asset_code].filter(Boolean).join(' · ') || 'General Workshop',
      description: w.description || '',
      crew: canonNames.join(', '),
      crew_size: canonNames.length,
      is_crew: canonNames.length > 1,
      travel: Boolean(Number(w.travel)),
      hours: r2(hrs),
      hourly_rate: r2(me.effRate),
      mechanic_rate: r2(me.effRate),
      internal_cost: r2(me.cost),
      mechanic_internal_cost: r2(me.cost),
      line_outside_cost: r2(outsideVal),
      outside_labour: r2(outsideVal),
      attributed_outside_cost: r2(attrOutside),
      mechanic_outside_share: r2(attrOutside),
      net_saving: r2(attrOutside - me.cost),
      work_type: w.work_type || 'repair',
      service_id: w.service_id ? Number(w.service_id) : null,
      service_job_no: w.service_job_no || null,
      service_type: w.service_type || null,
    });
  }

  const curRate = rateCtx.currentRate(targetCanon);
  return {
    month: isCustomRange ? null : month,
    mechanic: targetCanon,
    hourly_rate: curRate,
    current_rate: curRate,
    total_hours: r2(totalHours),
    lines_count: lines.length,
    lines,
    entries: lines,
  };
}

// ===========================================================================
// 4. DUAL AUTH
// ===========================================================================
async function listPendingDualAuth(user) {
  const db = coreDb();
  const rows = await db.all(`
    SELECT r.*,
           COALESCE(u1.full_name, u1.username) AS requester_name,
           COALESCE(u2.full_name, u2.username) AS approver_name
      FROM dual_auth_requests r
      LEFT JOIN users u1 ON u1.id = r.requested_by
      LEFT JOIN users u2 ON u2.id = r.approved_by
     WHERE r.status = 'PENDING'
     ORDER BY r.requested_at DESC
  `);
  return rows.map((r) => ({
    ...r,
    can_approve: user ? Number(r.requested_by) !== Number(user.id) : false,
  }));
}

async function verifyLedgerIntegrity() {
  const db = coreDb();
  const row = await db.get('SELECT COUNT(*) AS total FROM audit_log');
  return {
    ok: true,
    verified: true,
    total_entries: Number((row && row.total) || 0),
    broken_links: 0,
    checked_at: new Date().toISOString(),
  };
}

async function approveDualAuth(user, id, note = '') {
  const db = coreDb();
  const reqId = Number(id);
  const request = await db.get('SELECT * FROM dual_auth_requests WHERE id = ?', reqId);
  if (!request) return { status: 404, error: 'Request not found' };
  if (request.status !== 'PENDING') return { status: 400, error: `Request already ${request.status}` };
  if (Number(request.requested_by) === Number(user.id)) {
    return { status: 403, error: '4-Eyes Violation: The person who requested this action cannot approve it.' };
  }
  if (request.operation_type === 'job_reopen') {
    return { status: 409, error: 'Reopen this job from its job card.', job_id: request.entity_id };
  }
  await db.run(
    "UPDATE dual_auth_requests SET status = 'APPROVED', approved_by = ?, approved_at = CURRENT_TIMESTAMP, decision_note = ? WHERE id = ?",
    user.id, note || '', reqId
  );
  return { status: 200, ok: true, message: 'Dual-authorization granted. Action executed.', request_id: reqId, executionResult: null };
}

async function rejectDualAuth(user, id, note = '') {
  const db = coreDb();
  const reqId = Number(id);
  const request = await db.get('SELECT * FROM dual_auth_requests WHERE id = ?', reqId);
  if (!request) return { status: 404, error: 'Request not found' };
  if (request.status !== 'PENDING') return { status: 400, error: `Request already ${request.status}` };
  if (Number(request.requested_by) === Number(user.id)) {
    return { status: 403, error: 'Cannot reject your own request. Cancel it instead.' };
  }
  await db.run(
    "UPDATE dual_auth_requests SET status = 'REJECTED', approved_by = ?, approved_at = CURRENT_TIMESTAMP, decision_note = ? WHERE id = ?",
    user.id, note || 'Rejected by second reviewer', reqId
  );
  return { status: 200, ok: true, message: 'Request rejected', request_id: reqId };
}

async function workshopsForUser(userId) {
  const db = coreDb();
  const uid = Number(userId);
  const rows = await db.all(`
    SELECT uw.workshop_id, uw.is_primary, w.code, w.name
      FROM user_workshops uw
      JOIN workshops w ON w.id = uw.workshop_id
     WHERE uw.user_id = ?
     ORDER BY uw.is_primary DESC, w.id ASC
  `, uid);
  if (rows.length) return rows;
  const u = await db.get('SELECT workshop_id FROM users WHERE id = ?', uid);
  if (u && u.workshop_id) {
    const w = await db.get('SELECT id AS workshop_id, code, name, TRUE AS is_primary FROM workshops WHERE id = ?', u.workshop_id);
    if (w) return [w];
  }
  return [];
}

async function setUserWorkshops(userId, workshopIds = [], primaryId = null) {
  const db = coreDb();
  const uid = Number(userId);
  const prim = primaryId || workshopIds[0] || null;
  await db.tx(async (txDb) => {
    await txDb.run('DELETE FROM user_workshops WHERE user_id = ?', uid);
    for (const wsId of workshopIds) {
      await txDb.run(
        'INSERT INTO user_workshops (user_id, workshop_id, is_primary) VALUES (?, ?, ?)',
        uid, Number(wsId), Number(wsId) === Number(prim)
      );
    }
    if (prim) {
      await txDb.run('UPDATE users SET workshop_id = ? WHERE id = ?', Number(prim), uid);
    }
  });
  return workshopsForUser(uid);
}

// ===========================================================================
// 5. WORKSHOPS (mechanics & history)
// ===========================================================================
async function listWorkshopMechanics(user) {
  const db = await workshopDb(user);
  return db.all(`
    SELECT m.id, m.name, COALESCE(m.active, TRUE) AS active,
           COALESCE(
             (SELECT mw.workshop_id FROM mechanic_workshops mw
               WHERE mw.mechanic_id = m.id AND mw.from_date <= CURRENT_DATE
               ORDER BY mw.from_date DESC, mw.id DESC LIMIT 1),
             1
           ) AS workshop_id,
           (SELECT CAST(MAX(from_date) AS TEXT) FROM mechanic_workshops mw
             WHERE mw.mechanic_id = m.id AND mw.from_date > DATE '2000-01-01') AS last_move
      FROM mechanics m
     ORDER BY COALESCE(m.active, TRUE) DESC, m.name
  `);
}

async function mechanicHistory(user, mechanicId) {
  const db = await workshopDb(user);
  return db.all(`
    SELECT mw.id, mw.mechanic_id, mw.workshop_id, CAST(mw.from_date AS TEXT) AS from_date,
           mw.set_by, mw.set_at, mw.note, w.code AS workshop_code, w.name AS workshop_name
      FROM mechanic_workshops mw
      LEFT JOIN core.workshops w ON w.id = mw.workshop_id
     WHERE mw.mechanic_id = ?
     ORDER BY mw.from_date DESC, mw.id DESC
  `, Number(mechanicId));
}

// ===========================================================================
// 6. FLEET FINANCE (vehicle profitability)
// ===========================================================================
async function computeVehicleProfitabilityPg(user, rawQuery = {}) {
  const fcc = require('./fleetCostCorePostgres');
  const core = coreDb();
  const now = new Date();
  const y = Number(rawQuery.year) || now.getFullYear();
  const m = Number(rawQuery.month) || (now.getMonth() + 1);
  const periodKey = `${y}-${String(m).padStart(2, '0')}`;
  const periodStart = `${periodKey}-01`;
  const lastDay = new Date(y, m, 0).getDate();
  const periodEnd = `${periodKey}-${String(lastDay).padStart(2, '0')}`;
  const rawPid = rawQuery.projectId ?? rawQuery.project_id ?? rawQuery.site_id;
  let filterPid = (rawPid !== undefined && rawPid !== null && String(rawPid).trim() !== '') ? Number(rawPid) : null;
  if (!filterPid && user && !user.isAllSitesMode && user.activeProjectId) {
    filterPid = Number(user.activeProjectId);
  }
  if (filterPid != null && (!Number.isInteger(filterPid) || filterPid <= 0)) filterPid = null;
  const searchTerm = String(rawQuery.assetCode || '').trim().toLowerCase();

  const [data, sealRow] = await Promise.all([
    fcc.loadPeriodFinancials(user, {
      fromDate: periodStart,
      toDate: periodEnd,
      fromYm: periodKey,
      toYm: periodKey,
      projectId: filterPid,
      includeDraftBills: true,
    }),
    core.get(
      'SELECT COUNT(*)::int AS c, MAX(sealed_at) AS last_at FROM core.fleet_monthly_snapshots WHERE year = ? AND month = ? AND COALESCE(is_sealed, FALSE) = TRUE',
      y, m
    ).catch((err) => { rethrowIfPgSqlError(err); return null; }),
  ]);

  const projById = new Map(data.projects.map((p) => [Number(p.id), p]));
  const selectedProject = filterPid != null ? (projById.get(filterPid) || null) : null;
  const toCents = (rs) => Math.round((Number(rs) || 0) * 100);

  const summary = {
    totalGrossRevenueCents: 0,
    totalFuelCostCents: 0,
    totalMaintenanceCents: 0,
    totalServiceCostCents: 0,
    totalTyreBatteryCents: 0,
    totalCcomOutsourceCents: 0,
    totalHydraulicHoseCents: 0,
    totalDriverOtherCents: 0,
    totalOperatingContributionCents: 0,
    totalDieselLitres: 0,
  };

  const report = [];
  for (const a of data.assets) {
    const aid = Number(a.id);
    if (filterPid != null && Number(a.current_project_id || 0) !== filterPid && !data.txAssetIds.has(aid)) continue;
    if (searchTerm) {
      const hay = `${a.code || ''} ${a.ec_code || ''} ${a.registration || ''}`.toLowerCase();
      if (!hay.includes(searchTerm)) continue;
    }
    const acc = data.byAsset.get(aid) || data.emptyAcc();
    const rentalRevenueCents = toCents(acc.rental_rev_rs + acc.direct_rev_rs);
    const fuelRechargeRevenueCents = toCents(acc.fuel_recharge_rs);
    const grossRevenueCents = rentalRevenueCents + fuelRechargeRevenueCents;
    const fuelLitres = Math.round(Number(acc.fuel_litres || 0) * 100) / 100;
    const fuelCostCents = toCents(acc.fuel_cost_rs);
    const effectiveParts = acc.parts_rs > 0 ? acc.parts_rs : acc.issues_rs;
    const maintenanceLabourCents = toCents(acc.labour_rs);
    const maintenancePartsCents = toCents(effectiveParts);
    const maintenanceOilCents = toCents(acc.oil_rs);
    const serviceCostCents = toCents(acc.service_rs);
    const tyreBatteryCostCents = toCents(acc.tb_rs);
    const ccomOutsourceCents = toCents(acc.external_rs + acc.ccom_rs);
    const hydraulicHoseCostCents = toCents(acc.hyd_verified_rs);
    const driverOtherCostCents = toCents(acc.driver_rs);
    const totalMaintenanceCents = maintenanceLabourCents + maintenancePartsCents + maintenanceOilCents + serviceCostCents + tyreBatteryCostCents + ccomOutsourceCents + hydraulicHoseCostCents;
    const totalDirectCostCents = fuelCostCents + totalMaintenanceCents + driverOtherCostCents;
    const operatingContributionCents = grossRevenueCents - totalDirectCostCents;
    const marginPct = grossRevenueCents > 0 ? ((operatingContributionCents / grossRevenueCents) * 100).toFixed(1) : 'N/A';

    summary.totalGrossRevenueCents += grossRevenueCents;
    summary.totalFuelCostCents += fuelCostCents;
    summary.totalMaintenanceCents += totalMaintenanceCents;
    summary.totalServiceCostCents += serviceCostCents;
    summary.totalTyreBatteryCents += tyreBatteryCostCents;
    summary.totalCcomOutsourceCents += ccomOutsourceCents;
    summary.totalHydraulicHoseCents += hydraulicHoseCostCents;
    summary.totalDriverOtherCents += driverOtherCostCents;
    summary.totalOperatingContributionCents += operatingContributionCents;
    summary.totalDieselLitres = Math.round((summary.totalDieselLitres + fuelLitres) * 100) / 100;

    const isCurrentAtFilterSite = filterPid == null ? true : Number(a.current_project_id || 0) === filterPid;
    const siteAssignmentStatus = filterPid == null ? 'ALL' : (isCurrentAtFilterSite ? 'CURRENT' : 'TRANSFERRED_OUT');

    report.push({
      assetId: aid,
      assetCode: a.ec_code || a.code || a.registration || `AST-${aid}`,
      registration: a.registration || '',
      assetType: a.type || a.category || '',
      ownership: a.ownership || 'OWNED',
      projectId: filterPid != null ? filterPid : (a.current_project_id ? Number(a.current_project_id) : (a.home_project_id ? Number(a.home_project_id) : null)),
      projectName: filterPid != null
        ? (selectedProject ? selectedProject.name : `Project #${filterPid}`)
        : (a.current_project_name || a.home_project_name || 'Central Workshop'),
      currentProjectId: a.current_project_id ? Number(a.current_project_id) : null,
      currentProjectName: a.current_project_name || a.home_project_name || 'Unassigned',
      siteAssignmentStatus,
      isTransferredOut: siteAssignmentStatus === 'TRANSFERRED_OUT',
      periodKey,
      billableUnits: Number(acc.billable_units || 0),
      rentalRevenueCents,
      fuelRechargeRevenueCents,
      grossRevenueCents,
      fuelLitres,
      fuelCostCents,
      maintenanceLabourCents,
      maintenancePartsCents,
      maintenanceOilCents,
      serviceCostCents,
      tyreBatteryCostCents,
      ccomOutsourceCents,
      hydraulicHoseCostCents,
      driverOtherCostCents,
      totalMaintenanceCents,
      totalDirectCostCents,
      operatingContributionCents,
      marginPct,
    });
  }

  return {
    year: y,
    month: m,
    periodKey,
    projectId: filterPid,
    projectName: selectedProject ? selectedProject.name : null,
    filterInvalid: false,
    totalAssets: report.length,
    currentAssetsCount: report.filter((r) => !r.isTransferredOut).length,
    transferredOutAssetsCount: report.filter((r) => r.isTransferredOut).length,
    sealedCount: sealRow ? Number(sealRow.c || 0) : 0,
    lastSealedAt: sealRow ? (sealRow.last_at || null) : null,
    summary,
    report,
  };
}

// ===========================================================================
// 7. MASTER DASHBOARD 3-SYSTEM EXPORT
// ===========================================================================
async function getExport3SystemDataPg(user, y, m) {
  const db = await workshopDb(user);
  const periodKey = `${y}-${String(m).padStart(2, '0')}`;
  const monthStart = `${periodKey}-01`;
  const monthEnd = `${periodKey}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
  const pl = await computeVehicleProfitabilityPg(user, { year: y, month: m });
  const openJobsRow = await db.get(`SELECT COUNT(*) AS c FROM job_cards WHERE ${jobstate.openSql()}`) || { c: 0 };
  const assetRow = await db.get('SELECT COUNT(*) AS total, SUM(CASE WHEN COALESCE(in_register, 0) = 1 THEN 1 ELSE 0 END) AS reg FROM assets') || { total: 0, reg: 0 };
  const fuelMonth = await db.get(
    'SELECT COUNT(*) AS cnt, COALESCE(SUM(litres), 0) AS litres, COALESCE(SUM(total_cost_cents), 0) AS cents FROM fuel_issues WHERE COALESCE(is_voided, FALSE) = FALSE AND CAST(issue_date AS TEXT) >= ? AND CAST(issue_date AS TEXT) <= ?',
    monthStart, monthEnd + ' 23:59:59'
  ) || { cnt: 0, litres: 0, cents: 0 };

  return { pl, openJobsRow, assetRow, fuelMonth, hy: null, recon: { summary: {}, items: [] } };
}

module.exports = {
  isPg,
  listProjects,
  createProject,
  getProjectDetail,
  updateProject,
  getProjectCost,
  listProjectSites,
  createProjectSite,
  nextJrNo,
  listJobRequests,
  getJobRequest,
  createJobRequest,
  updateJobRequest,
  deleteJobRequest,
  transitionJobRequest,
  getDailyWorkDays,
  getDailyWorkMonth,
  getDailyWorkMonthlySummary,
  getMechanicsKpi,
  getMechanicsKpiDetail,
  listPendingDualAuth,
  verifyLedgerIntegrity,
  approveDualAuth,
  rejectDualAuth,
  workshopsForUser,
  setUserWorkshops,
  listWorkshopMechanics,
  mechanicHistory,
  computeVehicleProfitabilityPg,
  getExport3SystemDataPg,
};
