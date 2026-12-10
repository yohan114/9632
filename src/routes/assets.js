'use strict';

const express = require('express');
const jobstate = require('../lib/jobstate');
const { get, all, run, tx, multidb } = require('../db');
const { requireCap } = require('../lib/auth');
const { asyncHandler, require_, toInt, toNum } = require('../lib/http');
const audit = require('../lib/audit');
const aliases = require('../lib/aliases');
const assetMerge = require('../lib/asset_merge');
const chainPipeline = require('../lib/chain_pipeline');
const { sendXlsx } = require('../lib/export');

const router = express.Router();

const MUTABLE = [
  'registration', 'ec_code', 'brand', 'type', 'model_no', 'capacity', 'yom',
  'serial_no', 'chassis_no', 'engine_no', 'asset_class', 'ownership', 'home_project_id',
  'current_project_id', 'status', 'running_hours', 'running_km', 'meter_type', 'current_hours', 'notes', 'in_register',
];

// Columns that must hold a number or nothing. An HTML <select>/<input> that the user left
// alone posts "" — storing that in a project FK fails the foreign key ("no project 0"), and
// in a number column it silently becomes text. "" means "not set", so it becomes NULL.
const NUMERIC = new Set(['home_project_id', 'current_project_id', 'running_hours', 'running_km', 'current_hours', 'legacy_fleet_id', 'in_register']);
const cleanValue = (col, v) => {
  if (v === '' || v === null || v === undefined) return null;
  if (!NUMERIC.has(col)) return v;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function listAssets(query = {}, user = null) {
  const clauses = [];
  const params = [];
  if (query.q) {
    const qStr = String(query.q).trim();
    const qNorm = aliases.normalize(qStr);
    const like = '%' + qStr + '%';
    const orParts = [
      'a.code LIKE ?',
      'a.brand LIKE ?',
      'a.type LIKE ?',
      'a.registration LIKE ?',
      'a.ec_code LIKE ?',
    ];
    params.push(like, like, like, like, like);
    if (qNorm) {
      const normLike = '%' + qNorm + '%';
      orParts.push('a.code_norm LIKE ?');
      orParts.push("UPPER(REPLACE(REPLACE(COALESCE(a.registration, ''), '-', ''), ' ', '')) LIKE ?");
      orParts.push("UPPER(REPLACE(REPLACE(COALESCE(a.ec_code, ''), '-', ''), ' ', '')) LIKE ?");
      params.push(normLike, normLike, normLike);
    }
    clauses.push('(' + orParts.join(' OR ') + ')');
  }
  if (user && !user.isAllSitesMode) {
    if (user.activeProjectId) {
      if (query.project_id) {
        const reqPid = toInt(query.project_id);
        if (reqPid !== user.activeProjectId) {
          // Empty intersection: user is not authorized for requested foreign project
          clauses.push('1 = 0');
        } else {
          clauses.push('(a.current_project_id = ? OR a.home_project_id = ?)');
          params.push(user.activeProjectId, user.activeProjectId);
        }
      } else {
        clauses.push('(a.current_project_id = ? OR a.home_project_id = ?)');
        params.push(user.activeProjectId, user.activeProjectId);
      }
    } else if (user.activeWorkshopId && query.workshop_id) {
      // Vehicles are shared across all workshops (Stage 3). Only narrow by workshop
      // job/service history when an explicit ?workshop_id= report filter is requested.
      if (toInt(query.workshop_id) !== user.activeWorkshopId) {
        clauses.push('1 = 0');
      } else {
        clauses.push('(EXISTS (SELECT 1 FROM job_cards j WHERE j.asset_id = a.id AND j.workshop_id = ?) OR EXISTS (SELECT 1 FROM service_jobs s WHERE s.asset_id = a.id AND s.workshop_id = ?))');
        params.push(user.activeWorkshopId, user.activeWorkshopId);
      }
    }
  } else {
    if (query.project_id) {
      clauses.push('a.current_project_id = ?');
      params.push(toInt(query.project_id));
    }
    if (query.workshop_id) {
      const wsId = toInt(query.workshop_id);
      clauses.push('(EXISTS (SELECT 1 FROM job_cards j WHERE j.asset_id = a.id AND j.workshop_id = ?) OR EXISTS (SELECT 1 FROM service_jobs s WHERE s.asset_id = a.id AND s.workshop_id = ?))');
      params.push(wsId, wsId);
    }
  }
  if (query.status) { clauses.push('a.status = ?'); params.push(query.status); }
  if (query.asset_class) { clauses.push('a.asset_class = ?'); params.push(query.asset_class); }
  if (query.ownership) { clauses.push("UPPER(COALESCE(a.ownership, 'OWNED')) = UPPER(?)"); params.push(String(query.ownership).trim()); }
  if (query.in_register !== undefined) { clauses.push('a.in_register = ?'); params.push(toInt(query.in_register)); }
  if (query.missing_meter === '1') {
    clauses.push("a.in_register = 1 AND a.status = 'active' AND (a.meter_type IS NULL OR TRIM(a.meter_type) = '' OR COALESCE(a.current_hours, 0) <= 0)");
  }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  return all(
    `SELECT a.*, p.name AS current_project,
            (SELECT COUNT(*) FROM job_cards j WHERE j.asset_id = a.id AND ${jobstate.openSql('j')}) AS open_jobs,
            (SELECT b.serial_no FROM batteries b WHERE b.current_asset_id = a.id AND b.state='installed' LIMIT 1) AS current_battery,
            (SELECT COALESCE(SUM(j.total_cost),0) FROM job_cards j WHERE j.asset_id = a.id) AS lifetime_cost
       FROM assets a
       LEFT JOIN projects p ON p.id = a.current_project_id
       ${where}
      ORDER BY a.code
      LIMIT ${Math.max(1, Math.min(100000, toInt(query.limit, 5000)))}`,
    ...params
  );
}

// Without Assets, the list is for the pickers: which vehicle, not what it has cost.
const PICKER_FIELDS = ['id', 'code', 'registration', 'ec_code', 'asset_class', 'type', 'brand'];
router.get('/', asyncHandler((req, res) => {
  const rows = listAssets(req.query, req.user);
  if (require('../lib/permissions').reaches(req.user, 'assets')) return res.json(rows);
  res.json(rows.map((r) => Object.fromEntries(PICKER_FIELDS.filter((k) => k in r).map((k) => [k, r[k]]))));
}));

router.get('/export.xlsx', requireCap('assets.export', 'assets.view'), asyncHandler(async (req, res) => {
  const rows = listAssets({ ...req.query, limit: 100000 }, req.user);
  await sendXlsx(res, 'assets.xlsx', [{
    name: 'Assets',
    columns: [
      { header: 'Code', key: 'code' }, { header: 'E&C No', key: 'ec_code' }, { header: 'Reg No', key: 'registration' },
      { header: 'Class', key: 'asset_class' },
      { header: 'Brand', key: 'brand' }, { header: 'Type', key: 'type' },
      { header: 'Project', key: 'current_project' }, { header: 'Status', key: 'status' },
      { header: 'Open Jobs', key: 'open_jobs' }, { header: 'Lifetime Cost', key: 'lifetime_cost' },
    ],
    rows,
  }]);
}));

// Lightweight typeahead for vehicle/asset pickers.
// Returns non-sensitive identifier fields only (no costs, docs, or job details) so newly added,
// unassigned, and temporarily cross-site vehicles can always be selected in Jobs, Stores, and MRN.
// Project-scoped users get their own project ranked first, then unassigned pool, then other sites.
router.get('/search', asyncHandler((req, res) => {
  const q = String(req.query.q || '').trim();
  const qNorm = aliases.normalize(q);
  const user = req.user;
  const includeInactive = req.query.include_inactive === '1' || req.query.include_inactive === 'true';
  const clauses = ["TRIM(COALESCE(a.code, '')) <> ''"];
  const params = [];

  if (!includeInactive) {
    clauses.push("LOWER(COALESCE(a.status, 'active')) NOT IN ('scrapped', 'decommissioned', 'sold', 'disposed')");
  }
  if (q) {
    const like = '%' + q + '%';
    const orParts = [
      'a.code LIKE ?',
      'a.registration LIKE ?',
      'a.ec_code LIKE ?',
      'a.brand LIKE ?',
      'a.type LIKE ?',
    ];
    params.push(like, like, like, like, like);
    if (qNorm) {
      const normLike = '%' + qNorm + '%';
      orParts.push('a.code_norm LIKE ?');
      orParts.push("UPPER(REPLACE(REPLACE(COALESCE(a.registration, ''), '-', ''), ' ', '')) LIKE ?");
      orParts.push("UPPER(REPLACE(REPLACE(COALESCE(a.ec_code, ''), '-', ''), ' ', '')) LIKE ?");
      orParts.push('EXISTS (SELECT 1 FROM asset_aliases al WHERE al.asset_id = a.id AND al.resolved = 1 AND al.raw_norm LIKE ?)');
      params.push(normLike, normLike, normLike, normLike);
    }
    clauses.push('(' + orParts.join(' OR ') + ')');
  }

  const orderParts = [];
  const orderParams = [];
  if (q && qNorm) {
    const prefixLike = qNorm + '%';
    orderParts.push(
      `CASE
         WHEN a.code_norm = ?
           OR UPPER(REPLACE(REPLACE(COALESCE(a.registration, ''), '-', ''), ' ', '')) = ?
           OR UPPER(REPLACE(REPLACE(COALESCE(a.ec_code, ''), '-', ''), ' ', '')) = ? THEN 0
         WHEN a.code_norm LIKE ?
           OR UPPER(REPLACE(REPLACE(COALESCE(a.registration, ''), '-', ''), ' ', '')) LIKE ?
           OR UPPER(REPLACE(REPLACE(COALESCE(a.ec_code, ''), '-', ''), ' ', '')) LIKE ? THEN 1
         ELSE 2
       END ASC`
    );
    orderParams.push(qNorm, qNorm, qNorm, prefixLike, prefixLike, prefixLike);
  }
  if (user && !user.isAllSitesMode && user.activeProjectId) {
    orderParts.push(
      `CASE
         WHEN a.current_project_id = ? OR a.home_project_id = ? THEN 0
         WHEN a.current_project_id IS NULL AND a.home_project_id IS NULL THEN 1
         ELSE 2
       END ASC`
    );
    orderParams.push(user.activeProjectId, user.activeProjectId);
  }
  orderParts.push('a.in_register DESC');
  orderParts.push(q ? 'a.code ASC' : 'a.id DESC');

  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  const limit = Math.max(1, Math.min(1000, toInt(req.query.limit, 25)));
  res.json(all(
    `SELECT a.id, a.code, a.registration, a.ec_code, a.asset_class, a.brand, a.type, a.status,
            a.current_project_id, p.name AS current_project_name
       FROM assets a
       LEFT JOIN projects p ON p.id = a.current_project_id
       ${where}
      ORDER BY ${orderParts.join(', ')}
      LIMIT ${limit}`,
    ...params,
    ...orderParams
  ));
}));

// Stage C Pillar 2: Duplicate Detection, Dry-Run Preview, Safe Merge & Quick Triage
router.get('/duplicate-candidates', requireCap('assets.view'), asyncHandler((req, res) => {
  const limit = toInt(req.query.limit, 50);
  res.json({
    candidates: assetMerge.findDuplicateCandidates({ limit }),
    triage: assetMerge.getTriageSummary(),
  });
}));

router.post('/merge-preview', requireCap('assets.repoint'), asyncHandler((req, res) => {
  const b = req.body || {};
  res.json(assetMerge.previewMerge(toInt(b.source_id), toInt(b.target_id)));
}));

router.post('/merge', requireCap('assets.repoint'), asyncHandler((req, res) => {
  const b = req.body || {};
  try {
    const result = assetMerge.executeMerge({
      sourceId: toInt(b.source_id),
      targetId: toInt(b.target_id),
      user: req.user,
      reason: b.reason,
      keepAlias: b.keep_alias !== false,
      confirmRegistered: Boolean(b.confirm_registered),
    });
    res.json(result);
  } catch (err) {
    if (err && err.status && err.extra) {
      return res.status(err.status).json({ error: err.message, ...err.extra });
    }
    throw err;
  }
}));

router.patch('/:id/triage', requireCap('assets.edit'), asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const updated = assetMerge.triageAsset(id, req.body || {}, req.user);
  res.json(updated);
}));

