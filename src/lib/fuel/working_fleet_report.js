'use strict';

/**
 * Fuel-Confirmed Working Vehicles & Machinery Report — SQLite Service/Repository
 *
 * Uses `src/db`, `src/lib/fuel/scope.js`, `src/lib/site_attribution.js`, and the
 * shared pure calculation engine `src/lib/fuel/working_fleet_report_core.js`.
 */

const { get, all } = require('../../db');
const { getFuelScope, effectiveFuelSectionLevel } = require('./scope');
const { hasCap } = require('../auth');
const permissions = require('../permissions');
const { parseStrictProjectFilter } = require('../site_attribution');
const core = require('./working_fleet_report_core');

function hasTable(name) {
  try {
    return Boolean(get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name));
  } catch (_) {
    return false;
  }
}

function safeAllIfTable(table, sql, ...params) {
  if (!hasTable(table)) return [];
  return all(sql, ...params);
}

function canUserViewFuelCost(user) {
  if (!user) return false;
  if (Array.isArray(user.roles) && user.roles.includes('admin')) return true;
  const priceLevel = effectiveFuelSectionLevel(user, 'fuel_prices');
  if (priceLevel === 'none') return false;
  return hasCap(user, 'fuel.prices.view', 'fuel.reports.view', 'costing.view', 'fleet.profitability.view');
}

function resolveValidatedProjectAndScope(user, query = {}) {
  const scope = getFuelScope(user);
  if (scope.scoped && scope.unassigned) {
    const err = new Error('No fuel site or tank assigned to your account. Contact an Administrator before viewing Working Fleet Reports.');
    err.status = 403;
    throw err;
  }

  const projectFilter = parseStrictProjectFilter(query, { allowAllKeyword: true });
  if (projectFilter.invalid) {
    const err = new Error(`Invalid project/site filter: "${projectFilter.raw}". Provide a valid project ID, code, name, or "ALL".`);
    err.status = 400;
    err.code = 'INVALID_SITE_FILTER';
    throw err;
  }

  if (scope.scoped && projectFilter.specified && projectFilter.projectId != null) {
    if (scope.projectId != null && Number(projectFilter.projectId) !== Number(scope.projectId)) {
      const err = new Error('Site isolation denied: your account is restricted to your assigned site and cannot view Working Fleet Reports for another site.');
      err.status = 403;
      throw err;
    }
  }

  return { scope, projectFilter };
}

