'use strict';

/**
 * Canonical Tyre & Battery Stock & Serial Lifecycle Service (PostgreSQL 16+ — Phase 2C).
 *
 * Unifies stocked tyre and battery movements across:
 *  - POST /api/tb/issue           (MRN-linked issue with `mrn_lines FOR UPDATE` + `qty_issued`)
 *  - POST /api/tb/returns         (old-unit return with `tyre_battery_issues FOR UPDATE`;
 *                                  `reusable` returns post `RETURN_IN`, scrap/worn do not inflate stock)
 *  - POST /api/tb/tyres/:id/event (serial tyre lifecycle with `tyres FOR UPDATE`)
 *  - `batteriesRepo.js`           (`create`, `event`, `swap` in-store canonical ledger sync)
 *
 * Guarantees:
 *  - Row-level `SELECT ... FOR UPDATE` on `mrn_lines`, `tyre_battery_issues`, `tyres`, and `batteries`
 *    eliminating concurrent over-issue, double-return, and double-install races.
 *  - Preserves Phase 0B fix: increments `mrn_lines.qty_issued` (never `qty_received`).
 *  - Routes stocked movements through `StockLedgerService.postMovement()` with schema-scoped
 *    idempotency keys and same-tx `stock_moves` shadow mirrors.
 */

const { hasCap } = require('../../lib/auth');
const { isAdmin } = require('../../lib/access_rules');
const { require_, toInt, toNum } = require('../../lib/http');
const authRepo = require('../../db/repos/authRepo');
const tb = require('../../lib/tyre_battery');
const ItemMasterService = require('./ItemMasterService');
const StockLedgerService = require('./StockLedgerService');
const OilService = require('./OilService');
const CanonicalCostingService = require('../costing/CanonicalCostingService');

const clean = (v) => (v == null ? null : String(v).trim() || null);
const isUnitKind = (kind) => kind === 'tyre' || kind === 'battery';
const cleanSerial = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ').slice(0, 60);
const normKey = (v) => String(v || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '') || 'UNKNOWN';
const FINISHED_STATES = ['scrap', 'lost', 'disposed', 'decommissioned'];
const CONDITIONS = ['repairable', 'retreadable', 'reusable', 'warranty', 'scrap', 'not_returned'];

function fail(status, msg, data = null) {
  const e = new Error(msg);
  e.status = status;
  if (data != null) Object.assign(e, data);
  return e;
}

function parseNegativeOverride(body = {}, user = null) {
  if (!body || !body.allow_negative_override) {
    return { allowNegativeOverride: false, overrideReason: null };
  }
  if (!isAdmin(user) && !hasCap(user, 'stores.stock.override_negative')) {
    throw fail(403, 'Negative stock override requires stores.stock.override_negative capability.');
  }
  const overrideReason = clean(body.override_reason || body.reason);
  if (!overrideReason || overrideReason.length < 5) {
    throw fail(400, 'Override reason (at least 5 characters) is required for negative stock override.');
  }
  return { allowNegativeOverride: true, overrideReason };
}

/**
 * Resolve or provision a canonical `core.stock_items` row for a tyre or battery spec/group.
 */
async function resolveOrProvisionTbStockItem(coreTx, {
  stockItemId = null,
  kind = 'tyre',
  specId = null,
  label = null,
  partNumber = null,
  unitPrice = 0,
  provisionIfMissing = true,
  actor = null,
} = {}) {
  const itemType = kind === 'battery' ? 'battery' : 'tyre';

  // 1. Direct stock_item_id
  if (stockItemId && Number(stockItemId) > 0) {
    const found = await ItemMasterService.getById(coreTx, Number(stockItemId));
    if (found && found.active) return found;
  }

  // 2. Match by core.tb_specs source_id
  const sid = Number(specId || 0);
  if (Number.isSafeInteger(sid) && sid > 0) {
    const bySpec = await coreTx.get(
      `SELECT id FROM core.stock_items WHERE source_table = 'tb_specs' AND source_id = ? AND active IS TRUE LIMIT 1`,
      [sid]
    );
    if (bySpec) {
      const found = await ItemMasterService.getById(coreTx, Number(bySpec.id));
      if (found) return found;
    }
  }

  // 3. Match by part_number / normalized key
  const pn = clean(partNumber);
  if (pn) {
    const byPn = await ItemMasterService.resolveItem(coreTx, { partNumber: pn });
    if (byPn && byPn.item && byPn.item.item_type === itemType) return byPn.item;
  }

  // 4. Match by normalized spec/label alias for batteries/tyres without tb_specs
  const cleanLabel = clean(label);
  const aliasKey = cleanLabel ? `${itemType.toUpperCase()}:${normKey(cleanLabel)}` : null;
  if (aliasKey) {
    const byAlias = await coreTx.get(
      `SELECT stock_item_id FROM core.item_aliases WHERE alias_type = 'legacy_item_key' AND alias_norm = ? LIMIT 1`,
      [normKey(aliasKey)]
    );
    if (byAlias && byAlias.stock_item_id) {
      const found = await ItemMasterService.getById(coreTx, Number(byAlias.stock_item_id));
      if (found && found.active) return found;
    }
  }

  if (!provisionIfMissing) return null;

  // 5. Provision canonical tyre/battery stock item
  const itemName = cleanLabel || (sid ? `${itemType === 'battery' ? 'Battery' : 'Tyre'} Spec #${sid}` : `${itemType === 'battery' ? 'Battery' : 'Tyre'} Unit`);
  const payload = {
    name: itemName,
    item_type: itemType,
    part_number: pn || null,
    unit: 'nos',
    default_wac_unit_cost: Math.max(0, Number(unitPrice) || 0),
    source_table: sid ? 'tb_specs' : (itemType === 'battery' ? 'batteries' : 'tyres'),
    source_id: sid || null,
  };
  let created;
  try {
    created = await ItemMasterService.createItem(coreTx, payload, actor);
  } catch (err) {
    if (err && err.status === 409 && payload.part_number) {
      created = await ItemMasterService.createItem(coreTx, { ...payload, part_number: null }, actor);
    } else {
      throw err;
    }
  }
  if (aliasKey) {
    await ItemMasterService.addAlias(coreTx, created.id, {
      aliasType: 'legacy_item_key',
      aliasValue: aliasKey,
      sourceTable: payload.source_table,
      sourceId: payload.source_id,
    }, actor).catch(() => {});
  }
  return created;
}

