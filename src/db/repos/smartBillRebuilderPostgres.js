'use strict';

const crypto = require('crypto');
const { coreDb, workshopDb } = require('../runtime');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');
const { todaySlst } = require('./siteSummaryPostgres');
const {
  resolveUnitBasis,
  resolveFuelNorm,
  resolveHireRate,
  fuelDerivedUnits,
  isConfirmedBillStatus,
} = require('./singleVehicleAnnualReportPostgres');

const num = (v) => (v == null ? 0 : Number(v) || 0);
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r1 = (n) => Math.round((Number(n) || 0) * 10) / 10;

// Hard Galagedara protection: project IDs 12 (Galagedara Site) & 38 (CEP-03 F (Galagedara))
// and any project name matching Galagedara / CEP-03 F / CEP-03F.
const GALAGEDARA_PROJECT_IDS = new Set([12, 38]);
const GALAGEDARA_NAME_RE = /galagedara|cep-03\s*f|cep-03\s*2f/i;

function isGalagedaraProtected(projectId, projectName) {
  if (projectId != null && GALAGEDARA_PROJECT_IDS.has(Number(projectId))) return true;
  if (projectName && GALAGEDARA_NAME_RE.test(String(projectName))) return true;
  return false;
}

async function safeAll(db, sql, params = []) {
  try { return (await db.all(sql, params)) || []; }
  catch (err) { rethrowIfPgSqlError(err); return []; }
}

async function safeGet(db, sql, params = [], fallback = null) {
  try { return (await db.get(sql, params)) || fallback; }
  catch (err) { rethrowIfPgSqlError(err); return fallback; }
}

function daysInMonth(year, month) {
  return new Date(Number(year), Number(month), 0).getDate();
}

function monthBounds(year, month) {
  const mm = String(month).padStart(2, '0');
  const lastDay = String(daysInMonth(year, month)).padStart(2, '0');
  return {
    ym: `${year}-${mm}`,
    start: `${year}-${mm}-01`,
    end: `${year}-${mm}-${lastDay}`,
  };
}

function computeBreakdownDaysInMonth(jobCards, year, month) {
  const { start, end } = monthBounds(year, month);
  const mStart = new Date(`${start}T00:00:00Z`).getTime();
  const mEnd = new Date(`${end}T00:00:00Z`).getTime();
  const days = new Set();
  for (const j of jobCards) {
    const jStartStr = String(j.start_date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(jStartStr)) continue;
    const jEndStr = String(j.end_date || '').slice(0, 10);
    const sMs = Math.max(mStart, new Date(`${jStartStr}T00:00:00Z`).getTime());
    const eMs = Math.min(mEnd, /^\d{4}-\d{2}-\d{2}$/.test(jEndStr) ? new Date(`${jEndStr}T00:00:00Z`).getTime() : mEnd);
    if (eMs < sMs) continue;
    for (let t = sMs; t <= eMs; t += 86400000) {
      days.add(new Date(t).toISOString().slice(0, 10));
    }
  }
  return days.size;
}

