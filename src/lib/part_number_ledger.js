'use strict';

/**
 * Core Part Number Master, Reservation Engine, and Immutable Stock Ledger Service.
 *
 * Single source of truth for:
 *  - Normalized unique Part Number validation & category-prefix auto-generation
 *    (FLT-, LUB-, HYD-, ENG-, ELC-, CON-, and remaining workshop prefixes)
 *  - Unified stock search across all 5 sections (General, Lubricants/Oil, Filters, Tyres, Batteries)
 *  - Atomic StockTransaction posting (OPENING_BALANCE, GRN_IN, ISSUE_OUT, RETURN_IN, ADJUSTMENT, TRANSFER_IN/OUT)
 *  - Per-store On-Hand, Reserved (from approved mapped MRNs), and Available (On-Hand - Reserved) balances
 *  - Non-negative stock guard (strict once Opening Balance baseline is set, or globally enabled)
 *  - Bi-directional sync with legacy tables (store_items.balance, products.stock_qty, filter_stock.qty_in_stock)
 */

const { get, all, run, tx } = require('../db');
const {
  CATEGORY_PREFIXES,
  VALID_PREFIX_SET,
  normalizePartNumber,
  cleanPartNumberDisplay,
  prefixForCategory,
  mergeOemTokens,
} = require('../db/migrations/unique_part_numbers');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const audit = (...args) => {
  try { require('./audit').record(...args); } catch (_) { /* ignore */ }
};

function httpError(status, message, extra = {}) {
  const err = new Error(message);
  err.status = status;
  err.data = { ...extra };
  Object.assign(err, extra);
  return err;
}

function defaultStoreId() {
  const row = get('SELECT id FROM store_locations WHERE is_default = 1 AND active = 1 ORDER BY id LIMIT 1')
    || get('SELECT id FROM store_locations WHERE active = 1 ORDER BY id LIMIT 1');
  return row ? row.id : 2;
}

function resolveStoreId(explicitStoreId, user = null) {
  const n = Number(explicitStoreId);
  if (Number.isInteger(n) && n > 0) {
    const exists = get('SELECT id FROM store_locations WHERE id = ?', n);
    if (exists) return exists.id;
  }
  const uStore = Number(user && (user.activeStoreId || user.storeLocationId));
  if (Number.isInteger(uStore) && uStore > 0) {
    const exists = get('SELECT id FROM store_locations WHERE id = ?', uStore);
    if (exists) return exists.id;
  }
  return defaultStoreId();
}

