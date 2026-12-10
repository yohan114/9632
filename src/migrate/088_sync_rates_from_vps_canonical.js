'use strict';

/**
 * Migration 088: Align Local Fleet Rental Rates 1:1 with Canonical Live VPS Rates
 *
 * Background:
 *   The live production VPS (`/opt/workshopone-unified/data/workshopone_merged.db`)
 *   holds the verified authoritative rental rates (updated 2026-12-02), including:
 *   - Un-swapped excavators: HEX-27 (R230LM 23T) = 4,350 / 5,150 / 9,660 and
 *     HEX-39 (E55W 5.5T) = 1,620 / 2,400 / 3,600.
 *   - Uncapped DRY+OPERATOR Wet rates on 22 age-discounted Tractor / Diesel Bowser
 *     cards (DB-02/03/05, FT-02..11, 49-2288, TB-01/04/09..18) plus original Dry/FW
 *     on FT-04 (670) and TB-* (1,020).
 *   - Original BS-01 Dry (1,020), the 6 Aug-2026 cloned cards (M-140, PC-40,
 *     PTR-010, RD-8851, TB-03, TB-08), and original KM hr_* / dy_* reference tiers.
 *
 * Rules:
 *   1. Match canonical VPS rows from `src/data/rate_cards_vps_canonical.json` by
 *      rate `id` first, then by exact asset code + rate_basis (preserving local
 *      deduplication and local-only rows like HEX-47, HEX-48, LT-19).
 *   2. Leave `3 ton roller` at its fixed local Vibrating Roller rate (1,130 / 1,950 / 2,260).
 *   3. Preserve explicit manual `hire.rate.saved` edits in `audit_log` and all
 *      calibrated `fuel_cons_*` consumption bands.
 *   4. Refresh unlocked open-period (`>= 2026-10`) `WET / HOURLY` `DRAFT` bills
 *      whose `rate_cents` matched the prior Wet rate.
 */

const fs = require('fs');
const path = require('path');
const periodLocks = require('../lib/billing/period_locks');

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function getColumnSet(db, table) {
  if (!tableExists(db, table)) return new Set();
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
}

function loadCanonicalVpsRates() {
  const refPath = path.join(__dirname, '..', 'data', 'rate_cards_vps_canonical.json');
  const byId = new Map();
  const byCodeBasis = new Map();

  if (!fs.existsSync(refPath)) {
    return { byId, byCodeBasis };
  }

  const parsed = JSON.parse(fs.readFileSync(refPath, 'utf8'));
  for (const e of (parsed.entries || [])) {
    if (e.id) byId.set(String(e.id), e);
    if (e.code && e.rateBasis) {
      byCodeBasis.set(`${String(e.code).trim().toUpperCase()}||${String(e.rateBasis).toUpperCase()}`, e);
    }
  }
  return { byId, byCodeBasis };
}

function buildSyncUpdate(row, target, colSet) {
  const basis = String(row.rate_basis || '').toUpperCase();
  const fields = [];
  const params = [];

  const queue = (col, val) => {
    if (!colSet.has(col) || val == null) return;
    const cur = row[col] != null ? Number(row[col]) : null;
    if (cur !== Number(val)) {
      fields.push(`${col} = ?`);
      params.push(Number(val));
    }
  };

  let wetTransition = null;

  if (basis === 'HOURLY') {
    const curWet = row.wet_rate_cents != null ? Number(row.wet_rate_cents) : null;
    queue('rate_cents', target.rc);
    queue('dry_rate_cents', target.d);
    queue('wet_rate_cents', target.w);
    queue('fully_wet_rate_cents', target.fw);
    queue('hr_dry_cents', target.hrD);
    queue('hr_wet_cents', target.hrW);
    queue('hr_fw_cents', target.hrFw);
    queue('dy_dry_cents', target.dyD);
    queue('dy_wet_cents', target.dyW);
    queue('dy_fw_cents', target.dyFw);

    if (curWet != null && target.w != null && curWet !== Number(target.w)) {
      wetTransition = { oldWet: curWet, newWet: Number(target.w) };
    }
  } else if (basis === 'KM') {
    queue('hr_dry_cents', target.hrD);
    queue('hr_wet_cents', target.hrW);
    queue('hr_fw_cents', target.hrFw);
    queue('dy_dry_cents', target.dyD);
    queue('dy_wet_cents', target.dyW);
    queue('dy_fw_cents', target.dyFw);
  }

  return { fields, params, wetTransition };
}

function refreshOpenHourlyWetDrafts(targetDb, changedWetByAsset, fbCols) {
  if (!changedWetByAsset.size || !tableExists(targetDb, 'fleet_bills')) return 0;

  const hasLocks = tableExists(targetDb, 'fleet_billing_period_locks');
  const hasLineItems = tableExists(targetDb, 'fleet_bill_line_items');
  const hasBdDedCol = fbCols.has('breakdown_deduct_cents');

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

  let updated = 0;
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
      updated++;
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
  return updated;
}

function runMigration(targetDb) {
  if (!targetDb || !tableExists(targetDb, 'fleet_rental_rates') || !tableExists(targetDb, 'assets')) {
    return { skipped: true, hourlyUpdated: 0, kmRefUpdated: 0, wetChanged: 0, draftBillsRecalculated: 0 };
  }

  const ref = loadCanonicalVpsRates();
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
      SELECT r.*, a.code AS asset_code
        FROM fleet_rental_rates r
        LEFT JOIN assets a ON a.id = r.asset_id
       WHERE COALESCE(r.equip_type, 'FLEET') = 'FLEET'
         AND r.rate_basis IN ('HOURLY', 'KM')
    `).all();

    for (const r of rows) {
      if (r.asset_id && manuallySavedAssetIds.has(Number(r.asset_id))) continue;
      const codeUpper = String(r.asset_code || '').trim().toUpperCase();
      if (codeUpper === '3 TON ROLLER') continue;

      const basis = String(r.rate_basis || '').toUpperCase();
      const target = ref.byId.get(String(r.id))
        || (codeUpper ? ref.byCodeBasis.get(`${codeUpper}||${basis}`) : null);
      if (!target) continue;

      const { fields, params, wetTransition } = buildSyncUpdate(r, target, rateCols);
      if (!fields.length) continue;

      if (rateCols.has('updated_at')) fields.push("updated_at = datetime('now')");
      params.push(r.id);

      targetDb.prepare(`UPDATE fleet_rental_rates SET ${fields.join(', ')} WHERE id = ?`).run(...params);

      if (basis === 'HOURLY') {
        stats.hourlyUpdated++;
        if (wetTransition && r.asset_id) {
          changedWetByAsset.set(Number(r.asset_id), wetTransition);
          stats.wetChanged++;
        }
      } else {
        stats.kmRefUpdated++;
      }
    }

    stats.draftBillsRecalculated = refreshOpenHourlyWetDrafts(targetDb, changedWetByAsset, fbCols);
  })();

  return stats;
}

module.exports = {
  runMigration,
  loadCanonicalVpsRates,
};