async function getVehicleBillProposalPg(user, query = {}) {
  const core = coreDb();
  const ws = await workshopDb(user);
  const s = ws.schema;

  const assetId = Number(query.asset_id || query.assetId || 0);
  if (!assetId) throw Object.assign(new Error('asset_id is required'), { status: 400 });
  const year = /^\d{4}$/.test(String(query.year || '')) ? Number(query.year) : Number(todaySlst().slice(0, 4));
  const yearStr = String(year);
  const rawTier = String(query.rate_tier || 'WET').trim().toUpperCase();
  const rateTier = (rawTier === 'DRY' || rawTier === 'WET' || rawTier === 'FULLY_WET') ? rawTier : 'WET';
  const defaultMinMode = String(query.min_mode || 'actual').toLowerCase() === 'prorated' ? 'prorated' : 'actual';

  const asset = await safeGet(
    core,
    `SELECT a.*, p.name AS project_name, p.code AS project_code
       FROM core.assets a
       LEFT JOIN core.projects p ON p.id = COALESCE(a.current_project_id, a.project_id, a.home_project_id)
      WHERE a.id = ?`,
    [assetId]
  );
  if (!asset) throw Object.assign(new Error('Vehicle / asset not found'), { status: 404 });

  const [rateRow, stdRates, fuelByMo, fuelSiteByMo, rcRows, meterRows, billRows, bdJobs, projects] = await Promise.all([
    safeGet(core, 'SELECT * FROM core.fleet_rental_rates WHERE asset_id = ? ORDER BY updated_at DESC NULLS LAST LIMIT 1', [assetId]),
    safeAll(core, 'SELECT * FROM core.standard_fuel_rates WHERE COALESCE(active, TRUE) = TRUE'),
    safeAll(
      core,
      `SELECT LEFT(CAST(issue_date AS TEXT), 7) AS ym,
              COUNT(*)::int AS slips,
              COALESCE(SUM(COALESCE(litres, 0)), 0)::double precision AS litres,
              COALESCE(SUM(COALESCE(total_cost_cents, cost_cents, 0)) / 100.0, 0)::double precision AS fuel_cost_lkr,
              MIN(CASE WHEN COALESCE(meter_reading, 0) > 0 THEN meter_reading END)::double precision AS min_m,
              MAX(CASE WHEN COALESCE(meter_reading, 0) > 0 THEN meter_reading END)::double precision AS max_m
         FROM core.fuel_issues
        WHERE asset_id = ? AND LEFT(CAST(issue_date AS TEXT), 4) = ?
          AND NOT COALESCE(is_voided, FALSE) AND NOT COALESCE(voided, FALSE)
        GROUP BY 1 ORDER BY 1`,
      [assetId, yearStr]
    ),
    safeAll(
      core,
      `SELECT LEFT(CAST(f.issue_date AS TEXT), 7) AS ym,
              COALESCE(f.target_project_id, f.project_id, f.source_project_id) AS pid,
              p.name AS pname,
              p.code AS pcode,
              SUM(COALESCE(f.litres, 0))::double precision AS litres
         FROM core.fuel_issues f
         LEFT JOIN core.projects p ON p.id = COALESCE(f.target_project_id, f.project_id, f.source_project_id)
        WHERE f.asset_id = ? AND LEFT(CAST(f.issue_date AS TEXT), 4) = ?
          AND NOT COALESCE(f.is_voided, FALSE) AND NOT COALESCE(f.voided, FALSE)
        GROUP BY 1, 2, 3, 4
        ORDER BY 1, 5 DESC`,
      [assetId, yearStr]
    ),
    safeAll(
      core,
      `SELECT year_month, coherent_worked_units, computed_worked_units, sheet_worked_units, hire_amount, project_id
         FROM core.running_chart_monthly_summaries
        WHERE asset_id = ? AND year_month LIKE ?`,
      [assetId, `${yearStr}-%`]
    ),
    safeAll(
      core,
      `SELECT LEFT(CAST(reading_date AS TEXT), 7) AS ym,
              MIN(reading)::double precision AS min_r,
              MAX(reading)::double precision AS max_r,
              COUNT(*)::int AS cnt
         FROM core.meter_readings
        WHERE asset_id = ? AND LEFT(CAST(reading_date AS TEXT), 4) = ? AND COALESCE(reading, 0) > 0
        GROUP BY 1`,
      [assetId, yearStr]
    ),
    safeAll(
      core,
      `SELECT id, invoice_number, month, project_id, project_name, project_code,
              billing_mode, rate_basis,
              COALESCE(rate_cents, 0) / 100.0 AS rate_lkr,
              COALESCE(actual_units, 0)::double precision AS actual_units,
              COALESCE(minimum_units, 0)::double precision AS minimum_units,
              COALESCE(billable_units, 0)::double precision AS billable_units,
              COALESCE(rental_amount_cents, grand_total_cents, 0) / 100.0 AS billed_lkr,
              COALESCE(fuel_litres, 0)::double precision AS fuel_litres,
              COALESCE(breakdown_days, 0)::int AS breakdown_days,
              status
         FROM core.fleet_bills
        WHERE asset_id = ? AND year = ?
          AND UPPER(COALESCE(status, '')) NOT IN ('VOID', 'VOIDED', 'CANCELLED')
        ORDER BY month ASC, id ASC`,
      [assetId, year]
    ),
    safeAll(
      ws,
      `SELECT LEFT(COALESCE(CAST(requested_at AS TEXT), CAST(created_at AS TEXT), ''), 10) AS start_date,
              LEFT(COALESCE(CAST(closed_at AS TEXT), CAST(completed_at AS TEXT), ''), 10) AS end_date
         FROM ${s}.job_cards
        WHERE asset_id = ? AND LOWER(COALESCE(status, '')) NOT IN ('rejected', 'cancelled')
          AND LEFT(COALESCE(CAST(requested_at AS TEXT), CAST(created_at AS TEXT), ''), 4) <= ?`,
      [assetId, yearStr]
    ),
    safeAll(core, 'SELECT id, code, name FROM core.projects ORDER BY name'),
  ]);

  const unitBasis = resolveUnitBasis(rateRow, asset, null);
  const fuelNorm = resolveFuelNorm(rateRow, null, unitBasis);
  const hireRateInfo = resolveHireRate(rateRow, unitBasis, 0, rateTier);
  const baseMonthlyMin = unitBasis === 'KM'
    ? (num(rateRow?.min_bill_hours) > 0 ? num(rateRow.min_bill_hours) : 2500)
    : (num(rateRow?.min_bill_hours) > 0 ? num(rateRow.min_bill_hours) : 120);

  const fuelMap = new Map(fuelByMo.map((r) => [String(r.ym), r]));
  const siteByYm = new Map();
  for (const r of fuelSiteByMo) {
    if (!siteByYm.has(r.ym) && r.pid) {
      siteByYm.set(r.ym, { id: Number(r.pid), name: r.pname || 'Site', code: r.pcode || '' });
    }
  }
  const rcMap = new Map(rcRows.map((r) => [String(r.year_month), r]));
  const meterMap = new Map(meterRows.map((r) => [String(r.ym), r]));
  const billsByMo = new Map();
  for (const b of billRows) {
    const mo = Number(b.month);
    if (!billsByMo.has(mo)) billsByMo.set(mo, []);
    billsByMo.get(mo).push(b);
  }

  const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const months = [];

  for (let m = 1; m <= 12; m++) {
    const { ym } = monthBounds(year, m);
    const dim = daysInMonth(year, m);
    const fl = fuelMap.get(ym);
    const rc = rcMap.get(ym);
    const met = meterMap.get(ym);
    const mBills = billsByMo.get(m) || [];
    const siteInfo = siteByYm.get(ym) || {
      id: Number(asset.current_project_id || asset.project_id || asset.home_project_id || 0) || null,
      name: asset.project_name || 'Central Workshop',
      code: asset.project_code || '',
    };

    const fuelLitres = r1(num(fl?.litres));
    const fuelCost = r2(num(fl?.fuel_cost_lkr));
    const fDerived = fuelDerivedUnits(fuelLitres, fuelNorm, unitBasis);
    const rcUnits = r1(num(rc?.coherent_worked_units) || num(rc?.computed_worked_units) || num(rc?.sheet_worked_units));
    const meterDeltaRaw = met && num(met.cnt) >= 2 && num(met.max_r) > num(met.min_r)
      ? r1(num(met.max_r) - num(met.min_r))
      : (fl && num(fl.max_m) > num(fl.min_m) ? r1(num(fl.max_m) - num(fl.min_m)) : 0);
    const meterValid = meterDeltaRaw > 0 && (fDerived.max <= 0 || meterDeltaRaw <= fDerived.max * 2.5);

    let verifiedUnits = 0;
    let unitSource = 'none';
    if (rcUnits > 0) { verifiedUnits = rcUnits; unitSource = 'running_chart'; }
    else if (meterValid) { verifiedUnits = meterDeltaRaw; unitSource = 'meter_delta'; }
    else if (fDerived.typ > 0) { verifiedUnits = fDerived.typ; unitSource = 'fuel_derived'; }

    const bdDays = computeBreakdownDaysInMonth(bdJobs, year, m);
    const proratedMin = r1((baseMonthlyMin * Math.max(0, dim - bdDays)) / dim);
    const isLowActivity = verifiedUnits < baseMonthlyMin * 0.25 || (unitBasis === 'HRS' && fuelLitres < 250);

    const hasGalagedaraBill = mBills.some((b) => isGalagedaraProtected(b.project_id, b.project_name));
    const isGalagedaraMonth = hasGalagedaraBill || (m >= 5 && isGalagedaraProtected(siteInfo.id, siteInfo.name));
    const confirmedBills = mBills.filter((b) => isConfirmedBillStatus(b.status));
    const draftBills = mBills.filter((b) => !isConfirmedBillStatus(b.status));
    const confirmedLkr = r2(confirmedBills.reduce((a, b) => a + num(b.billed_lkr), 0));
    const draftLkr = r2(draftBills.reduce((a, b) => a + num(b.billed_lkr), 0));

    if (fuelLitres <= 0 && rcUnits <= 0 && mBills.length === 0) continue;

    let action = 'CREATE_FINAL';
    let locked = false;
    let lockReason = null;
    let billMode = isLowActivity ? 'ACTUAL_ONLY' : (defaultMinMode === 'prorated' ? 'PRORATED_MIN' : 'ACTUAL_ONLY');
    let proposedBillableUnits = billMode === 'PRORATED_MIN' ? Math.max(verifiedUnits, proratedMin) : verifiedUnits;
    let proposedRentalLkr = r2(proposedBillableUnits * hireRateInfo.unit_rate);

    if (isGalagedaraMonth) {
      action = 'GALAGEDARA_PROTECTED';
      locked = true;
      lockReason = 'Galagedara site bill (May onwards) — protected read-only';
      proposedBillableUnits = r1(mBills.reduce((a, b) => a + num(b.billable_units), 0)) || verifiedUnits;
      proposedRentalLkr = r2(confirmedLkr + draftLkr);
    } else if (confirmedBills.length > 0) {
      action = 'ALREADY_FINAL';
      locked = true;
      lockReason = `Confirmed ${confirmedBills[0].status} bill already exists`;
      proposedBillableUnits = r1(confirmedBills.reduce((a, b) => a + num(b.billable_units), 0));
      proposedRentalLkr = confirmedLkr;
    } else if (fuelLitres <= 0 && rcUnits <= 0 && draftBills.length > 0) {
      action = 'VOID_GHOST_DRAFT';
      billMode = 'VOID_ZERO_FUEL';
      proposedBillableUnits = 0;
      proposedRentalLkr = 0;
    } else if (draftBills.length > 0) {
      action = 'REPLACE_DRAFT';
    }

    months.push({
      month: m,
      ym,
      label: MONTH_NAMES[m - 1],
      project_id: siteInfo.id,
      project_name: siteInfo.name,
      project_code: siteInfo.code,
      fuel_litres: fuelLitres,
      fuel_cost_lkr: fuelCost,
      verified_units: verifiedUnits,
      unit_source: unitSource,
      breakdown_days: bdDays,
      days_in_month: dim,
      prorated_min_units: proratedMin,
      is_low_activity: isLowActivity,
      bill_mode: billMode,
      rate_tier: hireRateInfo.basis,
      unit_rate: hireRateInfo.unit_rate,
      proposed_billable_units: proposedBillableUnits,
      proposed_rental_lkr: proposedRentalLkr,
      old_draft_lkr: draftLkr,
      old_draft_ids: draftBills.map((b) => b.id),
      confirmed_lkr: confirmedLkr,
      action,
      locked,
      lock_reason: lockReason,
    });
  }

  const actionableMonths = months.filter((m) => !m.locked);
  const sum = (arr, fn) => r2(arr.reduce((a, x) => a + fn(x), 0));

  return {
    year,
    asset: {
      id: Number(asset.id),
      code: asset.code,
      registration: asset.registration,
      ec_code: asset.ec_code,
      category: asset.category || rateRow?.category_name || asset.type || 'Fleet Asset',
      project_name: asset.project_name || 'Central Workshop',
    },
    rate_card: {
      has_rate_card: Boolean(rateRow && hireRateInfo.unit_rate > 0),
      unit_basis: unitBasis,
      unit_label: unitBasis === 'KM' ? 'KM' : 'Hrs',
      hire_rate: hireRateInfo.unit_rate,
      rate_tier: hireRateInfo.basis,
      tiers: hireRateInfo.tiers,
      base_monthly_min: baseMonthlyMin,
      fuel_norm: fuelNorm,
    },
    summary: {
      total_months: months.length,
      actionable_months: actionableMonths.length,
      protected_months: months.filter((m) => m.action === 'GALAGEDARA_PROTECTED').length,
      final_months: months.filter((m) => m.action === 'ALREADY_FINAL').length,
      total_fuel_litres: r1(months.reduce((a, m) => a + m.fuel_litres, 0)),
      total_verified_units: r1(months.reduce((a, m) => a + m.verified_units, 0)),
      old_draft_total_lkr: sum(months, (m) => m.old_draft_lkr),
      confirmed_total_lkr: sum(months, (m) => m.confirmed_lkr),
      proposed_actionable_lkr: sum(actionableMonths, (m) => m.proposed_rental_lkr),
      savings_vs_bad_drafts_lkr: r2(sum(actionableMonths, (m) => m.old_draft_lkr) - sum(actionableMonths, (m) => m.proposed_rental_lkr)),
    },
    months,
    projects,
  };
}