/**
 * Resolve a battery's descriptive spec label (e.g. `Exide 110Ah` or `Battery 110Ah` or `Battery General`)
 * so serial batteries of the same spec aggregate cleanly in canonical stock balances.
 */
function batterySpecLabel(battery, specRow = null) {
  if (specRow && clean(specRow.label)) return clean(specRow.label);
  const parts = [clean(battery && battery.brand), battery && battery.capacity_ah ? `${Number(battery.capacity_ah)}Ah` : null].filter(Boolean);
  return parts.length ? `Battery ${parts.join(' ')}` : 'Battery General';
}

function tyreSpecLabel(tyre, specRow = null) {
  if (specRow && clean(specRow.label)) return clean(specRow.label);
  const parts = [clean(tyre && tyre.brand)].filter(Boolean);
  return parts.length ? `Tyre ${parts.join(' ')}` : 'Tyre General';
}

/**
 * Canonical handler for `POST /api/tb/issue`.
 * Locks `mrn_lines FOR UPDATE` inside a single PG transaction to eliminate concurrent over-issue races.
 */
async function issueTbFromMrn(ws, req, body = {}) {
  const b = body || {};
  require_(b, ['mrn_line_id', 'qty']);
  const s = ws.schema;
  const mrnLineId = toInt(b.mrn_line_id);
  const qty = toNum(b.qty, 0);
  if (!(qty > 0)) throw fail(400, 'How many are going out?');
  const issueDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.issue_date || '')) ? b.issue_date : new Date().toISOString().slice(0, 10);
  const override = parseNegativeOverride(b, req.user);

  const txResult = await ws.withTransaction(async (txDb) => {
    const coreTx = txDb.withSchema('core');

    // Lock the MRN line FIRST so concurrent issues for the same line strictly serialize
    const lockedLine = await txDb.get(
      `SELECT id, mrn_id, qty, qty_received, qty_issued, description, stock_item_id, is_cancelled
         FROM ${s}.mrn_lines
        WHERE id = ?
        FOR UPDATE`,
      [mrnLineId]
    );
    if (!lockedLine) throw fail(404, 'That is not a tyre or battery request line');
    if (lockedLine.is_cancelled) throw fail(409, 'This request line has been cancelled');

    const line = await txDb.get(
      `SELECT l.id, l.mrn_id, l.qty, l.qty_received, l.qty_issued, l.description, l.stock_item_id,
              m.mrn_no, m.approval_status, m.asset_id, m.job_id, m.workshop_id, m.target_store_location_id,
              r.kind, r.spec_id, r.site, r.position, r.km_reading, r.km_remark, r.old_serial,
              sp.label AS spec_label, sp.unit_price
         FROM ${s}.mrn_lines l
         JOIN ${s}.mrn m ON m.id = l.mrn_id
         JOIN ${s}.tb_request_lines r ON r.mrn_line_id = l.id
         LEFT JOIN core.tb_specs sp ON sp.id = r.spec_id
        WHERE l.id = ?`,
      [mrnLineId]
    );
    if (!line) throw fail(404, 'That is not a tyre or battery request line');
    if (line.approval_status !== 'approved') {
      throw fail(409, `Request ${line.mrn_no} is ${line.approval_status || 'not approved'} — it has to be approved before anything leaves the store`);
    }

    const alrRow = await txDb.get(
      `SELECT COALESCE(SUM(qty), 0)::double precision AS v FROM ${s}.tyre_battery_issues WHERE mrn_line_id = ?`,
      [line.id]
    );
    const already = Number(alrRow?.v || 0);
    if (already + qty > Number(line.qty) + 0.001) {
      throw fail(409, `${line.description}: ${line.qty} was approved and ${already} already went out`);
    }

    const priceVal = b.unit_price === '' || b.unit_price == null
      ? (line.unit_price == null ? null : Number(line.unit_price))
      : toNum(b.unit_price);
    const asset = line.asset_id
      ? await coreTx.get('SELECT id, code, registration, current_project_id FROM core.assets WHERE id = ?', [line.asset_id])
      : null;

    const byUnit = isUnitKind(line.kind);
    let wanted = [];
    if (byUnit) {
      wanted = Array.isArray(b.units) ? b.units
        : [{ serial_no: b.serial_no, position: b.position, old_serial: b.old_serial, old_condition: b.old_condition, old_reason: b.old_reason, photo: b.photo }];
      if (!Number.isInteger(qty) || wanted.length !== qty || wanted.some((u) => !cleanSerial(u && u.serial_no))) {
        throw fail(400, `Give the serial number of each ${line.kind} going out (${qty}).`);
      }
      if (!line.asset_id) throw fail(400, 'This request names no vehicle, so nothing can be fitted.');
    }

    const projectId = toInt(b.project_id) || (asset ? asset.current_project_id : null);
    const storeLocationId = await OilService.resolveStoreLocationId(coreTx, {
      explicitStoreId: toInt(b.physical_store_id || b.store_location_id) || line.target_store_location_id,
      legacyStoreId: line.workshop_id || (req.user && (req.user.activeWorkshopId || req.user.workshop_id)),
      schema: s,
    });

    const createdIds = [];
    let hadExistingInStoreUnit = false;

    const insertIssue = async (q, serial, position) => {
      const resIss = await txDb.run(
        `INSERT INTO ${s}.tyre_battery_issues
           (kind, issue_date, vehicle, asset_id, project_id, site, qty, qty_raw, category, category_norm,
            min_number, km, unit_price, source, spec_id, mrn_line_id, serial_no, position, issued_by, job_id, physical_store_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'request', ?, ?, ?, ?, ?, ?, ?)`,
        [
          line.kind, issueDate, asset ? asset.code : null, line.asset_id || null, projectId || null, line.site || null,
          q, String(q), line.spec_label || line.description, tb.parse(line.kind, line.spec_label || '').spec_key,
          line.mrn_no, line.km_reading == null ? '' : String(line.km_reading),
          priceVal, line.spec_id || null, line.id, serial || null, position || null,
          clean(b.issued_by) || req.user.username, line.job_id || null, storeLocationId || null,
        ],
        { returning: 'id' }
      );
      return Number(resIss.lastInsertRowid);
    };

    if (!byUnit) {
      createdIds.push(await insertIssue(qty, clean(b.serial_no), line.position));
    } else {
      for (const u of wanted) {
        const pos = line.kind === 'tyre' ? (clean(u.position) || line.position || null) : null;
        const serial = cleanSerial(u.serial_no);
        const issId = await insertIssue(1, serial, pos ? pos.toUpperCase() : null);
        let unitId = null;
        if (line.kind === 'tyre') {
          const existing = await txDb.get(
            `SELECT id, state FROM ${s}.tyres WHERE UPPER(serial_no) = UPPER(?) LIMIT 1 FOR UPDATE`,
            [serial]
          );
          if (existing) {
            if (existing.state === 'installed' || FINISHED_STATES.includes(existing.state)) {
              throw fail(409, `Tyre ${serial} is already ${existing.state} and cannot be issued again.`);
            }
            if (existing.state === 'in_store') hadExistingInStoreUnit = true;
            unitId = Number(existing.id);
            await txDb.run(
              `UPDATE ${s}.tyres SET state = 'installed', current_asset_id = ?, position = ? WHERE id = ?`,
              [line.asset_id, pos ? pos.toUpperCase() : null, unitId]
            );
          } else {
            const insT = await txDb.run(
              `INSERT INTO ${s}.tyres (serial_no, spec_id, state, current_asset_id, position) VALUES (?, ?, 'installed', ?, ?)`,
              [serial, line.spec_id || null, line.asset_id, pos ? pos.toUpperCase() : null],
              { returning: 'id' }
            );
            unitId = Number(insT.lastInsertRowid);
          }
          await txDb.run(
            `INSERT INTO ${s}.tyre_events (tyre_id, event_type, to_asset_id, position, km_reading, reason, issue_id, user_id, event_date)
             VALUES (?, 'install', ?, ?, ?, ?, ?, ?, ?)`,
            [unitId, line.asset_id, pos ? pos.toUpperCase() : null, line.km_reading || null, 'Issued on request ' + line.mrn_no, issId, req.user.id, issueDate]
          );
        } else if (line.kind === 'battery') {
          const existing = await txDb.get(
            `SELECT id, state FROM ${s}.batteries WHERE UPPER(serial_no) = UPPER(?) LIMIT 1 FOR UPDATE`,
            [serial]
          );
          if (existing) {
            if (existing.state === 'installed' || FINISHED_STATES.includes(existing.state)) {
              throw fail(409, `Battery ${serial} is already ${existing.state} and cannot be issued again.`);
            }
            if (existing.state === 'in_store') hadExistingInStoreUnit = true;
            unitId = Number(existing.id);
            await txDb.run(
              `UPDATE ${s}.batteries SET state = 'installed', current_asset_id = ? WHERE id = ?`,
              [line.asset_id, unitId]
            );
          } else {
            const insB = await txDb.run(
              `INSERT INTO ${s}.batteries (serial_no, spec_id, condition, state, current_asset_id) VALUES (?, ?, 'new', 'installed', ?)`,
              [serial, line.spec_id || null, line.asset_id],
              { returning: 'id' }
            );
            unitId = Number(insB.lastInsertRowid);
          }
          await txDb.run(
            `INSERT INTO ${s}.battery_events (battery_id, event_type, to_asset_id, reason, user_id, event_date)
             VALUES (?, 'install', ?, ?, ?, ?)`,
            [unitId, line.asset_id, 'Issued on request ' + line.mrn_no, req.user.id, issueDate]
          );
        }
        if (unitId) await txDb.run(`UPDATE ${s}.tyre_battery_issues SET unit_id = ? WHERE id = ?`, [unitId, issId]);
        createdIds.push(issId);
      }
    }

    // Phase 0B invariant: increment qty_issued (NEVER qty_received)
    await txDb.run(`UPDATE ${s}.mrn_lines SET qty_issued = COALESCE(qty_issued, 0) + ? WHERE id = ?`, [qty, line.id]);

    // Legacy `stock_moves` mirror for the TB issue
    const section = line.kind === 'battery' ? 'battery' : 'tyre';
    const itemName = line.spec_label || line.description || `${section} #${line.id}`;
    await txDb.run(
      `INSERT INTO ${s}.stock_moves
         (section, kind, item_key, item_name, qty, unit_price, txn_date, asset_id, job_id, mrn_line_id, ref, note, source_table, source_id, physical_store_id, counts)
       VALUES (?, 'out', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'tyre_battery_issues', ?, ?, 1)`,
      [
        section,
        normKey(itemName),
        itemName,
        qty,
        priceVal,
        issueDate,
        line.asset_id || null,
        line.job_id || null,
        line.id,
        line.mrn_no,
        `TB issue against ${line.mrn_no}`,
        createdIds[0],
        storeLocationId || null,
      ]
    );

    // Canonical StockLedgerService ISSUE_OUT posting when item is stocked in canonical inventory
    // (or has pre-existing in-store stock to seed). Unstocked direct pass-through TB requests
    // without any prior inventory balance remain backward compatible.
    let canonicalTxnId = null;
    if (storeLocationId) {
      const stockItem = await resolveOrProvisionTbStockItem(coreTx, {
        stockItemId: line.stock_item_id,
        kind: section,
        specId: line.spec_id,
        label: itemName,
        unitPrice: priceVal || 0,
        provisionIfMissing: Boolean(line.stock_item_id || hadExistingInStoreUnit),
        actor: req.user,
      });
      if (stockItem) {
        const existingBal = await coreTx.get(
          `SELECT on_hand_qty::double precision AS on_hand_qty FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`,
          [storeLocationId, stockItem.id]
        );
        if (!existingBal && hadExistingInStoreUnit) {
          await StockLedgerService.postMovement(coreTx, {
            storeLocationId,
            stockItemId: stockItem.id,
            txnType: 'OPENING_BALANCE',
            qtyDelta: qty,
            unitCost: Math.max(0, Number(priceVal || stockItem.default_wac_unit_cost || 0)),
            refType: 'legacy_tb_seed',
            refNo: `TBSEED-${s}-${stockItem.id}`,
            sourceTable: section === 'battery' ? `${s}.batteries` : `${s}.tyres`,
            notes: 'Auto-seeded legacy in-store serial unit prior to TB issue',
            idempotencyKey: `legacy_tb_seed:${s}:${storeLocationId}:${stockItem.id}:${createdIds[0]}`,
            actor: req.user,
          });
        }
        if (existingBal || hadExistingInStoreUnit || override.allowNegativeOverride) {
          const posted = await StockLedgerService.postMovement(coreTx, {
            storeLocationId,
            stockItemId: stockItem.id,
            txnType: 'ISSUE_OUT',
            qtyDelta: -qty,
            unitCost: priceVal != null ? Math.max(0, Number(priceVal)) : undefined,
            refType: 'tb_issue',
            refId: createdIds[0],
            refNo: line.mrn_no,
            sourceTable: `${s}.tyre_battery_issues`,
            sourceId: createdIds[0],
            jobId: line.job_id || null,
            assetId: line.asset_id || null,
            notes: `TB issue ${line.mrn_no} (${itemName})`,
            idempotencyKey: `tb_issue:${s}:${createdIds[0]}`,
            allowNegativeOverride: override.allowNegativeOverride,
            overrideReason: override.overrideReason,
            actor: req.user,
          });
          canonicalTxnId = posted && posted.transaction ? posted.transaction.id : null;
        }
      }
    }

    if (line.asset_id) {
      const tbYm = CanonicalCostingService.extractYearMonth(issueDate);
      if (tbYm && tbYm.valid) {
        await CanonicalCostingService.recalcVehicleMonth(txDb, s, Number(line.asset_id), tbYm.year, tbYm.month);
      }
    }

    const dueRow = byUnit
      ? await txDb.get(
          `SELECT COUNT(*)::int AS n FROM ${s}.tyre_battery_issues i
            WHERE i.id = ANY(?::bigint[])
              AND NOT EXISTS (SELECT 1 FROM ${s}.tb_returns r WHERE r.issue_id = i.id)`,
          [createdIds]
        )
      : { n: 0 };

    return {
      ids: createdIds,
      mrn_no: line.mrn_no,
      kind: line.kind,
      assetCode: asset ? asset.code : null,
      due: Number(dueRow?.n || 0),
      canonicalTxnId,
    };
  });

  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'tyre_battery_issues',
    entityId: txResult.ids[0],
    action: 'issue',
    after: {
      mrn_no: txResult.mrn_no,
      kind: txResult.kind,
      qty,
      asset: txResult.assetCode,
      canonical_txn_id: txResult.canonicalTxnId,
    },
  }).catch(() => {});

  return {
    id: txResult.ids[0],
    ids: txResult.ids,
    mrn_no: txResult.mrn_no,
    kind: txResult.kind,
    qty,
    old_unit_due: txResult.due > 0,
    canonical_txn_id: txResult.canonicalTxnId,
    message: txResult.due
      ? `Issued against ${txResult.mrn_no}. Record what came off before this is finished.`
      : `Issued against ${txResult.mrn_no}.`,
  };
}