function resolvePrefix(rawPrefix, fallbackInfo = {}) {
  const clean = String(rawPrefix || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  if (clean && VALID_PREFIX_SET.has(clean)) return clean;
  if (clean && /^[A-Z]{2,5}$/.test(clean)) return clean;
  return prefixForCategory(fallbackInfo);
}

function formatSeqPartNumber(prefix, seq) {
  return `${prefix}-${String(seq).padStart(4, '0')}`;
}

function peekNextPartNumber(rawPrefix) {
  const prefix = resolvePrefix(rawPrefix);
  const row = get('SELECT last_seq FROM part_number_sequences WHERE prefix = ?', prefix);
  let seq = (row ? Number(row.last_seq) : 0) + 1;
  while (true) {
    const cand = formatSeqPartNumber(prefix, seq);
    const norm = normalizePartNumber(cand);
    const clash = get('SELECT id FROM stock_items WHERE part_number_norm = ? LIMIT 1', norm);
    if (!clash) return { prefix, seq, part_number: cand, part_number_norm: norm };
    seq += 1;
  }
}

function allocateNextPartNumber(rawPrefix) {
  const prefix = resolvePrefix(rawPrefix);
  const labelObj = CATEGORY_PREFIXES.find((p) => p.prefix === prefix);
  run(
    'INSERT OR IGNORE INTO part_number_sequences (prefix, label, last_seq) VALUES (?, ?, 0)',
    prefix,
    labelObj ? labelObj.label : prefix
  );
  const row = get('SELECT last_seq FROM part_number_sequences WHERE prefix = ?', prefix);
  let seq = (row ? Number(row.last_seq) : 0) + 1;
  while (true) {
    const cand = formatSeqPartNumber(prefix, seq);
    const norm = normalizePartNumber(cand);
    const clash = get('SELECT id FROM stock_items WHERE part_number_norm = ? LIMIT 1', norm);
    if (!clash) {
      run(
        "UPDATE part_number_sequences SET last_seq = ?, updated_at = datetime('now') WHERE prefix = ?",
        seq,
        prefix
      );
      return { prefix, seq, part_number: cand, part_number_norm: norm };
    }
    seq += 1;
  }
}

function checkPartNumberDuplicate(rawPartNumber, excludeStockItemId = null) {
  const display = cleanPartNumberDisplay(rawPartNumber);
  const norm = normalizePartNumber(display);
  if (!norm) {
    return { valid: false, normalized: null, display: null, available: false, conflict: null, error: 'Part Number cannot be empty.' };
  }
  if (norm.length < 2 || norm.length > 40) {
    return { valid: false, normalized: norm, display, available: false, conflict: null, error: 'Part Number must be between 2 and 40 characters.' };
  }
  if (!/^[A-Z0-9][A-Z0-9._/-]*$/.test(norm)) {
    return { valid: false, normalized: norm, display, available: false, conflict: null, error: 'Part Number may only contain letters, numbers, hyphens (-), slashes (/), underscores (_), and dots (.).' };
  }
  const exId = Number(excludeStockItemId) || 0;
  const conflict = get(
    'SELECT id, name, part_number, section, code FROM stock_items WHERE part_number_norm = ? AND id <> ? LIMIT 1',
    norm,
    exId
  );
  if (conflict) {
    return {
      valid: true,
      normalized: norm,
      display,
      available: false,
      conflict,
      error: `Part Number "${display}" is already assigned to "${conflict.name}" (${conflict.part_number}).`,
    };
  }
  return { valid: true, normalized: norm, display, available: true, conflict: null, error: null };
}

function getStockItemById(stockItemId, storeId = null) {
  const id = Number(stockItemId);
  if (!id) return null;
  const row = get(`
    SELECT sk.*,
           ic.name AS category_name,
           ic.code AS category_code,
           p.name AS parent_category_name,
           p.code AS parent_category_code
      FROM stock_items sk
      LEFT JOIN item_categories ic ON ic.id = sk.category_id
      LEFT JOIN item_categories p ON p.id = ic.parent_id
     WHERE sk.id = ?
  `, id);
  if (!row) return null;
  const bal = getBalance(id, storeId);
  return {
    ...row,
    store_item_id: row.source_table === 'store_items' ? row.source_id : null,
    product_id: row.source_table === 'products' ? row.source_id : null,
    on_hand_qty: bal.on_hand_qty,
    reserved_qty: bal.reserved_qty,
    available_qty: bal.available_qty,
    store_baseline_date: bal.baseline_date,
    total_on_hand_qty: r2(row.on_hand_qty),
    total_reserved_qty: r2(row.reserved_qty),
    total_available_qty: Math.max(0, r2((Number(row.on_hand_qty) || 0) - (Number(row.reserved_qty) || 0))),
  };
}

function getBalance(stockItemId, storeId = null) {
  const id = Number(stockItemId);
  if (!id) return { on_hand_qty: 0, reserved_qty: 0, available_qty: 0, baseline_date: null };
  if (storeId && Number(storeId) > 0) {
    const b = get(
      'SELECT on_hand_qty, reserved_qty, baseline_date FROM stock_item_balances WHERE stock_item_id = ? AND store_id = ?',
      id,
      Number(storeId)
    );
    const onHand = b ? r2(b.on_hand_qty) : 0;
    const reserved = b ? r2(b.reserved_qty) : 0;
    return {
      on_hand_qty: onHand,
      reserved_qty: reserved,
      available_qty: Math.max(0, r2(onHand - reserved)),
      baseline_date: b ? b.baseline_date : null,
    };
  }
  const agg = get(`
    SELECT COALESCE(SUM(on_hand_qty), 0) AS on_hand_qty,
           COALESCE(SUM(reserved_qty), 0) AS reserved_qty,
           MAX(baseline_date) AS baseline_date
      FROM stock_item_balances
     WHERE stock_item_id = ?
  `, id);
  const onHand = agg ? r2(agg.on_hand_qty) : 0;
  const reserved = agg ? r2(agg.reserved_qty) : 0;
  return {
    on_hand_qty: onHand,
    reserved_qty: reserved,
    available_qty: Math.max(0, r2(onHand - reserved)),
    baseline_date: agg ? agg.baseline_date : null,
  };
}

function recomputeStockItemTotals(stockItemId) {
  const id = Number(stockItemId);
  if (!id) return;
  const agg = get(`
    SELECT COALESCE(SUM(on_hand_qty), 0) AS on_hand_qty,
           COALESCE(SUM(reserved_qty), 0) AS reserved_qty,
           MAX(baseline_date) AS baseline_date
      FROM stock_item_balances
     WHERE stock_item_id = ?
  `, id);
  const onHand = agg ? r2(agg.on_hand_qty) : 0;
  const reserved = agg ? r2(agg.reserved_qty) : 0;

  run(
    `UPDATE stock_items
        SET on_hand_qty = ?,
            reserved_qty = ?,
            baseline_at = COALESCE(baseline_at, ?),
            updated_at = datetime('now')
      WHERE id = ?`,
    onHand,
    reserved,
    agg && agg.baseline_date ? agg.baseline_date : null,
    id
  );

  // Mirror total on_hand_qty to legacy master table so existing views stay accurate
  const sk = get('SELECT source_table, source_id FROM stock_items WHERE id = ?', id);
  if (!sk) return;
  if (sk.source_table === 'store_items' && sk.source_id) {
    run('UPDATE store_items SET balance = ? WHERE id = ?', onHand, sk.source_id);
  } else if (sk.source_table === 'products' && sk.source_id) {
    run('UPDATE products SET stock_qty = ? WHERE id = ?', onHand, sk.source_id);
  } else if (sk.source_table === 'filter_stock' && sk.source_id) {
    run("UPDATE filter_stock SET qty_in_stock = ?, updated_at = datetime('now') WHERE id = ?", onHand, sk.source_id);
  } else {
    // Also mirror if filter_stock links to this stock_item_id
    run("UPDATE filter_stock SET qty_in_stock = ?, updated_at = datetime('now') WHERE stock_item_id = ?", onHand, id);
  }
}

function isNegativeStockBlocked(stockItemRow, balanceRow) {
  if (stockItemRow && stockItemRow.baseline_at) return true;
  if (balanceRow && balanceRow.baseline_date) return true;
  const setting = get("SELECT value FROM settings WHERE key = 'stock.block_negative_issue'");
  return !!(setting && String(setting.value) === '1');
}

function nextTxnNo() {
  const year = new Date().toISOString().slice(0, 4);
  const prefix = `STX-${year}-`;
  const last = get('SELECT txn_no FROM stock_transactions WHERE txn_no LIKE ? ORDER BY id DESC LIMIT 1', `${prefix}%`);
  const n = last ? (parseInt(String(last.txn_no).split('-').pop(), 10) || 0) : 0;
  return `${prefix}${String(n + 1).padStart(6, '0')}`;
}

/**
 * Append an immutable StockTransaction entry and update per-store & total On-Hand atomically.
 * MUST be invoked inside an active tx() when part of a multi-step operation, or wraps itself safely.
 */
function postStockTransaction({
  stockItemId,
  storeId,
  txnType,
  qtyDelta,
  unitCost = null,
  refType = null,
  refId = null,
  refNo = null,
  jobId = null,
  assetId = null,
  recipientName = null,
  notes = null,
  actor = null,
  allowNegative = false,
  markBaselineDate = null,
}) {
  const id = Number(stockItemId);
  if (!id) throw httpError(400, 'stockItemId is required for stock ledger transaction');
  const item = get('SELECT * FROM stock_items WHERE id = ?', id);
  if (!item) throw httpError(404, `Stock item #${id} not found`);
  if (!item.part_number || !item.part_number_norm) {
    throw httpError(409, `Stock item "${item.name}" does not have a unique Part Number assigned yet. Assign a Part Number before recording stock movements.`, {
      code: 'PART_NUMBER_REQUIRED',
      stock_item_id: item.id,
      item_name: item.name,
    });
  }

  const sId = resolveStoreId(storeId, actor);
  const delta = r2(qtyDelta);
  if (!Number.isFinite(delta)) throw httpError(400, 'Invalid stock quantity delta');

  // Ensure per-store balance row exists
  run(
    `INSERT OR IGNORE INTO stock_item_balances (stock_item_id, store_id, on_hand_qty, reserved_qty, updated_at)
     VALUES (?, ?, 0, 0, datetime('now'))`,
    id,
    sId
  );
  const bal = get(
    'SELECT * FROM stock_item_balances WHERE stock_item_id = ? AND store_id = ?',
    id,
    sId
  );
  const balanceBefore = r2(bal ? bal.on_hand_qty : 0);
  const balanceAfter = r2(balanceBefore + delta);

  // Strict non-negative stock guard on outbound transactions
  if (delta < 0 && !allowNegative && isNegativeStockBlocked(item, bal) && balanceAfter < -0.0001) {
    throw httpError(
      409,
      `Insufficient stock for ${item.part_number} (${item.name}): On-Hand is ${balanceBefore} ${item.unit || 'nos'}, cannot issue ${Math.abs(delta)}.`,
      {
        code: 'INSUFFICIENT_STOCK',
        stock_item_id: item.id,
        part_number: item.part_number,
        item_name: item.name,
        on_hand_qty: balanceBefore,
        requested_qty: Math.abs(delta),
        store_id: sId,
      }
    );
  }

  const uCost = unitCost != null && unitCost !== '' && Number.isFinite(Number(unitCost))
    ? r2(Number(unitCost))
    : (item.unit_price ? r2(item.unit_price) : null);
  const totVal = uCost != null ? r2(Math.abs(delta) * uCost) : null;
  const txnNo = nextTxnNo();
  const actorId = actor && actor.id ? Number(actor.id) : null;
  const actorName = actor ? (actor.fullName || actor.full_name || actor.username || null) : null;

  const info = run(
    `INSERT INTO stock_transactions (
       txn_no, stock_item_id, part_number, store_id, txn_type,
       qty_delta, balance_before, balance_after, unit_cost, total_value,
       ref_type, ref_id, ref_no, job_id, asset_id, recipient_name, notes,
       created_by, created_by_name
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    txnNo,
    id,
    item.part_number,
    sId,
    txnType,
    delta,
    balanceBefore,
    balanceAfter,
    uCost,
    totVal,
    refType || null,
    refId != null ? Number(refId) : null,
    refNo ? String(refNo).slice(0, 80) : null,
    jobId != null ? Number(jobId) : null,
    assetId != null ? Number(assetId) : null,
    recipientName ? String(recipientName).trim().slice(0, 120) : null,
    notes ? String(notes).trim().slice(0, 400) : null,
    actorId,
    actorName
  );

  if (markBaselineDate) {
    run(
      `UPDATE stock_item_balances
          SET on_hand_qty = ?, baseline_date = ?, updated_at = datetime('now')
        WHERE stock_item_id = ? AND store_id = ?`,
      balanceAfter,
      markBaselineDate,
      id,
      sId
    );
    run(
      "UPDATE stock_items SET baseline_at = COALESCE(baseline_at, ?), updated_at = datetime('now') WHERE id = ?",
      markBaselineDate,
      id
    );
  } else {
    run(
      `UPDATE stock_item_balances
          SET on_hand_qty = ?, updated_at = datetime('now')
        WHERE stock_item_id = ? AND store_id = ?`,
      balanceAfter,
      id,
      sId
    );
  }

  recomputeStockItemTotals(id);
  return {
    transaction: get('SELECT * FROM stock_transactions WHERE id = ?', info.lastInsertRowid),
    balance: getBalance(id, sId),
  };
}

/**
 * Assign or update unique Part Number & metadata on a stock_items row.
 */
function assignPartNumber(stockItemId, payload = {}, actor = null) {
  const id = Number(stockItemId);
  if (!id) throw httpError(400, 'Invalid stock_item_id');
  return tx(() => {
    const cur = get('SELECT * FROM stock_items WHERE id = ?', id);
    if (!cur) throw httpError(404, `Stock item #${id} not found`);

    const prefix = payload.category_prefix
      ? resolvePrefix(payload.category_prefix, { section: cur.section })
      : (cur.category_prefix || prefixForCategory({ section: cur.section }));

    let partNumber = cur.part_number;
    let partNumberNorm = cur.part_number_norm;

    if (payload.auto === true || payload.auto_generate === true) {
      const gen = allocateNextPartNumber(prefix);
      partNumber = gen.part_number;
      partNumberNorm = gen.part_number_norm;
    } else if (payload.part_number !== undefined) {
      const raw = String(payload.part_number == null ? '' : payload.part_number).trim();
      if (!raw) {
        // Block clearing a Part Number once transactions already exist on this SKU
        const hasTxns = get('SELECT 1 x FROM stock_transactions WHERE stock_item_id = ? LIMIT 1', id);
        if (hasTxns) {
          throw httpError(409, `Cannot clear Part Number "${cur.part_number}" because stock ledger transactions already exist for this item.`);
        }
        partNumber = null;
        partNumberNorm = null;
      } else {
        const chk = checkPartNumberDuplicate(raw, id);
        if (!chk.valid) throw httpError(400, chk.error);
        if (!chk.available) throw httpError(409, chk.error, { code: 'DUPLICATE_PART_NUMBER', conflict: chk.conflict });
        partNumber = chk.display;
        partNumberNorm = chk.normalized;
      }
    }

    const oem = payload.oem_part_numbers !== undefined
      ? mergeOemTokens(payload.oem_part_numbers)
      : cur.oem_part_numbers;
    const name = payload.name !== undefined && String(payload.name).trim()
      ? String(payload.name).trim().slice(0, 200)
      : cur.name;
    const unit = payload.unit !== undefined && String(payload.unit).trim()
      ? String(payload.unit).trim().slice(0, 30)
      : cur.unit;
    const unitPrice = payload.unit_price !== undefined && payload.unit_price !== '' && payload.unit_price !== null
      ? r2(Number(payload.unit_price))
      : cur.unit_price;
    const minStock = payload.min_stock !== undefined && payload.min_stock !== '' && payload.min_stock !== null
      ? r2(Number(payload.min_stock))
      : cur.min_stock;
    const rack = payload.rack !== undefined ? (String(payload.rack || '').trim().slice(0, 60) || null) : cur.rack;
    const catId = payload.category_id !== undefined ? (Number(payload.category_id) || null) : cur.category_id;

    run(
      `UPDATE stock_items
          SET part_number = ?,
              part_number_norm = ?,
              oem_part_numbers = ?,
              category_prefix = ?,
              category_id = ?,
              name = ?,
              unit = ?,
              unit_price = ?,
              min_stock = ?,
              rack = ?,
              updated_at = datetime('now')
        WHERE id = ?`,
      partNumber,
      partNumberNorm,
      oem,
      prefix,
      catId,
      name,
      unit,
      unitPrice,
      minStock,
      rack,
      id
    );

    // Mirror back to legacy master tables
    if (cur.source_table === 'store_items' && cur.source_id) {
      run(
        `UPDATE store_items
            SET part_number = COALESCE(?, part_number),
                part_numbers = COALESCE(?, part_numbers),
                name = ?,
                unit = ?,
                unit_cost = ?,
                min_stock = ?,
                rack = ?,
                category_id = COALESCE(?, category_id)
          WHERE id = ?`,
        partNumber,
        oem,
        name,
        unit,
        unitPrice,
        minStock,
        rack,
        catId,
        cur.source_id
      );
    } else if (cur.source_table === 'products' && cur.source_id) {
      run('UPDATE products SET unit_price = COALESCE(?, unit_price), reorder_level = COALESCE(?, reorder_level) WHERE id = ?',
        unitPrice, minStock, cur.source_id);
    }

    // If a Part Number was just assigned, promote any linked open MRN lines and unissued GRNs that lacked a Part Number
    if (partNumber) {
      run(
        `UPDATE mrn_lines
            SET part_number = ?,
                mapping_status = CASE WHEN mapping_status IN ('PENDING_MAPPING','LEGACY_UNMAPPED') THEN 'MAPPED' ELSE mapping_status END,
                mapped_by = COALESCE(mapped_by, ?),
                mapped_at = COALESCE(mapped_at, datetime('now'))
          WHERE stock_item_id = ?
            AND (part_number IS NULL OR TRIM(part_number) = '')
            AND mrn_id IN (SELECT id FROM mrn WHERE COALESCE(status,'') <> 'closed')`,
        partNumber,
        actor && actor.id ? actor.id : null,
        id
      );
      run(
        `UPDATE grn
            SET part_number = ?,
                mapping_status = CASE WHEN mapping_status IN ('PENDING_MAPPING','LEGACY_UNMAPPED') THEN 'MAPPED' ELSE mapping_status END
          WHERE stock_item_id = ?
            AND (part_number IS NULL OR TRIM(part_number) = '')`,
        partNumber,
        id
      );
    }

    audit({
      userId: actor && actor.id,
      entity: 'stock_item',
      entityId: id,
      action: 'assign_part_number',
      before: { part_number: cur.part_number, oem_part_numbers: cur.oem_part_numbers, category_prefix: cur.category_prefix },
      after: { part_number: partNumber, oem_part_numbers: oem, category_prefix: prefix },
    });

    return getStockItemById(id, resolveStoreId(null, actor));
  });
}

