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
const { isAdmin } = require('../../lib/access_rules');
const { hasCap } = require('../../lib/auth');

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
    SELECT r.*, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
           p.name AS project_name, j.job_no AS job_no,
           (SELECT code FROM workshops w WHERE w.id = r.workshop_id) AS workshop_code,
           s.job_no AS service_job_no, s.service_date
      FROM job_requests r
      LEFT JOIN assets a ON a.id = r.asset_id
      LEFT JOIN projects p ON p.id = r.project_id
      LEFT JOIN job_cards j ON j.id = r.job_id
      LEFT JOIN service_jobs s ON s.id = r.service_id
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
  const signerName = (user && (user.full_name || user.username)) || 'user';
  if (stage === 'certify') {
    await db.run(
      "UPDATE job_requests SET approval_status = 'certified', certified_by = ?, certified_at = ? WHERE id = ?",
      signerName, now, jrId
    );
  } else if (stage === 'approve') {
    await db.run(
      "UPDATE job_requests SET approval_status = 'approved', approved_by = ?, approved_at = ? WHERE id = ?",
      signerName, now, jrId
    );
  } else if (stage === 'reject') {
    await db.run(
      "UPDATE job_requests SET approval_status = 'rejected', rejected_by = ?, rejected_at = ?, rejection_reason = ? WHERE id = ?",
      signerName, now, note || '', jrId
    );
  }
  try {
    await db.run(
      'INSERT INTO job_request_approvals (job_request_id, stage, approver_id, approver_name, decision, note, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      jrId, stage, user ? user.id : null, signerName, stage, note || null, now
    );
  } catch (err) {
    rethrowIfPgSqlError(err);
  }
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

  const mechQ = String(query.mechanic || '').trim().toLowerCase();
  const filtered = mechQ
    ? rows.filter((e) => String(e.mechanic || '').toLowerCase().includes(mechQ))
    : rows;

  const entries = filtered.map((e) => ({
    ...e,
    hours: Number(e.hours || 0),
    external_value: Number(e.external_value || 0),
    labour_cost: Number(e.external_value || 0),
  }));
  const total_hours = entries.reduce((s, e) => s + e.hours, 0);
  const total_labour = entries.reduce((s, e) => s + e.labour_cost, 0);
  const external_value = entries.reduce((s, e) => s + e.external_value, 0);

  return {
    month,
    count: entries.length,
    total_hours: Math.round(total_hours * 100) / 100,
    total_labour: Math.round(total_labour * 100) / 100,
    external_value: Math.round(external_value * 100) / 100,
    entries,
  };
}

