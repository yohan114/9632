'use strict';

/**
 * PostgreSQL 16 Unified Breakdown Monitoring, Site Monthly Billing Plans,
 * Bill Prefill, Sync-to-Costing, and Fuel-to-Allocation Sync Engine.
 *
 * Full async PG16 parity for Tab 3 (Sync from Fuel), Tab 4 (Breakdown Monitoring),
 * and Header Modals (Bill by Site & Month, Generate Single Bill Prefill, Sync to Costing).
 */

const { coreDb: rawCoreDb } = require('../runtime');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');
const calc = require('../../lib/billing/calc');
const siteSummaryLib = require('../../lib/billing/date_intervals');
const v2Engine = require('../../lib/fuel/v2_helpers');
const ssPg = require('./siteSummaryPostgres');

const {
  preloadMonthlyBundlePg,
  getCostingOptionsPg,
  getFuelPriceCentsPg,
  syncBillCoreLineItemsPg,
  syncBillFinalFinancialEventsPg,
  slstDate10,
  todaySlst,
  currentMonthKey,
  addIsoDays,
  daysBetweenInclusive,
  monthBounds,
  isNonMachineFuelRow,
  isBilledDirectAsset,
  resolveIssueProjectId,
  computeFuelIssueCostCents,
  isDirectBilledFlag,
  buildFuelRuns,
  cleanJobDescription,
} = ssPg;

const COMPLETE_STATUSES = new Set(['WORK_COMPLETE', 'PARTIALLY_CLOSED', 'CLOSED']);
const ALLOWED_ALLOC_BASES = new Set([
  'DRY_WITH_DRIVER', 'DRY', 'WET', 'FULLY_WET', 'FUEL_ONLY', 'BILLED_DIRECT', 'FREE_OF_CHARGE',
]);
const ALLOWED_RATE_BASES = new Set(['HOURLY', 'DAILY', 'MONTHLY', 'KM', 'FLAT']);
const WORKING_DAYS_PER_MONTH = calc.WORKING_DAYS_PER_MONTH || 25;

async function safeAll(db, sql, params = []) {
  try {
    return (await db.all(sql, params)) || [];
  } catch (err) {
    rethrowIfPgSqlError(err);
    return [];
  }
}

async function safeGet(db, sql, params = [], fallback = null) {
  try {
    return (await db.get(sql, params)) || fallback;
  } catch (err) {
    rethrowIfPgSqlError(err);
    return fallback;
  }
}

function normalizeRateBasis(raw) {
  const s = String(raw || 'HOURLY').trim().toUpperCase();
  if (s === 'PER_KM' || s === 'PERKM') return 'KM';
  if (s === 'PER_DAY' || s === 'PERDAY') return 'DAILY';
  if (s === 'PER_HOUR' || s === 'PERHOUR') return 'HOURLY';
  return ALLOWED_RATE_BASES.has(s) ? s : 'HOURLY';
}

function normalizeAllocBasis(raw, fallback = 'DRY_WITH_DRIVER') {
  const s = String(raw || fallback).trim().toUpperCase();
  return ALLOWED_ALLOC_BASES.has(s) ? s : fallback;
}

function resolveDefaultMinUnits(rateBasis, rateCard = null) {
  if (rateCard && Number(rateCard.min_bill_hours) > 0) return Number(rateCard.min_bill_hours);
  const rb = normalizeRateBasis(rateBasis);
  if (rb === 'KM') return 3000;
  if (rb === 'HOURLY') return 120;
  return 0;
}

function pickRateForMode(rateCard, billingMode) {
  if (!rateCard) return 0;
  const b = String(billingMode || 'DRY_WITH_DRIVER').toUpperCase();
  if (b === 'FUEL_ONLY') return 0;

  const isPort =
    String(rateCard.equip_type || '').toUpperCase() === 'PORTABLE'
    || String(rateCard.rate_basis || '').toUpperCase() === 'DAILY';
  const isKm =
    !isPort
    && (String(rateCard.rate_basis || '').toUpperCase() === 'KM'
      || (String(rateCard.fuel_cons_basis || '').toLowerCase() === 'km'
        && (Number(rateCard.km_wet_cents) > 0 || Number(rateCard.km_dry_cents) > 0)));

  if (isPort) {
    if (b === 'FULLY_WET' || b === 'WET') {
      return Number(rateCard.port_dw_cents || rateCard.wet_rate_cents || rateCard.port_dd_cents || rateCard.dry_rate_cents || rateCard.rate_cents || 0);
    }
    return Number(rateCard.port_dd_cents || rateCard.dry_rate_cents || rateCard.rate_cents || rateCard.port_dw_cents || 0);
  }
  if (isKm) {
    if (b === 'FULLY_WET') {
      return Number(rateCard.km_fw_cents || rateCard.fully_wet_rate_cents || rateCard.km_wet_cents || rateCard.wet_rate_cents || rateCard.km_dry_cents || rateCard.dry_rate_cents || rateCard.rate_cents || 0);
    }
    if (b === 'WET') {
      return Number(rateCard.km_wet_cents || rateCard.wet_rate_cents || rateCard.km_dry_cents || rateCard.dry_rate_cents || rateCard.rate_cents || 0);
    }
    return Number(rateCard.km_dry_cents || rateCard.dry_rate_cents || rateCard.rate_cents || rateCard.km_wet_cents || 0);
  }
  if (b === 'FULLY_WET') return Number(rateCard.fully_wet_rate_cents || rateCard.wet_rate_cents || rateCard.dry_rate_cents || rateCard.rate_cents || 0);
  if (b === 'WET') return Number(rateCard.wet_rate_cents || rateCard.dry_rate_cents || rateCard.rate_cents || 0);
  return Number(rateCard.dry_rate_cents || rateCard.rate_cents || 0);
}

function estimateDailyUnbillableCents(rateCard, workingDaysPerMonth = 25) {
  if (!rateCard) return 0;
  const rate = Number(rateCard.dry_rate_cents || rateCard.rate_cents || rateCard.wet_rate_cents || 0);
  if (!rate || rate <= 0) return 0;
  const wd = Math.max(1, Number(workingDaysPerMonth) || 25);
  const basis = String(rateCard.rate_basis || 'HOURLY').toUpperCase();
  if (basis === 'DAILY') return rate;
  if (basis === 'MONTHLY' || basis === 'FLAT') return Math.round(rate / wd);
  const minUnits = Number(rateCard.min_bill_hours) > 0
    ? Number(rateCard.min_bill_hours)
    : (basis === 'KM' ? 3000 : 120);
  return Math.round((rate * minUnits) / wd);
}

function overlapDays(startA, endA, startB, endB) {
  const s = startA > startB ? startA : startB;
  const e = endA < endB ? endA : endB;
  if (!s || !e || e < s) return 0;
  return daysBetweenInclusive(s, e);
}

async function resolveAssetPg(db, codeOrId) {
  if (codeOrId == null || codeOrId === '') return null;
  const raw = String(codeOrId).trim();
  if (/^\d+$/.test(raw)) {
    const byId = await safeGet(db, 'SELECT * FROM core.assets WHERE id = $1', [Number(raw)]);
    if (byId) return byId;
  }
  const exact = await safeGet(db, `
    SELECT * FROM core.assets
     WHERE UPPER(COALESCE(code, '')) = UPPER($1)
        OR UPPER(COALESCE(ec_code, '')) = UPPER($1)
        OR UPPER(COALESCE(registration, '')) = UPPER($1)
     LIMIT 1
  `, [raw]);
  if (exact) return exact;
  const sq = v2Engine.squashCode(raw);
  if (!sq) return null;
  return safeGet(db, `
    SELECT * FROM core.assets
     WHERE UPPER(COALESCE(code_norm, '')) = $1
        OR REGEXP_REPLACE(UPPER(COALESCE(code, '')), '[^A-Z0-9]', '', 'g') = $1
        OR REGEXP_REPLACE(UPPER(COALESCE(registration, '')), '[^A-Z0-9]', '', 'g') = $1
     LIMIT 1
  `, [sq]);
}