/**
 * Canonical handler for `POST /api/tb/returns`.
 * Locks `tyre_battery_issues FOR UPDATE` inside a transaction to block concurrent double-returns.
 * Only `reusable` (or explicit `disposition === 'return_to_store'`) units credit canonical stock via `RETURN_IN`.
 */
async function recordTbReturn(ws, req, body = {}) {
  const b = body || {};
  require_(b, ['issue_id', 'condition']);
  const s = ws.schema;
  const issueId = toInt(b.issue_id);
  const condition = String(b.condition || '');
  if (!CONDITIONS.includes(condition)) {
    throw fail(400, `Say what became of the old one (${CONDITIONS.join(', ')})`);
  }
  const reason = clean(b.exception_reason);
  if (condition === 'not_returned' && !reason) {
    throw fail(400, 'Say why the old one is not coming back');
  }
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.return_date || '')) ? b.return_date : new Date().toISOString().slice(0, 10);
  const serial = clean(b.serial_no);
  const returnsToStore = condition === 'reusable' || String(b.disposition || '').toLowerCase() === 'return_to_store';

  const result = await ws.withTransaction(async (txDb) => {
    const coreTx = txDb.withSchema('core');

    // Lock parent issue row FIRST to serialize concurrent return attempts
    const issue = await txDb.get(`SELECT * FROM ${s}.tyre_battery_issues WHERE id = ? FOR UPDATE`, [issueId]);
    if (!issue) throw fail(404, 'No such issue');

    const existing = await txDb.get(`SELECT id FROM ${s}.tb_returns WHERE issue_id = ? LIMIT 1`, [issue.id]);
    if (existing) throw fail(409, 'What came off this issue is already recorded');

    const retKind = issue.kind === 'battery' ? 'battery' : 'tyre';
    const ins = await txDb.run(
      `INSERT INTO ${s}.tb_returns (issue_id, kind, asset_id, serial_no, condition, exception_reason, km_reading, returned_to, received_by, notes, return_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        issue.id, retKind, issue.asset_id || null, serial, condition, reason,
        b.km_reading == null || b.km_reading === '' ? null : toNum(b.km_reading),
        clean(b.returned_to), clean(b.received_by) || req.user.username, clean(b.notes), date,
      ],
      { returning: 'id' }
    );
    const retId = Number(ins.lastInsertRowid);

    let canonicalTxnId = null;
    if (returnsToStore) {
      const qty = Math.max(1, Number(issue.qty || 1));
      const storeLocationId = await OilService.resolveStoreLocationId(coreTx, {
        explicitStoreId: toInt(b.physical_store_id || b.store_location_id) || issue.physical_store_id,
        legacyStoreId: issue.store_id || (req.user && (req.user.activeWorkshopId || req.user.workshop_id)),
        schema: s,
      });

      // Return serial unit to in_store if matching serial exists
      if (serial) {
        if (retKind === 'tyre') {
          const tRow = await txDb.get(`SELECT id FROM ${s}.tyres WHERE UPPER(serial_no) = UPPER(?) LIMIT 1 FOR UPDATE`, [serial]);
          if (tRow) {
            await txDb.run(`UPDATE ${s}.tyres SET state = 'in_store', current_asset_id = NULL, position = NULL WHERE id = ?`, [Number(tRow.id)]);
            await txDb.run(
              `INSERT INTO ${s}.tyre_events (tyre_id, event_type, from_asset_id, reason, issue_id, user_id, event_date)
               VALUES (?, 'return', ?, ?, ?, ?, ?)`,
              [Number(tRow.id), issue.asset_id || null, clean(b.notes) || 'Returned reusable to store', issue.id, req.user.id, date]
            );
          }
        } else {
          const bRow = await txDb.get(`SELECT id FROM ${s}.batteries WHERE UPPER(serial_no) = UPPER(?) LIMIT 1 FOR UPDATE`, [serial]);
          if (bRow) {
            await txDb.run(`UPDATE ${s}.batteries SET state = 'in_store', current_asset_id = NULL WHERE id = ?`, [Number(bRow.id)]);
            await txDb.run(
              `INSERT INTO ${s}.battery_events (battery_id, event_type, from_asset_id, reason, user_id, event_date)
               VALUES (?, 'return', ?, ?, ?, ?)`,
              [Number(bRow.id), issue.asset_id || null, clean(b.notes) || 'Returned reusable to store', req.user.id, date]
            );
          }
        }
      }

      if (storeLocationId) {
        const stockItem = await resolveOrProvisionTbStockItem(coreTx, {
          kind: retKind,
          specId: issue.spec_id,
          label: issue.category || `${retKind} #${issue.id}`,
          unitPrice: issue.unit_price != null ? Number(issue.unit_price) : 0,
          provisionIfMissing: true,
          actor: req.user,
        });
        if (stockItem) {
          const posted = await StockLedgerService.postMovement(coreTx, {
            storeLocationId,
            stockItemId: stockItem.id,
            txnType: 'RETURN_IN',
            qtyDelta: qty,
            unitCost: issue.unit_price != null ? Math.max(0, Number(issue.unit_price)) : undefined,
            refType: 'tb_return',
            refId: retId,
            refNo: issue.min_number || `TB-RET-${retId}`,
            sourceTable: `${s}.tb_returns`,
            sourceId: retId,
            jobId: issue.job_id || null,
            assetId: issue.asset_id || null,
            notes: `Reusable ${retKind} returned to store (${clean(b.notes) || condition})`,
            idempotencyKey: `tb_return:${s}:${retId}`,
            actor: req.user,
          });
          canonicalTxnId = posted && posted.transaction ? posted.transaction.id : null;
        }

        await txDb.run(
          `INSERT INTO ${s}.stock_moves
             (section, kind, item_key, item_name, qty, unit_price, txn_date, asset_id, job_id, mrn_line_id, ref, note, source_table, source_id, physical_store_id, counts)
           VALUES (?, 'in', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'tb_returns', ?, ?, 1)`,
          [
            retKind,
            normKey(issue.category || retKind),
            issue.category || retKind,
            qty,
            issue.unit_price ?? null,
            date,
            issue.asset_id || null,
            issue.job_id || null,
            issue.mrn_line_id || null,
            issue.min_number || `TB-RET-${retId}`,
            `Reusable ${retKind} returned to store`,
            retId,
            storeLocationId,
          ]
        );
      }
    }

    const row = await txDb.get(`SELECT * FROM ${s}.tb_returns WHERE id = ?`, [retId]);
    return { row, retId, issueId: issue.id, retKind, canonicalTxnId };
  });

  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'tb_returns',
    entityId: result.retId,
    action: 'create',
    after: {
      issue_id: result.issueId,
      condition,
      kind: result.retKind,
      canonical_txn_id: result.canonicalTxnId,
    },
  }).catch(() => {});

  return { ...result.row, canonical_txn_id: result.canonicalTxnId };
}

