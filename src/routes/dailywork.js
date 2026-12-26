'use strict';

// Daily Work — read + light-edit views over job_daily_work (PostgreSQL 16+).

const express = require('express');
const { requireCap, hasCap } = require('../lib/auth');
const permissions = require('../lib/permissions');
const { asyncHandler, toInt } = require('../lib/http');
const { sendXlsx } = require('../lib/export');
const batchAPg = require('../db/repos/batchAPostgres');
const operationsRepo = require('../db/repos/operationsRepo');

const router = express.Router();
const JOB_MATCH_SLACK_DAYS = 45;

function requireKpiAccess(req, res, next) {
  if (
    hasCap(req.user, 'dailywork.view') ||
    permissions.reaches(req.user, 'dailywork') ||
    permissions.reaches(req.user, 'labour') ||
    permissions.reaches(req.user, 'reports')
  ) {
    return next();
  }
  return res.status(403).json({ error: 'Requires Daily Work, Mechanics/Labour, or Reports access' });
}

router.get('/monthly-summary', requireCap('dailywork.view'), asyncHandler(async (req, res) => {
  res.json(await batchAPg.getDailyWorkMonthlySummary(req.user, req.query || {}));
}));

router.get('/mechanics-kpi', requireKpiAccess, asyncHandler(async (req, res) => {
  const out = await operationsRepo.mechanicsKpi(req);
  if (req.query.format === 'xlsx') {
    const scorecardCols = [
      { header: 'Mechanic', key: 'mechanic', width: 24 },
      { header: 'Workshop', key: 'workshop_name', width: 18 },
      { header: 'Hourly Rate (Rs/hr)', key: 'hourly_rate', width: 18 },
      { header: 'Regular Hrs', key: 'regular_hours', width: 14 },
      { header: 'Travel Hrs', key: 'travel_hours', width: 13 },
      { header: 'Total Working Hrs', key: 'total_hours', width: 18 },
      { header: 'Internal Wage Cost (Rs)', key: 'internal_cost', width: 22 },
      { header: 'Outside Cost Value (Rs)', key: 'outside_cost', width: 22 },
      { header: 'Net Savings (Rs)', key: 'net_savings', width: 20 },
      { header: 'ROI Multiplier (x)', key: 'roi_ratio', width: 16 },
    ];
    const periodSlug = out.month || `${out.from}_to_${out.to}`;
    return sendXlsx(res, `mechanics-kpi-${periodSlug}.xlsx`, [
      { name: 'Mechanics KPI Scorecard', columns: scorecardCols, rows: out.mechanics || [] },
    ]);
  }
  res.json(out);
}));

router.get('/mechanics-kpi/detail', requireKpiAccess, asyncHandler(async (req, res) => {
  const rawMech = String(req.query.mechanic || '').trim();
  if (!rawMech) return res.status(400).json({ error: 'mechanic parameter is required' });
  res.json(await batchAPg.getMechanicsKpiDetail(req.user, req.query || {}));
}));

router.patch('/:id/outside-cost', requireCap('dailywork.edit'), asyncHandler(async (req, res) => {
  const out = await operationsRepo.updateDailyWorkOutsideCost(req.user, toInt(req.params.id), req.body?.outside_labour);
  if (!out) return res.status(404).json({ error: 'Daily work entry not found' });
  res.json(out);
}));

router.get('/month', requireCap('dailywork.view'), asyncHandler(async (req, res) => {
  const data = await batchAPg.getDailyWorkMonth(req.user, req.query || {});
  if (req.query.format === 'xlsx') {
    const exportRows = (data.entries || []).map((e) => ({
      date: e.work_date,
      asset: e.asset_code || '',
      job_no: e.job_no,
      mechanic: e.mechanic || '',
      description: e.description || '',
      hours: e.hours,
      labour_cost: e.is_external ? e.external_value : e.labour_cost,
      outside_labour: e.outside_labour || '',
      type: e.is_external ? 'External' : 'Internal',
    }));
    return sendXlsx(res, `daily-work-log-${data.month}.xlsx`, [{
      name: `Daily Work Log ${data.month}`,
      columns: [
        { header: 'Date', key: 'date', width: 14 },
        { header: 'Vehicle', key: 'asset', width: 16 },
        { header: 'Job No', key: 'job_no', width: 18 },
        { header: 'Mechanic / Crew', key: 'mechanic', width: 26 },
        { header: 'Description of Work', key: 'description', width: 40 },
        { header: 'Hours', key: 'hours', width: 12 },
        { header: 'Labour Cost (Rs)', key: 'labour_cost', width: 18 },
        { header: 'Outside Labor (Rs)', key: 'outside_labour', width: 18 },
        { header: 'Type', key: 'type', width: 12 },
      ],
      rows: exportRows,
    }]);
  }
  res.json(data);
}));

router.get('/days', requireCap('dailywork.view'), asyncHandler(async (req, res) => {
  res.json(await batchAPg.getDailyWorkDays(req.user));
}));

router.get('/', requireCap('dailywork.view'), asyncHandler(async (req, res) => {
  res.json(await operationsRepo.listDailyWork(req.user, req.query || {}));
}));

router.post('/', requireCap('dailywork.add'), asyncHandler(async (req, res) => {
  const row = await operationsRepo.createDailyWork(req.user, req.body || {});
  res.status(201).json(row);
}));

router.post('/bulk-log', requireCap('dailywork.bulk_log', 'dailywork.edit'), asyncHandler(async (req, res) => {
  const out = await operationsRepo.bulkLogDailyWork(req.user, req.body || {});
  res.status(201).json(out);
}));

router.patch('/:id', requireCap('dailywork.edit'), asyncHandler(async (req, res) => {
  const out = await operationsRepo.updateDailyWork(req.user, toInt(req.params.id), req.body || {});
  if (!out) return res.status(404).json({ error: 'Entry not found' });
  res.json(out);
}));

router.delete('/:id', requireCap('dailywork.delete', 'dailywork.edit'), asyncHandler(async (req, res) => {
  const out = await operationsRepo.deleteDailyWork(req.user, toInt(req.params.id));
  if (!out) return res.status(404).json({ error: 'Entry not found' });
  res.json(out);
}));

router.post('/batch-update', requireCap('dailywork.edit'), asyncHandler(async (req, res) => {
  const out = await operationsRepo.batchUpdateDailyWork(req.user, req.body?.updates);
  res.json(out);
}));

module.exports = router;
module.exports.JOB_MATCH_SLACK_DAYS = JOB_MATCH_SLACK_DAYS;
