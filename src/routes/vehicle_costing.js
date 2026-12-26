'use strict';

const express = require('express');
const { coreDb } = require('../db/runtime');
const authRepo = require('../db/repos/authRepo');
const b2Pg = require('../db/repos/batchB2Postgres');
const annualPg = require('../db/repos/singleVehicleAnnualReportPostgres');
const { requireAuth } = require('../lib/auth');
const { requireModule } = require('../lib/permissions');
const { asyncHandler } = require('../lib/http');
const { sendXlsx } = require('../lib/export');
const emitter = require('../lib/emitter');

const router = express.Router();

function toInt(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}
function toFloat(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}
function clean(s) {
  return typeof s === 'string' ? s.trim() : '';
}

// -----------------------------------------------------------------------------
// 1. FINAL VEHICLE COSTING REPORT (PER VEHICLE & MONTH)
// -----------------------------------------------------------------------------
const handleSingleVehicleReport = asyncHandler(async (req, res) => {
  try {
    return res.json(await b2Pg.vehicleCostingSingleVehicle(req.user, req.query || {}));
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    throw err;
  }
});

router.get('/report', requireAuth, requireModule('costing'), handleSingleVehicleReport);
router.get('/single-vehicle', requireAuth, requireModule('costing'), handleSingleVehicleReport);

// -----------------------------------------------------------------------------
// 2. FLEET-WIDE MONTHLY COSTING & PROFIT SUMMARY
// -----------------------------------------------------------------------------
router.get('/fleet-summary', requireAuth, requireModule('costing'), asyncHandler(async (req, res) => {
  res.json(await b2Pg.vehicleCostingFleetSummary(req.user, req.query || {}));
}));

// -----------------------------------------------------------------------------
// 3. VEHICLE HIRING REVENUE CRUD (/revenue AND /hiring-revenue)
// -----------------------------------------------------------------------------
const handleGetHiringRevenue = asyncHandler(async (req, res) => {
  res.json(await b2Pg.listHiringRevenue(req.user, req.query || {}));
});

const handlePostHiringRevenue = asyncHandler(async (req, res) => {
  const core = coreDb();
  let assetId = toInt(req.body.asset_id);
  if (!assetId && req.body.asset_id) {
    const raw = String(req.body.asset_id).trim();
    const a = await core.get(
      'SELECT id FROM core.assets WHERE LOWER(code) = LOWER(?) OR LOWER(registration) = LOWER(?) LIMIT 1',
      [raw, raw]
    );
    assetId = a ? Number(a.id) : null;
  }
  const date = clean(req.body.date || req.body.revenue_date) || new Date().toISOString().slice(0, 10);
  const month = clean(req.body.month) || date.slice(0, 7);
  const projectId = toInt(req.body.project_id) || null;
  const hireType = clean(req.body.hire_type || req.body.rate_type) || 'HOURLY';
  const quantity = toFloat(req.body.quantity ?? req.body.hours_or_days);
  const hireRate = toFloat(req.body.hire_rate ?? req.body.rate);
  let totalRevenue = toFloat(req.body.total_revenue ?? req.body.total_amount);
  if (!assetId || (quantity <= 0 && totalRevenue <= 0)) {
    return res.status(400).json({ error: 'Valid vehicle (ID or code) and quantity or total_revenue are required' });
  }
  if (!totalRevenue || totalRevenue <= 0) totalRevenue = Math.round(quantity * hireRate * 100) / 100;
  const invoiceNo = clean(req.body.invoice_no);
  const notes = clean(req.body.notes);
  const ins = await core.run(
    `INSERT INTO core.vehicle_hiring_revenue
       (asset_id, date, month, project_id, project_id_source, hire_type, quantity, hire_rate, total_revenue, invoice_no, notes, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [assetId, date, month, projectId, projectId ? 'explicit' : null, hireType, quantity, hireRate, totalRevenue, invoiceNo, notes, req.user.id],
    { returning: 'id' }
  );
  const id = Number(ins.lastInsertRowid);
  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'vehicle_hiring_revenue',
    entityId: id,
    action: 'create',
    after: { asset_id: assetId, month, total_revenue: totalRevenue },
  }).catch(() => {});
  emitter.emit('data_changed', { type: 'vehicle_revenue', asset_id: assetId, month });
  res.json({ ok: true, id, total_revenue: totalRevenue });
});

const handleDeleteHiringRevenue = asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const core = coreDb();
  const row = await core.get('SELECT id, asset_id, month, total_revenue, invoice_no FROM core.vehicle_hiring_revenue WHERE id = ?', [id]);
  if (!row) return res.status(404).json({ error: 'Record not found' });
  await core.run('DELETE FROM core.vehicle_hiring_revenue WHERE id = ?', [id]);
  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'vehicle_hiring_revenue',
    entityId: id,
    action: 'delete',
    before: row,
  }).catch(() => {});
  emitter.emit('data_changed', { type: 'vehicle_revenue', asset_id: row.asset_id, month: row.month });
  res.json({ ok: true, id });
});

router.get('/revenue', requireAuth, requireModule('costing'), handleGetHiringRevenue);
router.post('/revenue', requireAuth, requireModule('costing', 'add'), handlePostHiringRevenue);
router.delete('/revenue/:id', requireAuth, requireModule('costing', 'edit'), handleDeleteHiringRevenue);

router.get('/hiring-revenue', requireAuth, requireModule('costing'), handleGetHiringRevenue);
router.post('/hiring-revenue', requireAuth, requireModule('costing', 'add'), handlePostHiringRevenue);
router.delete('/hiring-revenue/:id', requireAuth, requireModule('costing', 'edit'), handleDeleteHiringRevenue);

// -----------------------------------------------------------------------------
// 4. DRIVER & OTHER COSTS CRUD
// -----------------------------------------------------------------------------
router.get('/driver-costs', requireAuth, requireModule('costing'), asyncHandler(async (req, res) => {
  res.json(await b2Pg.listDriverCosts(req.user, req.query || {}));
}));

router.post('/driver-costs', requireAuth, requireModule('costing', 'add'), asyncHandler(async (req, res) => {
  const core = coreDb();
  let assetId = toInt(req.body.asset_id);
  if (!assetId && req.body.asset_id) {
    const raw = String(req.body.asset_id).trim();
    const a = await core.get(
      'SELECT id FROM core.assets WHERE LOWER(code) = LOWER(?) OR LOWER(registration) = LOWER(?) LIMIT 1',
      [raw, raw]
    );
    assetId = a ? Number(a.id) : null;
  }
  if (!assetId) return res.status(400).json({ error: 'Valid vehicle (ID or code) is required' });
  const date = clean(req.body.date || req.body.cost_date) || new Date().toISOString().slice(0, 10);
  const month = clean(req.body.month) || date.slice(0, 7);
  const projectId = toInt(req.body.project_id) || null;
  const costType = clean(req.body.cost_type) || 'SALARY';
  const driverName = clean(req.body.driver_name || req.body.payee);
  const driverSalary = toFloat(req.body.driver_salary);
  const bataOt = toFloat(req.body.bata_ot);
  const otherExpenses = toFloat(req.body.other_expenses);
  let amount = toFloat(req.body.amount);
  if (!amount || amount <= 0) amount = Math.round((driverSalary + bataOt + otherExpenses) * 100) / 100;
  const description = clean(req.body.description || req.body.notes);
  const ins = await core.run(
    `INSERT INTO core.vehicle_driver_other_costs
       (asset_id, date, month, project_id, project_id_source, cost_type, driver_name, driver_salary, bata_ot, other_expenses, amount, description, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [assetId, date, month, projectId, projectId ? 'explicit' : null, costType, driverName, driverSalary, bataOt, otherExpenses, amount, description, req.user.id],
    { returning: 'id' }
  );
  const id = Number(ins.lastInsertRowid);
  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'vehicle_driver_other_costs',
    entityId: id,
    action: 'create',
    after: { asset_id: assetId, month, amount },
  }).catch(() => {});
  emitter.emit('data_changed', { type: 'vehicle_driver_cost', asset_id: assetId, month });
  res.json({ ok: true, id, amount });
}));