/**
 * Canonical handler for `POST /api/tb/tyres/:id/event`.
 * Locks `tyres FOR UPDATE` inside a transaction and posts canonical stock movements whenever
 * a stocked tyre enters or leaves `in_store`.
 */
async function recordTyreEvent(ws, req, tyreId, body = {}) {
  const b = body || {};
  const s = ws.schema;
  const tid = toInt(tyreId);
  const type = String(b.event_type || '');
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.event_date || '')) ? b.event_date : new Date().toISOString().slice(0, 10);
  const reason = clean(b.reason);

  const out = await ws.withTransaction(async (txDb) => {
    const coreTx = txDb.withSchema('core');

    // Lock tyre row FIRST so concurrent installs/returns/scraps serialize cleanly
    const tyre = await txDb.get(`SELECT * FROM ${s}.tyres WHERE id = ? FOR UPDATE`, [tid]);
    if (!tyre) throw fail(404, 'No such tyre');
    const prevState = String(tyre.state || '');
    let nextState = prevState;
    let eventId = null;
    let toAssetId = null;
    let fromAssetId = tyre.current_asset_id || null;

    if (type === 'install') {
      const assetId = toInt(b.to_asset_id);
      if (!assetId || !(await coreTx.get('SELECT id FROM core.assets WHERE id = ?', [assetId]))) {
        throw fail(400, 'Which vehicle is it going on?');
      }
      if (!['in_store', 'removed'].includes(prevState)) {
        throw fail(409, `Tyre ${tyre.serial_no} is ${prevState}. Only a tyre in the store can be fitted.`);
      }
      toAssetId = assetId;
      nextState = 'installed';
      await txDb.run(
        `UPDATE ${s}.tyres SET state = 'installed', current_asset_id = ?, position = ? WHERE id = ?`,
        [assetId, clean(b.position), tyre.id]
      );
      const evIns = await txDb.run(
        `INSERT INTO ${s}.tyre_events (tyre_id, event_type, to_asset_id, position, reason, user_id, event_date) VALUES (?, 'install', ?, ?, ?, ?, ?)`,
        [tyre.id, assetId, clean(b.position), reason || 'Fitted again', req.user.id, date],
        { returning: 'id' }
      );
      eventId = Number(evIns.lastInsertRowid);
    } else if (type === 'remove') {
      nextState = 'removed';
      await txDb.run(`UPDATE ${s}.tyres SET state = 'removed', current_asset_id = NULL, position = NULL WHERE id = ?`, [tyre.id]);
      const evIns = await txDb.run(
        `INSERT INTO ${s}.tyre_events (tyre_id, event_type, from_asset_id, reason, user_id, event_date) VALUES (?, 'remove', ?, ?, ?, ?)`,
        [tyre.id, fromAssetId, reason, req.user.id, date],
        { returning: 'id' }
      );
      eventId = Number(evIns.lastInsertRowid);
    } else if (type === 'return') {
      if (FINISHED_STATES.includes(prevState)) throw fail(409, `Tyre ${tyre.serial_no} is ${prevState}.`);
      if (prevState === 'in_store') throw fail(409, `Tyre ${tyre.serial_no} is already in store.`);
      nextState = 'in_store';
      await txDb.run(`UPDATE ${s}.tyres SET state = 'in_store', current_asset_id = NULL, position = NULL WHERE id = ?`, [tyre.id]);
      const evIns = await txDb.run(
        `INSERT INTO ${s}.tyre_events (tyre_id, event_type, from_asset_id, reason, user_id, event_date) VALUES (?, 'return', ?, ?, ?, ?)`,
        [tyre.id, fromAssetId, reason, req.user.id, date],
        { returning: 'id' }
      );
      eventId = Number(evIns.lastInsertRowid);
    } else if (['repair', 'retread', 'warranty', 'scrap'].includes(type)) {
      if (FINISHED_STATES.includes(prevState)) throw fail(409, `Tyre ${tyre.serial_no} is ${prevState}.`);
      nextState = type;
      await txDb.run(`UPDATE ${s}.tyres SET state = ?, current_asset_id = NULL, position = NULL WHERE id = ?`, [type, tyre.id]);
      const evIns = await txDb.run(
        `INSERT INTO ${s}.tyre_events (tyre_id, event_type, from_asset_id, reason, user_id, event_date) VALUES (?, ?, ?, ?, ?, ?)`,
        [tyre.id, type, fromAssetId, reason, req.user.id, date],
        { returning: 'id' }
      );
      eventId = Number(evIns.lastInsertRowid);
    } else {
      throw fail(400, 'Say what happened to the tyre.');
    }

    // Sync canonical stock whenever transitioning into or out of 'in_store'
    const enteringStore = prevState !== 'in_store' && nextState === 'in_store';
    const leavingStore = prevState === 'in_store' && nextState !== 'in_store';
    if (enteringStore || leavingStore) {
      const storeLocationId = await OilService.resolveStoreLocationId(coreTx, {
        explicitStoreId: toInt(b.physical_store_id || b.store_location_id),
        legacyStoreId: tyre.store_id || (req.user && (req.user.activeWorkshopId || req.user.workshop_id)),
        schema: s,
      });
      if (storeLocationId) {
        const specRow = tyre.spec_id
          ? await coreTx.get('SELECT * FROM core.tb_specs WHERE id = ?', [Number(tyre.spec_id)])
          : null;
        const label = tyreSpecLabel(tyre, specRow);
        const unitCost = Math.max(0, Number(specRow && specRow.unit_price || 0));
        const stockItem = await resolveOrProvisionTbStockItem(coreTx, {
          kind: 'tyre',
          specId: tyre.spec_id,
          label,
          unitPrice: unitCost,
          provisionIfMissing: true,
          actor: req.user,
        });
        if (stockItem) {
          if (leavingStore) {
            const bal = await coreTx.get(
              `SELECT on_hand_qty::double precision AS on_hand_qty FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`,
              [storeLocationId, stockItem.id]
            );
            if (!bal) {
              await StockLedgerService.postMovement(coreTx, {
                storeLocationId,
                stockItemId: stockItem.id,
                txnType: 'OPENING_BALANCE',
                qtyDelta: 1,
                unitCost,
                refType: 'legacy_tyre_seed',
                refNo: `TYRSEED-${s}-${tyre.id}`,
                sourceTable: `${s}.tyres`,
                sourceId: Number(tyre.id),
                notes: `Auto-seeded legacy in-store tyre ${tyre.serial_no}`,
                idempotencyKey: `legacy_tyre_seed:${s}:${tyre.id}:${eventId}`,
                actor: req.user,
              });
            }
          }
          const txnType = enteringStore ? 'RETURN_IN' : (nextState === 'scrap' ? 'DISPOSAL_OUT' : 'ISSUE_OUT');
          const qtyDelta = enteringStore ? 1 : -1;
          await StockLedgerService.postMovement(coreTx, {
            storeLocationId,
            stockItemId: stockItem.id,
            txnType,
            qtyDelta,
            unitCost,
            refType: 'tyre_event',
            refId: eventId,
            refNo: tyre.serial_no,
            sourceTable: `${s}.tyre_events`,
            sourceId: eventId,
            assetId: toAssetId || fromAssetId || null,
            notes: `Tyre ${tyre.serial_no}: ${prevState} -> ${nextState}`,
            idempotencyKey: `tyre_event:${s}:${eventId}`,
            actor: req.user,
          });
          await txDb.run(
            `INSERT INTO ${s}.stock_moves
               (section, kind, item_key, item_name, qty, unit_price, txn_date, asset_id, ref, note, source_table, source_id, store_id, physical_store_id, counts)
             VALUES ('tyre', ?, ?, ?, 1, ?, ?, ?, ?, ?, 'tyre_events', ?, ?, ?, 1)`,
            [
              enteringStore ? 'in' : 'out',
              normKey(label),
              label,
              unitCost || null,
              date,
              toAssetId || fromAssetId || null,
              tyre.serial_no,
              `Tyre ${tyre.serial_no} ${type}`,
              eventId,
              tyre.store_id || null,
              storeLocationId,
            ]
          );
        }
      }
    }

    const updated = await txDb.get(`SELECT * FROM ${s}.tyres WHERE id = ?`, [tyre.id]);
    return { tyre: updated, id: tyre.id };
  });

  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'tyre',
    entityId: out.id,
    action: 'event',
    after: { event: type },
  }).catch(() => {});

  return out.tyre;
}