router.get('/:id/timeline', requireCap('assets.view'), asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const asset = get('SELECT current_project_id, home_project_id FROM assets WHERE id = ?', id);
  const user = req.user;
  if (!asset || (!user.isAllSitesMode && user.activeProjectId &&
    ![asset.current_project_id, asset.home_project_id].includes(user.activeProjectId))) {
    return res.status(404).json({ error: 'Asset not found' });
  }
  res.json(require('../lib/asset_timeline')(id, user));
}));

router.get('/:id', requireCap('assets.view'), asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const asset = get('SELECT * FROM assets WHERE id = ?', id);
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  if (req.user && !req.user.isAllSitesMode) {
    if (req.user.activeProjectId) {
      const isCur = asset.current_project_id === req.user.activeProjectId;
      const isHome = asset.home_project_id === req.user.activeProjectId;
      if (!isCur && !isHome) {
        return res.status(404).json({ error: 'Asset not found' });
      }
    }
  }
  const current_project = asset.current_project_id ? get('SELECT * FROM projects WHERE id = ?', asset.current_project_id) : null;
  const current_battery = get(`SELECT * FROM batteries WHERE current_asset_id = ? AND state='installed' LIMIT 1`, id);
  // A vehicle is shared by every workshop (Stage 3), so all its cards are listed — but a card of
  // another workshop shows only its number, status and workshop: no description, no cost, no link.
  const scope = require('../lib/scope');
  const WS = '(SELECT name FROM workshops w WHERE w.id = job_cards.workshop_id) AS workshop_name, workshop_id';
  const veil = (j) => {
    if (scope.mayReach(req.user, j.workshop_id)) {
      return { ...j, reachable: true, read_only: scope.isReadOnly(req.user, j.workshop_id) };
    }
    if (scope.mayRead(req.user, j.workshop_id, 'job')) {
      return { ...j, reachable: true, read_only: true };
    }
    return { id: j.id, job_no: j.job_no, status: j.status, type: j.type, workshop_name: j.workshop_name, workshop_id: j.workshop_id, reachable: false };
  };
  const open_jobs = all(`SELECT id, job_no, type, status, description, total_cost, ${WS} FROM job_cards WHERE asset_id = ? AND ${jobstate.openSql()} ORDER BY id DESC`, id).map(veil);
  // Partly closed (W2): the vehicle has left them, but prices or records are still to come.
  const partly_closed_jobs = all(`SELECT id, job_no, type, status, description, total_cost, partial_closed_at, ${WS} FROM job_cards WHERE asset_id = ? AND status = ? ORDER BY id DESC`, id, jobstate.PARTIAL).map(veil);
  const lc = get(
    `SELECT COALESCE(SUM(labour_cost),0) labour, COALESCE(SUM(material_cost),0) material,
            COALESCE(SUM(oil_cost),0) oil, COALESCE(SUM(general_cost),0) general,
            COALESCE(SUM(external_cost),0) external, COALESCE(SUM(total_cost),0) total
       FROM job_cards WHERE asset_id = ?`, id
  );

  // service due
  const spec = get('SELECT * FROM service_specs WHERE asset_id = ? ORDER BY id DESC LIMIT 1', id);
  let service_due = null;
  if (spec) {
    const rh = asset.running_hours || 0;
    const interval = spec.interval_hours || 0;
    service_due = {
      interval_hours: interval,
      running_hours: rh,
      due: interval > 0 ? rh >= interval : false,
      hours_remaining: interval > 0 ? Math.max(0, interval - rh) : null,
      expected_cost: spec.expected_cost,
    };
  }

  // unified timeline
  const timeline = [];
  for (const l of all(`SELECT sl.txn_date d, sl.kind, sl.qty, pr.name pn, pr.unit FROM stock_ledger sl JOIN products pr ON pr.id=sl.product_id WHERE sl.asset_id = ? ORDER BY sl.id DESC LIMIT 50`, id))
    timeline.push({ date: l.d, kind: 'oil', ref: l.kind, description: `${l.pn} ${Math.abs(l.qty)} ${l.unit}` });
  for (const i of all(`SELECT issue_date d, description, qty FROM issues WHERE asset_id = ? ORDER BY id DESC LIMIT 50`, id))
    timeline.push({ date: i.d, kind: 'issue', ref: null, description: `${i.description} x${i.qty}` });
  for (const m of all(`SELECT req_date d, mrn_no, purpose, workshop_id,
                              (SELECT name FROM workshops w WHERE w.id = mrn.workshop_id) AS workshop_name
                         FROM mrn WHERE asset_id = ? ORDER BY id DESC LIMIT 50`, id)) {
    // Another workshop's request (Stage 3): its number and workshop only.
    const mine = scope.mayReach(req.user, m.workshop_id);
    timeline.push({ date: m.d, kind: 'mrn', ref: m.mrn_no,
      description: mine ? (m.purpose || 'Material request') : `Material request at ${m.workshop_name || 'another workshop'}` });
  }
  // A transfer reaches this machine either as the whole note's from/to, or through a single
  // item on it — one note routinely pulls parts off several machines at once, and each of
  // those belongs in that machine's history, described by the item rather than the note.
  for (const t of all(
    `SELECT t.txn_date d, t.mtn_no, COALESCE(l.description, t.description) AS description
       FROM mtn t
       LEFT JOIN mtn_lines l ON l.mtn_id = t.id AND (l.from_asset_id = ? OR l.to_asset_id = ?)
      WHERE t.from_asset_id = ? OR t.to_asset_id = ? OR l.id IS NOT NULL
      ORDER BY t.id DESC LIMIT 50`, id, id, id, id))
    timeline.push({ date: t.d, kind: 'mtn', ref: t.mtn_no, description: t.description || 'Transfer' });
  for (const e of all(`SELECT event_date d, event_type, reason FROM battery_events WHERE from_asset_id = ? OR to_asset_id = ? ORDER BY id DESC LIMIT 50`, id, id))
    timeline.push({ date: e.d, kind: 'battery', ref: e.event_type, description: e.reason || e.event_type });
  for (const j of all(`SELECT requested_at d, job_no, description, status, ${WS} FROM job_cards WHERE asset_id = ? ORDER BY id DESC LIMIT 50`, id)) {
    const mine = scope.mayReach(req.user, j.workshop_id);
    timeline.push({ date: (j.d || '').slice(0, 10), kind: 'job', ref: j.job_no,
      description: mine ? `${j.description || ''} [${j.status}]` : `[${j.status}] at ${j.workshop_name || 'another workshop'}` });
  }
  let fuel_summary = null;
  try {
    const hasFuel = !!get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fuel_issues'");
    if (hasFuel) {
      const hasBulkTanks = !!get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bulk_tanks'");
      const tankNameExpr = hasBulkTanks
        ? "COALESCE(ft.name, bt.name, fi.station_name, 'Bowser')"
        : "COALESCE(ft.name, fi.station_name, 'Bowser')";
      const bulkJoin = hasBulkTanks
        ? 'LEFT JOIN bulk_tanks bt ON CAST(bt.id AS TEXT) = CAST(fi.bulk_tank_id AS TEXT)'
        : '';
      const costExpr = `CASE
        WHEN COALESCE(fi.total_cost_cents, 0) > 0 THEN ROUND(fi.total_cost_cents / 100.0, 2)
        WHEN COALESCE(fi.cost_cents, 0) > 0 THEN ROUND(fi.cost_cents / 100.0, 2)
        WHEN COALESCE(fi.total_price, 0) > 0 THEN fi.total_price
        ELSE ROUND(COALESCE(fi.litres, 0) * COALESCE(NULLIF(fi.fuel_price_cents, 0), NULLIF(fi.price_per_litre_cents, 0), 0) / 100.0, 2)
      END`;
      const unitExpr = `CASE
        WHEN COALESCE(fi.fuel_price_cents, 0) > 0 THEN ROUND(fi.fuel_price_cents / 100.0, 2)
        WHEN COALESCE(fi.price_per_litre_cents, 0) > 0 THEN ROUND(fi.price_per_litre_cents / 100.0, 2)
        ELSE COALESCE(fi.unit_price, 0)
      END`;
      const curMonth = new Date().toISOString().slice(0, 7);
      const life = get(
        `SELECT COUNT(*) AS cnt,
                ROUND(COALESCE(SUM(COALESCE(fi.litres, 0)), 0), 2) AS litres,
                ROUND(COALESCE(SUM(${costExpr}), 0), 2) AS cost
           FROM fuel_issues fi
          WHERE fi.asset_id = ? AND COALESCE(fi.is_voided, fi.voided, 0) = 0`,
        id
      ) || { cnt: 0, litres: 0, cost: 0 };
      const mon = get(
        `SELECT COUNT(*) AS cnt,
                ROUND(COALESCE(SUM(COALESCE(fi.litres, 0)), 0), 2) AS litres,
                ROUND(COALESCE(SUM(${costExpr}), 0), 2) AS cost
           FROM fuel_issues fi
          WHERE fi.asset_id = ? AND COALESCE(fi.is_voided, fi.voided, 0) = 0
            AND substr(fi.issue_date, 1, 7) = ?`,
        id, curMonth
      ) || { cnt: 0, litres: 0, cost: 0 };
      const recent = all(
        `SELECT fi.id, fi.issue_no, substr(fi.issue_date, 1, 10) AS issue_date,
                COALESCE(fi.fuel_type, fi.fuel_kind, 'AUTO_DIESEL') AS fuel_kind,
                ROUND(COALESCE(fi.litres, 0), 2) AS litres,
                ${unitExpr} AS unit_price,
                ${costExpr} AS total_price,
                fi.meter_reading,
                COALESCE(fi.driver_name, fi.recipient_name, '') AS recipient_name,
                ${tankNameExpr} AS tank_name
           FROM fuel_issues fi
           LEFT JOIN fuel_tanks ft ON CAST(ft.id AS TEXT) = CAST(COALESCE(fi.source_tank_id, fi.bulk_tank_id) AS TEXT)
           ${bulkJoin}
          WHERE fi.asset_id = ? AND COALESCE(fi.is_voided, fi.voided, 0) = 0
          ORDER BY fi.issue_date DESC, fi.id DESC
          LIMIT 10`,
        id
      );
      fuel_summary = {
        lifetime_count: Number(life.cnt || 0),
        lifetime_litres: Number(life.litres || 0),
        lifetime_cost: Number(life.cost || 0),
        month_key: curMonth,
        month_count: Number(mon.cnt || 0),
        month_litres: Number(mon.litres || 0),
        month_cost: Number(mon.cost || 0),
        recent_issues: recent,
      };
      for (const f of recent) {
        timeline.push({
          date: f.issue_date,
          kind: 'fuel',
          ref: f.issue_no || `Fuel #${f.id}`,
          description: `${f.litres} L ${f.fuel_kind} from ${f.tank_name} — Rs. ${Number(f.total_price || 0).toLocaleString('en-LK', { minimumFractionDigits: 2 })}`,
        });
      }
    }
  } catch (_) {}

  let hydraulic_hose_history = null;
  try {
    const config = require('../config');
    const { hasCap } = require('../lib/auth');
    const isAdm = req.user && Array.isArray(req.user.roles) && req.user.roles.includes('admin');
    if (config.hydraulicEnabled && (isAdm || hasCap(req.user, 'hydraulic.invoice.read') || hasCap(req.user, 'hydraulic.view'))) {
      const hydBridge = require('../hydraulic/assetBridge');
      hydraulic_hose_history = hydBridge.getInternalCostsForAsset(id);
      for (const inv of (hydraulic_hose_history.invoices || []).slice(0, 50)) {
        timeline.push({
          date: inv.InvoiceDate,
          kind: 'hydraulic',
          ref: inv.InvoiceNo,
          description: `Hydraulic Hose Repair (${inv.LineCount} line${inv.LineCount === 1 ? '' : 's'}) — Rs. ${Number(inv.GrandTotal || 0).toLocaleString('en-LK', { minimumFractionDigits: 2 })}`,
        });
      }
    }
  } catch (_) {}
  timeline.sort((a, b) => String(b.date).localeCompare(String(a.date)));

  // Stage 7: where the machine stands (a site of its project, if one is set) and every move.
  const ops = require('../lib/operations');
  const place = { key: ops.keyOf(asset.current_project_id, asset.current_site_id), label: ops.labelOf(ops.keyOf(asset.current_project_id, asset.current_site_id)) };
  res.json({ asset, current_project, current_battery, open_jobs, partly_closed_jobs, lifetime_cost: lc, fuel_summary, service_due, hydraulic_hose_history, timeline: timeline.slice(0, 100),
    place, moves: ops.history(id) });
}));

