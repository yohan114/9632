'use strict';

/**
 * PostgreSQL 16 Site Summary Bill Engine & Batch Generator
 *
 * Full async PostgreSQL parity with:
 *   - src/lib/billing/site_summary.js
 *   - src/lib/billing/fuel_timeline.js
 *   - src/lib/billing/breakdowns.js
 *   - POST /api/hire/bills/site-summary/generate
 *
 * Uses pure-JS calculation helpers from site_summary.js and parallel batched
 * PG16 queries (zero N+1 loops, zero silent SQL error swallowing).
 */

const { coreDb: rawCoreDb } = require('../runtime');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');
const {
  coherentMeterDelta,
  mergeDateIntervals,
  subtractDateIntervals,
} = require('../../lib/billing/date_intervals');
const calc = require('../../lib/billing/calc');

const NON_MACHINE_CODE_RE = /^(TRANSFER|CORRECTION|LABORATORY|LAB|PUMP[-_ ]?ADJ|STOCK[-_ ]?ADJ)[-_ ]|^SITE[-_]|^(OTH-CEP03E|DATABASE CHANGING ERROR|ERROR CORRECTION|FIRE DRILL|GENERAL\s*\/\s*CLEANING)$/i;
const NON_MACHINE_TEXT_RE = /\b(not a machine|transferred out|pump correction|stock adjustment|laboratory work)\b/i;
const HIRED_DIRECT_TEXT_RE = /\(hired\)|ownership:\s*hired|\b(billed[_ ]?direct|settled direct|billed[_ ]?outside|paid outside)\b/i;
const PORTABLE_CODE_RE = /^(WG|GE|WP|CP|CV|RM|PP|LT)-/i;
const COMPLETE_STATUSES = new Set(['WORK_COMPLETE', 'PARTIALLY_CLOSED', 'CLOSED']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const COSTING_OPTION_DEFAULTS = Object.freeze({
  earlyMonthCutoffDay: 10,
  workingDaysPerMonth: 25,
  autoAllocMinConsecutive: 2,
  singleSiteFullMonthMode: 'EARLY_CUTOFF',
});
const ALLOWED_SINGLE_SITE_MODES = new Set(['EARLY_CUTOFF', 'ALWAYS_FULL', 'ACTUAL_FROM_FIRST_FUEL']);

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

function slstDate10(raw) {
  if (!raw) return null;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    if (!Number.isFinite(ms)) return null;
    return new Date(ms + 330 * 60000).toISOString().slice(0, 10);
  }
  const s = String(raw).trim();
  if (!s) return null;
  if (DATE_RE.test(s)) return s;

  let ms = NaN;
  if (/[Zz]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    ms = Date.parse(s.includes('T') ? s : s.replace(' ', 'T'));
  } else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s)) {
    const iso = s.includes('T') ? `${s}Z` : `${s.replace(' ', 'T')}Z`;
    ms = Date.parse(iso);
  }
  if (Number.isFinite(ms)) {
    return new Date(ms + 330 * 60000).toISOString().slice(0, 10);
  }
  const prefix = s.slice(0, 10);
  return DATE_RE.test(prefix) ? prefix : null;
}

function d10(raw) {
  return slstDate10(raw);
}

function todaySlst() {
  return slstDate10(new Date());
}

function currentMonthKey() {
  return todaySlst().slice(0, 7);
}

function addIsoDays(isoDate, deltaDays) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function daysBetweenInclusive(startDay, endDay) {
  const s = d10(startDay);
  const e = d10(endDay);
  if (!s || !e || e < s) return 0;
  const ms = Date.parse(`${e}T00:00:00Z`) - Date.parse(`${s}T00:00:00Z`);
  if (!Number.isFinite(ms) || ms < 0) return 0;
  return Math.floor(ms / 86400000) + 1;
}

function monthBounds(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || '').trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (month < 1 || month > 12) return null;
  const daysInMonth = new Date(year, month, 0).getDate();
  const periodKey = `${m[1]}-${m[2]}`;
  return {
    periodKey,
    year,
    month,
    daysInMonth,
    start: `${periodKey}-01`,
    end: `${periodKey}-${String(daysInMonth).padStart(2, '0')}`,
  };
}

function clampDate(d, minD, maxD) {
  const s = slstDate10(d);
  if (!s) return null;
  if (s < minD) return minD;
  if (s > maxD) return maxD;
  return s;
}

function intersectDateIntervals(intervalsA, intervalsB) {
  if (!intervalsA.length || !intervalsB.length) return [];
  const out = [];
  for (const a of intervalsA) {
    for (const b of intervalsB) {
      const s = a.start > b.start ? a.start : b.start;
      const e = a.end < b.end ? a.end : b.end;
      if (s <= e) out.push({ start: s, end: e });
    }
  }
  return mergeDateIntervals(out);
}

function daysInIntervals(intervals) {
  return intervals.reduce((sum, seg) => sum + daysBetweenInclusive(seg.start, seg.end), 0);
}

function dateInIntervals(dateStr, intervals) {
  const d = slstDate10(dateStr);
  if (!d) return false;
  return intervals.some((seg) => d >= seg.start && d <= seg.end);
}

function fmtShortDay(iso) {
  if (!iso || iso.length < 10) return iso || '';
  const mNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const m = Number(iso.slice(5, 7));
  const d = Number(iso.slice(8, 10));
  return `${d} ${mNames[m - 1] || iso.slice(5, 7)}`;
}

function formatIntervalSpans(intervals) {
  return (intervals || []).map((seg) => (seg.start === seg.end
    ? fmtShortDay(seg.start)
    : `${fmtShortDay(seg.start)}–${fmtShortDay(seg.end)}`)).join(', ');
}

function isNonMachineFuelRow(issue, asset) {
  const code = String((asset && (asset.code || asset.ec_code)) || (issue && (issue.asset_code || issue.vehicle_ref)) || '').trim();
  const text = `${(asset && asset.type) || ''} ${(asset && asset.notes) || ''} ${(issue && issue.notes) || ''}`;
  if (NON_MACHINE_CODE_RE.test(code)) return true;
  if (NON_MACHINE_TEXT_RE.test(text)) return true;
  if (issue && Number(issue.litres) < 0) return true;
  return false;
}

function isBilledDirectAsset(asset, allocBasesSet) {
  if (allocBasesSet && (allocBasesSet.has('BILLED_DIRECT') || allocBasesSet.has('FREE_OF_CHARGE'))) return true;
  if (!asset) return false;
  if (String(asset.ownership || '').trim().toUpperCase() === 'HIRED') return true;
  const text = `${asset.type || ''} ${asset.notes || ''} ${asset.category || ''}`;
  return HIRED_DIRECT_TEXT_RE.test(text);
}

function resolveIssueProjectId(fi, tankProjMap) {
  if (!fi) return null;
  const tankId = fi.source_tank_id || fi.bulk_tank_id;
  if (tankId != null && tankProjMap) {
    const tp = tankProjMap.get(String(tankId));
    if (tp != null && Number.isFinite(Number(tp)) && Number(tp) > 0) {
      return Number(tp);
    }
  }
  const cand = fi.target_project_id || fi.project_id || fi.source_project_id || null;
  return cand != null && Number(cand) > 0 ? Number(cand) : null;
}

function computeFuelIssueCostCents(fi) {
  const l = Number(fi.litres) || 0;
  const p = Number(fi.price_per_litre_cents || fi.fuel_price_cents || 0) || Math.round((Number(fi.unit_price) || 0) * 100);
  const c = Number(fi.total_cost_cents || fi.cost_cents || 0) || Math.round(l * p);
  return { litres: l, priceCents: p, costCents: Math.round(c) };
}

function isDirectBilledFlag(v) {
  return v === true || v === 1 || v === '1' || v === 'true';
}

function resolveModeForAsset(asset, rateCard) {
  const eq = String((rateCard && rateCard.equip_type) || '').toUpperCase();
  const cat = String((rateCard && rateCard.category_name) || (asset && (asset.category || asset.type)) || '').toUpperCase();
  const rb = String((rateCard && rateCard.rate_basis) || '').toUpperCase();
  const fcb = String((rateCard && rateCard.fuel_cons_basis) || '').toLowerCase();
  const mt = String((asset && asset.meter_type) || '').toUpperCase();
  const code = String((asset && (asset.code || asset.ec_code)) || '');

  if (eq === 'PORTABLE' || cat === 'PORTABLE' || rb === 'DAILY' || (!rateCard && PORTABLE_CODE_RE.test(code))) {
    return 'perday';
  }
  if (rb === 'KM' || fcb === 'km' || (!rateCard && mt === 'KM')) {
    return 'perkm';
  }
  if (PORTABLE_CODE_RE.test(code) && !(rateCard && (rateCard.dry_rate_cents || rateCard.wet_rate_cents || rateCard.hr_wet_cents || rateCard.hr_dry_cents))) {
    return 'perday';
  }
  return 'hourly';
}

function resolveHireBasis(basisMode, allocBasisList) {
  const req = String(basisMode || 'SUMMARY_WET').trim().toUpperCase();
  if (req === 'DRY' || req === 'DRY_WITH_DRIVER' || req === 'D') return 'd';
  if (req === 'WET' || req === 'W') return 'w';
  if (req === 'FULLY_WET' || req === 'FW') return 'fw';

  const primary = String((allocBasisList && allocBasisList[0]) || '').toUpperCase();
  if (req === 'ALLOCATION') {
    if (primary === 'FULLY_WET' || primary === 'FW') return 'fw';
    if (primary === 'WET' || primary === 'W') return 'w';
    return 'd';
  }
  if (primary === 'FULLY_WET' || primary === 'FW') return 'fw';
  return 'w';
}

function pickRateCentsForSummary(rateCard, mode, hireBasis, fallbackDailyCents = null) {
  if (!rateCard) return fallbackDailyCents || null;
  const pickPositive = (...vals) => {
    for (const v of vals) {
      if (v != null && Number(v) > 0) return Math.round(Number(v));
    }
    return null;
  };
  if (mode === 'perkm') {
    if (hireBasis === 'fw') return pickPositive(rateCard.km_fw_cents, rateCard.fully_wet_rate_cents, rateCard.km_wet_cents, rateCard.wet_rate_cents, rateCard.km_dry_cents, rateCard.dry_rate_cents, rateCard.rate_cents);
    if (hireBasis === 'd') return pickPositive(rateCard.km_dry_cents, rateCard.dry_rate_cents, rateCard.rate_cents, rateCard.km_wet_cents, rateCard.wet_rate_cents);
    return pickPositive(rateCard.km_wet_cents, rateCard.wet_rate_cents, rateCard.km_dry_cents, rateCard.dry_rate_cents, rateCard.rate_cents);
  }
  if (mode === 'perday') {
    const picked = hireBasis === 'd'
      ? pickPositive(rateCard.port_dd_cents, rateCard.dy_dry_cents, rateCard.dry_rate_cents, rateCard.rate_cents, rateCard.port_dw_cents, rateCard.dy_wet_cents, rateCard.wet_rate_cents)
      : hireBasis === 'fw'
        ? pickPositive(rateCard.dy_fw_cents, rateCard.fully_wet_rate_cents, rateCard.port_dw_cents, rateCard.dy_wet_cents, rateCard.wet_rate_cents, rateCard.port_dd_cents, rateCard.dry_rate_cents)
        : pickPositive(rateCard.port_dw_cents, rateCard.dy_wet_cents, rateCard.wet_rate_cents, rateCard.port_dd_cents, rateCard.dy_dry_cents, rateCard.dry_rate_cents, rateCard.rate_cents);
    return picked || fallbackDailyCents || null;
  }
  if (hireBasis === 'fw') return pickPositive(rateCard.hr_fw_cents, rateCard.fully_wet_rate_cents, rateCard.hr_wet_cents, rateCard.wet_rate_cents, rateCard.hr_dry_cents, rateCard.dry_rate_cents, rateCard.rate_cents);
  if (hireBasis === 'd') return pickPositive(rateCard.hr_dry_cents, rateCard.dry_rate_cents, rateCard.rate_cents, rateCard.hr_wet_cents, rateCard.wet_rate_cents);
  return pickPositive(rateCard.hr_wet_cents, rateCard.wet_rate_cents, rateCard.hr_dry_cents, rateCard.dry_rate_cents, rateCard.rate_cents);
}

function cleanJobDescription(jrDesc, jcDesc) {
  const jr = jrDesc ? String(jrDesc).trim() : '';
  if (jr) return jr;
  const jc = jcDesc ? String(jcDesc).trim() : '';
  if (!jc) return 'Mechanical breakdown / repair';
  return jc.split(/\n\nWorkshop note:/i)[0].trim() || jc;
}

function buildFuelRuns(issuesSorted, tankProjMap) {
  const byDay = new Map();
  for (const fi of issuesSorted) {
    const day = slstDate10(fi.issue_date);
    const pid = resolveIssueProjectId(fi, tankProjMap);
    if (!day || !pid) continue;
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push({ fi, pid, litres: Number(fi.litres) || 0 });
  }

  const orderedDays = [...byDay.keys()].sort();
  const runs = [];
  for (const day of orderedDays) {
    const dayItems = byDay.get(day);
    const litresBySite = new Map();
    for (const item of dayItems) {
      litresBySite.set(item.pid, (litresBySite.get(item.pid) || 0) + item.litres);
    }
    let primaryPid = dayItems[0].pid;
    let bestLitres = -1;
    for (const [pid, l] of litresBySite.entries()) {
      if (l >= bestLitres) {
        bestLitres = l;
        primaryPid = pid;
      }
    }
    const dayLitres = dayItems.filter((x) => x.pid === primaryPid).reduce((s, x) => s + x.litres, 0);
    const dayCount = dayItems.filter((x) => x.pid === primaryPid).length;

    const prev = runs[runs.length - 1];
    if (prev && prev.projectId === primaryPid) {
      prev.lastDate = day;
      prev.issueCount += dayCount;
      prev.totalLitres += dayLitres;
    } else {
      runs.push({
        projectId: primaryPid,
        firstDate: day,
        lastDate: day,
        issueCount: dayCount,
        totalLitres: dayLitres,
      });
    }
  }
  return runs;
}

function monthEndFromYm(ym) {
  const b = monthBounds(ym);
  return b ? b.end : null;
}

// ---------------------------------------------------------------------------
// Phase 1: Sites Catalog (1:1 parity with site_summary.listSitesCatalog)
// ---------------------------------------------------------------------------

