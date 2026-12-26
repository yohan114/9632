'use strict';

/**
 * PostgreSQL Async Retroactive Fuel Tariff Re-Pricing & Draft Bill Refresh Engine
 *
 * Full async PostgreSQL parity with `src/lib/fuel/reprice.js`:
 *  - Resolves historical Ceypetco / effective `core.fuel_prices` tariffs
 *  - Respects `core.fleet_billing_period_locks` (whole-month and site-month locks)
 *  - Re-prices eligible `core.fuel_issues` atomically inside a transaction
 *  - Recalculates unlocked `DRAFT` `core.fleet_bills` + `core.fleet_bill_line_items`
 *  - Never modifies `FINAL`/`PAID` bills or locked billing periods
 *  - Records full audit trail in `core.audit_log`
 */

const { coreDb } = require('../../db/runtime');
const authRepo = require('../../db/repos/authRepo');
const { rethrowIfPgSqlError } = require('../../db/repos/pgErrorGuard');

function badRequest(msg) {
  const err = new Error(msg);
  err.status = 400;
  return err;
}

function normalizeIsoDate(raw, fieldName) {
  const s = String(raw || '').trim().slice(0, 10);
  if (!/^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/.test(s)) {
    throw badRequest(`Valid ${fieldName} (YYYY-MM-DD) is required`);
  }
  return s;
}

function addDays(isoDate, deltaDays) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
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

function slstDate10(raw) {
  if (!raw) return null;
  if (raw instanceof Date) {
    return new Date(raw.getTime() + 330 * 60000).toISOString().slice(0, 10);
  }
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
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
  return /^\d{4}-\d{2}-\d{2}$/.test(prefix) ? prefix : null;
}

function resolveIssueProjectId(fi, tankProjMap) {
  const tankKey = fi.source_tank_id || fi.bulk_tank_id;
  if (tankKey != null && tankProjMap && tankProjMap.has(String(tankKey))) {
    const tp = tankProjMap.get(String(tankKey));
    if (tp != null && Number(tp) > 0) return Number(tp);
  }
  for (const field of ['target_project_id', 'project_id', 'source_project_id']) {
    if (fi[field] != null && Number(fi[field]) > 0) return Number(fi[field]);
  }
  return null;
}

async function resolveTariffCentsPg(db, fuelType, slstDate) {
  const ft = String(fuelType || 'AUTO_DIESEL').trim().toUpperCase();
  const row = await db.get(
    `SELECT price_per_litre_cents, price_per_litre, CAST(effective_date AS TEXT) AS effective_date, source, notes
       FROM core.fuel_prices
      WHERE UPPER(COALESCE(fuel_type, fuel_kind)) = ?
        AND LEFT(CAST(effective_date AS TEXT), 10) <= ?
      ORDER BY effective_date DESC, id DESC
      LIMIT 1`,
    [ft, slstDate]
  );
  if (!row) return null;
  const cents = Number(row.price_per_litre_cents) || Math.round(Number(row.price_per_litre || 0) * 100);
  if (!Number.isFinite(cents) || cents <= 0) return null;
  return {
    cents: Math.round(cents),
    effectiveDate: String(row.effective_date || '').slice(0, 10),
    source: row.source || row.notes || 'Fuel Tariff',
  };
}

async function isPeriodLockedPg(db, periodKey, projectId = 0) {
  const s = String(periodKey || '').trim().slice(0, 7);
  if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(s)) return false;
  const pid = projectId != null && Number(projectId) > 0 ? Number(projectId) : 0;
  try {
    const row = await db.get(
      `SELECT id
         FROM core.fleet_billing_period_locks
        WHERE period_key = ?
          AND (project_id = 0 OR (? > 0 AND project_id = ?))
        LIMIT 1`,
      [s, pid, pid]
    );
    return Boolean(row);
  } catch (err) {
    rethrowIfPgSqlError(err);
    return false;
  }
}