/**
 * Bulk assign Part Numbers (manual list or category-prefix auto-generation) atomically in one tx().
 */
function bulkAssignPartNumbers(items = [], actor = null) {
  if (!Array.isArray(items) || !items.length) {
    throw httpError(400, 'Provide at least one item to assign Part Numbers.');
  }
  if (items.length > 500) {
    throw httpError(400, 'Bulk assignment is limited to 500 items per batch.');
  }
  return tx(() => {
    // Pre-check intra-batch duplicate manual Part Numbers
    const seenBatch = new Map();
    const conflicts = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i] || {};
      if (!it.auto && it.part_number) {
        const chk = checkPartNumberDuplicate(it.part_number, it.stock_item_id);
        if (!chk.valid || !chk.available) {
          conflicts.push({ index: i, stock_item_id: it.stock_item_id, part_number: it.part_number, error: chk.error });
          continue;
        }
        if (seenBatch.has(chk.normalized)) {
          conflicts.push({
            index: i,
            stock_item_id: it.stock_item_id,
            part_number: chk.display,
            error: `Duplicate Part Number "${chk.display}" appears more than once in this batch.`,
          });
        } else {
          seenBatch.set(chk.normalized, it.stock_item_id);
        }
      }
    }
    if (conflicts.length) {
      throw httpError(409, conflicts[0].error, { code: 'BULK_DUPLICATE_PART_NUMBER', conflicts });
    }

    const updated = [];
    for (const it of items) {
      const res = assignPartNumber(it.stock_item_id, {
        part_number: it.auto ? undefined : it.part_number,
        auto: !!it.auto,
        oem_part_numbers: it.oem_part_numbers,
        category_prefix: it.category_prefix,
      }, actor);
      updated.push(res);
    }
    return { count: updated.length, items: updated };
  });
}

