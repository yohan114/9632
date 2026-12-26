'use strict';

/**
 * Fuel-Confirmed Working Vehicles & Machinery Report — PostgreSQL 16 Async Repository
 *
 * Full parity with `src/lib/fuel/working_fleet_report.js`, delegating all calculation,
 * attribution, evidence cross-checking, and reconciliation rules to the shared core
 * `src/lib/fuel/working_fleet_report_core.js`.
 */

const { hasCap } = require('../../lib/auth');
const permissions = require('../../lib/permissions');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');
const core = require('../../lib/fuel/working_fleet_report_core');

async function safeAll(repo, sql, ...params) {
  try {
    return (await repo.all(sql, ...params)) || [];
  } catch (err) {
    rethrowIfPgSqlError(err);
    return [];
  }
}

async function resolveSectionLevelPg(repo, user, section) {
  const levels = user.permissions || {};
  if (permissions.isAccessExpired(user) || section === 'fuel') return levels[section] || 'none';
  const override = await repo.get('SELECT level FROM user_permissions WHERE user_id = ? AND section = ?', user.id, section);
  if (override && permissions.LEVELS.includes(override.level)) return override.level;
  if (!section.startsWith('fuel_')) return levels[section] || 'none';
  const parent = await repo.get("SELECT level FROM user_permissions WHERE user_id = ? AND section = 'fuel'", user.id);
  if (parent?.level === 'none') return 'none';
  const roles = user.roles || [];
  const rows = roles.length
    ? await repo.all(`SELECT level FROM role_permissions WHERE module = ? AND role IN (${roles.map(() => '?').join(',')})`, section, ...roles)
    : [];
  if (rows.length) {
    let best = 'none';
    for (const r of rows) {
      if (permissions.rank(r.level) > permissions.rank(best)) best = r.level;
    }
    return best;
  }
  return levels.fuel || 'none';
}

async function canUserViewFuelCostPg(repo, user) {
  if (!user) return false;
  if (Array.isArray(user.roles) && user.roles.includes('admin')) return true;
  const priceLevel = await resolveSectionLevelPg(repo, user, 'fuel_prices');
  if (priceLevel === 'none') return false;
  return hasCap(user, 'fuel.prices.view', 'fuel.reports.view', 'costing.view', 'fleet.profitability.view');
}

async function parseStrictProjectFilterPg(repo, query = {}) {
  const q = query || {};
  const rawVal =
    q.project_id !== undefined && q.project_id !== null && String(q.project_id).trim() !== ''
      ? q.project_id
      : (q.projectId !== undefined && q.projectId !== null && String(q.projectId).trim() !== ''
        ? q.projectId
        : (q.site_id !== undefined && q.site_id !== null && String(q.site_id).trim() !== ''
          ? q.site_id
          : (q.siteId !== undefined && q.siteId !== null && String(q.siteId).trim() !== ''
            ? q.siteId
            : null)));

  if (rawVal === null) {
    return { specified: false, projectId: null, subSiteId: null, invalid: false, raw: null };
  }

  const s = String(rawVal).trim();
  if (!s || s.toUpperCase() === 'ALL') {
    return { specified: false, projectId: null, subSiteId: null, invalid: false, raw: s };
  }

  const siteMatch = /^site:(\d+)$/i.exec(s);
  if (siteMatch) {
    const subId = Number(siteMatch[1]);
    const sub = await repo.get('SELECT id, project_id FROM sites WHERE id = ?', subId);
    if (sub && sub.project_id) {
      return { specified: true, projectId: Number(sub.project_id), subSiteId: subId, invalid: false, raw: s };
    }
    return { specified: true, projectId: null, subSiteId: subId, invalid: true, raw: s };
  }

  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (Number.isInteger(n) && n > 0) {
      return { specified: true, projectId: n, subSiteId: null, invalid: false, raw: s };
    }
    return { specified: true, projectId: null, subSiteId: null, invalid: true, raw: s };
  }

  const proj = await repo.get(
    "SELECT id FROM projects WHERE UPPER(TRIM(COALESCE(code, ''))) = UPPER(?) OR UPPER(TRIM(name)) = UPPER(?) LIMIT 1",
    s,
    s
  );
  if (proj && proj.id) {
    return { specified: true, projectId: Number(proj.id), subSiteId: null, invalid: false, raw: s };
  }

  return { specified: true, projectId: null, subSiteId: null, invalid: true, raw: s };
}