async function listSitesCatalogPg() {
  const db = rawCoreDb();
  const [projRows, siteRows, monthRows] = await Promise.all([
    safeAll(db, `
      SELECT p.id, p.code, p.name, p.location,
             CASE WHEN COALESCE(p.active, TRUE) THEN 1 ELSE 0 END AS active,
             (SELECT COUNT(*)::int FROM core.fuel_tanks ft WHERE ft.project_id = p.id) AS tank_count,
             (SELECT COUNT(*)::int FROM core.fleet_vehicle_allocations va WHERE va.project_id = p.id AND COALESCE(va.active, TRUE) = TRUE) AS alloc_count,
             (SELECT COUNT(*)::int FROM core.fleet_asset_assignments fa WHERE fa.project_id = p.id) AS assign_count,
             (SELECT COUNT(*)::int FROM core.fleet_bills fb WHERE fb.project_id = p.id AND fb.status != 'VOID') AS bill_count,
             (SELECT COUNT(*)::int FROM core.assets a WHERE a.current_project_id = p.id AND LOWER(COALESCE(a.status, 'active')) NOT IN ('decommissioned', 'disposed')) AS asset_count
        FROM core.projects p
       ORDER BY p.name ASC
    `),
    safeAll(db, `
      SELECT s.id, s.project_id, s.name, p.code AS project_code, p.name AS project_name,
             (SELECT COUNT(*)::int FROM core.assets a WHERE a.current_site_id = s.id) AS asset_count
        FROM core.sites s
        JOIN core.projects p ON p.id = s.project_id
       ORDER BY p.name ASC, s.name ASC
    `),
    safeAll(db, `
      SELECT m AS ym FROM (
        SELECT DISTINCT TO_CHAR(issue_date, 'YYYY-MM') AS m
          FROM core.fuel_issues
         WHERE COALESCE(is_voided, FALSE) = FALSE
           AND COALESCE(voided, FALSE) = FALSE
           AND issue_date IS NOT NULL
        UNION
        SELECT DISTINCT period_key AS m
          FROM core.fleet_bills
         WHERE status != 'VOID'
           AND period_key IS NOT NULL
        UNION
        SELECT DISTINCT month AS m
          FROM core.fleet_vehicle_allocations
         WHERE COALESCE(active, TRUE) = TRUE
           AND month IS NOT NULL
      ) sub
      WHERE LENGTH(m) = 7
      ORDER BY m DESC
      LIMIT 36
    `),
  ]);

  const normalizedSites = siteRows.map((s) => ({
    ...s,
    id: Number(s.id),
    project_id: Number(s.project_id),
    asset_count: Number(s.asset_count || 0),
  }));

  const projects = projRows.map((p) => {
    const id = Number(p.id);
    const tankCount = Number(p.tank_count || 0);
    const allocCount = Number(p.alloc_count || 0);
    const assignCount = Number(p.assign_count || 0);
    const billCount = Number(p.bill_count || 0);
    const assetCount = Number(p.asset_count || 0);
    const active = Number(p.active || 0);
    const hasBillingData = (tankCount + allocCount + assignCount + billCount) > 0;
    return {
      id,
      code: p.code,
      name: p.name,
      location: p.location,
      active,
      tank_count: tankCount,
      alloc_count: allocCount,
      assign_count: assignCount,
      bill_count: billCount,
      asset_count: assetCount,
      hasBillingData,
      hasAnyData: hasBillingData || assetCount > 0 || active !== 0,
      sites: normalizedSites.filter((s) => s.project_id === id),
    };
  });

  projects.sort((a, b) => {
    const scoreA = a.hasBillingData ? 2 : (a.active !== 0 ? 1 : 0);
    const scoreB = b.hasBillingData ? 2 : (b.active !== 0 ? 1 : 0);
    if (scoreA !== scoreB) return scoreB - scoreA;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });

  return {
    projects,
    sites: normalizedSites,
    availableMonths: monthRows.map((r) => r.ym).filter(Boolean),
  };
}

// ---------------------------------------------------------------------------
// Costing Options
// ---------------------------------------------------------------------------

async function getCostingOptionsPg(db = rawCoreDb()) {
  const out = { ...COSTING_OPTION_DEFAULTS };
  const rows = await safeAll(db, `
    SELECT key, value
      FROM core.settings
     WHERE key IN (
       'billing.earlyMonthCutoffDay', 'billing.workingDaysPerMonth',
       'billing.autoAllocMinConsecutive', 'billing.singleSiteFullMonthMode',
       'hire.early_month_cutoff_day', 'hire.working_days_per_month',
       'hire.auto_alloc_min_consecutive', 'hire.single_site_full_month_mode',
       'billing.working_days_per_month', 'billing.early_month_cutoff_day'
     )
  `);
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const cutoff = parseInt(map['billing.earlyMonthCutoffDay'] ?? map['billing.early_month_cutoff_day'] ?? map['hire.early_month_cutoff_day'], 10);
  if (Number.isFinite(cutoff) && cutoff >= 1 && cutoff <= 28) out.earlyMonthCutoffDay = cutoff;
  const wd = parseInt(map['billing.workingDaysPerMonth'] ?? map['billing.working_days_per_month'] ?? map['hire.working_days_per_month'], 10);
  if (Number.isFinite(wd) && wd >= 1 && wd <= 31) out.workingDaysPerMonth = wd;
  const minConsec = parseInt(map['billing.autoAllocMinConsecutive'] ?? map['hire.auto_alloc_min_consecutive'], 10);
  if (Number.isFinite(minConsec) && minConsec >= 1 && minConsec <= 10) out.autoAllocMinConsecutive = minConsec;
  const modeRaw = String(map['billing.singleSiteFullMonthMode'] ?? map['hire.single_site_full_month_mode'] ?? '').trim().toUpperCase();
  if (ALLOWED_SINGLE_SITE_MODES.has(modeRaw)) out.singleSiteFullMonthMode = modeRaw;
  return out;
}

// ---------------------------------------------------------------------------
// Preload All Monthly Datasets in Parallel (Zero N+1 Queries)
// ---------------------------------------------------------------------------