/**
 * 1-click Quick-Create Stock Item (used from Issue screen, Unmapped MRN Queue, or Stock Master).
 */
function quickCreateStockItem(payload = {}, actor = null) {
  const name = String(payload.name || payload.description || '').trim().slice(0, 200);
  if (!name) throw httpError(400, 'Item name is required');
  const unit = String(payload.unit || 'nos').trim().slice(0, 30) || 'nos';
  const unitPrice = payload.unit_price != null && payload.unit_price !== '' ? r2(Number(payload.unit_price)) : 0;
  const minStock = payload.min_stock != null && payload.min_stock !== '' ? r2(Number(payload.min_stock)) : 0;
  const rack = payload.rack ? String(payload.rack).trim().slice(0, 60) : null;
  const categoryId = payload.category_id ? Number(payload.category_id) : null;
  const oem = mergeOemTokens(payload.oem_part_numbers, payload.oem_code);

  return tx(() => {
    let catRow = null;
    if (categoryId) {
      catRow = get(`
        SELECT c.id, c.code, c.name, p.code AS parent_code, p.name AS parent_name
          FROM item_categories c
          LEFT JOIN item_categories p ON p.id = c.parent_id
         WHERE c.id = ?
      `, categoryId);
    }
    const sectionRaw = String(payload.section || '').trim().toLowerCase();
    const prefix = resolvePrefix(payload.category_prefix, {
      section: sectionRaw,
      categoryName: (catRow && (catRow.parent_name || catRow.name)) || payload.category || name,
      categoryCode: catRow ? catRow.code : '',
      parentCode: catRow ? catRow.parent_code : '',
    });
    const section = ['general', 'oil', 'filter', 'battery', 'tyre'].includes(sectionRaw)
      ? sectionRaw
      : (prefix === 'FLT' ? 'filter' : (prefix === 'LUB' ? 'oil' : (prefix === 'TYR' ? 'tyre' : (prefix === 'BAT' ? 'battery' : 'general'))));

    let partNumber;
    let partNumberNorm;
    if (payload.part_number && String(payload.part_number).trim() && !payload.auto_part_number) {
      const chk = checkPartNumberDuplicate(payload.part_number);
      if (!chk.valid) throw httpError(400, chk.error);
      if (!chk.available) throw httpError(409, chk.error, { code: 'DUPLICATE_PART_NUMBER', conflict: chk.conflict });
      partNumber = chk.display;
      partNumberNorm = chk.normalized;
    } else {
      const gen = allocateNextPartNumber(prefix);
      partNumber = gen.part_number;
      partNumberNorm = gen.part_number_norm;
    }

    // Create backing store_items row (so legacy store_item_id FKs stay valid)
    const catLabel = (catRow && (catRow.parent_name || catRow.name)) || payload.category || (CATEGORY_PREFIXES.find((p) => p.prefix === prefix)?.label || 'General Items');
    let sourceTable = 'store_items';
    let sourceId = null;

    if (section === 'oil' && payload.create_oil_product) {
      const pCode = partNumber;
      const pRes = run(
        `INSERT INTO products (code, name, unit, category, reorder_level, unit_price, active, stock_qty)
         VALUES (?, ?, ?, ?, ?, ?, 1, 0)`,
        pCode, name, unit || 'L', catLabel, minStock, unitPrice
      );
      sourceTable = 'products';
      sourceId = pRes.lastInsertRowid;
    } else {
      const siRes = run(
        `INSERT INTO store_items (name, part_number, part_numbers, category, category_id, unit, rack, min_stock, is_general, balance, item_no, unit_cost)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`,
        name, partNumber, oem, catLabel, categoryId, unit, rack, minStock, partNumber, unitPrice
      );
      sourceTable = 'store_items';
      sourceId = siRes.lastInsertRowid;
    }

    // Ensure unique stock_items.code and (section, item_key)
    let skCode = partNumber;
    if (get('SELECT 1 x FROM stock_items WHERE code = ?', skCode)) {
      skCode = `${partNumber}-${sourceId}`;
    }
    const baseKey = String(name).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() || 'item';
    let itemKey = baseKey;
    if (get('SELECT 1 x FROM stock_items WHERE section = ? AND item_key = ?', section, itemKey)) {
      itemKey = `${baseKey} #${partNumberNorm.toLowerCase()}`;
    }

    const skRes = run(
      `INSERT INTO stock_items (
         code, section, name, part_no, part_number, part_number_norm, oem_part_numbers,
         category_prefix, category_id, item_key, unit, unit_price, min_stock, rack,
         source_table, source_id, active, on_hand_qty, reserved_qty, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 0, datetime('now'))`,
      skCode, section, name, partNumber, partNumber, partNumberNorm, oem,
      prefix, categoryId, itemKey, unit, unitPrice, minStock, rack,
      sourceTable, sourceId
    );
    const stockItemId = skRes.lastInsertRowid;

    if (sourceTable === 'store_items') {
      run('UPDATE store_items SET stock_item_id = ? WHERE id = ?', stockItemId, sourceId);
    } else if (sourceTable === 'products') {
      run('UPDATE products SET stock_item_id = ? WHERE id = ?', stockItemId, sourceId);
    }

    const sId = resolveStoreId(payload.store_id, actor);
    run(
      `INSERT OR IGNORE INTO stock_item_balances (stock_item_id, store_id, on_hand_qty, reserved_qty, updated_at)
       VALUES (?, ?, 0, 0, datetime('now'))`,
      stockItemId,
      sId
    );

    if (payload.opening_qty !== undefined && payload.opening_qty !== '' && payload.opening_qty !== null) {
      const openQty = r2(Number(payload.opening_qty));
      if (Number.isFinite(openQty) && openQty >= 0) {
        const today = new Date().toISOString().slice(0, 10);
        postStockTransaction({
          stockItemId,
          storeId: sId,
          txnType: 'OPENING_BALANCE',
          qtyDelta: openQty,
          unitCost: unitPrice,
          refType: 'opening_baseline',
          refId: stockItemId,
          refNo: `OPEN-${partNumber}`,
          notes: 'Initial opening stock set on Quick-Create',
          actor,
          allowNegative: true,
          markBaselineDate: today,
        });
      }
    }

    audit({
      userId: actor && actor.id,
      entity: 'stock_item',
      entityId: stockItemId,
      action: 'quick_create',
      after: { part_number: partNumber, name, section, category_prefix: prefix, store_id: sId },
    });

    return getStockItemById(stockItemId, sId);
  });
}