async function resolveValidatedProjectAndScopePg(repo, user, query = {}) {
  const scope = await repo.fuelScope.getFuelScope(user);
  if (scope.scoped && scope.unassigned) {
    const err = new Error('No fuel site or tank assigned to your account. Contact an Administrator before viewing Working Fleet Reports.');
    err.status = 403;
    throw err;
  }

  const projectFilter = await parseStrictProjectFilterPg(repo, query);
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

async function hasTablePg(repo, qualifiedName) {
  try {
    const r = await repo.get('SELECT to_regclass(?) AS tbl', qualifiedName);
    return Boolean(r && r.tbl);
  } catch (err) {
    rethrowIfPgSqlError(err);
    return false;
  }
}

async function buildWorkingFleetReportPg(repo, user, query = {}, opts = {}) {
  const { fromDate, toDate } = core.parseDateRangeParams(query, opts.now);
  const { scope, projectFilter } = await resolveValidatedProjectAndScopePg(repo, user, query);
  const costVisible = opts.forceHideCost ? false : await canUserViewFuelCostPg(repo, user);

  const sqlStart = core.addIsoDays(fromDate, -1);
  const sqlEnd = core.addIsoDays(toDate, 1);
  const meterStart = core.addIsoDays(fromDate, -60);
  const meterEnd = core.addIsoDays(toDate, 60);

  const [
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
    meterReadings,
    fuelMeterReadings,
    corrections,
    cutoffRow,
    hasSiteRepairs,
  ] = await Promise.all([
    safeAll(
      repo,
      `SELECT fi.*, LEFT(CAST(fi.issue_date AS TEXT), 10) AS issue_date
         FROM fuel_issues fi
        WHERE LEFT(CAST(fi.issue_date AS TEXT), 10) >= ?
          AND LEFT(CAST(fi.issue_date AS TEXT), 10) <= ?
        ORDER BY LEFT(CAST(fi.issue_date AS TEXT), 10) ASC, fi.id ASC`,
      sqlStart,
      sqlEnd
    ),
    safeAll(repo, 'SELECT * FROM assets ORDER BY id ASC'),
    safeAll(repo, 'SELECT * FROM asset_aliases'),
    safeAll(repo, "SELECT * FROM fleet_identity_mappings WHERE entity_type = 'ASSET'"),
    safeAll(repo, 'SELECT id, code, name, location, active FROM projects ORDER BY name ASC'),
    safeAll(repo, 'SELECT id, project_id, name FROM sites ORDER BY name ASC'),
    // Include inactive historical tanks so imported V2 dispensing names/projects are preserved.
    safeAll(repo, 'SELECT id, code, name, project_id, location, tank_type, active FROM fuel_tanks'),
    safeAll(repo, 'SELECT * FROM fleet_asset_assignments'),
    safeAll(repo, 'SELECT * FROM asset_moves ORDER BY move_date ASC, id ASC'),
    safeAll(repo, 'SELECT * FROM fleet_vehicle_allocations'),
    safeAll(repo, 'SELECT asset_id, category_name, equip_type FROM fleet_rental_rates WHERE asset_id IS NOT NULL'),
    safeAll(
      repo,
      `SELECT asset_id, LEFT(CAST(entry_date AS TEXT), 10) AS entry_date, run_status,
              worked_units, corrected_worked_units, clock_hours, corrected_clock_hours,
              normalized_clock_hours, r_chart_no
         FROM running_chart_entries
        WHERE LEFT(CAST(entry_date AS TEXT), 10) >= ?
          AND LEFT(CAST(entry_date AS TEXT), 10) <= ?`,
      sqlStart,
      sqlEnd
    ),
    safeAll(
      repo,
      `SELECT asset_id, LEFT(CAST(condition_date AS TEXT), 10) AS condition_date,
              working_status, breakdown_reason, location
         FROM fuel_daily_conditions
        WHERE LEFT(CAST(condition_date AS TEXT), 10) >= ?
          AND LEFT(CAST(condition_date AS TEXT), 10) <= ?`,
      sqlStart,
      sqlEnd
    ),
    safeAll(
      repo,
      `SELECT asset_id, job_no, jr_no,
              LEFT(CAST(breakdown_start AS TEXT), 10) AS breakdown_start,
              LEFT(CAST(breakdown_end AS TEXT), 10) AS breakdown_end,
              reason, status
         FROM fleet_breakdowns
        WHERE LEFT(CAST(breakdown_start AS TEXT), 10) <= ?
          AND (breakdown_end IS NULL OR LEFT(CAST(breakdown_end AS TEXT), 10) >= ?)`,
      sqlEnd,
      sqlStart
    ),
    safeAll(
      repo,
      `SELECT asset_id, reading, meter_type,
              LEFT(CAST(reading_date AS TEXT), 10) AS reading_date,
              source, created_at
         FROM meter_readings
        WHERE asset_id IS NOT NULL AND reading > 0
          AND LEFT(CAST(reading_date AS TEXT), 10) >= ?
          AND LEFT(CAST(reading_date AS TEXT), 10) <= ?`,
      meterStart,
      meterEnd
    ),
    safeAll(
      repo,
      `SELECT asset_id, meter_reading, meter_type,
              LEFT(CAST(reading_date AS TEXT), 10) AS reading_date,
              source, created_at
         FROM fuel_meter_readings
        WHERE asset_id IS NOT NULL AND meter_reading > 0
          AND LEFT(CAST(reading_date AS TEXT), 10) >= ?
          AND LEFT(CAST(reading_date AS TEXT), 10) <= ?`,
      meterStart,
      meterEnd
    ),
    safeAll(repo, 'SELECT fuel_issue_id, status, correction_type, reason FROM fuel_corrections'),
    repo.get('SELECT MAX(COALESCE(updated_at::text, issue_date::text)) AS ts FROM fuel_issues'),
    hasTablePg(repo, 'core.site_repair_entries'),
  ]);

  let siteRepairs = [];
  if (hasSiteRepairs) {
    siteRepairs = await safeAll(
      repo,
      `SELECT asset_id, job_start_date, job_close_date, started_at, closed_at,
              corrected_started_at, corrected_closed_at, corrected_status, status, repair_description
         FROM core.site_repair_entries
        WHERE asset_id IS NOT NULL
          AND COALESCE(corrected_started_at::text, job_start_date::text, started_at::text) <= ?`,
      sqlEnd
    );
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
    sourceCutoff: cutoffRow && cutoffRow.ts ? String(cutoffRow.ts) : null,
  });
}

module.exports = {
  canUserViewFuelCostPg,
  parseStrictProjectFilterPg,
  resolveValidatedProjectAndScopePg,
  buildWorkingFleetReportPg,
};