function buildWorkingFleetReportSqlite(user, query = {}, opts = {}) {
  const { fromDate, toDate } = core.parseDateRangeParams(query, opts.now);
  const { scope, projectFilter } = resolveValidatedProjectAndScope(user, query);
  const costVisible = opts.forceHideCost ? false : canUserViewFuelCost(user);

  // Pad SQL date window ±1 day so timestamps near UTC midnight map accurately in SLST (+05:30).
  const sqlStart = core.addIsoDays(fromDate, -1);
  const sqlEnd = `${core.addIsoDays(toDate, 1)} 23:59:59`;

  const rawIssues = safeAllIfTable(
    'fuel_issues',
    `SELECT * FROM fuel_issues
      WHERE issue_date >= ? AND issue_date <= ?
      ORDER BY issue_date ASC, id ASC`,
    sqlStart,
    sqlEnd
  );

  const assets = safeAllIfTable('assets', 'SELECT * FROM assets ORDER BY id ASC');
  const assetAliases = safeAllIfTable('asset_aliases', 'SELECT * FROM asset_aliases');
  const identityMappings = safeAllIfTable('fleet_identity_mappings', "SELECT * FROM fleet_identity_mappings WHERE entity_type = 'ASSET'");
  const projects = safeAllIfTable('projects', 'SELECT id, code, name, location, active FROM projects ORDER BY name ASC');
  const sites = safeAllIfTable('sites', 'SELECT id, project_id, name FROM sites ORDER BY name ASC');
  // IMPORTANT: Do NOT filter active = 1 on fuel_tanks; historical imported tanks carry active = 0.
  const fuelTanks = safeAllIfTable('fuel_tanks', 'SELECT id, code, name, project_id, location, tank_type, active FROM fuel_tanks');
  const assignments = safeAllIfTable('fleet_asset_assignments', 'SELECT * FROM fleet_asset_assignments');
  const assetMoves = safeAllIfTable('asset_moves', 'SELECT * FROM asset_moves ORDER BY move_date ASC, id ASC');
  const allocations = safeAllIfTable('fleet_vehicle_allocations', 'SELECT * FROM fleet_vehicle_allocations');
  const rateCards = safeAllIfTable('fleet_rental_rates', 'SELECT asset_id, category_name, equip_type FROM fleet_rental_rates WHERE asset_id IS NOT NULL');

  const runningCharts = safeAllIfTable(
    'running_chart_entries',
    `SELECT asset_id, entry_date, run_status, worked_units, corrected_worked_units,
            clock_hours, corrected_clock_hours, normalized_clock_hours, r_chart_no
       FROM running_chart_entries
      WHERE entry_date >= ? AND entry_date <= ?`,
    sqlStart,
    sqlEnd
  );

  // Support both fuel_daily_conditions (canonical WorkshopOne) and legacy daily_conditions if present.
  let dailyConditions = [];
  if (hasTable('fuel_daily_conditions')) {
    dailyConditions = all(
      `SELECT asset_id, condition_date, working_status, breakdown_reason, location
         FROM fuel_daily_conditions
        WHERE condition_date >= ? AND condition_date <= ?`,
      sqlStart,
      sqlEnd
    );
  } else if (hasTable('daily_conditions')) {
    dailyConditions = all(
      `SELECT asset_id, condition_date, state AS working_status, notes AS breakdown_reason, NULL AS location
         FROM daily_conditions
        WHERE condition_date >= ? AND condition_date <= ?`,
      sqlStart,
      sqlEnd
    );
  }

  const breakdowns = safeAllIfTable(
    'fleet_breakdowns',
    `SELECT asset_id, job_no, jr_no, breakdown_start, breakdown_end, reason, status
       FROM fleet_breakdowns
      WHERE breakdown_start <= ?
        AND (breakdown_end IS NULL OR breakdown_end >= ?)`,
    sqlEnd,
    sqlStart
  );

  const siteRepairs = safeAllIfTable(
    'site_repair_entries',
    `SELECT asset_id, job_start_date, job_close_date, started_at, closed_at,
            corrected_started_at, corrected_closed_at, corrected_status, status, repair_description
       FROM site_repair_entries
      WHERE asset_id IS NOT NULL
        AND COALESCE(corrected_started_at, job_start_date, started_at) <= ?`,
    sqlEnd
  );

  // Load meter readings padded ±60 days so interval deltas spanning into the selected window are detected accurately.
  const meterStart = core.addIsoDays(fromDate, -60);
  const meterEnd = `${core.addIsoDays(toDate, 60)} 23:59:59`;
  const meterReadings = safeAllIfTable(
    'meter_readings',
    `SELECT asset_id, reading, meter_type, reading_date, source, created_at
       FROM meter_readings
      WHERE asset_id IS NOT NULL AND reading > 0 AND reading_date >= ? AND reading_date <= ?`,
    meterStart,
    meterEnd
  );
  const fuelMeterReadings = safeAllIfTable(
    'fuel_meter_readings',
    `SELECT asset_id, meter_reading, meter_type, reading_date, source, created_at
       FROM fuel_meter_readings
      WHERE asset_id IS NOT NULL AND meter_reading > 0 AND reading_date >= ? AND reading_date <= ?`,
    meterStart,
    meterEnd
  );

  // Corrections for audit visibility (supports fuel_corrections or legacy fuel_issue_corrections)
  let corrections = [];
  if (hasTable('fuel_corrections')) {
    corrections = all('SELECT fuel_issue_id, status, correction_type, reason FROM fuel_corrections');
  } else if (hasTable('fuel_issue_corrections')) {
    corrections = all('SELECT fuel_issue_id, status, reason FROM fuel_issue_corrections');
  }

  let sourceCutoff = null;
  if (hasTable('fuel_issues')) {
    const cut = get('SELECT MAX(COALESCE(updated_at, issue_date)) AS ts FROM fuel_issues');
    sourceCutoff = cut && cut.ts ? String(cut.ts) : null;
  }

  return core.buildWorkingFleetReportDataset({
    fromDate,
    toDate,
    rawIssues,
    assets,
    assetAliases,
    identityMappings,
    projects,
    sites,
    fuelTanks,
    assignments,
    assetMoves,
    allocations,
    rateCards,
    runningCharts,
    dailyConditions,
    breakdowns,
    siteRepairs,
    meterReadings,
    fuelMeterReadings,
    corrections,
    filters: {
      category: query.category,
      ownership: query.ownership,
      fuelType: query.fuelType || query.fuel_type,
      assetSearch: query.assetSearch || query.search,
      operationStatus: query.operationStatus || query.status,
    },
    scope,
    user,
    costVisible,
    projectFilter,
    now: opts.now || new Date(),
    sourceCutoff,
  });
}

module.exports = {
  canUserViewFuelCost,
  resolveValidatedProjectAndScope,
  buildWorkingFleetReportSqlite,
};