/**
 * Recompute MRN line reservation & update per-store + total reserved_qty on stock_items.
 */
function syncReservationForMrnLine(mrnLineId, explicitStoreId = null) {
  const lineId = Number(mrnLineId);
  if (!lineId) return null;
  const line = get(`
    SELECT ml.*, m.approval_status, m.status AS mrn_status, m.from_store_location_id, m.workshop_id
      FROM mrn_lines ml
      JOIN mrn m ON m.id = ml.mrn_id
     WHERE ml.id = ?
  `, lineId);
  if (!line) return null;

  const prevReserved = r2(line.reserved_qty || 0);
  const storeId = resolveStoreId(explicitStoreId || line.source_store_location_id || line.from_store_location_id);

  const isStoreRoute = !line.supply_route || ['main_store', 'local_store', 'workshop_store', 'store_stock'].includes(String(line.supply_route).toLowerCase());
  const isApprovedOpen = line.approval_status === 'approved'
    && !['closed', 'cancelled', 'void'].includes(String(line.mrn_status || '').toLowerCase())
    && !line.is_cancelled;

  let nextReserved = 0;
  if (line.mapping_status === 'MAPPED' && line.stock_item_id && isApprovedOpen && isStoreRoute) {
    const reqQty = Number(line.qty_approved != null && line.qty_approved > 0 ? line.qty_approved : line.qty) || 0;
    const issuedQty = Number(line.qty_issued) || 0;
    nextReserved = Math.max(0, r2(reqQty - issuedQty));
  }

  if (Math.abs(nextReserved - prevReserved) > 0.0001) {
    run('UPDATE mrn_lines SET reserved_qty = ? WHERE id = ?', nextReserved, lineId);
  }

  if (line.stock_item_id) {
    recomputeReservedForStockItem(line.stock_item_id, storeId);
  }
  return { mrn_line_id: lineId, reserved_qty: nextReserved };
}

function recomputeReservedForStockItem(stockItemId, fallbackStoreId = null) {
  const id = Number(stockItemId);
  if (!id) return;
  const defStore = resolveStoreId(fallbackStoreId);

  // Sum active reservations per store from mrn_lines
  const rows = all(`
    SELECT COALESCE(ml.source_store_location_id, m.from_store_location_id, ?) AS sid,
           ROUND(COALESCE(SUM(ml.reserved_qty), 0), 2) AS res_qty
      FROM mrn_lines ml
      JOIN mrn m ON m.id = ml.mrn_id
     WHERE ml.stock_item_id = ?
       AND ml.mapping_status = 'MAPPED'
       AND COALESCE(ml.is_cancelled, 0) = 0
       AND COALESCE(m.status, '') NOT IN ('closed','cancelled','void')
       AND ml.reserved_qty > 0
     GROUP BY sid
  `, defStore, id);

  // Zero out existing per-store reserved_qty then apply live sums
  run("UPDATE stock_item_balances SET reserved_qty = 0, updated_at = datetime('now') WHERE stock_item_id = ?", id);
  for (const r of rows) {
    const sId = resolveStoreId(r.sid);
    run(
      `INSERT INTO stock_item_balances (stock_item_id, store_id, on_hand_qty, reserved_qty, updated_at)
       VALUES (?, ?, 0, ?, datetime('now'))
       ON CONFLICT(stock_item_id, store_id) DO UPDATE SET
         reserved_qty = excluded.reserved_qty,
         updated_at = datetime('now')`,
      id,
      sId,
      r2(r.res_qty)
    );
  }
  recomputeStockItemTotals(id);
}

function syncReservationsForMrn(mrnId) {
  const lines = all('SELECT id FROM mrn_lines WHERE mrn_id = ?', Number(mrnId));
  for (const l of lines) syncReservationForMrnLine(l.id);
}

/**
 * 1-Click Map an unmapped MRN line (and linked unissued GRNs) to a stock item, or mark NON_STOCK.
 */
