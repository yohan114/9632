'use strict';

/**
 * Migration 087: Sync 2026 Per-Unit Rental Rates (Rs. 800/hr Operator Charge-Out Update)
 *
 * Background:
 *   The 04-Jul-2026 "Fleet — Per Unit" workbook (`Fleet_Machinery_Rental_Price_Sheet_2026.xlsx`)
 *   updated operator charge-out on `Fuel & Inputs C13` to Rs. 800/hr
 *   (`MROUND(DRY + 800, 50)`), bumping Wet Rate (`DRY+OPERATOR`) across 130+ hourly
 *   machinery cards by Rs. 50/hr (e.g. VR-59: 1,900 -> 1,950; SR-13: 2,100 -> 2,150;
 *   LB-15: 2,600 -> 2,650; HEX-42: 5,500 -> 5,550) while older rate_cards.json
 *   (`op: 650`) still carried 1,900 / 2,100.
 *
 * Confirmed domain rules:
 *   1. Match strictly by E&C Asset Code first (and unique plate only for plate-coded
 *      machinery without duplicate collisions), plus explicit clones & unique hourly
 *      `(category, dry, fully_wet)` standard tuples (e.g. `3 ton roller`, `M-140`, `PTR-010`).
 *   2. Preserve `Manual rate rules*`, `Site summary*`, and explicit `hire.rate.saved` edits.
 *   3. Cap `wet <= fully_wet` (`dy_wet <= dy_fw`) so `dry <= wet <= fully_wet` always holds
 *      for age-discounted Tractor / Diesel Bowser cards.
 *   4. Preserve existing field-calibrated `v9` fuel consumption bands (`fuel_cons_*`) and
 *      KM-primary rental tiers (`km_*`, `dry/wet/fw` on `KM` cards).
 *   5. Recalculate unlocked open-period (`>= 2026-10`) `WET / HOURLY` `DRAFT` bills in
 *      `fleet_bills` + `fleet_bill_line_items` whose `rate_cents` matches the prior Wet rate.
 */

const fs = require('fs');
const path = require('path');
const periodLocks = require('../lib/billing/period_locks');