async function listRebuilderVehiclesPg(user, query = {}) {
  const core = coreDb();
  const year = /^\d{4}$/.test(String(query.year || '')) ? Number(query.year) : Number(todaySlst().slice(0, 4));
  const yearStr = String(year);
  const projectId = query.project_id ? Number(query.project_id) : null;
  const statusFilter = String(query.status || 'needs_review').toLowerCase();
  const q = String(query.q || '').trim().toLowerCase();

  const projClause = projectId ? ' AND COALESCE(a.current_project_id, a.project_id, a.home_project_id) = ?' : '';
  const projArgs = projectId ? [projectId] : [];

  const rows = await safeAll(
    core,
    `WITH f AS (
       SELECT asset_id,
              COUNT(DISTINCT LEFT(CAST(issue_date AS TEXT), 7))::int AS fuel_months,
              ROUND(COALESCE(SUM(litres), 0)::numeric, 1)::double precision AS fuel_litres,
              ROUND(COALESCE(SUM(COALESCE(total_cost_cents, cost_cents, 0)) / 100.0, 0)::numeric, 2)::double precision AS fuel_cost
         FROM core.fuel_issues
        WHERE LEFT(CAST(issue_date AS TEXT), 4) = ? AND asset_id IS NOT NULL
          AND NOT COALESCE(is_voided, FALSE) AND NOT COALESCE(voided, FALSE)
        GROUP BY asset_id
     ),
     b AS (
       SELECT asset_id,
              COUNT(*) FILTER (WHERE UPPER(COALESCE(status, '')) IN ('FINAL', 'ISSUED', 'PAID', 'APPROVED'))::int AS final_cnt,
              COUNT(*) FILTER (WHERE UPPER(COALESCE(status, '')) = 'DRAFT' AND NOT (COALESCE(project_id, 0) IN (12, 38) OR LOWER(COALESCE(project_name, '')) ~ '(galagedara|cep-03\\s*f|cep-03\\s*2f)'))::int AS bad_draft_cnt,
              COUNT(*) FILTER (WHERE COALESCE(project_id, 0) IN (12, 38) OR LOWER(COALESCE(project_name, '')) ~ '(galagedara|cep-03\\s*f|cep-03\\s*2f)')::int AS galagedara_cnt,
              ROUND(COALESCE(SUM(CASE WHEN UPPER(COALESCE(status, '')) IN ('FINAL', 'ISSUED', 'PAID', 'APPROVED') THEN COALESCE(rental_amount_cents, grand_total_cents, 0) / 100.0 ELSE 0 END), 0)::numeric, 2)::double precision AS final_lkr,
              ROUND(COALESCE(SUM(CASE WHEN UPPER(COALESCE(status, '')) = 'DRAFT' AND NOT (COALESCE(project_id, 0) IN (12, 38) OR LOWER(COALESCE(project_name, '')) ~ '(galagedara|cep-03\\s*f|cep-03\\s*2f)') THEN COALESCE(rental_amount_cents, grand_total_cents, 0) / 100.0 ELSE 0 END), 0)::numeric, 2)::double precision AS bad_draft_lkr
         FROM core.fleet_bills
        WHERE year = ? AND asset_id IS NOT NULL AND UPPER(COALESCE(status, '')) NOT IN ('VOID', 'VOIDED', 'CANCELLED')
        GROUP BY asset_id
     )
     SELECT a.id AS asset_id, a.code, a.registration, a.ec_code,
            COALESCE(r.category_name, a.category, a.type, 'Fleet Asset') AS category,
            COALESCE(a.current_project_id, a.project_id, a.home_project_id) AS project_id,
            COALESCE(p.name, 'Central Workshop') AS project_name,
            f.fuel_months, f.fuel_litres, f.fuel_cost,
            COALESCE(b.final_cnt, 0) AS final_cnt,
            COALESCE(b.bad_draft_cnt, 0) AS bad_draft_cnt,
            COALESCE(b.galagedara_cnt, 0) AS galagedara_cnt,
            COALESCE(b.final_lkr, 0) AS final_lkr,
            COALESCE(b.bad_draft_lkr, 0) AS bad_draft_lkr,
            r.fuel_cons_econ, r.fuel_cons_typ, r.fuel_cons_heavy, r.fuel_cons_basis, r.rate_basis,
            r.hr_dry_cents, r.hr_wet_cents, r.hr_fw_cents, r.km_dry_cents, r.km_wet_cents, r.km_fw_cents,
            r.dy_dry_cents, r.dy_wet_cents, r.dy_fw_cents, r.rate_cents, r.default_basis
       FROM f
       JOIN core.assets a ON a.id = f.asset_id
       LEFT JOIN core.projects p ON p.id = COALESCE(a.current_project_id, a.project_id, a.home_project_id)
       LEFT JOIN b ON b.asset_id = f.asset_id
       LEFT JOIN core.fleet_rental_rates r ON r.asset_id = f.asset_id
      WHERE 1=1${projClause}
      ORDER BY COALESCE(b.bad_draft_lkr, 0) DESC, f.fuel_litres DESC`,
    [yearStr, year, ...projArgs]
  );

  const allItems = [];
  for (const r of rows) {
    const unitBasis = resolveUnitBasis(r, r, null);
    const norm = resolveFuelNorm(r, null, unitBasis);
    const rate = resolveHireRate(r, unitBasis, 0, 'WET');
    const fUnits = fuelDerivedUnits(r.fuel_litres, norm, unitBasis);
    const estEarned = r2(fUnits.typ * rate.unit_rate);
    const isGalagedaraOnly = isGalagedaraProtected(r.project_id, r.project_name) && num(r.bad_draft_cnt) === 0;
    const hasRate = rate.unit_rate > 0;

    let queueStatus = 'NEEDS_REVIEW';
    if (isGalagedaraOnly) queueStatus = 'GALAGEDARA_PROTECTED';
    else if (!hasRate) queueStatus = 'MISSING_RATE_CARD';
    else if (num(r.bad_draft_cnt) > 0) queueStatus = 'HAS_WRONG_DRAFTS';
    else if (num(r.final_cnt) >= num(r.fuel_months)) queueStatus = 'APPROVED';

    allItems.push({
      asset_id: Number(r.asset_id),
      code: r.code,
      registration: r.registration,
      ec_code: r.ec_code,
      category: r.category,
      project_id: r.project_id ? Number(r.project_id) : null,
      project_name: r.project_name,
      unit_basis: unitBasis,
      unit_label: unitBasis === 'KM' ? 'KM' : 'Hrs',
      hire_rate_wet: rate.unit_rate,
      has_rate_card: hasRate,
      fuel_months: r.fuel_months,
      fuel_litres: r1(r.fuel_litres),
      est_working_units: fUnits.typ,
      est_proposed_lkr: estEarned,
      final_cnt: r.final_cnt,
      final_lkr: r2(r.final_lkr),
      bad_draft_cnt: r.bad_draft_cnt,
      bad_draft_lkr: r2(r.bad_draft_lkr),
      galagedara_cnt: r.galagedara_cnt,
      queue_status: queueStatus,
    });
  }

  const counts = {
    total_fuel_vehicles: allItems.length,
    needs_review: allItems.filter((x) => x.queue_status === 'NEEDS_REVIEW' || x.queue_status === 'HAS_WRONG_DRAFTS').length,
    has_wrong_drafts: allItems.filter((x) => x.queue_status === 'HAS_WRONG_DRAFTS').length,
    missing_rate_card: allItems.filter((x) => x.queue_status === 'MISSING_RATE_CARD').length,
    approved: allItems.filter((x) => x.queue_status === 'APPROVED').length,
    galagedara_protected: allItems.filter((x) => x.queue_status === 'GALAGEDARA_PROTECTED').length,
    total_bad_drafts_lkr: r2(allItems.reduce((s, x) => s + x.bad_draft_lkr, 0)),
    total_est_proposed_lkr: r2(allItems.filter((x) => x.queue_status !== 'GALAGEDARA_PROTECTED' && x.queue_status !== 'APPROVED').reduce((s, x) => s + x.est_proposed_lkr, 0)),
  };

  let filtered = allItems;
  if (statusFilter === 'needs_review') {
    filtered = allItems.filter((x) => x.queue_status === 'NEEDS_REVIEW' || x.queue_status === 'HAS_WRONG_DRAFTS');
  } else if (statusFilter === 'has_wrong_drafts') {
    filtered = allItems.filter((x) => x.queue_status === 'HAS_WRONG_DRAFTS');
  } else if (statusFilter === 'missing_rate_card') {
    filtered = allItems.filter((x) => x.queue_status === 'MISSING_RATE_CARD');
  } else if (statusFilter === 'approved') {
    filtered = allItems.filter((x) => x.queue_status === 'APPROVED');
  } else if (statusFilter === 'galagedara_protected') {
    filtered = allItems.filter((x) => x.queue_status === 'GALAGEDARA_PROTECTED');
  }
  if (q) {
    filtered = filtered.filter((x) => `${x.code || ''} ${x.registration || ''} ${x.category || ''} ${x.project_name || ''}`.toLowerCase().includes(q));
  }

  return { year, counts, items: filtered };
}