async function preloadMonthlyBundlePg(bounds, options = {}) {
  const db = rawCoreDb();
  const sqlWinStart = addIsoDays(bounds.start, -1);
  const sqlWinEnd = addIsoDays(bounds.end, 1);
  const lookbackStart = addIsoDays(bounds.start, -45);
  const lookbackEnd = bounds.start;

  const [
    costingOptions,
    projectRows,
    siteRows,
    assetRows,
    tankRows,
    rateCardRows,
    perdayRateRows,
    rawMonthIssues,
    rawPriorIssues,
    allocRows,
    manualAssignRows,
    existingBillRows,
    meterRows,
    fbRows,
    jobCardRows,
    unlinkedJrRows,
    dcRows,
    fdcRows,
    issueCostRows,
    jobPartsCostRows,
    jobLabourCostRows,
    svcOilsCostRows,
    svcFiltersCostRows,
  ] = await Promise.all([
    getCostingOptionsPg(db),
    safeAll(db, 'SELECT id, code, name, location, active FROM core.projects ORDER BY name ASC'),
    safeAll(db, 'SELECT id, project_id, name FROM core.sites'),
    safeAll(db, 'SELECT * FROM core.assets'),
    safeAll(db, 'SELECT id, code, name, project_id FROM core.fuel_tanks'),
    safeAll(db, 'SELECT * FROM core.fleet_rental_rates WHERE asset_id IS NOT NULL'),
    safeAll(db, `
      SELECT asset_id, rate_cents
        FROM core.fleet_bills
       WHERE asset_id IS NOT NULL
         AND billing_mode = 'perday'
         AND COALESCE(rate_cents, 0) > 0
         AND status != 'VOID'
       ORDER BY period_key DESC
    `),
    safeAll(db, `
      SELECT fi.id, fi.asset_id, fi.asset_code, fi.vehicle_ref, fi.litres,
             fi.fuel_price_cents, fi.price_per_litre_cents, fi.unit_price,
             fi.total_cost_cents, fi.cost_cents, fi.meter_reading,
             TO_CHAR(fi.issue_date, 'YYYY-MM-DD') AS issue_date,
             fi.driver_name, fi.source_tank_id, fi.bulk_tank_id,
             fi.source_project_id, fi.target_project_id, fi.project_id,
             fi.is_direct_billed, fi.notes
        FROM core.fuel_issues fi
       WHERE COALESCE(fi.is_voided, FALSE) = FALSE
         AND COALESCE(fi.voided, FALSE) = FALSE
         AND fi.issue_date >= $1::date
         AND fi.issue_date <= $2::date
       ORDER BY fi.issue_date ASC, fi.id ASC
    `, [sqlWinStart, sqlWinEnd]),
    safeAll(db, `
      SELECT fi.asset_id, fi.source_tank_id, fi.bulk_tank_id, fi.target_project_id,
             fi.project_id, fi.source_project_id,
             TO_CHAR(fi.issue_date, 'YYYY-MM-DD') AS issue_date,
             fi.asset_code, fi.vehicle_ref, fi.litres, fi.notes
        FROM core.fuel_issues fi
       WHERE COALESCE(fi.is_voided, FALSE) = FALSE
         AND COALESCE(fi.voided, FALSE) = FALSE
         AND fi.asset_id IS NOT NULL
         AND fi.issue_date >= $1::date
         AND fi.issue_date <= $2::date
       ORDER BY fi.issue_date ASC, fi.id ASC
    `, [lookbackStart, lookbackEnd]),
    safeAll(db, `
      SELECT va.id, va.asset_id, va.project_id, va.month, va.month_from, va.month_to,
             va.date_from, va.date_to, va.basis, va.driver_name, va.is_current, va.site_name,
             COALESCE(va.origin, 'MANUAL') AS origin,
             COALESCE(va.locked, FALSE) AS locked
        FROM core.fleet_vehicle_allocations va
       WHERE va.asset_id IS NOT NULL
         AND va.project_id IS NOT NULL
         AND COALESCE(va.active, TRUE) = TRUE
       ORDER BY COALESCE(va.is_current, FALSE) DESC, COALESCE(va.date_from, va.month_from, va.month, '') DESC
    `),
    safeAll(db, `
      SELECT fa.id, fa.asset_id, fa.project_id, fa.billing_type AS basis, fa.driver_name,
             COALESCE(fa.origin, 'MANUAL') AS origin,
             TO_CHAR(fa.start_date, 'YYYY-MM-DD') AS eff_from,
             CASE WHEN fa.end_date IS NOT NULL THEN TO_CHAR(fa.end_date, 'YYYY-MM-DD') ELSE NULL END AS eff_to
        FROM core.fleet_asset_assignments fa
       WHERE fa.asset_id IS NOT NULL
         AND fa.project_id IS NOT NULL
         AND COALESCE(fa.origin, 'MANUAL') != 'FUEL'
         AND fa.start_date <= $1::date
         AND (fa.end_date IS NULL OR fa.end_date >= $2::date)
       ORDER BY fa.start_date DESC
    `, [bounds.end, bounds.start]),
    safeAll(db, `
      SELECT *
        FROM core.fleet_bills
       WHERE period_key = $1
         AND status != 'VOID'
       ORDER BY asset_code ASC
    `, [bounds.periodKey]),
    safeAll(db, `
      SELECT asset_id, meter_reading, TO_CHAR(reading_date, 'YYYY-MM-DD') AS reading_date
        FROM core.fuel_meter_readings
       WHERE asset_id IS NOT NULL
         AND COALESCE(meter_reading, 0) > 0
         AND reading_date >= $1::date
         AND reading_date <= $2::date
       ORDER BY reading_date ASC
    `, [bounds.start, bounds.end]),
    safeAll(db, `
      SELECT fb.id, fb.asset_id, fb.asset_code, fb.project_id, fb.site_name, fb.source_type,
             fb.job_card_id, fb.job_no, fb.job_request_id, fb.jr_no,
             fb.breakdown_start, fb.breakdown_end,
             TO_CHAR(fb.orig_start_date, 'YYYY-MM-DD') AS orig_start_date,
             TO_CHAR(fb.orig_end_date, 'YYYY-MM-DD') AS orig_end_date,
             fb.total_days, fb.reason, fb.status, fb.adjusted_by, fb.adjusted_at, fb.adjustment_note
        FROM core.fleet_breakdowns fb
       ORDER BY fb.breakdown_start DESC
    `),
    safeAll(db, `
      SELECT j.id AS job_card_id, j.job_no, j.asset_id, j.project_id, j.site, j.field_location,
             j.type, j.severity, j.status AS job_status,
             COALESCE(j.breakdown, FALSE) AS is_breakdown_flag,
             COALESCE(j.field, FALSE) AS is_field_flag,
             j.requested_at, j.started_at, j.completed_at, j.closed_at, j.partial_closed_at,
             j.reported_at, j.working_at, j.description AS job_description,
             j.job_request_id, jr.jr_no,
             TO_CHAR(jr.req_date, 'YYYY-MM-DD') AS jr_req_date,
             jr.priority AS jr_priority, jr.description AS jr_description
        FROM cw.job_cards j
        LEFT JOIN cw.job_requests jr ON jr.id = j.job_request_id
       WHERE j.type = 'repair'
         AND j.status <> 'REJECTED'
         AND COALESCE(j.is_historical, FALSE) = FALSE
         AND j.asset_id IS NOT NULL
         AND COALESCE(j.job_no, '') NOT LIKE 'TEST/%'
         AND COALESCE(j.job_no, '') NOT LIKE 'DC/TEST/%'
       ORDER BY COALESCE(j.reported_at, j.requested_at) DESC, j.id DESC
    `),
    safeAll(db, `
      SELECT jr.id AS job_request_id, jr.jr_no,
             TO_CHAR(jr.req_date, 'YYYY-MM-DD') AS req_date,
             jr.asset_id, jr.project_id, jr.priority, jr.approval_status,
             jr.description AS jr_description, jr.created_at
        FROM cw.job_requests jr
       WHERE jr.type = 'repair'
         AND COALESCE(jr.approval_status, '') <> 'rejected'
         AND jr.job_id IS NULL
         AND jr.asset_id IS NOT NULL
         AND COALESCE(jr.jr_no, '') NOT LIKE 'JR-TEST-%'
       ORDER BY jr.req_date DESC, jr.id DESC
    `),
    safeAll(db, `
      SELECT dc.id, dc.asset_id, TO_CHAR(dc.condition_date, 'YYYY-MM-DD') AS cond_date,
             dc.project_id, dc.notes AS reason, 'dc' AS tbl
        FROM core.daily_conditions dc
       WHERE UPPER(COALESCE(dc.state, '')) = 'BREAKDOWN'
         AND dc.condition_date >= $1::date
         AND dc.condition_date <= $2::date
    `, [bounds.start, bounds.end]),
    safeAll(db, `
      SELECT fdc.id, fdc.asset_id, TO_CHAR(fdc.condition_date, 'YYYY-MM-DD') AS cond_date,
             fdc.breakdown_reason AS reason, 'fdc' AS tbl
        FROM core.fuel_daily_conditions fdc
       WHERE UPPER(COALESCE(fdc.working_status, '')) = 'BREAKDOWN'
         AND fdc.condition_date >= $1::date
         AND fdc.condition_date <= $2::date
    `, [bounds.start, bounds.end]),
    // Monthly workshop repair costs across 5 deduplicated sources (matching breakdowns.getWorkshopRepairCostMap)
    safeAll(db, `
      SELECT i.asset_id, COALESCE(SUM(COALESCE(i.qty, 0) * COALESCE(i.unit_price, 0)), 0) AS cost
        FROM cw.issues i
       WHERE i.asset_id IS NOT NULL
         AND i.service_id IS NULL
         AND COALESCE(i.voided, FALSE) = FALSE
         AND i.issue_date >= $1::date
         AND i.issue_date <= $2::date
       GROUP BY i.asset_id
    `, [bounds.start, bounds.end]),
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
         AND NOT (
           jp.source_type = 'issue' AND jp.source_id IS NOT NULL AND EXISTS (
             SELECT 1 FROM cw.issues i
              WHERE i.id = jp.source_id
                AND i.asset_id IS NOT NULL
                AND i.service_id IS NULL
                AND COALESCE(i.voided, FALSE) = FALSE
                AND i.issue_date >= $2::date
                AND i.issue_date <= $3::date
           )
         )
         AND NOT (
           jp.source_type = 'grn' AND jp.mrn_line_id IS NOT NULL AND EXISTS (
             SELECT 1 FROM cw.issues i
              WHERE i.mrn_line_id = jp.mrn_line_id
                AND i.asset_id IS NOT NULL
                AND i.service_id IS NULL
                AND COALESCE(i.voided, FALSE) = FALSE
                AND i.issue_date >= $2::date
                AND i.issue_date <= $3::date
           )
         )
       GROUP BY jc.asset_id
    `, [bounds.periodKey, bounds.start, bounds.end]),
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
       GROUP BY jc.asset_id
    `, [bounds.periodKey]),
    safeAll(db, `
      SELECT sj.asset_id, COALESCE(SUM(COALESCE(so.price, 0)), 0) AS cost
        FROM cw.service_oils so
        JOIN cw.service_jobs sj ON sj.id = so.service_id
       WHERE sj.asset_id IS NOT NULL
         AND COALESCE(sj.status, 'ACTIVE') <> 'VOIDED'
         AND sj.service_date >= $1::date
         AND sj.service_date <= $2::date
       GROUP BY sj.asset_id
    `, [bounds.start, bounds.end]),
    safeAll(db, `
      SELECT sj.asset_id, COALESCE(SUM(COALESCE(sf.qty, 1) * COALESCE(sf.price, 0)), 0) AS cost
        FROM cw.service_filters sf
        JOIN cw.service_jobs sj ON sj.id = sf.service_id
       WHERE sj.asset_id IS NOT NULL
         AND COALESCE(sj.status, 'ACTIVE') <> 'VOIDED'
         AND sj.service_date >= $1::date
         AND sj.service_date <= $2::date
       GROUP BY sj.asset_id
    `, [bounds.start, bounds.end]),
  ]);

  // Normalize IDs to Number across maps
  const projectsById = new Map();
  const projectsList = [];
  for (const p of projectRows) {
    const np = { ...p, id: Number(p.id), active: p.active ? 1 : 0 };
    projectsById.set(np.id, np);
    projectsList.push(np);
  }
  const sitesById = new Map(siteRows.map((s) => [Number(s.id), { ...s, id: Number(s.id), project_id: Number(s.project_id) }]));
  const assetsMap = new Map(assetRows.map((a) => [Number(a.id), { ...a, id: Number(a.id), current_project_id: a.current_project_id != null ? Number(a.current_project_id) : null, current_site_id: a.current_site_id != null ? Number(a.current_site_id) : null }]));

  const tankProjectById = new Map();
  const tanksByProject = new Map();
  for (const t of tankRows) {
    const pid = t.project_id != null ? Number(t.project_id) : null;
    tankProjectById.set(String(t.id), pid);
    if (pid != null) {
      if (!tanksByProject.has(pid)) tanksByProject.set(pid, []);
      tanksByProject.get(pid).push({ ...t, project_id: pid });
    }
  }

  const rateCards = new Map();
  for (const rc of rateCardRows) {
    const aid = Number(rc.asset_id);
    if (!rateCards.has(aid)) rateCards.set(aid, { ...rc, asset_id: aid });
  }

  const perdayHistoryRates = new Map();
  for (const fb of perdayRateRows) {
    const aid = Number(fb.asset_id);
    if (!perdayHistoryRates.has(aid)) perdayHistoryRates.set(aid, Number(fb.rate_cents));
  }

  const existingBillsByProject = new Map();
  for (const b of existingBillRows) {
    const pid = b.project_id != null ? Number(b.project_id) : null;
    if (pid == null) continue;
    const nb = {
      ...b,
      project_id: pid,
      asset_id: b.asset_id != null ? Number(b.asset_id) : null,
      rate_cents: b.rate_cents != null ? Number(b.rate_cents) : null,
      rental_amount_cents: Number(b.rental_amount_cents || 0),
      fuel_litres: Number(b.fuel_litres || 0),
      fuel_cost_cents: Number(b.fuel_cost_cents || 0),
      breakdown_days: Number(b.breakdown_days || 0),
      breakdown_deduct_cents: Number(b.breakdown_deduct_cents || 0),
      subtotal_cents: b.subtotal_cents != null ? Number(b.subtotal_cents) : null,
      grand_total_cents: Number(b.grand_total_cents || 0),
      actual_units: b.actual_units != null ? Number(b.actual_units) : null,
      minimum_units: Number(b.minimum_units || 0),
      billable_units: Number(b.billable_units || 0),
    };
    if (!existingBillsByProject.has(pid)) existingBillsByProject.set(pid, []);
    existingBillsByProject.get(pid).push(nb);
  }

  const readingsByAsset = new Map();
  for (const r of meterRows) {
    const aid = Number(r.asset_id);
    if (!readingsByAsset.has(aid)) readingsByAsset.set(aid, []);
    readingsByAsset.get(aid).push({ value: Number(r.meter_reading), date: r.reading_date });
  }

  // Build repairCostMap (cents per asset)
  const repairCostMap = new Map();
  const addRepairCents = (aid, lkr) => {
    const nAid = Number(aid);
    if (!nAid) return;
    const c = Math.round((Number(lkr) || 0) * 100);
    if (c <= 0) return;
    repairCostMap.set(nAid, (repairCostMap.get(nAid) || 0) + c);
  };
  for (const rows of [issueCostRows, jobPartsCostRows, jobLabourCostRows, svcOilsCostRows, svcFiltersCostRows]) {
    for (const r of rows) addRepairCents(r.asset_id, r.cost);
  }

  // Build fuel-during-repair dates map from month fuel issues
  const monthFuelDatesByAsset = new Map();
  for (const fi of rawMonthIssues) {
    if (!fi.asset_id || !(Number(fi.litres) > 0)) continue;
    const aid = Number(fi.asset_id);
    const asset = assetsMap.get(aid);
    if (isNonMachineFuelRow(fi, asset)) continue;
    const day = slstDate10(fi.issue_date);
    if (!day || day < bounds.start || day > bounds.end) continue;
    if (!monthFuelDatesByAsset.has(aid)) monthFuelDatesByAsset.set(aid, new Map());
    const dm = monthFuelDatesByAsset.get(aid);
    dm.set(day, (dm.get(day) || 0) + (Number(fi.litres) || 0));
  }

  // Build unified breakdownMap overlapping [bounds.start .. bounds.end]
  const breakdownMap = buildBreakdownMapFromRows(bounds, {
    fbRows,
    jobCardRows,
    unlinkedJrRows,
    dcRows,
    fdcRows,
    monthFuelDatesByAsset,
  });

  // Build non-overlapping monthly vehicle timelines (1:1 with fuel_timeline.js)
  const workingDaysInMonth = Math.max(1, Math.min(31, Number(options.workingDaysInMonth) || costingOptions.workingDaysPerMonth || 25));
  const includeZeroFuel = Boolean(options.includeZeroFuel);
  const timelines = buildMonthlyVehicleTimelinesFromRows(bounds, {
    costingOptions,
    workingDaysPerMonth: workingDaysInMonth,
    includeCurrentProjectZeroFuel: includeZeroFuel || bounds.periodKey === currentMonthKey(),
    tankProjMap: tankProjectById,
    assetsMap,
    rawMonthIssues,
    rawPriorIssues,
    allocRows,
    manualAssignRows,
  });

  return {
    bounds,
    costingOptions,
    projectsById,
    projectsList,
    sitesById,
    assetsMap,
    tankProjectById,
    tanksByProject,
    rateCards,
    perdayHistoryRates,
    rawMonthIssues,
    existingBillsByProject,
    readingsByAsset,
    repairCostMap,
    breakdownMap,
    timelines,
  };
}

function buildBreakdownMapFromRows(bounds, { fbRows, jobCardRows, unlinkedJrRows, dcRows, fdcRows, monthFuelDatesByAsset }) {
  const nowDay = todaySlst();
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

  for (const j of jobCardRows) {
    const jcid = Number(j.job_card_id);
    const jrid = j.job_request_id ? Number(j.job_request_id) : null;
    if (jrid) coveredJobReqIds.add(jrid);

    const isFlagged = Boolean(j.is_breakdown_flag) || Boolean(j.is_field_flag);
    const origStart = isFlagged
      ? (d10(j.reported_at) || d10(j.jr_req_date) || d10(j.started_at) || d10(j.requested_at) || nowDay)
      : (d10(j.started_at) || d10(j.reported_at) || d10(j.requested_at) || d10(j.jr_req_date) || nowDay);
    let origEnd = null;
    if (j.is_field_flag) {
      origEnd = d10(j.working_at) || (COMPLETE_STATUSES.has(j.job_status) ? (d10(j.completed_at) || d10(j.closed_at) || d10(j.partial_closed_at)) : null);
    } else if (COMPLETE_STATUSES.has(j.job_status)) {
      origEnd = d10(j.completed_at) || d10(j.closed_at) || d10(j.partial_closed_at) || d10(j.working_at);
    }

    const ov = fbByJobCard.get(jcid) || (jrid ? fbByJobReq.get(jrid) : null);
    const start = (ov && d10(ov.breakdown_start)) || origStart;
    let end;
    let status;
    if (ov) {
      if (ov.status === 'WAIVED') {
        status = 'WAIVED';
        end = d10(ov.breakdown_end) || origEnd || start;
      } else if (ov.status === 'OPEN' || !ov.breakdown_end) {
        status = 'OPEN';
        end = null;
      } else {
        status = 'CLOSED';
        end = d10(ov.breakdown_end);
      }
    } else {
      end = origEnd;
      status = end ? 'CLOSED' : 'OPEN';
    }
    if (end && end < start) end = start;

    records.push({
      id: ov ? ov.id : `jc-${jcid}`,
      asset_id: Number(j.asset_id),
      breakdown_start: start,
      breakdown_end: end,
      is_open: status === 'OPEN',
      status,
      reason: (ov && ov.reason) || cleanJobDescription(j.jr_description, j.job_description),
      ref: j.job_no || j.jr_no || `jc-${jcid}`,
    });
  }

  for (const jr of unlinkedJrRows) {
    const jrid = Number(jr.job_request_id);
    if (coveredJobReqIds.has(jrid)) continue;
    const ov = fbByJobReq.get(jrid);
    const isUrgentOrBd = ['urgent', 'breakdown'].includes(String(jr.priority || '').toLowerCase());
    if (!isUrgentOrBd && !ov) continue;

    const origStart = d10(jr.req_date) || d10(jr.created_at) || nowDay;
    const start = (ov && d10(ov.breakdown_start)) || origStart;
    let end = null;
    let status = 'OPEN';
    if (ov) {
      if (ov.status === 'WAIVED') {
        status = 'WAIVED';
        end = d10(ov.breakdown_end) || start;
      } else if (ov.status === 'OPEN' || !ov.breakdown_end) {
        status = 'OPEN';
        end = null;
      } else {
        status = 'CLOSED';
        end = d10(ov.breakdown_end);
      }
    }
    if (end && end < start) end = start;

    records.push({
      id: ov ? ov.id : `jr-${jrid}`,
      asset_id: Number(jr.asset_id),
      breakdown_start: start,
      breakdown_end: end,
      is_open: status === 'OPEN',
      status,
      reason: (ov && ov.reason) || cleanJobDescription(jr.jr_description, null),
      ref: jr.jr_no || `jr-${jrid}`,
    });
  }

  for (const fb of manualRows) {
    if (!fb.asset_id) continue;
    const start = d10(fb.breakdown_start) || nowDay;
    const end = fb.status === 'OPEN' ? null : d10(fb.breakdown_end);
    const status = fb.status === 'WAIVED' ? 'WAIVED' : (end ? 'CLOSED' : 'OPEN');
    records.push({
      id: fb.id,
      asset_id: Number(fb.asset_id),
      breakdown_start: start,
      breakdown_end: end,
      is_open: status === 'OPEN',
      status,
      reason: fb.reason || 'Mechanical breakdown',
      ref: fb.job_no || fb.jr_no || fb.id,
    });
  }

  for (const c of [...dcRows, ...fdcRows]) {
    const dt = d10(c.cond_date);
    if (!dt || !c.asset_id) continue;
    records.push({
      id: `${c.tbl}-${c.id}`,
      asset_id: Number(c.asset_id),
      breakdown_start: dt,
      breakdown_end: dt,
      is_open: false,
      status: 'CLOSED',
      reason: c.reason || 'Logged breakdown on daily condition sheet',
      ref: `${c.tbl}-${c.id}`,
    });
  }

  const byAsset = new Map();
  for (const r of records) {
    if (!r.asset_id || r.status === 'WAIVED') continue;
    const rawStart = d10(r.breakdown_start);
    if (!rawStart || rawStart > bounds.end) continue;
    const rawEnd = r.is_open ? bounds.end : (d10(r.breakdown_end) || rawStart);
    if (rawEnd < bounds.start) continue;

    const s = rawStart < bounds.start ? bounds.start : rawStart;
    const e = rawEnd > bounds.end ? bounds.end : rawEnd;
    if (e < s) continue;

    let fuelDuringRepairLitres = 0;
    const dm = monthFuelDatesByAsset.get(r.asset_id);
    if (dm) {
      for (const [day, litres] of dm.entries()) {
        if (day >= s && day <= e) fuelDuringRepairLitres += litres;
      }
    }
    fuelDuringRepairLitres = Math.round(fuelDuringRepairLitres * 100) / 100;

    if (!byAsset.has(r.asset_id)) byAsset.set(r.asset_id, []);
    byAsset.get(r.asset_id).push({
      start: s,
      end: e,
      isOpen: !!r.is_open,
      reason: r.reason || 'Breakdown',
      ref: r.ref,
      hasFuelDuringRepair: fuelDuringRepairLitres > 0,
      fuelDuringRepairLitres,
    });
  }
  return byAsset;
}