const alnum = (v) => String(v || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function getColumnSet(db, table) {
  if (!tableExists(db, table)) return new Set();
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
}

function isProtectedSource(sourceLabel) {
  const s = String(sourceLabel || '').trim();
  return /^Manual rate rules/i.test(s) || /^Site summary/i.test(s);
}

function loadPerUnitReference() {
  const refPath = path.join(__dirname, '..', 'data', 'rate_cards_per_unit_ref.json');
  const byCode = new Map();
  const byRegGroups = new Map();
  const tupleGroups = new Map();

  if (!fs.existsSync(refPath)) {
    return { byCode, byUniqueReg: new Map(), byHrTuple: new Map() };
  }

  const parsed = JSON.parse(fs.readFileSync(refPath, 'utf8'));
  for (const raw of (parsed.entries || [])) {
    const item = {
      ec: raw.ec || null,
      reg: raw.reg || null,
      cat: String(raw.cat || '').trim(),
      rateUnit: String(raw.rateUnit || 'NONE'),
      d: raw.d != null ? Number(raw.d) : null,
      w: raw.w != null ? Number(raw.w) : null,
      fw: raw.fw != null ? Number(raw.fw) : null,
      dyD: raw.dyD != null ? Number(raw.dyD) : null,
      dyW: raw.dyW != null ? Number(raw.dyW) : null,
      dyFw: raw.dyFw != null ? Number(raw.dyFw) : null,
    };

    const ecKey = alnum(item.ec);
    if (ecKey && !byCode.has(ecKey)) {
      byCode.set(ecKey, item);
    }

    const regKey = alnum(item.reg);
    if (regKey) {
      if (!byRegGroups.has(regKey)) byRegGroups.set(regKey, []);
      byRegGroups.get(regKey).push(item);
    }

    if (item.rateUnit === 'HOURLY' && item.cat && item.d != null && item.fw != null && item.w != null) {
      const tk = `${item.cat.toLowerCase()}||${item.d}||${item.fw}`;
      if (!tupleGroups.has(tk)) tupleGroups.set(tk, new Map());
      const sig = `${item.w}|${item.dyD}|${item.dyW}|${item.dyFw}`;
      tupleGroups.get(tk).set(sig, item);
    }
  }

  // Only keep unique non-colliding registration fallbacks per (cat + rateUnit)
  const byUniqueReg = new Map();
  for (const [regKey, list] of byRegGroups.entries()) {
    const sigs = new Set(list.map((x) => `${x.rateUnit}|${x.cat.toLowerCase()}|${x.d}|${x.w}|${x.fw}`));
    if (sigs.size === 1) {
      byUniqueReg.set(regKey, list[0]);
    }
  }

  // Only keep unambiguous hourly category tuples
  const byHrTuple = new Map();
  for (const [tk, variants] of tupleGroups.entries()) {
    if (variants.size === 1) {
      byHrTuple.set(tk, [...variants.values()][0]);
    }
  }

  return { byCode, byUniqueReg, byHrTuple };
}

function matchPerUnitEntry(rateRow, ref) {
  const rowBasis = String(rateRow.rate_basis || '').toUpperCase();
  if (rowBasis !== 'HOURLY' && rowBasis !== 'KM') return null;

  const codeCandidates = [rateRow.asset_code, rateRow.ec_code].map(alnum).filter(Boolean);
  for (const ck of codeCandidates) {
    const hit = ref.byCode.get(ck);
    if (hit) {
      return hit.rateUnit === rowBasis ? hit : null;
    }
  }

  // Fallback by registration only for plate-coded assets not carrying an E&C code in ref
  if (rateRow.category_name) {
    const rowCatLower = String(rateRow.category_name).trim().toLowerCase();
    const plateKeys = [rateRow.asset_code, rateRow.registration].map(alnum).filter(Boolean);
    for (const pk of plateKeys) {
      const hit = ref.byUniqueReg.get(pk);
      if (hit && hit.rateUnit === rowBasis && hit.cat.toLowerCase() === rowCatLower) {
        return hit;
      }
    }
  }

  if (rowBasis !== 'HOURLY') return null;

  // Follow explicit clones (e.g. "TB-03 · cloned from TB-04", "Copied standard rate from PTR-03 (PTR)")
  const src = String(rateRow.source_label || '');
  const cloneMatch = src.match(/(?:cloned|copied standard rate) from ([A-Z0-9-]+)/i);
  if (cloneMatch) {
    const parent = ref.byCode.get(alnum(cloneMatch[1]));
    if (parent && parent.rateUnit === 'HOURLY') return parent;
  }

  // Fallback by unique (category, dry, fully_wet) tuple for standard/cloned units (e.g. "3 ton roller", "M-140")
  if (rateRow.category_name && rateRow.dry_rate_cents != null && rateRow.fully_wet_rate_cents != null) {
    const tk = `${String(rateRow.category_name).trim().toLowerCase()}||${Number(rateRow.dry_rate_cents)}||${Number(rateRow.fully_wet_rate_cents)}`;
    const tupleHit = ref.byHrTuple.get(tk);
    if (tupleHit) return tupleHit;
  }

  return null;
}

function buildUpdatePayload(rateRow, entry, colSet) {
  const rowBasis = String(rateRow.rate_basis || '').toUpperCase();
  const fields = [];
  const params = [];

  const queueIfChanged = (col, targetVal) => {
    if (!colSet.has(col) || targetVal == null) return;
    const curVal = rateRow[col] != null ? Number(rateRow[col]) : null;
    if (curVal !== targetVal) {
      fields.push(`${col} = ?`);
      params.push(targetVal);
    }
  };

  let wetTransition = null;

  if (rowBasis === 'HOURLY') {
    const curWet = rateRow.wet_rate_cents != null ? Number(rateRow.wet_rate_cents) : null;
    const curDry = rateRow.dry_rate_cents != null ? Number(rateRow.dry_rate_cents) : null;

    queueIfChanged('dry_rate_cents', entry.d);
    queueIfChanged('wet_rate_cents', entry.w);
    queueIfChanged('fully_wet_rate_cents', entry.fw);
    queueIfChanged('hr_dry_cents', entry.d);
    queueIfChanged('hr_wet_cents', entry.w);
    queueIfChanged('hr_fw_cents', entry.fw);
    queueIfChanged('dy_dry_cents', entry.dyD);
    queueIfChanged('dy_wet_cents', entry.dyW);
    queueIfChanged('dy_fw_cents', entry.dyFw);

    if (colSet.has('rate_cents') && rateRow.rate_cents != null) {
      const curRate = Number(rateRow.rate_cents);
      if (curDry != null && curRate === curDry && entry.d != null && entry.d !== curRate) {
        queueIfChanged('rate_cents', entry.d);
      } else if (curWet != null && curRate === curWet && entry.w != null && entry.w !== curRate) {
        queueIfChanged('rate_cents', entry.w);
      }
    }

    if (curWet != null && entry.w != null && curWet !== entry.w) {
      wetTransition = { oldWet: curWet, newWet: entry.w };
    }
  } else if (rowBasis === 'KM') {
    // Only sync hourly/daily reference columns; KM primary tiers remain untouched
    queueIfChanged('hr_dry_cents', entry.d);
    queueIfChanged('hr_wet_cents', entry.w);
    queueIfChanged('hr_fw_cents', entry.fw);
    queueIfChanged('dy_dry_cents', entry.dyD);
    queueIfChanged('dy_wet_cents', entry.dyW);
    queueIfChanged('dy_fw_cents', entry.dyFw);
  }

  return { fields, params, wetTransition };
}

function recalculateOpenHourlyWetDrafts(targetDb, changedWetByAsset, colSets) {
  if (!changedWetByAsset.size || !tableExists(targetDb, 'fleet_bills')) return 0;

  const hasLocks = tableExists(targetDb, 'fleet_billing_period_locks');
  const hasLineItems = tableExists(targetDb, 'fleet_bill_line_items');
  const hasBdDedCol = colSets.fb.has('breakdown_deduct_cents');

  const draftBills = targetDb.prepare(`
    SELECT *
      FROM fleet_bills
     WHERE status = 'DRAFT'
       AND asset_id IS NOT NULL
       AND period_key >= '2026-10'
       AND UPPER(COALESCE(billing_mode, '')) = 'WET'
       AND UPPER(COALESCE(rate_basis, '')) = 'HOURLY'
  `).all();

  const updBill = targetDb.prepare(`
    UPDATE fleet_bills
       SET rate_cents = ?,
           rental_amount_cents = ?,
           ${hasBdDedCol ? 'breakdown_deduct_cents = ?,' : ''}
           subtotal_cents = ?,
           sscl_cents = ?,
           vat_cents = ?,
           grand_total_cents = ?,
           updated_at = datetime('now')
     WHERE id = ? AND status = 'DRAFT'
  `);

  const updRentalLine = hasLineItems
    ? targetDb.prepare("UPDATE fleet_bill_line_items SET unit_price_cents = ?, amount_cents = ? WHERE bill_id = ? AND item_type = 'RENTAL'")
    : null;
  const getBdLine = hasLineItems
    ? targetDb.prepare("SELECT id, quantity FROM fleet_bill_line_items WHERE bill_id = ? AND item_type = 'BREAKDOWN_DEDUCT' LIMIT 1")
    : null;
  const updBdLine = hasLineItems
    ? targetDb.prepare('UPDATE fleet_bill_line_items SET unit_price_cents = ?, amount_cents = ? WHERE id = ?')
    : null;

  let count = 0;
  for (const b of draftBills) {
    const change = changedWetByAsset.get(Number(b.asset_id));
    if (!change || Number(b.rate_cents) !== change.oldWet) continue;
    if (hasLocks && periodLocks.isPeriodLocked(b.period_key, b.project_id || 0, targetDb)) continue;

    const newRate = change.newWet;
    const newRental = Math.round((Number(b.billable_units) || 0) * newRate);
    const oldBdDed = hasBdDedCol ? (Number(b.breakdown_deduct_cents) || 0) : 0;
    const newBdDed = (oldBdDed > 0 && change.oldWet > 0)
      ? Math.min(newRental, Math.round(oldBdDed * (newRate / change.oldWet)))
      : 0;
    const netRental = Math.max(0, newRental - newBdDed);
    const newSubtotal = Math.max(0, netRental + (Number(b.fuel_cost_cents) || 0));
    const ssclRate = b.sscl_rate != null ? Number(b.sscl_rate) : 0.025;
    const vatRate = b.vat_rate != null ? Number(b.vat_rate) : 0.18;
    const newSscl = Math.round(newSubtotal * ssclRate);
    const preVat = newSubtotal + newSscl;
    const newVat = Math.round(preVat * vatRate);
    const newGrand = preVat + newVat;

    const info = hasBdDedCol
      ? updBill.run(newRate, newRental, newBdDed, newSubtotal, newSscl, newVat, newGrand, b.id)
      : updBill.run(newRate, newRental, newSubtotal, newSscl, newVat, newGrand, b.id);

    if (info.changes > 0) {
      count++;
      if (updRentalLine) {
        updRentalLine.run(newRate, newRental, b.id);
      }
      if (newBdDed > 0 && getBdLine && updBdLine) {
        const bdLi = getBdLine.get(b.id);
        if (bdLi) {
          const qty = Math.max(1, Number(bdLi.quantity) || 1);
          updBdLine.run(Math.round(newBdDed / qty), newBdDed, bdLi.id);
        }
      }
    }
  }
  return count;
}

function runMigration(targetDb) {
  if (!targetDb || !tableExists(targetDb, 'fleet_rental_rates') || !tableExists(targetDb, 'assets')) {
    return { skipped: true, hourlyUpdated: 0, kmRefUpdated: 0, wetChanged: 0, draftBillsRecalculated: 0 };
  }

  const ref = loadPerUnitReference();
  const rateCols = getColumnSet(targetDb, 'fleet_rental_rates');
  const fbCols = getColumnSet(targetDb, 'fleet_bills');

  const manuallySavedAssetIds = new Set();
  if (tableExists(targetDb, 'audit_log')) {
    for (const row of targetDb.prepare("SELECT DISTINCT entity_id FROM audit_log WHERE action = 'hire.rate.saved' AND entity_id IS NOT NULL").all()) {
      manuallySavedAssetIds.add(Number(row.entity_id));
    }
  }

  const stats = {
    hourlyUpdated: 0,
    kmRefUpdated: 0,
    wetChanged: 0,
    draftBillsRecalculated: 0,
  };

  const changedWetByAsset = new Map();

  targetDb.transaction(() => {
    const rows = targetDb.prepare(`
      SELECT r.*, a.code AS asset_code, a.ec_code, a.registration, a.status AS asset_status
        FROM fleet_rental_rates r
        JOIN assets a ON a.id = r.asset_id
       WHERE COALESCE(r.equip_type, 'FLEET') = 'FLEET'
         AND r.rate_basis IN ('HOURLY', 'KM')
    `).all();

    for (const r of rows) {
      if (String(r.asset_status || '').toLowerCase() === 'disposed') continue;
      if (r.asset_id && manuallySavedAssetIds.has(Number(r.asset_id))) continue;
      if (isProtectedSource(r.source_label)) continue;

      const entry = matchPerUnitEntry(r, ref);
      if (!entry) continue;

      const { fields, params, wetTransition } = buildUpdatePayload(r, entry, rateCols);
      if (!fields.length) continue;

      if (rateCols.has('updated_at')) fields.push("updated_at = datetime('now')");
      params.push(r.id);

      targetDb.prepare(`UPDATE fleet_rental_rates SET ${fields.join(', ')} WHERE id = ?`).run(...params);

      if (String(r.rate_basis).toUpperCase() === 'HOURLY') {
        stats.hourlyUpdated++;
        if (wetTransition && r.asset_id) {
          changedWetByAsset.set(Number(r.asset_id), wetTransition);
          stats.wetChanged++;
        }
      } else {
        stats.kmRefUpdated++;
      }
    }

    stats.draftBillsRecalculated = recalculateOpenHourlyWetDrafts(targetDb, changedWetByAsset, { fb: fbCols });
  })();

  return stats;
}

module.exports = {
  runMigration,
  loadPerUnitReference,
  matchPerUnitEntry,
};