function mapMrnLineToStock(mrnLineId, payload = {}, actor = null) {
  const lineId = Number(mrnLineId);
  if (!lineId) throw httpError(400, 'Invalid mrn_line_id');

  return tx(() => {
    const line = get('SELECT * FROM mrn_lines WHERE id = ?', lineId);
    if (!line) throw httpError(404, `MRN line #${lineId} not found`);

    const prevStockItemId = line.stock_item_id;
    const mode = String(payload.mapping_status || '').toUpperCase();

    if (mode === 'NON_STOCK') {
      const reason = String(payload.non_stock_reason || payload.reason || '').trim().slice(0, 250);
      if (!reason) throw httpError(400, 'Provide a reason when marking a line as Direct / Non-Stock.');

      run(
        `UPDATE mrn_lines
            SET stock_item_id = NULL,
                part_number = NULL,
                mapping_status = 'NON_STOCK',
                non_stock_reason = ?,
                reserved_qty = 0,
                mapped_by = ?,
                mapped_at = datetime('now')
          WHERE id = ?`,
        reason,
        actor && actor.id ? actor.id : null,
        lineId
      );

      // Propagate NON_STOCK to any unissued GRNs linked to this MRN line
      run(
        `UPDATE grn
            SET stock_item_id = NULL,
                part_number = NULL,
                mapping_status = 'NON_STOCK'
          WHERE mrn_line_id = ?`,
        lineId
      );

      if (prevStockItemId) recomputeReservedForStockItem(prevStockItemId);

      audit({
        userId: actor && actor.id,
        entity: 'mrn_lines',
        entityId: lineId,
        action: 'mark_non_stock',
        after: { mapping_status: 'NON_STOCK', non_stock_reason: reason },
      });

      return get('SELECT * FROM mrn_lines WHERE id = ?', lineId);
    }

    const stockItemId = Number(payload.stock_item_id);
    if (!stockItemId) throw httpError(400, 'Select a Stock Item to map this MRN line.');
    const item = get('SELECT * FROM stock_items WHERE id = ?', stockItemId);
    if (!item) throw httpError(404, `Stock item #${stockItemId} not found.`);
    if (!item.part_number || !item.part_number_norm) {
      throw httpError(
        409,
        `Stock item "${item.name}" does not have a Part Number assigned yet. Assign a Part Number first.`,
        { code: 'PART_NUMBER_REQUIRED', stock_item_id: item.id }
      );
    }

    const storeItemId = item.source_table === 'store_items' ? item.source_id : line.store_item_id;
    const bal = getBalance(item.id, resolveStoreId(line.source_store_location_id, actor));

    run(
      `UPDATE mrn_lines
          SET stock_item_id = ?,
              store_item_id = COALESCE(?, store_item_id),
              part_number = ?,
              mapping_status = 'MAPPED',
              non_stock_reason = NULL,
              available_qty_at_request = COALESCE(available_qty_at_request, ?),
              mapped_by = ?,
              mapped_at = datetime('now')
        WHERE id = ?`,
      item.id,
      storeItemId,
      item.part_number,
      bal.available_qty,
      actor && actor.id ? actor.id : null,
      lineId
    );

    // Propagate mapping to linked GRN receipts for this MRN line
    run(
      `UPDATE grn
          SET stock_item_id = ?,
              store_item_id = COALESCE(?, store_item_id),
              part_number = ?,
              mapping_status = 'MAPPED'
        WHERE mrn_line_id = ?`,
      item.id,
      storeItemId,
      item.part_number,
      lineId
    );

    // If any linked GRN was received ON/AFTER this item's Opening Baseline while the line was
    // still PENDING_MAPPING, post its missing GRN_IN ledger entry now so stock stays balanced.
    if (item.baseline_at) {
      const unpostedGrns = all(
        `SELECT g.* FROM grn g
          WHERE g.mrn_line_id = ?
            AND COALESCE(g.qty, 0) > 0
            AND COALESCE(g.delivery_date, date(g.created_at)) >= ?
            AND NOT EXISTS (
              SELECT 1 FROM stock_transactions st
               WHERE st.ref_type = 'grn' AND st.ref_id = g.id AND st.txn_type = 'GRN_IN'
            )`,
        lineId,
        String(item.baseline_at).slice(0, 10)
      );
      for (const g of unpostedGrns) {
        postStockTransaction({
          stockItemId: item.id,
          storeId: g.physical_store_id || resolveStoreId(null, actor),
          txnType: 'GRN_IN',
          qtyDelta: Number(g.qty),
          unitCost: g.unit_price != null ? Number(g.unit_price) : item.unit_price,
          refType: 'grn',
          refId: g.id,
          refNo: g.grn_no || `GRN-${g.id}`,
          notes: `Retroactive GRN_IN posted when MRN line #${lineId} mapped to ${item.part_number}`,
          actor,
        });
      }
    }

    if (prevStockItemId && prevStockItemId !== item.id) {
      recomputeReservedForStockItem(prevStockItemId);
    }
    syncReservationForMrnLine(lineId);

    audit({
      userId: actor && actor.id,
      entity: 'mrn_lines',
      entityId: lineId,
      action: 'map_stock_part_number',
      after: { stock_item_id: item.id, part_number: item.part_number, mapping_status: 'MAPPED' },
    });

    return {
      line: get('SELECT * FROM mrn_lines WHERE id = ?', lineId),
      stock_item: getStockItemById(item.id, resolveStoreId(null, actor)),
    };
  });
}

/**
 * Post Opening Stock Baseline / Physical Audit batch atomically.
 * Sets each item's On-Hand balance to the verified physical count, writes immutable OPENING_BALANCE
 * entries in stock_transactions, stamps baseline_at, and activates strict negative-stock prevention.
 */
function postOpeningBaseline({ items = [], store_id = null, baseline_date = null, notes = null } = {}, actor = null) {
  if (!Array.isArray(items) || !items.length) {
    throw httpError(400, 'Provide at least one stock item for Opening Stock Baseline.');
  }
  const sId = resolveStoreId(store_id, actor);
  const bDate = /^\d{4}-\d{2}-\d{2}$/.test(String(baseline_date || ''))
    ? String(baseline_date)
    : new Date().toISOString().slice(0, 10);

  return tx(() => {
    const missingPn = [];
    for (const row of items) {
      const sk = get('SELECT id, name, part_number FROM stock_items WHERE id = ?', Number(row.stock_item_id));
      if (!sk) throw httpError(404, `Stock item #${row.stock_item_id} not found`);
      if (!sk.part_number) missingPn.push(sk.name);
      const qty = Number(row.counted_qty);
      if (!Number.isFinite(qty) || qty < 0) {
        throw httpError(400, `Counted quantity for "${sk.name}" must be 0 or greater.`);
      }
    }
    if (missingPn.length) {
      throw httpError(
        409,
        `Assign unique Part Numbers before recording Opening Stock Baseline for: ${missingPn.slice(0, 5).join(', ')}${missingPn.length > 5 ? ` (+${missingPn.length - 5} more)` : ''}.`,
        { code: 'PART_NUMBER_REQUIRED', missing_items: missingPn }
      );
    }

    const posted = [];
    for (const row of items) {
      const id = Number(row.stock_item_id);
      const countedQty = r2(Number(row.counted_qty));
      const curBal = getBalance(id, sId).on_hand_qty;
      const delta = r2(countedQty - curBal);
      const result = postStockTransaction({
        stockItemId: id,
        storeId: sId,
        txnType: 'OPENING_BALANCE',
        qtyDelta: delta,
        unitCost: row.unit_cost != null && row.unit_cost !== '' ? Number(row.unit_cost) : null,
        refType: 'opening_baseline',
        refId: id,
        refNo: `OPEN-${bDate}`,
        notes: [notes, row.notes, `Physical Opening Stock Baseline (${bDate}): counted ${countedQty}, previous book ${curBal}`]
          .filter(Boolean)
          .join(' · '),
        actor,
        allowNegative: true,
        markBaselineDate: bDate,
      });
      posted.push({
        stock_item_id: id,
        part_number: result.transaction.part_number,
        previous_qty: curBal,
        counted_qty: countedQty,
        delta,
        txn_no: result.transaction.txn_no,
      });
    }

    audit({
      userId: actor && actor.id,
      entity: 'opening_baseline',
      entityId: sId,
      action: 'post_opening_baseline',
      after: { store_id: sId, baseline_date: bDate, items_count: posted.length },
    });

    return { store_id: sId, baseline_date: bDate, count: posted.length, items: posted };
  });
}

/**
 * Unified Stock Master Search (used by #/stores?tab=stock, MRN stock selector, Issue picker, Unmapped Queue).
 */