async function getWorkshopRepairCostMapPg(db, periodKey, assetId = null) {
  const map = new Map();
  const bounds = periodKey ? monthBounds(periodKey) : null;
  const addCents = (aid, lkr) => {
    const nAid = Number(aid);
    if (!nAid) return;
    const c = Math.round((Number(lkr) || 0) * 100);
    if (c <= 0) return;
    map.set(nAid, (map.get(nAid) || 0) + c);
  };

  if (!bounds) return map;
  const assetClause = (col, idx) => (assetId ? ` AND ${col} = $${idx}` : '');
  const [issues, parts, labour, oils, filters] = await Promise.all([
    safeAll(db, `
      SELECT i.asset_id, COALESCE(SUM(COALESCE(i.qty, 0) * COALESCE(i.unit_price, 0)), 0) AS cost
        FROM cw.issues i
       WHERE i.asset_id IS NOT NULL
         AND COALESCE(i.voided, FALSE) = FALSE
         AND i.issue_date >= $1::date AND i.issue_date <= $2::date
         ${assetClause('i.asset_id', 3)}
       GROUP BY i.asset_id
    `, assetId ? [bounds.start, bounds.end, Number(assetId)] : [bounds.start, bounds.end]),
    safeAll(db, `
      SELECT jc.asset_id, COALESCE(SUM(COALESCE(jp.qty, 0) * COALESCE(jp.unit_price, 0)), 0) AS cost
        FROM cw.job_parts jp
        JOIN cw.job_cards jc ON jc.id = jp.job_id
       WHERE jc.asset_id IS NOT NULL
         AND SUBSTRING(COALESCE(
               TO_CHAR(jc.completed_at AT TIME ZONE 'Asia/Colombo', 'YYYY-MM-DD'),
               NULLIF(TRIM(jc.started_at), ''),
               TO_CHAR(jc.closed_at AT TIME ZONE 'Asia/Colombo', 'YYYY-MM-DD'),
               TO_CHAR(jc.requested_at AT TIME ZONE 'Asia/Colombo', 'YYYY-MM-DD'),
               TO_CHAR(jc.created_at AT TIME ZONE 'Asia/Colombo', 'YYYY-MM-DD')
             ), 1, 7) = $1
         ${assetClause('jc.asset_id', 2)}
       GROUP BY jc.asset_id
    `, assetId ? [bounds.periodKey, Number(assetId)] : [bounds.periodKey]),
    safeAll(db, `
      SELECT jc.asset_id, COALESCE(SUM(COALESCE(jl.amount, COALESCE(jl.hours, 0) * COALESCE(jl.rate, 0))), 0) AS cost
        FROM cw.job_labour jl
        JOIN cw.job_cards jc ON jc.id = jl.job_id
       WHERE jc.asset_id IS NOT NULL
         AND SUBSTRING(COALESCE(
               TO_CHAR(jl.work_date, 'YYYY-MM-DD'),
               TO_CHAR(jc.completed_at AT TIME ZONE 'Asia/Colombo', 'YYYY-MM-DD'),
               NULLIF(TRIM(jc.started_at), ''),
               TO_CHAR(jc.closed_at AT TIME ZONE 'Asia/Colombo', 'YYYY-MM-DD'),
               TO_CHAR(jc.requested_at AT TIME ZONE 'Asia/Colombo', 'YYYY-MM-DD'),
               TO_CHAR(jc.created_at AT TIME ZONE 'Asia/Colombo', 'YYYY-MM-DD')
             ), 1, 7) = $1
         ${assetClause('jc.asset_id', 2)}
       GROUP BY jc.asset_id
    `, assetId ? [bounds.periodKey, Number(assetId)] : [bounds.periodKey]),
    safeAll(db, `
      SELECT sj.asset_id, COALESCE(SUM(COALESCE(so.qty, 0) * COALESCE(so.price, 0)), 0) AS cost
        FROM cw.service_oils so
        JOIN cw.service_jobs sj ON sj.id = so.service_id
       WHERE sj.asset_id IS NOT NULL
         AND sj.service_date >= $1::date AND sj.service_date <= $2::date
         ${assetClause('sj.asset_id', 3)}
       GROUP BY sj.asset_id
    `, assetId ? [bounds.start, bounds.end, Number(assetId)] : [bounds.start, bounds.end]),
    safeAll(db, `
      SELECT sj.asset_id, COALESCE(SUM(COALESCE(sf.qty, 0) * COALESCE(sf.price, 0)), 0) AS cost
        FROM cw.service_filters sf
        JOIN cw.service_jobs sj ON sj.id = sf.service_id
       WHERE sj.asset_id IS NOT NULL
         AND sj.service_date >= $1::date AND sj.service_date <= $2::date
         ${assetClause('sj.asset_id', 3)}
       GROUP BY sj.asset_id
    `, assetId ? [bounds.start, bounds.end, Number(assetId)] : [bounds.start, bounds.end]),
  ]);

  for (const rows of [issues, parts, labour, oils, filters]) {
    for (const r of rows) addCents(r.asset_id, r.cost);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Phase 4: Unified Breakdown Monitoring (PG16)
// ---------------------------------------------------------------------------

async function buildUnifiedBreakdownRecordsPg({ assetId = null, scopeMode = 'all', includeFuelOverlap = true } = {}) {
  const db = rawCoreDb();
  const nowDay = todaySlst();
  const aidNum = assetId ? Number(assetId) : null;

  const [fbRows, jobCards, unlinkedJrs, dcRows, fdcRows, fuelRows] = await Promise.all([
    safeAll(db, `
      SELECT fb.*,
             COALESCE(a.code, a.ec_code, fb.asset_code) AS resolved_code,
             a.registration, a.type AS category,
             COALESCE(p.name, fb.site_name, cp.name) AS resolved_site_name,
             COALESCE(u.full_name, u.username) AS adjusted_by_name
        FROM core.fleet_breakdowns fb
        LEFT JOIN core.assets a ON a.id = fb.asset_id
        LEFT JOIN core.projects p ON p.id = fb.project_id
        LEFT JOIN core.projects cp ON cp.id = a.current_project_id
        LEFT JOIN core.users u ON u.id = fb.adjusted_by
       ${aidNum ? 'WHERE fb.asset_id = $1' : ''}
       ORDER BY fb.breakdown_start DESC
    `, aidNum ? [aidNum] : []),
    safeAll(db, `
      SELECT j.id AS job_card_id, j.job_no, j.asset_id, j.project_id, j.site, j.field_location,
             j.workshop_id, w.name AS workshop_name, j.type, j.severity, j.status AS job_status,
             COALESCE(j.breakdown, FALSE) AS is_breakdown_flag,
             COALESCE(j.field, FALSE) AS is_field_flag,
             j.requested_at, j.started_at, j.completed_at, j.closed_at, j.partial_closed_at,
             j.reported_at, j.working_at, j.description AS job_description,
             j.job_request_id, jr.jr_no,
             TO_CHAR(jr.req_date, 'YYYY-MM-DD') AS jr_req_date,
             jr.priority AS jr_priority, jr.description AS jr_description,
             COALESCE(a.code, a.ec_code) AS vehicle_code, a.registration, a.type AS category,
             COALESCE(j.project_id,
                      (SELECT fa.project_id FROM core.fleet_asset_assignments fa
                        WHERE fa.asset_id = j.asset_id
                        ORDER BY CASE WHEN fa.end_date IS NULL THEN 0 ELSE 1 END, fa.start_date DESC LIMIT 1),
                      a.current_project_id) AS resolved_project_id,
             COALESCE(p.name, NULLIF(TRIM(j.field_location), ''), NULLIF(TRIM(j.site), ''),
                      (SELECT p2.name FROM core.fleet_asset_assignments fa2 JOIN core.projects p2 ON p2.id = fa2.project_id
                        WHERE fa2.asset_id = j.asset_id
                        ORDER BY CASE WHEN fa2.end_date IS NULL THEN 0 ELSE 1 END, fa2.start_date DESC LIMIT 1),
                      cp.name, w.name) AS resolved_site_name
        FROM cw.job_cards j
        LEFT JOIN cw.job_requests jr ON jr.id = j.job_request_id
        LEFT JOIN core.assets a ON a.id = j.asset_id
        LEFT JOIN core.projects p ON p.id = j.project_id
        LEFT JOIN core.projects cp ON cp.id = a.current_project_id
        LEFT JOIN core.workshops w ON w.id = j.workshop_id
       WHERE j.type = 'repair'
         AND j.status <> 'REJECTED'
         AND COALESCE(j.is_historical, FALSE) = FALSE
         AND j.asset_id IS NOT NULL
         AND COALESCE(j.job_no, '') NOT LIKE 'TEST/%'
         AND COALESCE(j.job_no, '') NOT LIKE 'DC/TEST/%'
         ${aidNum ? 'AND j.asset_id = $1' : ''}
       ORDER BY COALESCE(j.reported_at, j.requested_at) DESC, j.id DESC
    `, aidNum ? [aidNum] : []),
    safeAll(db, `
      SELECT jr.id AS job_request_id, jr.jr_no,
             TO_CHAR(jr.req_date, 'YYYY-MM-DD') AS req_date,
             jr.asset_id, jr.project_id, jr.priority, jr.approval_status,
             jr.description AS jr_description, jr.created_at,
             w.name AS workshop_name,
             COALESCE(a.code, a.ec_code) AS vehicle_code, a.registration, a.type AS category,
             COALESCE(jr.project_id,
                      (SELECT fa.project_id FROM core.fleet_asset_assignments fa
                        WHERE fa.asset_id = jr.asset_id
                        ORDER BY CASE WHEN fa.end_date IS NULL THEN 0 ELSE 1 END, fa.start_date DESC LIMIT 1),
                      a.current_project_id) AS resolved_project_id,
             COALESCE(p.name,
                      (SELECT p2.name FROM core.fleet_asset_assignments fa2 JOIN core.projects p2 ON p2.id = fa2.project_id
                        WHERE fa2.asset_id = jr.asset_id
                        ORDER BY CASE WHEN fa2.end_date IS NULL THEN 0 ELSE 1 END, fa2.start_date DESC LIMIT 1),
                      cp.name, w.name) AS resolved_site_name
        FROM cw.job_requests jr
        LEFT JOIN core.assets a ON a.id = jr.asset_id
        LEFT JOIN core.projects p ON p.id = jr.project_id
        LEFT JOIN core.projects cp ON cp.id = a.current_project_id
        LEFT JOIN core.workshops w ON w.id = jr.workshop_id
       WHERE jr.type = 'repair'
         AND COALESCE(jr.approval_status, '') <> 'rejected'
         AND jr.job_id IS NULL
         AND jr.asset_id IS NOT NULL
         AND COALESCE(jr.jr_no, '') NOT LIKE 'JR-TEST-%'
         ${aidNum ? 'AND jr.asset_id = $1' : ''}
       ORDER BY jr.req_date DESC, jr.id DESC
    `, aidNum ? [aidNum] : []),
    safeAll(db, `
      SELECT dc.id, dc.asset_id, TO_CHAR(dc.condition_date, 'YYYY-MM-DD') AS cond_date,
             dc.project_id, dc.notes AS reason,
             COALESCE(a.code, a.ec_code) AS vehicle_code, a.registration, a.type AS category,
             COALESCE(p.name, cp.name) AS project_name, 'dc' AS tbl
        FROM core.daily_conditions dc
        LEFT JOIN core.assets a ON a.id = dc.asset_id
        LEFT JOIN core.projects p ON p.id = dc.project_id
        LEFT JOIN core.projects cp ON cp.id = a.current_project_id
       WHERE UPPER(COALESCE(dc.state, '')) = 'BREAKDOWN'
         ${aidNum ? 'AND dc.asset_id = $1' : ''}
    `, aidNum ? [aidNum] : []),
    safeAll(db, `
      SELECT fdc.id, fdc.asset_id, TO_CHAR(fdc.condition_date, 'YYYY-MM-DD') AS cond_date,
             a.current_project_id AS project_id, fdc.breakdown_reason AS reason,
             COALESCE(a.code, a.ec_code, fdc.asset_code) AS vehicle_code, a.registration, a.type AS category,
             COALESCE(fdc.location, cp.name) AS project_name, 'fdc' AS tbl
        FROM core.fuel_daily_conditions fdc
        LEFT JOIN core.assets a ON a.id = fdc.asset_id
        LEFT JOIN core.projects cp ON cp.id = a.current_project_id
       WHERE UPPER(COALESCE(fdc.working_status, '')) = 'BREAKDOWN'
         ${aidNum ? 'AND fdc.asset_id = $1' : ''}
    `, aidNum ? [aidNum] : []),
    includeFuelOverlap
      ? safeAll(db, `
          SELECT fi.asset_id, fi.asset_code, fi.vehicle_ref, fi.litres, fi.notes,
                 TO_CHAR(fi.issue_date, 'YYYY-MM-DD') AS issue_date
            FROM core.fuel_issues fi
           WHERE COALESCE(fi.is_voided, FALSE) = FALSE
             AND COALESCE(fi.voided, FALSE) = FALSE
             AND fi.asset_id IS NOT NULL
             AND COALESCE(fi.litres, 0) > 0
             ${aidNum ? 'AND fi.asset_id = $1' : ''}
        `, aidNum ? [aidNum] : [])
      : Promise.resolve([]),
  ]);

  const fbByJobCard = new Map();
  const fbByJobReq = new Map();
  const manualRows = [];
  for (const fb of fbRows) {
    if (fb.job_card_id) fbByJobCard.set(Number(fb.job_card_id), fb);
    else if (fb.job_request_id) fbByJobReq.set(Number(fb.job_request_id), fb);
    else manualRows.push(fb);
  }

  const records = [];
  const coveredJobReqIds = new Set();

  for (const j of jobCards) {
    const jcid = Number(j.job_card_id);
    const jrid = j.job_request_id ? Number(j.job_request_id) : null;
    if (jrid) coveredJobReqIds.add(jrid);
    if (scopeMode === 'flagged' && !j.is_breakdown_flag && !j.is_field_flag && !['urgent', 'breakdown'].includes(String(j.jr_priority || '').toLowerCase())) {
      continue;
    }

    const isFlagged = Boolean(j.is_breakdown_flag) || Boolean(j.is_field_flag);
    const origStart = isFlagged
      ? (slstDate10(j.reported_at) || slstDate10(j.jr_req_date) || slstDate10(j.started_at) || slstDate10(j.requested_at) || nowDay)
      : (slstDate10(j.started_at) || slstDate10(j.reported_at) || slstDate10(j.requested_at) || slstDate10(j.jr_req_date) || nowDay);
    let origEnd = null;
    if (j.is_field_flag) {
      origEnd = slstDate10(j.working_at) || (COMPLETE_STATUSES.has(j.job_status) ? (slstDate10(j.completed_at) || slstDate10(j.closed_at) || slstDate10(j.partial_closed_at)) : null);
    } else if (COMPLETE_STATUSES.has(j.job_status)) {
      origEnd = slstDate10(j.completed_at) || slstDate10(j.closed_at) || slstDate10(j.partial_closed_at) || slstDate10(j.working_at);
    }

    const ov = fbByJobCard.get(jcid) || (jrid ? fbByJobReq.get(jrid) : null);
    const start = (ov && slstDate10(ov.breakdown_start)) || origStart;
    let end;
    let status;
    if (ov) {
      if (ov.status === 'WAIVED') {
        status = 'WAIVED';
        end = slstDate10(ov.breakdown_end) || origEnd || start;
      } else if (ov.status === 'OPEN' || !ov.breakdown_end) {
        status = 'OPEN';
        end = null;
      } else {
        status = 'CLOSED';
        end = slstDate10(ov.breakdown_end);
      }
    } else {
      end = origEnd;
      status = end ? 'CLOSED' : 'OPEN';
    }
    if (end && end < start) end = start;
    const effectiveEndForDays = end || (start <= nowDay ? nowDay : start);
    const totalDays = ov && ov.total_days != null && status !== 'OPEN'
      ? Number(ov.total_days)
      : (status === 'WAIVED' ? 0 : daysBetweenInclusive(start, effectiveEndForDays));

    records.push({
      id: ov ? ov.id : `jc-${jcid}`,
      key: `jc-${jcid}`,
      source_type: 'JOB_CARD',
      asset_id: Number(j.asset_id),
      vehicle_code: j.vehicle_code,
      registration: j.registration,
      category: j.category,
      project_id: (ov && ov.project_id ? Number(ov.project_id) : null) || (j.resolved_project_id ? Number(j.resolved_project_id) : null),
      project_name: (ov && ov.resolved_site_name) || j.resolved_site_name || 'Central Workshop',
      workshop_name: j.workshop_name || null,
      job_card_id: jcid,
      job_no: j.job_no,
      job_status: j.job_status,
      job_request_id: jrid,
      jr_no: j.jr_no || null,
      is_breakdown_flag: Boolean(j.is_breakdown_flag),
      is_field_flag: Boolean(j.is_field_flag),
      breakdown_start: start,
      breakdown_end: end,
      orig_start_date: origStart,
      orig_end_date: origEnd,
      total_days: totalDays,
      is_open: status === 'OPEN',
      status,
      reason: (ov && ov.reason) || cleanJobDescription(j.jr_description, j.job_description),
      jr_description: j.jr_description || null,
      job_description: j.job_description || null,
      admin_adjusted: Boolean(ov && ov.adjusted_at),
      adjusted_by_name: ov ? ov.adjusted_by_name : null,
      adjusted_at: ov ? ov.adjusted_at : null,
      adjustment_note: ov ? ov.adjustment_note : null,
    });
  }

  for (const jr of unlinkedJrs) {
    const jrid = Number(jr.job_request_id);
    if (coveredJobReqIds.has(jrid)) continue;
    const ov = fbByJobReq.get(jrid);
    const isUrgentOrBd = ['urgent', 'breakdown'].includes(String(jr.priority || '').toLowerCase());
    if (!isUrgentOrBd && !ov && scopeMode !== 'include_routine_jr') continue;

    const origStart = slstDate10(jr.req_date) || slstDate10(jr.created_at) || nowDay;
    const start = (ov && slstDate10(ov.breakdown_start)) || origStart;
    let end = null;
    let status = 'OPEN';
    if (ov) {
      if (ov.status === 'WAIVED') {
        status = 'WAIVED';
        end = slstDate10(ov.breakdown_end) || start;
      } else if (ov.status === 'OPEN' || !ov.breakdown_end) {
        status = 'OPEN';
        end = null;
      } else {
        status = 'CLOSED';
        end = slstDate10(ov.breakdown_end);
      }
    }
    if (end && end < start) end = start;
    const effectiveEnd = end || (start <= nowDay ? nowDay : start);
    const totalDays = status === 'WAIVED' ? 0 : daysBetweenInclusive(start, effectiveEnd);

    records.push({
      id: ov ? ov.id : `jr-${jrid}`,
      key: `jr-${jrid}`,
      source_type: 'JOB_REQUEST',
      asset_id: Number(jr.asset_id),
      vehicle_code: jr.vehicle_code,
      registration: jr.registration,
      category: jr.category,
      project_id: (ov && ov.project_id ? Number(ov.project_id) : null) || (jr.resolved_project_id ? Number(jr.resolved_project_id) : null),
      project_name: (ov && ov.resolved_site_name) || jr.resolved_site_name || 'Central Workshop',
      workshop_name: jr.workshop_name || null,
      job_card_id: null,
      job_no: null,
      job_status: `JR:${jr.approval_status}`,
      job_request_id: jrid,
      jr_no: jr.jr_no,
      is_breakdown_flag: String(jr.priority || '').toLowerCase() === 'breakdown',
      is_field_flag: false,
      breakdown_start: start,
      breakdown_end: end,
      orig_start_date: origStart,
      orig_end_date: null,
      total_days: totalDays,
      is_open: status === 'OPEN',
      status,
      reason: (ov && ov.reason) || cleanJobDescription(jr.jr_description, null),
      jr_description: jr.jr_description || null,
      job_description: null,
      admin_adjusted: Boolean(ov && ov.adjusted_at),
      adjusted_by_name: ov ? ov.adjusted_by_name : null,
      adjusted_at: ov ? ov.adjusted_at : null,
      adjustment_note: ov ? ov.adjustment_note : null,
    });
  }

  for (const fb of manualRows) {
    const start = slstDate10(fb.breakdown_start) || nowDay;
    const end = fb.status === 'OPEN' ? null : slstDate10(fb.breakdown_end);
    const status = fb.status === 'WAIVED' ? 'WAIVED' : (end ? 'CLOSED' : 'OPEN');
    const effEnd = end || (start <= nowDay ? nowDay : start);
    const totalDays = fb.total_days != null && status !== 'OPEN'
      ? Number(fb.total_days)
      : (status === 'WAIVED' ? 0 : daysBetweenInclusive(start, effEnd));

    records.push({
      id: fb.id,
      key: fb.id,
      source_type: fb.source_type || 'MANUAL',
      asset_id: fb.asset_id ? Number(fb.asset_id) : null,
      vehicle_code: fb.resolved_code || fb.asset_code,
      registration: fb.registration || null,
      category: fb.category || null,
      project_id: fb.project_id ? Number(fb.project_id) : null,
      project_name: fb.resolved_site_name || 'Central',
      workshop_name: null,
      job_card_id: null,
      job_no: fb.job_no || null,
      job_status: status,
      job_request_id: null,
      jr_no: fb.jr_no || null,
      is_breakdown_flag: true,
      is_field_flag: false,
      breakdown_start: start,
      breakdown_end: end,
      orig_start_date: slstDate10(fb.orig_start_date) || start,
      orig_end_date: slstDate10(fb.orig_end_date) || end,
      total_days: totalDays,
      is_open: status === 'OPEN',
      status,
      reason: fb.reason || 'Mechanical breakdown',
      jr_description: null,
      job_description: null,
      admin_adjusted: Boolean(fb.adjusted_at),
      adjusted_by_name: fb.adjusted_by_name || null,
      adjusted_at: fb.adjusted_at || null,
      adjustment_note: fb.adjustment_note || null,
    });
  }

  for (const c of [...dcRows, ...fdcRows]) {
    const dt = slstDate10(c.cond_date);
    if (!dt) continue;
    records.push({
      id: `${c.tbl}-${c.id}`,
      key: `${c.tbl}-${c.id}`,
      source_type: 'DAILY_CONDITION',
      asset_id: c.asset_id ? Number(c.asset_id) : null,
      vehicle_code: c.vehicle_code,
      registration: c.registration,
      category: c.category,
      project_id: c.project_id ? Number(c.project_id) : null,
      project_name: c.project_name || 'Site Log',
      workshop_name: null,
      job_card_id: null,
      job_no: null,
      job_status: 'CONDITION',
      job_request_id: null,
      jr_no: null,
      is_breakdown_flag: true,
      is_field_flag: false,
      breakdown_start: dt,
      breakdown_end: dt,
      orig_start_date: dt,
      orig_end_date: dt,
      total_days: 1,
      is_open: false,
      status: 'CLOSED',
      reason: c.reason || 'Logged breakdown on daily condition sheet',
      jr_description: null,
      job_description: null,
      admin_adjusted: false,
      adjusted_by_name: null,
      adjusted_at: null,
      adjustment_note: null,
    });
  }

  const fuelDatesByAsset = new Map();
  for (const r of fuelRows) {
    if (isNonMachineFuelRow(r, null)) continue;
    const aid = Number(r.asset_id);
    const day = slstDate10(r.issue_date);
    if (!day) continue;
    if (!fuelDatesByAsset.has(aid)) fuelDatesByAsset.set(aid, new Map());
    const dMap = fuelDatesByAsset.get(aid);
    dMap.set(day, (dMap.get(day) || 0) + (Number(r.litres) || 0));
  }

  for (const r of records) {
    if (!includeFuelOverlap || r.status === 'WAIVED' || !r.asset_id) {
      r.fuel_during_repair_days = 0;
      r.fuel_during_repair_litres = 0;
      r.fuel_during_repair_dates = [];
      r.has_fuel_during_repair = false;
      continue;
    }
    const effEnd = r.breakdown_end || (r.breakdown_start <= nowDay ? nowDay : r.breakdown_start);
    const dMap = fuelDatesByAsset.get(Number(r.asset_id));
    if (!dMap || !dMap.size || !r.breakdown_start || !effEnd || effEnd < r.breakdown_start) {
      r.fuel_during_repair_days = 0;
      r.fuel_during_repair_litres = 0;
      r.fuel_during_repair_dates = [];
      r.has_fuel_during_repair = false;
      continue;
    }
    let litres = 0;
    const dates = [];
    for (const [d, l] of dMap.entries()) {
      if (d >= r.breakdown_start && d <= effEnd) {
        dates.push(d);
        litres += l;
      }
    }
    dates.sort();
    r.fuel_during_repair_days = dates.length;
    r.fuel_during_repair_litres = Math.round(litres * 100) / 100;
    r.fuel_during_repair_dates = dates;
    r.has_fuel_during_repair = dates.length > 0;
  }

  return records;
}

async function listBreakdownsPg(_user, filters = {}) {
  const db = rawCoreDb();
  const {
    month = '',
    period = '',
    projectId = '',
    project_id = '',
    assetCode = '',
    asset_id = '',
    status = '',
    source = '',
    search = '',
    scopeMode = 'all',
  } = filters || {};

  const effMonth = String(month || period || '').trim().slice(0, 7);
  const effProjectId = projectId || project_id || '';
  const bounds = effMonth ? monthBounds(effMonth) : null;
  const nowDay = todaySlst();

  const [rateRows, billedRows, costingOpts, allRecords, repairCostMap] = await Promise.all([
    safeAll(db, 'SELECT * FROM core.fleet_rental_rates WHERE asset_id IS NOT NULL'),
    bounds
      ? safeAll(db, "SELECT DISTINCT asset_id FROM core.fleet_bills WHERE period_key = $1 AND status != 'VOID' AND asset_id IS NOT NULL", [bounds.periodKey])
      : Promise.resolve([]),
    getCostingOptionsPg(db),
    buildUnifiedBreakdownRecordsPg({ assetId: asset_id ? Number(asset_id) : null, scopeMode, includeFuelOverlap: true }),
    bounds
      ? getWorkshopRepairCostMapPg(db, bounds.periodKey)
      : getWorkshopRepairCostMapPg(db, currentMonthKey()),
  ]);

  const rateCards = new Map();
  for (const r of rateRows) {
    const aid = Number(r.asset_id);
    if (!rateCards.has(aid)) rateCards.set(aid, r);
  }
  const billedAssets = new Set(billedRows.map((r) => Number(r.asset_id)));
  const workingDaysPerMonth = costingOpts.workingDaysPerMonth || 25;

  const siteMap = new Map();
  for (const r of allRecords) {
    if (r.project_id) siteMap.set(String(r.project_id), { id: r.project_id, name: r.project_name });
    else if (r.project_name) siteMap.set(`name:${r.project_name}`, { id: null, name: r.project_name });
  }

  const filtered = [];
  for (const r of allRecords) {
    let periodDays = r.total_days || 0;
    if (bounds) {
      const effEnd = r.breakdown_end || (bounds.end < nowDay ? bounds.end : nowDay);
      if (r.breakdown_start > bounds.end) continue;
      if (r.breakdown_end && r.breakdown_end < bounds.start) continue;
      periodDays = r.status === 'WAIVED' ? 0 : overlapDays(r.breakdown_start, effEnd < r.breakdown_start ? r.breakdown_start : effEnd, bounds.start, bounds.end);
    }

    if (effProjectId && String(effProjectId) !== 'ALL') {
      if (String(r.project_id || '') !== String(effProjectId) && String(r.project_name || '').toLowerCase() !== String(effProjectId).toLowerCase()) {
        continue;
      }
    }
    if (assetCode) {
      const q = String(assetCode).trim().toUpperCase();
      if (!String(r.vehicle_code || '').toUpperCase().includes(q) && !String(r.registration || '').toUpperCase().includes(q)) {
        continue;
      }
    }
    if (status && status !== 'ALL') {
      if (status === 'OPEN' && !r.is_open) continue;
      if (status === 'CLOSED' && (r.is_open || r.status === 'WAIVED')) continue;
      if (status === 'WAIVED' && r.status !== 'WAIVED') continue;
    }
    if (source && source !== 'ALL') {
      if (source === 'JOB_RECORDS' && r.source_type !== 'JOB_CARD' && r.source_type !== 'JOB_REQUEST') continue;
      if (source !== 'JOB_RECORDS' && r.source_type !== source) continue;
    }
    if (search) {
      const q = String(search).trim().toLowerCase();
      const hay = [r.vehicle_code, r.registration, r.project_name, r.job_no, r.jr_no, r.reason, r.category]
        .filter(Boolean).join(' ').toLowerCase();
      if (!hay.includes(q)) continue;
    }

    const rc = r.asset_id ? rateCards.get(r.asset_id) : null;
    const dailyEstCents = estimateDailyUnbillableCents(rc, workingDaysPerMonth);
    const estUnbillableCents = r.status === 'WAIVED' ? 0 : Math.round(dailyEstCents * (periodDays || 0));
    const workshopRepairCostCents = r.asset_id ? (repairCostMap.get(r.asset_id) || 0) : 0;

    filtered.push({
      ...r,
      period_days: periodDays,
      billing_blocked: r.is_open,
      has_active_bill_in_period: r.asset_id ? billedAssets.has(r.asset_id) : false,
      estimated_unbillable_cents: estUnbillableCents,
      workshop_repair_cost_cents: workshopRepairCostCents,
    });
  }

  filtered.sort((a, b) => {
    if (a.is_open !== b.is_open) return a.is_open ? -1 : 1;
    return String(b.breakdown_start || '').localeCompare(String(a.breakdown_start || ''))
      || String(a.vehicle_code || '').localeCompare(String(b.vehicle_code || ''));
  });

  const daySetsByAsset = new Map();
  const repairCostBySeenAsset = new Map();
  const blockedAssets = new Set();
  const sitesSet = new Set();
  let estTotalCents = 0;
  let fuelDuringRepairCount = 0;

  for (const r of filtered) {
    if (r.is_open && r.asset_id) blockedAssets.add(r.asset_id);
    if (r.project_name) sitesSet.add(r.project_name);
    if (r.has_fuel_during_repair) fuelDuringRepairCount++;
    estTotalCents += r.estimated_unbillable_cents || 0;
    if (r.asset_id && !repairCostBySeenAsset.has(r.asset_id)) {
      repairCostBySeenAsset.set(r.asset_id, r.workshop_repair_cost_cents || 0);
    }

    if (r.status === 'WAIVED' || !r.asset_id) continue;
    const wStart = bounds ? (r.breakdown_start < bounds.start ? bounds.start : r.breakdown_start) : r.breakdown_start;
    const rawEnd = r.breakdown_end || (bounds && bounds.end < nowDay ? bounds.end : nowDay);
    const wEnd = bounds ? (rawEnd > bounds.end ? bounds.end : rawEnd) : rawEnd;
    if (!wStart || !wEnd || wEnd < wStart) continue;

    if (!daySetsByAsset.has(r.asset_id)) daySetsByAsset.set(r.asset_id, new Set());
    const set = daySetsByAsset.get(r.asset_id);
    let cur = wStart;
    for (let i = 0; i < 400 && cur <= wEnd; i++) {
      set.add(cur);
      cur = addIsoDays(cur, 1);
    }
  }

  let totalUniqueDays = 0;
  for (const set of daySetsByAsset.values()) totalUniqueDays += set.size;
  let totalWorkshopRepairCostCents = 0;
  for (const c of repairCostBySeenAsset.values()) totalWorkshopRepairCostCents += c;

  return {
    breakdowns: filtered,
    total: filtered.length,
    summary: {
      totalRecords: filtered.length,
      openCount: filtered.filter((r) => r.is_open).length,
      blockedAssetsCount: blockedAssets.size,
      totalBreakdownDays: totalUniqueDays,
      sitesAffected: sitesSet.size,
      estimatedUnbillableCents: estTotalCents,
      workshopRepairCostCents: totalWorkshopRepairCostCents,
      totalBreakdownImpactCents: totalWorkshopRepairCostCents + estTotalCents,
      fuelDuringRepairCount,
    },
    sites: [...siteMap.values()].sort((a, b) => String(a.name).localeCompare(String(b.name))),
  };
}

function computeAssetBreakdownStatusFromRecords(records, assetId, periodKey) {
  const bounds = monthBounds(periodKey);
  if (!assetId || !bounds) {
    return { billingBlocked: false, fullMonthDown: false, blockReason: null, breakdownDays: 0, closedBreakdownDays: 0, openBreakdowns: [], records: [] };
  }
  const nowDay = todaySlst();
  const overlapping = [];
  const openBreakdowns = [];
  const closedDaySet = new Set();

  for (const r of records) {
    if (Number(r.asset_id) !== Number(assetId) || r.status === 'WAIVED') continue;
    if (r.breakdown_start > bounds.end) continue;
    if (r.breakdown_end && r.breakdown_end < bounds.start) continue;

    overlapping.push(r);
    if (r.is_open) {
      openBreakdowns.push(r);
    } else {
      const s = r.breakdown_start < bounds.start ? bounds.start : r.breakdown_start;
      const e = (r.breakdown_end || r.breakdown_start) > bounds.end ? bounds.end : (r.breakdown_end || r.breakdown_start);
      let cur = s;
      for (let i = 0; i < 32 && cur <= e; i++) {
        closedDaySet.add(cur);
        cur = addIsoDays(cur, 1);
      }
    }
  }

  let blockReason = null;
  if (openBreakdowns.length > 0) {
    const first = openBreakdowns[0];
    const ref = first.job_no ? `Job ${first.job_no}` : (first.jr_no ? `Request ${first.jr_no}` : `Breakdown ${first.id}`);
    blockReason = `Cannot bill ${first.vehicle_code || 'machine'} for ${bounds.periodKey}: open breakdown since ${first.breakdown_start} (${ref} — ${first.reason}). Close the job or adjust the close date in Breakdown Monitoring first.`;
  } else if (closedDaySet.size >= bounds.daysInMonth) {
    const first = overlapping[0];
    blockReason = `Machine ${first ? first.vehicle_code : ''} was broken down for all ${bounds.daysInMonth} days of ${bounds.periodKey} and cannot be billed.`;
  }

  const allDaysSet = new Set(closedDaySet);
  for (const r of openBreakdowns) {
    const s = r.breakdown_start < bounds.start ? bounds.start : r.breakdown_start;
    const rawEnd = bounds.end < nowDay ? bounds.end : nowDay;
    const e = rawEnd > bounds.end ? bounds.end : rawEnd;
    let cur = s;
    for (let i = 0; i < 32 && cur <= e; i++) {
      allDaysSet.add(cur);
      cur = addIsoDays(cur, 1);
    }
  }

  return {
    billingBlocked: openBreakdowns.length > 0,
    fullMonthDown: closedDaySet.size >= bounds.daysInMonth,
    blockReason,
    breakdownDays: openBreakdowns.length > 0 ? allDaysSet.size : closedDaySet.size,
    closedBreakdownDays: closedDaySet.size,
    openBreakdowns,
    records: overlapping,
  };
}

async function getAssetBillingBreakdownStatusPg(assetId, periodKey) {
  if (!assetId || !monthBounds(periodKey)) {
    return { billingBlocked: false, fullMonthDown: false, blockReason: null, breakdownDays: 0, closedBreakdownDays: 0, openBreakdowns: [], records: [] };
  }
  const records = await buildUnifiedBreakdownRecordsPg({ assetId: Number(assetId), scopeMode: 'all', includeFuelOverlap: false });
  return computeAssetBreakdownStatusFromRecords(records, Number(assetId), periodKey);
}

async function createBreakdownPg(user, body = {}) {
  const db = rawCoreDb();
  const { assetId: reqAssetId, assetCode, projectId, breakdownStart, breakdownEnd, totalDays, reason, jobCardNo } = body || {};
  if ((!assetCode && !reqAssetId) || !breakdownStart) {
    throw Object.assign(new Error('Vehicle code and breakdown start date are required'), { status: 400 });
  }
  const asset = (reqAssetId ? await safeGet(db, 'SELECT * FROM core.assets WHERE id = $1', [Number(reqAssetId)]) : null)
    || await resolveAssetPg(db, assetCode);
  const start = slstDate10(breakdownStart);
  if (!start) throw Object.assign(new Error('Valid breakdownStart (YYYY-MM-DD) is required'), { status: 400 });
  const end = breakdownEnd ? slstDate10(breakdownEnd) : null;
  if (breakdownEnd && !end) throw Object.assign(new Error('Valid breakdownEnd (YYYY-MM-DD) or blank is required'), { status: 400 });
  if (end && end < start) throw Object.assign(new Error('Close date cannot be earlier than start date'), { status: 400 });

  const effProjectId = projectId ? Number(projectId) : (asset && asset.current_project_id ? Number(asset.current_project_id) : null);
  const proj = effProjectId ? await safeGet(db, 'SELECT id, name FROM core.projects WHERE id = $1', [effProjectId]) : null;
  const computedDays = end
    ? (totalDays != null && totalDays !== '' ? Number(totalDays) : daysBetweenInclusive(start, end))
    : null;
  const status = end ? 'CLOSED' : 'OPEN';
  const bdId = `fbd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const actorId = user ? Number(user.id) : 1;

  await db.run(`
    INSERT INTO core.fleet_breakdowns (
      id, asset_id, asset_code, project_id, site_name, source_type,
      breakdown_start, breakdown_end, orig_start_date, orig_end_date,
      total_days, reason, job_no, reported_by, status, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, 'MANUAL', $6, $7, $8::date, $9::date, $10, $11, $12, $13, $14, NOW(), NOW())
  `, [
    bdId,
    asset ? Number(asset.id) : null,
    asset ? (asset.code || asset.ec_code || asset.registration) : String(assetCode).toUpperCase(),
    proj ? Number(proj.id) : null,
    proj ? proj.name : null,
    start,
    end,
    start,
    end,
    computedDays,
    reason || 'Mechanical breakdown',
    jobCardNo || null,
    actorId,
    status,
  ]);
  return { ok: true, id: bdId, status, assetId: asset ? Number(asset.id) : null, start, end };
}

async function adjustBreakdownPg(user, idOrKey, body = {}) {
  const db = rawCoreDb();
  const key = String(idOrKey || '').trim();
  if (!key) throw Object.assign(new Error('Breakdown ID or record key is required'), { status: 400 });

  const actorId = user ? Number(user.id) : null;
  const startIn = body.breakdownStart !== undefined ? slstDate10(body.breakdownStart) : undefined;
  const rawEnd = body.breakdownEnd;
  const endIn = rawEnd === undefined
    ? undefined
    : (rawEnd === null || String(rawEnd).trim() === '' ? null : slstDate10(rawEnd));

  if (body.breakdownStart !== undefined && !startIn) {
    throw Object.assign(new Error('Start date must be a valid YYYY-MM-DD date'), { status: 400 });
  }
  if (rawEnd !== undefined && rawEnd !== null && String(rawEnd).trim() !== '' && !endIn) {
    throw Object.assign(new Error('Close date must be a valid YYYY-MM-DD date or left blank if still down'), { status: 400 });
  }
  const requestedStatus = body.status ? String(body.status).toUpperCase() : null;
  if (requestedStatus && !['OPEN', 'CLOSED', 'WAIVED'].includes(requestedStatus)) {
    throw Object.assign(new Error('Status must be OPEN, CLOSED, or WAIVED'), { status: 400 });
  }

  const allRecs = await buildUnifiedBreakdownRecordsPg({ scopeMode: 'all', includeFuelOverlap: false });
  const existing = allRecs.find((r) => r.id === key || r.key === key);
  if (!existing) throw Object.assign(new Error(`Breakdown record not found: ${key}`), { status: 404 });

  const nextStart = startIn || existing.breakdown_start;
  let nextEnd = endIn !== undefined ? endIn : existing.breakdown_end;
  let nextStatus = requestedStatus || (nextEnd ? 'CLOSED' : 'OPEN');
  if (nextStatus === 'OPEN') nextEnd = null;
  if (nextEnd && nextEnd < nextStart) {
    throw Object.assign(new Error('Close date cannot be earlier than start date'), { status: 400 });
  }
  const nextDays = nextStatus === 'WAIVED' ? 0 : (nextEnd ? daysBetweenInclusive(nextStart, nextEnd) : null);
  const nextReason = body.reason !== undefined ? String(body.reason || '').trim() || existing.reason : existing.reason;
  const adjNote = body.adjustmentNote !== undefined ? String(body.adjustmentNote || '').trim() : (body.note || null);
  const nowIso = new Date().toISOString();

  // Check if an override row already exists in core.fleet_breakdowns
  let existingRow = null;
  if (existing.job_card_id) {
    existingRow = await safeGet(db, 'SELECT * FROM core.fleet_breakdowns WHERE job_card_id = $1 LIMIT 1', [existing.job_card_id]);
  } else if (existing.job_request_id) {
    existingRow = await safeGet(db, 'SELECT * FROM core.fleet_breakdowns WHERE job_request_id = $1 LIMIT 1', [existing.job_request_id]);
  } else {
    existingRow = await safeGet(db, 'SELECT * FROM core.fleet_breakdowns WHERE id = $1 LIMIT 1', [existing.id]);
  }

  if (existingRow) {
    await db.run(`
      UPDATE core.fleet_breakdowns
         SET breakdown_start = $1,
             breakdown_end = $2,
             total_days = $3,
             reason = $4,
             status = $5,
             adjusted_by = $6,
             adjusted_at = $7,
             adjustment_note = COALESCE($8, adjustment_note),
             updated_at = NOW()
       WHERE id = $9
    `, [nextStart, nextEnd, nextDays, nextReason, nextStatus, actorId, nowIso, adjNote, existingRow.id]);
  } else {
    const newId = `fbd-adj-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const srcType = ['JOB_CARD', 'JOB_REQUEST', 'DAILY_CONDITION', 'MANUAL'].includes(existing.source_type)
      ? existing.source_type
      : 'MANUAL';
    await db.run(`
      INSERT INTO core.fleet_breakdowns (
        id, asset_id, asset_code, project_id, site_name, source_type,
        job_card_id, job_no, job_request_id, jr_no,
        breakdown_start, breakdown_end, orig_start_date, orig_end_date,
        total_days, reason, status, adjusted_by, adjusted_at, adjustment_note, reported_by, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::date, $14::date, $15, $16, $17, $18, $19, $20, $21, NOW(), NOW())
    `, [
      newId, existing.asset_id, existing.vehicle_code, existing.project_id, existing.project_name, srcType,
      existing.job_card_id || null, existing.job_no || null, existing.job_request_id || null, existing.jr_no || null,
      nextStart, nextEnd, existing.orig_start_date || nextStart, existing.orig_end_date || null,
      nextDays, nextReason, nextStatus, actorId, nowIso, adjNote, actorId,
    ]);
  }

  return {
    ...existing,
    breakdown_start: nextStart,
    breakdown_end: nextEnd,
    total_days: nextDays ?? daysBetweenInclusive(nextStart, todaySlst()),
    status: nextStatus,
    is_open: nextStatus === 'OPEN',
    reason: nextReason,
    admin_adjusted: true,
    adjusted_at: nowIso,
    adjustment_note: adjNote,
  };
}

// ---------------------------------------------------------------------------
// Phase 5: Site Monthly Plan, Generate-Site, Prefill & Sync-to-Costing (PG16)
// ---------------------------------------------------------------------------

async function buildSiteMonthlyPlanPg(_user, projectIdRaw, periodKey, opts = {}) {
  const bounds = monthBounds(periodKey);
  if (!bounds) throw Object.assign(new Error('Valid month (YYYY-MM) is required'), { status: 400 });

  const filterProjId = projectIdRaw && String(projectIdRaw).toUpperCase() !== 'ALL'
    ? Number(projectIdRaw)
    : null;

  const allowOpenBreakdownDeduction = Boolean(opts.allowOpenBreakdownDeduction);
  const refreshDrafts = Boolean(opts.refreshDrafts);
  const includeZeroFuel = Boolean(opts.includeZeroFuel);
  const isCurMonth = bounds.periodKey === currentMonthKey();

  const db = rawCoreDb();
  const [bundle, allBreakdownRecs, fallbackFuelPriceCents, explicitAllocRows, explicitAssignRows] = await Promise.all([
    preloadMonthlyBundlePg(bounds, { includeZeroFuel: includeZeroFuel || isCurMonth }),
    buildUnifiedBreakdownRecordsPg({ scopeMode: 'all', includeFuelOverlap: false }),
    getFuelPriceCentsPg(db, bounds.end),
    safeAll(db, "SELECT DISTINCT asset_id, project_id FROM core.fleet_vehicle_allocations WHERE COALESCE(active, TRUE) = TRUE AND (month = $1 OR is_current = TRUE)", [bounds.periodKey]),
    safeAll(db, "SELECT DISTINCT asset_id, project_id FROM core.fleet_asset_assignments WHERE start_date <= $1::date AND (end_date IS NULL OR end_date >= $2::date)", [bounds.end, bounds.start]),
  ]);

  const projectObj = filterProjId ? (bundle.projectsById.get(filterProjId) || null) : null;
  if (filterProjId && !projectObj) {
    throw Object.assign(new Error('Selected site / project not found'), { status: 404 });
  }

  const explicitSet = new Set([
    ...explicitAllocRows.map((r) => `${r.asset_id}:${r.project_id}`),
    ...explicitAssignRows.map((r) => `${r.asset_id}:${r.project_id}`),
  ]);

  const workingDaysPerMonth = bundle.costingOptions.workingDaysPerMonth || WORKING_DAYS_PER_MONTH;

  // Map existing bills by assetId+projectId (and assetId fallback when project_id is null)
  const existingBillByAssetProj = new Map();
  const existingBillByAssetNullProj = new Map();
  for (const [pid, list] of bundle.existingBillsByProject.entries()) {
    for (const b of list) {
      if (!b.asset_id) continue;
      const k = `${b.asset_id}:${pid}`;
      if (!existingBillByAssetProj.has(k)) existingBillByAssetProj.set(k, b);
    }
  }
  const nullProjBills = await safeAll(db, `
    SELECT id, asset_id, invoice_number, status, grand_total_cents, rental_amount_cents,
           breakdown_deduct_cents, fuel_litres, fuel_cost_cents, billable_units
      FROM core.fleet_bills
     WHERE period_key = $1 AND status != 'VOID' AND project_id IS NULL AND asset_id IS NOT NULL
  `, [bounds.periodKey]);
  for (const b of nullProjBills) {
    const aid = Number(b.asset_id);
    if (!existingBillByAssetNullProj.has(aid)) existingBillByAssetNullProj.set(aid, b);
  }

  const targetEntries = [];
  if (filterProjId) {
    const sMap = bundle.timelines.bySite.get(filterProjId);
    if (sMap) for (const stay of sMap.values()) targetEntries.push(stay);
  } else {
    for (const sMap of bundle.timelines.bySite.values()) {
      for (const stay of sMap.values()) targetEntries.push(stay);
    }
  }

  const items = [];
  for (const stay of targetEntries) {
    const asset = bundle.assetsMap.get(stay.assetId);
    if (!asset || isNonMachineFuelRow({}, asset)) continue;
    const allocBasesSet = new Set(stay.allocBases || []);
    if (isBilledDirectAsset(asset, allocBasesSet)) continue;

    if (stay.origin === 'CURRENT_SITE' && stay.fuelLitres <= 0 && stay.issueCount === 0) {
      const hasExplicit = explicitSet.has(`${stay.assetId}:${stay.projectId}`);
      if (!includeZeroFuel && !hasExplicit && !(filterProjId && isCurMonth)) continue;
    }

    const proj = bundle.projectsById.get(stay.projectId) || { id: stay.projectId, name: 'Central', code: null };
    const rateCard = bundle.rateCards.get(stay.assetId) || null;
    const billingMode = (stay.allocBases && stay.allocBases[0]) || (rateCard && rateCard.default_basis) || 'DRY_WITH_DRIVER';
    const rateBasis = (rateCard && rateCard.rate_basis) || (rateCard && rateCard.fuel_cons_basis === 'km' ? 'KM' : 'HOURLY');
    const rateCents = pickRateForMode(rateCard, billingMode);
    const hasRate = rateCents > 0 || billingMode === 'FUEL_ONLY';

    const siteOverlapDays = stay.postedDays || bounds.daysInMonth;
    const mergedIntervals = stay.intervals && stay.intervals.length ? stay.intervals : [{ start: bounds.start, end: bounds.end }];
    const allocDateFrom = mergedIntervals[0].start;
    const allocDateTo = mergedIntervals[mergedIntervals.length - 1].end;

    const meterSpan = (stay.maxMeter != null && stay.minMeter != null && stay.maxMeter > stay.minMeter)
      ? Math.round((stay.maxMeter - stay.minMeter) * 10) / 10
      : 0;
    const fullMinUnits = rateBasis === 'DAILY'
      ? (rateCard && Number(rateCard.min_bill_hours) > 0 ? Number(rateCard.min_bill_hours) : 0)
      : resolveDefaultMinUnits(rateBasis, rateCard);
    const proratedMinUnits = (fullMinUnits > 0 && siteOverlapDays < bounds.daysInMonth)
      ? Math.round(fullMinUnits * (siteOverlapDays / bounds.daysInMonth) * 100) / 100
      : fullMinUnits;
    const dailyStayUnits = siteOverlapDays >= bounds.daysInMonth
      ? workingDaysPerMonth
      : Math.min(workingDaysPerMonth, siteOverlapDays);
    const defaultDailyUnits = rateBasis === 'DAILY'
      ? dailyStayUnits
      : (proratedMinUnits > 0 ? proratedMinUnits : (rateBasis === 'MONTHLY' || rateBasis === 'FLAT' ? 1 : (rateBasis === 'KM' ? 3000 : 120)));
    const actualUnits = meterSpan > 0 ? meterSpan : defaultDailyUnits;

    const bdStatus = computeAssetBreakdownStatusFromRecords(allBreakdownRecs, asset.id, bounds.periodKey);
    const rawBdList = bundle.breakdownMap.get(asset.id) || [];
    const bdMerged = siteSummaryLib.mergeDateIntervals(rawBdList.map((r) => ({ start: r.start, end: r.end })));
    const activeIntervals = siteSummaryLib.subtractDateIntervals(mergedIntervals, bdMerged);
    const activeDaysInStay = activeIntervals.reduce((s, seg) => s + daysBetweenInclusive(seg.start, seg.end), 0);
    const bdDaysInStay = Math.max(0, siteOverlapDays - activeDaysInStay);
    const effectiveBdDays = allowOpenBreakdownDeduction ? bdDaysInStay : bdStatus.breakdownDays;

    const isBlocked = allowOpenBreakdownDeduction
      ? (activeDaysInStay <= 0 && (bdStatus.billingBlocked || bdStatus.fullMonthDown))
      : (bdStatus.billingBlocked || bdStatus.fullMonthDown);

    const existingBill = existingBillByAssetProj.get(`${asset.id}:${stay.projectId}`)
      || existingBillByAssetNullProj.get(asset.id)
      || null;

    const periodFuelPriceCents = (Number(stay.fuelLitres) > 0 && Number(stay.fuelCostCents) > 0)
      ? Math.round(Number(stay.fuelCostCents) / Number(stay.fuelLitres))
      : fallbackFuelPriceCents;

    const calculation = calc.calculateRentalBill({
      actualUnits,
      rateBasis,
      rateCents,
      billingMode,
      minimumUnits: proratedMinUnits,
      breakdownDays: effectiveBdDays,
      workingDaysInMonth: workingDaysPerMonth,
      daysInMonth: bounds.daysInMonth,
      fuelLitres: stay.fuelLitres || 0,
      fuelPriceCents: periodFuelPriceCents,
    });

    const totalAssetPostedDays = (bundle.timelines.byAsset.get(asset.id) && bundle.timelines.byAsset.get(asset.id).totalPostedDays) || siteOverlapDays;
    const rawAssetRepairCents = bundle.repairCostMap.get(asset.id) || 0;
    const workshopRepairCostCents = totalAssetPostedDays > 0
      ? Math.round(rawAssetRepairCents * (siteOverlapDays / totalAssetPostedDays))
      : rawAssetRepairCents;
    const lostHireRevenueCents = calculation.breakdownDeductCents || 0;
    const availabilityPct = siteOverlapDays > 0 ? Math.round((activeDaysInStay / siteOverlapDays) * 1000) / 10 : 100;

    items.push({
      assetId: asset.id,
      assetCode: asset.code || asset.ec_code || asset.registration,
      registration: asset.registration,
      assetType: asset.type || null,
      projectId: stay.projectId,
      projectName: proj.name || 'Central',
      projectCode: proj.code || null,
      driverName: stay.driverName || null,
      allocDateFrom,
      allocDateTo: (bounds.periodKey === currentMonthKey() && allocDateTo === bounds.end) ? null : allocDateTo,
      allocIsCurrent: bounds.periodKey === currentMonthKey() && allocDateTo === bounds.end,
      stayDatesLabel: stay.stayDatesLabel || '',
      stayOrigin: stay.origin || 'FUEL_TIMELINE',
      siteOverlapDays,
      activeDays: activeDaysInStay,
      workingDaysInMonth: workingDaysPerMonth,
      sources: [stay.origin || 'FUEL_TIMELINE'],
      billingMode,
      rateBasis,
      rateCents,
      hasRate,
      openingMeter: stay.minMeter,
      closingMeter: stay.maxMeter,
      actualUnits,
      minBillHours: proratedMinUnits,
      fuelLitres: Math.round((stay.fuelLitres || 0) * 100) / 100,
      fuelPriceCents: periodFuelPriceCents,
      breakdownDays: effectiveBdDays,
      lostHireRevenueCents,
      workshopRepairCostCents,
      totalBreakdownImpactCents: workshopRepairCostCents + lostHireRevenueCents,
      availabilityPct,
      billingBlocked: isBlocked,
      blockReason: isBlocked ? bdStatus.blockReason : (bdDaysInStay > 0 ? `Deducting ${bdDaysInStay} repair day(s) — ${activeDaysInStay} active days billable` : null),
      existingBill,
      canRefreshDraft: Boolean(existingBill && existingBill.status === 'DRAFT' && hasRate && !isBlocked),
      draftDeltaCents: (existingBill && existingBill.status === 'DRAFT' && calculation)
        ? (calculation.grandTotalCents - Number(existingBill.grand_total_cents || 0))
        : 0,
      calculation,
      eligible: (!existingBill || (refreshDrafts && existingBill.status === 'DRAFT')) && hasRate && !isBlocked,
    });
  }

  items.sort((a, b) =>
    String(a.projectName || '').localeCompare(String(b.projectName || ''))
    || String(a.assetCode || '').localeCompare(String(b.assetCode || ''))
  );

  return {
    month: bounds.periodKey,
    year: bounds.year,
    monthNum: bounds.month,
    periodStart: bounds.start,
    periodEnd: bounds.end,
    daysInMonth: bounds.daysInMonth,
    workingDaysInMonth: workingDaysPerMonth,
    project: projectObj ? { id: projectObj.id, code: projectObj.code, name: projectObj.name } : null,
    items,
    summary: {
      totalMachines: items.length,
      eligibleCount: items.filter((x) => x.eligible).length,
      blockedCount: items.filter((x) => x.billingBlocked).length,
      alreadyBilledCount: items.filter((x) => !!x.existingBill).length,
      refreshableDraftCount: items.filter((x) => x.canRefreshDraft).length,
      missingRateCount: items.filter((x) => !x.hasRate).length,
      estimatedGrandTotalCents: items.reduce((s, x) => s + (x.calculation ? x.calculation.grandTotalCents : 0), 0),
      totalWorkshopRepairCostCents: items.reduce((s, x) => s + (x.workshopRepairCostCents || 0), 0),
      totalLostHireRevenueCents: items.reduce((s, x) => s + (x.lostHireRevenueCents || 0), 0),
    },
  };
}

async function generateSiteBillsPg(user, body = {}) {
  const {
    projectId = 'ALL',
    month = currentMonthKey(),
    selectedAssetIds = null,
    finalise = false,
    allowOpenBreakdownDeduction = false,
    refreshDrafts = false,
    includeZeroFuel = false,
  } = body || {};

  const plan = await buildSiteMonthlyPlanPg(user, projectId, String(month).trim().slice(0, 7), {
    allowOpenBreakdownDeduction: Boolean(allowOpenBreakdownDeduction),
    refreshDrafts: Boolean(refreshDrafts),
    includeZeroFuel: Boolean(includeZeroFuel),
  });

  const db = rawCoreDb();
  const actorId = user ? Number(user.id) : 1;
  const targetStatus = finalise ? 'FINAL' : 'DRAFT';
  const filterSet = Array.isArray(selectedAssetIds) && selectedAssetIds.length
    ? new Set(selectedAssetIds.map((x) => Number(x)))
    : null;

  const lockRows = await safeAll(db, 'SELECT * FROM core.fleet_billing_period_locks WHERE period_key = $1', [plan.month]);
  const lockByProject = new Map(lockRows.map((l) => [Number(l.project_id || 0), l]));
  const monthLock = lockByProject.get(0);
  if (monthLock) {
    return {
      statusCode: 409,
      payload: {
        error: `Billing period ${plan.month} is locked${monthLock.reason ? `: ${monthLock.reason}` : ''}`,
        periodLocked: true,
        lock: monthLock,
      },
    };
  }
  if (plan.project) {
    const siteLock = lockByProject.get(Number(plan.project.id));
    if (siteLock) {
      return {
        statusCode: 409,
        payload: {
          error: `Billing period ${plan.month} for ${plan.project.name} is locked${siteLock.reason ? `: ${siteLock.reason}` : ''}`,
          periodLocked: true,
          lock: siteLock,
        },
      };
    }
  }

  let generatedBills = 0;
  let refreshedBills = 0;
  let skippedExisting = 0;
  let skippedUnrated = 0;
  const skippedBreakdowns = [];
  const skippedLocked = [];
  const createdBills = [];
  const updatedBills = [];
  const issuedDate = targetStatus === 'FINAL' ? todaySlst() : null;

  let txEarlyReturn = null;
  await db.withTransaction(async (txDb) => {
    const txLockRows = await txDb.all('SELECT * FROM core.fleet_billing_period_locks WHERE period_key = $1', [plan.month]);
    const txLockByProject = new Map(txLockRows.map((l) => [Number(l.project_id || 0), l]));
    const txMonthLock = txLockByProject.get(0);
    if (txMonthLock) {
      txEarlyReturn = {
        statusCode: 409,
        payload: {
          error: `Billing period ${plan.month} is locked${txMonthLock.reason ? `: ${txMonthLock.reason}` : ''}`,
          code: 'PERIOD_LOCKED',
          periodLocked: true,
          lock: txMonthLock,
        },
      };
      return;
    }
    if (plan.project && txLockByProject.has(Number(plan.project.id))) {
      const siteLock = txLockByProject.get(Number(plan.project.id));
      txEarlyReturn = {
        statusCode: 409,
        payload: {
          error: `Billing period ${plan.month} for ${plan.project.name} is locked${siteLock.reason ? `: ${siteLock.reason}` : ''}`,
          code: 'PERIOD_LOCKED',
          periodLocked: true,
          lock: siteLock,
        },
      };
      return;
    }

    const sortedItems = [...plan.items].sort((a, b) => Number(a.assetId || 0) - Number(b.assetId || 0));
    for (const item of sortedItems) {
      if (filterSet && !filterSet.has(Number(item.assetId))) continue;
      const siteLock = txLockByProject.get(Number(item.projectId || 0));
      if (siteLock) {
        skippedLocked.push({ assetId: item.assetId, assetCode: item.assetCode, projectName: item.projectName, reason: siteLock.reason || 'Locked' });
        continue;
      }
      if (item.billingBlocked) {
        skippedBreakdowns.push({ assetId: item.assetId, assetCode: item.assetCode, projectName: item.projectName, reason: item.blockReason });
        continue;
      }
      if (!item.hasRate) {
        skippedUnrated++;
        continue;
      }

      if (item.assetId) {
        await txDb.get(
          'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
          ['fleet_bill_asset_period', `${Number(item.assetId)}:${plan.month}`]
        );
      }

      const canRefresh = Boolean(refreshDrafts && item.existingBill && item.existingBill.status === 'DRAFT');
      if (item.existingBill && !canRefresh) {
        skippedExisting++;
        continue;
      }

      const invoiceNumber = targetStatus === 'FINAL'
        ? `INV-${plan.year}${String(plan.monthNum).padStart(2, '0')}-P${item.projectId || 0}-A${item.assetId}`
        : null;
      const notes = `Site Billing (${item.projectName} · ${plan.month})`;

      if (canRefresh) {
        const existingRow = await txDb.get('SELECT * FROM core.fleet_bills WHERE id = $1 FOR UPDATE', [item.existingBill.id]);
        if (existingRow && existingRow.status === 'DRAFT') {
          const maxRevRow = await txDb.get('SELECT COALESCE(MAX(revision_number), 0)::int AS m FROM core.fleet_bill_revisions WHERE bill_id = $1', [existingRow.id]);
          const revNo = (maxRevRow ? Number(maxRevRow.m) : 0) + 1;
          await txDb.run(`
            INSERT INTO core.fleet_bill_revisions (
              id, bill_id, revision_number, change_summary, snapshot_json, grand_total_cents, created_by, created_at
            ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, NOW())
          `, [
            `brev-${existingRow.id}-${revNo}`,
            existingRow.id,
            revNo,
            `Refreshed DRAFT bill via site generator (${plan.month})`,
            JSON.stringify({ before: { grand_total_cents: existingRow.grand_total_cents }, after: item.calculation }),
            item.calculation.grandTotalCents,
            actorId,
          ]);

          await txDb.run(`
            UPDATE core.fleet_bills
               SET invoice_number = COALESCE($1, invoice_number),
                   billing_mode = $2, rate_basis = $3, rate_cents = $4,
                   opening_meter = $5, closing_meter = $6,
                   actual_units = $7, minimum_units = $8, billable_units = $9,
                   rental_amount_cents = $10, fuel_litres = $11, fuel_cost_cents = $12,
                   breakdown_days = $13, breakdown_deduct_cents = $14,
                   subtotal_cents = $15, sscl_rate = $16, sscl_cents = $17,
                   vat_rate = $18, vat_cents = $19, grand_total_cents = $20,
                   status = $21,
                   issued_date = CASE WHEN $21 = 'FINAL' THEN $22::date ELSE issued_date END,
                   approved_by = CASE WHEN $21 = 'FINAL' THEN $23::bigint ELSE approved_by END,
                   approved_at = CASE WHEN $21 = 'FINAL' THEN NOW() ELSE approved_at END,
                   notes = $24, updated_at = NOW()
             WHERE id = $25 AND status = 'DRAFT'
          `, [
            invoiceNumber, item.billingMode, item.rateBasis, item.rateCents,
            item.openingMeter, item.closingMeter,
            item.calculation.actualUnits, item.calculation.minimumUnits, item.calculation.billableUnits,
            item.calculation.rentalAmountCents, item.calculation.fuelLitres, item.calculation.fuelChargedCents,
            item.calculation.breakdownDays, item.calculation.breakdownDeductCents,
            item.calculation.subtotalCents, item.calculation.ssclRate, item.calculation.ssclCents,
            item.calculation.vatRate, item.calculation.vatCents, item.calculation.grandTotalCents,
            targetStatus, issuedDate, actorId, notes, existingRow.id,
          ]);

          await syncBillCoreLineItemsPg(txDb, {
            billId: existingRow.id,
            billingMode: item.billingMode,
            rateBasis: item.rateBasis,
            rateCents: item.rateCents,
            calculation: item.calculation,
            fuelPriceCents: item.fuelPriceCents,
          });
          if (targetStatus === 'FINAL') {
            await syncBillFinalFinancialEventsPg(txDb, {
              billId: existingRow.id,
              assetId: item.assetId,
              assetCode: item.assetCode,
              projectId: item.projectId,
              periodEnd: plan.periodEnd,
              year: plan.year,
              month: plan.monthNum,
              calculation: item.calculation,
            });
          }
          refreshedBills++;
          updatedBills.push({ id: existingRow.id, assetCode: item.assetCode, grandTotalCents: item.calculation.grandTotalCents });
          continue;
        }
      }

      if (item.assetId) {
        const concurrentDup = await txDb.get(
          `SELECT id FROM core.fleet_bills
            WHERE asset_id = $1 AND period_key = $2 AND project_id IS NOT DISTINCT FROM $3
              AND UPPER(COALESCE(status, '')) NOT IN ('VOID', 'VOIDED', 'CANCELLED')
            LIMIT 1 FOR UPDATE`,
          [item.assetId, plan.month, item.projectId || null]
        );
        if (concurrentDup) {
          skippedExisting++;
          continue;
        }
      }

      const billId = `bill-site-${plan.month}-p${item.projectId || 0}-a${item.assetId}-${Math.random().toString(36).slice(2, 5)}`;
      await txDb.run(`
        INSERT INTO core.fleet_bills (
          id, invoice_number, year, month, period_key, period_start, period_end,
          asset_id, asset_code, asset_reg_no, driver_name, project_id, project_name, project_code,
          billing_mode, rate_basis, rate_cents, opening_meter, closing_meter,
          actual_units, minimum_units, billable_units, rental_amount_cents,
          fuel_litres, fuel_cost_cents, breakdown_days, breakdown_deduct_cents,
          subtotal_cents, sscl_rate, sscl_cents, vat_rate, vat_cents, grand_total_cents,
          status, issued_date, approved_by, approved_at, notes, generated_by
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7,
          $8, $9, $10, $11, $12, $13, $14,
          $15, $16, $17, $18, $19,
          $20, $21, $22, $23,
          $24, $25, $26, $27,
          $28, $29, $30, $31, $32, $33,
          $34, $35::date, $36, $37::timestamptz, $38, $39
        )
      `, [
        billId, invoiceNumber, plan.year, plan.monthNum, plan.month, plan.periodStart, plan.periodEnd,
        item.assetId, item.assetCode, item.registration || null, item.driverName || null,
        item.projectId || null, item.projectName || null, item.projectCode || null,
        item.billingMode, item.rateBasis, item.rateCents,
        item.openingMeter, item.closingMeter,
        item.calculation.actualUnits, item.calculation.minimumUnits, item.calculation.billableUnits,
        item.calculation.rentalAmountCents, item.calculation.fuelLitres, item.calculation.fuelChargedCents,
        item.calculation.breakdownDays, item.calculation.breakdownDeductCents,
        item.calculation.subtotalCents, item.calculation.ssclRate, item.calculation.ssclCents,
        item.calculation.vatRate, item.calculation.vatCents, item.calculation.grandTotalCents,
        targetStatus, issuedDate, targetStatus === 'FINAL' ? actorId : null,
        targetStatus === 'FINAL' ? new Date().toISOString() : null, notes, actorId,
      ]);

      await syncBillCoreLineItemsPg(txDb, {
        billId,
        billingMode: item.billingMode,
        rateBasis: item.rateBasis,
        rateCents: item.rateCents,
        calculation: item.calculation,
        fuelPriceCents: item.fuelPriceCents,
      });
      if (targetStatus === 'FINAL') {
        await syncBillFinalFinancialEventsPg(txDb, {
          billId,
          assetId: item.assetId,
          assetCode: item.assetCode,
          projectId: item.projectId,
          periodEnd: plan.periodEnd,
          year: plan.year,
          month: plan.monthNum,
          calculation: item.calculation,
        });
      }
      generatedBills++;
      createdBills.push({ id: billId, assetCode: item.assetCode, grandTotalCents: item.calculation.grandTotalCents });
    }
  });

  if (txEarlyReturn) return txEarlyReturn;

  return {
    statusCode: 201,
    payload: {
      ok: true,
      month: plan.month,
      projectId: plan.project ? plan.project.id : 'ALL',
      projectName: plan.project ? plan.project.name : 'All Sites',
      generatedBills,
      refreshedBills,
      skippedExisting,
      skippedUnrated,
      skippedLockedCount: skippedLocked.length,
      skippedLocked,
      skippedBreakdownsCount: skippedBreakdowns.length,
      skippedBreakdowns,
      createdBills,
      updatedBills,
    },
  };
}

async function syncToCostingPg(user, body = {}) {
  const month = String((body && body.month) || currentMonthKey()).trim().slice(0, 7);
  const projectId = (body && body.projectId) || 'ALL';
  const out = await generateSiteBillsPg(user, {
    projectId,
    month,
    finalise: true,
    allowOpenBreakdownDeduction: false,
    refreshDrafts: false,
  });
  if (out.statusCode !== 201) return out;
  return {
    statusCode: 200,
    payload: {
      ok: true,
      month: out.payload.month,
      projectName: out.payload.projectName,
      generatedBills: out.payload.generatedBills,
      skippedBreakdownsCount: out.payload.skippedBreakdownsCount,
      skippedBreakdowns: out.payload.skippedBreakdowns,
    },
  };
}

async function prefillBillPg(_user, query = {}) {
  const db = rawCoreDb();
  const nowYm = currentMonthKey().split('-');
  const assetCode = query.assetCode || query.asset_code;
  const y = Number(query.year || nowYm[0]);
  const m = Number(query.month || nowYm[1]);
  const targetProjId = query.projectId || query.project_id ? Number(query.projectId || query.project_id) : null;
  if (!assetCode) throw Object.assign(new Error('assetCode is required'), { status: 400 });

  const asset = await resolveAssetPg(db, assetCode);
  if (!asset) throw Object.assign(new Error(`Vehicle not found: ${assetCode}`), { status: 404 });

  const periodKey = `${y}-${String(m).padStart(2, '0')}`;
  const bounds = monthBounds(periodKey);
  if (!bounds) throw Object.assign(new Error('Valid year and month are required'), { status: 400 });

  const winFrom = addIsoDays(bounds.start, -1);
  const winTo = addIsoDays(bounds.end, 1);

  const [rateCard, tankRows, costingOpts, rawFuelRows, bdStatus, allocRow, assignRow, fallbackPriceCents, bundle] = await Promise.all([
    safeGet(db, 'SELECT * FROM core.fleet_rental_rates WHERE asset_id = $1 LIMIT 1', [asset.id]),
    safeAll(db, 'SELECT id, project_id FROM core.fuel_tanks'),
    getCostingOptionsPg(db),
    safeAll(db, `
      SELECT fi.id, fi.asset_id, fi.asset_code, fi.vehicle_ref, fi.litres,
             fi.fuel_price_cents, fi.price_per_litre_cents, fi.unit_price,
             fi.total_cost_cents, fi.cost_cents, fi.meter_reading,
             TO_CHAR(fi.issue_date, 'YYYY-MM-DD') AS issue_date,
             fi.source_tank_id, fi.bulk_tank_id, fi.source_project_id, fi.target_project_id,
             fi.project_id, fi.is_direct_billed, fi.notes
        FROM core.fuel_issues fi
       WHERE COALESCE(fi.is_voided, FALSE) = FALSE
         AND COALESCE(fi.voided, FALSE) = FALSE
         AND fi.asset_id = $1
         AND fi.issue_date >= $2::date AND fi.issue_date <= $3::date
       ORDER BY fi.issue_date ASC, fi.id ASC
    `, [asset.id, winFrom, winTo]),
    getAssetBillingBreakdownStatusPg(asset.id, periodKey),
    safeGet(db, `
      SELECT va.*, COALESCE(p.name, va.site_name) AS project_name
        FROM core.fleet_vehicle_allocations va
        LEFT JOIN core.projects p ON p.id = va.project_id
       WHERE va.asset_id = $1
         ${targetProjId ? 'AND va.project_id = $2' : ''}
       ORDER BY CASE WHEN va.month = $${targetProjId ? 3 : 2} THEN 0 ELSE 1 END,
                COALESCE(va.is_current, FALSE) DESC, va.month DESC
       LIMIT 1
    `, targetProjId ? [asset.id, targetProjId, periodKey] : [asset.id, periodKey]),
    safeGet(db, `
      SELECT fa.*, p.name AS project_name,
             TO_CHAR(fa.start_date, 'YYYY-MM-DD') AS start_date_str,
             CASE WHEN fa.end_date IS NOT NULL THEN TO_CHAR(fa.end_date, 'YYYY-MM-DD') ELSE NULL END AS end_date_str
        FROM core.fleet_asset_assignments fa
        LEFT JOIN core.projects p ON p.id = fa.project_id
       WHERE fa.asset_id = $1
         ${targetProjId ? 'AND fa.project_id = $2' : ''}
         AND fa.start_date <= $${targetProjId ? 3 : 2}::date
         AND (fa.end_date IS NULL OR fa.end_date >= $${targetProjId ? 4 : 3}::date)
       ORDER BY fa.start_date DESC
       LIMIT 1
    `, targetProjId ? [asset.id, targetProjId, bounds.end, bounds.start] : [asset.id, bounds.end, bounds.start]),
    getFuelPriceCentsPg(db, bounds.end),
    preloadMonthlyBundlePg(bounds, {}),
  ]);

  const tankProjMap = new Map(tankRows.map((t) => [String(t.id), t.project_id != null ? Number(t.project_id) : null]));
  const workingDaysPerMonth = costingOpts.workingDaysPerMonth || WORKING_DAYS_PER_MONTH;

  let fuelLitresSum = 0;
  let fuelCostCentsSum = 0;
  let minMeter = null;
  let maxMeter = null;
  const assetIsHired = isBilledDirectAsset(asset, new Set());
  for (const fi of rawFuelRows) {
    if (isNonMachineFuelRow(fi, asset)) continue;
    const d = slstDate10(fi.issue_date);
    if (!d || d < bounds.start || d > bounds.end) continue;
    const pid = resolveIssueProjectId(fi, tankProjMap);
    if (targetProjId && pid !== targetProjId) continue;
    if (!assetIsHired && !isDirectBilledFlag(fi.is_direct_billed)) {
      const fc = computeFuelIssueCostCents(fi);
      fuelLitresSum += fc.litres;
      fuelCostCentsSum += fc.costCents;
    }
    const mr = Number(fi.meter_reading);
    if (Number.isFinite(mr) && mr > 0) {
      if (minMeter == null || mr < minMeter) minMeter = mr;
      if (maxMeter == null || mr > maxMeter) maxMeter = mr;
    }
  }
  const periodFuelPriceCents = (fuelLitresSum > 0 && fuelCostCentsSum > 0)
    ? Math.round(fuelCostCentsSum / fuelLitresSum)
    : fallbackPriceCents;

  const aEntry = bundle.timelines.byAsset.get(Number(asset.id));
  let timelineStay = null;
  if (aEntry && aEntry.stays.length) {
    timelineStay = targetProjId
      ? (aEntry.stays.find((s) => s.projectId === targetProjId) || null)
      : aEntry.stays[aEntry.stays.length - 1];
  }

  const prefillRateBasis = (rateCard && rateCard.rate_basis) || (rateCard && rateCard.fuel_cons_basis === 'km' ? 'KM' : 'HOURLY');
  let actualUnits = (minMeter != null && maxMeter != null && maxMeter > minMeter)
    ? Math.round((maxMeter - minMeter) * 10) / 10
    : 0;

  const billingMode = assetIsHired
    ? 'BILLED_DIRECT'
    : ((assignRow && assignRow.billing_type)
      || (allocRow && allocRow.basis)
      || (timelineStay && timelineStay.allocBases && timelineStay.allocBases[0])
      || (rateCard && rateCard.default_basis)
      || 'DRY_WITH_DRIVER');

  const resolvedProjectId = targetProjId
    || (timelineStay && timelineStay.projectId)
    || (assignRow && assignRow.project_id ? Number(assignRow.project_id) : null)
    || (allocRow && allocRow.project_id ? Number(allocRow.project_id) : null)
    || (asset.current_project_id ? Number(asset.current_project_id) : null);
  const resolvedProj = resolvedProjectId ? bundle.projectsById.get(resolvedProjectId) : null;
  const projectName = (resolvedProj && resolvedProj.name)
    || (assignRow && assignRow.project_name)
    || (allocRow && (allocRow.project_name || allocRow.site_name))
    || null;

  const allocDateFrom = (timelineStay && timelineStay.intervals && timelineStay.intervals.length ? timelineStay.intervals[0].start : null)
    || (assignRow && assignRow.start_date_str)
    || (allocRow && allocRow.date_from)
    || null;
  const allocDateTo = (timelineStay && timelineStay.intervals && timelineStay.intervals.length ? timelineStay.intervals[timelineStay.intervals.length - 1].end : null)
    || (assignRow ? assignRow.end_date_str : (allocRow ? allocRow.date_to : null));
  const siteOverlapDays = timelineStay
    ? (timelineStay.postedDays || bounds.daysInMonth)
    : (allocDateFrom ? (overlapDays(allocDateFrom, allocDateTo || bounds.end, bounds.start, bounds.end) || bounds.daysInMonth) : bounds.daysInMonth);

  if (prefillRateBasis === 'DAILY' && actualUnits === 0) {
    actualUnits = siteOverlapDays >= bounds.daysInMonth
      ? workingDaysPerMonth
      : Math.min(workingDaysPerMonth, siteOverlapDays);
  }
  const prefillMinUnits = (prefillRateBasis === 'DAILY' && (!rateCard || !(Number(rateCard.min_bill_hours) > 0)))
    ? actualUnits
    : resolveDefaultMinUnits(prefillRateBasis, rateCard);

  return {
    asset: {
      id: Number(asset.id),
      code: asset.code || asset.ec_code,
      registration: asset.registration,
      category: asset.type,
    },
    periodKey,
    daysInMonth: bounds.daysInMonth,
    workingDaysInMonth: workingDaysPerMonth,
    isHired: assetIsHired,
    rateCard: rateCard || null,
    openingMeter: minMeter,
    closingMeter: maxMeter,
    actualUnits,
    fuelLitres: Math.round(fuelLitresSum * 100) / 100,
    fuelPriceCents: periodFuelPriceCents,
    breakdownDays: bdStatus.breakdownDays,
    billingBlocked: bdStatus.billingBlocked,
    fullMonthDown: bdStatus.fullMonthDown,
    blockReason: bdStatus.blockReason,
    openBreakdowns: bdStatus.openBreakdowns,
    breakdownRecords: bdStatus.records,
    projectId: resolvedProjectId,
    projectName,
    allocDateFrom,
    allocDateTo,
    siteOverlapDays,
    driverName: (timelineStay && timelineStay.driverName) || (assignRow && assignRow.driver_name) || (allocRow && allocRow.driver_name) || null,
    billingMode,
    rateBasis: prefillRateBasis,
    rateCents: pickRateForMode(rateCard, billingMode),
    dryRateCents: rateCard ? Number(rateCard.dry_rate_cents || rateCard.rate_cents || 0) : 0,
    wetRateCents: rateCard ? Number(rateCard.wet_rate_cents || rateCard.rate_cents || 0) : 0,
    fullyWetRateCents: rateCard ? Number(rateCard.fully_wet_rate_cents || rateCard.wet_rate_cents || 0) : 0,
    minBillHours: prefillMinUnits,
  };
}

// ---------------------------------------------------------------------------
// Phase 3: Sync Site Allocations from Fuel Ledger (PG16)
// ---------------------------------------------------------------------------

function smoothRunsForAutoAllocation(runs, minConsecutive = 2) {
  if (!runs || runs.length <= 1) return runs ? runs.map((r) => ({ ...r })) : [];
  let current = runs.map((r) => ({ ...r }));
  let changed = true;
  while (changed && current.length >= 3) {
    changed = false;
    const next = [];
    for (let i = 0; i < current.length; i++) {
      const r = current[i];
      if (
        i > 0
        && i < current.length - 1
        && r.issueCount < minConsecutive
        && current[i - 1].projectId === current[i + 1].projectId
      ) {
        changed = true;
        continue;
      }
      const prev = next[next.length - 1];
      if (prev && prev.projectId === r.projectId) {
        prev.lastDate = r.lastDate;
        prev.issueCount += r.issueCount;
        prev.totalLitres += r.totalLitres;
      } else {
        next.push({ ...r });
      }
    }
    current = next;
  }
  return current;
}

async function syncFuelAllocationsPg(user, body = {}) {
  const db = rawCoreDb();
  const periodKey = String((body && body.month) || currentMonthKey()).trim().slice(0, 7);
  const projectIdFilter = body && body.projectId ? Number(body.projectId) : null;
  const assetIdFilter = body && body.assetId ? Number(body.assetId) : null;
  const dryRun = Boolean(body && body.dryRun);
  const actorId = user ? Number(user.id) : 1;

  const bounds = monthBounds(periodKey);
  if (!bounds) throw Object.assign(new Error('Valid month (YYYY-MM) is required'), { status: 400 });

  const sqlWinStart = addIsoDays(bounds.start, -1);
  const sqlWinEnd = addIsoDays(bounds.end, 1);
  const lookbackStart = addIsoDays(bounds.start, -45);
  const lookbackEnd = bounds.start;

  const [opts, tankRows, assetRows, projRows, rateRows, rawMonthIssues, rawPrior, existingRows] = await Promise.all([
    getCostingOptionsPg(db),
    safeAll(db, 'SELECT id, project_id FROM core.fuel_tanks'),
    safeAll(db, 'SELECT * FROM core.assets'),
    safeAll(db, 'SELECT id, code, name FROM core.projects'),
    safeAll(db, 'SELECT asset_id, default_basis FROM core.fleet_rental_rates WHERE asset_id IS NOT NULL'),
    safeAll(db, `
      SELECT fi.id, fi.asset_id, fi.asset_code, fi.vehicle_ref, fi.litres, fi.notes,
             fi.driver_name, fi.source_tank_id, fi.bulk_tank_id, fi.target_project_id,
             fi.project_id, fi.source_project_id, TO_CHAR(fi.issue_date, 'YYYY-MM-DD') AS issue_date
        FROM core.fuel_issues fi
       WHERE COALESCE(fi.is_voided, FALSE) = FALSE
         AND COALESCE(fi.voided, FALSE) = FALSE
         AND fi.asset_id IS NOT NULL
         ${assetIdFilter ? 'AND fi.asset_id = $3' : ''}
         AND fi.issue_date >= $1::date AND fi.issue_date <= $2::date
       ORDER BY fi.issue_date ASC, fi.id ASC
    `, assetIdFilter ? [sqlWinStart, sqlWinEnd, assetIdFilter] : [sqlWinStart, sqlWinEnd]),
    safeAll(db, `
      SELECT fi.asset_id, fi.source_tank_id, fi.bulk_tank_id, fi.target_project_id,
             fi.project_id, fi.source_project_id, fi.asset_code, fi.vehicle_ref, fi.litres, fi.notes,
             TO_CHAR(fi.issue_date, 'YYYY-MM-DD') AS issue_date
        FROM core.fuel_issues fi
       WHERE COALESCE(fi.is_voided, FALSE) = FALSE
         AND COALESCE(fi.voided, FALSE) = FALSE
         AND fi.asset_id IS NOT NULL
         ${assetIdFilter ? 'AND fi.asset_id = $3' : ''}
         AND fi.issue_date >= $1::date AND fi.issue_date <= $2::date
       ORDER BY fi.issue_date ASC, fi.id ASC
    `, assetIdFilter ? [lookbackStart, lookbackEnd, assetIdFilter] : [lookbackStart, lookbackEnd]),
    safeAll(db, `
      SELECT * FROM core.fleet_vehicle_allocations
       WHERE month = $1 AND COALESCE(active, TRUE) = TRUE
    `, [bounds.periodKey]),
  ]);

  const tankProjMap = new Map(tankRows.map((t) => [String(t.id), t.project_id != null ? Number(t.project_id) : null]));
  const assetsMap = new Map(assetRows.map((a) => [Number(a.id), { ...a, id: Number(a.id) }]));
  const projectsMap = new Map(projRows.map((p) => [Number(p.id), { ...p, id: Number(p.id) }]));
  const rateCardBasisMap = new Map(rateRows.map((r) => [Number(r.asset_id), r.default_basis]));

  const issuesByAsset = new Map();
  for (const fi of rawMonthIssues) {
    const aid = Number(fi.asset_id);
    const day = slstDate10(fi.issue_date);
    if (!day || day < bounds.start || day > bounds.end) continue;
    const asset = assetsMap.get(aid);
    if (!asset || isNonMachineFuelRow(fi, asset)) continue;
    const pid = resolveIssueProjectId(fi, tankProjMap);
    if (!pid) continue;
    if (!issuesByAsset.has(aid)) issuesByAsset.set(aid, []);
    issuesByAsset.get(aid).push({ ...fi, asset_id: aid, _slstDay: day, _resolvedProjectId: pid });
  }

  const priorSiteByAsset = new Map();
  for (const fi of rawPrior) {
    const aid = Number(fi.asset_id);
    const day = slstDate10(fi.issue_date);
    if (!day || day >= bounds.start) continue;
    const asset = assetsMap.get(aid);
    if (!asset || isNonMachineFuelRow(fi, asset)) continue;
    const pid = resolveIssueProjectId(fi, tankProjMap);
    if (!pid) continue;
    const prev = priorSiteByAsset.get(aid);
    if (!prev || day >= prev.day) priorSiteByAsset.set(aid, { day, projectId: pid });
  }

  const existingByAsset = new Map();
  const existingByDedup = new Map();
  for (const ex of existingRows) {
    if (ex.dedupe_key) existingByDedup.set(ex.dedupe_key, ex);
    if (ex.asset_id) {
      const aid = Number(ex.asset_id);
      if (!existingByAsset.has(aid)) existingByAsset.set(aid, []);
      existingByAsset.get(aid).push(ex);
    }
  }

  const isCurMonth = bounds.periodKey === currentMonthKey();
  const items = [];
  const staleAutoIds = [];

  for (const [aid, fList] of issuesByAsset.entries()) {
    const asset = assetsMap.get(aid);
    const assetCode = (asset && (asset.code || asset.ec_code || asset.registration)) || `A-${aid}`;
    const existingForAsset = existingByAsset.get(aid) || [];
    const hasManualOrLocked = existingForAsset.some(
      (ex) => String(ex.origin || 'MANUAL').toUpperCase() === 'MANUAL' || Boolean(ex.locked)
    );
    const existingAuto = existingForAsset.filter(
      (ex) => String(ex.origin || 'MANUAL').toUpperCase() === 'AUTO_FUEL' && !ex.locked
    );

    const rawRuns = buildFuelRuns(fList, tankProjMap);
    const smoothed = smoothRunsForAutoAllocation(rawRuns, opts.autoAllocMinConsecutive || 2);
    if (!smoothed.length) continue;

    if (hasManualOrLocked) {
      const firstRun = smoothed[0];
      const proj = projectsMap.get(firstRun.projectId);
      if (!projectIdFilter || firstRun.projectId === projectIdFilter) {
        items.push({
          assetId: aid,
          assetCode,
          machineType: asset ? asset.type : null,
          projectId: firstRun.projectId,
          projectCode: proj ? proj.code : null,
          siteName: proj ? proj.name : `Project ${firstRun.projectId}`,
          dateFrom: bounds.start,
          dateTo: bounds.end,
          isCurrent: false,
          issueCount: fList.length,
          totalLitres: Math.round(fList.reduce((s, f) => s + (Number(f.litres) || 0), 0) * 100) / 100,
          action: 'SKIP_MANUAL',
          skippedManual: true,
        });
      }
      continue;
    }

    const priorSiteId = priorSiteByAsset.get(aid)?.projectId || null;
    const wantedDedupes = new Set();

    for (let idx = 0; idx < smoothed.length; idx++) {
      const r = smoothed[idx];
      if (projectIdFilter && r.projectId !== projectIdFilter) continue;
      let dateFrom = r.firstDate;
      if (idx === 0) {
        const firstDayNum = Number(r.firstDate.slice(8, 10));
        const useFull =
          opts.singleSiteFullMonthMode === 'ALWAYS_FULL'
          || priorSiteId === r.projectId
          || (opts.singleSiteFullMonthMode === 'EARLY_CUTOFF' && firstDayNum <= opts.earlyMonthCutoffDay);
        if (useFull) dateFrom = bounds.start;
      }
      const isLast = idx === smoothed.length - 1;
      const isCurrent = isCurMonth && isLast;
      const effDateTo = isCurrent ? null : (isLast ? bounds.end : addIsoDays(smoothed[idx + 1].firstDate, -1));
      const proj = projectsMap.get(r.projectId);
      const siteName = proj ? proj.name : `Project ${r.projectId}`;
      const projectCode = proj ? proj.code : null;
      const dedupeKey = idx === 0 && smoothed.length === 1
        ? `AUTO-${aid}-${r.projectId}-${bounds.periodKey}`
        : `AUTO-${aid}-${r.projectId}-${bounds.periodKey}-${idx}`;
      wantedDedupes.add(dedupeKey);

      const hired = isBilledDirectAsset(asset, new Set());
      const ownerCode = hired ? 'HIRED' : 'E&C';
      const basis = hired ? 'BILLED_DIRECT' : (rateCardBasisMap.get(aid) || 'DRY_WITH_DRIVER');
      const existing = existingByDedup.get(dedupeKey);
      let action = 'CREATE';
      if (existing) {
        const sameSpan =
          existing.date_from === dateFrom
          && (existing.date_to || null) === (effDateTo || null)
          && Boolean(existing.is_current) === isCurrent
          && String(existing.owner_code || 'E&C').toUpperCase() === ownerCode;
        action = sameSpan ? 'UNCHANGED' : 'UPDATE';
      }

      const siteLitres = fList.filter((f) => f._resolvedProjectId === r.projectId).reduce((s, f) => s + (Number(f.litres) || 0), 0);
      const siteIssuesCount = fList.filter((f) => f._resolvedProjectId === r.projectId).length;

      items.push({
        assetId: aid,
        assetCode,
        machineType: asset ? asset.type : null,
        projectId: r.projectId,
        projectCode,
        siteName,
        dedupeKey,
        dateFrom,
        dateTo: effDateTo,
        isCurrent,
        ownerCode,
        basis,
        driverName: fList.find((f) => f._resolvedProjectId === r.projectId && f.driver_name)?.driver_name || null,
        issueCount: siteIssuesCount || r.issueCount,
        totalLitres: Math.round((siteLitres || r.totalLitres) * 100) / 100,
        firstFuelDate: r.firstDate,
        lastFuelDate: r.lastDate,
        action,
        skippedManual: false,
      });
    }

    for (const ex of existingAuto) {
      if (!wantedDedupes.has(ex.dedupe_key)) staleAutoIds.push(ex.id);
    }
  }

  const summary = {
    periodKey: bounds.periodKey,
    dryRun,
    created: items.filter((i) => i.action === 'CREATE').length,
    updated: items.filter((i) => i.action === 'UPDATE').length,
    removed: staleAutoIds.length,
    skippedManual: items.filter((i) => i.action === 'SKIP_MANUAL').length,
    unchanged: items.filter((i) => i.action === 'UNCHANGED').length,
    items,
  };
  if (dryRun) return summary;

  await db.withTransaction(async (txDb) => {
    if (staleAutoIds.length > 0) {
      await txDb.run(
        'DELETE FROM core.fleet_vehicle_allocations WHERE id = ANY($1::text[]) AND COALESCE(locked, FALSE) = FALSE',
        [staleAutoIds]
      );
    }

    const assetsToSyncAssign = new Map();
    for (const it of items) {
      if (it.skippedManual) continue;
      const noteStr = `Auto-allocated from site fuel (${it.issueCount} issue${it.issueCount === 1 ? '' : 's'}, ${it.totalLitres} L)`;

      if (it.isCurrent) {
        await txDb.run(`
          UPDATE core.fleet_vehicle_allocations
             SET is_current = FALSE,
                 date_to = COALESCE(date_to, $1),
                 updated_at = NOW()
           WHERE asset_id = $2
             AND is_current = TRUE
             AND COALESCE(origin, 'MANUAL') = 'AUTO_FUEL'
             AND COALESCE(locked, FALSE) = FALSE
             AND dedupe_key != $3
        `, [addIsoDays(it.dateFrom, -1), it.assetId, it.dedupeKey]);
      }

      if (it.action === 'CREATE' || it.action === 'UPDATE') {
        const allocId = `va-auto-${bounds.periodKey}-${it.assetId}-${it.projectId}-${Math.random().toString(36).slice(2, 6)}`;
        await txDb.run(`
          INSERT INTO core.fleet_vehicle_allocations (
            id, dedupe_key, asset_id, vehicle_no, project_id, site_name,
            month, month_from, month_to, date_from, date_to, is_current, machine_type, owner_code,
            basis, active, driver_name, notes, origin, locked, created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, TRUE, $16, $17, 'AUTO_FUEL', FALSE, NOW(), NOW())
          ON CONFLICT (dedupe_key) DO UPDATE SET
            project_id = EXCLUDED.project_id,
            site_name = EXCLUDED.site_name,
            month_from = EXCLUDED.month_from,
            month_to = EXCLUDED.month_to,
            date_from = EXCLUDED.date_from,
            date_to = EXCLUDED.date_to,
            is_current = EXCLUDED.is_current,
            owner_code = EXCLUDED.owner_code,
            basis = CASE
              WHEN EXCLUDED.owner_code = 'HIRED' THEN 'BILLED_DIRECT'
              ELSE COALESCE(core.fleet_vehicle_allocations.basis, EXCLUDED.basis)
            END,
            active = TRUE,
            driver_name = COALESCE(EXCLUDED.driver_name, core.fleet_vehicle_allocations.driver_name),
            notes = EXCLUDED.notes,
            origin = 'AUTO_FUEL',
            updated_at = NOW()
           WHERE COALESCE(core.fleet_vehicle_allocations.origin, 'AUTO_FUEL') = 'AUTO_FUEL'
             AND COALESCE(core.fleet_vehicle_allocations.locked, FALSE) = FALSE
        `, [
          allocId, it.dedupeKey, it.assetId, it.assetCode, it.projectId, it.siteName,
          bounds.periodKey, bounds.periodKey, bounds.periodKey, it.dateFrom, it.dateTo || null,
          it.isCurrent, it.machineType || null, it.ownerCode || 'E&C', it.basis, it.driverName || null, noteStr,
        ]);
      }

      if (!assetsToSyncAssign.has(it.assetId)) assetsToSyncAssign.set(it.assetId, []);
      assetsToSyncAssign.get(it.assetId).push(it);
    }

    for (const [aid, segs] of assetsToSyncAssign.entries()) {
      await txDb.run(
        "DELETE FROM core.fleet_asset_assignments WHERE asset_id = $1 AND origin = 'FUEL' AND TO_CHAR(start_date, 'YYYY-MM') = $2",
        [aid, bounds.periodKey]
      );
      for (let i = 0; i < segs.length; i++) {
        const it = segs[i];
        const assignId = `fa-fuel-${bounds.periodKey}-${aid}-${it.projectId}-${i}`;
        await txDb.run(`
          INSERT INTO core.fleet_asset_assignments (
            id, asset_id, asset_code, project_id, project_code, driver_name,
            start_date, end_date, billing_type, origin, note, created_by, created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8::date, $9, 'FUEL', $10, $11, NOW(), NOW())
          ON CONFLICT (id) DO UPDATE SET
            project_id = EXCLUDED.project_id,
            start_date = EXCLUDED.start_date,
            end_date = EXCLUDED.end_date,
            billing_type = EXCLUDED.billing_type,
            updated_at = NOW()
        `, [
          assignId, aid, it.assetCode, it.projectId, it.projectCode || null, it.driverName || null,
          it.dateFrom, it.dateTo || null, it.basis, `Auto-synced from fuel (${bounds.periodKey})`, actorId,
        ]);
      }
      if (isCurMonth && segs.length > 0) {
        const latest = segs[segs.length - 1];
        await txDb.run('UPDATE core.assets SET current_project_id = $1, updated_at = NOW() WHERE id = $2', [latest.projectId, aid]);
      }
    }
  });

  return summary;
}

module.exports = {
  normalizeRateBasis,
  normalizeAllocBasis,
  resolveDefaultMinUnits,
  pickRateForMode,
  resolveAssetPg,
  listBreakdownsPg,
  getAssetBillingBreakdownStatusPg,
  createBreakdownPg,
  adjustBreakdownPg,
  buildSiteMonthlyPlanPg,
  generateSiteBillsPg,
  syncToCostingPg,
  prefillBillPg,
  syncFuelAllocationsPg,
};