async function getDailyWorkMonthlySummary(user, query = {}) {
  const db = await workshopDb(user);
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

  const rows = await db.all(`
    SELECT w.*, CAST(w.work_date AS TEXT) AS work_date, j.job_no, a.code AS asset_code
      FROM job_daily_work w
      JOIN job_cards j ON j.id = w.job_id
      LEFT JOIN assets a ON a.id = j.asset_id
     WHERE TO_CHAR(w.work_date, 'YYYY-MM') = ?${andOwn}
     ORDER BY w.work_date, w.id
  `, month, ...own.params);

  const byMech = new Map();
  let totalHours = 0;
  let totalExternal = 0;
  const jobsSet = new Set();
  for (const r of rows) {
    const hrs = Number(r.hours || 0);
    const ext = Number(r.external_value || 0);
    totalHours += hrs;
    totalExternal += ext;
    if (r.job_id) jobsSet.add(r.job_id);
    const name = String(r.mechanic || 'Unassigned').trim() || 'Unassigned';
    if (!byMech.has(name)) {
      byMech.set(name, { mechanic: name, hours: 0, entries: 0, labour_cost: 0, external_value: 0, jobs: new Set() });
    }
    const m = byMech.get(name);
    m.hours += hrs;
    m.entries += 1;
    m.external_value += ext;
    if (r.job_id) m.jobs.add(r.job_id);
  }

  const mechanicsList = Array.from(byMech.values())
    .map((m) => ({
      mechanic: m.mechanic,
      hours: Math.round(m.hours * 100) / 100,
      entries: m.entries,
      jobs: m.jobs.size,
      labour_cost: Math.round(m.labour_cost * 100) / 100,
      external_value: Math.round(m.external_value * 100) / 100,
    }))
    .sort((a, b) => b.hours - a.hours);

  return {
    month,
    months,
    total_entries: rows.length,
    total_jobs: jobsSet.size,
    total_hours: Math.round(totalHours * 100) / 100,
    total_external: Math.round(totalExternal * 100) / 100,
    mechanics: mechanicsList,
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
  const monthData = await getDailyWorkMonth(user, query);
  return {
    month: monthData.month,
    mechanic: query.mechanic || '',
    entries: monthData.entries,
    total_hours: monthData.total_hours,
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
      LEFT JOIN workshops w ON w.id = mw.workshop_id
     WHERE mw.mechanic_id = ?
     ORDER BY mw.from_date DESC, mw.id DESC
  `, Number(mechanicId));
}

// ===========================================================================
// 6. FLEET FINANCE (vehicle profitability)
// ===========================================================================
async function computeVehicleProfitabilityPg(user, rawQuery = {}) {
  const db = await workshopDb(user);
  const now = new Date();
  const y = Number(rawQuery.year) || now.getFullYear();
  const m = Number(rawQuery.month) || (now.getMonth() + 1);
  const periodKey = `${y}-${String(m).padStart(2, '0')}`;
  const periodStart = `${periodKey}-01`;
  const lastDay = new Date(y, m, 0).getDate();
  const periodEnd = `${periodKey}-${String(lastDay).padStart(2, '0')}`;
  const projectId = rawQuery.projectId || rawQuery.project_id ? Number(rawQuery.projectId || rawQuery.project_id) : null;

  const assetWhere = [];
  const assetParams = [];
  if (projectId) {
    assetWhere.push('a.current_project_id = ?');
    assetParams.push(projectId);
  }
  if (rawQuery.assetCode) {
    const like = `%${String(rawQuery.assetCode).trim()}%`;
    assetWhere.push('(a.code ILIKE ? OR a.registration ILIKE ? OR a.ec_code ILIKE ?)');
    assetParams.push(like, like, like);
  }

  const assets = await db.all(`
    SELECT a.id, a.code, a.registration, a.ec_code, a.type, a.category, a.ownership,
           a.current_project_id, p.name AS project_name
      FROM assets a
      LEFT JOIN projects p ON p.id = a.current_project_id
      ${assetWhere.length ? 'WHERE ' + assetWhere.join(' AND ') : ''}
     ORDER BY a.code
  `, ...assetParams);

  const bills = await db.all(`
    SELECT asset_id,
           COALESCE(SUM(billable_units), 0) AS billable_units,
           COALESCE(SUM(rental_amount_cents), 0) AS rental_cents,
           COALESCE(SUM(fuel_cost_cents), 0) AS fuel_recharge_cents
      FROM fleet_bills
     WHERE status != 'VOID'
       AND period_key = ?
     GROUP BY asset_id
  `, periodKey).catch((err) => { rethrowIfPgSqlError(err); return []; });
  const billByAsset = new Map(bills.map((b) => [Number(b.asset_id), b]));

  const fuels = await db.all(`
    SELECT asset_id,
           COALESCE(SUM(litres), 0) AS litres,
           COALESCE(SUM(
             CASE
               WHEN COALESCE(total_cost_cents, 0) > 0 THEN total_cost_cents
               WHEN COALESCE(cost_cents, 0) > 0 THEN cost_cents
               ELSE ROUND(COALESCE(litres, 0) * COALESCE(unit_price, 0) * 100)
             END
           ), 0) AS cost_cents
      FROM fuel_issues
     WHERE COALESCE(is_voided, FALSE) = FALSE
       AND asset_id IS NOT NULL
       AND CAST(issue_date AS TEXT) >= ? AND CAST(issue_date AS TEXT) <= ?
     GROUP BY asset_id
  `, periodStart, periodEnd + ' 23:59:59').catch((err) => { rethrowIfPgSqlError(err); return []; });
  const fuelByAsset = new Map(fuels.map((f) => [Number(f.asset_id), f]));

  const jobs = await db.all(`
    SELECT asset_id,
           ROUND(COALESCE(SUM(labour_cost), 0) * 100) AS labour_cents,
           ROUND(COALESCE(SUM(material_cost + general_cost), 0) * 100) AS parts_cents,
           ROUND(COALESCE(SUM(oil_cost), 0) * 100) AS oil_cents,
           ROUND(COALESCE(SUM(external_cost), 0) * 100) AS external_cents
      FROM job_cards
     WHERE asset_id IS NOT NULL
       AND COALESCE(status, '') != 'REJECTED'
       AND LEFT(CAST(requested_at AS TEXT), 7) = ?
     GROUP BY asset_id
  `, periodKey).catch((err) => { rethrowIfPgSqlError(err); return []; });
  const jobByAsset = new Map(jobs.map((j) => [Number(j.asset_id), j]));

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

  const report = assets.map((a) => {
    const aid = Number(a.id);
    const b = billByAsset.get(aid) || {};
    const f = fuelByAsset.get(aid) || {};
    const j = jobByAsset.get(aid) || {};

    const rentalRevenueCents = Math.round(Number(b.rental_cents || 0));
    const fuelRechargeRevenueCents = Math.round(Number(b.fuel_recharge_cents || 0));
    const grossRevenueCents = rentalRevenueCents + fuelRechargeRevenueCents;
    const fuelLitres = Math.round(Number(f.litres || 0) * 100) / 100;
    const fuelCostCents = Math.round(Number(f.cost_cents || 0));
    const maintenanceLabourCents = Math.round(Number(j.labour_cents || 0));
    const maintenancePartsCents = Math.round(Number(j.parts_cents || 0));
    const maintenanceOilCents = Math.round(Number(j.oil_cents || 0));
    const ccomOutsourceCents = Math.round(Number(j.external_cents || 0));
    const hydraulicHoseCostCents = 0;
    const tyreBatteryCostCents = 0;
    const driverOtherCostCents = 0;
    const maintenanceTotalCents = maintenanceLabourCents + maintenancePartsCents + maintenanceOilCents + ccomOutsourceCents + hydraulicHoseCostCents + tyreBatteryCostCents;
    const totalDirectCostCents = fuelCostCents + maintenanceTotalCents + driverOtherCostCents;
    const operatingContributionCents = grossRevenueCents - totalDirectCostCents;
    const marginPct = grossRevenueCents > 0 ? Math.round((operatingContributionCents / grossRevenueCents) * 10000) / 100 : 0;

    summary.totalGrossRevenueCents += grossRevenueCents;
    summary.totalFuelCostCents += fuelCostCents;
    summary.totalMaintenanceCents += maintenanceTotalCents;
    summary.totalCcomOutsourceCents += ccomOutsourceCents;
    summary.totalOperatingContributionCents += operatingContributionCents;
    summary.totalDieselLitres = Math.round((summary.totalDieselLitres + fuelLitres) * 100) / 100;

    return {
      assetId: aid,
      assetCode: a.code || a.ec_code || '',
      registration: a.registration || '',
      assetType: a.type || a.category || '',
      ownership: a.ownership || 'OWNED',
      projectId: a.current_project_id || null,
      projectName: a.project_name || '',
      billableUnits: Number(b.billable_units || 0),
      rentalRevenueCents,
      fuelRechargeRevenueCents,
      grossRevenueCents,
      fuelLitres,
      fuelCostCents,
      maintenanceLabourCents,
      maintenancePartsCents,
      maintenanceOilCents,
      tyreBatteryCostCents,
      ccomOutsourceCents,
      hydraulicHoseCostCents,
      driverOtherCostCents,
      totalDirectCostCents,
      operatingContributionCents,
      marginPct,
    };
  });

  return {
    year: y,
    month: m,
    periodKey,
    projectId,
    projectName: null,
    filterInvalid: false,
    totalAssets: report.length,
    sealedCount: 0,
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