router.post('/', requireCap('assets.create'), chainPipeline.idempotencyGuard('asset_create'), asyncHandler((req, res) => {
  const b = { ...(req.body || {}) };
  require_(b, ['code']);
  const code = String(b.code).trim();
  const norm = aliases.normalize(code);
  if (!norm) {
    return res.status(400).json({ error: 'Asset code must contain at least one letter or digit' });
  }
  if (get('SELECT id FROM assets WHERE code_norm = ?', norm)) return res.status(409).json({ error: 'Asset code already exists' });

  if (b.registration !== undefined && b.registration !== null) b.registration = String(b.registration).trim();
  if (b.ec_code !== undefined && b.ec_code !== null) b.ec_code = String(b.ec_code).trim();

  // If a project-scoped site user creates a new asset without choosing a project,
  // inherit their active project so the asset is immediately visible in their register.
  if (req.user && !req.user.isAllSitesMode && req.user.activeProjectId) {
    if (b.home_project_id === undefined || b.home_project_id === '' || b.home_project_id === null) {
      b.home_project_id = req.user.activeProjectId;
    }
    if (b.current_project_id === undefined || b.current_project_id === '' || b.current_project_id === null) {
      b.current_project_id = b.home_project_id || req.user.activeProjectId;
    }
  }

  // Default in_register to 1 when adding an asset manually from UI/API unless explicitly set to 0
  const inRegister = b.in_register !== undefined ? (Number(b.in_register) ? 1 : 0) : 1;
  const given = MUTABLE.filter((c) => c !== 'in_register' && b[c] !== undefined);
  const cols = ['code', 'code_norm', 'in_register', ...given];
  const vals = [code, norm, inRegister, ...given.map((c) => cleanValue(c, b[c]))];
  const info = run(`INSERT INTO assets (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, ...vals);
  const newAssetId = info.lastInsertRowid;
  const created = get('SELECT * FROM assets WHERE id = ?', newAssetId);

  // Auto-resolve pending aliases and record canonical code, registration, and E&C aliases
  aliases.syncAssetCanonicalAliases(created, 'manual');

  audit.record({ userId: req.user.id, entity: 'asset', entityId: newAssetId, action: 'create', after: { code, in_register: inRegister } });
  try {
    const config = require('../config');
    if (config.hydraulicEnabled) {
      require('../hydraulic/assetBridge').autoSyncMachineLinks({ actor: (req.user && req.user.username) || 'asset-create' });
    }
  } catch (_) {}
  res.status(201).json(created);
}));

router.patch('/:id', requireCap('assets.edit'), asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const before = get('SELECT * FROM assets WHERE id = ?', id);
  if (!before) return res.status(404).json({ error: 'Asset not found' });
  const body = { ...(req.body || {}) };
  if (body.registration !== undefined && body.registration !== null) body.registration = String(body.registration).trim();
  if (body.ec_code !== undefined && body.ec_code !== null) body.ec_code = String(body.ec_code).trim();
  const sets = [];
  const params = [];
  for (const c of MUTABLE) {
    if (body[c] !== undefined) {
      sets.push(`${c} = ?`);
      params.push(cleanValue(c, body[c]));
    }
  }
  if (!sets.length) return res.json(before);
  sets.push("updated_at = datetime('now')");
  tx(() => {
    run(`UPDATE assets SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
    // Stage 7: a new project set here is a move today, kept in the machine's history.
    require('../lib/operations').recordEdit(req.user, before, get('SELECT * FROM assets WHERE id = ?', id));
  });
  const after = get('SELECT * FROM assets WHERE id = ?', id);
  if (after.registration !== before.registration || after.ec_code !== before.ec_code) {
    aliases.syncAssetCanonicalAliases(after, 'manual');
  }
  audit.record({ userId: req.user.id, entity: 'asset', entityId: id, action: 'update', before, after });
  res.json(after);
}));