async function previewFuelRepricePg({
  fromDate,
  toDate,
  fuelType = 'ALL',
  includeManual = false,
  projectId = null,
  db = coreDb(),
} = {}) {
  const start = normalizeIsoDate(fromDate, 'fromDate');
  const end = normalizeIsoDate(toDate, 'toDate');
  if (start > end) throw badRequest('fromDate must be on or before toDate');

  const normFuelFilter = String(fuelType || 'ALL').trim().toUpperCase() || 'ALL';
  const reqProjectId = projectId != null && projectId !== '' && String(projectId).toUpperCase() !== 'ALL'
    ? Number(projectId)
    : null;

  const [tanks, projects] = await Promise.all([
    db.all('SELECT id, project_id FROM core.fuel_tanks').catch((err) => { rethrowIfPgSqlError(err); return []; }),
    db.all('SELECT id, code, name FROM core.projects').catch((err) => { rethrowIfPgSqlError(err); return []; }),
  ]);

  const tankProjMap = new Map(tanks.map((t) => [String(t.id), t.project_id != null ? Number(t.project_id) : null]));
  const projectsMap = new Map(projects.map((p) => [Number(p.id), { id: Number(p.id), code: p.code || null, name: p.name || null }]));

  const winStart = addDays(start, -1);
  const winEnd = addDays(end, 1);
  const rows = await db.all(
    `SELECT *
       FROM core.fuel_issues
      WHERE COALESCE(is_voided, FALSE) = FALSE
        AND COALESCE(voided, FALSE) = FALSE
        AND LEFT(CAST(issue_date AS TEXT), 10) >= ?
        AND LEFT(CAST(issue_date AS TEXT), 10) <= ?
      ORDER BY issue_date ASC, id ASC`,
    [winStart, winEnd]
  );

  const lockCache = new Map();
  const tariffCache = new Map();
  const checkLocked = async (pk, pid) => {
    const k = `${pk}|${pid || 0}`;
    if (!lockCache.has(k)) lockCache.set(k, await isPeriodLockedPg(db, pk, pid || 0));
    return lockCache.get(k);
  };
  const getTariff = async (ft, dt) => {
    const k = `${ft}|${dt}`;
    if (!tariffCache.has(k)) tariffCache.set(k, await resolveTariffCentsPg(db, ft, dt));
    return tariffCache.get(k);
  };

  let skippedManualCount = 0;
  let skippedLockedCount = 0;
  let unchangedCount = 0;
  let totalLitres = 0;
  let oldTotalCostCents = 0;
  let newTotalCostCents = 0;

  const eligible = [];
  const byPeriodMap = new Map();
  const byFuelTypeMap = new Map();
  const affectedAssetPeriods = new Set();

  for (const fi of rows) {
    const slstDate = slstDate10(fi.issue_date);
    if (!slstDate || slstDate < start || slstDate > end) continue;

    const ft = String(fi.fuel_type || fi.fuel_kind || 'AUTO_DIESEL').trim().toUpperCase();
    if (normFuelFilter !== 'ALL' && ft !== normFuelFilter) continue;

    const pid = resolveIssueProjectId(fi, tankProjMap);
    if (reqProjectId != null && Number(pid) !== reqProjectId) continue;

    const periodKey = slstDate.slice(0, 7);
    if (await checkLocked(periodKey, pid)) {
      skippedLockedCount++;
      continue;
    }

    const isManual = fi.is_manual === true || Number(fi.is_manual || 0) === 1;
    if (isManual && !includeManual) {
      skippedManualCount++;
      continue;
    }

    const tariff = await getTariff(ft, slstDate);
    if (!tariff) continue;

    const litres = Number(fi.litres || 0);
    if (!Number.isFinite(litres) || litres <= 0) continue;

    const oldPriceCents = Math.round(
      Number(fi.price_per_litre_cents || fi.fuel_price_cents || Math.round(Number(fi.unit_price || 0) * 100) || 0)
    );
    const rawOldTotal = Number(fi.total_cost_cents || fi.cost_cents || Math.round(Number(fi.total_price || 0) * 100) || 0);
    const oldTotalCents = rawOldTotal > 0 ? Math.round(rawOldTotal) : Math.round(litres * oldPriceCents);
    const newPriceCents = tariff.cents;
    const newTotalCents = Math.round(litres * newPriceCents);

    if (oldPriceCents === newPriceCents && oldTotalCents === newTotalCents) {
      unchangedCount++;
      continue;
    }

    const deltaCents = newTotalCents - oldTotalCents;
    const projInfo = pid != null ? projectsMap.get(Number(pid)) : null;

    eligible.push({
      id: fi.id,
      issueDate: slstDate,
      slstDate,
      periodKey,
      assetId: fi.asset_id != null ? Number(fi.asset_id) : null,
      assetCode: fi.asset_code || fi.vehicle_ref || null,
      projectId: pid != null ? Number(pid) : null,
      projectName: projInfo ? projInfo.name : null,
      fuelType: ft,
      litres: Math.round(litres * 1000) / 1000,
      oldPriceCents,
      newPriceCents,
      oldTotalCents,
      newTotalCents,
      deltaCents,
      tariffEffectiveDate: tariff.effectiveDate,
    });

    totalLitres += litres;
    oldTotalCostCents += oldTotalCents;
    newTotalCostCents += newTotalCents;

    if (fi.asset_id != null) affectedAssetPeriods.add(`${periodKey}|${Number(fi.asset_id)}`);

    const pStat = byPeriodMap.get(periodKey) || {
      periodKey, count: 0, litres: 0, oldCostCents: 0, newCostCents: 0, deltaCents: 0,
    };
    pStat.count++;
    pStat.litres += litres;
    pStat.oldCostCents += oldTotalCents;
    pStat.newCostCents += newTotalCents;
    pStat.deltaCents += deltaCents;
    byPeriodMap.set(periodKey, pStat);

    const fStat = byFuelTypeMap.get(ft) || {
      fuelType: ft, count: 0, litres: 0, oldCostCents: 0, newCostCents: 0, deltaCents: 0,
    };
    fStat.count++;
    fStat.litres += litres;
    fStat.oldCostCents += oldTotalCents;
    fStat.newCostCents += newTotalCents;
    fStat.deltaCents += deltaCents;
    byFuelTypeMap.set(ft, fStat);
  }

  let impactedDraftBillsCount = 0;
  let impactedFinalBillsCount = 0;
  if (affectedAssetPeriods.size > 0) {
    const periods = [...new Set([...affectedAssetPeriods].map((k) => k.split('|')[0]))];
    const placeholders = periods.map(() => '?').join(',');
    const bills = await db.all(
      `SELECT id, period_key, asset_id, status
         FROM core.fleet_bills
        WHERE status != 'VOID'
          AND asset_id IS NOT NULL
          AND period_key IN (${placeholders})`,
      periods
    );
    for (const b of bills) {
      if (!affectedAssetPeriods.has(`${b.period_key}|${Number(b.asset_id)}`)) continue;
      if (b.status === 'DRAFT') impactedDraftBillsCount++;
      else if (b.status === 'FINAL' || b.status === 'PAID') impactedFinalBillsCount++;
    }
  }

  const byPeriod = [...byPeriodMap.values()].map((r) => ({ ...r, litres: Math.round(r.litres * 100) / 100 }));
  const byFuelType = [...byFuelTypeMap.values()].map((r) => ({ ...r, litres: Math.round(r.litres * 100) / 100 }));

  return {
    fromDate: start,
    toDate: end,
    fuelType: normFuelFilter,
    includeManual: Boolean(includeManual),
    eligibleCount: eligible.length,
    totalLitres: Math.round(totalLitres * 100) / 100,
    oldTotalCostCents,
    newTotalCostCents,
    deltaCostCents: newTotalCostCents - oldTotalCostCents,
    skippedManualCount,
    skippedLockedCount,
    unchangedCount,
    impactedDraftBillsCount,
    impactedFinalBillsCount,
    byPeriod,
    byFuelType,
    sample: eligible.slice(0, 25),
    _eligible: eligible,
  };
}

