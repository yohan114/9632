'use strict';

const express = require('express');
const { get, all, run } = require('../db');
const { requireCap } = require('../lib/auth');
const { asyncHandler, require_, toInt } = require('../lib/http');
const audit = require('../lib/audit');
const costing = require('../lib/costing');
const { sendXlsx } = require('../lib/export');
const batchAPg = require('../db/repos/batchAPostgres');

const { requireModule } = require('../lib/permissions');
const router = express.Router();

// Improvement plan, Step 2b: a project's cost is the cost of the job cards on it — one workshop's
// cards for someone kept to their own (head office: every workshop's, or the one picked).
const scope = require('../lib/scope');
const reportWs = (req) => scope.reportWs(req.user, req.query && req.query.workshop_id);

router.get('/', asyncHandler(async (req, res) => {
  const permissions = require('../lib/permissions');
  const hasAccess = req.user && (req.user.roles.includes('admin') || permissions.meets(permissions.effectiveLevel(req.user, 'projects'), 'view'));
  if (batchAPg.isPg()) {
    return res.json(await batchAPg.listProjects(req.user, req.query || {}, hasAccess));
  }
  if (!hasAccess) {
    // Unprivileged users only see safe project names and codes for dropdown selectors
    // location and active travel with the name: the pickers group by site and hide retired
    // projects. Still no month_cost or asset_count -- that is what Projects clearance buys.
    return res.json(all('SELECT id, code, name, location, active FROM projects ORDER BY name'));
  }
  res.json(all(
    `SELECT p.*,
            (SELECT COUNT(*) FROM assets a WHERE a.current_project_id = p.id) AS asset_count,
            (SELECT COALESCE(SUM(j.total_cost),0) FROM job_cards j
              WHERE j.project_id = p.id AND strftime('%Y-%m', j.requested_at) = strftime('%Y-%m','now')${scope.wsSql('j.workshop_id', reportWs(req))}) AS month_cost
       FROM projects p ORDER BY p.name`
  ));
}));

router.post('/', requireCap('projects.manage'), asyncHandler(async (req, res) => {
  require_(req.body, ['name']);
  if (batchAPg.isPg()) {
    const created = await batchAPg.createProject(req.user, req.body || {});
    return res.status(201).json(created);
  }
  const info = run('INSERT INTO projects (code, name, location) VALUES (?, ?, ?)', req.body.code || null, req.body.name, req.body.location || null);
  audit.record({ userId: req.user.id, entity: 'project', entityId: info.lastInsertRowid, action: 'create' });
  res.status(201).json(get('SELECT * FROM projects WHERE id = ?', info.lastInsertRowid));
}));

router.get('/:id', requireModule('projects'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (batchAPg.isPg()) {
    const detail = await batchAPg.getProjectDetail(req.user, id, req.query || {});
    if (!detail) return res.status(404).json({ error: 'Project not found' });
    return res.json(detail);
  }
  const project = get('SELECT * FROM projects WHERE id = ?', id);
  if (!project) return res.status(404).json({ error: 'Project not found' });
  const sites = all('SELECT * FROM sites WHERE project_id = ? ORDER BY name', id);
  const assets = all(
    `SELECT id, code, registration, ec_code, brand, type, status, 'CURRENT' AS site_assignment_status
       FROM assets
      WHERE current_project_id = ?
      ORDER BY code`,
    id
  );

  // Vehicles that are NO LONGER at this site today but incurred historical costs/revenue/fuel here.
  const historical_assets = all(`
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
          WHERE fi.asset_id IS NOT NULL AND COALESCE(fi.is_voided, fi.voided, 0) = 0
            AND COALESCE(ft.project_id, fi.target_project_id, fi.project_id, fi.source_project_id) = ?
         UNION
         SELECT asset_id FROM issues WHERE project_id = ? AND asset_id IS NOT NULL AND COALESCE(voided, 0) = 0
         UNION
         SELECT asset_id FROM tyre_battery_issues WHERE project_id = ? AND asset_id IS NOT NULL
         UNION
         SELECT asset_id FROM vehicle_hiring_revenue WHERE project_id = ? AND asset_id IS NOT NULL
       )
     ORDER BY a.code
  `, id, id, id, id, id, id, id, id);

  const cost = costing.projectCost(id, { ws: reportWs(req) });

  // Multi-stream transaction-level site totals (works even when assets.length === 0)
  const directIssuesCost = Number((get(
    `SELECT ROUND(COALESCE(SUM(qty * COALESCE(unit_price, 0)), 0), 2) AS v
       FROM issues
      WHERE project_id = ? AND job_id IS NULL AND service_id IS NULL AND COALESCE(voided, 0) = 0
        AND (source_table IS NULL OR source_table NOT IN ('stock_ledger', 'general_item_txns'))`,
    id
  ) || {}).v) || 0;
  const serviceCost = Number((get(
    `SELECT ROUND(COALESCE(SUM(COALESCE(grand_total, 0)), 0), 2) AS v
       FROM service_jobs
      WHERE project_id = ? AND COALESCE(status, 'ACTIVE') <> 'VOIDED'`,
    id
  ) || {}).v) || 0;
  const tyreBatteryCost = Number((get(
    `SELECT ROUND(COALESCE(SUM(COALESCE(i.qty, 0) * COALESCE(i.unit_price, p.unit_price, 0)), 0), 2) AS v
       FROM tyre_battery_issues i
       LEFT JOIN tyre_battery_prices p ON p.kind = i.kind AND p.category_norm = i.category_norm
      WHERE i.project_id = ?`,
    id
  ) || {}).v) || 0;
  const hiringRevenue = Number((get(
    `SELECT ROUND(COALESCE(SUM(rental_amount_cents), 0) / 100.0, 2) AS v
       FROM fleet_bills
      WHERE project_id = ? AND status != 'VOID'`,
    id
  ) || {}).v) || 0;
  const fuelAgg = get(
    `SELECT ROUND(COALESCE(SUM(fi.litres), 0), 2) AS litres,
            ROUND(COALESCE(SUM(
              CASE
                WHEN COALESCE(fi.total_cost_cents, 0) > 0 THEN fi.total_cost_cents / 100.0
                WHEN COALESCE(fi.cost_cents, 0) > 0 THEN fi.cost_cents / 100.0
                WHEN COALESCE(fi.total_price, 0) > 0 THEN fi.total_price
                ELSE COALESCE(fi.litres, 0) * COALESCE(fi.unit_price, 0)
              END
            ), 0), 2) AS cost
       FROM fuel_issues fi
       LEFT JOIN fuel_tanks ft ON CAST(ft.id AS TEXT) = CAST(COALESCE(fi.source_tank_id, fi.bulk_tank_id) AS TEXT)
      WHERE COALESCE(fi.is_voided, fi.voided, 0) = 0
        AND COALESCE(ft.project_id, fi.target_project_id, fi.project_id, fi.source_project_id) = ?`,
    id
  ) || { litres: 0, cost: 0 };

  let hoseCost = 0;
  try {
    const config = require('../config');
    if (config.hydraulicEnabled) {
      const hyd = require('../hydraulic/assetBridge').getHydraulicCostsForRange({ projectId: id });
      hoseCost = Math.round(((hyd.totals && hyd.totals.effective_cents) || 0)) / 100;
    }
  } catch (_) {}

  const site_cost_summary = {
    job_cards_cost: Math.round((Number(cost && cost.total) || 0) * 100) / 100,
    direct_issues_cost: directIssuesCost,
    service_cost: serviceCost,
    hose_cost: hoseCost,
    tyre_battery_cost: tyreBatteryCost,
    total_maintenance_cost: Math.round(((Number(cost && cost.total) || 0) + directIssuesCost + serviceCost + hoseCost + tyreBatteryCost) * 100) / 100,
    hiring_revenue: hiringRevenue,
    net_excl_fuel: Math.round((hiringRevenue - ((Number(cost && cost.total) || 0) + directIssuesCost + serviceCost + hoseCost + tyreBatteryCost)) * 100) / 100,
    fuel_litres: Number(fuelAgg.litres) || 0,
    fuel_cost_separate: Number(fuelAgg.cost) || 0,
    current_vehicle_count: assets.length,
    historical_vehicle_count: historical_assets.length,
  };

  res.json({ project, sites, assets, historical_assets, cost, site_cost_summary });
}));

