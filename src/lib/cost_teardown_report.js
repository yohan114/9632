'use strict';

/**
 * Stage 3 v2 — Cost Teardown Final Report Engine (Manual & Year-End)
 *
 * Strictly enforces the company's canonical financial rules:
 *   1. Fuel Cost is tracked/billed separately — NEVER added to Maintenance Cost and NEVER
 *      deducted from Hiring Revenue.
 *   2. Total Maintenance Cost = General Repair + Hose Repair + Other Maintenance Costs.
 *      Net Profit / Loss (Excl. Fuel) = Hiring Revenue − Total Maintenance Cost.
 *   3. Idle / Non-Hiring Vehicle Visibility:
 *      - Separates Active Earning Vehicles (Rev > 0) vs Idle/Non-Hiring Cost-Drain Vehicles (Rev == 0, Maint > 0),
 *        flagging Working-Unbilled (missed-billing candidates) vs Truly Idle vs Internal Support.
 *      - Exposes Active Fleet Net Profit, Idle/Non-Hiring Repair Drain, Unallocated Maint,
 *        Overall Net Result (Excl. Fuel), and Separate Fuel Cost Total.
 *   4. Four Required Report Sections (both Print/PDF and Multi-Sheet Excel `.xlsx`):
 *      - Section 1: Executive Summary (Active Net, Idle Drain, Overall Net Excl. Fuel,
 *                   Separate Fuel Total, Prior-Period YoY, and 12-Month Jan-Dec Table)
 *      - Section 2: Section-wise Summary
 *      - Section 3: Vehicle-wise Summary (3A Active Earning | 3B Idle/Non-Hiring Cost Drain | 3C Fuel-Only & Unallocated)
 *      - Section 4: Vehicle-wise Detailed Breakdown (General, Hose, Other Maint, Hiring Revenue,
 *                   Vehicle Net P/L Excl. Fuel, plus Separate Fuel Log section per vehicle)
 *
 * 100% CSP-compliant (zero inline event handlers, zero inline scripts, zero javascript: URLs).
 */

const ExcelJS = require('exceljs');
const { get } = require('../db');
const engine = require('./cost_teardown_engine');
const siteAttribution = require('./site_attribution');

const COMPANY_NAME = 'Edward & Christie (Pvt) Ltd';
const COMPANY_DIVISION = 'Fleet Operations & Workshop Costing Division';
const MONEY_FMT = '#,##0.00';
const PCT_FMT = '0.0%';
const LITRE_FMT = '#,##0.0';
const SIG_ROLES = [
  { role: 'Prepared By', title: '(Cost Officer)' },
  { role: 'Checked By', title: '(Mechanical Engineer)' },
  { role: 'Approved By', title: '(Senior Operation Manager)' },
];

const QUARTER_RANGES = {
  1: { fromSuffix: '01-01', toSuffix: '03-31', monthsLabel: 'Jan – Mar' },
  2: { fromSuffix: '04-01', toSuffix: '06-30', monthsLabel: 'Apr – Jun' },
  3: { fromSuffix: '07-01', toSuffix: '09-30', monthsLabel: 'Jul – Sep' },
  4: { fromSuffix: '10-01', toSuffix: '12-31', monthsLabel: 'Oct – Dec' },
};

const REV_BASIS_LABELS = {
  net_ex_tax: 'Net Hire Ex-Tax & Ex-Fuel (Rental − BD Deduct − Credit Notes)',
  subtotal_ex_tax: 'Subtotal Ex-Tax (Incl. Fuel Recharge)',
  gross_incl_tax: 'Gross Billed (Incl. SSCL + VAT)',
};

const HOSE_BASIS_LABELS = {
  effective: 'Finance-Verified + Pending Fallback',
  verified_only: 'Finance-Verified Only',
  billed: 'All Finalized Internal Billed',
  our_cost: 'All Finalized Shop Landed Cost',
};

const OP_STATUS_LABELS = {
  WORKING_BILLED: 'Active Earning',
  ACTIVE_EARNING: 'Active Earning',
  WORKING_UNBILLED: 'Working — Unbilled!',
  IDLE_COST_DRAIN: 'Idle Cost Drain',
  SUPPORT_WORKING: 'Support (Working)',
  HIRED_IN_WORKING: 'Hired-In (Working)',
  SITE_TRANSFER: 'Site Fuel Transfer',
  IDLE_YARD_FUEL: 'Fuel Only (Yard)',
  FUEL_ONLY: 'Fuel Only',
  ZERO_ACTIVITY: 'Zero Activity',
};

const ROLE_LABELS = {
  HIRING_FLEET: 'Hiring Fleet',
  SUPPORT_NON_HIRING: 'Support / Non-Hiring',
  SITE_TRANSFER: 'Site Transfer',
};

// ---------------------------------------------------------------------------
// Formatting & Math Helpers
// ---------------------------------------------------------------------------