function searchStockMaster({
  q = '',
  section = '',
  category_prefix = '',
  missing_part_no = false,
  assigned_only = false,
  has_stock = false,
  store_id = null,
  limit = 100,
  offset = 0,
} = {}) {
  const lim = Math.min(Math.max(Number(limit) || 100, 1), 1000);
  const off = Math.max(Number(offset) || 0, 0);
  const sId = store_id && store_id !== 'all' ? Number(store_id) : null;

  const where = ['sk.active = 1'];
  const params = [];

  if (section && section !== 'all') {
    where.push('sk.section = ?');
    params.push(String(section).toLowerCase());
  }
  if (category_prefix && category_prefix !== 'all') {
    where.push('sk.category_prefix = ?');
    params.push(String(category_prefix).toUpperCase());
  }
  if (missing_part_no === true || missing_part_no === '1' || missing_part_no === 'true') {
    where.push("(sk.part_number IS NULL OR TRIM(sk.part_number) = '')");
  }
  if (assigned_only === true || assigned_only === '1' || assigned_only === 'true') {
    where.push("(sk.part_number IS NOT NULL AND TRIM(sk.part_number) <> '')");
  }

  const term = String(q || '').trim();
  const termNorm = normalizePartNumber(term);
  if (term) {
    const like = `%${term}%`;
    const normLike = `%${termNorm || term.toUpperCase()}%`;
    where.push(`(
      sk.part_number_norm LIKE ?
      OR UPPER(COALESCE(sk.part_number,'')) LIKE ?
      OR UPPER(COALESCE(sk.oem_part_numbers,'')) LIKE ?
      OR UPPER(COALESCE(sk.part_no,'')) LIKE ?
      OR UPPER(sk.name) LIKE ?
      OR UPPER(sk.code) LIKE ?
      OR UPPER(COALESCE(ic.name,'')) LIKE ?
      OR UPPER(COALESCE(p.name,'')) LIKE ?
    )`);
    params.push(normLike, like.toUpperCase(), like.toUpperCase(), like.toUpperCase(), like.toUpperCase(), like.toUpperCase(), like.toUpperCase(), like.toUpperCase());
  }

  const balJoin = sId
    ? `LEFT JOIN stock_item_balances sb ON sb.stock_item_id = sk.id AND sb.store_id = ${sId}`
    : `LEFT JOIN (
         SELECT stock_item_id,
                ROUND(COALESCE(SUM(on_hand_qty), 0), 2) AS on_hand_qty,
                ROUND(COALESCE(SUM(reserved_qty), 0), 2) AS reserved_qty,
                MAX(baseline_date) AS baseline_date
           FROM stock_item_balances
          GROUP BY stock_item_id
       ) sb ON sb.stock_item_id = sk.id`;

  if (has_stock === true || has_stock === '1' || has_stock === 'true') {
    where.push('COALESCE(sb.on_hand_qty, sk.on_hand_qty, 0) > 0');
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const orderSql = termNorm
    ? `ORDER BY
         CASE
           WHEN sk.part_number_norm = ? THEN 0
           WHEN sk.part_number_norm LIKE ? THEN 1
           WHEN UPPER(COALESCE(sk.oem_part_numbers,'')) LIKE ? THEN 2
           WHEN UPPER(sk.name) LIKE ? THEN 3
           ELSE 4
         END,
         CASE WHEN sk.part_number IS NOT NULL THEN 0 ELSE 1 END,
         COALESCE(sb.on_hand_qty, sk.on_hand_qty, 0) DESC,
         sk.name COLLATE NOCASE ASC`
    : `ORDER BY
         CASE WHEN sk.part_number IS NOT NULL THEN 0 ELSE 1 END,
         COALESCE(sb.on_hand_qty, sk.on_hand_qty, 0) DESC,
         sk.name COLLATE NOCASE ASC`;

  const orderParams = termNorm ? [termNorm, `${termNorm}%`, `%${termNorm}%`, `${term.toUpperCase()}%`] : [];

  const rows = all(`
    SELECT sk.id,
           sk.id AS stock_item_id,
           CASE WHEN sk.source_table = 'store_items' THEN sk.source_id ELSE NULL END AS store_item_id,
           CASE WHEN sk.source_table = 'products' THEN sk.source_id ELSE NULL END AS product_id,
           sk.code,
           sk.section,
           sk.name,
           sk.part_number,
           sk.part_number_norm,
           sk.oem_part_numbers,
           sk.part_no AS legacy_part_no,
           sk.category_prefix,
           sk.category_id,
           COALESCE(p.name, ic.name, sk.section) AS category_name,
           ic.name AS sub_category_name,
           sk.unit,
           sk.unit_price,
           sk.min_stock,
           sk.rack,
           sk.source_table,
           sk.source_id,
           COALESCE(sb.baseline_date, sk.baseline_at) AS baseline_at,
           ROUND(COALESCE(sb.on_hand_qty, sk.on_hand_qty, 0), 2) AS on_hand_qty,
           ROUND(COALESCE(sb.reserved_qty, sk.reserved_qty, 0), 2) AS reserved_qty,
           ROUND(MAX(0, COALESCE(sb.on_hand_qty, sk.on_hand_qty, 0) - COALESCE(sb.reserved_qty, sk.reserved_qty, 0)), 2) AS available_qty
      FROM stock_items sk
      ${balJoin}
      LEFT JOIN item_categories ic ON ic.id = sk.category_id
      LEFT JOIN item_categories p ON p.id = ic.parent_id
      ${whereSql}
      ${orderSql}
     LIMIT ? OFFSET ?
  `, ...params, ...orderParams, lim, off);

  const counts = get(`
    SELECT COUNT(*) AS total,
           SUM(CASE WHEN sk.part_number IS NOT NULL AND TRIM(sk.part_number) <> '' THEN 1 ELSE 0 END) AS assigned,
           SUM(CASE WHEN sk.part_number IS NULL OR TRIM(sk.part_number) = '' THEN 1 ELSE 0 END) AS unassigned,
           SUM(CASE WHEN COALESCE(sb.baseline_date, sk.baseline_at) IS NOT NULL THEN 1 ELSE 0 END) AS baselined
      FROM stock_items sk
      ${balJoin}
      LEFT JOIN item_categories ic ON ic.id = sk.category_id
      LEFT JOIN item_categories p ON p.id = ic.parent_id
      ${whereSql}
  `, ...params);

  return {
    items: rows,
    counts: {
      total: Number(counts?.total || 0),
      assigned: Number(counts?.assigned || 0),
      unassigned: Number(counts?.unassigned || 0),
      baselined: Number(counts?.baselined || 0),
    },
    prefixes: CATEGORY_PREFIXES,
  };
}

/**
 * Bin Card / Movement History Drawer payload for a single stock_item_id.
 */
function getBinCard(stockItemId, { store_id = null, limit = 100, offset = 0 } = {}) {
  const id = Number(stockItemId);
  if (!id) throw httpError(400, 'Invalid stock_item_id');
  const sId = store_id && store_id !== 'all' ? Number(store_id) : null;
  const item = getStockItemById(id, sId);
  if (!item) throw httpError(404, `Stock item #${id} not found`);

  const storeBalances = all(`
    SELECT sb.store_id,
           COALESCE(sl.name, 'Store #' || sb.store_id) AS store_name,
           sl.code AS store_code,
           ROUND(sb.on_hand_qty, 2) AS on_hand_qty,
           ROUND(sb.reserved_qty, 2) AS reserved_qty,
           ROUND(MAX(0, sb.on_hand_qty - sb.reserved_qty), 2) AS available_qty,
           sb.baseline_date,
           sb.updated_at
      FROM stock_item_balances sb
      LEFT JOIN store_locations sl ON sl.id = sb.store_id
     WHERE sb.stock_item_id = ?
     ORDER BY sb.store_id
  `, id);

  const activeReservations = all(`
    SELECT ml.id AS mrn_line_id,
           ml.mrn_id,
           m.mrn_no,
           m.req_date,
           m.requested_by,
           ml.qty,
           ml.qty_approved,
           ml.qty_issued,
           ml.reserved_qty,
           j.job_no,
           a.code AS asset_code,
           COALESCE(sl.name, '') AS store_name
      FROM mrn_lines ml
      JOIN mrn m ON m.id = ml.mrn_id
      LEFT JOIN job_cards j ON j.id = m.job_id
      LEFT JOIN assets a ON a.id = m.asset_id
      LEFT JOIN store_locations sl ON sl.id = COALESCE(ml.source_store_location_id, m.from_store_location_id)
     WHERE ml.stock_item_id = ?
       AND ml.mapping_status = 'MAPPED'
       AND ml.reserved_qty > 0
       AND COALESCE(ml.is_cancelled, 0) = 0
       AND COALESCE(m.status, '') NOT IN ('closed','cancelled','void')
     ORDER BY m.req_date DESC, ml.id DESC
  `, id);

  const lim = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const off = Math.max(Number(offset) || 0, 0);
  const txWhere = sId ? 'WHERE st.stock_item_id = ? AND st.store_id = ?' : 'WHERE st.stock_item_id = ?';
  const txParams = sId ? [id, sId] : [id];

  const transactions = all(`
    SELECT st.*,
           COALESCE(sl.name, 'Store #' || st.store_id) AS store_name,
           j.job_no,
           a.code AS asset_code
      FROM stock_transactions st
      LEFT JOIN store_locations sl ON sl.id = st.store_id
      LEFT JOIN job_cards j ON j.id = st.job_id
      LEFT JOIN assets a ON a.id = st.asset_id
      ${txWhere}
     ORDER BY st.id DESC
     LIMIT ? OFFSET ?
  `, ...txParams, lim, off);

  const txTotal = get(`SELECT COUNT(*) n FROM stock_transactions st ${txWhere}`, ...txParams).n;

  return {
    item,
    store_balances: storeBalances,
    active_reservations: activeReservations,
    transactions,
    total_transactions: txTotal,
  };
}

/**
 * Unmapped MRN Queue: lists open/approved/awaiting-issue MRN lines flagged PENDING_MAPPING
 * (and optionally active awaiting-issue LEGACY_UNMAPPED lines).
 */
function getUnmappedMrnQueue({ include_legacy_awaiting = true, limit = 200 } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 200, 1), 500);
  const statusFilter = include_legacy_awaiting
    ? `(ml.mapping_status = 'PENDING_MAPPING'
        OR (ml.mapping_status = 'LEGACY_UNMAPPED'
            AND COALESCE(m.requested_by,'') <> ''
            AND (COALESCE(ml.qty_received,0) > COALESCE(ml.qty_issued,0) OR m.approval_status = 'approved')
            AND COALESCE(m.status,'') NOT IN ('closed','cancelled','void')))`
    : `ml.mapping_status = 'PENDING_MAPPING'`;

  const rows = all(`
    SELECT ml.id AS mrn_line_id,
           ml.mrn_id,
           m.mrn_no,
           m.req_date,
           m.requested_by,
           m.approval_status,
           m.status AS mrn_status,
           m.job_id,
           j.job_no,
           m.asset_id,
           a.code AS asset_code,
           ml.description,
           ml.qty,
           ml.qty_approved,
           ml.qty_received,
           ml.qty_issued,
           ml.unit,
           ml.category,
           ml.category_id,
           ml.supply_route,
           ml.mapping_status,
           ml.stock_item_id,
           ml.part_number,
           (SELECT COUNT(*) FROM line_evidence_photos p WHERE p.entity_type = 'mrn_line' AND p.entity_id = ml.id) AS photo_count,
           (SELECT g.id FROM grn g WHERE g.mrn_line_id = ml.id ORDER BY g.id DESC LIMIT 1) AS latest_grn_id,
           (SELECT g.unit_price FROM grn g WHERE g.mrn_line_id = ml.id ORDER BY g.id DESC LIMIT 1) AS latest_unit_price
      FROM mrn_lines ml
      JOIN mrn m ON m.id = ml.mrn_id
      LEFT JOIN job_cards j ON j.id = m.job_id
      LEFT JOIN assets a ON a.id = m.asset_id
     WHERE COALESCE(ml.is_cancelled, 0) = 0
       AND COALESCE(m.status, '') NOT IN ('closed','cancelled','void')
       AND ${statusFilter}
     ORDER BY
       CASE WHEN ml.mapping_status = 'PENDING_MAPPING' THEN 0 ELSE 1 END,
       CASE WHEN COALESCE(ml.qty_received,0) > COALESCE(ml.qty_issued,0) THEN 0 ELSE 1 END,
       m.req_date DESC,
       ml.id DESC
     LIMIT ?
  `, lim);

  const counts = get(`
    SELECT SUM(CASE WHEN ml.mapping_status = 'PENDING_MAPPING' THEN 1 ELSE 0 END) AS pending_mapping,
           SUM(CASE WHEN ml.mapping_status = 'LEGACY_UNMAPPED'
                         AND COALESCE(m.requested_by,'') <> ''
                         AND COALESCE(ml.qty_received,0) > COALESCE(ml.qty_issued,0) THEN 1 ELSE 0 END) AS legacy_awaiting_issue
      FROM mrn_lines ml
      JOIN mrn m ON m.id = ml.mrn_id
     WHERE COALESCE(ml.is_cancelled, 0) = 0
       AND COALESCE(m.status, '') NOT IN ('closed','cancelled','void')
  `);

  return {
    items: rows,
    counts: {
      pending_mapping: Number(counts?.pending_mapping || 0),
      legacy_awaiting_issue: Number(counts?.legacy_awaiting_issue || 0),
      total_actionable: Number(counts?.pending_mapping || 0) + Number(counts?.legacy_awaiting_issue || 0),
    },
  };
}

module.exports = {
  CATEGORY_PREFIXES,
  VALID_PREFIX_SET,
  normalizePartNumber,
  cleanPartNumberDisplay,
  prefixForCategory,
  mergeOemTokens,
  defaultStoreId,
  resolveStoreId,
  resolvePrefix,
  peekNextPartNumber,
  allocateNextPartNumber,
  checkPartNumberDuplicate,
  getStockItemById,
  getBalance,
  recomputeStockItemTotals,
  isNegativeStockBlocked,
  postStockTransaction,
  assignPartNumber,
  bulkAssignPartNumbers,
  quickCreateStockItem,
  syncReservationForMrnLine,
  recomputeReservedForStockItem,
  syncReservationsForMrn,
  mapMrnLineToStock,
  postOpeningBaseline,
  searchStockMaster,
  getBinCard,
  getUnmappedMrnQueue,
};