router.patch('/:id', requireCap('projects.manage'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (batchAPg.isPg()) {
    const out = await batchAPg.updateProject(id, req.body || {});
    if (!out) return res.status(404).json({ error: 'Project not found' });
    return res.json(out.after);
  }
  const before = get('SELECT * FROM projects WHERE id = ?', id);
  if (!before) return res.status(404).json({ error: 'Project not found' });
  const sets = [];
  const params = [];
  for (const c of ['code', 'name', 'location', 'active']) {
    if (req.body[c] !== undefined) { sets.push(`${c} = ?`); params.push(req.body[c]); }
  }
  if (sets.length) run(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
  const after = get('SELECT * FROM projects WHERE id = ?', id);
  audit.record({ userId: req.user.id, entity: 'project', entityId: id, action: 'update', before, after });
  res.json(after);
}));

router.get('/:id/cost', requireModule('projects'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const rows = batchAPg.isPg()
    ? await batchAPg.getProjectCost(req.user, id, req.query || {})
    : all(
    `SELECT strftime('%Y-%m', requested_at) AS month,
            COALESCE(SUM(labour_cost),0) labour, COALESCE(SUM(material_cost),0) material,
            COALESCE(SUM(oil_cost),0) oil, COALESCE(SUM(general_cost),0) general,
            COALESCE(SUM(external_cost),0) external, COALESCE(SUM(total_cost),0) total
       FROM job_cards WHERE project_id = ?${scope.wsSql('workshop_id', reportWs(req))}
      GROUP BY month ORDER BY month`, id
  );
  if (req.query.format === 'xlsx') {
    return sendXlsx(res, 'project-cost.xlsx', [{
      name: 'By Month',
      columns: [
        { header: 'Month', key: 'month' }, { header: 'Labour', key: 'labour' },
        { header: 'Material', key: 'material' }, { header: 'Oil', key: 'oil' },
        { header: 'General', key: 'general' }, { header: 'External', key: 'external' },
        { header: 'Total', key: 'total' },
      ], rows,
    }]);
  }
  res.json(rows);
}));

router.get('/:id/sites', asyncHandler(async (req, res) => {
  if (batchAPg.isPg()) return res.json(await batchAPg.listProjectSites(toInt(req.params.id)));
  res.json(all('SELECT * FROM sites WHERE project_id = ? ORDER BY name', toInt(req.params.id)));
}));

router.post('/:id/sites', requireCap('projects.manage'), asyncHandler(async (req, res) => {
  require_(req.body, ['name']);
  const id = toInt(req.params.id);
  if (batchAPg.isPg()) return res.status(201).json(await batchAPg.createProjectSite(id, req.body.name));
  const info = run('INSERT INTO sites (project_id, name) VALUES (?, ?)', id, req.body.name);
  res.status(201).json(get('SELECT * FROM sites WHERE id = ?', info.lastInsertRowid));
}));

module.exports = router;