/**
 * Sync canonical `core.stock_transactions` + `stock_moves` mirror whenever a serial battery
 * enters or leaves `'in_store'` inside `batteriesRepo.js` (`create`, `event`, `swap`).
 */
async function syncBatteryTransition(txDb, {
  action = 'event',
  battery,
  prevState = null,
  nextState = null,
  eventId = null,
  assetId = null,
  storeId = null,
  date = null,
  user = null,
} = {}) {
  if (!txDb || txDb.client !== 'postgres' || typeof txDb.withSchema !== 'function' || !battery) return null;
  const enteringStore = prevState !== 'in_store' && nextState === 'in_store';
  const leavingStore = prevState === 'in_store' && nextState !== 'in_store';
  if (!enteringStore && !leavingStore) return null;

  const s = txDb.schema;
  const coreTx = txDb.withSchema('core');
  const storeLocationId = await OilService.resolveStoreLocationId(coreTx, {
    legacyStoreId: storeId || battery.store_id || (user && (user.activeWorkshopId || user.workshop_id)),
    schema: s,
  });
  if (!storeLocationId) return null;

  const specRow = battery.spec_id
    ? await coreTx.get('SELECT * FROM core.tb_specs WHERE id = ?', [Number(battery.spec_id)])
    : null;
  const label = batterySpecLabel(battery, specRow);
  const unitCost = Math.max(0, Number(specRow && specRow.unit_price || 0));
  const stockItem = await resolveOrProvisionTbStockItem(coreTx, {
    kind: 'battery',
    specId: battery.spec_id || null,
    label,
    unitPrice: unitCost,
    provisionIfMissing: true,
    actor: user,
  });
  if (!stockItem) return null;

  const txnDate = date || new Date().toISOString().slice(0, 10);
  if (leavingStore) {
    const bal = await coreTx.get(
      `SELECT on_hand_qty::double precision AS on_hand_qty FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`,
      [storeLocationId, stockItem.id]
    );
    if (!bal) {
      await StockLedgerService.postMovement(coreTx, {
        storeLocationId,
        stockItemId: stockItem.id,
        txnType: 'OPENING_BALANCE',
        qtyDelta: 1,
        unitCost,
        refType: 'legacy_battery_seed',
        refNo: `BATSEED-${s}-${battery.id}`,
        sourceTable: `${s}.batteries`,
        sourceId: Number(battery.id),
        notes: `Auto-seeded legacy in-store battery ${battery.serial_no}`,
        idempotencyKey: `legacy_bat_seed:${s}:${battery.id}:${eventId || action}`,
        actor: user,
      });
    }
  }

  let txnType;
  let qtyDelta;
  if (enteringStore) {
    txnType = action === 'create' ? 'OPENING_BALANCE' : 'RETURN_IN';
    qtyDelta = 1;
  } else {
    txnType = ['decommissioned', 'scrapped', 'scrap', 'sold'].includes(String(nextState || '')) ? 'DISPOSAL_OUT' : 'ISSUE_OUT';
    qtyDelta = -1;
  }

  const refId = Number(eventId || battery.id);
  const idemKey = action === 'create'
    ? `bat_create:${s}:${battery.id}`
    : `bat_${action}:${s}:${refId}:${battery.id}`;

  const posted = await StockLedgerService.postMovement(coreTx, {
    storeLocationId,
    stockItemId: stockItem.id,
    txnType,
    qtyDelta,
    unitCost,
    refType: `battery_${action}`,
    refId,
    refNo: battery.serial_no,
    sourceTable: eventId ? `${s}.battery_events` : `${s}.batteries`,
    sourceId: refId,
    assetId: assetId || battery.current_asset_id || null,
    notes: `Battery ${battery.serial_no}: ${prevState || 'new'} -> ${nextState}`,
    idempotencyKey: idemKey,
    actor: user,
  });

  await txDb.run(
    `INSERT INTO ${s}.stock_moves
       (section, kind, item_key, item_name, qty, unit_price, txn_date, asset_id, ref, note, source_table, source_id, store_id, physical_store_id, counts)
     VALUES ('battery', ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    [
      enteringStore ? (action === 'create' ? 'opening' : 'in') : 'out',
      normKey(label),
      label,
      unitCost || null,
      txnDate,
      assetId || battery.current_asset_id || null,
      battery.serial_no,
      `Battery ${battery.serial_no} (${action})`,
      eventId ? 'battery_events' : 'batteries',
      refId,
      storeId || battery.store_id || null,
      storeLocationId,
    ]
  );

  return posted && posted.transaction ? posted.transaction : null;
}

module.exports = {
  resolveOrProvisionTbStockItem,
  issueTbFromMrn,
  recordTbReturn,
  recordTyreEvent,
  syncBatteryTransition,
};