router.delete('/driver-costs/:id', requireAuth, requireModule('costing', 'edit'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const core = coreDb();
  const row = await core.get('SELECT id, asset_id, month, cost_type, amount FROM core.vehicle_driver_other_costs WHERE id = ?', [id]);
  if (!row) return res.status(404).json({ error: 'Record not found' });
  await core.run('DELETE FROM core.vehicle_driver_other_costs WHERE id = ?', [id]);
  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'vehicle_driver_other_costs',
    entityId: id,
    action: 'delete',
    before: row,
  }).catch(() => {});
  emitter.emit('data_changed', { type: 'vehicle_driver_cost', asset_id: row.asset_id, month: row.month });
  res.json({ ok: true, id });
}));

// ===========================================================================
// 5. SINGLE-VEHICLE ANNUAL P&L, MAINTENANCE, FUEL & WORKING HRS/KM REPORT
// ===========================================================================
router.get('/annual-report', requireAuth, requireModule('costing'), asyncHandler(async (req, res) => {
  const rep = await annualPg.buildSingleVehicleAnnualReportPg(req.user, req.query || {});
  res.json(rep);
}));

router.get('/annual-report/export.xlsx', requireAuth, requireModule('costing'), asyncHandler(async (req, res) => {
  const rep = await annualPg.buildSingleVehicleAnnualReportPg(req.user, req.query || {});
  const slug = String(rep.asset.code || rep.asset.id).replace(/[^A-Za-z0-9_-]+/g, '_');
  return sendXlsx(res, `Annual-Vehicle-PnL-${slug}-${rep.year}.xlsx`, annualPg.buildAnnualReportXlsxSheets(rep));
}));

router.get('/annual-report/print.html', requireAuth, requireModule('costing'), asyncHandler(async (req, res) => {
  const rep = await annualPg.buildSingleVehicleAnnualReportPg(req.user, req.query || {});
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(annualPg.renderAnnualReportPrintHtml(rep));
}));

router.get('/annual-anomalies', requireAuth, requireModule('costing'), asyncHandler(async (req, res) => {
  const out = await annualPg.scanAnnualFuelRevenueAnomaliesPg(req.user, req.query || {});
  res.json(out);
}));

router.get('/annual-fleet', requireAuth, requireModule('costing'), asyncHandler(async (req, res) => {
  const out = await annualPg.buildFleetAnnualRealityReportPg(req.user, req.query || {});
  res.json(out);
}));

router.get('/annual-fleet/export.xlsx', requireAuth, requireModule('costing'), asyncHandler(async (req, res) => {
  const out = await annualPg.buildFleetAnnualRealityReportPg(req.user, req.query || {});
  return sendXlsx(res, `Fleet-Annual-Reality-PnL-${out.year}-${out.rate_tier}.xlsx`, annualPg.buildFleetAnnualXlsxSheets(out));
}));

module.exports = router;