async function refreshDraftBillsForPeriodsPg(tx, periodKeys, { onlyAssetIds = null } = {}) {
  const periods = [...new Set((periodKeys || []).filter((k) => /^\d{4}-\d{2}$/.test(String(k || ''))))];
  if (!periods.length) return { draftBillsUpdated: 0, draftBillDeltaCents: 0 };

  const tanks = await tx.all('SELECT id, project_id FROM core.fuel_tanks').catch((err) => { rethrowIfPgSqlError(err); return []; });
  const tankProjMap = new Map(tanks.map((t) => [String(t.id), t.project_id != null ? Number(t.project_id) : null]));
  const assetFilterSet = onlyAssetIds && onlyAssetIds.size > 0
    ? new Set([...onlyAssetIds].map((x) => Number(x)))
    : null;

  let draftBillsUpdated = 0;
  let draftBillDeltaCents = 0;

  for (const periodKey of periods) {
    const bounds = monthBounds(periodKey);
    if (!bounds) continue;

    const draftBills = (await tx.all(
      "SELECT * FROM core.fleet_bills WHERE period_key = ? AND status = 'DRAFT'",
      [periodKey]
    )).filter((b) => !assetFilterSet || (b.asset_id != null && assetFilterSet.has(Number(b.asset_id))));

    if (!draftBills.length) continue;

    const winStart = addDays(bounds.start, -1);
    const winEnd = addDays(bounds.end, 1);
    const periodIssues = await tx.all(
      `SELECT *
         FROM core.fuel_issues
        WHERE COALESCE(is_voided, FALSE) = FALSE
          AND COALESCE(voided, FALSE) = FALSE
          AND COALESCE(is_direct_billed, FALSE) = FALSE
          AND LEFT(CAST(issue_date AS TEXT), 10) >= ?
          AND LEFT(CAST(issue_date AS TEXT), 10) <= ?`,
      [winStart, winEnd]
    );

    const byAssetSite = new Map();
    const byAsset = new Map();
    for (const fi of periodIssues) {
      if (fi.asset_id == null) continue;
      const day = slstDate10(fi.issue_date);
      if (!day || day < bounds.start || day > bounds.end) continue;
      const aid = Number(fi.asset_id);
      const pid = resolveIssueProjectId(fi, tankProjMap) || 0;
      const litres = Number(fi.litres || 0);
      const costCents = Math.round(
        Number(fi.total_cost_cents || fi.cost_cents || Math.round(Number(fi.total_price || 0) * 100) || 0)
      );

      const siteKey = `${aid}|${pid}`;
      const siteCur = byAssetSite.get(siteKey) || { litres: 0, costCents: 0 };
      siteCur.litres += litres;
      siteCur.costCents += costCents;
      byAssetSite.set(siteKey, siteCur);

      const totCur = byAsset.get(String(aid)) || { litres: 0, costCents: 0 };
      totCur.litres += litres;
      totCur.costCents += costCents;
      byAsset.set(String(aid), totCur);
    }

    for (const bill of draftBills) {
      if (bill.asset_id == null) continue;
      if (await isPeriodLockedPg(tx, bill.period_key, bill.project_id || 0)) continue;

      const bm = String(bill.billing_mode || '').trim().toUpperCase();
      const chargesFuel = ['WET', 'FULLY_WET', 'FUEL_ONLY'].includes(bm)
        || Number(bill.fuel_cost_cents || 0) > 0
        || Number(bill.fuel_litres || 0) > 0;
      if (!chargesFuel) continue;

      const aid = Number(bill.asset_id);
      const agg = bill.project_id != null
        ? byAssetSite.get(`${aid}|${Number(bill.project_id)}`)
        : byAsset.get(String(aid));
      if (!agg || agg.litres <= 0) continue;

      const newFuelLitres = Math.round(agg.litres * 100) / 100;
      const newFuelCostCents = Math.round(agg.costCents);
      const rentalAmt = Number(bill.rental_amount_cents || 0);
      const bdDeduct = Number(bill.breakdown_deduct_cents || 0);
      const netRentalCents = Math.max(0, rentalAmt - bdDeduct);
      const subtotalCents = netRentalCents + newFuelCostCents;
      const ssclRate = bill.sscl_rate != null ? Number(bill.sscl_rate) : 0.025;
      const vatRate = bill.vat_rate != null ? Number(bill.vat_rate) : 0.18;
      const ssclCents = Math.round(subtotalCents * ssclRate);
      const vatCents = Math.round((subtotalCents + ssclCents) * vatRate);
      const grandTotalCents = subtotalCents + ssclCents + vatCents;

      if (
        Number(bill.fuel_cost_cents || 0) === newFuelCostCents &&
        Number(bill.grand_total_cents || 0) === grandTotalCents &&
        Math.abs(Number(bill.fuel_litres || 0) - newFuelLitres) < 0.005
      ) {
        continue;
      }

      const oldGrand = Number(bill.grand_total_cents || 0);
      await tx.run(
        `UPDATE core.fleet_bills
            SET fuel_litres = ?,
                fuel_cost_cents = ?,
                subtotal_cents = ?,
                sscl_cents = ?,
                vat_cents = ?,
                grand_total_cents = ?,
                updated_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
        [newFuelLitres, newFuelCostCents, subtotalCents, ssclCents, vatCents, grandTotalCents, bill.id]
      );

      const unitPriceCents = newFuelLitres > 0 ? Math.round(newFuelCostCents / newFuelLitres) : 0;
      const desc = `Fuel Recharge (${newFuelLitres} Litres @ Rs ${(unitPriceCents / 100).toFixed(2)})`;
      const updLi = await tx.run(
        `UPDATE core.fleet_bill_line_items
            SET description = ?,
                quantity = ?,
                unit_price_cents = ?,
                amount_cents = ?
          WHERE bill_id = ? AND item_type = 'FUEL'`,
        [desc, newFuelLitres, unitPriceCents, newFuelCostCents, bill.id]
      );
      if (!updLi || !updLi.changes) {
        await tx.run(
          `INSERT INTO core.fleet_bill_line_items (
             id, bill_id, item_type, description, quantity, unit_price_cents, amount_cents, is_deduction
           ) VALUES (?, ?, 'FUEL', ?, ?, ?, ?, FALSE)
           ON CONFLICT (id) DO UPDATE SET
             description = EXCLUDED.description,
             quantity = EXCLUDED.quantity,
             unit_price_cents = EXCLUDED.unit_price_cents,
             amount_cents = EXCLUDED.amount_cents`,
          [`li-${bill.id}-fuel`, bill.id, desc, newFuelLitres, unitPriceCents, newFuelCostCents]
        );
      }

      draftBillsUpdated++;
      draftBillDeltaCents += (grandTotalCents - oldGrand);
    }
  }

  return { draftBillsUpdated, draftBillDeltaCents };
}

async function applyFuelRepricePg({
  fromDate,
  toDate,
  fuelType = 'ALL',
  includeManual = false,
  projectId = null,
  refreshDraftBills = true,
  actorId = null,
  reason = null,
  db = coreDb(),
} = {}) {
  const preview = await previewFuelRepricePg({
    fromDate, toDate, fuelType, includeManual, projectId, db,
  });

  const eligible = preview._eligible || [];
  let repricedCount = 0;
  let draftRefresh = { draftBillsUpdated: 0, draftBillDeltaCents: 0 };

  if (eligible.length > 0) {
    const affectedPeriods = new Set();
    const affectedAssetIds = new Set();

    await db.withTransaction(async (tx) => {
      for (const item of eligible) {
        await tx.run(
          `UPDATE core.fuel_issues
              SET fuel_price_cents = ?,
                  price_per_litre_cents = ?,
                  unit_price = ?,
                  total_cost_cents = ?,
                  cost_cents = ?,
                  total_price = ?,
                  updated_at = CURRENT_TIMESTAMP
            WHERE id = ?`,
          [
            item.newPriceCents,
            item.newPriceCents,
            item.newPriceCents / 100,
            item.newTotalCents,
            item.newTotalCents,
            item.newTotalCents / 100,
            item.id,
          ]
        );
        repricedCount++;
        affectedPeriods.add(item.periodKey);
        if (item.assetId != null) affectedAssetIds.add(item.assetId);
      }

      if (refreshDraftBills && affectedPeriods.size > 0) {
        draftRefresh = await refreshDraftBillsForPeriodsPg(tx, [...affectedPeriods], {
          onlyAssetIds: affectedAssetIds,
        });
      }
    });

    if (repricedCount > 0) {
      const msg = reason || `Re-priced ${repricedCount} fuel slip(s) (${preview.fromDate}..${preview.toDate})`;
      await authRepo.auditAsync({
        userId: actorId,
        entity: 'fuel_price',
        entityId: null,
        action: 'fuel.issues.repriced',
        after: {
          fromDate: preview.fromDate,
          toDate: preview.toDate,
          fuelType: preview.fuelType,
          repricedCount,
          totalLitres: preview.totalLitres,
          deltaCostCents: preview.deltaCostCents,
          draftBillsUpdated: draftRefresh.draftBillsUpdated,
        },
        reason: msg,
      }, db).catch(() => {});

      if (draftRefresh.draftBillsUpdated > 0) {
        await authRepo.auditAsync({
          userId: actorId,
          entity: 'fleet_bill',
          entityId: null,
          action: 'hire.drafts.repriced',
          after: {
            fromDate: preview.fromDate,
            toDate: preview.toDate,
            draftBillsUpdated: draftRefresh.draftBillsUpdated,
            draftBillDeltaCents: draftRefresh.draftBillDeltaCents,
          },
          reason: msg,
        }, db).catch(() => {});
      }
    }
  }

  const { _eligible, ...summary } = preview;
  return {
    ...summary,
    repricedCount,
    draftBillsUpdated: draftRefresh.draftBillsUpdated,
    draftBillDeltaCents: draftRefresh.draftBillDeltaCents,
  };
}

module.exports = {
  resolveTariffCentsPg,
  previewFuelRepricePg,
  refreshDraftBillsForPeriodsPg,
  applyFuelRepricePg,
};