async function approveVehicleBillsPg(user, assetIdRaw, body = {}) {
  const core = coreDb();
  const assetId = Number(assetIdRaw);
  if (!assetId) throw Object.assign(new Error('asset_id is required'), { status: 400 });
  const year = /^\d{4}$/.test(String(body.year || '')) ? Number(body.year) : Number(todaySlst().slice(0, 4));
  const monthsInput = Array.isArray(body.months) ? body.months : [];
  if (!monthsInput.length) throw Object.assign(new Error('No months provided to approve'), { status: 400 });

  const asset = await safeGet(core, 'SELECT id, code, registration, ec_code FROM core.assets WHERE id = ?', [assetId]);
  if (!asset) throw Object.assign(new Error('Asset not found'), { status: 404 });

  const projectRows = await safeAll(core, 'SELECT id, code, name FROM core.projects');
  const projMap = new Map(projectRows.map((p) => [Number(p.id), p]));

  let createdCount = 0;
  let voidedDraftCount = 0;
  let skippedProtected = 0;
  const posted = [];
  const issuedDateSlst = todaySlst();
  const orderedMonths = [...monthsInput].sort((a, b) => Number(a?.month || 0) - Number(b?.month || 0));

  await core.withTransaction(async (tx) => {
    for (const m of orderedMonths) {
      const mo = Number(m.month);
      if (!(mo >= 1 && mo <= 12)) continue;
      if (m.skip) continue;

      const { ym, start, end } = monthBounds(year, mo);
      const proj = m.project_id ? projMap.get(Number(m.project_id)) : null;
      const projId = proj ? Number(proj.id) : (m.project_id ? Number(m.project_id) : null);
      const projName = proj ? proj.name : (m.project_name || 'Central Workshop');
      const projCode = proj ? proj.code : (m.project_code || '');

      await tx.get(
        'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))',
        ['fleet_bill_asset_period', `${assetId}:${ym}`]
      );

      // HARD GUARD 0: Enforce fleet_billing_period_locks
      const periodLock = await tx.get(
        'SELECT * FROM core.fleet_billing_period_locks WHERE period_key = ? AND project_id IN (0, ?) ORDER BY project_id ASC LIMIT 1',
        [ym, Number(projId || 0)]
      );
      if (periodLock) {
        const err = new Error(`Billing period ${ym} is locked${periodLock.reason ? `: ${periodLock.reason}` : ''}`);
        err.status = 409;
        err.data = { code: 'PERIOD_LOCKED', periodLocked: true, lock: periodLock };
        throw err;
      }

      // HARD GUARD 1: Lock active bills FOR UPDATE; never touch Galagedara months or bills
      const existing = await tx.all(
        `SELECT id, status, project_id, project_name
           FROM core.fleet_bills
          WHERE asset_id = ? AND year = ? AND month = ?
            AND UPPER(COALESCE(status, '')) NOT IN ('VOID', 'VOIDED', 'CANCELLED')
          ORDER BY id ASC
          FOR UPDATE`,
        [assetId, year, mo]
      );
      if (existing.some((b) => isGalagedaraProtected(b.project_id, b.project_name)) || (mo >= 5 && isGalagedaraProtected(projId, projName))) {
        skippedProtected++;
        continue;
      }
      // HARD GUARD 2: Never overwrite already-confirmed FINAL/ISSUED/PAID bills
      if (existing.some((b) => isConfirmedBillStatus(b.status))) {
        skippedProtected++;
        continue;
      }

      // Void any non-Galagedara DRAFT bills for this month
      for (const b of existing) {
        if (String(b.status || '').toUpperCase() === 'DRAFT' && !isGalagedaraProtected(b.project_id, b.project_name)) {
          await tx.run(
            `UPDATE core.fleet_bills
                SET status = 'VOID',
                    notes = COALESCE(notes || ' | ', '') || 'Voided & replaced by approved Galagedara-formula bill',
                    updated_at = NOW()
              WHERE id = ?`,
            [b.id]
          );
          voidedDraftCount++;
        }
      }

      if (m.action === 'VOID_GHOST_DRAFT') {
        posted.push({ month: mo, action: 'VOIDED_GHOST_DRAFT', rental_lkr: 0 });
        continue;
      }

      const billableUnits = r1(num(m.proposed_billable_units ?? m.billable_units));
      const actualUnits = r1(num(m.verified_units ?? m.actual_units ?? billableUnits));
      const unitRate = r2(num(m.unit_rate));
      if (!(billableUnits > 0) || !(unitRate > 0)) continue;

      const rentalCents = Math.round(billableUnits * unitRate * 100);
      const rateCents = Math.round(unitRate * 100);
      const fuelLitres = r1(num(m.fuel_litres));
      const fuelCostCents = Math.round(num(m.fuel_cost_lkr) * 100);
      const bdDays = Math.max(0, Math.round(num(m.breakdown_days)));
      const minUnits = m.bill_mode === 'PRORATED_MIN' ? r1(num(m.prorated_min_units)) : 0;
      const id = crypto.randomUUID();
      const invNo = `INV-${year}${String(mo).padStart(2, '0')}-A${assetId}`;
      const billingMode = String(m.rate_tier || 'WET').toUpperCase();
      const rateBasis = String(m.unit_basis || 'HRS').toUpperCase() === 'KM' ? 'KM' : 'HOURLY';

      await tx.run(
        `INSERT INTO core.fleet_bills
           (id, invoice_number, year, month, period_key, period_start, period_end,
            asset_id, asset_code, asset_reg_no, asset_label,
            project_id, project_name, project_code,
            billing_mode, rate_basis, rate_cents,
            actual_units, minimum_units, billable_units,
            rental_amount_cents, fuel_litres, fuel_cost_cents,
            breakdown_days, breakdown_deduct_cents,
            subtotal_cents, sscl_rate, sscl_cents, vat_rate, vat_cents, grand_total_cents,
            status, issued_date, notes, derived_from_fuel, generated_by, approved_by, approved_at,
            created_at, updated_at, project_id_source)
         VALUES (?, ?, ?, ?, ?, ?, ?,
                 ?, ?, ?, ?,
                 ?, ?, ?,
                 ?, ?, ?,
                 ?, ?, ?,
                 ?, ?, ?,
                 ?, 0,
                 ?, 0, 0, 0, 0, ?,
                 'FINAL', ?::date, ?, 1, ?, ?, NOW(),
                 NOW(), NOW(), 'rebuilder')`,
        [
          id, invNo, year, mo, ym, start, end,
          assetId, asset.code, asset.registration || null, `${asset.code}${asset.registration ? ' · ' + asset.registration : ''}`,
          projId, projName, projCode,
          billingMode, rateBasis, rateCents,
          actualUnits, minUnits, billableUnits,
          rentalCents, fuelLitres, fuelCostCents,
          bdDays,
          rentalCents, rentalCents,
          issuedDateSlst,
          `Approved via Smart Bill Rebuilder (${m.bill_mode || 'ACTUAL_ONLY'}, source: ${m.unit_source || 'fuel_derived'})`,
          user ? Number(user.id) : null, user ? Number(user.id) : null,
        ]
      );
      createdCount++;
      posted.push({ month: mo, invoice_number: invNo, billable_units: billableUnits, rental_lkr: r2(rentalCents / 100) });
    }
  });

  return {
    ok: true,
    asset_id: assetId,
    year,
    created_count: createdCount,
    voided_draft_count: voidedDraftCount,
    skipped_protected: skippedProtected,
    posted,
  };
}