// Vehicle documents & statutory renewal compliance (Phase 3)
router.get('/:id/documents', requireCap('vehicle_docs.view'), asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const asset = get('SELECT id FROM assets WHERE id = ?', id);
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  const today = req.query.today ? String(req.query.today).trim() : undefined;
  const docs = require('../lib/vehicle_documents').getVehicleDocuments(id, { today });
  res.json(docs);
}));

router.get('/:id/erl-checklist', requireCap('vehicle_docs.view'), asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const asset = get('SELECT id FROM assets WHERE id = ?', id);
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  const targetDate = req.query.targetDate || req.query.target_date;
  const evaluation = require('../lib/vehicle_documents').evaluateErlChecklist(id, { targetDate });
  res.json(evaluation);
}));

// asset_images (and the users it joins) live in core.db in multi-database mode, where the workshop
// connection reaches them through `ATTACH ... AS core`. A single-database install has no `core`
// schema at all, so there the prefix must be left off. Hard-coding `core.` broke the gallery on the
// single-database VPS: "unknown database core" at startup, "no such table: core.asset_images" per call.
const coreTbl = (name) => (multidb.isMultiDb() ? `core.${name}` : name);

// Initialize asset_images table (core database in multi-database mode, the only database otherwise)
try {
  run(`
    CREATE TABLE IF NOT EXISTS ${coreTbl('asset_images')} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
      url TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'exterior',
      title TEXT,
      description TEXT,
      file_size INTEGER,
      uploaded_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  run(`CREATE INDEX IF NOT EXISTS ${coreTbl('idx_asset_images_asset')} ON asset_images(asset_id)`);
  run(`CREATE INDEX IF NOT EXISTS ${coreTbl('idx_asset_images_category')} ON asset_images(category)`);
} catch (e) {
  console.error('Failed to init asset_images table:', e);
}

// Multi-category image gallery endpoints (Images 2 & 4)
router.get('/:id/images', requireCap('assets.view'), asyncHandler((req, res) => {
  const assetId = toInt(req.params.id);
  const asset = get('SELECT id FROM assets WHERE id = ?', assetId);
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  const category = req.query.category ? String(req.query.category).trim() : null;
  let sql = `
    SELECT ai.*, u.full_name AS uploaded_by_name, u.username AS uploaded_by_username
      FROM ${coreTbl('asset_images')} ai
      LEFT JOIN ${coreTbl('users')} u ON u.id = ai.uploaded_by
     WHERE ai.asset_id = ?
  `;
  const params = [assetId];
  if (category && category !== 'all') {
    sql += ` AND ai.category = ?`;
    params.push(category);
  }
  sql += ` ORDER BY ai.created_at DESC`;
  const images = all(sql, ...params);
  res.json({ asset_id: assetId, images });
}));

router.post('/:id/images', requireCap('assets.photo.upload', 'assets.edit'), asyncHandler((req, res) => {
  const assetId = toInt(req.params.id);
  const asset = get('SELECT id FROM assets WHERE id = ?', assetId);
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  require_(req.body, ['url']);
  const url = String(req.body.url).trim();
  const category = (req.body.category || 'exterior').toLowerCase().trim();
  const title = (req.body.title || '').trim() || null;
  const description = (req.body.description || '').trim() || null;
  const fileSize = req.body.file_size ? toInt(req.body.file_size) : null;
  const info = run(
    `INSERT INTO ${coreTbl('asset_images')} (asset_id, url, category, title, description, file_size, uploaded_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    assetId, url, category, title, description, fileSize, req.user ? req.user.id : null
  );
  const created = get(`SELECT * FROM ${coreTbl('asset_images')} WHERE id = ?`, info.lastInsertRowid);
  audit.record({ userId: req.user ? req.user.id : null, entity: 'asset_image', entityId: created.id, action: 'upload', after: { assetId, category, title } });
  res.status(201).json(created);
}));

