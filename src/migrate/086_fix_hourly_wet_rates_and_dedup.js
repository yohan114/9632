'use strict';

/**
 * Migration 086: Restore Hourly Wet Rate (Rs/hr) vs Fully Wet (Rs/hr) Separation & Deduplicate Rate Cards
 *
 * Background:
 *   An earlier Fleet_Rental_Prices_2026_fuel_v9 import wrote the fuel-inclusive
 *   ("Hourly WET" = Fully Wet) rate into hrWCents / wet_rate_cents while leaving
 *   fully_wet_rate_cents at the same figure, causing ~280+ HOURLY fleet cards to
 *   display identical Wet Rate (Rs/hr) and Fully Wet (Rs/hr) values. It also left
 *   cross-swapped HEX-39 / HEX-27 tiers, hardcoded 226000 on 3 ton roller, and
 *   9 assets with duplicate fleet_rental_rates rows.
 *
 * What this migration does (idempotently):
 *   1. Deduplicates assets having multiple fleet_rental_rates rows, keeping the
 *      row matching the asset's meter_type / type / code.
 *   2. Restores HEX-39, HEX-27, and 3 ton roller to their canonical Dry / Wet / Fully Wet tiers.
 *   3. For HOURLY FLEET rows where wet_rate_cents == fully_wet_rate_cents and matches
 *      the reference Fully Wet figure (while reference Wet < Fully Wet), restores
 *      wet_rate_cents and hr_wet_cents from src/data/rate_cards_hourly_ref.json.
 *      Rows explicitly saved by a user via `hire.rate.saved` are untouched.
 *   4. Recalculates unlocked HOURLY DRAFT bills whose rate_cents matched the old
 *      overwritten wet figure (never touching FINAL, ISSUED, PAID, VOID, or locked periods).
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

function loadHourlyReference() {
  const refPath = path.join(__dirname, '..', 'data', 'rate_cards_hourly_ref.json');
  const byCode = new Map();
  const byReg = new Map();
  const byCatTuple = new Map();

  if (!fs.existsSync(refPath)) {
    return { byCode, byReg, byCatTuple };
  }

  const parsed = JSON.parse(fs.readFileSync(refPath, 'utf8'));
  for (const e of (parsed.entries || [])) {
    const item = {
      ec: e.ec || '',
      reg: e.reg || '',
      cat: e.cat || '',
      d: Number(e.d),
      w: Number(e.w),
      fw: Number(e.fw),
    };
    const codeKey = alnum(item.ec);
    if (codeKey) {
      if (!byCode.has(codeKey)) byCode.set(codeKey, []);
      byCode.get(codeKey).push(item);
    }
    const regKey = alnum(item.reg);
    if (regKey) {
      if (!byReg.has(regKey)) byReg.set(regKey, []);
      byReg.get(regKey).push(item);
    }
    if (item.cat && item.w < item.fw) {
      const tk = `${item.cat.trim().toLowerCase()}||${item.d}||${item.fw}`;
      if (!byCatTuple.has(tk)) byCatTuple.set(tk, item);
    }
  }
  return { byCode, byReg, byCatTuple };
}

function scoreDuplicateRateRow(row, asset, ref) {
  let score = 0;
  const mt = String((asset && asset.meter_type) || '').toUpperCase();
  const rb = String(row.rate_basis || '').toUpperCase();
  if (mt === 'KM' && rb === 'KM') score += 100;
  else if (mt === 'HOURS' && rb !== 'KM') score += 100;
  else if (!mt && rb === 'HOURLY') score += 20;

  const assetType = String((asset && asset.type) || '').trim().toLowerCase();
  const rowCat = String(row.category_name || '').trim().toLowerCase();
  if (assetType && rowCat) {
    if (rowCat === assetType) score += 60;
    else if (rowCat.includes(assetType) || assetType.includes(rowCat)) score += 45;
    else if (assetType.includes('tractor') && rowCat === 'farm tractor') score += 45;
    else if (assetType.includes('dump') && rowCat.includes('dump')) score += 45;
  }

  const src = String(row.source_label || '').toUpperCase();
  const code = String((asset && asset.code) || '').trim().toUpperCase();
  const reg = String((asset && asset.registration) || '').trim().toUpperCase();
  if (code && src.includes(code)) score += 30;
  if (reg && src.includes(reg)) score += 20;

  const codeRefs = ref.byCode.get(alnum(code)) || [];
  if (codeRefs.some((e) => e.d === Number(row.dry_rate_cents) && e.fw === Number(row.fully_wet_rate_cents))) {
    score += 25;
  }

  if (Number(row.wet_rate_cents || 0) > 0 && Number(row.fully_wet_rate_cents || 0) > 0 &&
      Number(row.wet_rate_cents) < Number(row.fully_wet_rate_cents)) {
    score += 10;
  }

  return score;
}

function matchReferenceEntry(row, ref) {
  const d = Number(row.dry_rate_cents || 0);
  const fw = Number(row.fully_wet_rate_cents || 0);
  if (d <= 0 || fw <= 0) return null;

  const tryList = (list) => {
    if (!list || !list.length) return null;
    for (const item of list) {
      if (item.d === d && item.fw === fw && item.w > 0 && item.w < item.fw) {
        return item;
      }
    }
    return null;
  };

  const fromCode = tryList(ref.byCode.get(alnum(row.asset_code))) || tryList(ref.byCode.get(alnum(row.ec_code)));
  if (fromCode) return fromCode;

  const fromReg = tryList(ref.byReg.get(alnum(row.registration)));
  if (fromReg) return fromReg;

  const catCandidates = [row.category_name, row.asset_type]
    .map((c) => String(c || '').trim().toLowerCase())
    .filter(Boolean);
  for (const cat of catCandidates) {
    const fromTuple = ref.byCatTuple.get(`${cat}||${d}||${fw}`);
    if (fromTuple && fromTuple.w > 0 && fromTuple.w < fromTuple.fw) {
      return fromTuple;
    }
  }
  return null;
}

function runMigration(targetDb) {
  if (!targetDb || !tableExists(targetDb, 'fleet_rental_rates') || !tableExists(targetDb, 'assets')) {
    return { skipped: true };
  }

  const ref = loadHourlyReference();
  const rateCols = getColumnSet(targetDb, 'fleet_rental_rates');
  const hasHrWet = rateCols.has('hr_wet_cents');
  const hasHrFw = rateCols.has('hr_fw_cents');

  const manuallySavedAssetIds = new Set();
  if (tableExists(targetDb, 'audit_log')) {
    for (const row of targetDb.prepare("SELECT DISTINCT entity_id FROM audit_log WHERE action = 'hire.rate.saved' AND entity_id IS NOT NULL").all()) {
      manuallySavedAssetIds.add(Number(row.entity_id));
    }
  }

  const stats = {
    duplicatesRemoved: 0,
    specialFixed: 0,
    wetRestored: 0,
    draftBillsRecalculated: 0,
  };

  const changedWetByAsset = new Map();

  const recordWetChange = (assetId, oldWet, newWet) => {
    if (!assetId || !Number.isFinite(oldWet) || !Number.isFinite(newWet) || oldWet === newWet) return;
    changedWetByAsset.set(Number(assetId), { oldWet: Number(oldWet), newWet: Number(newWet) });
  };

  targetDb.transaction(() => {
    // 1. Deduplicate assets with multiple fleet_rental_rates rows
    const dupAssets = targetDb.prepare(
      'SELECT asset_id FROM fleet_rental_rates WHERE asset_id IS NOT NULL GROUP BY asset_id HAVING COUNT(*) > 1'
    ).all();

    const delRateStmt = targetDb.prepare('DELETE FROM fleet_rental_rates WHERE id = ?');
    for (const d of dupAssets) {
      const asset = targetDb.prepare('SELECT * FROM assets WHERE id = ?').get(d.asset_id);
      const rows = targetDb.prepare(
        'SELECT * FROM fleet_rental_rates WHERE asset_id = ? ORDER BY updated_at DESC, id ASC'
      ).all(d.asset_id);
      if (rows.length <= 1) continue;

      rows.sort((a, b) => {
        const diff = scoreDuplicateRateRow(b, asset, ref) - scoreDuplicateRateRow(a, asset, ref);
        if (diff !== 0) return diff;
        const ua = String(a.updated_at || '');
        const ub = String(b.updated_at || '');
        if (ub !== ua) return ub.localeCompare(ua);
        return String(a.id).localeCompare(String(b.id));
      });

      for (let i = 1; i < rows.length; i++) {
        delRateStmt.run(rows[i].id);
        stats.duplicatesRemoved++;
      }
    }

    // 2. Explicit repairs for HEX-39, HEX-27, and 3 ton roller
    const findByCode = targetDb.prepare(`
      SELECT r.*, a.code AS asset_code
        FROM fleet_rental_rates r
        JOIN assets a ON a.id = r.asset_id
       WHERE UPPER(TRIM(a.code)) = UPPER(?)
         AND COALESCE(r.equip_type, 'FLEET') = 'FLEET'
         AND r.rate_basis = 'HOURLY'
       LIMIT 1
    `);

    const applyExplicit = (row, { newWet, newFw }) => {
      const sets = ['wet_rate_cents = ?', "updated_at = datetime('now')"];
      const params = [newWet];
      if (hasHrWet) {
        sets.push('hr_wet_cents = ?');
        params.push(newWet);
      }
      if (newFw != null) {
        sets.push('fully_wet_rate_cents = ?');
        params.push(newFw);
        if (hasHrFw) {
          sets.push('hr_fw_cents = ?');
          params.push(newFw);
        }
      }
      params.push(row.id);
      targetDb.prepare(`UPDATE fleet_rental_rates SET ${sets.join(', ')} WHERE id = ?`).run(...params);
      recordWetChange(row.asset_id, Number(row.wet_rate_cents), newWet);
      stats.specialFixed++;
    };

    const hex39 = findByCode.get('HEX-39');
    if (
      hex39 &&
      !manuallySavedAssetIds.has(Number(hex39.asset_id)) &&
      Number(hex39.dry_rate_cents) === 435000 &&
      (Number(hex39.wet_rate_cents) === 966000 ||
        Number(hex39.fully_wet_rate_cents) === 360000 ||
        Number(hex39.wet_rate_cents) > Number(hex39.fully_wet_rate_cents || 0))
    ) {
      applyExplicit(hex39, { newWet: 515000, newFw: 966000 });
    }

    const hex27 = findByCode.get('HEX-27');
    if (
      hex27 &&
      !manuallySavedAssetIds.has(Number(hex27.asset_id)) &&
      Number(hex27.dry_rate_cents) === 162000 &&
      Number(hex27.wet_rate_cents) === 360000 &&
      Number(hex27.fully_wet_rate_cents) === 966000
    ) {
      applyExplicit(hex27, { newWet: 240000, newFw: 360000 });
    }

    const roller = findByCode.get('3 TON ROLLER');
    if (
      roller &&
      !manuallySavedAssetIds.has(Number(roller.asset_id)) &&
      Number(roller.dry_rate_cents) === 113000 &&
      Number(roller.wet_rate_cents) === 226000 &&
      Number(roller.fully_wet_rate_cents) === 226000
    ) {
      applyExplicit(roller, { newWet: 190000, newFw: null });
    }

    // 3. Restore wet_rate_cents & hr_wet_cents on HOURLY FLEET rows where wet == fully_wet == ref.fw
    const candidates = targetDb.prepare(`
      SELECT r.*, a.code AS asset_code, a.ec_code, a.registration, a.type AS asset_type
        FROM fleet_rental_rates r
        LEFT JOIN assets a ON a.id = r.asset_id
       WHERE COALESCE(r.equip_type, 'FLEET') = 'FLEET'
         AND r.rate_basis = 'HOURLY'
         AND COALESCE(r.wet_rate_cents, 0) > 0
         AND r.wet_rate_cents = r.fully_wet_rate_cents
    `).all();

    const updWetOnly = targetDb.prepare(
      hasHrWet
        ? `
          UPDATE fleet_rental_rates
             SET wet_rate_cents = ?,
                 hr_wet_cents = CASE WHEN hr_wet_cents IS NULL OR hr_wet_cents = ? THEN ? ELSE hr_wet_cents END,
                 updated_at = datetime('now')
           WHERE id = ?
        `
        : `
          UPDATE fleet_rental_rates
             SET wet_rate_cents = ?,
                 updated_at = datetime('now')
           WHERE id = ?
        `
    );

    for (const r of candidates) {
      if (r.asset_id && manuallySavedAssetIds.has(Number(r.asset_id))) continue;
      const match = matchReferenceEntry(r, ref);
      if (!match) continue;
      const oldWet = Number(r.wet_rate_cents);
      if (oldWet === match.w) continue;

      if (hasHrWet) {
        updWetOnly.run(match.w, oldWet, match.w, r.id);
      } else {
        updWetOnly.run(match.w, r.id);
      }
      recordWetChange(r.asset_id, oldWet, match.w);
      stats.wetRestored++;
    }

    // 4. Refresh unlocked HOURLY DRAFT bills whose rate_cents matched the overwritten wet rate
    if (changedWetByAsset.size > 0 && tableExists(targetDb, 'fleet_bills')) {
      const hasLocks = tableExists(targetDb, 'fleet_billing_period_locks');
      const hasLineItems = tableExists(targetDb, 'fleet_bill_line_items');
      const fbCols = getColumnSet(targetDb, 'fleet_bills');
      const hasBdDedCol = fbCols.has('breakdown_deduct_cents');

      const draftBills = targetDb.prepare(`
        SELECT *
          FROM fleet_bills
         WHERE status = 'DRAFT'
           AND asset_id IS NOT NULL
           AND (
             UPPER(COALESCE(billing_mode, '')) IN ('WET', 'W')
             OR LOWER(COALESCE(rate_basis, '')) = 'w'
           )
           AND UPPER(COALESCE(rate_basis, '')) NOT IN ('KM', 'DAILY')
           AND LOWER(COALESCE(billing_mode, '')) NOT IN ('perkm', 'perday')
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

      for (const b of draftBills) {
        const change = changedWetByAsset.get(Number(b.asset_id));
        if (!change) continue;
        if (Number(b.rate_cents) !== change.oldWet) continue;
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
          stats.draftBillsRecalculated++;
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
    }
  })();

  return stats;
}

module.exports = {
  runMigration,
  loadHourlyReference,
  matchReferenceEntry,
};