function exportProposalsXlsxSheets(list) {
  return [
    {
      name: `Bill Rebuilder Queue ${list.year}`,
      columns: [
        { header: 'Asset Code', key: 'code', width: 14 },
        { header: 'Registration', key: 'registration', width: 14 },
        { header: 'Category', key: 'category', width: 18 },
        { header: 'Site / Project', key: 'project_name', width: 22 },
        { header: 'Queue Status', key: 'queue_status', width: 22 },
        { header: 'Fuel Months', key: 'fuel_months', width: 12 },
        { header: 'Fuel (L)', key: 'fuel_litres', width: 12 },
        { header: 'Est. Working Units', key: 'est_working_units', width: 16 },
        { header: 'Unit', key: 'unit_label', width: 8 },
        { header: 'Wet Rate (LKR)', key: 'hire_rate_wet', width: 14 },
        { header: 'Est. Proposed (LKR)', key: 'est_proposed_lkr', width: 18 },
        { header: 'Old Bad Drafts (LKR)', key: 'bad_draft_lkr', width: 18 },
        { header: 'Confirmed Final (LKR)', key: 'final_lkr', width: 18 },
      ],
      rows: list.items || [],
    },
  ];
}

module.exports = {
  isGalagedaraProtected,
  computeBreakdownDaysInMonth,
  listRebuilderVehiclesPg,
  getVehicleBillProposalPg,
  approveVehicleBillsPg,
  exportProposalsXlsxSheets,
};