router.patch('/images/:imageId', requireCap('assets.photo.upload', 'assets.edit'), asyncHandler((req, res) => {
  const imageId = toInt(req.params.imageId);
  const before = get(`SELECT * FROM ${coreTbl('asset_images')} WHERE id = ?`, imageId);
  if (!before) return res.status(404).json({ error: 'Image not found' });
  const title = req.body.title !== undefined ? req.body.title : before.title;
  const category = req.body.category !== undefined ? req.body.category.toLowerCase().trim() : before.category;
  const description = req.body.description !== undefined ? req.body.description : before.description;
  run(
    `UPDATE ${coreTbl('asset_images')} SET title = ?, category = ?, description = ? WHERE id = ?`,
    title, category, description, imageId
  );
  const after = get(`SELECT * FROM ${coreTbl('asset_images')} WHERE id = ?`, imageId);
  audit.record({ userId: req.user ? req.user.id : null, entity: 'asset_image', entityId: imageId, action: 'update', before, after });
  res.json(after);
}));

router.delete('/images/:imageId', requireCap('assets.photo.upload', 'assets.edit'), asyncHandler((req, res) => {
  const imageId = toInt(req.params.imageId);
  const before = get(`SELECT * FROM ${coreTbl('asset_images')} WHERE id = ?`, imageId);
  if (!before) return res.status(404).json({ error: 'Image not found' });
  run(`DELETE FROM ${coreTbl('asset_images')} WHERE id = ?`, imageId);
  audit.record({ userId: req.user ? req.user.id : null, entity: 'asset_image', entityId: imageId, action: 'delete', before });
  res.json({ ok: true, deleted_id: imageId });
}));

// Delete asset (or soft-decommission if linked to work orders or documents)
router.delete('/:id', requireCap('assets.delete'), asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const asset = get('SELECT * FROM assets WHERE id = ?', id);
  if (!asset) return res.status(404).json({ error: 'Asset not found' });

  const hasJobs = get('SELECT 1 FROM job_cards WHERE asset_id = ? LIMIT 1', id);
  const hasDocs = get('SELECT 1 FROM vehicle_documents WHERE asset_id = ? LIMIT 1', id);
  if (hasJobs || hasDocs) {
    run("UPDATE assets SET status = 'scrapped', in_register = 0, updated_at = datetime('now') WHERE id = ?", id);
    audit.record({ userId: req.user.id, entity: 'asset', entityId: id, action: 'deactivate', before: asset });
    return res.json({ ok: true, deactivated: true, message: 'Asset has historical records; decommissioned and archived instead of purged' });
  }

  run('DELETE FROM assets WHERE id = ?', id);
  audit.record({ userId: req.user.id, entity: 'asset', entityId: id, action: 'delete', before: asset });
  res.json({ ok: true, deleted: true });
}));

module.exports = router;