function buildMonthlyVehicleTimelinesFromRows(bounds, {
  costingOptions,
  workingDaysPerMonth,
  includeCurrentProjectZeroFuel,
  tankProjMap,
  assetsMap,
  rawMonthIssues,
  rawPriorIssues,
  allocRows,
  manualAssignRows,
}) {
  const options = {
    earlyMonthCutoffDay: costingOptions.earlyMonthCutoffDay,
    workingDaysPerMonth: workingDaysPerMonth || costingOptions.workingDaysPerMonth,
    autoAllocMinConsecutive: costingOptions.autoAllocMinConsecutive,
    singleSiteFullMonthMode: costingOptions.singleSiteFullMonthMode,
  };

  const issuesByAsset = new Map();
  const issuesByAssetSite = new Map();
  for (const fi of rawMonthIssues) {
    if (!fi.asset_id) continue;
    const aid = Number(fi.asset_id);
    const day = slstDate10(fi.issue_date);
    if (!day || day < bounds.start || day > bounds.end) continue;
    const asset = assetsMap.get(aid);
    if (isNonMachineFuelRow(fi, asset)) continue;
    const pid = resolveIssueProjectId(fi, tankProjMap);
    if (!pid) continue;

    const enriched = { ...fi, asset_id: aid, _slstDay: day, _resolvedProjectId: pid };
    if (!issuesByAsset.has(aid)) issuesByAsset.set(aid, []);
    issuesByAsset.get(aid).push(enriched);

    if (!issuesByAssetSite.has(aid)) issuesByAssetSite.set(aid, new Map());
    const sm = issuesByAssetSite.get(aid);
    if (!sm.has(pid)) sm.set(pid, []);
    sm.get(pid).push(enriched);
  }

  const priorFuelSiteByAsset = new Map();
  for (const fi of rawPriorIssues) {
    if (!fi.asset_id) continue;
    const aid = Number(fi.asset_id);
    const day = slstDate10(fi.issue_date);
    if (!day || day >= bounds.start) continue;
    const asset = assetsMap.get(aid);
    if (isNonMachineFuelRow(fi, asset)) continue;
    const pid = resolveIssueProjectId(fi, tankProjMap);
    if (!pid) continue;
    const prev = priorFuelSiteByAsset.get(aid);
    if (!prev || day >= prev.day) {
      priorFuelSiteByAsset.set(aid, { day, projectId: pid });
    }
  }

  // Filter allocations overlapping bounds in JS (avoids PG text/date concat errors on null/malformed months)
  const matchingAllocRows = [];
  for (const r of allocRows) {
    const aid = Number(r.asset_id);
    const pid = Number(r.project_id);
    const isCur = Boolean(r.is_current);
    const baseFromYm = r.month_from || r.month || null;
    const baseToYm = r.month_to || r.month || null;
    const effFrom = d10(r.date_from) || (baseFromYm && /^\d{4}-\d{2}$/.test(String(baseFromYm)) ? `${baseFromYm}-01` : null);
    const effTo = isCur ? null : (d10(r.date_to) || (baseToYm ? monthEndFromYm(baseToYm) : null));
    const matchesMonth = String(r.month || '') === bounds.periodKey
      || (effFrom && effFrom <= bounds.end && (isCur || (effTo && effTo >= bounds.start)));
    if (!matchesMonth) continue;
    matchingAllocRows.push({
      ...r,
      asset_id: aid,
      project_id: pid,
      is_current: isCur,
      locked: Boolean(r.locked),
      eff_from: effFrom,
      eff_to: effTo,
    });
  }

  const manualSpansByAsset = new Map();
  const addManualSpan = (assetId, projectId, rawStart, rawEnd, basis, driverName, siteName, sourcePriority, origin, locked) => {
    const s = clampDate(rawStart || bounds.start, bounds.start, bounds.end) || bounds.start;
    const e = clampDate(rawEnd || bounds.end, bounds.start, bounds.end) || bounds.end;
    if (e < s) return;
    if (!manualSpansByAsset.has(assetId)) manualSpansByAsset.set(assetId, []);
    manualSpansByAsset.get(assetId).push({
      projectId: Number(projectId),
      start: s,
      end: e,
      basis: basis ? String(basis).toUpperCase() : null,
      driverName: driverName || null,
      siteName: siteName || null,
      sourcePriority,
      origin,
      locked: Boolean(locked),
    });
  };

  const carryForwardByAsset = new Map();
  for (const r of matchingAllocRows) {
    const origUp = String(r.origin || '').toUpperCase();
    if (origUp === 'MANUAL' || r.locked) {
      addManualSpan(r.asset_id, r.project_id, r.eff_from, r.is_current ? bounds.end : r.eff_to, r.basis, r.driver_name, r.site_name, 2, r.origin, r.locked);
    } else if (origUp === 'CARRY_FORWARD' && String(r.month || '') === bounds.periodKey && !carryForwardByAsset.has(r.asset_id)) {
      carryForwardByAsset.set(r.asset_id, {
        projectId: r.project_id,
        basis: r.basis ? String(r.basis).toUpperCase() : 'WET',
        driverName: r.driver_name || null,
        siteName: r.site_name || null,
      });
    }
  }
  for (const r of manualAssignRows) {
    addManualSpan(Number(r.asset_id), Number(r.project_id), r.eff_from, r.eff_to || bounds.end, r.basis, r.driver_name, null, 1, r.origin, false);
  }

  const allocHintsByAssetSite = new Map();
  for (const r of matchingAllocRows) {
    const k = `${r.asset_id}:${r.project_id}`;
    if (!allocHintsByAssetSite.has(k)) {
      allocHintsByAssetSite.set(k, {
        basis: r.basis ? String(r.basis).toUpperCase() : null,
        driverName: r.driver_name || null,
        siteName: r.site_name || null,
        origin: r.origin,
      });
    }
  }

  const allCandidateAssetIds = new Set([
    ...issuesByAsset.keys(),
    ...manualSpansByAsset.keys(),
    ...carryForwardByAsset.keys(),
  ]);
  for (const a of assetsMap.values()) {
    if (a.current_project_id && !['decommissioned', 'disposed'].includes(String(a.status || '').toLowerCase())) {
      allCandidateAssetIds.add(a.id);
    }
  }

  const isCurMonth = bounds.periodKey === currentMonthKey();
  const byAsset = new Map();
  const bySite = new Map();

  for (const assetId of allCandidateAssetIds) {
    const asset = assetsMap.get(assetId);
    if (!asset || isNonMachineFuelRow({}, asset)) continue;

    const assetFuel = issuesByAsset.get(assetId) || [];
    const assetSiteFuel = issuesByAssetSite.get(assetId) || new Map();
    const manualSpans = manualSpansByAsset.get(assetId) || [];

    const everyFuelMatchesManual = manualSpans.length > 0 && assetFuel.every((fi) =>
      manualSpans.some((ms) => ms.projectId === fi._resolvedProjectId && fi._slstDay >= ms.start && fi._slstDay <= ms.end)
    );
    const hasLockedSpan = manualSpans.some((ms) => ms.locked);

    const dayOwner = new Map();
    const priorEntry = priorFuelSiteByAsset.get(assetId);
    let priorSiteId = priorEntry ? priorEntry.projectId : null;
    if (!priorSiteId && manualSpans.length > 0) {
      priorSiteId = manualSpans[0].projectId;
    }

    if (everyFuelMatchesManual || (hasLockedSpan && manualSpans.length > 0)) {
      const orderedManual = [...manualSpans].sort((a, b) => a.sourcePriority - b.sourcePriority || a.start.localeCompare(b.start));
      for (const ms of orderedManual) {
        let d = ms.start;
        for (let i = 0; i < 32 && d <= ms.end; i++) {
          dayOwner.set(d, {
            projectId: ms.projectId,
            origin: ms.origin || 'MANUAL',
            basis: ms.basis,
            driverName: ms.driverName,
            siteName: ms.siteName,
          });
          d = addIsoDays(d, 1);
        }
      }
      for (const fi of assetFuel) {
        if (!dayOwner.has(fi._slstDay)) {
          dayOwner.set(fi._slstDay, {
            projectId: fi._resolvedProjectId,
            origin: 'FUEL_TIMELINE',
            basis: null,
            driverName: fi.driver_name || null,
            siteName: null,
          });
        }
      }
    } else if (assetFuel.length > 0) {
      const runs = buildFuelRuns(assetFuel, tankProjMap);
      if (runs.length === 1) {
        const r = runs[0];
        const firstDayNum = Number(r.firstDate.slice(8, 10));
        const useFull =
          options.singleSiteFullMonthMode === 'ALWAYS_FULL'
          || priorSiteId === r.projectId
          || (options.singleSiteFullMonthMode === 'EARLY_CUTOFF' && firstDayNum <= options.earlyMonthCutoffDay);
        const segStart = useFull ? bounds.start : r.firstDate;
        const segEnd = bounds.end;
        const hint = allocHintsByAssetSite.get(`${assetId}:${r.projectId}`);
        let d = segStart;
        for (let i = 0; i < 32 && d <= segEnd; i++) {
          dayOwner.set(d, {
            projectId: r.projectId,
            origin: hint ? (hint.origin || 'AUTO_FUEL') : 'FUEL_TIMELINE',
            basis: hint ? hint.basis : null,
            driverName: (hint && hint.driverName) || assetFuel[0].driver_name || null,
            siteName: hint ? hint.siteName : null,
          });
          d = addIsoDays(d, 1);
        }
      } else if (runs.length >= 2) {
        const isShortTransit = (idx) =>
          idx > 0
          && idx < runs.length - 1
          && runs[idx].issueCount < options.autoAllocMinConsecutive
          && runs[idx - 1].projectId === runs[idx + 1].projectId;

        for (let idx = 0; idx < runs.length; idx++) {
          const r = runs[idx];
          let segStart = (idx > 0 && isShortTransit(idx - 1))
            ? addIsoDays(runs[idx - 1].lastDate, 1)
            : r.firstDate;
          if (idx === 0) {
            const firstDayNum = Number(r.firstDate.slice(8, 10));
            const useFullStart =
              options.singleSiteFullMonthMode === 'ALWAYS_FULL'
              || priorSiteId === r.projectId
              || (options.singleSiteFullMonthMode === 'EARLY_CUTOFF' && firstDayNum <= options.earlyMonthCutoffDay);
            if (useFullStart) segStart = bounds.start;
          }
          const segEnd = isShortTransit(idx)
            ? r.lastDate
            : (idx === runs.length - 1 ? bounds.end : addIsoDays(runs[idx + 1].firstDate, -1));
          const effEnd = segEnd < segStart ? segStart : segEnd;
          const hint = allocHintsByAssetSite.get(`${assetId}:${r.projectId}`);
          let d = segStart;
          for (let i = 0; i < 32 && d <= effEnd; i++) {
            dayOwner.set(d, {
              projectId: r.projectId,
              origin: hint ? (hint.origin || 'AUTO_FUEL') : 'FUEL_TIMELINE',
              basis: hint ? hint.basis : null,
              driverName: (hint && hint.driverName) || null,
              siteName: hint ? hint.siteName : null,
            });
            d = addIsoDays(d, 1);
          }
        }
      }
    } else if (carryForwardByAsset.has(assetId)) {
      const cf = carryForwardByAsset.get(assetId);
      let d = bounds.start;
      for (let i = 0; i < 32 && d <= bounds.end; i++) {
        dayOwner.set(d, {
          projectId: cf.projectId,
          origin: 'CARRY_FORWARD',
          basis: cf.basis,
          driverName: cf.driverName,
          siteName: cf.siteName,
        });
        d = addIsoDays(d, 1);
      }
    } else if (asset.current_project_id && !['decommissioned', 'disposed'].includes(String(asset.status || '').toLowerCase())) {
      if (isCurMonth || includeCurrentProjectZeroFuel) {
        const pid = Number(asset.current_project_id);
        let d = bounds.start;
        for (let i = 0; i < 32 && d <= bounds.end; i++) {
          dayOwner.set(d, {
            projectId: pid,
            origin: 'CURRENT_SITE',
            basis: null,
            driverName: null,
            siteName: null,
          });
          d = addIsoDays(d, 1);
        }
      }
    }

    const daysBySite = new Map();
    const metaBySite = new Map();
    for (const [day, owner] of [...dayOwner.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (!daysBySite.has(owner.projectId)) {
        daysBySite.set(owner.projectId, []);
        metaBySite.set(owner.projectId, { ...owner });
      }
      daysBySite.get(owner.projectId).push(day);
      const m = metaBySite.get(owner.projectId);
      if (owner.basis && !m.basis) m.basis = owner.basis;
      if (owner.driverName && !m.driverName) m.driverName = owner.driverName;
      if (owner.siteName && !m.siteName) m.siteName = owner.siteName;
    }

    for (const [pid, fList] of assetSiteFuel.entries()) {
      if (!daysBySite.has(pid)) {
        daysBySite.set(pid, []);
        const hint = allocHintsByAssetSite.get(`${assetId}:${pid}`);
        metaBySite.set(pid, {
          projectId: pid,
          origin: 'FUEL_TIMELINE',
          basis: hint ? hint.basis : null,
          driverName: (hint && hint.driverName) || (fList[0] && fList[0].driver_name) || null,
          siteName: hint ? hint.siteName : null,
        });
      }
    }

    const stays = [];
    for (const [pid, dayList] of daysBySite.entries()) {
      const sortedDays = [...new Set(dayList)].sort();
      const intervals = mergeDateIntervals(sortedDays.map((d) => ({ start: d, end: d })));
      const postedDays = sortedDays.length;
      const meta = metaBySite.get(pid) || {};
      const fIssues = assetSiteFuel.get(pid) || [];
      let fuelLitres = 0;
      let fuelCostCents = 0;
      let minMeter = null;
      let maxMeter = null;
      const siteNames = [];
      if (meta.siteName) siteNames.push(meta.siteName);

      const allocBases = [];
      if (meta.basis) allocBases.push(meta.basis);
      for (const ms of manualSpans) {
        if (ms.projectId === pid && ms.basis && !allocBases.includes(ms.basis)) {
          allocBases.push(ms.basis);
        }
        if (ms.projectId === pid && ms.siteName) siteNames.push(ms.siteName);
      }

      for (const fi of fIssues) {
        const fc = computeFuelIssueCostCents(fi);
        if (!isDirectBilledFlag(fi.is_direct_billed)) {
          fuelLitres += fc.litres;
          fuelCostCents += fc.costCents;
        }
        const m = Number(fi.meter_reading);
        if (Number.isFinite(m) && m > 0) {
          if (minMeter == null || m < minMeter) minMeter = m;
          if (maxMeter == null || m > maxMeter) maxMeter = m;
        }
      }
      fuelLitres = Math.round(fuelLitres * 100) / 100;
      fuelCostCents = Math.round(fuelCostCents);

      const entry = {
        assetId,
        projectId: pid,
        intervals,
        stayDatesLabel: intervals.length ? formatIntervalSpans(intervals) : (fIssues[0] ? fmtShortDay(fIssues[0]._slstDay) : ''),
        postedDays,
        allocBases,
        driverName: meta.driverName || null,
        siteNames,
        origin: meta.origin || 'FUEL_TIMELINE',
        fuelIssues: fIssues,
        allSiteFuelIssues: fIssues,
        fuelLitres,
        fuelCostCents,
        issueCount: fIssues.length,
        minMeter,
        maxMeter,
        firstFuelDate: fIssues.length ? fIssues[0]._slstDay : null,
        lastFuelDate: fIssues.length ? fIssues[fIssues.length - 1]._slstDay : null,
      };
      stays.push(entry);

      if (!bySite.has(pid)) bySite.set(pid, new Map());
      bySite.get(pid).set(assetId, entry);
    }

    const totalPostedDays = stays.reduce((s, st) => s + st.postedDays, 0);
    byAsset.set(assetId, { assetId, priorSiteId, totalPostedDays, stays });
  }

  return {
    periodKey: bounds.periodKey,
    bounds,
    options,
    byAsset,
    bySite,
  };
}

// ---------------------------------------------------------------------------
// Phase 2: Build Site Summary (Single Site & All Sites)
// ---------------------------------------------------------------------------

function buildSiteSummaryFromBundle(project, subSite, bundle, options = {}) {
  const {
    bounds,
    costingOptions,
    assetsMap,
    tankProjectById,
    tanksByProject,
    rateCards,
    perdayHistoryRates,
    rawMonthIssues,
    existingBillsByProject,
    readingsByAsset,
    repairCostMap,
    breakdownMap,
    timelines,
  } = bundle;

  const effDaysInMonth = Math.max(1, Math.min(31, Number(options.effectiveDaysInMonth) || bounds.daysInMonth));
  const workingDaysInMonth = Math.max(1, Math.min(31, Number(options.workingDaysInMonth) || costingOptions.workingDaysPerMonth || 25));
  const includeZeroFuel = Boolean(options.includeZeroFuel);
  const basisMode = options.basisMode || options.basis || 'SUMMARY_WET';
  const fuelPolicy = String(options.fuelPolicy || 'ALL_SITE_PUMPS').toUpperCase();
  const minHoursDefault = options.minHours != null ? Number(options.minHours) : 120;
  const minKmDefault = options.minKm != null ? Number(options.minKm) : 3000;

  const siteTanks = tanksByProject.get(project.id) || [];

  const siteStayMap = new Map();
  const siteTimelineAssets = timelines.bySite.get(project.id);
  if (siteTimelineAssets) {
    for (const [aid, entry] of siteTimelineAssets.entries()) {
      siteStayMap.set(aid, entry);
    }
  }

  // Transfers & corrections excluded at this site's pumps
  const transfersMap = new Map();
  for (const fi of rawMonthIssues) {
    const slstDay = slstDate10(fi.issue_date);
    if (!slstDay || slstDay < bounds.start || slstDay > bounds.end) continue;
    const pid = resolveIssueProjectId(fi, tankProjectById);
    if (pid !== project.id) continue;
    const asset = fi.asset_id ? assetsMap.get(Number(fi.asset_id)) : null;
    if (isNonMachineFuelRow(fi, asset)) {
      const ref = String((asset && (asset.code || asset.ec_code)) || fi.asset_code || fi.vehicle_ref || 'ADJUSTMENT').trim();
      const desc = (asset && asset.type) || fi.notes || ref;
      const fc = computeFuelIssueCostCents(fi);
      const cur = transfersMap.get(ref) || {
        ref,
        description: desc,
        litres: 0,
        amountCents: 0,
        issueCount: 0,
        issueDate: slstDay,
      };
      cur.litres += fc.litres;
      cur.amountCents += fc.costCents;
      cur.issueCount += 1;
      transfersMap.set(ref, cur);
    }
  }

  const existingBills = existingBillsByProject.get(project.id) || [];
  const existingBillsByAsset = new Map();
  for (const b of existingBills) {
    if (b.asset_id && !existingBillsByAsset.has(b.asset_id)) existingBillsByAsset.set(b.asset_id, b);
  }

  if (subSite) {
    const targetName = String(subSite.name || '').trim().toLowerCase();
    for (const [assetId, stay] of [...siteStayMap.entries()]) {
      const a = assetsMap.get(assetId);
      const matchesSiteId = a && Number(a.current_site_id) === Number(subSite.id);
      const matchesSiteName = (stay.siteNames || []).some((sn) => String(sn || '').trim().toLowerCase() === targetName);
      if (!matchesSiteId && !matchesSiteName) {
        siteStayMap.delete(assetId);
      }
    }
  }

  const lines = [];
  const noFuelHere = [];
  const billedDirect = [];
  const unrated = [];
  const breakdownAdjustments = [];
  const distinctFuelPrices = new Set();
  const handledAssetIds = new Set();

  for (const [assetId, stay] of siteStayMap.entries()) {
    const asset = assetsMap.get(assetId);
    if (!asset) continue;
    const code = asset.code || asset.ec_code || asset.registration || `A-${asset.id}`;
    if (isNonMachineFuelRow({}, asset)) continue;

    const mergedIntervals = mergeDateIntervals(stay.intervals || []);
    const postedDays = Math.min(effDaysInMonth, stay.postedDays || daysInIntervals(mergedIntervals));
    if (!postedDays && !(stay.fuelIssues && stay.fuelIssues.length)) continue;

    const allocBasesSet = new Set(stay.allocBases || []);
    if (isBilledDirectAsset(asset, allocBasesSet)) {
      handledAssetIds.add(assetId);
      billedDirect.push(code);
      continue;
    }

    const assetSiteIssues = stay.fuelIssues || [];
    const directIssueOnly = assetSiteIssues.length > 0 && assetSiteIssues.every((fi) => isDirectBilledFlag(fi.is_direct_billed));
    if (directIssueOnly) {
      handledAssetIds.add(assetId);
      billedDirect.push(code);
      continue;
    }

    const billableFuelIssues = assetSiteIssues.filter((fi) => !isDirectBilledFlag(fi.is_direct_billed));
    let fuelLitres = 0;
    let fuelCostCents = 0;
    for (const fi of billableFuelIssues) {
      const fc = computeFuelIssueCostCents(fi);
      fuelLitres += fc.litres;
      fuelCostCents += fc.costCents;
      if (fc.priceCents > 0) distinctFuelPrices.add(fc.priceCents);
      else if (fc.litres > 0 && fc.costCents > 0) distinctFuelPrices.add(Math.round(fc.costCents / fc.litres));
    }
    fuelLitres = Math.round(fuelLitres * 100) / 100;
    fuelCostCents = Math.round(fuelCostCents);

    const existingBill = existingBillsByAsset.get(assetId) || null;
    if (fuelLitres <= 0 && !includeZeroFuel && !existingBill) {
      handledAssetIds.add(assetId);
      noFuelHere.push(code);
      continue;
    }
    handledAssetIds.add(assetId);

    const rawBdList = breakdownMap.get(assetId) || [];
    const bdMergedIntervals = mergeDateIntervals(rawBdList.map((r) => ({ start: r.start, end: r.end })));
    const bdOverlapStayIntervals = intersectDateIntervals(mergedIntervals, bdMergedIntervals);
    const activeIntervals = subtractDateIntervals(mergedIntervals, bdOverlapStayIntervals);
    const activeDays = Math.min(effDaysInMonth, daysInIntervals(activeIntervals));
    const breakdownDaysInStay = Math.max(0, postedDays - activeDays);
    const stayWorkingDaysRaw = postedDays >= effDaysInMonth
      ? workingDaysInMonth
      : (workingDaysInMonth * (postedDays / effDaysInMonth));
    const stayWorkingDays = Math.round(stayWorkingDaysRaw * 100) / 100;
    const breakdownDaysDeducted = Math.min(stayWorkingDays, breakdownDaysInStay);
    const workingDaysHere = Math.max(0, Math.round((stayWorkingDays - breakdownDaysDeducted) * 100) / 100);
    const hasOpenBd = rawBdList.some((r) => r.isOpen && intersectDateIntervals(mergedIntervals, [{ start: r.start, end: r.end }]).length > 0);
    const bdSpans = breakdownDaysInStay > 0 ? formatIntervalSpans(bdOverlapStayIntervals) : null;
    const hasFuelDuringRepair = rawBdList.some((r) => r.hasFuelDuringRepair && intersectDateIntervals(mergedIntervals, [{ start: r.start, end: r.end }]).length > 0);
    const fuelDuringRepairLitres = rawBdList.reduce((acc, r) => (
      r.hasFuelDuringRepair && intersectDateIntervals(mergedIntervals, [{ start: r.start, end: r.end }]).length > 0
        ? Math.max(acc, r.fuelDuringRepairLitres || 0)
        : acc
    ), 0);

    const rateCard = rateCards.get(assetId) || null;
    const mode = resolveModeForAsset(asset, rateCard);
    const hireBasis = resolveHireBasis(basisMode, stay.allocBases || []);
    const rateCents = pickRateCentsForSummary(rateCard, mode, hireBasis, mode === 'perday' ? perdayHistoryRates.get(assetId) : null);
    if (rateCents == null) unrated.push(code);

    const unit = mode === 'perkm' ? 'km' : (mode === 'perday' ? 'days' : 'hr');
    const rateBasisCode = mode === 'perkm' ? 'KM' : (mode === 'perday' ? 'DAILY' : 'HOURLY');
    const billingModeCode = hireBasis === 'fw' ? 'FULLY_WET' : (hireBasis === 'w' ? 'WET' : 'DRY_WITH_DRIVER');

    const minimumFull = (rateCard && Number(rateCard.min_bill_hours) > 0)
      ? Number(rateCard.min_bill_hours)
      : (mode === 'perkm' ? minKmDefault : (mode === 'perday' ? workingDaysInMonth : minHoursDefault));
    const grossMinUnits = minimumFull * (stayWorkingDays / workingDaysInMonth);
    const bdDeductUnits = minimumFull * (breakdownDaysDeducted / workingDaysInMonth);
    const rawMinProrated = activeDays === 0
      ? 0
      : Math.max(0, minimumFull * (workingDaysHere / workingDaysInMonth));

    const workIntervals = activeIntervals;
    let workFuelLitres = 0;
    for (const fi of billableFuelIssues) {
      if (dateInIntervals(fi.issue_date, workIntervals)) {
        workFuelLitres += Number(fi.litres) || 0;
      }
    }
    workFuelLitres = Math.round(workFuelLitres * 100) / 100;

    const consTypRate = (rateCard && Number(rateCard.fuel_cons_typ) > 0) ? Number(rateCard.fuel_cons_typ) : null;
    const consTypDisplay = consTypRate != null ? Math.round(consTypRate * 1000) / 1000 : null;
    const isMeterMode = mode === 'hourly' || mode === 'perkm';
    const rawConsRefUnits = (activeDays > 0 && isMeterMode && consTypRate && workFuelLitres > 0)
      ? (workFuelLitres / consTypRate)
      : null;

    const combinedReadings = [];
    if (activeDays > 0) {
      for (const mr of (readingsByAsset.get(assetId) || [])) {
        if (dateInIntervals(mr.date, workIntervals)) combinedReadings.push(mr);
      }
      for (const fi of billableFuelIssues) {
        if (Number(fi.meter_reading) > 0 && dateInIntervals(fi.issue_date, workIntervals)) {
          combinedReadings.push({ value: Number(fi.meter_reading), date: fi.issue_date });
        }
      }
    }
    const actualUnits = activeDays === 0
      ? 0
      : (mode === 'perday'
        ? workingDaysHere
        : coherentMeterDelta(combinedReadings, asset.meter_type || (mode === 'perkm' ? 'KM' : 'HOURS')));

    let rawBillableUnits = activeDays === 0
      ? 0
      : Math.max(actualUnits != null ? actualUnits : 0, rawConsRefUnits != null ? rawConsRefUnits : 0, rawMinProrated);

    let billedOn = rawBillableUnits > rawMinProrated + 1e-9
      ? (actualUnits != null && Math.abs(rawBillableUnits - actualUnits) < 1e-6
        ? (mode === 'perday' ? 'days on site' : 'meter')
        : 'fuel')
      : (activeDays === 0 ? 'full breakdown' : 'minimum');

    let rentalCents = activeDays === 0 || rateCents == null ? 0 : Math.round(rawBillableUnits * rateCents);
    let breakdownDeductCents = 0;
    if (rateCents != null && breakdownDaysInStay > 0) {
      if (billedOn === 'minimum' || billedOn === 'full breakdown' || billedOn === 'days on site') {
        breakdownDeductCents = Math.round(bdDeductUnits * rateCents);
      }
    }
    let grossRentalCents = rentalCents + breakdownDeductCents;
    let fuelChargedCents = (fuelPolicy === 'BASIS_ONLY' && hireBasis === 'd') ? 0 : fuelCostCents;
    let effectiveActualUnits = actualUnits;
    let effectiveConsRef = rawConsRefUnits;
    let effectiveMinProrated = rawMinProrated;
    let effectiveGrossMin = grossMinUnits;
    let effectiveBdDeductUnits = bdDeductUnits;
    let effectiveRateCents = rateCents;

    if (fuelLitres <= 0 && existingBill) {
      const bdDedCol = Number(existingBill.breakdown_deduct_cents) || 0;
      const rawRentalCol = Number(existingBill.rental_amount_cents) || 0;
      const fuelC = Number(existingBill.fuel_cost_cents) || 0;
      rawBillableUnits = Number(existingBill.billable_units) || 0;
      effectiveActualUnits = existingBill.actual_units != null ? Number(existingBill.actual_units) : null;
      effectiveMinProrated = Number(existingBill.minimum_units) || rawMinProrated;
      effectiveGrossMin = effectiveMinProrated;
      effectiveBdDeductUnits = 0;
      effectiveRateCents = existingBill.rate_cents != null ? Number(existingBill.rate_cents) : rateCents;
      if (bdDedCol > 0 && existingBill.subtotal_cents != null && Number(existingBill.subtotal_cents) <= rawRentalCol + fuelC - bdDedCol + 1) {
        grossRentalCents = rawRentalCol;
        breakdownDeductCents = bdDedCol;
        rentalCents = Math.max(0, rawRentalCol - bdDedCol);
      } else {
        rentalCents = rawRentalCol;
        breakdownDeductCents = bdDedCol;
        grossRentalCents = rawRentalCol + bdDedCol;
      }
      fuelLitres = Number(existingBill.fuel_litres) || 0;
      fuelChargedCents = fuelC;
      billedOn = rawBillableUnits > effectiveMinProrated + 1e-6 ? 'meter' : 'minimum';
      if (effectiveRateCents != null && unrated.includes(code)) unrated.splice(unrated.indexOf(code), 1);
    }

    const lostHireRevenueCents = (rateCents != null && breakdownDaysInStay > 0)
      ? Math.round(effectiveBdDeductUnits * rateCents)
      : 0;
    const totalAssetPostedDays = (timelines.byAsset.get(assetId) && timelines.byAsset.get(assetId).totalPostedDays) || postedDays;
    const rawAssetRepairCents = repairCostMap.get(assetId) || 0;
    const workshopRepairCostCents = totalAssetPostedDays > 0
      ? Math.round(rawAssetRepairCents * (postedDays / totalAssetPostedDays))
      : rawAssetRepairCents;
    const totalBreakdownImpactCents = workshopRepairCostCents + lostHireRevenueCents;
    const availabilityPct = postedDays > 0 ? Math.round((activeDays / postedDays) * 1000) / 10 : 100;

    if (breakdownDaysInStay > 0 || workshopRepairCostCents > 0) {
      breakdownAdjustments.push({
        assetId,
        code,
        postedDays,
        activeDays,
        stayWorkingDays,
        workingDaysHere,
        breakdownDays: breakdownDaysInStay,
        breakdownDaysDeducted,
        breakdownDeductUnits: Math.round(effectiveBdDeductUnits * 100) / 100,
        breakdownDeductCents,
        lostHireRevenueCents,
        workshopRepairCostCents,
        totalBreakdownImpactCents,
        availabilityPct,
        hasFuelDuringRepair,
        fuelDuringRepairLitres,
        spans: bdSpans || (rawAssetRepairCents > 0 ? 'Workshop Cost' : ''),
        isOpen: hasOpenBd,
      });
    }

    const lineTotalCents = rentalCents + fuelChargedCents;
    const regNo = asset.registration && asset.registration !== code ? asset.registration : null;

    lines.push({
      assetId,
      code,
      regNo,
      typeLabel: asset.type || null,
      billingMode: mode,
      rateBasis: rateBasisCode,
      hireBasis,
      billingModeCode,
      driverName: stay.driverName || null,
      unit,
      daysHere: activeDays,
      postedDays,
      daysInMonth: effDaysInMonth,
      workingDaysInMonth,
      stayWorkingDays,
      workingDaysHere,
      breakdownDaysDeducted,
      stayDatesLabel: stay.stayDatesLabel || (mergedIntervals.length ? formatIntervalSpans(mergedIntervals) : ''),
      stayOrigin: stay.origin || 'FUEL_TIMELINE',
      allocDateFrom: mergedIntervals.length ? mergedIntervals[0].start : bounds.start,
      allocDateTo: mergedIntervals.length ? mergedIntervals[mergedIntervals.length - 1].end : bounds.end,
      minimumFull: Math.round(minimumFull * 100) / 100,
      grossMinimumUnits: Math.round(effectiveGrossMin * 100) / 100,
      breakdownDeductUnits: Math.round(effectiveBdDeductUnits * 100) / 100,
      minimumProrated: Math.round(effectiveMinProrated * 100) / 100,
      consRefUnits: effectiveConsRef != null ? Math.round(effectiveConsRef * 100) / 100 : null,
      consTypRate: consTypDisplay,
      consTypRaw: consTypRate,
      actualUnits: effectiveActualUnits,
      billableUnits: Math.round(rawBillableUnits * 100) / 100,
      billedOn,
      rateCents: effectiveRateCents,
      grossRentalCents,
      breakdownDeductCents,
      lostHireRevenueCents,
      workshopRepairCostCents,
      totalBreakdownImpactCents,
      availabilityPct,
      hasFuelDuringRepair,
      fuelDuringRepairLitres,
      rentalCents,
      fuelLitres,
      fuelCostCents: fuelChargedCents,
      fuelIssues: billableFuelIssues.length,
      lineTotalCents,
      breakdownDays: breakdownDaysInStay,
      breakdownSpans: bdSpans,
      hasOpenBreakdown: hasOpenBd,
      billingBlocked: false,
      blockReason: breakdownDaysInStay > 0 ? `${breakdownDaysInStay}d breakdown (${bdSpans}) excluded from rental` : null,
      existingBill,
    });
  }

  // Fallback for existing fleet_bills not in siteStayMap
  if (!subSite) {
    for (const b of existingBills) {
      if (b.asset_id && handledAssetIds.has(b.asset_id)) continue;
      const asset = b.asset_id ? assetsMap.get(b.asset_id) : null;
      const code = (asset && (asset.code || asset.ec_code)) || b.asset_code || `BILL-${b.id}`;
      if (asset && isBilledDirectAsset(asset, new Set())) {
        handledAssetIds.add(asset.id);
        if (!billedDirect.includes(code)) billedDirect.push(code);
        continue;
      }
      const regNo = b.asset_reg_no || (asset && asset.registration !== code ? asset.registration : null);
      const bm = String(b.billing_mode || '').toLowerCase();
      const rb = String(b.rate_basis || 'HOURLY').toUpperCase();
      const mode = (bm === 'perday' || rb === 'DAILY') ? 'perday' : ((bm === 'perkm' || rb === 'KM') ? 'perkm' : 'hourly');
      const unit = mode === 'perkm' ? 'km' : (mode === 'perday' ? 'days' : 'hr');
      const rawRentalCol = Number(b.rental_amount_cents) || 0;
      const bdDedCol = Number(b.breakdown_deduct_cents) || 0;
      const fuelL = Number(b.fuel_litres) || 0;
      const fuelC = Number(b.fuel_cost_cents) || 0;
      let rentalAmt = rawRentalCol;
      let grossRental = rawRentalCol + bdDedCol;
      if (bdDedCol > 0 && b.subtotal_cents != null && Number(b.subtotal_cents) <= rawRentalCol + fuelC - bdDedCol + 1) {
        grossRental = rawRentalCol;
        rentalAmt = Math.max(0, rawRentalCol - bdDedCol);
      }
      const billUnits = Number(b.billable_units) || 0;
      const minUnits = Number(b.minimum_units) || 0;
      const actUnits = b.actual_units != null ? Number(b.actual_units) : null;
      const bdDays = Number(b.breakdown_days) || 0;
      const activeDays = Math.max(0, effDaysInMonth - bdDays);
      const workingDaysHereFallback = Math.max(0, workingDaysInMonth - Math.min(workingDaysInMonth, bdDays));
      if (fuelL > 0 && fuelC > 0) distinctFuelPrices.add(Math.round(fuelC / fuelL));

      lines.push({
        assetId: b.asset_id || null,
        code,
        regNo,
        typeLabel: asset ? asset.type : null,
        billingMode: mode,
        rateBasis: rb,
        hireBasis: b.rate_basis === 'd' ? 'd' : (b.rate_basis === 'fw' ? 'fw' : 'w'),
        billingModeCode: bm.toUpperCase() || 'WET',
        driverName: b.driver_name || null,
        unit,
        daysHere: activeDays,
        postedDays: effDaysInMonth,
        daysInMonth: effDaysInMonth,
        workingDaysInMonth,
        stayWorkingDays: workingDaysInMonth,
        workingDaysHere: workingDaysHereFallback,
        breakdownDaysDeducted: Math.min(workingDaysInMonth, bdDays),
        allocDateFrom: bounds.start,
        allocDateTo: bounds.end,
        minimumFull: minUnits,
        grossMinimumUnits: minUnits,
        breakdownDeductUnits: 0,
        minimumProrated: minUnits,
        consRefUnits: null,
        consTypRate: null,
        consTypRaw: null,
        actualUnits: actUnits,
        billableUnits: Math.round(billUnits * 100) / 100,
        billedOn: billUnits > minUnits + 1e-6 ? 'meter' : 'minimum',
        rateCents: b.rate_cents != null ? Number(b.rate_cents) : null,
        grossRentalCents: grossRental,
        breakdownDeductCents: bdDedCol,
        lostHireRevenueCents: bdDedCol,
        workshopRepairCostCents: repairCostMap.get(b.asset_id) || 0,
        totalBreakdownImpactCents: bdDedCol + (repairCostMap.get(b.asset_id) || 0),
        availabilityPct: effDaysInMonth > 0 ? Math.round((activeDays / effDaysInMonth) * 1000) / 10 : 100,
        stayDatesLabel: '',
        stayOrigin: 'BILL_FALLBACK',
        hasFuelDuringRepair: false,
        fuelDuringRepairLitres: 0,
        rentalCents: rentalAmt,
        fuelLitres: fuelL,
        fuelCostCents: fuelC,
        fuelIssues: 0,
        lineTotalCents: rentalAmt + fuelC,
        breakdownDays: bdDays,
        breakdownSpans: null,
        hasOpenBreakdown: false,
        billingBlocked: false,
        blockReason: null,
        existingBill: b,
      });
    }
  }

  lines.sort((a, b) => a.code.localeCompare(b.code));
  noFuelHere.sort((a, b) => a.localeCompare(b));
  billedDirect.sort((a, b) => a.localeCompare(b));
  unrated.sort((a, b) => a.localeCompare(b));
  breakdownAdjustments.sort((a, b) => a.code.localeCompare(b.code));

  const transfersExcluded = [...transfersMap.values()]
    .map((t) => ({ ...t, litres: Math.round(t.litres * 100) / 100, amountCents: Math.round(t.amountCents) }))
    .sort((a, b) => a.ref.localeCompare(b.ref));
  const transfersExcludedLitres = Math.round(transfersExcluded.reduce((n, t) => n + t.litres, 0) * 100) / 100;
  const transfersExcludedCents = Math.round(transfersExcluded.reduce((n, t) => n + t.amountCents, 0));

  const grossRentalCents = lines.reduce((n, l) => n + (l.grossRentalCents != null ? l.grossRentalCents : l.rentalCents), 0);
  const breakdownDeductCents = lines.reduce((n, l) => n + (l.breakdownDeductCents || 0), 0);
  const rentalCents = lines.reduce((n, l) => n + l.rentalCents, 0);
  const fuelLitres = Math.round(lines.reduce((n, l) => n + l.fuelLitres, 0) * 100) / 100;
  const fuelCostCents = lines.reduce((n, l) => n + l.fuelCostCents, 0);
  const subtotalCents = rentalCents + fuelCostCents;
  const ssclRate = 0;
  const ssclCents = 0;
  const vatRate = 0;
  const vatLiableCents = subtotalCents;
  const vatCents = 0;
  const grandTotalCents = subtotalCents;

  const totalLostHireRevenueCents = lines.reduce((n, l) => n + (l.lostHireRevenueCents || 0), 0);
  const totalWorkshopRepairCostCents = lines.reduce((n, l) => n + (l.workshopRepairCostCents || 0), 0);
  const totalBreakdownImpactCents = totalWorkshopRepairCostCents + totalLostHireRevenueCents;
  const totalPostedDays = lines.reduce((n, l) => n + (l.postedDays || 0), 0);
  const totalActiveDays = lines.reduce((n, l) => n + (l.daysHere || 0), 0);
  const fleetAvailabilityPct = totalPostedDays > 0 ? Math.round((totalActiveDays / totalPostedDays) * 1000) / 10 : 100;

  const billedCount = lines.filter((l) => !!l.existingBill).length;
  const finalCount = lines.filter((l) => l.existingBill && (l.existingBill.status === 'FINAL' || l.existingBill.status === 'PAID')).length;
  const statusLabel = lines.length > 0 && finalCount === lines.length ? 'FINAL' : 'DRAFT';

  const monthLabel = new Date(Date.UTC(bounds.year, bounds.month - 1, 15)).toLocaleDateString('en-GB', {
    month: 'long',
    year: 'numeric',
    timeZone: 'Asia/Colombo',
  });

  const displayName = subSite ? `${project.name} — ${subSite.name}` : (project.name || project.code || `Site ${project.id}`);

  return {
    projectId: project.id,
    siteId: subSite ? subSite.id : null,
    siteCode: project.code || String(project.id),
    siteName: displayName,
    periodKey: bounds.periodKey,
    year: bounds.year,
    month: bounds.month,
    periodStart: bounds.start,
    periodEnd: bounds.end,
    monthLabel,
    daysInMonth: effDaysInMonth,
    workingDaysInMonth,
    calendarDaysInMonth: bounds.daysInMonth,
    status: statusLabel,
    billedCount,
    finalCount,
    basisMode,
    fuelPolicy,
    tanksCount: siteTanks.length,
    lines,
    grossRentalCents,
    breakdownDeductCents,
    totalLostHireRevenueCents,
    totalWorkshopRepairCostCents,
    totalBreakdownImpactCents,
    fleetAvailabilityPct,
    costingOptions: timelines.options,
    rentalCents,
    fuelLitres,
    fuelCostCents,
    subtotalCents,
    fuelRateCents: fuelLitres > 0 ? Math.round(fuelCostCents / fuelLitres) : null,
    fuelRateBlended: distinctFuelPrices.size > 1,
    ssclRate,
    ssclCents,
    vatRate,
    vatLiableCents,
    vatCents,
    grandTotalCents,
    noFuelHere,
    billedDirect,
    unrated,
    breakdownAdjustments,
    transfersExcluded,
    transfersExcludedLitres,
    transfersExcludedCents,
  };
}

function resolveProjectInBundle(projectIdOrCode, bundle) {
  if (projectIdOrCode == null || projectIdOrCode === '' || String(projectIdOrCode).toUpperCase() === 'ALL') {
    return null;
  }
  const s = String(projectIdOrCode).trim();
  if (/^\d+$/.test(s)) {
    return bundle.projectsById.get(Number(s)) || null;
  }
  const up = s.toUpperCase();
  return bundle.projectsList.find(
    (p) => String(p.code || '').trim().toUpperCase() === up || String(p.name || '').trim().toUpperCase() === up
  ) || null;
}

async function resolveSiteSummaryQueryPg(_user, src = {}) {
  const curYm = currentMonthKey();
  const rawMonth = src.month != null ? String(src.month).trim() : '';
  let month = curYm;
  if (/^\d{4}-\d{2}$/.test(rawMonth)) {
    month = rawMonth;
  } else if (src.year && (src.monthNum || /^\d{1,2}$/.test(rawMonth))) {
    const mNum = Number(src.monthNum || rawMonth);
    if (mNum >= 1 && mNum <= 12) month = `${Number(src.year)}-${String(mNum).padStart(2, '0')}`;
  }

  const bounds = monthBounds(month);
  if (!bounds) {
    const err = new Error('Valid month (YYYY-MM) is required');
    err.status = 400;
    throw err;
  }

  const rawProjInput = src.projectId ?? src.project_id ?? src.site ?? null;
  const rawSiteInput = src.siteId ?? src.site_id ?? null;
  let rawProj = rawProjInput != null && String(rawProjInput).trim() !== '' ? String(rawProjInput).trim() : '';
  let siteId = rawSiteInput != null && String(rawSiteInput).trim() !== '' ? Number(rawSiteInput) : undefined;
  if (siteId !== undefined && (!Number.isInteger(siteId) || siteId <= 0)) {
    return { month, bounds, projectId: null, siteId: null, isAll: false, invalid: true, options: {}, summaries: [], summary: null };
  }
  if (/^site:(\d+)$/i.test(rawProj)) {
    siteId = Number(rawProj.split(':')[1]);
    rawProj = '';
  }

  const options = {
    siteId,
    basisMode: src.basisMode || src.basis || 'SUMMARY_WET',
    fuelPolicy: src.fuelPolicy || 'ALL_SITE_PUMPS',
    includeZeroFuel: src.includeZeroFuel === '1' || src.includeZeroFuel === true || src.includeZeroFuel === 'true',
    effectiveDaysInMonth: src.effectiveDaysInMonth ? Number(src.effectiveDaysInMonth) : undefined,
    workingDaysInMonth: src.workingDaysInMonth != null && src.workingDaysInMonth !== '' ? Number(src.workingDaysInMonth) : undefined,
    minHours: src.minHours != null && src.minHours !== '' ? Number(src.minHours) : undefined,
    minKm: src.minKm != null && src.minKm !== '' ? Number(src.minKm) : undefined,
    minDays: src.minDays != null && src.minDays !== '' ? Number(src.minDays) : undefined,
  };

  const bundle = await preloadMonthlyBundlePg(bounds, options);

  const isAll = !siteId && (!rawProj || rawProj.toUpperCase() === 'ALL');
  if (isAll) {
    const summaries = [];
    for (const p of bundle.projectsList) {
      if (String(p.code || '').trim().toUpperCase() === 'TEST') continue;
      const s = buildSiteSummaryFromBundle(p, null, bundle, options);
      if (s.lines.length === 0 && s.fuelLitres === 0 && s.transfersExcluded.length === 0) continue;
      summaries.push(s);
    }
    return { month, bounds, projectId: 'ALL', siteId: undefined, isAll: true, invalid: false, options, summaries, summary: summaries[0] || null };
  }

  const subSite = siteId ? (bundle.sitesById.get(siteId) || null) : null;
  let project = resolveProjectInBundle(rawProj, bundle);
  if (!project && subSite) project = bundle.projectsById.get(subSite.project_id) || null;
  if (!project) {
    const err = new Error(`Site / project '${rawProj || siteId}' not found`);
    err.status = 404;
    throw err;
  }

  const single = buildSiteSummaryFromBundle(project, subSite, bundle, options);
  return {
    month,
    bounds,
    projectId: String(project.id),
    siteId: subSite ? subSite.id : undefined,
    isAll: false,
    invalid: false,
    options,
    summaries: [single],
    summary: single,
  };
}

function buildCombinedTotals(summaries) {
  return {
    totalSites: summaries.length,
    totalMachines: summaries.reduce((n, s) => n + s.lines.length, 0),
    grossRentalCents: summaries.reduce((n, s) => n + (s.grossRentalCents != null ? s.grossRentalCents : s.rentalCents), 0),
    breakdownDeductCents: summaries.reduce((n, s) => n + (s.breakdownDeductCents || 0), 0),
    rentalCents: summaries.reduce((n, s) => n + s.rentalCents, 0),
    fuelLitres: Math.round(summaries.reduce((n, s) => n + s.fuelLitres, 0) * 100) / 100,
    fuelCostCents: summaries.reduce((n, s) => n + s.fuelCostCents, 0),
    subtotalCents: summaries.reduce((n, s) => n + s.subtotalCents, 0),
    ssclCents: summaries.reduce((n, s) => n + s.ssclCents, 0),
    vatCents: summaries.reduce((n, s) => n + s.vatCents, 0),
    grandTotalCents: summaries.reduce((n, s) => n + s.grandTotalCents, 0),
    totalLostHireRevenueCents: summaries.reduce((n, s) => n + (s.totalLostHireRevenueCents || 0), 0),
    totalWorkshopRepairCostCents: summaries.reduce((n, s) => n + (s.totalWorkshopRepairCostCents || 0), 0),
    totalBreakdownImpactCents: summaries.reduce((n, s) => n + (s.totalBreakdownImpactCents || 0), 0),
  };
}

async function siteSummaryApiResponsePg(user, query = {}) {
  const result = await resolveSiteSummaryQueryPg(user, query);
  if (result.isAll) {
    return {
      mode: 'ALL',
      month: result.month,
      summaries: result.summaries,
      combined: buildCombinedTotals(result.summaries),
    };
  }
  return {
    mode: 'SINGLE',
    month: result.month,
    summary: result.summary,
    summaries: result.summaries,
  };
}

// ---------------------------------------------------------------------------
// Phase 4: Async PostgreSQL Batch Bill Generation
// ---------------------------------------------------------------------------

async function getFuelPriceCentsPg(db, asOfDate) {
  const row = await safeGet(db, `
    SELECT price_per_litre_cents, price_per_litre
      FROM core.fuel_prices
     WHERE UPPER(COALESCE(fuel_type, fuel_kind, 'AUTO_DIESEL')) IN ('AUTO_DIESEL', 'DIESEL')
       AND ($1::date IS NULL OR effective_date <= $1::date)
     ORDER BY effective_date DESC, id DESC
     LIMIT 1
  `, [asOfDate || null]);
  if (row) {
    if (Number(row.price_per_litre_cents) > 0) return Math.round(Number(row.price_per_litre_cents));
    if (Number(row.price_per_litre) > 0) return Math.round(Number(row.price_per_litre) * 100);
  }
  return 28300;
}

async function syncBillCoreLineItemsPg(txDb, { billId, billingMode, rateBasis, rateCents, calculation, fuelPriceCents }) {
  await txDb.run(
    "DELETE FROM core.fleet_bill_line_items WHERE bill_id = $1 AND item_type IN ('RENTAL', 'FUEL', 'BREAKDOWN_DEDUCT')",
    [billId]
  );

  await txDb.run(`
    INSERT INTO core.fleet_bill_line_items (
      id, bill_id, item_type, description, quantity, unit_price_cents, amount_cents, is_deduction
    ) VALUES ($1, $2, 'RENTAL', $3, $4, $5, $6, FALSE)
  `, [
    `li-${billId}-rental`,
    billId,
    `Machine Hire Rental (${calculation.billableUnits} ${String(rateBasis).toLowerCase()} · ${calc.basisLabel(billingMode)})`,
    calculation.billableUnits,
    Number(rateCents) || 0,
    calculation.rentalAmountCents,
  ]);

  if (calculation.fuelChargedCents > 0) {
    await txDb.run(`
      INSERT INTO core.fleet_bill_line_items (
        id, bill_id, item_type, description, quantity, unit_price_cents, amount_cents, is_deduction
      ) VALUES ($1, $2, 'FUEL', $3, $4, $5, $6, FALSE)
    `, [
      `li-${billId}-fuel`,
      billId,
      `Fuel Recharge (${calculation.fuelLitres} Litres @ Rs ${(Number(fuelPriceCents) / 100).toFixed(2)})`,
      calculation.fuelLitres,
      Number(fuelPriceCents),
      calculation.fuelChargedCents,
    ]);
  }

  if (calculation.breakdownDeductCents > 0) {
    await txDb.run(`
      INSERT INTO core.fleet_bill_line_items (
        id, bill_id, item_type, description, quantity, unit_price_cents, amount_cents, is_deduction
      ) VALUES ($1, $2, 'BREAKDOWN_DEDUCT', $3, $4, $5, $6, TRUE)
    `, [
      `li-${billId}-bd`,
      billId,
      `Breakdown Deduction (${calculation.breakdownDays} days)`,
      calculation.breakdownDays,
      Math.round(calculation.breakdownDeductCents / Math.max(1, calculation.breakdownDays)),
      calculation.breakdownDeductCents,
    ]);
  }
}

async function syncBillFinalFinancialEventsPg(txDb, { billId, assetId, assetCode, projectId, periodEnd, year, month, calculation }) {
  const eventKey = `FIN-REV-RENTAL-${billId}`;
  await txDb.run(`
    INSERT INTO core.fleet_financial_events (
      id, event_key, event_type, asset_id, asset_code, project_id, business_date,
      year, month, amount_cents, quantity, unit, source_system, source_table, source_id
    ) VALUES (
      $1, $2, 'REVENUE_RENTAL', $3, $4, $5, $6::date,
      $7, $8, $9, $10, 'HOURS', 'WORKSHOPONE', 'fleet_bills', $11
    )
    ON CONFLICT (event_key) DO UPDATE SET
      asset_id = EXCLUDED.asset_id,
      asset_code = EXCLUDED.asset_code,
      project_id = EXCLUDED.project_id,
      business_date = EXCLUDED.business_date,
      amount_cents = EXCLUDED.amount_cents,
      quantity = EXCLUDED.quantity
  `, [
    eventKey, eventKey, assetId, assetCode, projectId || null, periodEnd,
    year, month, calculation.rentalAmountCents, calculation.billableUnits, billId,
  ]);

  const fuelRevKey = `FIN-REV-FUEL-${billId}`;
  if (calculation.fuelChargedCents > 0) {
    await txDb.run(`
      INSERT INTO core.fleet_financial_events (
        id, event_key, event_type, asset_id, asset_code, project_id, business_date,
        year, month, amount_cents, quantity, unit, source_system, source_table, source_id
      ) VALUES (
        $1, $2, 'REVENUE_FUEL', $3, $4, $5, $6::date,
        $7, $8, $9, $10, 'LITRES', 'WORKSHOPONE', 'fleet_bills', $11
      )
      ON CONFLICT (event_key) DO UPDATE SET
        asset_id = EXCLUDED.asset_id,
        asset_code = EXCLUDED.asset_code,
        project_id = EXCLUDED.project_id,
        business_date = EXCLUDED.business_date,
        amount_cents = EXCLUDED.amount_cents,
        quantity = EXCLUDED.quantity
    `, [
      fuelRevKey, fuelRevKey, assetId, assetCode, projectId || null, periodEnd,
      year, month, calculation.fuelChargedCents, calculation.fuelLitres, billId,
    ]);
  } else {
    await txDb.run('DELETE FROM core.fleet_financial_events WHERE event_key = $1', [fuelRevKey]);
  }
}

async function generateSiteSummaryBillsPg(user, body = {}) {
  const {
    projectId = 'ALL',
    siteId = undefined,
    month = currentMonthKey(),
    finalise = false,
    basisMode = 'SUMMARY_WET',
    fuelPolicy = 'ALL_SITE_PUMPS',
    includeZeroFuel = false,
    workingDaysInMonth = undefined,
    minHours = undefined,
    minKm = undefined,
    minDays = undefined,
    selectedAssetIds = null,
    refreshDrafts = false,
  } = body || {};

  const result = await resolveSiteSummaryQueryPg(user, {
    projectId, siteId, month, basisMode, fuelPolicy, includeZeroFuel,
    workingDaysInMonth, minHours, minKm, minDays,
  });

  const db = rawCoreDb();
  const actorId = user ? Number(user.id) : 1;
  const period = result.bounds;
  const targetStatus = finalise ? 'FINAL' : 'DRAFT';
  const shouldRefreshDrafts = Boolean(refreshDrafts);
  const filterSet = Array.isArray(selectedAssetIds) && selectedAssetIds.length
    ? new Set(selectedAssetIds.map((x) => Number(x)))
    : null;

  // Load locks for this period
  const lockRows = await safeAll(db, `
    SELECT id, period_key, COALESCE(project_id, 0) AS project_id, locked_by, locked_at, reason
      FROM core.fleet_billing_period_locks
     WHERE period_key = $1
  `, [result.month]);
  const lockByProject = new Map(lockRows.map((l) => [Number(l.project_id || 0), l]));

  const monthLock = lockByProject.get(0) || null;
  if (monthLock) {
    return {
      statusCode: 409,
      payload: {
        error: `Billing period ${result.month} is locked${monthLock.reason ? `: ${monthLock.reason}` : ''}`,
        periodLocked: true,
        lock: monthLock,
      },
    };
  }
  if (!result.isAll && result.summary) {
    const siteLock = lockByProject.get(Number(result.summary.projectId || 0)) || null;
    if (siteLock) {
      return {
        statusCode: 409,
        payload: {
          error: `Billing period ${result.month} for ${result.summary.siteName || 'this site'} is locked${siteLock.reason ? `: ${siteLock.reason}` : ''}`,
          periodLocked: true,
          lock: siteLock,
        },
      };
    }
  }

  const fallbackFuelPriceCents = await getFuelPriceCentsPg(db, period.end);

  let generatedBills = 0;
  let refreshedBills = 0;
  let skippedExisting = 0;
  let skippedUnrated = 0;
  const skippedLocked = [];
  const skippedBreakdowns = [];
  const createdBills = [];
  const updatedBills = [];

  let txEarlyReturn = null;
  await db.withTransaction(async (txDb) => {
    // Re-read period locks transactionally so a concurrent lock cannot be bypassed
    const txLockRows = await txDb.all(
      'SELECT id, period_key, COALESCE(project_id, 0) AS project_id, locked_by, locked_at, reason FROM core.fleet_billing_period_locks WHERE period_key = $1',
      [result.month]
    );
    const txLockByProject = new Map(txLockRows.map((l) => [Number(l.project_id || 0), l]));
    const txMonthLock = txLockByProject.get(0) || null;
    if (txMonthLock) {
      txEarlyReturn = {
        statusCode: 409,
        payload: {
          error: `Billing period ${result.month} is locked${txMonthLock.reason ? `: ${txMonthLock.reason}` : ''}`,
          code: 'PERIOD_LOCKED',
          periodLocked: true,
          lock: txMonthLock,
        },
      };
      return;
    }

    for (const s of result.summaries) {
      const siteLock = txLockByProject.get(Number(s.projectId || 0)) || null;
      if (siteLock) {
        if (!result.isAll) {
          txEarlyReturn = {
            statusCode: 409,
            payload: {
              error: `Billing period ${result.month} for ${s.siteName || 'this site'} is locked${siteLock.reason ? `: ${siteLock.reason}` : ''}`,
              code: 'PERIOD_LOCKED',
              periodLocked: true,
              lock: siteLock,
            },
          };
          return;
        }
        skippedLocked.push({
          projectId: s.projectId,
          siteCode: s.siteCode,
          siteName: s.siteName,
          reason: siteLock.reason || 'Period is locked',
        });
        continue;
      }

      const proj = { id: s.projectId, name: s.siteName, code: s.siteCode };
      const sortedLines = [...s.lines].sort((a, b) => Number(a.assetId || 0) - Number(b.assetId || 0));
      for (const l of sortedLines) {
        if (filterSet && !filterSet.has(Number(l.assetId))) continue;
        if (l.assetId) {
          await txDb.get(
            'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
            ['fleet_bill_asset_period', `${Number(l.assetId)}:${period.periodKey}`]
          );
        }
        const canRefreshThisDraft = Boolean(shouldRefreshDrafts && l.existingBill && l.existingBill.status === 'DRAFT');
        if (l.existingBill && !canRefreshThisDraft) {
          skippedExisting++;
          continue;
        }
        if (l.daysHere === 0 && l.fuelCostCents === 0) {
          skippedBreakdowns.push({
            assetId: l.assetId,
            assetCode: l.code,
            siteCode: s.siteCode,
            reason: l.blockReason || 'Full breakdown month',
          });
          continue;
        }
        if (l.daysHere > 0 && (l.rateCents == null || l.rateCents <= 0)) {
          skippedUnrated++;
          continue;
        }

        const lineFuelPriceCents = (Number(l.fuelLitres) > 0 && Number(l.fuelCostCents) > 0)
          ? Math.round(Number(l.fuelCostCents) / Number(l.fuelLitres))
          : fallbackFuelPriceCents;
        const bdDeductCents = l.breakdownDeductCents || 0;
        const grossRentalCents = l.grossRentalCents != null ? l.grossRentalCents : (l.rentalCents + bdDeductCents);
        const subtotalCents = l.rentalCents + l.fuelCostCents;
        const calculation = {
          actualUnits: l.actualUnits != null ? l.actualUnits : (l.consRefUnits || 0),
          minimumUnits: bdDeductCents > 0 ? (l.grossMinimumUnits || l.minimumProrated) : l.minimumProrated,
          billableUnits: bdDeductCents > 0 && l.billedOn === 'minimum' ? (l.grossMinimumUnits || l.billableUnits) : l.billableUnits,
          rentalAmountCents: bdDeductCents > 0 ? grossRentalCents : l.rentalCents,
          fuelLitres: l.fuelLitres,
          fuelChargedCents: l.fuelCostCents,
          breakdownDays: l.breakdownDays || 0,
          breakdownDeductCents: bdDeductCents,
          subtotalCents,
          ssclRate: 0,
          ssclCents: 0,
          vatRate: 0,
          vatCents: 0,
          grandTotalCents: subtotalCents,
        };

        const invoiceNumber = targetStatus === 'FINAL'
          ? `INV-${period.year}${String(period.month).padStart(2, '0')}-P${s.projectId}-A${l.assetId}`
          : null;
        const assetRow = l.assetId
          ? await txDb.get('SELECT id, registration FROM core.assets WHERE id = $1', [l.assetId])
          : null;
        const asset = assetRow || { id: l.assetId, registration: l.regNo || null };
        const bdNote = l.breakdownDays > 0 ? `; ${l.breakdownDays}d BD excluded (${l.breakdownSpans})` : '';
        const notes = `Site Summary Bill (${l.billedOn}${bdNote}) — ${s.siteName} (${result.month})`;
        const issuedDate = targetStatus === 'FINAL' ? todaySlst() : null;

        if (canRefreshThisDraft) {
          const existingRow = await txDb.get('SELECT * FROM core.fleet_bills WHERE id = $1 FOR UPDATE', [l.existingBill.id]);
          if (existingRow && existingRow.status === 'DRAFT') {
            const existingFuelLine = await txDb.get(
              "SELECT unit_price_cents FROM core.fleet_bill_line_items WHERE bill_id = $1 AND item_type = 'FUEL' LIMIT 1",
              [existingRow.id]
            );
            const maxRevRow = await txDb.get(
              'SELECT COALESCE(MAX(revision_number), 0)::int AS m FROM core.fleet_bill_revisions WHERE bill_id = $1',
              [existingRow.id]
            );
            const revNo = (maxRevRow ? Number(maxRevRow.m) : 0) + 1;
            const revId = `brev-${existingRow.id}-${revNo}`;

            await txDb.run(`
              INSERT INTO core.fleet_bill_revisions (
                id, bill_id, revision_number, change_summary, snapshot_json, grand_total_cents, created_by, created_at
              ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, NOW())
            `, [
              revId,
              existingRow.id,
              revNo,
              `Refreshed DRAFT bill via site summary generator (${result.month})`,
              JSON.stringify({
                before: {
                  actual_units: existingRow.actual_units,
                  billable_units: existingRow.billable_units,
                  rate_cents: existingRow.rate_cents,
                  billing_mode: existingRow.billing_mode,
                  fuel_litres: existingRow.fuel_litres,
                  fuel_cost_cents: existingRow.fuel_cost_cents,
                  fuel_price_cents: existingFuelLine ? existingFuelLine.unit_price_cents : null,
                  breakdown_days: existingRow.breakdown_days,
                  breakdown_deduct_cents: existingRow.breakdown_deduct_cents,
                  grand_total_cents: existingRow.grand_total_cents,
                },
                after: { ...calculation, billingMode: l.billingModeCode, rateCents: Number(l.rateCents) || 0, fuelPriceCents: lineFuelPriceCents },
              }),
              calculation.grandTotalCents,
              actorId,
            ]);

            await txDb.run(`
              UPDATE core.fleet_bills
                 SET invoice_number = COALESCE($1, invoice_number),
                     asset_reg_no = COALESCE($2, asset_reg_no),
                     driver_name = $3,
                     project_id = $4,
                     project_name = $5,
                     project_code = $6,
                     billing_mode = $7,
                     rate_basis = $8,
                     rate_cents = $9,
                     actual_units = $10,
                     minimum_units = $11,
                     billable_units = $12,
                     rental_amount_cents = $13,
                     fuel_litres = $14,
                     fuel_cost_cents = $15,
                     breakdown_days = $16,
                     breakdown_deduct_cents = $17,
                     subtotal_cents = $18,
                     sscl_rate = $19,
                     sscl_cents = $20,
                     vat_rate = $21,
                     vat_cents = $22,
                     grand_total_cents = $23,
                     status = $24,
                     issued_date = CASE WHEN $24 = 'FINAL' THEN $25::date ELSE issued_date END,
                     approved_by = CASE WHEN $24 = 'FINAL' THEN $26::bigint ELSE approved_by END,
                     approved_at = CASE WHEN $24 = 'FINAL' THEN NOW() ELSE approved_at END,
                     notes = $27,
                     updated_at = NOW()
               WHERE id = $28 AND status = 'DRAFT'
            `, [
              invoiceNumber, asset.registration || null, l.driverName || null,
              proj.id, proj.name, proj.code,
              l.billingModeCode, l.rateBasis, Number(l.rateCents) || 0,
              calculation.actualUnits, calculation.minimumUnits, calculation.billableUnits,
              calculation.rentalAmountCents, calculation.fuelLitres, calculation.fuelChargedCents,
              calculation.breakdownDays, calculation.breakdownDeductCents, calculation.subtotalCents,
              calculation.ssclRate, calculation.ssclCents, calculation.vatRate, calculation.vatCents,
              calculation.grandTotalCents, targetStatus, issuedDate, actorId,
              notes, existingRow.id,
            ]);

            await syncBillCoreLineItemsPg(txDb, {
              billId: existingRow.id,
              billingMode: l.billingModeCode,
              rateBasis: l.rateBasis,
              rateCents: l.rateCents || 0,
              calculation,
              fuelPriceCents: lineFuelPriceCents,
            });
            if (targetStatus === 'FINAL') {
              await syncBillFinalFinancialEventsPg(txDb, {
                billId: existingRow.id,
                assetId: asset.id,
                assetCode: l.code,
                projectId: proj.id,
                periodEnd: period.end,
                year: period.year,
                month: period.month,
                calculation,
              });
            }

            refreshedBills++;
            updatedBills.push({
              id: existingRow.id,
              assetCode: l.code,
              siteCode: s.siteCode,
              previousGrandTotalCents: Number(existingRow.grand_total_cents || 0),
              grandTotalCents: calculation.grandTotalCents,
            });
            continue;
          }
        }

        // Prevent concurrent duplicate bill creation for the same (asset_id, period_key, project_id)
        if (asset.id) {
          const concurrentDup = await txDb.get(
            `SELECT id FROM core.fleet_bills
              WHERE asset_id = $1 AND period_key = $2 AND project_id IS NOT DISTINCT FROM $3
                AND UPPER(COALESCE(status, '')) NOT IN ('VOID', 'VOIDED', 'CANCELLED')
              LIMIT 1 FOR UPDATE`,
            [asset.id, period.periodKey, proj.id]
          );
          if (concurrentDup) {
            skippedExisting++;
            continue;
          }
        }

        const billId = `bill-sum-${result.month}-p${s.projectId}-a${l.assetId}-${Math.random().toString(36).slice(2, 5)}`;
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
            $15, $16, $17, NULL, NULL,
            $18, $19, $20, $21,
            $22, $23, $24, $25,
            $26, $27, $28, $29, $30, $31,
            $32, $33::date, $34, $35::timestamptz, $36, $37
          )
        `, [
          billId, invoiceNumber, period.year, period.month, period.periodKey, period.start, period.end,
          asset.id || null, l.code, asset.registration || null, l.driverName || null,
          proj.id, proj.name, proj.code,
          l.billingModeCode, l.rateBasis, Number(l.rateCents) || 0,
          calculation.actualUnits, calculation.minimumUnits, calculation.billableUnits, calculation.rentalAmountCents,
          calculation.fuelLitres, calculation.fuelChargedCents,
          calculation.breakdownDays, calculation.breakdownDeductCents,
          calculation.subtotalCents, calculation.ssclRate, calculation.ssclCents,
          calculation.vatRate, calculation.vatCents, calculation.grandTotalCents,
          targetStatus, issuedDate, targetStatus === 'FINAL' ? actorId : null,
          targetStatus === 'FINAL' ? new Date().toISOString() : null, notes, actorId,
        ]);

        await syncBillCoreLineItemsPg(txDb, {
          billId,
          billingMode: l.billingModeCode,
          rateBasis: l.rateBasis,
          rateCents: l.rateCents || 0,
          calculation,
          fuelPriceCents: lineFuelPriceCents,
        });
        if (targetStatus === 'FINAL') {
          await syncBillFinalFinancialEventsPg(txDb, {
            billId,
            assetId: asset.id,
            assetCode: l.code,
            projectId: proj.id,
            periodEnd: period.end,
            year: period.year,
            month: period.month,
            calculation,
          });
        }

        generatedBills++;
        createdBills.push({
          id: billId,
          assetCode: l.code,
          siteCode: s.siteCode,
          grandTotalCents: calculation.grandTotalCents,
        });
      }
    }
  });

  if (txEarlyReturn) return txEarlyReturn;

  return {
    statusCode: 201,
    auditEntityId: result.isAll ? null : (result.summary ? result.summary.projectId : null),
    targetStatus,
    payload: {
      ok: true,
      month: result.month,
      projectId: result.projectId,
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

module.exports = {
  listSitesCatalogPg,
  getCostingOptionsPg,
  resolveSiteSummaryQueryPg,
  siteSummaryApiResponsePg,
  generateSiteSummaryBillsPg,
  // Shared low-level PG helpers for hireBillingBreakdownsAndPlansPostgres & hireBillingPostgres
  preloadMonthlyBundlePg,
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
};