function toCents(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

function fromCents(c) {
  return Math.round(Number(c) || 0) / 100;
}

function round2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function escHtml(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtMoney(v) {
  const n = Number(v) || 0;
  const neg = n < -0.004;
  const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return neg ? `−Rs ${abs}` : `Rs ${abs}`;
}

function fmtMoneyPlain(v) {
  const n = Number(v) || 0;
  const neg = n < -0.004;
  const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return neg ? `(${abs})` : abs;
}

function fmtNum(v, decimals = 1) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '0';
  return n.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

function fmtPct(v) {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  return `${Number(v).toFixed(1)}%`;
}

function fmtDeltaPct(v) {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  return `${n > 0 ? '+' : ''}${n.toFixed(1)}%`;
}

function sanitizeSlug(s) {
  return String(s || 'Report')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80) || 'Report';
}

function lookupWorkshopName(wsId) {
  if (!wsId) return 'All Workshops (Consolidated)';
  try {
    const row = get('SELECT name FROM workshops WHERE id = ?', Number(wsId));
    return row && row.name ? row.name : `Workshop #${wsId}`;
  } catch (_) {
    return `Workshop #${wsId}`;
  }
}

function lookupSectionName(sectionId) {
  if (!sectionId) return null;
  try {
    const row = get('SELECT code, name FROM fleet_sections WHERE id = ?', Number(sectionId));
    return row ? `${row.name} (${row.code})` : `Section #${sectionId}`;
  } catch (_) {
    return `Section #${sectionId}`;
  }
}

function lookupProjectName(projectId) {
  if (!projectId) return null;
  try {
    const row = get('SELECT name FROM projects WHERE id = ?', Number(projectId));
    return row && row.name ? row.name : `Project #${projectId}`;
  } catch (_) {
    return `Project #${projectId}`;
  }
}

// ---------------------------------------------------------------------------
// 1. Parse & Validate Final Report Query Options
// ---------------------------------------------------------------------------

function parseFinalReportOptions(query = {}, user = null, ws = null) {
  const q = query || {};
  const reportType = String(q.report_type || q.type || 'manual').toLowerCase() === 'year_end'
    ? 'year_end'
    : 'manual';

  const now = new Date();
  let year = q.year != null && q.year !== '' ? Number(q.year) : null;
  let month = q.month != null && q.month !== '' ? Number(q.month) : null;
  let quarter = q.quarter != null && q.quarter !== '' ? Number(q.quarter) : null;

  if (q.ym && /^\d{4}-\d{2}$/.test(String(q.ym).trim())) {
    const [yStr, mStr] = String(q.ym).trim().split('-');
    year = Number(yStr);
    month = Number(mStr);
  }

  let periodPreset;
  let mode;
  let from = q.from || q.fromDate || null;
  let to = q.to || q.toDate || null;
  let customLabel = null;

  if (reportType === 'year_end') {
    periodPreset = 'year';
    mode = 'year';
    if (!year) year = now.getFullYear();
    if (!Number.isInteger(year) || year < engine.MIN_VALID_YEAR || year > engine.MAX_VALID_YEAR) {
      const e = new Error(`year must be between ${engine.MIN_VALID_YEAR} and ${engine.MAX_VALID_YEAR}`);
      e.status = 400;
      throw e;
    }
    month = null;
    quarter = null;
    from = null;
    to = null;
  } else {
    periodPreset = String(
      q.period_preset ||
      q.mode ||
      (quarter ? 'quarter' : (from || to ? 'custom' : (month || q.ym ? 'month' : (year ? 'year' : 'month'))))
    ).toLowerCase();

    if (!['month', 'quarter', 'year', 'custom', 'lifetime'].includes(periodPreset)) {
      const e = new Error('period_preset must be one of: month, quarter, year, custom, lifetime');
      e.status = 400;
      throw e;
    }

    if (periodPreset === 'month') {
      mode = 'month';
      if (!year) year = now.getFullYear();
      if (!month) month = now.getMonth() + 1;
      if (!Number.isInteger(year) || year < engine.MIN_VALID_YEAR || year > engine.MAX_VALID_YEAR) {
        const e = new Error(`year must be between ${engine.MIN_VALID_YEAR} and ${engine.MAX_VALID_YEAR}`);
        e.status = 400;
        throw e;
      }
      if (!Number.isInteger(month) || month < 1 || month > 12) {
        const e = new Error('month must be between 1 and 12');
        e.status = 400;
        throw e;
      }
    } else if (periodPreset === 'quarter') {
      mode = 'custom';
      if (!year) year = now.getFullYear();
      if (!quarter) quarter = Math.floor(now.getMonth() / 3) + 1;
      if (!Number.isInteger(year) || year < engine.MIN_VALID_YEAR || year > engine.MAX_VALID_YEAR) {
        const e = new Error(`year must be between ${engine.MIN_VALID_YEAR} and ${engine.MAX_VALID_YEAR}`);
        e.status = 400;
        throw e;
      }
      if (!QUARTER_RANGES[quarter]) {
        const e = new Error('quarter must be between 1 and 4');
        e.status = 400;
        throw e;
      }
      const qr = QUARTER_RANGES[quarter];
      from = `${year}-${qr.fromSuffix}`;
      to = `${year}-${qr.toSuffix}`;
      customLabel = `Q${quarter} ${year} (${qr.monthsLabel} ${year})`;
    } else if (periodPreset === 'year') {
      mode = 'year';
      if (!year) year = now.getFullYear();
      if (!Number.isInteger(year) || year < engine.MIN_VALID_YEAR || year > engine.MAX_VALID_YEAR) {
        const e = new Error(`year must be between ${engine.MIN_VALID_YEAR} and ${engine.MAX_VALID_YEAR}`);
        e.status = 400;
        throw e;
      }
      month = null;
    } else if (periodPreset === 'lifetime') {
      mode = 'lifetime';
    } else {
      mode = 'custom';
      const fStr = String(from || '').trim();
      const tStr = String(to || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(fStr) || !/^\d{4}-\d{2}-\d{2}$/.test(tStr)) {
        const e = new Error('custom period requires valid from and to dates (YYYY-MM-DD)');
        e.status = 400;
        throw e;
      }
      from = fStr;
      to = tStr;
    }
  }

  const groupBy = String(q.group_by || q.groupBy || 'section').toLowerCase() === 'project' ? 'project' : 'section';
  const sectionId = q.section_id != null && q.section_id !== '' ? Number(q.section_id) : null;
  const projectFilter = siteAttribution.parseStrictProjectFilter(q);
  const rawProjectParam = q.project_id ?? q.projectId ?? q.site_id ?? q.siteId ?? null;
  const fleetRoleRaw = String(q.fleet_role || '').trim().toUpperCase();
  const fleetRole = engine.VALID_ROLES.includes(fleetRoleRaw) ? fleetRoleRaw : null;

  const assetIdsRaw = q.asset_ids || q.assetIds || q.asset_id || null;
  const assetIds = assetIdsRaw
    ? (Array.isArray(assetIdsRaw) ? assetIdsRaw : String(assetIdsRaw).split(','))
        .map((x) => Number(String(x).trim()))
        .filter((n) => Number.isInteger(n) && n > 0)
    : [];

  const hideZeroActivity = q.hide_zero_activity !== undefined
    ? (q.hide_zero_activity !== '0' && q.hide_zero_activity !== 'false')
    : (q.active_only !== '0' && q.active_only !== 'false');

  const includePartC = q.include_part_c !== '0' && q.include_part_c !== 'false';
  const fuelDetailMode = String(q.fuel_detail_mode || 'itemized').toLowerCase() === 'monthly_rollup'
    ? 'monthly_rollup'
    : 'itemized';

  const includeDraftBills = q.include_draft_bills !== '0' && q.include_draft_bills !== 'false';
  const revenueBasis = ['net_ex_tax', 'subtotal_ex_tax', 'gross_incl_tax'].includes(q.revenue_basis)
    ? q.revenue_basis
    : 'net_ex_tax';
  const hoseBasis = ['effective', 'verified_only', 'billed', 'our_cost'].includes(q.hose_basis)
    ? q.hose_basis
    : 'effective';
  const pendingHoseBasis = q.pending_hose_basis === 'our_cost' ? 'our_cost' : 'billed';
  const includeServices = q.include_services !== '0' && q.include_services !== 'false';
  const includeTyreBattery = q.include_tyre_battery !== '0' && q.include_tyre_battery !== 'false';
  const includeDriverWages = q.include_driver_wages === '1' || q.include_driver_wages === 'true';
  const workingFuelLitres = q.working_fuel_litres != null && q.working_fuel_litres !== '' && Number.isFinite(Number(q.working_fuel_litres))
    ? Math.max(0, Number(q.working_fuel_litres))
    : engine.DEFAULT_WORKING_FUEL_LITRES;
  const workingFuelSlips = q.working_fuel_slips != null && q.working_fuel_slips !== '' && Number.isFinite(Number(q.working_fuel_slips))
    ? Math.max(1, Number(q.working_fuel_slips))
    : engine.DEFAULT_WORKING_FUEL_SLIPS;

  return {
    report_type: reportType,
    period_preset: periodPreset,
    mode,
    year,
    month,
    quarter,
    from,
    to,
    custom_label: customLabel,
    group_by: groupBy,
    section_id: Number.isInteger(sectionId) && sectionId > 0 ? sectionId : null,
    project_id: projectFilter.invalid ? null : (projectFilter.specified ? projectFilter.projectId : null),
    raw_project_param: projectFilter.specified ? rawProjectParam : null,
    invalid_project_filter: Boolean(projectFilter.invalid),
    fleet_role: fleetRole,
    asset_ids: assetIds.length ? [...new Set(assetIds)] : null,
    search: q.search ? String(q.search).trim() : '',
    hide_zero_activity: hideZeroActivity,
    active_only: hideZeroActivity,
    include_part_c: includePartC,
    fuel_detail_mode: fuelDetailMode,
    include_draft_bills: includeDraftBills,
    revenue_basis: revenueBasis,
    hose_basis: hoseBasis,
    pending_hose_basis: pendingHoseBasis,
    include_services: includeServices,
    include_tyre_battery: includeTyreBattery,
    include_driver_wages: includeDriverWages,
    working_fuel_litres: workingFuelLitres,
    working_fuel_slips: workingFuelSlips,
    ws: ws || null,
    generated_by: (user && (user.full_name || user.username)) || 'System',
    generated_by_id: (user && user.id) || null,
  };
}

// ---------------------------------------------------------------------------
// 2. Detail Normalization Helpers (Strictly Separated into 3 Maintenance Pillars + Separate Fuel)
// ---------------------------------------------------------------------------

function pushAssetMap(map, aid, allowedAssetIds, includeUnallocated, row) {
  const key = aid != null && Number.isFinite(Number(aid)) ? Number(aid) : 'UNALLOCATED';
  if (key === 'UNALLOCATED') {
    if (!includeUnallocated) return;
  } else if (!allowedAssetIds.has(key)) {
    return;
  }
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(row);
}

function sortDateRef(map) {
  for (const list of map.values()) {
    list.sort((a, b) =>
      String(a.date || a.month || '').localeCompare(String(b.date || b.month || '')) ||
      String(a.ref || a.invoice_no || '').localeCompare(String(b.ref || b.invoice_no || ''))
    );
  }
}

/**
 * Splits general repair, dedicated service records, and other maintenance records cleanly so:
 *   SUM(generalByAsset) === totals.cents.general_repair
 *   SUM(serviceByAsset) === totals.cents.service_cost
 *   SUM(otherByAsset)   === totals.cents.other_maintenance
 * with ZERO double-counting across Job Cards and Service Records.
 */
function normalizeMaintenanceDetails(rawDetails, allowedAssetIds, includeUnallocated) {
  const generalByAsset = new Map();
  const serviceByAsset = new Map();
  const otherByAsset = new Map();

  // 1. Workshop Job Cards -> General Pillar (Labour + Parts + Oil) & Other Pillar (General + External + Other)
  for (const j of rawDetails.job_cards || []) {
    const labC = toCents(j.labour_cost);
    const partsC = toCents(j.material_cost);
    const oilC = toCents(j.oil_cost);
    const genPillarC = labC + partsC + oilC;

    const jGenC = toCents(j.general_cost);
    const jExtC = toCents(j.external_cost);
    const jOthC = toCents(j.other_cost);
    const othPillarC = jGenC + jExtC + jOthC;

    if (genPillarC !== 0 || othPillarC === 0) {
      pushAssetMap(generalByAsset, j.asset_id, allowedAssetIds, includeUnallocated, {
        date: j.date,
        source: 'Job Card',
        ref: j.job_no || `JC-${j.id}`,
        project_id: j.project_id || null,
        project_name: j.project_name || null,
        category: `${j.type || 'repair'} / ${j.status || ''}`.trim(),
        description: j.description || (j.workshop_name ? `Workshop Job (${j.workshop_name})` : 'Workshop Job Card'),
        qty: 1,
        labour_cost: fromCents(labC),
        parts_cost: fromCents(partsC),
        oil_cost: fromCents(oilC),
        total_cost: fromCents(genPillarC),
        total_cents: genPillarC,
      });
    }

    if (othPillarC !== 0) {
      const subLabels = [
        jExtC ? `Ext ${fmtMoneyPlain(fromCents(jExtC))}` : null,
        jGenC ? `Gen ${fmtMoneyPlain(fromCents(jGenC))}` : null,
        jOthC ? `Other ${fmtMoneyPlain(fromCents(jOthC))}` : null,
      ].filter(Boolean).join(', ');
      pushAssetMap(otherByAsset, j.asset_id, allowedAssetIds, includeUnallocated, {
        date: j.date,
        source: 'Job Ext / Other',
        ref: j.job_no || `JC-${j.id}`,
        project_id: j.project_id || null,
        project_name: j.project_name || null,
        category: jExtC > 0 ? 'External Repair' : 'Job General/Other',
        description: `${j.description || 'Workshop Job'}${subLabels ? ` (${subLabels})` : ''}`,
        qty: 1,
        unit_cost: fromCents(othPillarC),
        total_cost: fromCents(othPillarC),
        total_cents: othPillarC,
      });
    }
  }

  // 2. Direct Non-Job Store Issues -> General Pillar
  for (const di of rawDetails.direct_issues || []) {
    const c = toCents(di.total_cost);
    pushAssetMap(generalByAsset, di.asset_id, allowedAssetIds, includeUnallocated, {
      date: di.date,
      source: 'Direct Store Issue',
      ref: di.min_no || `ISS-${di.id}`,
      project_id: di.project_id || null,
      project_name: di.project_name || null,
      category: di.category || 'Spares',
      description: di.description || 'Direct Store Issue',
      qty: round2(di.qty),
      labour_cost: 0,
      parts_cost: fromCents(c),
      oil_cost: 0,
      total_cost: fromCents(c),
      total_cents: c,
    });
  }

  // 3. Direct Non-Job Oil Issues -> General Pillar
  for (const o of rawDetails.direct_oil || []) {
    const c = toCents(o.total_cost);
    pushAssetMap(generalByAsset, o.asset_id, allowedAssetIds, includeUnallocated, {
      date: o.date,
      source: 'Direct Oil Issue',
      ref: `OIL-${o.id}`,
      project_id: o.project_id || null,
      project_name: o.project_name || null,
      category: 'Lubricant',
      description: `${o.product_name || 'Lubricant'}${o.unit ? ` (${o.unit})` : ''}`,
      qty: round2(o.qty),
      labour_cost: 0,
      parts_cost: 0,
      oil_cost: fromCents(c),
      total_cost: fromCents(c),
      total_cents: c,
    });
  }

  // 4. Preventive & Scheduled Vehicle Services (Dedicated Pillar 3 — incl. standalone Service Job Cards)
  for (const sv of rawDetails.service_jobs || []) {
    const c = toCents(sv.total_cost);
    const isExt = String(sv.performed_by_type || '').toUpperCase() === 'EXTERNAL_VENDOR';
    const meterText = sv.meter_reading != null ? `${fmtNum(sv.meter_reading, 0)} ${sv.meter_unit || 'KM'}` : '';
    const nextParts = [
      sv.next_service_meter != null ? `Next ${fmtNum(sv.next_service_meter, 0)} ${sv.meter_unit || 'KM'}` : null,
      sv.next_service_date ? `Due ${sv.next_service_date}` : null,
    ].filter(Boolean).join(' · ');
    pushAssetMap(serviceByAsset, sv.asset_id, allowedAssetIds, includeUnallocated, {
      id: sv.id,
      is_job_card: Boolean(sv.is_job_card),
      date: sv.date,
      month: sv.month || String(sv.date || '').slice(0, 7),
      source: sv.source || (isExt ? 'External Vendor Service' : 'Workshop Service Record'),
      ref: sv.job_no || `SVC-${sv.id}`,
      invoice_no: sv.invoice_no || null,
      project_id: sv.project_id || null,
      project_name: sv.project_name || sv.site_location || null,
      service_type: sv.service_type || 'Preventive Service',
      performed_by_type: isExt ? 'EXTERNAL_VENDOR' : 'INTERNAL_WORKSHOP',
      performed_by_label: sv.is_job_card
        ? 'Service Job Card'
        : (isExt ? `External${sv.vendor_name ? ` (${sv.vendor_name})` : ''}` : `Internal${sv.site_location ? ` @ ${sv.site_location}` : ''}`),
      vendor_name: sv.vendor_name || null,
      site_location: sv.site_location || null,
      meter_reading: sv.meter_reading != null ? Number(sv.meter_reading) : null,
      meter_unit: sv.meter_unit || 'KM',
      meter_display: [meterText, nextParts].filter(Boolean).join(' / ') || '—',
      notes: sv.notes || null,
      oils_cost: round2(sv.oils_cost || 0),
      filters_cost: round2(sv.filters_cost || 0),
      service_parts_cost: round2(sv.service_parts_cost || 0),
      labour_sundry_cost: round2(sv.labour_sundry_cost || 0),
      external_service_charge: round2(sv.external_service_charge || 0),
      fallback_cost: round2(sv.fallback_cost || 0),
      total_cost: fromCents(c),
      total_cents: c,
    });
  }

  // 5. Tyre & Battery Issues -> Other Maintenance Pillar
  for (const tb of rawDetails.tyre_battery || []) {
    const c = toCents(tb.total_cost);
    const label = String(tb.kind || 'tyre').toUpperCase() === 'BATTERY' ? 'Battery Issue' : 'Tyre Issue';
    const descParts = [tb.category || label, tb.serial_no ? `SN: ${tb.serial_no}` : null].filter(Boolean);
    pushAssetMap(otherByAsset, tb.asset_id, allowedAssetIds, includeUnallocated, {
      date: tb.date,
      source: label,
      ref: tb.min_no || `TB-${tb.id}`,
      project_id: tb.project_id || null,
      project_name: tb.project_name || null,
      category: tb.kind || 'tyre',
      description: descParts.join(' · '),
      qty: round2(tb.qty),
      unit_cost: tb.unit_price != null ? round2(tb.unit_price) : 0,
      total_cost: fromCents(c),
      total_cents: c,
    });
  }

  // 6. Direct General Items -> Other Maintenance Pillar
  for (const g of rawDetails.direct_general || []) {
    const c = toCents(g.total_cost);
    pushAssetMap(otherByAsset, g.asset_id, allowedAssetIds, includeUnallocated, {
      date: g.date,
      source: 'Direct General Item',
      ref: g.ref || `GEN-${g.id}`,
      project_id: g.project_id || null,
      project_name: g.project_name || null,
      category: 'General Consumable',
      description: `${g.item_name || 'General Item'}${g.unit ? ` (${g.unit})` : ''}`,
      qty: round2(g.qty),
      unit_cost: g.unit_price != null ? round2(g.unit_price) : 0,
      total_cost: fromCents(c),
      total_cents: c,
    });
  }

  // 7. Unposted CCOM Outsourcing -> Other Maintenance Pillar
  for (const oc of rawDetails.ccom_outsourcing || []) {
    const c = toCents(oc.amount);
    pushAssetMap(otherByAsset, oc.asset_id, allowedAssetIds, includeUnallocated, {
      date: oc.date,
      source: 'CCOM Outsourcing',
      ref: oc.ref_no || oc.invoice_no || `CCOM-${oc.id}`,
      project_id: oc.project_id || null,
      project_name: oc.project_name || null,
      category: 'External Outsourcing',
      description: [oc.invoice_no ? `Inv ${oc.invoice_no}` : null, oc.notes].filter(Boolean).join(' · ') || 'External Outsourcing',
      qty: 1,
      unit_cost: fromCents(c),
      total_cost: fromCents(c),
      total_cents: c,
    });
  }

  // 8. Vehicle Other / Driver Costs -> Other Maintenance Pillar
  for (const vd of rawDetails.driver_other_costs || []) {
    const c = toCents(vd.amount);
    pushAssetMap(otherByAsset, vd.asset_id, allowedAssetIds, includeUnallocated, {
      date: vd.date,
      source: 'Vehicle Other Expense',
      ref: `OTH-${vd.id}`,
      project_id: vd.project_id || null,
      project_name: vd.project_name || null,
      category: vd.cost_type || 'Other Expense',
      description: vd.description || vd.cost_type || 'Vehicle Other Expense',
      qty: 1,
      unit_cost: fromCents(c),
      total_cost: fromCents(c),
      total_cents: c,
    });
  }

  sortDateRef(generalByAsset);
  sortDateRef(serviceByAsset);
  sortDateRef(otherByAsset);
  return { generalByAsset, serviceByAsset, otherByAsset };
}

function groupSimpleByAsset(rows, allowedAssetIds, includeUnallocated, mapper) {
  const byKey = new Map();
  for (const r of rows || []) {
    pushAssetMap(byKey, r.asset_id, allowedAssetIds, includeUnallocated, mapper(r));
  }
  sortDateRef(byKey);
  return byKey;
}

function buildFuelMonthlyRollup(fuelLogs) {
  const map = new Map();
  for (const f of fuelLogs || []) {
    const ym = f.month || String(f.date || '').slice(0, 7) || 'Unknown';
    if (!map.has(ym)) {
      const mNum = Number(ym.slice(5, 7));
      const yNum = Number(ym.slice(0, 4));
      map.set(ym, {
        month: ym,
        label: engine.MONTH_SHORT[mNum] ? `${engine.MONTH_SHORT[mNum]} ${yNum}` : ym,
        slip_count: 0,
        litres: 0,
        total_cents: 0,
      });
    }
    const entry = map.get(ym);
    entry.slip_count++;
    entry.litres += Number(f.litres) || 0;
    entry.total_cents += toCents(f.total_cost);
  }
  return [...map.values()]
    .sort((a, b) => a.month.localeCompare(b.month))
    .map((x) => {
      const totalCost = fromCents(x.total_cents);
      const litres = round2(x.litres);
      return {
        month: x.month,
        label: x.label,
        slip_count: x.slip_count,
        litres,
        avg_rate: litres > 0 ? round2(totalCost / litres) : 0,
        total_cost: totalCost,
      };
    });
}

function sumVehicleList(list) {
  let genC = 0; let hoseC = 0; let svcC = 0; let othC = 0; let revC = 0; let fuelC = 0; let fuelL = 0;
  for (const v of list) {
    genC += v.cents.general_repair;
    hoseC += v.cents.hose_repair;
    svcC += (v.cents.service_cost || 0);
    othC += v.cents.other_maintenance;
    revC += v.cents.hiring_revenue;
    fuelC += v.cents.fuel_cost;
    fuelL += Number(v.fuel_litres) || 0;
  }
  const maintC = genC + hoseC + svcC + othC;
  const netC = revC - maintC;
  return {
    vehicle_count: list.length,
    general_repair_cost: fromCents(genC),
    hose_repair_cost: fromCents(hoseC),
    service_cost: fromCents(svcC),
    other_maintenance_cost: fromCents(othC),
    total_maintenance_cost: fromCents(maintC),
    hiring_revenue: fromCents(revC),
    net_profit_excl_fuel: fromCents(netC),
    profit_margin_pct: revC > 0 ? Math.round((netC / revC) * 1000) / 10 : null,
    fuel_cost: fromCents(fuelC),
    fuel_litres: round2(fuelL),
    cents: {
      general_repair: genC,
      hose_repair: hoseC,
      service_cost: svcC,
      other_maintenance: othC,
      total_maintenance: maintC,
      hiring_revenue: revC,
      net_profit_excl_fuel: netC,
      fuel_cost: fuelC,
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Build Canonical Cent-Reconciled Final Report Data
// ---------------------------------------------------------------------------

function buildFinalReportData(opts) {
  const summaryOpts = {
    mode: opts.mode,
    year: opts.year,
    month: opts.month,
    from: opts.from,
    to: opts.to,
    group_by: opts.group_by,
    section_id: opts.section_id,
    project_id: opts.invalid_project_filter ? opts.raw_project_param : opts.project_id,
    fleet_role: opts.fleet_role,
    asset_ids: opts.asset_ids,
    search: opts.search,
    hide_zero_activity: opts.hide_zero_activity ? '1' : '0',
    include_draft_bills: opts.include_draft_bills ? '1' : '0',
    revenue_basis: opts.revenue_basis,
    hose_basis: opts.hose_basis,
    pending_hose_basis: opts.pending_hose_basis,
    include_services: opts.include_services ? '1' : '0',
    include_tyre_battery: opts.include_tyre_battery ? '1' : '0',
    include_driver_wages: opts.include_driver_wages ? '1' : '0',
    working_fuel_litres: opts.working_fuel_litres,
    working_fuel_slips: opts.working_fuel_slips,
    ws: opts.ws,
    _includeScanDetails: true,
    _includeHoseItems: true,
  };

  const summary = engine.getTeardownSummary(summaryOpts);
  const rawDetails = summary._details || {
    job_cards: [],
    direct_issues: [],
    direct_oil: [],
    direct_general: [],
    service_jobs: [],
    tyre_battery: [],
    ccom_outsourcing: [],
    driver_other_costs: [],
    hose_repairs: [],
    shop_overhead_hoses: [],
    fuel_logs: [],
    hiring_revenue: [],
  };

  const period = opts.custom_label
    ? { ...summary.period, label: opts.custom_label }
    : summary.period;

  // Scoped Prior-Year YoY comparison for filtered Year-End reports
  let comparison = summary.comparison;
  if (opts.report_type === 'year_end' && !comparison && opts.year && opts.year > engine.MIN_VALID_YEAR) {
    const prevSummary = engine.getTeardownSummary({
      ...summaryOpts,
      year: opts.year - 1,
      _includeScanDetails: false,
      _includeHoseItems: false,
    });
    const curT = summary.totals;
    const prevT = prevSummary.totals;
    const pctDelta = (cur, old) => (old > 0 ? Math.round(((cur - old) / old) * 1000) / 10 : null);
    comparison = {
      period: prevSummary.period,
      totals: prevT,
      deltas: {
        general_repair_pct: pctDelta(curT.general_repair_cost, prevT.general_repair_cost),
        hose_repair_pct: pctDelta(curT.hose_repair_cost, prevT.hose_repair_cost),
        service_cost_pct: pctDelta(curT.service_cost, prevT.service_cost),
        other_maintenance_pct: pctDelta(curT.other_maintenance_cost, prevT.other_maintenance_cost),
        total_maintenance_pct: pctDelta(curT.total_maintenance_cost, prevT.total_maintenance_cost),
        fuel_cost_pct: pctDelta(curT.fuel_cost, prevT.fuel_cost),
        hiring_revenue_pct: pctDelta(curT.hiring_revenue, prevT.hiring_revenue),
        net_profit_delta: round2(curT.net_profit_excl_fuel - prevT.net_profit_excl_fuel),
      },
    };
  }

  const hasVehicleLevelFilter = Boolean(opts.section_id || opts.fleet_role || (opts.asset_ids && opts.asset_ids.length) || opts.search);
  const unallocSection = summary.sections.find((s) => s.is_unallocated && s.code === 'UNALLOCATED') || null;
  const uCents = summary.unallocated && summary.unallocated.cents;
  const unallocHasActivity = Boolean(uCents && (uCents.total_maintenance !== 0 || uCents.hiring_revenue !== 0 || uCents.fuel_cost !== 0));
  const includeUnallocated = Boolean(!opts.invalid_project_filter && !hasVehicleLevelFilter && unallocHasActivity);

  // SECTION 2: Section-wise or Site-wise Financial Summary
  const part2Sections = summary.sections.map((s) => ({ ...s }));

  // SECTION 3: Vehicle-wise Summary — Explicitly Separated into 3A Active Earning, 3B Idle Cost Drain, 3C Fuel-Only + Unallocated
  const includedAssetIds = new Set();
  const activeVehicles = [];
  const idleDrainVehicles = [];
  const fuelOnlyVehicles = [];
  const zeroVehicles = [];

  for (const v of summary.vehicles) {
    includedAssetIds.add(v.asset_id);
    if (v.activity_status === 'ACTIVE_EARNING') activeVehicles.push(v);
    else if (v.activity_status === 'IDLE_COST_DRAIN') idleDrainVehicles.push(v);
    else if (v.activity_status === 'FUEL_ONLY') fuelOnlyVehicles.push(v);
    else zeroVehicles.push(v);
  }

  // Group 3A Active Earning Vehicles by Section or Project (matching Section 2 order, never dropping unassigned-site vehicles)
  const groupKeyForVehicle = (v) => (opts.group_by === 'project'
    ? (v.project_id != null ? `proj:${v.project_id}` : 'proj:unassigned')
    : (v.section_id != null ? `sec:${v.section_id}` : 'sec:unassigned'));
  const groupKeyForSection = (s) => {
    if (s.is_unallocated && s.code === 'UNALLOCATED') return 'unallocated';
    if (opts.group_by === 'project') {
      const pid = s.project_id != null ? s.project_id : s.section_id;
      return pid != null ? `proj:${pid}` : 'proj:unassigned';
    }
    return s.section_id != null ? `sec:${s.section_id}` : 'sec:unassigned';
  };

  const activeByGrp = new Map();
  for (const v of activeVehicles) {
    const gk = groupKeyForVehicle(v);
    if (!activeByGrp.has(gk)) activeByGrp.set(gk, []);
    activeByGrp.get(gk).push(v);
  }

  const activeEarningGroups = [];
  const placedActiveIds = new Set();
  for (const sec of part2Sections) {
    if (sec.is_unallocated && sec.code === 'UNALLOCATED') continue;
    const list = (activeByGrp.get(groupKeyForSection(sec)) || []).slice().sort(
      (a, b) => (b.hiring_revenue - a.hiring_revenue) || (b.total_maintenance_cost - a.total_maintenance_cost) || String(a.code || '').localeCompare(String(b.code || ''))
    );
    if (!list.length) continue;
    for (const v of list) placedActiveIds.add(v.asset_id);
    activeEarningGroups.push({
      section_id: sec.section_id,
      project_id: sec.project_id != null ? sec.project_id : undefined,
      code: sec.code,
      name: sec.name,
      vehicles: list,
      subtotal: sumVehicleList(list),
    });
  }
  const orphanActive = activeVehicles.filter((v) => !placedActiveIds.has(v.asset_id));
  if (orphanActive.length) {
    orphanActive.sort((a, b) => (b.hiring_revenue - a.hiring_revenue) || String(a.code || '').localeCompare(String(b.code || '')));
    activeEarningGroups.push({
      section_id: null,
      code: 'UNASSIGNED',
      name: opts.group_by === 'project' ? 'Unassigned Site / Multi-Site Vehicles' : 'Other / Unclassified',
      vehicles: orphanActive,
      subtotal: sumVehicleList(orphanActive),
    });
  }

  // Sort 3B Idle / Non-Hiring Cost-Drain Vehicles by highest repair drain first
  idleDrainVehicles.sort((a, b) =>
    (b.total_maintenance_cost - a.total_maintenance_cost) ||
    (b.fuel_cost - a.fuel_cost) ||
    String(a.code || '').localeCompare(String(b.code || ''))
  );
  // Sort 3C Fuel-Only Vehicles by fuel cost DESC
  fuelOnlyVehicles.sort((a, b) => (b.fuel_cost - a.fuel_cost) || String(a.code || '').localeCompare(String(b.code || '')));

  const unallocatedVehicleRow = includeUnallocated ? {
    asset_id: null,
    code: 'UNALLOCATED',
    registration: 'No Vehicle Link',
    ec_code: null,
    brand: opts.project_id ? 'Site Overhead' : 'Workshop Overhead',
    type: 'Unallocated Costs',
    ownership: 'OVERHEAD',
    fleet_role: 'SUPPORT_NON_HIRING',
    section_id: null,
    section_code: 'UNALLOCATED',
    section_name: (unallocSection && unallocSection.name) || (opts.project_id ? 'Unallocated Site Overhead (No Vehicle Link)' : 'Unallocated / Workshop Overhead (No Vehicle Link)'),
    project_id: opts.project_id || null,
    project_name: opts.project_id ? ((summary.site_context && summary.site_context.project_name) || lookupProjectName(opts.project_id)) : 'Workshop General',
    current_project_name: opts.project_id ? ((summary.site_context && summary.site_context.project_name) || lookupProjectName(opts.project_id)) : 'Workshop General',
    site_assignment_status: 'UNALLOCATED',
    is_transferred_out: false,
    activity_status: 'UNALLOCATED',
    operational_status: 'UNALLOCATED',
    has_activity: true,
    is_unallocated: true,
    ...summary.unallocated,
  } : null;

  const part3Vehicles = {
    active_earning_groups: activeEarningGroups,
    active_earning_subtotal: sumVehicleList(activeVehicles),
    idle_cost_drain_vehicles: idleDrainVehicles,
    idle_cost_drain_subtotal: sumVehicleList(idleDrainVehicles),
    fuel_only_vehicles: fuelOnlyVehicles,
    fuel_only_subtotal: sumVehicleList(fuelOnlyVehicles),
    zero_activity_vehicles: zeroVehicles,
    unallocated_row: unallocatedVehicleRow,
  };

  // SECTION 4: Vehicle-wise Detailed Breakdown (ordered: Active Earning -> Idle Cost Drain -> Fuel-Only -> Unallocated)
  const { generalByAsset, serviceByAsset, otherByAsset } = normalizeMaintenanceDetails(rawDetails, includedAssetIds, includeUnallocated);
  const hoseByAsset = groupSimpleByAsset(rawDetails.hose_repairs, includedAssetIds, includeUnallocated, (h) => ({
    invoice_id: h.invoice_id,
    invoice_no: h.invoice_no,
    date: h.date,
    month: h.month,
    project_id: h.project_id || null,
    project_name: h.project_name || null,
    cost_status: h.cost_status,
    is_warranty: Boolean(h.is_warranty),
    line_count: Number(h.line_count) || 0,
    items_summary: (h.items || []).map((it) => `${it.description} (${it.qty}${it.unit ? ' ' + it.unit : ''})`).join('; ') || `${h.line_count || 0} line(s)`,
    our_cost: round2(h.our_cost),
    billed_amount: round2(h.billed_amount),
    effective_cost: round2(h.effective_cost),
    effective_cents: toCents(h.effective_cost),
    market_savings: round2(h.market_savings),
    items: h.items || [],
  }));
  const fuelByAsset = groupSimpleByAsset(rawDetails.fuel_logs, includedAssetIds, includeUnallocated, (f) => ({
    id: f.id,
    issue_no: f.issue_no || `FI-${f.id}`,
    date: f.date,
    month: f.month,
    project_id: f.project_id || null,
    project_name: f.project_name || null,
    tank_name: f.tank_name || 'Bowser',
    fuel_type: f.fuel_type || 'AUTO_DIESEL',
    driver_name: f.driver_name || '',
    meter_reading: f.meter_reading,
    litres: round2(f.litres),
    rate_per_litre: round2(f.rate_per_litre),
    total_cost: round2(f.total_cost),
    total_cents: toCents(f.total_cost),
  }));
  const hireByAsset = groupSimpleByAsset(rawDetails.hiring_revenue, includedAssetIds, includeUnallocated, (h) => ({
    source: h.source,
    invoice_no: h.invoice_no,
    date: h.date,
    month: h.month,
    project_id: h.project_id || null,
    project_name: h.project_name || '—',
    rate_basis: h.rate_basis || 'MONTHLY',
    status: h.status || 'RECORDED',
    billable_units: round2(h.billable_units),
    rate: round2(h.rate),
    rental_gross: round2(h.rental_gross),
    breakdown_days: Number(h.breakdown_days) || 0,
    breakdown_deduction: round2(h.breakdown_deduction),
    credit_notes: round2(h.credit_notes || 0),
    fuel_recharge: round2(h.fuel_recharge),
    tax_amount: round2(h.tax_amount),
    gross_billed: round2(h.gross_billed),
    hiring_revenue: round2(h.hiring_revenue),
    revenue_cents: toCents(h.hiring_revenue),
  }));

  const orderedForPart4 = [
    ...activeEarningGroups.flatMap((g) => g.vehicles),
    ...idleDrainVehicles,
    ...fuelOnlyVehicles,
    ...(unallocatedVehicleRow ? [unallocatedVehicleRow] : []),
  ];

  const part4Details = [];
  let statGenRows = 0; let statHoseRows = 0; let statSvcRows = 0; let statOtherRows = 0;
  let statFuelRows = 0; let statFuelRollupRows = 0; let statHireRows = 0;
  let p4GenC = 0; let p4HoseC = 0; let p4SvcC = 0; let p4OtherC = 0; let p4HireC = 0; let p4FuelC = 0;

  for (const v of orderedForPart4) {
    const key = v.is_unallocated ? 'UNALLOCATED' : v.asset_id;
    const gRows = generalByAsset.get(key) || [];
    const hRows = hoseByAsset.get(key) || [];
    const sRows = serviceByAsset.get(key) || [];
    const oRows = otherByAsset.get(key) || [];
    const fRows = fuelByAsset.get(key) || [];
    const rRows = hireByAsset.get(key) || [];

    const hasAnyRow = gRows.length || hRows.length || sRows.length || oRows.length || fRows.length || rRows.length;
    if (!v.has_activity && !hasAnyRow) continue;

    const fuelRollup = buildFuelMonthlyRollup(fRows);
    statGenRows += gRows.length;
    statHoseRows += hRows.length;
    statSvcRows += sRows.length;
    statOtherRows += oRows.length;
    statFuelRows += fRows.length;
    statFuelRollupRows += fuelRollup.length;
    statHireRows += rRows.length;

    for (const x of gRows) p4GenC += x.total_cents;
    for (const x of hRows) p4HoseC += x.effective_cents;
    for (const x of sRows) p4SvcC += x.total_cents;
    for (const x of oRows) p4OtherC += x.total_cents;
    for (const x of rRows) p4HireC += x.revenue_cents;
    for (const x of fRows) p4FuelC += x.total_cents;

    part4Details.push({
      asset_id: v.asset_id,
      code: v.code,
      registration: v.registration,
      ec_code: v.ec_code,
      brand: v.brand,
      type: v.type,
      section_id: v.section_id,
      section_code: v.section_code,
      section_name: v.section_name,
      project_id: v.project_id || null,
      project_name: v.project_name,
      current_project_id: v.current_project_id || null,
      current_project_name: v.current_project_name || v.project_name || 'Unassigned',
      site_assignment_status: v.site_assignment_status || 'ALL',
      is_transferred_out: Boolean(v.is_transferred_out),
      sites_visited: v.sites_visited || [],
      multi_site_in_period: Boolean(v.multi_site_in_period),
      ownership: v.ownership,
      fleet_role: v.fleet_role || 'HIRING_FLEET',
      activity_status: v.activity_status,
      operational_status: v.operational_status,
      possible_missed_billing: Boolean(v.possible_missed_billing),
      working_signals: v.working_signals || null,
      is_unallocated: Boolean(v.is_unallocated),
      summary: {
        general_repair_cost: v.general_repair_cost,
        hose_repair_cost: v.hose_repair_cost,
        service_cost: v.service_cost || 0,
        other_maintenance_cost: v.other_maintenance_cost,
        total_maintenance_cost: v.total_maintenance_cost,
        hiring_revenue: v.hiring_revenue,
        net_profit_excl_fuel: v.net_profit_excl_fuel,
        profit_margin_pct: v.profit_margin_pct,
        fuel_cost: v.fuel_cost,
        fuel_litres: v.fuel_litres,
        cents: v.cents,
      },
      general_repairs: gRows,
      hose_repairs: hRows,
      service_records: sRows,
      other_maintenance: oRows,
      hiring_revenue: rRows,
      fuel_logs: fRows,
      fuel_monthly_rollup: fuelRollup,
    });
  }

  // 13-Way Exact Cent Reconciliation Check across ALL 4 Sections + 4 Maintenance Pillars + Active/Idle Split + Separate Fuel
  const execC = summary.totals.cents;
  const spC = summary.financial_split.cents;
  const p2MaintC = part2Sections.reduce((a, s) => a + s.cents.total_maintenance, 0);
  const p2RevC = part2Sections.reduce((a, s) => a + s.cents.hiring_revenue, 0);
  const p2FuelC = part2Sections.reduce((a, s) => a + s.cents.fuel_cost, 0);

  const p3MaintC =
    part3Vehicles.active_earning_subtotal.cents.total_maintenance +
    part3Vehicles.idle_cost_drain_subtotal.cents.total_maintenance +
    part3Vehicles.fuel_only_subtotal.cents.total_maintenance +
    (unallocatedVehicleRow ? unallocatedVehicleRow.cents.total_maintenance : 0);
  const p3RevC =
    part3Vehicles.active_earning_subtotal.cents.hiring_revenue +
    part3Vehicles.idle_cost_drain_subtotal.cents.hiring_revenue +
    (unallocatedVehicleRow ? unallocatedVehicleRow.cents.hiring_revenue : 0);
  const p3FuelC =
    part3Vehicles.active_earning_subtotal.cents.fuel_cost +
    part3Vehicles.idle_cost_drain_subtotal.cents.fuel_cost +
    part3Vehicles.fuel_only_subtotal.cents.fuel_cost +
    (unallocatedVehicleRow ? unallocatedVehicleRow.cents.fuel_cost : 0);

  const reconciliationCheck = {
    split_identity_diff_cents: (spC.active_fleet_net_profit - spC.idle_repair_drain - spC.unallocated_maintenance) - spC.overall_net_excl_fuel,
    part_2_maint_diff_cents: p2MaintC - execC.total_maintenance,
    part_2_rev_diff_cents: p2RevC - execC.hiring_revenue,
    part_2_fuel_diff_cents: p2FuelC - execC.fuel_cost,
    part_3_maint_diff_cents: p3MaintC - execC.total_maintenance,
    part_3_rev_diff_cents: p3RevC - execC.hiring_revenue,
    part_3_fuel_diff_cents: p3FuelC - execC.fuel_cost,
    part_4_general_diff_cents: p4GenC - execC.general_repair,
    part_4_hose_diff_cents: p4HoseC - execC.hose_repair,
    part_4_service_diff_cents: p4SvcC - (execC.service_cost || 0),
    part_4_other_diff_cents: p4OtherC - execC.other_maintenance,
    part_4_hire_diff_cents: p4HireC - execC.hiring_revenue,
    part_4_fuel_diff_cents: p4FuelC - execC.fuel_cost,
  };
  reconciliationCheck.is_exact = Object.values(reconciliationCheck).every((v) => v === 0);

  // Scope Description & File Slug
  const siteCtx = summary.site_context || null;
  const scopeParts = [];
  if (opts.section_id) scopeParts.push(`Section: ${lookupSectionName(opts.section_id)}`);
  if (opts.invalid_project_filter) scopeParts.push(`Invalid Site Filter (${String(opts.raw_project_param || '')})`);
  else if (opts.project_id) scopeParts.push(`Site / Project: ${(siteCtx && siteCtx.project_name) || lookupProjectName(opts.project_id)}`);
  if (opts.fleet_role) scopeParts.push(`Role: ${ROLE_LABELS[opts.fleet_role] || opts.fleet_role}`);
  if (opts.asset_ids && opts.asset_ids.length) {
    const codes = summary.vehicles.slice(0, 5).map((v) => v.code).join(', ');
    scopeParts.push(
      opts.asset_ids.length === 1
        ? `Vehicle: ${codes || '#' + opts.asset_ids[0]}`
        : `Selected Vehicles (${opts.asset_ids.length}): ${codes}${opts.asset_ids.length > 5 ? '…' : ''}`
    );
  }
  if (opts.search) scopeParts.push(`Search: "${opts.search}"`);
  const scopeLabel = scopeParts.length ? scopeParts.join(' · ') : (opts.group_by === 'project' ? 'Full Fleet (All Sites / Projects)' : 'Full Fleet (All Sections)');

  const isYearEnd = opts.report_type === 'year_end';
  const title = isYearEnd
    ? `Year-End Cost Teardown & Fleet P&L Report (Excl. Fuel) — FY ${opts.year}`
    : `Cost Teardown & Fleet P&L Report (Excl. Fuel) — ${period.label}`;

  let periodSlug;
  if (isYearEnd) periodSlug = `YearEnd-FY${opts.year}`;
  else if (opts.period_preset === 'month') periodSlug = `Manual-${period.ym}`;
  else if (opts.period_preset === 'quarter') periodSlug = `Manual-Q${opts.quarter}-${opts.year}`;
  else if (opts.period_preset === 'year') periodSlug = `Manual-FY${opts.year}`;
  else if (opts.period_preset === 'lifetime') periodSlug = 'Manual-Lifetime';
  else periodSlug = `Manual-${period.fromDate}_to_${period.toDate}`;

  const extraSlug = opts.asset_ids && opts.asset_ids.length === 1 && summary.vehicles[0]
    ? `-${summary.vehicles[0].code}${opts.project_id ? `-Site${opts.project_id}` : ''}`
    : (opts.project_id
      ? `-Site${opts.project_id}${opts.section_id ? `-Sec${opts.section_id}` : ''}`
      : (opts.section_id ? `-Sec${opts.section_id}` : (opts.fleet_role ? `-${opts.fleet_role}` : '')));
  const filenameSlug = sanitizeSlug(`Cost-Teardown-${periodSlug}${extraSlug}`);

  const totalDetailRows = statGenRows + statHoseRows + statSvcRows + statOtherRows + statFuelRows + statHireRows;
  const pdfFuelRows = opts.fuel_detail_mode === 'monthly_rollup' ? statFuelRollupRows : statFuelRows;
  const pdfDetailRows = opts.include_part_c ? (statGenRows + statHoseRows + statSvcRows + statOtherRows + pdfFuelRows + statHireRows) : 0;
  const vehiclesCount = activeVehicles.length + idleDrainVehicles.length + fuelOnlyVehicles.length + (unallocatedVehicleRow ? 1 : 0);
  const currentVehiclesCount = summary.vehicles.filter((v) => !v.is_transferred_out).length;
  const transferredOutVehiclesCount = summary.vehicles.filter((v) => v.is_transferred_out).length;
  const estimatedPdfPages = Math.max(
    3,
    Math.ceil(
      3 +
      (part2Sections.length / 20) +
      (vehiclesCount / 24) +
      (opts.include_part_c ? (part4Details.length * 0.25 + pdfDetailRows / 30) : 0)
    )
  );

  return {
    meta: {
      company_name: COMPANY_NAME,
      division: COMPANY_DIVISION,
      title,
      report_type: opts.report_type,
      period_preset: opts.period_preset,
      period,
      scope_label: scopeLabel,
      site_context: siteCtx,
      workshop_name: lookupWorkshopName(opts.ws),
      generated_at: new Date().toISOString(),
      generated_by: opts.generated_by,
      filename_slug: filenameSlug,
      fuel_not_deducted: true,
      options: {
        group_by: opts.group_by,
        section_id: opts.section_id,
        project_id: opts.project_id,
        invalid_project_filter: opts.invalid_project_filter,
        fleet_role: opts.fleet_role,
        asset_ids: opts.asset_ids,
        hide_zero_activity: opts.hide_zero_activity,
        active_only: opts.hide_zero_activity,
        include_part_c: opts.include_part_c,
        fuel_detail_mode: opts.fuel_detail_mode,
        include_draft_bills: opts.include_draft_bills,
        revenue_basis: opts.revenue_basis,
        revenue_basis_label: REV_BASIS_LABELS[opts.revenue_basis] || opts.revenue_basis,
        hose_basis: opts.hose_basis,
        hose_basis_label: HOSE_BASIS_LABELS[opts.hose_basis] || opts.hose_basis,
        pending_hose_basis: opts.pending_hose_basis,
        include_services: opts.include_services,
        include_tyre_battery: opts.include_tyre_battery,
        include_driver_wages: opts.include_driver_wages,
        working_fuel_litres: opts.working_fuel_litres,
        working_fuel_slips: opts.working_fuel_slips,
      },
    },
    site_context: siteCtx,
    executive: {
      totals: summary.totals,
      financial_split: summary.financial_split,
      unallocated: summary.unallocated,
      comparison,
      monthly_series: summary.monthly_series,
      counts: summary.counts,
    },
    part_2_sections: part2Sections,
    part_a_sections: part2Sections, // Alias
    part_3_vehicles: part3Vehicles,
    part_4_details: part4Details,
    part_c_vehicles: part4Details, // Alias
    reconciliation: {
      check: reconciliationCheck,
      diagnostics: summary.diagnostics,
      shop_overhead_hoses: rawDetails.shop_overhead_hoses || [],
    },
    stats: {
      sections_count: part2Sections.length,
      vehicles_count: vehiclesCount,
      current_vehicles_count: currentVehiclesCount,
      transferred_out_vehicles_count: transferredOutVehiclesCount,
      active_earning_count: activeVehicles.length,
      idle_cost_drain_count: idleDrainVehicles.length,
      working_unbilled_count: summary.financial_split.counts.working_unbilled,
      fuel_only_count: fuelOnlyVehicles.length,
      zero_activity_count: summary.financial_split.counts.zero_activity,
      part_4_vehicles_count: part4Details.length,
      part_c_vehicles_count: part4Details.length,
      general_rows: statGenRows,
      hose_rows: statHoseRows,
      service_rows: statSvcRows,
      other_maint_rows: statOtherRows,
      fuel_rows: statFuelRows,
      fuel_rollup_rows: statFuelRollupRows,
      hire_rows: statHireRows,
      total_detail_rows: totalDetailRows,
      pdf_detail_rows: pdfDetailRows,
      estimated_pdf_pages: estimatedPdfPages,
      large_pdf_warning: opts.include_part_c && pdfDetailRows > 1500,
    },
  };
}

function buildFinalReportPreview(reportData, { includePartCItems = false } = {}) {
  return {
    meta: reportData.meta,
    site_context: reportData.site_context || null,
    executive: reportData.executive,
    part_2_sections: reportData.part_2_sections,
    part_a_sections: reportData.part_2_sections,
    part_3_summary: {
      active_earning_subtotal: reportData.part_3_vehicles.active_earning_subtotal,
      idle_cost_drain_subtotal: reportData.part_3_vehicles.idle_cost_drain_subtotal,
      fuel_only_subtotal: reportData.part_3_vehicles.fuel_only_subtotal,
      top_idle_drain: reportData.part_3_vehicles.idle_cost_drain_vehicles.slice(0, 10),
    },
    part_4_details: includePartCItems ? reportData.part_4_details : undefined,
    part_c_vehicles: includePartCItems ? reportData.part_4_details : undefined,
    reconciliation: reportData.reconciliation,
    stats: reportData.stats,
  };
}

// ---------------------------------------------------------------------------
// 4. Printable HTML / Server-Side PDF Renderer (100% CSP-Clean, 4 Corporate Sections)
// ---------------------------------------------------------------------------

function opBadgeHtml(op) {
  const lbl = OP_STATUS_LABELS[op] || op || '—';
  if (op === 'WORKING_BILLED' || op === 'ACTIVE_EARNING') return `<span class="op-pill ok">${escHtml(lbl)}</span>`;
  if (op === 'WORKING_UNBILLED') return `<span class="op-pill warn">${escHtml(lbl)}</span>`;
  if (op === 'IDLE_COST_DRAIN') return `<span class="op-pill drain">${escHtml(lbl)}</span>`;
  if (op === 'SUPPORT_WORKING' || op === 'HIRED_IN_WORKING') return `<span class="op-pill info">${escHtml(lbl)}</span>`;
  return `<span class="op-pill muted">${escHtml(lbl)}</span>`;
}

function siteAssignmentPlain(v, hasSiteFilter) {
  if (!v) return '—';
  if (v.is_unallocated) return 'Site / Workshop Overhead';
  if (hasSiteFilter) {
    return v.is_transferred_out ? 'Transferred Out / Historical' : 'Current at Site';
  }
  if (v.multi_site_in_period && Array.isArray(v.sites_visited) && v.sites_visited.length > 1) {
    return `Multi-Site (${v.sites_visited.length} Sites)`;
  }
  return 'Single Site';
}

function siteStatusCellHtml(v, hasSiteFilter) {
  if (!v) return '—';
  if (v.is_unallocated) return '<span class="muted">Site / Workshop Overhead</span>';
  if (hasSiteFilter) {
    if (v.is_transferred_out) {
      return `<span class="site-pill transferred">↗ Transferred Out</span><div class="muted">Now: <b>${escHtml(v.current_project_name || 'Unassigned')}</b></div>`;
    }
    return '<span class="site-pill current">📍 Current at Site</span>';
  }
  const baseName = escHtml(v.current_project_name || v.project_name || '—');
  if (v.multi_site_in_period && Array.isArray(v.sites_visited) && v.sites_visited.length > 1) {
    return `${baseName} <span class="site-pill multisite">🔀 ${v.sites_visited.length} Sites</span>`;
  }
  return baseName;
}

function renderFinalReportHtml(reportData) {
  const { meta, executive, part_2_sections, part_3_vehicles, part_4_details, reconciliation, stats } = reportData;
  const t = executive.totals;
  const sp = executive.financial_split;
  const idb = sp.idle_drain_breakdown || {};
  const cmp = executive.comparison;
  const opts = meta.options;
  const siteCtx = meta.site_context || null;
  const hasSiteFilter = Boolean(siteCtx && !siteCtx.invalid);
  const genTs = new Date(meta.generated_at).toLocaleString('en-GB', {
    year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
  const groupNoun = opts.group_by === 'project' ? 'Project / Site' : 'Section';

  // Site Attribution & Empty-Site Historical Banner (shown when filtered by a Site / Project)
  let siteBannerHtml = '';
  if (siteCtx) {
    const hasAnyFin = (Number(t.total_maintenance_cost) || 0) > 0
      || (Number(t.hiring_revenue) || 0) > 0
      || (Number(t.fuel_cost) || 0) > 0;
    if (siteCtx.invalid) {
      siteBannerHtml = `
        <div class="site-banner red">
          <b>🚫 INVALID SITE FILTER:</b> No matching project/site exists for the requested filter.
          Explicit <b>Rs 0.00</b> totals and an empty vehicle register are shown (strict guardrail — never falls back to all fleet vehicles).
        </div>
      `;
    } else if (siteCtx.is_empty_site_currently && siteCtx.has_historical_costs) {
      siteBannerHtml = `
        <div class="site-banner amber">
          <span class="site-pill empty">EMPTY SITE TODAY (0 CURRENT VEHICLES)</span>
          <b>${escHtml(siteCtx.project_name)}</b>${siteCtx.project_code ? ` [${escHtml(siteCtx.project_code)}]` : ''}
          currently has <b>0</b> vehicles assigned, but retains historical transaction-level costs &amp; revenue from
          <b>${siteCtx.historical_vehicle_count}</b> Transferred-Out vehicle${siteCtx.historical_vehicle_count === 1 ? '' : 's'} during <b>${escHtml(meta.period.label)}</b>.
          Every line below is strictly attributed to this site at the time of transaction.
        </div>
      `;
    } else if (!hasAnyFin && (siteCtx.active_in_period_count || 0) === 0) {
      siteBannerHtml = `
        <div class="site-banner slate">
          <b>📍 SITE SCOPE — ${escHtml(siteCtx.project_name)}:</b>
          <b>Zero Financial Activity</b> recorded during <b>${escHtml(meta.period.label)}</b>
          (${siteCtx.current_vehicle_count || 0} currently assigned vehicle${siteCtx.current_vehicle_count === 1 ? '' : 's'}, 0 historical transactions · explicit Rs 0.00 totals).
        </div>
      `;
    } else {
      siteBannerHtml = `
        <div class="site-banner">
          <b>📍 SITE COSTING SCOPE — ${escHtml(siteCtx.project_name)}</b>${siteCtx.project_code ? ` [${escHtml(siteCtx.project_code)}]` : ''}
          · <span class="site-pill current">Current at Site: ${siteCtx.current_in_scope_count || 0} (${siteCtx.current_vehicle_count || 0} assigned today)</span>
          ${siteCtx.historical_vehicle_count > 0 ? ` · <span class="site-pill transferred">Transferred Out / Historical: ${siteCtx.historical_vehicle_count}</span>` : ''}
          · Strict transaction-level attribution (zero cross-site cost leakage).
        </div>
      `;
    }
  }

  // --- SECTION 1: Executive Comparison & 12-Month Jan-Dec Table ---
  let cmpHtml = '';
  if (cmp && cmp.totals) {
    const pt = cmp.totals;
    const d = cmp.deltas || {};
    cmpHtml = `
      <div class="sub-block">
        <div class="section-hdr">
          <h3>Comparative Performance (Excl. Fuel): ${escHtml(meta.period.label)} vs ${escHtml(cmp.period.label)}</h3>
          <span class="hdr-tag">Period Variance</span>
        </div>
        <table class="rpt-table">
          <thead>
            <tr>
              <th>Financial Metric</th>
              <th class="num">${escHtml(cmp.period.label)}</th>
              <th class="num">${escHtml(meta.period.label)}</th>
              <th class="num">Variance (Rs)</th>
              <th class="num">Variance (%)</th>
            </tr>
          </thead>
          <tbody>
            <tr><td>General Repair Cost</td><td class="num">${fmtMoneyPlain(pt.general_repair_cost)}</td><td class="num"><b>${fmtMoneyPlain(t.general_repair_cost)}</b></td><td class="num">${fmtMoneyPlain(t.general_repair_cost - pt.general_repair_cost)}</td><td class="num">${fmtDeltaPct(d.general_repair_pct)}</td></tr>
            <tr><td>Hose Repair Cost</td><td class="num">${fmtMoneyPlain(pt.hose_repair_cost)}</td><td class="num"><b>${fmtMoneyPlain(t.hose_repair_cost)}</b></td><td class="num">${fmtMoneyPlain(t.hose_repair_cost - pt.hose_repair_cost)}</td><td class="num">${fmtDeltaPct(d.hose_repair_pct)}</td></tr>
            <tr><td class="svc"><b>Service Cost (Preventive &amp; PM)</b></td><td class="num svc">${fmtMoneyPlain(pt.service_cost || 0)}</td><td class="num svc"><b>${fmtMoneyPlain(t.service_cost || 0)}</b></td><td class="num svc">${fmtMoneyPlain((t.service_cost || 0) - (pt.service_cost || 0))}</td><td class="num">${fmtDeltaPct(d.service_cost_pct)}</td></tr>
            <tr><td>Other Maintenance Costs</td><td class="num">${fmtMoneyPlain(pt.other_maintenance_cost)}</td><td class="num"><b>${fmtMoneyPlain(t.other_maintenance_cost)}</b></td><td class="num">${fmtMoneyPlain(t.other_maintenance_cost - pt.other_maintenance_cost)}</td><td class="num">${fmtDeltaPct(d.other_maintenance_pct)}</td></tr>
            <tr><td><b>Total Maintenance Cost (Excl. Fuel)</b></td><td class="num"><b>${fmtMoneyPlain(pt.total_maintenance_cost)}</b></td><td class="num"><b>${fmtMoneyPlain(t.total_maintenance_cost)}</b></td><td class="num"><b>${fmtMoneyPlain(t.total_maintenance_cost - pt.total_maintenance_cost)}</b></td><td class="num"><b>${fmtDeltaPct(d.total_maintenance_pct)}</b></td></tr>
            <tr><td><b>Hiring Revenue</b></td><td class="num rev"><b>${fmtMoneyPlain(pt.hiring_revenue)}</b></td><td class="num rev"><b>${fmtMoneyPlain(t.hiring_revenue)}</b></td><td class="num"><b>${fmtMoneyPlain(t.hiring_revenue - pt.hiring_revenue)}</b></td><td class="num"><b>${fmtDeltaPct(d.hiring_revenue_pct)}</b></td></tr>
            <tr class="grand-row"><td>Overall Net Result (Excl. Fuel)</td><td class="num ${pt.net_profit_excl_fuel >= 0 ? 'pos' : 'neg'}">${fmtMoneyPlain(pt.net_profit_excl_fuel)}</td><td class="num ${t.net_profit_excl_fuel >= 0 ? 'pos' : 'neg'}">${fmtMoneyPlain(t.net_profit_excl_fuel)}</td><td class="num ${(d.net_profit_delta || 0) >= 0 ? 'pos' : 'neg'}">${fmtMoneyPlain(d.net_profit_delta)}</td><td class="num">Margin ${fmtPct(pt.profit_margin_pct)} → ${fmtPct(t.profit_margin_pct)}</td></tr>
            <tr class="fuel-memo-row"><td><b>⛽ Separate Fuel Cost (Informational — Not Deducted)</b></td><td class="num">${fmtMoneyPlain(pt.fuel_cost)}</td><td class="num"><b>${fmtMoneyPlain(t.fuel_cost)}</b></td><td class="num">${fmtMoneyPlain(t.fuel_cost - pt.fuel_cost)}</td><td class="num">${fmtDeltaPct(d.fuel_cost_pct)}</td></tr>
          </tbody>
        </table>
      </div>
    `;
  }

  const ms = executive.monthly_series || [];
  let trendHtml = '';
  if (ms.length > 0) {
    trendHtml = `
      <div class="sub-block">
        <div class="section-hdr">
          <h3>${meta.report_type === 'year_end' ? `Monthly Jan – Dec Financial Matrix — FY ${meta.period.year} (Excl. Fuel)` : `Monthly Breakdown Trend (${escHtml(meta.period.label)})`}</h3>
          <span class="hdr-tag">${ms.length} Month(s) · Fuel Tracked Separately</span>
        </div>
        <table class="rpt-table compact">
          <thead>
            <tr>
              <th>Month</th>
              <th class="num">General</th>
              <th class="num">Hose</th>
              <th class="num">Service</th>
              <th class="num">Other Maint</th>
              <th class="num">Total Maint</th>
              <th class="num">Hiring Rev</th>
              <th class="num">Active Net</th>
              <th class="num">Idle Drain</th>
              <th class="num">Overall Net (Excl. Fuel)</th>
              <th class="num">Margin</th>
              <th class="num fuel-head">⛽ Fuel (Sep.)</th>
            </tr>
          </thead>
          <tbody>
            ${ms.map((m) => {
              const msp = m.financial_split || {};
              return `
                <tr>
                  <td><b>${escHtml(m.full_label || m.label)}</b></td>
                  <td class="num">${fmtMoneyPlain(m.general_repair_cost)}</td>
                  <td class="num hose">${fmtMoneyPlain(m.hose_repair_cost)}</td>
                  <td class="num svc">${fmtMoneyPlain(m.service_cost || 0)}</td>
                  <td class="num">${fmtMoneyPlain(m.other_maintenance_cost)}</td>
                  <td class="num"><b>${fmtMoneyPlain(m.total_maintenance_cost)}</b></td>
                  <td class="num rev">${fmtMoneyPlain(m.hiring_revenue)}</td>
                  <td class="num pos">${fmtMoneyPlain(msp.active_fleet_net_profit || 0)}</td>
                  <td class="num ${(msp.idle_repair_drain || 0) > 0 ? 'neg' : 'muted'}">${fmtMoneyPlain(msp.idle_repair_drain || 0)}</td>
                  <td class="num ${m.net_profit_excl_fuel >= 0 ? 'pos' : 'neg'}"><b>${fmtMoneyPlain(m.net_profit_excl_fuel)}</b></td>
                  <td class="num">${fmtPct(m.profit_margin_pct)}</td>
                  <td class="num fuel-cell">${fmtMoneyPlain(m.fuel_cost)} <span class="muted">(${fmtNum(m.fuel_litres, 0)}L)</span></td>
                </tr>
              `;
            }).join('')}
          </tbody>
          <tfoot>
            <tr class="grand-row">
              <td>TOTAL (${escHtml(meta.period.label)})</td>
              <td class="num">${fmtMoneyPlain(t.general_repair_cost)}</td>
              <td class="num hose">${fmtMoneyPlain(t.hose_repair_cost)}</td>
              <td class="num svc">${fmtMoneyPlain(t.service_cost || 0)}</td>
              <td class="num">${fmtMoneyPlain(t.other_maintenance_cost)}</td>
              <td class="num">${fmtMoneyPlain(t.total_maintenance_cost)}</td>
              <td class="num rev">${fmtMoneyPlain(t.hiring_revenue)}</td>
              <td class="num pos">${fmtMoneyPlain(sp.active_fleet_net_profit)}</td>
              <td class="num neg">${fmtMoneyPlain(sp.idle_repair_drain)}</td>
              <td class="num ${t.net_profit_excl_fuel >= 0 ? 'pos' : 'neg'}">${fmtMoneyPlain(t.net_profit_excl_fuel)}</td>
              <td class="num">${fmtPct(t.profit_margin_pct)}</td>
              <td class="num fuel-grand">${fmtMoneyPlain(t.fuel_cost)} (${fmtNum(t.fuel_litres, 0)}L)</td>
            </tr>
          </tfoot>
        </table>
      </div>
    `;
  }

  // --- SECTION 2: Section-wise Financial Summary ---
  const part2Html = `
    <div class="section-block">
      <div class="section-hdr part-hdr">
        <h2>SECTION 2 — ${escHtml(groupNoun)}-wise Financial Summary (Excl. Fuel)</h2>
        <span class="hdr-tag">${part_2_sections.length} ${escHtml(groupNoun)}(s) · Currency: LKR (Rs)</span>
      </div>
      <table class="rpt-table compact">
        <thead>
          <tr>
            <th style="width:24px">#</th>
            <th>${escHtml(groupNoun)}</th>
            <th class="num">Act / Idle</th>
            <th class="num">General</th>
            <th class="num">Hose</th>
            <th class="num">Service</th>
            <th class="num">Other Maint</th>
            <th class="num">Total Maint</th>
            <th class="num">Hiring Rev</th>
            <th class="num">Active Net</th>
            <th class="num">Idle Drain</th>
            <th class="num">Overall Net</th>
            <th class="num">Margin</th>
            <th class="num fuel-head">⛽ Fuel (Sep.)</th>
          </tr>
        </thead>
        <tbody>
          ${part_2_sections.length ? part_2_sections.map((s, idx) => {
            const ssp = s.financial_split || {};
            const sc = ssp.counts || {};
            const isOverheadRow = Boolean(s.is_unallocated && s.code === 'UNALLOCATED');
            const isProjGroup = opts.group_by === 'project' && !isOverheadRow;
            const emptySiteTag = isProjGroup && s.is_empty_site_currently && (s.active_vehicle_count || 0) > 0
              ? ' <span class="site-pill empty">Empty Site (Historical)</span>'
              : '';
            const curHistSub = isProjGroup
              ? `<div class="muted">${Number(s.current_vehicle_count || 0)} cur${Number(s.transferred_out_vehicle_count || 0) > 0 ? ` · ${Number(s.transferred_out_vehicle_count)} transferred-out` : ''}</div>`
              : '';
            return `
              <tr class="${isOverheadRow ? 'unalloc-row' : ''}">
                <td class="num muted">${idx + 1}</td>
                <td><b>${escHtml(s.name)}</b> <span class="code-tag">${escHtml(s.code)}</span>${emptySiteTag}${curHistSub}</td>
                <td class="num">${isOverheadRow ? 'Overhead' : `${sc.active_earning || 0} / ${sc.idle_cost_drain || 0}`}</td>
                <td class="num">${fmtMoneyPlain(s.general_repair_cost)}</td>
                <td class="num hose">${fmtMoneyPlain(s.hose_repair_cost)}</td>
                <td class="num svc">${fmtMoneyPlain(s.service_cost || 0)}</td>
                <td class="num">${fmtMoneyPlain(s.other_maintenance_cost)}</td>
                <td class="num"><b>${fmtMoneyPlain(s.total_maintenance_cost)}</b></td>
                <td class="num rev">${fmtMoneyPlain(s.hiring_revenue)}</td>
                <td class="num pos">${isOverheadRow ? '—' : fmtMoneyPlain(ssp.active_fleet_net_profit || 0)}</td>
                <td class="num ${(ssp.idle_repair_drain || 0) > 0 ? 'neg' : 'muted'}">${isOverheadRow ? '—' : fmtMoneyPlain(ssp.idle_repair_drain || 0)}</td>
                <td class="num ${s.net_profit_excl_fuel >= 0 ? 'pos' : 'neg'}"><b>${fmtMoneyPlain(s.net_profit_excl_fuel)}</b></td>
                <td class="num">${fmtPct(s.profit_margin_pct)}</td>
                <td class="num fuel-cell">${fmtMoneyPlain(s.fuel_cost)}${s.fuel_litres > 0 ? ` <span class="muted">(${fmtNum(s.fuel_litres, 0)}L)</span>` : ''}</td>
              </tr>
            `;
          }).join('') : `<tr><td colspan="14" class="empty-cell">${siteCtx && siteCtx.project_name ? `No financial activity recorded for ${escHtml(siteCtx.project_name)} in ${escHtml(meta.period.label)}.` : 'No financial activity recorded for this scope and period.'}</td></tr>`}
        </tbody>
        <tfoot>
          <tr class="grand-row">
            <td colspan="2">GRAND TOTAL</td>
            <td class="num">${sp.counts.active_earning} / ${sp.counts.idle_cost_drain}</td>
            <td class="num">${fmtMoneyPlain(t.general_repair_cost)}</td>
            <td class="num hose">${fmtMoneyPlain(t.hose_repair_cost)}</td>
            <td class="num svc">${fmtMoneyPlain(t.service_cost || 0)}</td>
            <td class="num">${fmtMoneyPlain(t.other_maintenance_cost)}</td>
            <td class="num">${fmtMoneyPlain(t.total_maintenance_cost)}</td>
            <td class="num rev">${fmtMoneyPlain(t.hiring_revenue)}</td>
            <td class="num pos">${fmtMoneyPlain(sp.active_fleet_net_profit)}</td>
            <td class="num neg">${fmtMoneyPlain(sp.idle_repair_drain)}</td>
            <td class="num ${t.net_profit_excl_fuel >= 0 ? 'pos' : 'neg'}">${fmtMoneyPlain(t.net_profit_excl_fuel)}</td>
            <td class="num">${fmtPct(t.profit_margin_pct)}</td>
            <td class="num fuel-grand">${fmtMoneyPlain(t.fuel_cost)} (${fmtNum(t.fuel_litres, 0)}L)</td>
          </tr>
        </tfoot>
      </table>
    </div>
  `;

  // --- SECTION 3: Vehicle-wise Summary (3A Active Earning | 3B Idle/Non-Hiring Cost Drain | 3C Fuel-Only & Unallocated) ---
  const activeRows = [];
  for (const grp of part_3_vehicles.active_earning_groups) {
    activeRows.push(`<tr class="group-banner-row"><td colspan="12">${escHtml(grp.name)} <span class="code-tag">${escHtml(grp.code)}</span> — ${grp.vehicles.length} Active Earning vehicle(s)</td></tr>`);
    for (const v of grp.vehicles) {
      activeRows.push(`
        <tr class="${v.is_transferred_out ? 'transferred-row' : ''}">
          <td><b>${escHtml(v.code)}</b>${v.registration && v.registration !== v.code ? ` <span class="muted">(${escHtml(v.registration)})</span>` : ''}</td>
          <td class="muted">${escHtml([v.brand, v.type].filter(Boolean).join(' ') || '—')}</td>
          <td>${siteStatusCellHtml(v, hasSiteFilter)}</td>
          <td class="num">${fmtMoneyPlain(v.general_repair_cost)}</td>
          <td class="num hose">${fmtMoneyPlain(v.hose_repair_cost)}</td>
          <td class="num svc">${fmtMoneyPlain(v.service_cost || 0)}</td>
          <td class="num">${fmtMoneyPlain(v.other_maintenance_cost)}</td>
          <td class="num"><b>${fmtMoneyPlain(v.total_maintenance_cost)}</b></td>
          <td class="num rev"><b>${fmtMoneyPlain(v.hiring_revenue)}</b></td>
          <td class="num ${v.net_profit_excl_fuel >= 0 ? 'pos' : 'neg'}"><b>${fmtMoneyPlain(v.net_profit_excl_fuel)}</b></td>
          <td class="num">${fmtPct(v.profit_margin_pct)}</td>
          <td class="num fuel-cell">${fmtMoneyPlain(v.fuel_cost)}${v.fuel_litres > 0 ? ` <span class="muted">(${fmtNum(v.fuel_litres, 0)}L)</span>` : ''}</td>
        </tr>
      `);
    }
    const sub = grp.subtotal;
    activeRows.push(`
      <tr class="subtotal-row">
        <td colspan="3">Subtotal — ${escHtml(grp.name)} (${grp.vehicles.length} active)</td>
        <td class="num">${fmtMoneyPlain(sub.general_repair_cost)}</td>
        <td class="num hose">${fmtMoneyPlain(sub.hose_repair_cost)}</td>
        <td class="num svc">${fmtMoneyPlain(sub.service_cost || 0)}</td>
        <td class="num">${fmtMoneyPlain(sub.other_maintenance_cost)}</td>
        <td class="num">${fmtMoneyPlain(sub.total_maintenance_cost)}</td>
        <td class="num rev">${fmtMoneyPlain(sub.hiring_revenue)}</td>
        <td class="num ${sub.net_profit_excl_fuel >= 0 ? 'pos' : 'neg'}">${fmtMoneyPlain(sub.net_profit_excl_fuel)}</td>
        <td class="num">${fmtPct(sub.profit_margin_pct)}</td>
        <td class="num fuel-cell">${fmtMoneyPlain(sub.fuel_cost)}</td>
      </tr>
    `);
  }

  const aSub = part_3_vehicles.active_earning_subtotal;
  const iSub = part_3_vehicles.idle_cost_drain_subtotal;
  const fSub = part_3_vehicles.fuel_only_subtotal;
  const uRow = part_3_vehicles.unallocated_row;

  const part3Html = `
    <div class="section-block page-break-before">
      <div class="section-hdr part-hdr">
        <h2>SECTION 3 — Vehicle-wise Financial Summary (Active Earning vs. Idle / Non-Hiring Cost Drain)</h2>
        <span class="hdr-tag">${stats.active_earning_count} Active · ${stats.idle_cost_drain_count} Idle Cost Drain · ${stats.fuel_only_count} Fuel-Only</span>
      </div>

      <div class="sub-block">
        <div class="section-hdr"><h3>3A. Active Earning Vehicles (Hiring Revenue &gt; 0) — ${stats.active_earning_count} Vehicle(s)</h3><span class="hdr-tag pos">Active Net: ${fmtMoney(aSub.net_profit_excl_fuel)}</span></div>
        <table class="rpt-table compact">
          <thead>
            <tr>
              <th>Vehicle / Asset</th><th>Brand / Type</th><th>${hasSiteFilter ? 'Site Status' : 'Site / Project'}</th>
              <th class="num">General</th><th class="num">Hose</th><th class="num">Service</th><th class="num">Other Maint</th><th class="num">Total Maint</th>
              <th class="num">Hiring Rev</th><th class="num">Net (Excl. Fuel)</th><th class="num">Margin</th><th class="num fuel-head">⛽ Fuel (Sep.)</th>
            </tr>
          </thead>
          <tbody>
            ${activeRows.length ? activeRows.join('') : '<tr><td colspan="12" class="empty-cell">No active earning vehicles in this period.</td></tr>'}
          </tbody>
          <tfoot>
            <tr class="subtotal-row">
              <td colspan="3"><b>ACTIVE EARNING FLEET TOTAL (${aSub.vehicle_count})</b></td>
              <td class="num"><b>${fmtMoneyPlain(aSub.general_repair_cost)}</b></td>
              <td class="num hose"><b>${fmtMoneyPlain(aSub.hose_repair_cost)}</b></td>
              <td class="num svc"><b>${fmtMoneyPlain(aSub.service_cost || 0)}</b></td>
              <td class="num"><b>${fmtMoneyPlain(aSub.other_maintenance_cost)}</b></td>
              <td class="num"><b>${fmtMoneyPlain(aSub.total_maintenance_cost)}</b></td>
              <td class="num rev"><b>${fmtMoneyPlain(aSub.hiring_revenue)}</b></td>
              <td class="num ${aSub.net_profit_excl_fuel >= 0 ? 'pos' : 'neg'}"><b>${fmtMoneyPlain(aSub.net_profit_excl_fuel)}</b></td>
              <td class="num"><b>${fmtPct(aSub.profit_margin_pct)}</b></td>
              <td class="num fuel-cell"><b>${fmtMoneyPlain(aSub.fuel_cost)}</b></td>
            </tr>
          </tfoot>
        </table>
      </div>

      <div class="sub-block">
        <div class="section-hdr drain-hdr">
          <h3>3B. Idle / Non-Hiring Cost-Drain Vehicles (Rs 0 Hiring Revenue, Maintenance &gt; 0) — ${stats.idle_cost_drain_count} Vehicle(s)</h3>
          <span class="hdr-tag neg">Maintenance Drain: ${fmtMoney(iSub.total_maintenance_cost)}</span>
        </div>
        <table class="rpt-table compact">
          <thead>
            <tr>
              <th>Vehicle / Asset</th><th>Operational Status</th><th>Fleet Role</th><th>Section / ${hasSiteFilter ? 'Site Status' : 'Site'}</th>
              <th class="num">General</th><th class="num">Hose</th><th class="num">Service</th><th class="num">Other Maint</th><th class="num">Maintenance Drain</th>
              <th class="num">Hiring Rev</th><th class="num fuel-head">⛽ Fuel (Sep.)</th>
            </tr>
          </thead>
          <tbody>
            ${part_3_vehicles.idle_cost_drain_vehicles.length ? part_3_vehicles.idle_cost_drain_vehicles.map((v) => {
              const ws = v.working_signals || {};
              return `
                <tr class="${v.operational_status === 'WORKING_UNBILLED' ? 'warn-row' : 'drain-row'}">
                  <td><b>${escHtml(v.code)}</b>${v.registration && v.registration !== v.code ? ` <span class="muted">(${escHtml(v.registration)})</span>` : ''}<div class="muted">${escHtml([v.brand, v.type].filter(Boolean).join(' '))}</div></td>
                  <td>${opBadgeHtml(v.operational_status)}</td>
                  <td>${escHtml(ROLE_LABELS[v.fleet_role] || v.fleet_role)}</td>
                  <td>${escHtml(v.section_name)}<div>${siteStatusCellHtml(v, hasSiteFilter)}</div></td>
                  <td class="num">${fmtMoneyPlain(v.general_repair_cost)}</td>
                  <td class="num hose">${fmtMoneyPlain(v.hose_repair_cost)}</td>
                  <td class="num svc">${fmtMoneyPlain(v.service_cost || 0)}</td>
                  <td class="num">${fmtMoneyPlain(v.other_maintenance_cost)}</td>
                  <td class="num neg"><b>${fmtMoneyPlain(v.total_maintenance_cost)}</b></td>
                  <td class="num muted">0.00</td>
                  <td class="num fuel-cell">${fmtMoneyPlain(v.fuel_cost)}${v.fuel_litres > 0 ? ` <span class="muted">(${fmtNum(v.fuel_litres, 0)}L / ${ws.fuel_slips || 0}x)</span>` : ''}</td>
                </tr>
              `;
            }).join('') : '<tr><td colspan="11" class="empty-cell">No 0-revenue vehicles incurred maintenance cost in this period.</td></tr>'}
          </tbody>
          <tfoot>
            <tr class="subtotal-row">
              <td colspan="4"><b>IDLE / NON-HIRING MAINTENANCE DRAIN TOTAL (${iSub.vehicle_count})</b></td>
              <td class="num"><b>${fmtMoneyPlain(iSub.general_repair_cost)}</b></td>
              <td class="num hose"><b>${fmtMoneyPlain(iSub.hose_repair_cost)}</b></td>
              <td class="num svc"><b>${fmtMoneyPlain(iSub.service_cost || 0)}</b></td>
              <td class="num"><b>${fmtMoneyPlain(iSub.other_maintenance_cost)}</b></td>
              <td class="num neg"><b>${fmtMoneyPlain(iSub.total_maintenance_cost)}</b></td>
              <td class="num muted"><b>0.00</b></td>
              <td class="num fuel-cell"><b>${fmtMoneyPlain(iSub.fuel_cost)}</b></td>
            </tr>
          </tfoot>
        </table>
      </div>

      ${(part_3_vehicles.fuel_only_vehicles.length || uRow) ? `
        <div class="sub-block">
          <div class="section-hdr">
            <h3>3C. Fleet Reconciliation Bridge (Unallocated Workshop Overhead &amp; Fuel-Only Vehicles)</h3>
            <span class="hdr-tag">Ensures 100% Reconciliation with Section 1 &amp; 2</span>
          </div>
          <table class="rpt-table compact">
            <thead>
              <tr>
                <th>Category</th><th class="num">Count</th><th class="num">General</th><th class="num">Hose</th><th class="num">Service</th><th class="num">Other Maint</th>
                <th class="num">Total Maint</th><th class="num">Hiring Rev</th><th class="num">Net (Excl. Fuel)</th><th class="num fuel-head">⛽ Fuel (Sep.)</th>
              </tr>
            </thead>
            <tbody>
              <tr><td>3A. Active Earning Fleet</td><td class="num">${aSub.vehicle_count}</td><td class="num">${fmtMoneyPlain(aSub.general_repair_cost)}</td><td class="num hose">${fmtMoneyPlain(aSub.hose_repair_cost)}</td><td class="num svc">${fmtMoneyPlain(aSub.service_cost || 0)}</td><td class="num">${fmtMoneyPlain(aSub.other_maintenance_cost)}</td><td class="num"><b>${fmtMoneyPlain(aSub.total_maintenance_cost)}</b></td><td class="num rev"><b>${fmtMoneyPlain(aSub.hiring_revenue)}</b></td><td class="num pos"><b>${fmtMoneyPlain(aSub.net_profit_excl_fuel)}</b></td><td class="num fuel-cell">${fmtMoneyPlain(aSub.fuel_cost)}</td></tr>
              <tr class="drain-row"><td>3B. Idle / Non-Hiring Cost-Drain Fleet</td><td class="num">${iSub.vehicle_count}</td><td class="num">${fmtMoneyPlain(iSub.general_repair_cost)}</td><td class="num hose">${fmtMoneyPlain(iSub.hose_repair_cost)}</td><td class="num svc">${fmtMoneyPlain(iSub.service_cost || 0)}</td><td class="num">${fmtMoneyPlain(iSub.other_maintenance_cost)}</td><td class="num neg"><b>${fmtMoneyPlain(iSub.total_maintenance_cost)}</b></td><td class="num muted">0.00</td><td class="num neg"><b>${fmtMoneyPlain(iSub.net_profit_excl_fuel)}</b></td><td class="num fuel-cell">${fmtMoneyPlain(iSub.fuel_cost)}</td></tr>
              ${part_3_vehicles.fuel_only_vehicles.length ? `<tr><td>Fuel-Only Vehicles / Site Transfers (Rs 0 Rev, Rs 0 Maint)</td><td class="num">${fSub.vehicle_count}</td><td class="num muted">0.00</td><td class="num muted">0.00</td><td class="num muted">0.00</td><td class="num muted">0.00</td><td class="num muted">0.00</td><td class="num muted">0.00</td><td class="num muted">0.00</td><td class="num fuel-cell"><b>${fmtMoneyPlain(fSub.fuel_cost)}</b> (${fmtNum(fSub.fuel_litres, 0)}L)</td></tr>` : ''}
              ${uRow ? `<tr class="unalloc-row"><td>Unallocated Workshop Overhead (No Vehicle Link)</td><td class="num">—</td><td class="num">${fmtMoneyPlain(uRow.general_repair_cost)}</td><td class="num hose">${fmtMoneyPlain(uRow.hose_repair_cost)}</td><td class="num svc">${fmtMoneyPlain(uRow.service_cost || 0)}</td><td class="num">${fmtMoneyPlain(uRow.other_maintenance_cost)}</td><td class="num"><b>${fmtMoneyPlain(uRow.total_maintenance_cost)}</b></td><td class="num">${fmtMoneyPlain(uRow.hiring_revenue)}</td><td class="num neg"><b>${fmtMoneyPlain(uRow.net_profit_excl_fuel)}</b></td><td class="num fuel-cell">${fmtMoneyPlain(uRow.fuel_cost)}</td></tr>` : ''}
            </tbody>
            <tfoot>
              <tr class="grand-row">
                <td>GRAND TOTAL (OVERALL FLEET)</td><td class="num">${stats.vehicles_count}</td>
                <td class="num">${fmtMoneyPlain(t.general_repair_cost)}</td><td class="num hose">${fmtMoneyPlain(t.hose_repair_cost)}</td><td class="num svc">${fmtMoneyPlain(t.service_cost || 0)}</td><td class="num">${fmtMoneyPlain(t.other_maintenance_cost)}</td>
                <td class="num">${fmtMoneyPlain(t.total_maintenance_cost)}</td><td class="num rev">${fmtMoneyPlain(t.hiring_revenue)}</td>
                <td class="num ${t.net_profit_excl_fuel >= 0 ? 'pos' : 'neg'}">${fmtMoneyPlain(t.net_profit_excl_fuel)}</td>
                <td class="num fuel-grand">${fmtMoneyPlain(t.fuel_cost)} (${fmtNum(t.fuel_litres, 0)}L)</td>
              </tr>
            </tfoot>
          </table>
        </div>
      ` : ''}
    </div>
  `;

  // --- SECTION 4: Vehicle-wise Detailed Breakdown (Itemized Maintenance + Service + Hiring + Boxed Separate Fuel Log) ---
  let part4Html = '';
  if (opts.include_part_c) {
    const vehicleCards = part_4_details.map((v, vIdx) => {
      const s = v.summary;
      const gRows = v.general_repairs || [];
      const hRows = v.hose_repairs || [];
      const svRows = v.service_records || [];
      const oRows = v.other_maintenance || [];
      const rRows = v.hiring_revenue || [];
      const fRows = v.fuel_logs || [];
      const fRollup = v.fuel_monthly_rollup || [];
      const useFuelRollup = opts.fuel_detail_mode === 'monthly_rollup';

      const genTable = gRows.length ? `
        <div class="sub-ledger">
          <div class="sub-ledger-title">1. General Repairs (${gRows.length} item${gRows.length === 1 ? '' : 's'} · ${fmtMoney(s.general_repair_cost)})</div>
          <table class="rpt-table micro">
            <thead><tr><th style="width:66px">Date</th><th style="width:94px">Stream</th><th style="width:88px">Ref / Job #</th><th style="width:105px">Site</th><th>Description</th><th class="num" style="width:42px">Qty</th><th class="num" style="width:74px">Labour</th><th class="num" style="width:74px">Parts</th><th class="num" style="width:70px">Oil</th><th class="num" style="width:82px">Total (Rs)</th></tr></thead>
            <tbody>
              ${gRows.map((g) => `<tr><td class="mono">${escHtml(g.date)}</td><td>${escHtml(g.source)}</td><td class="mono"><b>${escHtml(g.ref)}</b></td><td class="muted">${escHtml(g.project_name || '—')}</td><td>${escHtml(g.description)}</td><td class="num">${fmtNum(g.qty, 1)}</td><td class="num">${g.labour_cost ? fmtMoneyPlain(g.labour_cost) : '—'}</td><td class="num">${g.parts_cost ? fmtMoneyPlain(g.parts_cost) : '—'}</td><td class="num">${g.oil_cost ? fmtMoneyPlain(g.oil_cost) : '—'}</td><td class="num"><b>${fmtMoneyPlain(g.total_cost)}</b></td></tr>`).join('')}
            </tbody>
          </table>
        </div>
      ` : '';

      const hoseTable = hRows.length ? `
        <div class="sub-ledger">
          <div class="sub-ledger-title">2. Hose Repairs (${hRows.length} invoice${hRows.length === 1 ? '' : 's'} · ${fmtMoney(s.hose_repair_cost)})</div>
          <table class="rpt-table micro">
            <thead><tr><th style="width:66px">Date</th><th style="width:96px">Invoice #</th><th style="width:105px">Site</th><th style="width:100px">Verification</th><th>Hose Items</th><th class="num" style="width:76px">Our Cost</th><th class="num" style="width:76px">Billed</th><th class="num" style="width:82px">Effective (Rs)</th></tr></thead>
            <tbody>
              ${hRows.map((h) => `<tr><td class="mono">${escHtml(h.date)}</td><td class="mono"><b>${escHtml(h.invoice_no)}</b></td><td class="muted">${escHtml(h.project_name || '—')}</td><td>${escHtml(h.cost_status)}${h.is_warranty ? ' [W]' : ''}</td><td>${escHtml(h.items_summary)}</td><td class="num">${fmtMoneyPlain(h.our_cost)}</td><td class="num">${fmtMoneyPlain(h.billed_amount)}</td><td class="num hose"><b>${fmtMoneyPlain(h.effective_cost)}</b></td></tr>`).join('')}
            </tbody>
          </table>
        </div>
      ` : '';

      const serviceTable = svRows.length ? `
        <div class="sub-ledger">
          <div class="sub-ledger-title svc">3. Service Records (${svRows.length} service${svRows.length === 1 ? '' : 's'} · ${fmtMoney(s.service_cost || 0)})</div>
          <table class="rpt-table micro">
            <thead><tr><th style="width:64px">Date</th><th style="width:86px">Job / Inv #</th><th style="width:96px">Site</th><th style="width:98px">Service Type</th><th>Performed By / Meter</th><th class="num" style="width:64px">Oils</th><th class="num" style="width:64px">Filters</th><th class="num" style="width:60px">Parts</th><th class="num" style="width:66px">Lab/Sun</th><th class="num" style="width:66px">External</th><th class="num" style="width:80px">Total (Rs)</th></tr></thead>
            <tbody>
              ${svRows.map((sv) => `<tr><td class="mono">${escHtml(sv.date)}</td><td class="mono"><b>${escHtml(sv.ref)}</b>${sv.invoice_no ? `<div class="muted">${escHtml(sv.invoice_no)}</div>` : ''}</td><td class="muted">${escHtml(sv.project_name || sv.site_location || '—')}</td><td><b>${escHtml(sv.service_type)}</b></td><td>${escHtml(sv.performed_by_label)}${sv.meter_display && sv.meter_display !== '—' ? ` <span class="muted">· ${escHtml(sv.meter_display)}</span>` : ''}</td><td class="num">${sv.oils_cost ? fmtMoneyPlain(sv.oils_cost) : '—'}</td><td class="num">${sv.filters_cost ? fmtMoneyPlain(sv.filters_cost) : '—'}</td><td class="num">${sv.service_parts_cost ? fmtMoneyPlain(sv.service_parts_cost) : '—'}</td><td class="num">${sv.labour_sundry_cost ? fmtMoneyPlain(sv.labour_sundry_cost) : '—'}</td><td class="num">${sv.external_service_charge ? fmtMoneyPlain(sv.external_service_charge) : '—'}</td><td class="num svc"><b>${fmtMoneyPlain(sv.total_cost)}</b></td></tr>`).join('')}
            </tbody>
          </table>
        </div>
      ` : '';

      const otherTable = oRows.length ? `
        <div class="sub-ledger">
          <div class="sub-ledger-title">4. Other Maintenance Costs — Tyre/Battery, General &amp; External (${oRows.length} item${oRows.length === 1 ? '' : 's'} · ${fmtMoney(s.other_maintenance_cost)})</div>
          <table class="rpt-table micro">
            <thead><tr><th style="width:66px">Date</th><th style="width:100px">Stream</th><th style="width:88px">Ref</th><th style="width:105px">Site</th><th>Category &amp; Description</th><th class="num" style="width:45px">Qty</th><th class="num" style="width:82px">Total (Rs)</th></tr></thead>
            <tbody>
              ${oRows.map((o) => `<tr><td class="mono">${escHtml(o.date)}</td><td>${escHtml(o.source)}</td><td class="mono"><b>${escHtml(o.ref)}</b></td><td class="muted">${escHtml(o.project_name || '—')}</td><td>${escHtml(o.description)}${o.category ? ` <span class="muted">[${escHtml(o.category)}]</span>` : ''}</td><td class="num">${fmtNum(o.qty, 1)}</td><td class="num"><b>${fmtMoneyPlain(o.total_cost)}</b></td></tr>`).join('')}
            </tbody>
          </table>
        </div>
      ` : '';

      const hireTable = rRows.length ? `
        <div class="sub-ledger">
          <div class="sub-ledger-title">5. Hiring Revenue Records (${rRows.length} bill${rRows.length === 1 ? '' : 's'} · ${fmtMoney(s.hiring_revenue)})</div>
          <table class="rpt-table micro">
            <thead><tr><th style="width:64px">Period</th><th style="width:104px">Invoice / Ref</th><th>Project / Site</th><th style="width:68px">Basis</th><th style="width:66px">Status</th><th class="num" style="width:54px">Units</th><th class="num" style="width:76px">Rate</th><th class="num" style="width:74px">BD/CN Ded</th><th class="num" style="width:88px">Hiring Rev (Rs)</th></tr></thead>
            <tbody>
              ${rRows.map((r) => `<tr><td class="mono">${escHtml(r.month || r.date)}</td><td class="mono"><b>${escHtml(r.invoice_no)}</b></td><td>${escHtml(r.project_name)}</td><td>${escHtml(r.rate_basis)}</td><td>${escHtml(r.status)}</td><td class="num">${fmtNum(r.billable_units, 1)}</td><td class="num">${fmtMoneyPlain(r.rate)}</td><td class="num">${(r.breakdown_deduction + r.credit_notes) > 0 ? '−' + fmtMoneyPlain(r.breakdown_deduction + r.credit_notes) : '—'}</td><td class="num rev"><b>${fmtMoneyPlain(r.hiring_revenue)}</b></td></tr>`).join('')}
            </tbody>
          </table>
        </div>
      ` : '';

      const fuelSection = fRows.length ? `
        <div class="veh-fuel-box">
          <div class="veh-fuel-title">⛽ Separate Fuel Log${useFuelRollup ? ' — Monthly Rollup' : ''} (Tracked Separately — NOT Deducted from Hiring Revenue) · ${fRows.length} slip${fRows.length === 1 ? '' : 's'} · ${fmtNum(s.fuel_litres, 1)} L · ${fmtMoney(s.fuel_cost)}</div>
          ${useFuelRollup ? `
            <table class="rpt-table micro">
              <thead><tr><th>Month</th><th class="num">Slips</th><th class="num">Total Litres</th><th class="num">Avg Rate / L</th><th class="num">Separate Fuel Cost (Rs)</th></tr></thead>
              <tbody>
                ${fRollup.map((m) => `<tr><td><b>${escHtml(m.label)}</b> <span class="mono muted">(${escHtml(m.month)})</span></td><td class="num">${m.slip_count}</td><td class="num">${fmtNum(m.litres, 2)} L</td><td class="num">${fmtMoneyPlain(m.avg_rate)}</td><td class="num"><b>${fmtMoneyPlain(m.total_cost)}</b></td></tr>`).join('')}
              </tbody>
            </table>
          ` : `
            <table class="rpt-table micro">
              <thead><tr><th style="width:66px">Date</th><th style="width:82px">Slip #</th><th style="width:102px">Site</th><th>Tank / Bowser</th><th style="width:82px">Fuel Type</th><th>Driver</th><th class="num" style="width:62px">Meter</th><th class="num" style="width:68px">Litres</th><th class="num" style="width:68px">Rate / L</th><th class="num" style="width:82px">Fuel Cost (Rs)</th></tr></thead>
              <tbody>
                ${fRows.map((f) => `<tr><td class="mono">${escHtml(f.date)}</td><td class="mono">${escHtml(f.issue_no)}</td><td class="muted">${escHtml(f.project_name || '—')}</td><td>${escHtml(f.tank_name)}</td><td>${escHtml(f.fuel_type)}</td><td class="muted">${escHtml(f.driver_name || '—')}</td><td class="num">${f.meter_reading != null ? fmtNum(f.meter_reading, 1) : '—'}</td><td class="num">${fmtNum(f.litres, 2)}</td><td class="num">${fmtMoneyPlain(f.rate_per_litre)}</td><td class="num"><b>${fmtMoneyPlain(f.total_cost)}</b></td></tr>`).join('')}
              </tbody>
            </table>
          `}
        </div>
      ` : '';

      const headSiteBadge = !v.is_unallocated
        ? (hasSiteFilter
          ? (v.is_transferred_out
            ? `<span class="site-pill transferred">↗ Transferred Out (Now: ${escHtml(v.current_project_name || 'Unassigned')})</span>`
            : '<span class="site-pill current">📍 Current at Site</span>')
          : (v.multi_site_in_period && (v.sites_visited || []).length > 1
            ? `<span class="site-pill multisite">🔀 ${v.sites_visited.length} Sites</span>`
            : ''))
        : '';

      return `
        <div class="veh-card">
          <div class="veh-card-head">
            <div>
              <span class="veh-idx">#${vIdx + 1}</span>
              <strong class="veh-code">${escHtml(v.code)}</strong>
              ${v.registration && v.registration !== v.code ? `<span class="veh-meta">Reg: ${escHtml(v.registration)}</span>` : ''}
              ${opBadgeHtml(v.operational_status)}
              ${headSiteBadge}
              <span class="veh-badge">${escHtml(v.section_name)}</span>
              <span class="veh-meta">${escHtml(ROLE_LABELS[v.fleet_role] || v.fleet_role)}${v.project_name ? ` · Site: ${escHtml(v.project_name)}` : ''}</span>
            </div>
            <div class="veh-head-pl ${s.net_profit_excl_fuel >= 0 ? 'pos' : 'neg'}">
              Net (Excl. Fuel): <strong>${fmtMoney(s.net_profit_excl_fuel)}</strong> (${fmtPct(s.profit_margin_pct)})
            </div>
          </div>
          ${genTable}
          ${hoseTable}
          ${serviceTable}
          ${otherTable}
          ${hireTable}
          <div class="veh-card-foot">
            <span>General: <b>${fmtMoney(s.general_repair_cost)}</b></span>
            <span>+ Hose: <b class="hose">${fmtMoney(s.hose_repair_cost)}</b></span>
            <span>+ Service: <b class="svc">${fmtMoney(s.service_cost || 0)}</b></span>
            <span>+ Other: <b>${fmtMoney(s.other_maintenance_cost)}</b></span>
            <span>= Total Maint: <b>${fmtMoney(s.total_maintenance_cost)}</b></span>
            <span>| Hiring Rev: <b class="rev">${fmtMoney(s.hiring_revenue)}</b></span>
            <span>| Net (Excl. Fuel): <b class="${s.net_profit_excl_fuel >= 0 ? 'pos' : 'neg'}">${fmtMoney(s.net_profit_excl_fuel)}</b></span>
          </div>
          ${fuelSection}
        </div>
      `;
    });

    part4Html = `
      <div class="section-block page-break-before">
        <div class="section-hdr part-hdr">
          <h2>SECTION 4 — Vehicle-wise Detailed Breakdown (Itemized Ledgers + Service Records + Separate Fuel Logs)</h2>
          <span class="hdr-tag">${part_4_details.length} Vehicle(s) · ${stats.general_rows} General · ${stats.hose_rows} Hose · ${stats.service_rows || 0} Service · ${stats.other_maint_rows} Other · ${stats.hire_rows} Hire · ${stats.fuel_rows} Fuel Slips</span>
        </div>
        ${vehicleCards.length ? vehicleCards.join('') : '<div class="empty-cell">No itemized vehicle records for this scope and period.</div>'}
      </div>
    `;
  }

  const diag = reconciliation.diagnostics || {};
  const unpricedTotal = (diag.unpriced_job_parts || 0) + (diag.unpriced_direct_issues || 0) +
    (diag.unpriced_oil_issues || 0) + (diag.unpriced_general_issues || 0) +
    (diag.unpriced_tyre_battery || 0) + (diag.unpriced_labour_lines || 0);
  const anomCount = (diag.date_anomalies || []).length;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escHtml(meta.title)} — ${escHtml(meta.company_name)}</title>
<style>
  @page { size: A4 landscape; margin: 10mm 11mm; }
  * { box-sizing: border-box; }
  body { font-family: 'Segoe UI', Arial, Helvetica, sans-serif; color: #0f172a; background: #fff; font-size: 10.2px; line-height: 1.36; margin: 0; padding: 0; }
  .toolbar { position: sticky; top: 0; z-index: 20; display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 10px 16px; background: #0f172a; color: #f8fafc; border-bottom: 3px solid #2563eb; }
  .toolbar-left { font-size: 12px; }
  .toolbar-actions { display: flex; gap: 8px; }
  .btn-print { background: #2563eb; color: #fff; border: none; border-radius: 6px; padding: 7px 14px; font-weight: 700; font-size: 12.5px; cursor: pointer; }
  .btn-close { background: #334155; color: #e2e8f0; border: 1px solid #475569; border-radius: 6px; padding: 7px 12px; font-weight: 600; font-size: 12px; cursor: pointer; }
  .doc-wrap { max-width: 1180px; margin: 0 auto; padding: 14px 16px 24px; }
  .letterhead { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; border-bottom: 2.5px solid #0f172a; padding-bottom: 9px; margin-bottom: 11px; }
  .company-name { font-size: 18px; font-weight: 800; color: #0f172a; }
  .company-div { font-size: 10.5px; color: #475569; font-weight: 600; margin-top: 1px; }
  .report-title { font-size: 14px; font-weight: 800; color: #1e40af; margin-top: 5px; }
  .meta-right { text-align: right; font-size: 9.8px; color: #334155; line-height: 1.48; }
  .type-pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 9px; font-weight: 800; text-transform: uppercase; letter-spacing: .04em; background: ${meta.report_type === 'year_end' ? '#dbeafe' : '#f1f5f9'}; color: ${meta.report_type === 'year_end' ? '#1e40af' : '#334155'}; border: 1px solid ${meta.report_type === 'year_end' ? '#93c5fd' : '#cbd5e1'}; }

  .kpi-strip { display: grid; grid-template-columns: repeat(6, 1fr); gap: 8px; margin-bottom: 10px; }
  .kpi-box { border: 1px solid #cbd5e1; border-top: 3px solid #64748b; border-radius: 5px; padding: 7px 8px; background: #f8fafc; }
  .kpi-box.rev { border-top-color: #2563eb; }
  .kpi-box.maint { border-top-color: #d97706; }
  .kpi-box.act-pos { border-top-color: #059669; background: #ecfdf5; }
  .kpi-box.drain { border-top-color: #dc2626; background: #fef2f2; }
  .kpi-box.net-pos { border-top-color: #047857; background: #ecfdf5; }
  .kpi-box.net-neg { border-top-color: #b91c1c; background: #fef2f2; }
  .kpi-box.fuel-sep { border: 1.5px dashed #0284c7; border-top: 3px solid #0284c7; background: #f0f9ff; }
  .kpi-lbl { font-size: 8.2px; font-weight: 800; text-transform: uppercase; color: #475569; letter-spacing: .03em; }
  .kpi-val { font-size: 13px; font-weight: 800; margin-top: 2px; font-variant-numeric: tabular-nums; }
  .kpi-sub { font-size: 8.2px; color: #64748b; margin-top: 2px; }

  .waterfall-bar {
    display: flex; flex-wrap: wrap; gap: 10px; justify-content: space-between; align-items: center;
    padding: 7px 11px; border-radius: 5px; background: #eef2ff; border: 1px solid #c7d2fe;
    font-size: 9.8px; margin-bottom: 12px;
  }

  .section-block { margin-bottom: 15px; }
  .sub-block { margin-bottom: 12px; }
  .page-break-before { page-break-before: always; break-before: page; }
  .section-hdr { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 1.5px solid #cbd5e1; padding-bottom: 3px; margin-bottom: 6px; }
  .section-hdr.part-hdr { border-bottom: 2px solid #1e3a8a; }
  .section-hdr.drain-hdr { border-bottom-color: #dc2626; }
  .section-hdr h2 { font-size: 12.2px; font-weight: 800; margin: 0; color: #1e3a8a; }
  .section-hdr h3 { font-size: 11px; font-weight: 800; margin: 0; color: #0f172a; }
  .section-hdr.drain-hdr h3 { color: #b91c1c; }
  .hdr-tag { font-size: 9.2px; color: #475569; font-weight: 700; }

  table.rpt-table { width: 100%; border-collapse: collapse; font-size: 9.2px; }
  table.rpt-table.compact { font-size: 8.7px; }
  table.rpt-table.micro { font-size: 8.3px; }
  table.rpt-table th, table.rpt-table td { border: 1px solid #cbd5e1; padding: 3.5px 5.5px; vertical-align: top; }
  table.rpt-table th { background: #eef2f7; font-weight: 700; text-align: left; color: #1e293b; white-space: nowrap; }
  table.rpt-table td.num, table.rpt-table th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  table.rpt-table .mono { font-family: Consolas, 'Courier New', monospace; font-size: 8.5px; white-space: nowrap; }
  .fuel-head { background: #e0f2fe !important; border-left: 2px solid #0284c7 !important; color: #0369a1 !important; }
  .fuel-cell { background: #f0f9ff; border-left: 2px solid #7dd3fc; color: #0369a1; }
  .fuel-grand { background: #0c4a6e !important; border-left: 2px solid #38bdf8 !important; color: #e0f2fe !important; }
  .fuel-memo-row td { background: #f0f9ff; color: #0369a1; border-top: 1.5px dashed #0284c7; }
  .group-banner-row td { background: #e2e8f0; font-weight: 800; color: #0f172a; padding: 4px 6px; }
  .subtotal-row td { background: #f1f5f9; font-weight: 700; border-top: 1.5px solid #94a3b8; }
  .unalloc-row td { background: #fffbeb; }
  .drain-row td { background: #fef2f2; }
  .warn-row td { background: #fffbeb; }
  .grand-row td { background: #0f172a; color: #fff; font-weight: 800; border-color: #0f172a; }
  .grand-row td.pos { color: #6ee7b7; }
  .grand-row td.neg { color: #fca5a5; }
  .grand-row td.rev { color: #93c5fd; }
  .grand-row td.hose { color: #ddd6fe; }
  .grand-row td.svc { color: #5eead4; }
  .pos { color: #047857; }
  .neg { color: #b91c1c; }
  .rev { color: #1d4ed8; }
  .hose { color: #6d28d9; }
  .svc { color: #0f766e; }
  .sky { color: #0369a1; }
  .muted { color: #64748b; }
  .code-tag { display: inline-block; font-size: 7.8px; font-weight: 700; padding: 1px 4px; border-radius: 3px; background: #e2e8f0; color: #334155; margin-left: 3px; }
  .op-pill { display: inline-block; font-size: 8px; font-weight: 800; padding: 1px 6px; border-radius: 999px; white-space: nowrap; }
  .op-pill.ok { background: #dcfce7; color: #166534; }
  .op-pill.drain { background: #fee2e2; color: #991b1b; }
  .op-pill.warn { background: #fef3c7; color: #92400e; }
  .op-pill.info { background: #dbeafe; color: #1e40af; }
  .op-pill.muted { background: #e2e8f0; color: #475569; }
  .site-banner { border: 1px solid #93c5fd; border-left: 4px solid #2563eb; background: #eff6ff; border-radius: 5px; padding: 7px 10px; margin-bottom: 10px; font-size: 9.5px; color: #1e3a8a; line-height: 1.45; }
  .site-banner.amber { border-color: #fcd34d; border-left-color: #d97706; background: #fffbeb; color: #78350f; }
  .site-banner.red { border-color: #fca5a5; border-left-color: #dc2626; background: #fef2f2; color: #7f1d1d; }
  .site-banner.slate { border-color: #cbd5e1; border-left-color: #64748b; background: #f8fafc; color: #334155; }
  .site-pill { display: inline-block; font-size: 7.8px; font-weight: 800; padding: 1px 5.5px; border-radius: 999px; white-space: nowrap; margin-left: 3px; vertical-align: middle; }
  .site-pill.current { background: #dcfce7; color: #166534; border: 1px solid #86efac; }
  .site-pill.transferred { background: #fef3c7; color: #92400e; border: 1px solid #fcd34d; }
  .site-pill.multisite { background: #ede9fe; color: #5b21b6; border: 1px solid #c4b5fd; }
  .site-pill.empty { background: #fffbeb; color: #b45309; border: 1px dashed #f59e0b; margin-right: 4px; }
  .transferred-row td { background: #fffdf5; }
  .empty-cell { text-align: center; color: #64748b; padding: 10px; font-style: italic; }

  .veh-card { border: 1px solid #94a3b8; border-radius: 5px; margin-bottom: 11px; overflow: hidden; page-break-inside: avoid; break-inside: avoid-page; }
  .veh-card-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; background: #f1f5f9; border-bottom: 1px solid #cbd5e1; padding: 5px 9px; }
  .veh-idx { font-weight: 700; color: #64748b; margin-right: 4px; }
  .veh-code { font-size: 11px; color: #0f172a; margin-right: 5px; }
  .veh-meta { font-size: 9px; color: #475569; margin-left: 5px; }
  .veh-badge { display: inline-block; font-size: 8px; font-weight: 700; padding: 1px 5px; border-radius: 999px; background: #dbeafe; color: #1e40af; margin-left: 4px; }
  .veh-head-pl { font-size: 10px; }
  .sub-ledger { padding: 5px 8px 3px; }
  .sub-ledger-title { font-size: 9px; font-weight: 800; color: #334155; margin-bottom: 3px; }
  .veh-card-foot { display: flex; flex-wrap: wrap; gap: 9px; justify-content: flex-end; background: #f8fafc; border-top: 1.5px solid #cbd5e1; padding: 4.5px 9px; font-size: 9.2px; }
  .veh-fuel-box { background: #f0f9ff; border-top: 1.5px dashed #0284c7; padding: 5px 8px 6px; }
  .veh-fuel-title { font-size: 8.8px; font-weight: 800; color: #0369a1; margin-bottom: 3px; }

  .notes-box { border: 1px solid #cbd5e1; border-radius: 5px; background: #f8fafc; padding: 8px 11px; font-size: 8.8px; color: #334155; margin-top: 12px; page-break-inside: avoid; }
  .notes-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 3px 16px; margin-top: 4px; }
  .sig-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 28px; margin-top: 26px; page-break-inside: avoid; }
  .sig-col { text-align: center; }
  .sig-line { border-top: 1px dotted #334155; padding-top: 5px; font-weight: 700; font-size: 10px; }
  .sig-title { font-size: 8.8px; color: #475569; }

  @media print {
    .noprint { display: none !important; }
    .doc-wrap { max-width: none; padding: 0; }
    .veh-card { break-inside: auto; page-break-inside: auto; }
    .veh-card-head, .veh-card-foot, tr { break-inside: avoid; page-break-inside: avoid; }
    thead { display: table-header-group; }
  }
</style>
</head>
<body>
<div class="toolbar noprint">
  <div class="toolbar-left">
    <strong>${escHtml(meta.title)}</strong> · ${escHtml(meta.scope_label)} ·
    ${reconciliation.check.is_exact ? '✓ Reconciled to Rs 0.00 (Excl. Fuel)' : '⚠ Check Reconciliation'}
  </div>
  <div class="toolbar-actions">
    <button type="button" class="btn-print" data-print>🖨 Print / Save as PDF</button>
    <button type="button" class="btn-close" data-close-window>✕ Close</button>
  </div>
</div>
<script src="/js/dom-actions.js"></script>

<div class="doc-wrap">
  <div class="letterhead">
    <div>
      <div class="company-name">${escHtml(meta.company_name)}</div>
      <div class="company-div">${escHtml(meta.division)} · ${escHtml(meta.workshop_name)}</div>
      <div class="report-title">${escHtml(meta.title)}</div>
    </div>
    <div class="meta-right">
      <div><span class="type-pill">${meta.report_type === 'year_end' ? 'Year-End Financial Report' : 'Manual Period Report'}</span></div>
      <div><b>Period:</b> ${escHtml(meta.period.label)} (${escHtml(meta.period.fromDate)} to ${escHtml(meta.period.toDate)})</div>
      <div><b>Scope:</b> ${escHtml(meta.scope_label)}</div>
      <div><b>Generated:</b> ${escHtml(genTs)} by ${escHtml(meta.generated_by)}</div>
    </div>
  </div>

  ${siteBannerHtml}

  <!-- SECTION 1: Executive Summary -->
  <div class="section-block">
    <div class="section-hdr part-hdr">
      <h2>SECTION 1 — Executive Financial Summary (Fuel Tracked Separately, Never Deducted)</h2>
      <span class="hdr-tag">Active Net − Idle Drain − Unallocated = Overall Net (Excl. Fuel)</span>
    </div>

    <div class="kpi-strip">
      <div class="kpi-box rev">
        <div class="kpi-lbl">1. Hiring Revenue</div>
        <div class="kpi-val rev">${fmtMoney(t.hiring_revenue)}</div>
        <div class="kpi-sub">${sp.counts.active_earning} earning veh · ${t.counts.hire_bills} bill(s)</div>
      </div>
      <div class="kpi-box maint">
        <div class="kpi-lbl">2. Total Maintenance</div>
        <div class="kpi-val">${fmtMoney(t.total_maintenance_cost)}</div>
        <div class="kpi-sub">Gen ${fmtMoneyPlain(t.general_repair_cost)} · Hose ${fmtMoneyPlain(t.hose_repair_cost)} · Svc ${fmtMoneyPlain(t.service_cost || 0)} · Oth ${fmtMoneyPlain(t.other_maintenance_cost)}</div>
      </div>
      <div class="kpi-box act-pos">
        <div class="kpi-lbl">3. Active Fleet Net Profit</div>
        <div class="kpi-val ${sp.active_fleet_net_profit >= 0 ? 'pos' : 'neg'}">${fmtMoney(sp.active_fleet_net_profit)}</div>
        <div class="kpi-sub">Active Margin ${fmtPct(sp.active_margin_pct)} · Maint ${fmtMoneyPlain(sp.active_maintenance_cost)}</div>
      </div>
      <div class="kpi-box drain">
        <div class="kpi-lbl">4. Idle / Non-Hiring Drain</div>
        <div class="kpi-val neg">${fmtMoney(sp.idle_repair_drain)}</div>
        <div class="kpi-sub">${sp.counts.idle_cost_drain} veh (Idle ${fmtMoneyPlain(idb.truly_idle_hiring)} · Unbilled ${fmtMoneyPlain(idb.working_unbilled_hiring)} · Sup ${fmtMoneyPlain(idb.support_non_hiring)})</div>
      </div>
      <div class="kpi-box ${sp.overall_net_excl_fuel >= 0 ? 'net-pos' : 'net-neg'}">
        <div class="kpi-lbl">5. Overall Net (Excl. Fuel)</div>
        <div class="kpi-val ${sp.overall_net_excl_fuel >= 0 ? 'pos' : 'neg'}">${fmtMoney(sp.overall_net_excl_fuel)}</div>
        <div class="kpi-sub">Overall Margin ${fmtPct(sp.overall_margin_pct)}</div>
      </div>
      <div class="kpi-box fuel-sep">
        <div class="kpi-lbl">⛽ Separate Fuel (Not Deducted)</div>
        <div class="kpi-val sky">${fmtMoney(t.fuel_cost)}</div>
        <div class="kpi-sub">${fmtNum(t.fuel_litres, 1)} L (${t.counts.fuel_issues} slips) · Informational only</div>
      </div>
    </div>

    <div class="waterfall-bar">
      <div><b>Net Reconciliation (Excl. Fuel):</b> Active Fleet Net <b class="pos">${fmtMoney(sp.active_fleet_net_profit)}</b> − Idle/Non-Hiring Drain <b class="neg">${fmtMoney(sp.idle_repair_drain)}</b>${sp.unallocated_maintenance_cost > 0 ? ` − Unallocated Maint <b>${fmtMoney(sp.unallocated_maintenance_cost)}</b>` : ''} = <b>Overall Net <span class="${sp.overall_net_excl_fuel >= 0 ? 'pos' : 'neg'}">${fmtMoney(sp.overall_net_excl_fuel)}</span></b></div>
      <div class="sky"><b>⛽ Separate Fuel: ${fmtMoney(t.fuel_cost)} (${fmtNum(t.fuel_litres, 1)} L) — Not Deducted</b></div>
    </div>

    ${cmpHtml}
    ${trendHtml}
  </div>

  ${part2Html}
  ${part3Html}
  ${part4Html}

  <div class="notes-box">
    <strong>Accounting Basis, Reconciliation &amp; Data Integrity Disclosure</strong>
    <div class="notes-grid">
      <div><b>Fuel Accounting Rule:</b> Fuel Cost is tracked/billed separately and is NEVER deducted from Hiring Revenue or included in Maintenance Cost.</div>
      <div><b>Site Attribution Rule:</b> Transaction-level historical site attribution across all streams (Current vs. Transferred-Out vehicles preserved; empty &amp; invalid sites never fall back to all fleet vehicles).</div>
      <div><b>Reconciliation Check:</b> ${reconciliation.check.is_exact ? 'EXACT — Sections 1, 2, 3 &amp; 4 and Active/Idle Split reconcile to Rs 0.00' : 'Variance detected — inspect Reconciliation sheet'}</div>
      <div><b>Hiring Revenue Basis:</b> ${escHtml(opts.revenue_basis_label)} (Draft bills: ${opts.include_draft_bills ? 'Included' : 'Excluded'})</div>
      <div><b>Hose Repair Basis:</b> ${escHtml(opts.hose_basis_label)} (Pending fallback: ${escHtml(opts.pending_hose_basis)})</div>
      <div><b>Working-Unbilled Detection:</b> &ge; ${opts.working_fuel_slips} slips OR &ge; ${opts.working_fuel_litres} L OR meter delta &gt; 0 (${stats.working_unbilled_count} flagged)</div>
      <div><b>Service Cost &amp; Dedup Policy:</b> ${opts.include_services ? `Dedicated Service Cost pillar (${t.counts.services} record(s)); service oils/filters/job cards are excluded from General Repairs. ±2-day overlap advisory: ${diag.service_overlap_count || 0} item(s) (${fmtMoney(diag.service_overlap_amount || 0)})` : 'Services excluded by filter'}</div>
      <div><b>Other Maintenance Inclusions:</b> ${opts.include_tyre_battery ? 'Tyre/Battery + ' : ''}General/External/CCOM + Vehicle Other (${opts.include_driver_wages ? 'incl. driver wages' : 'excl. driver wages'})</div>
      <div><b>Draft Bills / Unpriced Lines:</b> ${diag.draft_hire_bills_count || 0} draft hire bills (${fmtMoney(diag.draft_hire_bills_amount || 0)}) · ${unpricedTotal} unpriced lines</div>
      <div><b>Shop Overhead Hoses / Date Anomalies:</b> ${diag.hose_overhead_count || 0} overhead hoses (${fmtMoney(diag.hose_overhead_amount || 0)}) · ${anomCount} quarantined anomalies (&lt;2020 / &gt;2035)</div>
    </div>
  </div>

  <div class="sig-grid">
    ${SIG_ROLES.map((s) => `<div class="sig-col"><div class="sig-line">${escHtml(s.role)}</div><div class="sig-title">${escHtml(s.title)}</div></div>`).join('')}
  </div>
</div>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// 5. Multi-Sheet Excel Workbook Builder (ExcelJS — 10 Sheets with Live Formulas)
// ---------------------------------------------------------------------------

const THIN_BORDER = { style: 'thin', color: { argb: 'FFCBD5E1' } };
const MED_NAVY = { style: 'medium', color: { argb: 'FF1E3A8A' } };

function applyBorder(cell) {
  cell.border = { top: THIN_BORDER, left: THIN_BORDER, bottom: THIN_BORDER, right: THIN_BORDER };
}

function styleHeaderRow(ws, rowIdx, labels, fuelColIndices = []) {
  const row = ws.getRow(rowIdx);
  row.height = 24;
  labels.forEach((lbl, idx) => {
    const col = idx + 1;
    const c = ws.getCell(rowIdx, col);
    c.value = lbl;
    const isFuel = fuelColIndices.includes(col);
    c.font = { bold: true, size: 10, color: { argb: 'FFFFFFFF' } };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: isFuel ? 'FF0369A1' : 'FF1E3A8A' } };
    c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    applyBorder(c);
  });
}

function styleTitleBand(ws, colCount, title, subtitle) {
  ws.mergeCells(1, 1, 1, colCount);
  const c1 = ws.getCell(1, 1);
  c1.value = `${COMPANY_NAME} — ${COMPANY_DIVISION}`;
  c1.font = { bold: true, size: 13, color: { argb: 'FF0F172A' } };
  ws.getRow(1).height = 22;

  ws.mergeCells(2, 1, 2, colCount);
  const c2 = ws.getCell(2, 1);
  c2.value = title;
  c2.font = { bold: true, size: 11, color: { argb: 'FF1E40AF' } };
  ws.getRow(2).height = 19;

  ws.mergeCells(3, 1, 3, colCount);
  const c3 = ws.getCell(3, 1);
  c3.value = subtitle;
  c3.font = { italic: true, size: 9.5, color: { argb: 'FF475569' } };
  ws.getRow(3).height = 17;
}

function setMoney(ws, r, c, val, opts = {}) {
  const cell = ws.getCell(r, c);
  cell.value = round2(val);
  cell.numFmt = MONEY_FMT;
  cell.alignment = { horizontal: 'right', vertical: 'middle' };
  if (opts.bold || opts.color) cell.font = { bold: Boolean(opts.bold), color: opts.color ? { argb: opts.color } : undefined };
  if (opts.fill) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: opts.fill } };
  applyBorder(cell);
  return cell;
}

function setFormula(ws, r, c, formula, result, numFmt = MONEY_FMT, opts = {}) {
  const cell = ws.getCell(r, c);
  const safeResult = typeof result === 'number' ? (Number.isFinite(result) ? result : 0) : result;
  cell.value = { formula, result: safeResult };
  if (numFmt) cell.numFmt = numFmt;
  cell.alignment = { horizontal: opts.align || 'right', vertical: 'middle' };
  if (opts.bold || opts.color) cell.font = { bold: Boolean(opts.bold), color: opts.color ? { argb: opts.color } : undefined };
  if (opts.fill) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: opts.fill } };
  applyBorder(cell);
  return cell;
}

function setText(ws, r, c, val, opts = {}) {
  const cell = ws.getCell(r, c);
  cell.value = val == null ? '' : val;
  cell.alignment = { horizontal: opts.align || 'left', vertical: 'middle', wrapText: Boolean(opts.wrap) };
  if (opts.bold || opts.color) cell.font = { bold: Boolean(opts.bold), color: opts.color ? { argb: opts.color } : undefined };
  if (opts.fill) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: opts.fill } };
  applyBorder(cell);
  return cell;
}

function styleSummaryRowFill(ws, r, colCount, bgArgb, fgArgb = null) {
  for (let c = 1; c <= colCount; c++) {
    const cell = ws.getCell(r, c);
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bgArgb } };
    cell.border = { top: MED_NAVY, left: THIN_BORDER, bottom: MED_NAVY, right: THIN_BORDER };
    cell.font = fgArgb
      ? { ...(cell.font || {}), bold: true, color: { argb: fgArgb } }
      : { ...(cell.font || {}), bold: true };
  }
  ws.getRow(r).height = 21;
}

function buildFinalReportWorkbook(reportData) {
  const { meta, executive, part_2_sections, part_3_vehicles, part_4_details, reconciliation } = reportData;
  const t = executive.totals;
  const sp = executive.financial_split;
  const opts = meta.options;
  const siteCtx = meta.site_context || null;
  const hasSiteFilter = Boolean(siteCtx && !siteCtx.invalid);
  const wb = new ExcelJS.Workbook();
  wb.creator = meta.generated_by || 'WorkshopOne';
  wb.created = new Date(meta.generated_at);
  wb.modified = new Date(meta.generated_at);

  let siteMetaTag = '';
  if (siteCtx) {
    if (siteCtx.invalid) {
      siteMetaTag = ' | INVALID SITE FILTER (Explicit Rs 0.00)';
    } else if (siteCtx.is_empty_site_currently && siteCtx.has_historical_costs) {
      siteMetaTag = ` | EMPTY SITE TODAY (0 Current, ${siteCtx.historical_vehicle_count} Transferred-Out Historical)`;
    } else {
      siteMetaTag = ` | Site Vehicles: ${siteCtx.current_in_scope_count || 0} Current (${siteCtx.current_vehicle_count || 0} Assigned Today), ${siteCtx.historical_vehicle_count || 0} Transferred-Out`;
    }
  }
  const subMeta = `Period: ${meta.period.label} (${meta.period.fromDate} to ${meta.period.toDate}) | Scope: ${meta.scope_label}${siteMetaTag} | Fuel Tracked Separately (Never Deducted) | Generated: ${meta.generated_at.slice(0, 16).replace('T', ' ')} UTC by ${meta.generated_by}`;
  const sec2TotalRow = 5 + Math.max(1, part_2_sections.length);

  // =========================================================================
  // SHEET 1: 1. Executive & Trend (13 columns A..M — 4 Maintenance Pillars)
  // =========================================================================
  const wsExec = wb.addWorksheet('1. Executive & Trend', { views: [{ state: 'frozen', ySplit: 4 }] });
  [30, 18, 17, 17, 17, 18, 18, 18, 18, 19, 12, 18, 14].forEach((w, i) => { wsExec.getColumn(i + 1).width = w; });
  styleTitleBand(wsExec, 13, meta.title, subMeta);

  styleHeaderRow(wsExec, 5, ['Executive Financial Metric (Excl. Fuel)', 'Amount (Rs)', 'Share / Margin', 'Volume / Vehicles', 'Accounting Rule & Notes']);
  wsExec.mergeCells(5, 5, 5, 13);

  const svb = t.service_breakdown || {};
  const execRows = [
    ['1. General Repair Cost', `'2. Section Summary'!F${sec2TotalRow}`, t.general_repair_cost, t.total_maintenance_cost > 0 ? t.general_repair_cost / t.total_maintenance_cost : 0, 'IF($B$10>0,B6/$B$10,0)', `${t.counts.jobs} job card(s)`, 'Job Labour + Parts + Oil + Direct Non-Service Issues/Oil'],
    ['2. Hose Repair Cost', `'2. Section Summary'!G${sec2TotalRow}`, t.hose_repair_cost, t.total_maintenance_cost > 0 ? t.hose_repair_cost / t.total_maintenance_cost : 0, 'IF($B$10>0,B7/$B$10,0)', `${t.counts.hose_invoices} hose invoice(s)`, opts.hose_basis_label],
    ['3. Service Cost (Preventive & PM)', `'2. Section Summary'!H${sec2TotalRow}`, t.service_cost || 0, t.total_maintenance_cost > 0 ? (t.service_cost || 0) / t.total_maintenance_cost : 0, 'IF($B$10>0,B8/$B$10,0)', `${t.counts.services} service(s)`, `Oils ${fmtMoney(svb.oils || 0)} · Filters ${fmtMoney(svb.filters || 0)} · Parts ${fmtMoney(svb.parts_consumables || 0)} · Lab/Ext ${fmtMoney((svb.labour_sundry || 0) + (svb.external_vendor || 0))}`],
    ['4. Other Repair / Maintenance Costs', `'2. Section Summary'!I${sec2TotalRow}`, t.other_maintenance_cost, t.total_maintenance_cost > 0 ? t.other_maintenance_cost / t.total_maintenance_cost : 0, 'IF($B$10>0,B9/$B$10,0)', `${t.counts.tyre_battery} T/B · ${t.counts.driver_other || 0} other`, 'Tyre/Battery + Direct General + Job Ext/Other + CCOM + Vehicle Other'],
    ['5. TOTAL MAINTENANCE COST (1 + 2 + 3 + 4)', 'SUM(B6:B9)', t.total_maintenance_cost, 1, 'IF(B10>0,1,0)', `${sp.counts.active_earning + sp.counts.idle_cost_drain} veh with activity`, 'Excludes Fuel (tracked separately below)'],
    ['6. Hiring Revenue', `'2. Section Summary'!K${sec2TotalRow}`, t.hiring_revenue, 1, 'IF(B11>0,1,0)', `${sp.counts.active_earning} earning veh · ${t.counts.hire_bills} bill(s)`, opts.revenue_basis_label],
    ['7. Active Fleet Net Profit', `'2. Section Summary'!L${sec2TotalRow}`, sp.active_fleet_net_profit, sp.active_hiring_revenue > 0 ? sp.active_fleet_net_profit / sp.active_hiring_revenue : 0, 'IF(B11>0,B12/B11,0)', `${sp.counts.active_earning} Active Earning veh`, 'Hiring Revenue − Maintenance of Active Earning Vehicles'],
    ['8. Idle / Non-Hiring Maintenance Drain', `'2. Section Summary'!M${sec2TotalRow}`, sp.idle_repair_drain, t.total_maintenance_cost > 0 ? sp.idle_repair_drain / t.total_maintenance_cost : 0, 'IF(B10>0,B13/B10,0)', `${sp.counts.idle_cost_drain} 0-Rev Cost-Drain veh`, `Idle Hiring ${fmtMoney(sp.idle_drain_breakdown.truly_idle_hiring)} · Unbilled ${fmtMoney(sp.idle_drain_breakdown.working_unbilled_hiring)} · Support ${fmtMoney(sp.idle_drain_breakdown.support_non_hiring)}`],
    ['9. Unallocated Workshop Maintenance', `${round2(sp.unallocated_maintenance_cost)}`, sp.unallocated_maintenance_cost, t.total_maintenance_cost > 0 ? sp.unallocated_maintenance_cost / t.total_maintenance_cost : 0, 'IF(B10>0,B14/B10,0)', 'No Vehicle Link', 'Workshop jobs/issues/services without asset_id'],
    ['10. OVERALL NET RESULT (EXCL. FUEL)', 'B11-B10', sp.overall_net_excl_fuel, t.hiring_revenue > 0 ? sp.overall_net_excl_fuel / t.hiring_revenue : 0, 'IF(B11>0,B15/B11,0)', sp.overall_net_excl_fuel >= 0 ? 'NET SURPLUS' : 'NET DEFICIT', 'Verified: Active Fleet Net − Idle Drain − Unallocated = Overall Net'],
    ['⛽ SEPARATE FUEL COST (NOT DEDUCTED)', `'2. Section Summary'!P${sec2TotalRow}`, t.fuel_cost, 0, '0', `${fmtNum(t.fuel_litres, 1)} L (${t.counts.fuel_issues} slips)`, 'INFORMATIONAL ONLY — Billed/Tracked Separately, NEVER deducted from Revenue'],
  ];

  execRows.forEach((er, idx) => {
    const r = 6 + idx;
    const isTotal = idx === 4 || idx === 9;
    const isFuel = idx === 10;
    const isSvc = idx === 2;
    setText(wsExec, r, 1, er[0], { bold: isTotal || isFuel || isSvc || idx === 6 || idx === 7, color: isSvc ? 'FF0F766E' : null });
    const color = idx === 9
      ? (sp.overall_net_excl_fuel >= 0 ? 'FF047857' : 'FFB91C1C')
      : (idx === 6 ? 'FF047857' : (idx === 7 ? 'FFB91C1C' : (idx === 5 ? 'FF1D4ED8' : (isSvc ? 'FF0F766E' : (isFuel ? 'FF0369A1' : null)))));
    if (idx === 8) {
      setMoney(wsExec, r, 2, sp.unallocated_maintenance_cost);
    } else {
      setFormula(wsExec, r, 2, er[1], round2(er[2]), MONEY_FMT, { bold: isTotal || isFuel || isSvc || idx >= 5, color });
    }
    if (isFuel) {
      setText(wsExec, r, 3, 'NOT DEDUCTED', { align: 'center', bold: true, color: 'FF0369A1' });
    } else {
      setFormula(wsExec, r, 3, er[4], er[3], PCT_FMT, { bold: isTotal });
    }
    setText(wsExec, r, 4, er[5], { align: 'center' });
    wsExec.mergeCells(r, 5, r, 13);
    setText(wsExec, r, 5, er[6]);
    if (idx === 4) styleSummaryRowFill(wsExec, r, 13, 'FFF1F5F9');
    if (idx === 7) styleSummaryRowFill(wsExec, r, 13, 'FFFEF2F2', 'FFB91C1C');
    if (idx === 9) styleSummaryRowFill(wsExec, r, 13, sp.overall_net_excl_fuel >= 0 ? 'FFECFDF5' : 'FFFEF2F2', color);
    if (isFuel) styleSummaryRowFill(wsExec, r, 13, 'FFE0F2FE', 'FF0369A1');
  });

  let curExecRow = 18;

  // Site Attribution Context Notice (below rows 6-16 so Executive cell coordinates B6..B16 remain invariant)
  if (siteCtx) {
    wsExec.mergeCells(curExecRow, 1, curExecRow, 13);
    const scCell = wsExec.getCell(curExecRow, 1);
    let fillArgb = 'FFEFF6FF';
    let fgArgb = 'FF1E3A8A';
    if (siteCtx.invalid) {
      scCell.value = 'INVALID SITE FILTER — Explicit Rs 0.00 totals and empty vehicle register (strict guardrail; never falls back to all fleet vehicles).';
      fillArgb = 'FFFEF2F2';
      fgArgb = 'FFB91C1C';
    } else if (siteCtx.is_empty_site_currently && siteCtx.has_historical_costs) {
      scCell.value = `EMPTY SITE TODAY (0 Current Vehicles) — ${siteCtx.project_name}: Displaying historical transaction-level costs & revenue from ${siteCtx.historical_vehicle_count} Transferred-Out vehicle(s) during ${meta.period.label}.`;
      fillArgb = 'FFFFFBEB';
      fgArgb = 'FF92400E';
    } else if ((siteCtx.active_in_period_count || 0) === 0 && t.total_maintenance_cost === 0 && t.hiring_revenue === 0 && t.fuel_cost === 0) {
      scCell.value = `SITE SCOPE — ${siteCtx.project_name}: Zero financial activity in ${meta.period.label} (${siteCtx.current_vehicle_count || 0} currently assigned vehicle(s), 0 historical transactions; explicit Rs 0.00 totals).`;
      fillArgb = 'FFF1F5F9';
      fgArgb = 'FF334155';
    } else {
      scCell.value = `SITE COSTING SCOPE — ${siteCtx.project_name}: Current at Site: ${siteCtx.current_in_scope_count || 0} (${siteCtx.current_vehicle_count || 0} assigned today) · Transferred Out / Historical: ${siteCtx.historical_vehicle_count || 0} · Strict transaction-level attribution.`;
    }
    scCell.font = { bold: true, size: 10, color: { argb: fgArgb } };
    scCell.alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };
    for (let c = 1; c <= 13; c++) {
      wsExec.getCell(curExecRow, c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fillArgb } };
      applyBorder(wsExec.getCell(curExecRow, c));
    }
    wsExec.getRow(curExecRow).height = 24;
    curExecRow += 2;
  }

  // Prior-Period Comparison
  if (executive.comparison && executive.comparison.totals) {
    const cmp = executive.comparison;
    const pt = cmp.totals;
    wsExec.mergeCells(curExecRow, 1, curExecRow, 13);
    const hdr = wsExec.getCell(curExecRow, 1);
    hdr.value = `Comparative Performance (Excl. Fuel): ${meta.period.label} vs ${cmp.period.label}`;
    hdr.font = { bold: true, size: 11, color: { argb: 'FF1E3A8A' } };
    curExecRow++;

    styleHeaderRow(wsExec, curExecRow, ['Metric', cmp.period.label, meta.period.label, 'Variance (Rs)', 'Variance %', '', '', '', '', '', '', '', '']);
    wsExec.mergeCells(curExecRow, 5, curExecRow, 13);
    curExecRow++;

    const cmpItems = [
      ['General Repair Cost', pt.general_repair_cost, t.general_repair_cost, false],
      ['Hose Repair Cost', pt.hose_repair_cost, t.hose_repair_cost, false],
      ['Service Cost (Preventive & PM)', pt.service_cost || 0, t.service_cost || 0, false],
      ['Other Maintenance Costs', pt.other_maintenance_cost, t.other_maintenance_cost, false],
      ['Total Maintenance (Excl. Fuel)', pt.total_maintenance_cost, t.total_maintenance_cost, true],
      ['Hiring Revenue', pt.hiring_revenue, t.hiring_revenue, true],
      ['Overall Net Result (Excl. Fuel)', pt.net_profit_excl_fuel, t.net_profit_excl_fuel, true],
      ['⛽ Separate Fuel Cost (Not Deducted)', pt.fuel_cost, t.fuel_cost, false],
    ];
    for (const [lbl, oldV, newV, bold] of cmpItems) {
      setText(wsExec, curExecRow, 1, lbl, { bold });
      setMoney(wsExec, curExecRow, 2, oldV, { bold });
      setMoney(wsExec, curExecRow, 3, newV, { bold });
      setFormula(wsExec, curExecRow, 4, `C${curExecRow}-B${curExecRow}`, round2(newV - oldV), MONEY_FMT, { bold });
      wsExec.mergeCells(curExecRow, 5, curExecRow, 13);
      const pctRes = oldV !== 0 ? (newV - oldV) / Math.abs(oldV) : 0;
      setFormula(wsExec, curExecRow, 5, `IF(ABS(B${curExecRow})>0,(C${curExecRow}-B${curExecRow})/ABS(B${curExecRow}),0)`, pctRes, PCT_FMT, { bold });
      curExecRow++;
    }
    curExecRow++;
  }

  // Monthly Trend Matrix (12-Month Jan-Dec for Year-End, or Covered Months — 13 cols A..M)
  const ms = executive.monthly_series || [];
  if (ms.length > 0) {
    wsExec.mergeCells(curExecRow, 1, curExecRow, 13);
    const mHdr = wsExec.getCell(curExecRow, 1);
    mHdr.value = meta.report_type === 'year_end'
      ? `Monthly Jan – Dec Financial Matrix — FY ${meta.period.year} (Excl. Fuel + Separate Fuel)`
      : `Monthly Financial Trend — ${meta.period.label} (Excl. Fuel + Separate Fuel)`;
    mHdr.font = { bold: true, size: 11, color: { argb: 'FF1E3A8A' } };
    curExecRow++;

    styleHeaderRow(wsExec, curExecRow, [
      'Month', 'General (Rs)', 'Hose (Rs)', 'Service (Rs)', 'Other Maint (Rs)', 'Total Maint (Rs)',
      'Hiring Rev (Rs)', 'Active Net (Rs)', 'Idle Drain (Rs)', 'Overall Net (Excl. Fuel)', 'Margin %',
      '⛽ Fuel Cost (Sep.)', 'Fuel Litres',
    ], [12, 13]);
    const mStart = curExecRow + 1;
    curExecRow++;

    for (const m of ms) {
      const msp = m.financial_split || {};
      setText(wsExec, curExecRow, 1, m.full_label || m.label, { bold: true });
      setMoney(wsExec, curExecRow, 2, m.general_repair_cost);
      setMoney(wsExec, curExecRow, 3, m.hose_repair_cost, { color: 'FF6D28D9' });
      setMoney(wsExec, curExecRow, 4, m.service_cost || 0, { color: 'FF0F766E' });
      setMoney(wsExec, curExecRow, 5, m.other_maintenance_cost);
      setFormula(wsExec, curExecRow, 6, `B${curExecRow}+C${curExecRow}+D${curExecRow}+E${curExecRow}`, round2(m.total_maintenance_cost), MONEY_FMT, { bold: true });
      setMoney(wsExec, curExecRow, 7, m.hiring_revenue, { color: 'FF1D4ED8' });
      setMoney(wsExec, curExecRow, 8, msp.active_fleet_net_profit || 0, { color: 'FF047857' });
      setMoney(wsExec, curExecRow, 9, msp.idle_repair_drain || 0, { color: 'FFB91C1C' });
      setFormula(wsExec, curExecRow, 10, `G${curExecRow}-F${curExecRow}`, round2(m.net_profit_excl_fuel), MONEY_FMT, { bold: true, color: m.net_profit_excl_fuel >= 0 ? 'FF047857' : 'FFB91C1C' });
      setFormula(wsExec, curExecRow, 11, `IF(G${curExecRow}>0,J${curExecRow}/G${curExecRow},0)`, m.hiring_revenue > 0 ? m.net_profit_excl_fuel / m.hiring_revenue : 0, PCT_FMT);
      setMoney(wsExec, curExecRow, 12, m.fuel_cost, { color: 'FF0369A1', fill: 'FFF0F9FF' });
      const fl = wsExec.getCell(curExecRow, 13); fl.value = round2(m.fuel_litres); fl.numFmt = LITRE_FMT; fl.alignment = { horizontal: 'right' }; fl.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0F9FF' } }; applyBorder(fl);
      curExecRow++;
    }
    const mEnd = curExecRow - 1;
    setText(wsExec, curExecRow, 1, 'TOTAL', { bold: true });
    setFormula(wsExec, curExecRow, 2, `SUM(B${mStart}:B${mEnd})`, round2(t.general_repair_cost), MONEY_FMT);
    setFormula(wsExec, curExecRow, 3, `SUM(C${mStart}:C${mEnd})`, round2(t.hose_repair_cost), MONEY_FMT);
    setFormula(wsExec, curExecRow, 4, `SUM(D${mStart}:D${mEnd})`, round2(t.service_cost || 0), MONEY_FMT);
    setFormula(wsExec, curExecRow, 5, `SUM(E${mStart}:E${mEnd})`, round2(t.other_maintenance_cost), MONEY_FMT);
    setFormula(wsExec, curExecRow, 6, `SUM(F${mStart}:F${mEnd})`, round2(t.total_maintenance_cost), MONEY_FMT);
    setFormula(wsExec, curExecRow, 7, `SUM(G${mStart}:G${mEnd})`, round2(t.hiring_revenue), MONEY_FMT);
    setFormula(wsExec, curExecRow, 8, `SUM(H${mStart}:H${mEnd})`, round2(ms.reduce((a, x) => a + ((x.financial_split && x.financial_split.active_fleet_net_profit) || 0), 0)), MONEY_FMT);
    setFormula(wsExec, curExecRow, 9, `SUM(I${mStart}:I${mEnd})`, round2(ms.reduce((a, x) => a + ((x.financial_split && x.financial_split.idle_repair_drain) || 0), 0)), MONEY_FMT);
    setFormula(wsExec, curExecRow, 10, `G${curExecRow}-F${curExecRow}`, round2(t.net_profit_excl_fuel), MONEY_FMT);
    setFormula(wsExec, curExecRow, 11, `IF(G${curExecRow}>0,J${curExecRow}/G${curExecRow},0)`, t.hiring_revenue > 0 ? t.net_profit_excl_fuel / t.hiring_revenue : 0, PCT_FMT);
    setFormula(wsExec, curExecRow, 12, `SUM(L${mStart}:L${mEnd})`, round2(t.fuel_cost), MONEY_FMT);
    setFormula(wsExec, curExecRow, 13, `SUM(M${mStart}:M${mEnd})`, round2(t.fuel_litres), LITRE_FMT);
    styleSummaryRowFill(wsExec, curExecRow, 13, 'FF0F172A', 'FFFFFFFF');
    curExecRow += 2;
  }

  const sigRow = curExecRow + 1;
  [1, 5, 9].forEach((col, i) => {
    wsExec.getCell(sigRow, col).value = '...............................................';
    const rc = wsExec.getCell(sigRow + 1, col); rc.value = SIG_ROLES[i].role; rc.font = { bold: true };
    wsExec.getCell(sigRow + 2, col).value = SIG_ROLES[i].title;
  });

  // =========================================================================
  // SHEET 2: 2. Section Summary (20 columns A..T; A..Q preserve exact formula coords)
  // =========================================================================
  const ws2 = wb.addWorksheet('2. Section Summary', { views: [{ state: 'frozen', ySplit: 4 }] });
  [5, 17, 30, 10, 10, 17, 16, 17, 17, 17, 18, 18, 17, 18, 11, 17, 13, 12, 14, 22].forEach((w, i) => { ws2.getColumn(i + 1).width = w; });
  styleTitleBand(ws2, 20, `SECTION 2 — ${opts.group_by === 'project' ? 'Project / Site' : 'Section'}-wise Financial Summary (Excl. Fuel)`, subMeta);
  styleHeaderRow(ws2, 4, [
    '#', 'Code', opts.group_by === 'project' ? 'Project / Site' : 'Section Name',
    'Active Veh', 'Idle Veh', 'General (Rs)', 'Hose (Rs)', 'Service (Rs)', 'Other Maint (Rs)',
    'Total Maint (Rs)', 'Hiring Rev (Rs)', 'Active Net (Rs)', 'Idle Drain (Rs)',
    'Overall Net (Excl. Fuel)', 'Margin %', '⛽ Fuel Cost (Sep.)', 'Fuel Litres',
    'Current Veh', 'Transferred Out', 'Site Status',
  ], [16, 17]);

  let r2 = 5;
  if (!part_2_sections.length) {
    setText(ws2, r2, 1, '—'); setText(ws2, r2, 2, 'NONE'); setText(ws2, r2, 3, siteCtx && siteCtx.project_name ? `No activity at ${siteCtx.project_name}` : 'No activity in period');
    for (let c = 4; c <= 19; c++) setMoney(ws2, r2, c, 0);
    setText(ws2, r2, 20, siteCtx && siteCtx.invalid ? 'Invalid Site Filter' : 'Zero Activity');
    r2++;
  } else {
    part_2_sections.forEach((s, idx) => {
      const ssp = s.financial_split || {};
      const sc = ssp.counts || {};
      const isOverheadRow = Boolean(s.is_unallocated && s.code === 'UNALLOCATED');
      const isProjRow = opts.group_by === 'project' && !isOverheadRow;
      const curVehCnt = isProjRow ? Number(s.current_vehicle_count || 0) : Number(s.vehicle_count || 0);
      const histVehCnt = Number(s.transferred_out_vehicle_count || 0);
      const statusLabel = isOverheadRow
        ? 'Site / Workshop Overhead'
        : (isProjRow
          ? (s.is_empty_site_currently && (s.active_vehicle_count || 0) > 0 ? 'Empty Site (Historical)' : (curVehCnt === 0 ? 'Empty Site' : 'Active Site'))
          : 'Fleet Section');
      setText(ws2, r2, 1, idx + 1, { align: 'center' });
      setText(ws2, r2, 2, s.code);
      setText(ws2, r2, 3, s.name, { bold: true });
      setText(ws2, r2, 4, isOverheadRow ? 0 : (sc.active_earning || 0), { align: 'right' });
      setText(ws2, r2, 5, isOverheadRow ? 0 : (sc.idle_cost_drain || 0), { align: 'right' });
      setMoney(ws2, r2, 6, s.general_repair_cost);
      setMoney(ws2, r2, 7, s.hose_repair_cost, { color: 'FF6D28D9' });
      setMoney(ws2, r2, 8, s.service_cost || 0, { color: 'FF0F766E' });
      setMoney(ws2, r2, 9, s.other_maintenance_cost);
      setFormula(ws2, r2, 10, `F${r2}+G${r2}+H${r2}+I${r2}`, round2(s.total_maintenance_cost), MONEY_FMT, { bold: true });
      setMoney(ws2, r2, 11, s.hiring_revenue, { color: 'FF1D4ED8' });
      setMoney(ws2, r2, 12, isOverheadRow ? 0 : (ssp.active_fleet_net_profit || 0), { color: 'FF047857' });
      setMoney(ws2, r2, 13, isOverheadRow ? 0 : (ssp.idle_repair_drain || 0), { color: 'FFB91C1C' });
      setFormula(ws2, r2, 14, `K${r2}-J${r2}`, round2(s.net_profit_excl_fuel), MONEY_FMT, { bold: true, color: s.net_profit_excl_fuel >= 0 ? 'FF047857' : 'FFB91C1C' });
      setFormula(ws2, r2, 15, `IF(K${r2}>0,N${r2}/K${r2},0)`, s.hiring_revenue > 0 ? s.net_profit_excl_fuel / s.hiring_revenue : 0, PCT_FMT);
      setMoney(ws2, r2, 16, s.fuel_cost, { color: 'FF0369A1', fill: 'FFF0F9FF' });
      const fl = ws2.getCell(r2, 17); fl.value = round2(s.fuel_litres); fl.numFmt = LITRE_FMT; fl.alignment = { horizontal: 'right' }; fl.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0F9FF' } }; applyBorder(fl);
      setText(ws2, r2, 18, isOverheadRow ? 0 : curVehCnt, { align: 'right' });
      setText(ws2, r2, 19, isOverheadRow ? 0 : histVehCnt, { align: 'right', color: histVehCnt > 0 ? 'FF92400E' : null });
      setText(ws2, r2, 20, statusLabel, { bold: statusLabel === 'Empty Site (Historical)', color: statusLabel === 'Empty Site (Historical)' ? 'FF92400E' : null });
      if (isOverheadRow) {
        for (let c = 1; c <= 15; c++) ws2.getCell(r2, c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFBEB' } };
      }
      r2++;
    });
  }
  const s2End = r2 - 1;
  setText(ws2, r2, 1, ''); setText(ws2, r2, 2, 'TOTAL'); setText(ws2, r2, 3, 'GRAND TOTAL');
  setFormula(ws2, r2, 4, `SUM(D5:D${s2End})`, sp.counts.active_earning, '#,##0');
  setFormula(ws2, r2, 5, `SUM(E5:E${s2End})`, sp.counts.idle_cost_drain, '#,##0');
  setFormula(ws2, r2, 6, `SUM(F5:F${s2End})`, round2(t.general_repair_cost), MONEY_FMT);
  setFormula(ws2, r2, 7, `SUM(G5:G${s2End})`, round2(t.hose_repair_cost), MONEY_FMT);
  setFormula(ws2, r2, 8, `SUM(H5:H${s2End})`, round2(t.service_cost || 0), MONEY_FMT);
  setFormula(ws2, r2, 9, `SUM(I5:I${s2End})`, round2(t.other_maintenance_cost), MONEY_FMT);
  setFormula(ws2, r2, 10, `SUM(J5:J${s2End})`, round2(t.total_maintenance_cost), MONEY_FMT);
  setFormula(ws2, r2, 11, `SUM(K5:K${s2End})`, round2(t.hiring_revenue), MONEY_FMT);
  setFormula(ws2, r2, 12, `SUM(L5:L${s2End})`, round2(part_2_sections.reduce((acc, s) => acc + ((s.is_unallocated && s.code === 'UNALLOCATED') ? 0 : ((s.financial_split && s.financial_split.active_fleet_net_profit) || 0)), 0)), MONEY_FMT);
  setFormula(ws2, r2, 13, `SUM(M5:M${s2End})`, round2(part_2_sections.reduce((acc, s) => acc + ((s.is_unallocated && s.code === 'UNALLOCATED') ? 0 : ((s.financial_split && s.financial_split.idle_repair_drain) || 0)), 0)), MONEY_FMT);
  setFormula(ws2, r2, 14, `K${r2}-J${r2}`, round2(t.net_profit_excl_fuel), MONEY_FMT);
  setFormula(ws2, r2, 15, `IF(K${r2}>0,N${r2}/K${r2},0)`, t.hiring_revenue > 0 ? t.net_profit_excl_fuel / t.hiring_revenue : 0, PCT_FMT);
  setFormula(ws2, r2, 16, `SUM(P5:P${s2End})`, round2(t.fuel_cost), MONEY_FMT);
  setFormula(ws2, r2, 17, `SUM(Q5:Q${s2End})`, round2(t.fuel_litres), LITRE_FMT);
  setFormula(ws2, r2, 18, `SUM(R5:R${s2End})`, reportData.stats.current_vehicles_count || 0, '#,##0');
  setFormula(ws2, r2, 19, `SUM(S5:S${s2End})`, reportData.stats.transferred_out_vehicles_count || 0, '#,##0');
  setText(ws2, r2, 20, siteCtx ? (siteCtx.is_empty_site_currently ? 'Empty Site Today' : 'Site Scoped') : 'Consolidated');
  styleSummaryRowFill(ws2, r2, 20, 'FF0F172A', 'FFFFFFFF');
  ws2.autoFilter = { from: 'A4', to: `T${s2End}` };

  // =========================================================================
  // SHEET 3: 3A. Active Vehicles (18 columns A..R — A..P preserve exact formula coords)
  // =========================================================================
  const ws3A = wb.addWorksheet('3A. Active Vehicles', { views: [{ state: 'frozen', ySplit: 4 }] });
  [24, 15, 15, 22, 22, 15, 16, 15, 16, 16, 17, 18, 18, 11, 16, 12, 24, 24].forEach((w, i) => { ws3A.getColumn(i + 1).width = w; });
  styleTitleBand(ws3A, 18, 'SECTION 3A — Active Earning Vehicles (Hiring Revenue > 0, Excl. Fuel)', subMeta);
  styleHeaderRow(ws3A, 4, [
    opts.group_by === 'project' ? 'Project / Site' : 'Section',
    'Vehicle Code', 'Registration', 'Brand / Type', 'Site / Project', 'Fleet Role',
    'General (Rs)', 'Hose (Rs)', 'Service (Rs)', 'Other Maint (Rs)', 'Total Maint (Rs)',
    'Hiring Rev (Rs)', 'Net (Excl. Fuel)', 'Margin %', '⛽ Fuel Cost (Sep.)', 'Fuel Litres',
    'Site Status', 'Current Assigned Site',
  ], [15, 16]);

  let r3A = 5;
  const subRows3A = [];
  for (const grp of part_3_vehicles.active_earning_groups) {
    ws3A.mergeCells(r3A, 1, r3A, 18);
    const gh = ws3A.getCell(r3A, 1);
    gh.value = `${grp.name} (${grp.code}) — ${grp.vehicles.length} Active Earning vehicle(s)`;
    gh.font = { bold: true, size: 10 };
    for (let c = 1; c <= 18; c++) { ws3A.getCell(r3A, c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } }; applyBorder(ws3A.getCell(r3A, c)); }
    r3A++;
    const gStart = r3A;
    for (const v of grp.vehicles) {
      const trFill = v.is_transferred_out ? 'FFFFFBEB' : null;
      setText(ws3A, r3A, 1, grp.name, { fill: trFill });
      setText(ws3A, r3A, 2, v.code, { bold: true, fill: trFill });
      setText(ws3A, r3A, 3, v.registration || '', { fill: trFill });
      setText(ws3A, r3A, 4, [v.brand, v.type].filter(Boolean).join(' '), { fill: trFill });
      setText(ws3A, r3A, 5, v.project_name || '', { fill: trFill });
      setText(ws3A, r3A, 6, ROLE_LABELS[v.fleet_role] || v.fleet_role, { fill: trFill });
      setMoney(ws3A, r3A, 7, v.general_repair_cost, { fill: trFill });
      setMoney(ws3A, r3A, 8, v.hose_repair_cost, { color: 'FF6D28D9', fill: trFill });
      setMoney(ws3A, r3A, 9, v.service_cost || 0, { color: 'FF0F766E', fill: trFill });
      setMoney(ws3A, r3A, 10, v.other_maintenance_cost, { fill: trFill });
      setFormula(ws3A, r3A, 11, `G${r3A}+H${r3A}+I${r3A}+J${r3A}`, round2(v.total_maintenance_cost), MONEY_FMT, { bold: true, fill: trFill });
      setMoney(ws3A, r3A, 12, v.hiring_revenue, { color: 'FF1D4ED8', fill: trFill });
      setFormula(ws3A, r3A, 13, `L${r3A}-K${r3A}`, round2(v.net_profit_excl_fuel), MONEY_FMT, { bold: true, color: v.net_profit_excl_fuel >= 0 ? 'FF047857' : 'FFB91C1C', fill: trFill });
      setFormula(ws3A, r3A, 14, `IF(L${r3A}>0,M${r3A}/L${r3A},0)`, v.hiring_revenue > 0 ? v.net_profit_excl_fuel / v.hiring_revenue : 0, PCT_FMT, { fill: trFill });
      setMoney(ws3A, r3A, 15, v.fuel_cost, { color: 'FF0369A1', fill: 'FFF0F9FF' });
      const fl = ws3A.getCell(r3A, 16); fl.value = round2(v.fuel_litres); fl.numFmt = LITRE_FMT; fl.alignment = { horizontal: 'right' }; fl.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0F9FF' } }; applyBorder(fl);
      setText(ws3A, r3A, 17, siteAssignmentPlain(v, hasSiteFilter), { bold: Boolean(v.is_transferred_out), color: v.is_transferred_out ? 'FF92400E' : (hasSiteFilter ? 'FF047857' : null), fill: trFill });
      setText(ws3A, r3A, 18, v.current_project_name || v.project_name || '', { fill: trFill });
      r3A++;
    }
    const gEnd = r3A - 1;
    const sub = grp.subtotal;
    ws3A.mergeCells(r3A, 1, r3A, 6);
    setText(ws3A, r3A, 1, `Subtotal — ${grp.name} (${grp.vehicles.length})`, { bold: true });
    setFormula(ws3A, r3A, 7, `SUM(G${gStart}:G${gEnd})`, round2(sub.general_repair_cost), MONEY_FMT);
    setFormula(ws3A, r3A, 8, `SUM(H${gStart}:H${gEnd})`, round2(sub.hose_repair_cost), MONEY_FMT);
    setFormula(ws3A, r3A, 9, `SUM(I${gStart}:I${gEnd})`, round2(sub.service_cost || 0), MONEY_FMT);
    setFormula(ws3A, r3A, 10, `SUM(J${gStart}:J${gEnd})`, round2(sub.other_maintenance_cost), MONEY_FMT);
    setFormula(ws3A, r3A, 11, `SUM(K${gStart}:K${gEnd})`, round2(sub.total_maintenance_cost), MONEY_FMT);
    setFormula(ws3A, r3A, 12, `SUM(L${gStart}:L${gEnd})`, round2(sub.hiring_revenue), MONEY_FMT);
    setFormula(ws3A, r3A, 13, `L${r3A}-K${r3A}`, round2(sub.net_profit_excl_fuel), MONEY_FMT);
    setFormula(ws3A, r3A, 14, `IF(L${r3A}>0,M${r3A}/L${r3A},0)`, sub.hiring_revenue > 0 ? sub.net_profit_excl_fuel / sub.hiring_revenue : 0, PCT_FMT);
    setFormula(ws3A, r3A, 15, `SUM(O${gStart}:O${gEnd})`, round2(sub.fuel_cost), MONEY_FMT);
    setFormula(ws3A, r3A, 16, `SUM(P${gStart}:P${gEnd})`, round2(sub.fuel_litres), LITRE_FMT);
    setText(ws3A, r3A, 17, '');
    setText(ws3A, r3A, 18, '');
    styleSummaryRowFill(ws3A, r3A, 18, 'FFF1F5F9');
    subRows3A.push(r3A);
    r3A++;
  }
  const s3ATotalRow = r3A;
  const aSub = part_3_vehicles.active_earning_subtotal;
  ws3A.mergeCells(s3ATotalRow, 1, s3ATotalRow, 6);
  setText(ws3A, s3ATotalRow, 1, `ACTIVE EARNING FLEET TOTAL (${aSub.vehicle_count} vehicle(s))`);
  const sum3A = (col) => (subRows3A.length ? subRows3A.map((rr) => `${col}${rr}`).join('+') : '0');
  setFormula(ws3A, s3ATotalRow, 7, sum3A('G'), round2(aSub.general_repair_cost), MONEY_FMT);
  setFormula(ws3A, s3ATotalRow, 8, sum3A('H'), round2(aSub.hose_repair_cost), MONEY_FMT);
  setFormula(ws3A, s3ATotalRow, 9, sum3A('I'), round2(aSub.service_cost || 0), MONEY_FMT);
  setFormula(ws3A, s3ATotalRow, 10, sum3A('J'), round2(aSub.other_maintenance_cost), MONEY_FMT);
  setFormula(ws3A, s3ATotalRow, 11, sum3A('K'), round2(aSub.total_maintenance_cost), MONEY_FMT);
  setFormula(ws3A, s3ATotalRow, 12, sum3A('L'), round2(aSub.hiring_revenue), MONEY_FMT);
  setFormula(ws3A, s3ATotalRow, 13, `L${s3ATotalRow}-K${s3ATotalRow}`, round2(aSub.net_profit_excl_fuel), MONEY_FMT);
  setFormula(ws3A, s3ATotalRow, 14, `IF(L${s3ATotalRow}>0,M${s3ATotalRow}/L${s3ATotalRow},0)`, aSub.hiring_revenue > 0 ? aSub.net_profit_excl_fuel / aSub.hiring_revenue : 0, PCT_FMT);
  setFormula(ws3A, s3ATotalRow, 15, sum3A('O'), round2(aSub.fuel_cost), MONEY_FMT);
  setFormula(ws3A, s3ATotalRow, 16, sum3A('P'), round2(aSub.fuel_litres), LITRE_FMT);
  setText(ws3A, s3ATotalRow, 17, '');
  setText(ws3A, s3ATotalRow, 18, '');
  styleSummaryRowFill(ws3A, s3ATotalRow, 18, 'FF0F172A', 'FFFFFFFF');

  // =========================================================================
  // SHEET 4: 3B. Idle Cost-Drain Vehicles (17 columns A..Q — A..O preserve exact formula coords)
  // =========================================================================
  const ws3B = wb.addWorksheet('3B. Idle Cost-Drain Vehicles', { views: [{ state: 'frozen', ySplit: 4 }] });
  [15, 15, 22, 20, 18, 22, 20, 16, 15, 16, 16, 18, 16, 12, 10, 24, 24].forEach((w, i) => { ws3B.getColumn(i + 1).width = w; });
  styleTitleBand(ws3B, 17, 'SECTION 3B — Idle / Non-Hiring Cost-Drain Vehicles (Rs 0 Hiring Revenue, Maintenance > 0)', subMeta);
  styleHeaderRow(ws3B, 4, [
    'Vehicle Code', 'Registration', 'Brand / Type', 'Operational Status', 'Fleet Role',
    'Section', 'Site / Project', 'General (Rs)', 'Hose (Rs)', 'Service (Rs)', 'Other Maint (Rs)',
    'Total Maint Drain (Rs)', '⛽ Fuel Cost (Sep.)', 'Fuel Litres', 'Fuel Slips',
    'Site Status', 'Current Assigned Site',
  ], [13, 14, 15]);

  let r3B = 5;
  for (const v of part_3_vehicles.idle_cost_drain_vehicles) {
    const ws = v.working_signals || {};
    const isUnbilled = v.operational_status === 'WORKING_UNBILLED';
    const rowFill = isUnbilled ? 'FFFFFBEB' : 'FFFEF2F2';
    setText(ws3B, r3B, 1, v.code, { bold: true, fill: rowFill });
    setText(ws3B, r3B, 2, v.registration || '', { fill: rowFill });
    setText(ws3B, r3B, 3, [v.brand, v.type].filter(Boolean).join(' '), { fill: rowFill });
    setText(ws3B, r3B, 4, OP_STATUS_LABELS[v.operational_status] || v.operational_status, { bold: true, color: isUnbilled ? 'FF92400E' : 'FFB91C1C', fill: rowFill });
    setText(ws3B, r3B, 5, ROLE_LABELS[v.fleet_role] || v.fleet_role, { fill: rowFill });
    setText(ws3B, r3B, 6, v.section_name || '', { fill: rowFill });
    setText(ws3B, r3B, 7, v.project_name || '', { fill: rowFill });
    setMoney(ws3B, r3B, 8, v.general_repair_cost, { fill: rowFill });
    setMoney(ws3B, r3B, 9, v.hose_repair_cost, { color: 'FF6D28D9', fill: rowFill });
    setMoney(ws3B, r3B, 10, v.service_cost || 0, { color: 'FF0F766E', fill: rowFill });
    setMoney(ws3B, r3B, 11, v.other_maintenance_cost, { fill: rowFill });
    setFormula(ws3B, r3B, 12, `H${r3B}+I${r3B}+J${r3B}+K${r3B}`, round2(v.total_maintenance_cost), MONEY_FMT, { bold: true, color: 'FFB91C1C', fill: rowFill });
    setMoney(ws3B, r3B, 13, v.fuel_cost, { color: 'FF0369A1', fill: 'FFF0F9FF' });
    const fl = ws3B.getCell(r3B, 14); fl.value = round2(v.fuel_litres); fl.numFmt = LITRE_FMT; fl.alignment = { horizontal: 'right' }; fl.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0F9FF' } }; applyBorder(fl);
    setText(ws3B, r3B, 15, ws.fuel_slips || 0, { align: 'right', fill: 'FFF0F9FF' });
    setText(ws3B, r3B, 16, siteAssignmentPlain(v, hasSiteFilter), { bold: Boolean(v.is_transferred_out), color: v.is_transferred_out ? 'FF92400E' : null, fill: rowFill });
    setText(ws3B, r3B, 17, v.current_project_name || v.project_name || '', { fill: rowFill });
    r3B++;
  }
  const s3BTotalRow = r3B;
  const iSub = part_3_vehicles.idle_cost_drain_subtotal;
  ws3B.mergeCells(s3BTotalRow, 1, s3BTotalRow, 7);
  setText(ws3B, s3BTotalRow, 1, `TOTAL IDLE / NON-HIRING MAINTENANCE DRAIN (${iSub.vehicle_count} vehicle(s))`);
  if (r3B > 5) {
    const end = r3B - 1;
    setFormula(ws3B, s3BTotalRow, 8, `SUM(H5:H${end})`, round2(iSub.general_repair_cost), MONEY_FMT);
    setFormula(ws3B, s3BTotalRow, 9, `SUM(I5:I${end})`, round2(iSub.hose_repair_cost), MONEY_FMT);
    setFormula(ws3B, s3BTotalRow, 10, `SUM(J5:J${end})`, round2(iSub.service_cost || 0), MONEY_FMT);
    setFormula(ws3B, s3BTotalRow, 11, `SUM(K5:K${end})`, round2(iSub.other_maintenance_cost), MONEY_FMT);
    setFormula(ws3B, s3BTotalRow, 12, `SUM(L5:L${end})`, round2(iSub.total_maintenance_cost), MONEY_FMT);
    setFormula(ws3B, s3BTotalRow, 13, `SUM(M5:M${end})`, round2(iSub.fuel_cost), MONEY_FMT);
    setFormula(ws3B, s3BTotalRow, 14, `SUM(N5:N${end})`, round2(iSub.fuel_litres), LITRE_FMT);
    setFormula(ws3B, s3BTotalRow, 15, `SUM(O5:O${end})`, part_3_vehicles.idle_cost_drain_vehicles.reduce((a, v) => a + ((v.working_signals && v.working_signals.fuel_slips) || 0), 0), '#,##0');
    setText(ws3B, s3BTotalRow, 16, '');
    setText(ws3B, s3BTotalRow, 17, '');
    ws3B.autoFilter = { from: 'A4', to: `Q${end}` };
  } else {
    for (let c = 8; c <= 15; c++) setMoney(ws3B, s3BTotalRow, c, 0);
    setText(ws3B, s3BTotalRow, 16, '');
    setText(ws3B, s3BTotalRow, 17, '');
  }
  styleSummaryRowFill(ws3B, s3BTotalRow, 17, 'FF7F1D1D', 'FFFFFFFF');

  // Anchor Sheet 1 Active Fleet Net (B12) & Idle Drain (B13) directly to 3A/3B totals so the
  // Executive Waterfall (Active - Idle - Unalloc = Overall Net) holds to Rs 0.00 in BOTH Section and Project modes!
  setFormula(wsExec, 12, 2, `'3A. Active Vehicles'!M${s3ATotalRow}`, round2(sp.active_fleet_net_profit), MONEY_FMT, { bold: true, color: 'FF047857' });
  setFormula(wsExec, 13, 2, `'3B. Idle Cost-Drain Vehicles'!L${s3BTotalRow}`, round2(sp.idle_repair_drain), MONEY_FMT, { bold: true, color: 'FFB91C1C', fill: 'FFFEF2F2' });

  // =========================================================================
  // SHEET 5: 4A. General Repairs Detail (16 columns A..P; A..N preserve exact formula coords)
  // =========================================================================
  const ws4A = wb.addWorksheet('4A. General Repairs Detail', { views: [{ state: 'frozen', ySplit: 4 }] });
  [22, 14, 14, 16, 12, 18, 16, 18, 38, 9, 14, 14, 14, 16, 24, 22].forEach((w, i) => { ws4A.getColumn(i + 1).width = w; });
  styleTitleBand(ws4A, 16, 'SECTION 4A — Itemized General Repairs (Job Labour/Parts/Oil + Direct Issues/Oil)', subMeta);
  styleHeaderRow(ws4A, 4, [
    'Section', 'Vehicle Code', 'Registration', 'Status', 'Date', 'Stream / Source', 'Ref / Job No',
    'Category / Type', 'Description', 'Qty', 'Labour (Rs)', 'Parts (Rs)', 'Oil (Rs)', 'General Repair (Rs)',
    'Attributed Site', 'Vehicle Site Status',
  ]);
  let r4A = 5;
  let c4ALab = 0; let c4AParts = 0; let c4AOil = 0; let c4ATot = 0;
  if (opts.include_part_c) {
    for (const v of part_4_details) {
      const vehSiteSt = siteAssignmentPlain(v, hasSiteFilter);
      for (const g of v.general_repairs) {
        setText(ws4A, r4A, 1, v.section_name);
        setText(ws4A, r4A, 2, v.code, { bold: true });
        setText(ws4A, r4A, 3, v.registration || '');
        setText(ws4A, r4A, 4, OP_STATUS_LABELS[v.operational_status] || v.operational_status);
        setText(ws4A, r4A, 5, g.date);
        setText(ws4A, r4A, 6, g.source);
        setText(ws4A, r4A, 7, g.ref);
        setText(ws4A, r4A, 8, g.category || '');
        setText(ws4A, r4A, 9, g.description || '', { wrap: true });
        const qc = ws4A.getCell(r4A, 10); qc.value = round2(g.qty); qc.numFmt = '#,##0.00'; qc.alignment = { horizontal: 'right' }; applyBorder(qc);
        setMoney(ws4A, r4A, 11, g.labour_cost);
        setMoney(ws4A, r4A, 12, g.parts_cost);
        setMoney(ws4A, r4A, 13, g.oil_cost);
        setMoney(ws4A, r4A, 14, g.total_cost, { bold: true });
        setText(ws4A, r4A, 15, g.project_name || v.project_name || '');
        setText(ws4A, r4A, 16, vehSiteSt);
        c4ALab += toCents(g.labour_cost);
        c4AParts += toCents(g.parts_cost);
        c4AOil += toCents(g.oil_cost);
        c4ATot += g.total_cents;
        r4A++;
      }
    }
  }
  const s4ATotalRow = r4A;
  ws4A.mergeCells(s4ATotalRow, 1, s4ATotalRow, 10);
  setText(ws4A, s4ATotalRow, 1, `TOTAL GENERAL REPAIRS (${r4A - 5} line(s))`);
  if (r4A > 5) {
    const end = r4A - 1;
    setFormula(ws4A, s4ATotalRow, 11, `SUM(K5:K${end})`, fromCents(c4ALab), MONEY_FMT);
    setFormula(ws4A, s4ATotalRow, 12, `SUM(L5:L${end})`, fromCents(c4AParts), MONEY_FMT);
    setFormula(ws4A, s4ATotalRow, 13, `SUM(M5:M${end})`, fromCents(c4AOil), MONEY_FMT);
    setFormula(ws4A, s4ATotalRow, 14, `SUM(N5:N${end})`, fromCents(c4ATot), MONEY_FMT);
    setText(ws4A, s4ATotalRow, 15, '');
    setText(ws4A, s4ATotalRow, 16, '');
    ws4A.autoFilter = { from: 'A4', to: `P${end}` };
  } else {
    for (let c = 11; c <= 14; c++) setMoney(ws4A, s4ATotalRow, c, 0);
    setText(ws4A, s4ATotalRow, 15, '');
    setText(ws4A, s4ATotalRow, 16, '');
  }
  styleSummaryRowFill(ws4A, s4ATotalRow, 16, 'FF0F172A', 'FFFFFFFF');

  // =========================================================================
  // SHEET 6: 4B. Hose Repairs Detail (16 columns A..P; A..N preserve exact formula coords)
  // =========================================================================
  const ws4B = wb.addWorksheet('4B. Hose Repairs Detail', { views: [{ state: 'frozen', ySplit: 4 }] });
  [22, 14, 14, 16, 12, 18, 18, 10, 8, 42, 14, 14, 16, 14, 24, 22].forEach((w, i) => { ws4B.getColumn(i + 1).width = w; });
  styleTitleBand(ws4B, 16, 'SECTION 4B — Itemized Hydraulic Hose Repair Invoices', subMeta);
  styleHeaderRow(ws4B, 4, [
    'Section', 'Vehicle Code', 'Registration', 'Status', 'Date', 'Invoice No', 'Cost Status',
    'Warranty', 'Lines', 'Hose Items Summary', 'Our Cost (Rs)', 'Billed (Rs)', 'Effective Cost (Rs)', 'Savings (Rs)',
    'Attributed Site', 'Vehicle Site Status',
  ]);
  let r4B = 5;
  let c4BOur = 0; let c4BBill = 0; let c4BEff = 0; let c4BSav = 0;
  if (opts.include_part_c) {
    for (const v of part_4_details) {
      const vehSiteSt = siteAssignmentPlain(v, hasSiteFilter);
      for (const h of v.hose_repairs) {
        setText(ws4B, r4B, 1, v.section_name);
        setText(ws4B, r4B, 2, v.code, { bold: true });
        setText(ws4B, r4B, 3, v.registration || '');
        setText(ws4B, r4B, 4, OP_STATUS_LABELS[v.operational_status] || v.operational_status);
        setText(ws4B, r4B, 5, h.date);
        setText(ws4B, r4B, 6, h.invoice_no);
        setText(ws4B, r4B, 7, h.cost_status);
        setText(ws4B, r4B, 8, h.is_warranty ? 'Yes' : 'No', { align: 'center' });
        setText(ws4B, r4B, 9, h.line_count, { align: 'right' });
        setText(ws4B, r4B, 10, h.items_summary, { wrap: true });
        setMoney(ws4B, r4B, 11, h.our_cost);
        setMoney(ws4B, r4B, 12, h.billed_amount);
        setMoney(ws4B, r4B, 13, h.effective_cost, { bold: true, color: 'FF6D28D9' });
        setMoney(ws4B, r4B, 14, h.market_savings, { color: 'FF047857' });
        setText(ws4B, r4B, 15, h.project_name || v.project_name || '');
        setText(ws4B, r4B, 16, vehSiteSt);
        c4BOur += toCents(h.our_cost);
        c4BBill += toCents(h.billed_amount);
        c4BEff += h.effective_cents;
        c4BSav += toCents(h.market_savings);
        r4B++;
      }
    }
  }
  const s4BTotalRow = r4B;
  ws4B.mergeCells(s4BTotalRow, 1, s4BTotalRow, 10);
  setText(ws4B, s4BTotalRow, 1, `TOTAL HOSE REPAIRS (${r4B - 5} invoice(s))`);
  if (r4B > 5) {
    const end = r4B - 1;
    setFormula(ws4B, s4BTotalRow, 11, `SUM(K5:K${end})`, fromCents(c4BOur), MONEY_FMT);
    setFormula(ws4B, s4BTotalRow, 12, `SUM(L5:L${end})`, fromCents(c4BBill), MONEY_FMT);
    setFormula(ws4B, s4BTotalRow, 13, `SUM(M5:M${end})`, fromCents(c4BEff), MONEY_FMT);
    setFormula(ws4B, s4BTotalRow, 14, `SUM(N5:N${end})`, fromCents(c4BSav), MONEY_FMT);
    setText(ws4B, s4BTotalRow, 15, '');
    setText(ws4B, s4BTotalRow, 16, '');
    ws4B.autoFilter = { from: 'A4', to: `P${end}` };
  } else {
    for (let c = 11; c <= 14; c++) setMoney(ws4B, s4BTotalRow, c, 0);
    setText(ws4B, s4BTotalRow, 15, '');
    setText(ws4B, s4BTotalRow, 16, '');
  }
  styleSummaryRowFill(ws4B, s4BTotalRow, 16, 'FF0F172A', 'FFFFFFFF');

  // =========================================================================
  // SHEET 7: 4C. Service Records Detail (19 columns A..S; A..Q preserve exact formula coords)
  // =========================================================================
  const ws4C = wb.addWorksheet('4C. Service Records Detail', { views: [{ state: 'frozen', ySplit: 4 }] });
  [22, 14, 14, 16, 12, 20, 16, 15, 20, 22, 20, 13, 13, 13, 13, 13, 16, 24, 22].forEach((w, i) => { ws4C.getColumn(i + 1).width = w; });
  styleTitleBand(ws4C, 19, 'SECTION 4C — Itemized Vehicle Service Records (Internal Workshop, External Vendor & Standalone Service Job Cards)', subMeta);
  styleHeaderRow(ws4C, 4, [
    'Section', 'Vehicle Code', 'Registration', 'Status', 'Date', 'Source', 'Job / Service No', 'Invoice No',
    'Service Type', 'Performed By / Vendor', 'Meter / Next Due', 'Oils (Rs)', 'Filters (Rs)', 'Parts (Rs)',
    'Labour/Sun (Rs)', 'External (Rs)', 'Service Cost (Rs)', 'Attributed Site', 'Vehicle Site Status',
  ]);
  let r4C = 5;
  let c4COil = 0; let c4CFlt = 0; let c4CParts = 0; let c4CLab = 0; let c4CExt = 0; let c4CTot = 0;
  if (opts.include_part_c) {
    for (const v of part_4_details) {
      const vehSiteSt = siteAssignmentPlain(v, hasSiteFilter);
      for (const sv of v.service_records || []) {
        setText(ws4C, r4C, 1, v.section_name);
        setText(ws4C, r4C, 2, v.code, { bold: true });
        setText(ws4C, r4C, 3, v.registration || '');
        setText(ws4C, r4C, 4, OP_STATUS_LABELS[v.operational_status] || v.operational_status);
        setText(ws4C, r4C, 5, sv.date);
        setText(ws4C, r4C, 6, sv.source || 'Workshop Service Record');
        setText(ws4C, r4C, 7, sv.ref || '');
        setText(ws4C, r4C, 8, sv.invoice_no || '');
        setText(ws4C, r4C, 9, sv.service_type || 'Preventive Service');
        setText(ws4C, r4C, 10, sv.performed_by_label || '');
        setText(ws4C, r4C, 11, sv.meter_display || '—');
        setMoney(ws4C, r4C, 12, sv.oils_cost || 0);
        setMoney(ws4C, r4C, 13, sv.filters_cost || 0);
        setMoney(ws4C, r4C, 14, sv.service_parts_cost || 0);
        setMoney(ws4C, r4C, 15, sv.labour_sundry_cost || 0);
        setMoney(ws4C, r4C, 16, sv.external_service_charge || 0);
        setMoney(ws4C, r4C, 17, sv.total_cost, { bold: true, color: 'FF0F766E' });
        setText(ws4C, r4C, 18, sv.project_name || sv.site_location || v.project_name || '');
        setText(ws4C, r4C, 19, vehSiteSt);
        c4COil += toCents(sv.oils_cost || 0);
        c4CFlt += toCents(sv.filters_cost || 0);
        c4CParts += toCents(sv.service_parts_cost || 0);
        c4CLab += toCents(sv.labour_sundry_cost || 0);
        c4CExt += toCents(sv.external_service_charge || 0);
        c4CTot += sv.total_cents;
        r4C++;
      }
    }
  }
  const s4CTotalRow = r4C;
  ws4C.mergeCells(s4CTotalRow, 1, s4CTotalRow, 11);
  setText(ws4C, s4CTotalRow, 1, `TOTAL SERVICE COST (${r4C - 5} service record(s))`);
  if (r4C > 5) {
    const end = r4C - 1;
    setFormula(ws4C, s4CTotalRow, 12, `SUM(L5:L${end})`, fromCents(c4COil), MONEY_FMT);
    setFormula(ws4C, s4CTotalRow, 13, `SUM(M5:M${end})`, fromCents(c4CFlt), MONEY_FMT);
    setFormula(ws4C, s4CTotalRow, 14, `SUM(N5:N${end})`, fromCents(c4CParts), MONEY_FMT);
    setFormula(ws4C, s4CTotalRow, 15, `SUM(O5:O${end})`, fromCents(c4CLab), MONEY_FMT);
    setFormula(ws4C, s4CTotalRow, 16, `SUM(P5:P${end})`, fromCents(c4CExt), MONEY_FMT);
    setFormula(ws4C, s4CTotalRow, 17, `SUM(Q5:Q${end})`, fromCents(c4CTot), MONEY_FMT);
    setText(ws4C, s4CTotalRow, 18, '');
    setText(ws4C, s4CTotalRow, 19, '');
    ws4C.autoFilter = { from: 'A4', to: `S${end}` };
  } else {
    for (let c = 12; c <= 17; c++) setMoney(ws4C, s4CTotalRow, c, 0);
    setText(ws4C, s4CTotalRow, 18, '');
    setText(ws4C, s4CTotalRow, 19, '');
  }
  styleSummaryRowFill(ws4C, s4CTotalRow, 19, 'FF0F172A', 'FFFFFFFF');

  // =========================================================================
  // SHEET 8: 4D. Other Maint Detail (13 columns A..M; A..K preserve exact formula coords)
  // =========================================================================
  const ws4D = wb.addWorksheet('4D. Other Maint Detail', { views: [{ state: 'frozen', ySplit: 4 }] });
  [22, 14, 14, 16, 12, 20, 16, 20, 44, 9, 16, 24, 22].forEach((w, i) => { ws4D.getColumn(i + 1).width = w; });
  styleTitleBand(ws4D, 13, 'SECTION 4D — Itemized Other Repair / Maintenance Costs (Tyre/Battery, Direct General, External/CCOM, Vehicle Other)', subMeta);
  styleHeaderRow(ws4D, 4, [
    'Section', 'Vehicle Code', 'Registration', 'Status', 'Date', 'Stream / Source', 'Ref / Job No',
    'Category', 'Description', 'Qty', 'Other Maint Cost (Rs)', 'Attributed Site', 'Vehicle Site Status',
  ]);
  let r4D = 5;
  let c4DTot = 0;
  if (opts.include_part_c) {
    for (const v of part_4_details) {
      const vehSiteSt = siteAssignmentPlain(v, hasSiteFilter);
      for (const o of v.other_maintenance) {
        setText(ws4D, r4D, 1, v.section_name);
        setText(ws4D, r4D, 2, v.code, { bold: true });
        setText(ws4D, r4D, 3, v.registration || '');
        setText(ws4D, r4D, 4, OP_STATUS_LABELS[v.operational_status] || v.operational_status);
        setText(ws4D, r4D, 5, o.date);
        setText(ws4D, r4D, 6, o.source);
        setText(ws4D, r4D, 7, o.ref);
        setText(ws4D, r4D, 8, o.category || '');
        setText(ws4D, r4D, 9, o.description || '', { wrap: true });
        const qc = ws4D.getCell(r4D, 10); qc.value = round2(o.qty); qc.numFmt = '#,##0.00'; qc.alignment = { horizontal: 'right' }; applyBorder(qc);
        setMoney(ws4D, r4D, 11, o.total_cost, { bold: true });
        setText(ws4D, r4D, 12, o.project_name || v.project_name || '');
        setText(ws4D, r4D, 13, vehSiteSt);
        c4DTot += o.total_cents;
        r4D++;
      }
    }
  }
  const s4DTotalRow = r4D;
  ws4D.mergeCells(s4DTotalRow, 1, s4DTotalRow, 10);
  setText(ws4D, s4DTotalRow, 1, `TOTAL OTHER MAINTENANCE COSTS (${r4D - 5} line(s))`);
  if (r4D > 5) {
    const end = r4D - 1;
    setFormula(ws4D, s4DTotalRow, 11, `SUM(K5:K${end})`, fromCents(c4DTot), MONEY_FMT);
    setText(ws4D, s4DTotalRow, 12, '');
    setText(ws4D, s4DTotalRow, 13, '');
    ws4D.autoFilter = { from: 'A4', to: `M${end}` };
  } else {
    setMoney(ws4D, s4DTotalRow, 11, 0);
    setText(ws4D, s4DTotalRow, 12, '');
    setText(ws4D, s4DTotalRow, 13, '');
  }
  styleSummaryRowFill(ws4D, s4DTotalRow, 13, 'FF0F172A', 'FFFFFFFF');

  // =========================================================================
  // SHEET 9: 4E. Hiring Revenue Detail (18 columns A..R; A..Q preserve exact formula coords)
  // =========================================================================
  const ws4E = wb.addWorksheet('4E. Hiring Revenue Detail', { views: [{ state: 'frozen', ySplit: 4 }] });
  [22, 14, 14, 10, 12, 18, 13, 24, 11, 10, 9, 14, 15, 14, 14, 14, 17, 22].forEach((w, i) => { ws4E.getColumn(i + 1).width = w; });
  styleTitleBand(ws4E, 18, 'SECTION 4E — Itemized Hiring Revenue Bills & Manual Entries', subMeta);
  styleHeaderRow(ws4E, 4, [
    'Section', 'Vehicle Code', 'Registration', 'Period', 'Date', 'Invoice / Ref', 'Source',
    'Project / Site', 'Rate Basis', 'Status', 'Units', 'Rate (Rs)', 'Gross Rental (Rs)',
    'BD Deduct (Rs)', 'Credit Notes (Rs)', 'Fuel Rech Memo (Rs)', 'Hiring Revenue (Rs)',
    'Vehicle Site Status',
  ]);
  let r4E = 5;
  let c4ERent = 0; let c4EBd = 0; let c4ECn = 0; let c4EFuelR = 0; let c4ERev = 0;
  if (opts.include_part_c) {
    for (const v of part_4_details) {
      const vehSiteSt = siteAssignmentPlain(v, hasSiteFilter);
      for (const h of v.hiring_revenue) {
        setText(ws4E, r4E, 1, v.section_name);
        setText(ws4E, r4E, 2, v.code, { bold: true });
        setText(ws4E, r4E, 3, v.registration || '');
        setText(ws4E, r4E, 4, h.month || '');
        setText(ws4E, r4E, 5, h.date || '');
        setText(ws4E, r4E, 6, h.invoice_no || '');
        setText(ws4E, r4E, 7, h.source || 'fleet_bill');
        setText(ws4E, r4E, 8, h.project_name || '');
        setText(ws4E, r4E, 9, h.rate_basis || '');
        setText(ws4E, r4E, 10, h.status || '', { align: 'center' });
        const uc = ws4E.getCell(r4E, 11); uc.value = round2(h.billable_units); uc.numFmt = '#,##0.0'; uc.alignment = { horizontal: 'right' }; applyBorder(uc);
        setMoney(ws4E, r4E, 12, h.rate);
        setMoney(ws4E, r4E, 13, h.rental_gross);
        setMoney(ws4E, r4E, 14, h.breakdown_deduction);
        setMoney(ws4E, r4E, 15, h.credit_notes || 0);
        setMoney(ws4E, r4E, 16, h.fuel_recharge);
        setMoney(ws4E, r4E, 17, h.hiring_revenue, { bold: true, color: 'FF1D4ED8' });
        setText(ws4E, r4E, 18, vehSiteSt);
        c4ERent += toCents(h.rental_gross);
        c4EBd += toCents(h.breakdown_deduction);
        c4ECn += toCents(h.credit_notes || 0);
        c4EFuelR += toCents(h.fuel_recharge);
        c4ERev += h.revenue_cents;
        r4E++;
      }
    }
  }
  const s4ETotalRow = r4E;
  ws4E.mergeCells(s4ETotalRow, 1, s4ETotalRow, 12);
  setText(ws4E, s4ETotalRow, 1, `TOTAL HIRING REVENUE (${r4E - 5} record(s))`);
  if (r4E > 5) {
    const end = r4E - 1;
    setFormula(ws4E, s4ETotalRow, 13, `SUM(M5:M${end})`, fromCents(c4ERent), MONEY_FMT);
    setFormula(ws4E, s4ETotalRow, 14, `SUM(N5:N${end})`, fromCents(c4EBd), MONEY_FMT);
    setFormula(ws4E, s4ETotalRow, 15, `SUM(O5:O${end})`, fromCents(c4ECn), MONEY_FMT);
    setFormula(ws4E, s4ETotalRow, 16, `SUM(P5:P${end})`, fromCents(c4EFuelR), MONEY_FMT);
    setFormula(ws4E, s4ETotalRow, 17, `SUM(Q5:Q${end})`, fromCents(c4ERev), MONEY_FMT);
    setText(ws4E, s4ETotalRow, 18, '');
    ws4E.autoFilter = { from: 'A4', to: `R${end}` };
  } else {
    for (let c = 13; c <= 17; c++) setMoney(ws4E, s4ETotalRow, c, 0);
    setText(ws4E, s4ETotalRow, 18, '');
  }
  styleSummaryRowFill(ws4E, s4ETotalRow, 18, 'FF0F172A', 'FFFFFFFF');

  // =========================================================================
  // SHEET 10: 5A. Separate Fuel Log (16 columns A..P; A..N preserve exact formula coords)
  // =========================================================================
  const ws5A = wb.addWorksheet('5A. Separate Fuel Log', { views: [{ state: 'frozen', ySplit: 4 }] });
  [22, 14, 14, 16, 12, 10, 16, 20, 14, 18, 12, 12, 12, 16, 24, 22].forEach((w, i) => { ws5A.getColumn(i + 1).width = w; });
  styleTitleBand(ws5A, 16, 'SECTION 5A — Separate Fuel Dispense Log (Informational — NEVER Deducted from Hiring Revenue)', subMeta);
  styleHeaderRow(ws5A, 4, [
    'Section', 'Vehicle Code', 'Registration', 'Status', 'Date', 'Month', 'Slip / Issue No',
    'Tank / Bowser', 'Fuel Type', 'Driver', 'Meter', 'Litres', 'Rate / L (Rs)', 'Separate Fuel Cost (Rs)',
    'Attributed Site', 'Vehicle Site Status',
  ], [12, 13, 14]);
  let r5A = 5;
  let c5AFuel = 0; let c5ALitres = 0;
  if (opts.include_part_c) {
    for (const v of part_4_details) {
      const vehSiteSt = siteAssignmentPlain(v, hasSiteFilter);
      for (const f of v.fuel_logs) {
        setText(ws5A, r5A, 1, v.section_name);
        setText(ws5A, r5A, 2, v.code, { bold: true });
        setText(ws5A, r5A, 3, v.registration || '');
        setText(ws5A, r5A, 4, OP_STATUS_LABELS[v.operational_status] || v.operational_status);
        setText(ws5A, r5A, 5, f.date);
        setText(ws5A, r5A, 6, f.month || '');
        setText(ws5A, r5A, 7, f.issue_no || '');
        setText(ws5A, r5A, 8, f.tank_name || 'Bowser');
        setText(ws5A, r5A, 9, f.fuel_type || 'AUTO_DIESEL');
        setText(ws5A, r5A, 10, f.driver_name || '');
        const mc = ws5A.getCell(r5A, 11);
        mc.value = f.meter_reading != null ? round2(f.meter_reading) : '';
        if (f.meter_reading != null) mc.numFmt = '#,##0.0';
        mc.alignment = { horizontal: 'right' };
        applyBorder(mc);
        const lc = ws5A.getCell(r5A, 12); lc.value = round2(f.litres); lc.numFmt = '#,##0.00'; lc.alignment = { horizontal: 'right' }; applyBorder(lc);
        setMoney(ws5A, r5A, 13, f.rate_per_litre);
        setMoney(ws5A, r5A, 14, f.total_cost, { bold: true, color: 'FF0369A1' });
        setText(ws5A, r5A, 15, f.project_name || v.project_name || '');
        setText(ws5A, r5A, 16, vehSiteSt);
        c5AFuel += f.total_cents;
        c5ALitres += Number(f.litres) || 0;
        r5A++;
      }
    }
  }
  const s5ATotalRow = r5A;
  ws5A.mergeCells(s5ATotalRow, 1, s5ATotalRow, 11);
  setText(ws5A, s5ATotalRow, 1, `TOTAL SEPARATE FUEL (${r5A - 5} dispense slip(s) — NOT DEDUCTED)`);
  if (r5A > 5) {
    const end = r5A - 1;
    setFormula(ws5A, s5ATotalRow, 12, `SUM(L5:L${end})`, round2(c5ALitres), '#,##0.00');
    setFormula(ws5A, s5ATotalRow, 13, `IF(L${s5ATotalRow}>0,N${s5ATotalRow}/L${s5ATotalRow},0)`, c5ALitres > 0 ? round2(fromCents(c5AFuel) / c5ALitres) : 0, MONEY_FMT);
    setFormula(ws5A, s5ATotalRow, 14, `SUM(N5:N${end})`, fromCents(c5AFuel), MONEY_FMT);
    setText(ws5A, s5ATotalRow, 15, '');
    setText(ws5A, s5ATotalRow, 16, '');
    ws5A.autoFilter = { from: 'A4', to: `P${end}` };
  } else {
    setMoney(ws5A, s5ATotalRow, 12, 0);
    setMoney(ws5A, s5ATotalRow, 13, 0);
    setMoney(ws5A, s5ATotalRow, 14, 0);
    setText(ws5A, s5ATotalRow, 15, '');
    setText(ws5A, s5ATotalRow, 16, '');
  }
  styleSummaryRowFill(ws5A, s5ATotalRow, 16, 'FF0C4A6E', 'FFFFFFFF');

  // =========================================================================
  // SHEET 11: 5B. Reconciliation & Audit (7-Row Cross-Sheet Exact Proof)
  // =========================================================================
  const ws5B = wb.addWorksheet('5B. Reconciliation & Audit');
  [36, 20, 20, 20, 18, 36].forEach((w, i) => { ws5B.getColumn(i + 1).width = w; });
  styleTitleBand(ws5B, 6, 'SECTION 5B — Financial Reconciliation, Accounting Basis & Data Quality Audit', subMeta);

  styleHeaderRow(ws5B, 5, ['Reconciliation Check', 'Section 2 (Sections)', 'Section 3 (Active+Idle+Unalloc)', 'Section 4/5A (Itemized)', 'Max Variance (Rs)', 'Status']);
  const uRow = part_3_vehicles.unallocated_row;
  const fOnly = part_3_vehicles.fuel_only_subtotal;
  const uGen = uRow ? round2(uRow.general_repair_cost) : 0;
  const uHose = uRow ? round2(uRow.hose_repair_cost) : 0;
  const uSvc = uRow ? round2(uRow.service_cost || 0) : 0;
  const uOth = uRow ? round2(uRow.other_maintenance_cost) : 0;
  const uRev = uRow ? round2(uRow.hiring_revenue) : 0;
  const uFuel = (uRow ? round2(uRow.fuel_cost) : 0) + round2(fOnly.fuel_cost);

  const recRows = [
    ['General Repair Cost', `'2. Section Summary'!F${sec2TotalRow}`, `'3A. Active Vehicles'!G${s3ATotalRow}+'3B. Idle Cost-Drain Vehicles'!H${s3BTotalRow}+${uGen}`, `'4A. General Repairs Detail'!N${s4ATotalRow}`, t.general_repair_cost],
    ['Hose Repair Cost', `'2. Section Summary'!G${sec2TotalRow}`, `'3A. Active Vehicles'!H${s3ATotalRow}+'3B. Idle Cost-Drain Vehicles'!I${s3BTotalRow}+${uHose}`, `'4B. Hose Repairs Detail'!M${s4BTotalRow}`, t.hose_repair_cost],
    ['Service Cost (Preventive & PM)', `'2. Section Summary'!H${sec2TotalRow}`, `'3A. Active Vehicles'!I${s3ATotalRow}+'3B. Idle Cost-Drain Vehicles'!J${s3BTotalRow}+${uSvc}`, `'4C. Service Records Detail'!Q${s4CTotalRow}`, t.service_cost || 0],
    ['Other Maintenance Costs', `'2. Section Summary'!I${sec2TotalRow}`, `'3A. Active Vehicles'!J${s3ATotalRow}+'3B. Idle Cost-Drain Vehicles'!K${s3BTotalRow}+${uOth}`, `'4D. Other Maint Detail'!K${s4DTotalRow}`, t.other_maintenance_cost],
    ['Hiring Revenue', `'2. Section Summary'!K${sec2TotalRow}`, `'3A. Active Vehicles'!L${s3ATotalRow}+${uRev}`, `'4E. Hiring Revenue Detail'!Q${s4ETotalRow}`, t.hiring_revenue],
    ['⛽ Separate Fuel Cost (Not Deducted)', `'2. Section Summary'!P${sec2TotalRow}`, `'3A. Active Vehicles'!O${s3ATotalRow}+'3B. Idle Cost-Drain Vehicles'!M${s3BTotalRow}+${uFuel}`, `'5A. Separate Fuel Log'!N${s5ATotalRow}`, t.fuel_cost],
  ];
  recRows.forEach((rr, idx) => {
    const r = 6 + idx;
    setText(ws5B, r, 1, rr[0], { bold: true });
    setFormula(ws5B, r, 2, rr[1], round2(rr[4]), MONEY_FMT);
    setFormula(ws5B, r, 3, rr[2], round2(rr[4]), MONEY_FMT);
    if (opts.include_part_c) {
      setFormula(ws5B, r, 4, rr[3], round2(rr[4]), MONEY_FMT);
      setFormula(ws5B, r, 5, `MAX(ABS(B${r}-C${r}),ABS(B${r}-D${r}))`, 0, MONEY_FMT);
      setFormula(ws5B, r, 6, `IF(ROUND(E${r},2)=0,"✓ RECONCILED (Rs 0.00)","⚠ VARIANCE")`, '✓ RECONCILED (Rs 0.00)', null, { align: 'center', bold: true, color: 'FF047857' });
    } else {
      setText(ws5B, r, 4, 'Omitted (Summary Only)', { align: 'center' });
      setFormula(ws5B, r, 5, `ABS(B${r}-C${r})`, 0, MONEY_FMT);
      setFormula(ws5B, r, 6, `IF(ROUND(E${r},2)=0,"✓ SEC 2/3 RECONCILED","⚠ VARIANCE")`, '✓ SEC 2/3 RECONCILED', null, { align: 'center', bold: true, color: 'FF047857' });
    }
  });

  // Net Waterfall Proof Row (Row 12)
  const wfRow = 12;
  setText(ws5B, wfRow, 1, 'Net Waterfall (Active − Idle − Unalloc = Overall)', { bold: true });
  setFormula(ws5B, wfRow, 2, `'1. Executive & Trend'!B12-'1. Executive & Trend'!B13-'1. Executive & Trend'!B14`, round2(sp.overall_net_excl_fuel), MONEY_FMT);
  setFormula(ws5B, wfRow, 3, `'1. Executive & Trend'!B15`, round2(sp.overall_net_excl_fuel), MONEY_FMT);
  setText(ws5B, wfRow, 4, 'Excl. Fuel Proof', { align: 'center' });
  setFormula(ws5B, wfRow, 5, `ABS(B${wfRow}-C${wfRow})`, 0, MONEY_FMT);
  setFormula(ws5B, wfRow, 6, `IF(ROUND(E${wfRow},2)=0,"✓ EXACT WATERFALL (Rs 0.00)","⚠ VARIANCE")`, '✓ EXACT WATERFALL (Rs 0.00)', null, { align: 'center', bold: true, color: 'FF047857' });

  let rRec = 14;
  styleHeaderRow(ws5B, rRec, ['Audit / Accounting Parameter', 'Value', 'Details', '', '', '']);
  ws5B.mergeCells(rRec, 3, rRec, 6);
  rRec++;

  const diag = reconciliation.diagnostics || {};
  const auditPairs = [
    ['Fuel Accounting Rule', 'NOT DEDUCTED', 'Fuel Cost is tracked/billed separately and never subtracted from Hiring Revenue'],
    ['Site Attribution Policy', 'TRANSACTION-LEVEL', 'Every transaction is attributed to the vehicle\'s site at the time of transaction (Current vs Transferred-Out historical costs preserved; zero cross-site fallback)'],
    ...(siteCtx ? [[
      'Site Scope & Historical Status',
      siteCtx.invalid
        ? 'INVALID SITE FILTER'
        : (siteCtx.is_empty_site_currently ? 'EMPTY SITE TODAY (0 CURRENT)' : `${siteCtx.current_in_scope_count || 0} CURRENT / ${siteCtx.historical_vehicle_count || 0} TRANSFERRED OUT`),
      siteCtx.invalid
        ? 'Invalid site filter returns explicit Rs 0.00 totals and 0 vehicles'
        : `${siteCtx.project_name} (${siteCtx.current_vehicle_count || 0} assigned today · ${siteCtx.historical_vehicle_count || 0} transferred-out vehicle(s) with historical activity in period)`,
    ]] : []),
    ['Report Type', meta.report_type === 'year_end' ? 'Year-End Financial Report' : 'Manual Period Report', meta.period.label],
    ['Hiring Revenue Basis', opts.revenue_basis, opts.revenue_basis_label],
    ['Draft Hire Bills Included', opts.include_draft_bills ? 'YES' : 'NO', `${diag.draft_hire_bills_count || 0} draft bill(s) = ${fmtMoney(diag.draft_hire_bills_amount || 0)}`],
    ['Hose Repair Cost Basis', opts.hose_basis, `${opts.hose_basis_label} (Pending fallback: ${opts.pending_hose_basis})`],
    ['Service Data & Dedup Policy', opts.include_services ? 'DEDICATED PILLAR' : 'EXCLUDED', `Service oils/filters/job cards are deduplicated from General Repairs; ±2d overlap advisory: ${diag.service_overlap_count || 0} item(s) (${fmtMoney(diag.service_overlap_amount || 0)})`],
    ['Working-Unbilled Thresholds', `>= ${opts.working_fuel_slips} slips OR >= ${opts.working_fuel_litres} L`, `${reportData.stats.working_unbilled_count} vehicle(s) flagged with working fuel/meter evidence & Rs 0 hire bill`],
    ['Driver Wages / Bata Included', opts.include_driver_wages ? 'YES' : 'NO (Other Expenses Only)', 'Non-wage vehicle_driver_other_costs.other_expenses are always included in Other Maintenance'],
    ['Shop Overhead Hoses (Non-Fleet)', `${diag.hose_overhead_count || 0} invoice(s)`, `${fmtMoney(diag.hose_overhead_amount || 0)} tracked as workshop overhead, excluded from vehicle P&L`],
    ['Unpriced Workshop Lines', `${(diag.unpriced_job_parts || 0) + (diag.unpriced_direct_issues || 0) + (diag.unpriced_oil_issues || 0) + (diag.unpriced_general_issues || 0) + (diag.unpriced_tyre_battery || 0) + (diag.unpriced_labour_lines || 0)}`, `Job Parts: ${diag.unpriced_job_parts || 0}, Direct: ${diag.unpriced_direct_issues || 0}, Oil: ${diag.unpriced_oil_issues || 0}, Gen: ${diag.unpriced_general_issues || 0}, T/B: ${diag.unpriced_tyre_battery || 0}, Labour: ${diag.unpriced_labour_lines || 0}`],
    ['Quarantined Date Anomalies', `${(diag.date_anomalies || []).length} record(s)`, 'Records dated before 2020-01-01 or after 2035-12-31 are excluded from operational totals'],
  ];
  for (const [k, v, d] of auditPairs) {
    setText(ws5B, rRec, 1, k, { bold: true });
    setText(ws5B, rRec, 2, v);
    ws5B.mergeCells(rRec, 3, rRec, 6);
    setText(ws5B, rRec, 3, d, { wrap: true });
    rRec++;
  }

  const anomalies = diag.date_anomalies || [];
  if (anomalies.length) {
    rRec += 2;
    styleHeaderRow(ws5B, rRec, ['Source Table', 'Row ID', 'Ref / Slip', 'Corrupted Date', 'Asset ID', 'Amount (Rs)']);
    rRec++;
    for (const a of anomalies) {
      setText(ws5B, rRec, 1, a.table);
      setText(ws5B, rRec, 2, String(a.row_id));
      setText(ws5B, rRec, 3, a.ref || '');
      setText(ws5B, rRec, 4, a.bad_date || '', { color: 'FFB91C1C', bold: true });
      setText(ws5B, rRec, 5, a.asset_id != null ? String(a.asset_id) : '');
      setMoney(ws5B, rRec, 6, a.amount);
      rRec++;
    }
  }

  return wb;
}

module.exports = {
  parseFinalReportOptions,
  buildFinalReportData,
  buildFinalReportPreview,
  renderFinalReportHtml,
  buildFinalReportWorkbook,
};
