'use strict';

/**
 * Canonical Item Master Service (PostgreSQL 16+ — Phase 1A).
 *
 * Single CRUD, alias management, and deterministic integer-ID resolution layer
 * backed by `core.stock_items` + `core.item_aliases`. Retires ambiguous string
 * `identity()` / `item_key` accounting: when more than one active item matches
 * a non-unique attribute (such as legacy_name or oem_part_number), callers
 * receive `{ item: null, ambiguous: true, candidates }` instead of a silent merge.
 */

const VALID_ITEM_TYPES = Object.freeze(['part', 'general', 'oil', 'filter', 'tyre', 'battery', 'tool']);
const VALID_ALIAS_TYPES = Object.freeze([
  'part_number',
  'oem_part_number',
  'legacy_name',
  'legacy_item_key',
  'barcode',
  'legacy_store_item_id',
  'legacy_product_id',
  'legacy_tool_id',
]);
const UNIQUE_ALIAS_TYPES = new Set([
  'part_number',
  'barcode',
  'legacy_store_item_id',
  'legacy_product_id',
  'legacy_tool_id',
]);

const PREFIX_BY_ITEM_TYPE = Object.freeze({
  part: 'PRT',
  general: 'GEN',
  oil: 'OIL',
  filter: 'FLT',
  tyre: 'TYR',
  battery: 'BAT',
  tool: 'TOL',
});

const SECTION_BY_ITEM_TYPE = Object.freeze({
  part: 'general',
  general: 'general',
  oil: 'oil',
  filter: 'filter',
  tyre: 'tyre',
  battery: 'battery',
  tool: 'tool',
});

function httpError(status, message, data = null) {
  const err = new Error(message);
  err.status = status;
  if (data != null) err.data = data;
  return err;
}

function clean(value) {
  if (value == null) return null;
  const s = String(value).trim();
  return s.length ? s : null;
}

function posInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function nonNegNum(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw httpError(400, 'Numeric value must be non-negative');
  return n;
}

function normalizePartNumber(raw) {
  const s = clean(raw);
  if (!s) return '';
  return s.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function normalizeAlias(aliasType, raw) {
  const s = clean(raw);
  if (!s) return '';
  if (aliasType === 'legacy_store_item_id' || aliasType === 'legacy_product_id' || aliasType === 'legacy_tool_id') {
    const id = posInt(s);
    return id ? String(id) : '';
  }
  if (aliasType === 'legacy_name') {
    return s.toLowerCase().replace(/\s+/g, ' ');
  }
  return s.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function inferItemType({ itemType, section, isGeneral } = {}) {
  const explicit = clean(itemType);
  if (explicit) {
    const low = explicit.toLowerCase();
    if (!VALID_ITEM_TYPES.includes(low)) {
      throw httpError(400, `Invalid item_type "${explicit}". Allowed: ${VALID_ITEM_TYPES.join(', ')}`);
    }
    return low;
  }
  const sec = (clean(section) || '').toLowerCase();
  if (sec === 'oil' || sec === 'lubricants' || sec.includes('lubric')) return 'oil';
  if (sec === 'filter' || sec === 'filters' || sec.includes('filter')) return 'filter';
  if (sec === 'tyre' || sec === 'tyres' || /tyre|tire/.test(sec)) return 'tyre';
  if (sec === 'battery' || sec === 'batteries' || sec.includes('batter')) return 'battery';
  if (sec === 'tool' || sec === 'tools') return 'tool';
  if (sec === 'part' || sec === 'parts') return 'part';
  if (isGeneral === false) return 'part';
  return 'general';
}

function sectionForItemType(itemType) {
  return SECTION_BY_ITEM_TYPE[itemType] || 'general';
}

function formatItemRow(row) {
  if (!row) return null;
  return {
    ...row,
    id: Number(row.id),
    stock_item_id: Number(row.id),
    category_id: row.category_id != null ? Number(row.category_id) : null,
    source_id: row.source_id != null ? Number(row.source_id) : null,
    updated_by: row.updated_by != null ? Number(row.updated_by) : null,
    unit_price: row.unit_price != null ? Number(row.unit_price) : null,
    default_wac_unit_cost: Number(row.default_wac_unit_cost || 0),
    on_hand_qty: Number(row.on_hand_qty || 0),
    reserved_qty: Number(row.reserved_qty || 0),
    min_stock: Number(row.min_stock || 0),
    reorder_point: Number(row.reorder_point || 0),
    active: Boolean(row.active),
  };
}

async function execGet(db, sql, params = []) {
  return db.get(sql, params);
}

async function execAll(db, sql, params = []) {
  return db.all(sql, params);
}

async function execRun(db, sql, params = [], opts = undefined) {
  return opts ? db.run(sql, params, opts) : db.run(sql, params);
}

async function nextPartNumber(tx, prefixRaw = 'GEN') {
  const prefix = (clean(prefixRaw) || 'GEN').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || 'GEN';
  const rows = await execAll(
    tx,
    `SELECT part_number FROM core.stock_items WHERE part_number ILIKE ?`,
    [`${prefix}-%`]
  );
  let maxSeq = 0;
  const re = new RegExp(`^${prefix}-(\\d+)$`, 'i');
  for (const r of rows || []) {
    const m = re.exec(String(r.part_number || '').trim());
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
    }
  }
  return `${prefix}-${String(maxSeq + 1).padStart(4, '0')}`;
}

async function getById(db, stockItemId, { includeAliases = false, includeBalances = false } = {}) {
  const id = posInt(stockItemId);
  if (!id) return null;
  const row = await execGet(
    db,
    `SELECT si.*, ic.name AS category_name
       FROM core.stock_items si
       LEFT JOIN core.item_categories ic ON ic.id = si.category_id
      WHERE si.id = ?`,
    [id]
  );
  if (!row) return null;
  const item = formatItemRow(row);
  if (includeAliases) {
    const aliases = await execAll(
      db,
      `SELECT id, stock_item_id, alias_type, alias_value, alias_norm, source_table, source_id, is_primary, created_by, created_at
         FROM core.item_aliases
        WHERE stock_item_id = ?
        ORDER BY is_primary DESC, alias_type ASC, id ASC`,
      [id]
    );
    item.aliases = aliases.map((a) => ({
      ...a,
      id: Number(a.id),
      stock_item_id: Number(a.stock_item_id),
      source_id: a.source_id != null ? Number(a.source_id) : null,
      created_by: a.created_by != null ? Number(a.created_by) : null,
      is_primary: Boolean(a.is_primary),
    }));
  }
  if (includeBalances) {
    const balances = await execAll(
      db,
      `SELECT sb.stock_item_id, sb.store_id, sb.store_id AS store_location_id,
              sl.code AS store_code, sl.name AS store_name, sl.store_type, sl.workshop_id,
              sb.on_hand_qty::double precision AS on_hand_qty,
              sb.reserved_qty::double precision AS reserved_qty,
              sb.wac_unit_cost::double precision AS wac_unit_cost,
              sb.inventory_value_cents::bigint AS inventory_value_cents,
              sb.min_stock::double precision AS min_stock,
              sb.reorder_point::double precision AS reorder_point,
              sb.baseline_date, sb.last_txn_id, sb.updated_at
         FROM core.stock_item_balances sb
         JOIN core.store_locations sl ON sl.id = sb.store_id
        WHERE sb.stock_item_id = ?
        ORDER BY sl.id ASC`,
      [id]
    );
    item.balances = balances.map((b) => ({
      ...b,
      stock_item_id: Number(b.stock_item_id),
      store_id: Number(b.store_id),
      store_location_id: Number(b.store_location_id),
      workshop_id: b.workshop_id != null ? Number(b.workshop_id) : null,
      on_hand_qty: Number(b.on_hand_qty || 0),
      reserved_qty: Number(b.reserved_qty || 0),
      wac_unit_cost: Number(b.wac_unit_cost || 0),
      inventory_value_cents: Number(b.inventory_value_cents || 0),
      min_stock: Number(b.min_stock || 0),
      reorder_point: Number(b.reorder_point || 0),
      last_txn_id: b.last_txn_id != null ? Number(b.last_txn_id) : null,
    }));
  }
  return item;
}

async function upsertAliasInternal(tx, stockItemId, { aliasType, aliasValue, sourceTable = null, sourceId = null, isPrimary = false }, actor = null) {
  if (!VALID_ALIAS_TYPES.includes(aliasType)) {
    throw httpError(400, `Invalid alias_type "${aliasType}"`);
  }
  const value = clean(aliasValue);
  const norm = normalizeAlias(aliasType, value);
  if (!value || !norm) {
    throw httpError(400, `Alias value for "${aliasType}" is empty or invalid`);
  }

  if (UNIQUE_ALIAS_TYPES.has(aliasType)) {
    const clash = await execGet(
      tx,
      `SELECT id, stock_item_id, alias_value
         FROM core.item_aliases
        WHERE alias_type = ? AND alias_norm = ? AND stock_item_id <> ?
        LIMIT 1`,
      [aliasType, norm, stockItemId]
    );
    if (clash) {
      throw httpError(
        409,
        `${aliasType} "${value}" is already assigned to stock_item_id #${clash.stock_item_id}`,
        { alias_type: aliasType, alias_value: value, conflict_stock_item_id: Number(clash.stock_item_id) }
      );
    }
  }

  const existing = await execGet(
    tx,
    `SELECT * FROM core.item_aliases WHERE stock_item_id = ? AND alias_type = ? AND alias_norm = ? LIMIT 1`,
    [stockItemId, aliasType, norm]
  );
  if (existing) {
    if (isPrimary && !existing.is_primary) {
      await execRun(tx, `UPDATE core.item_aliases SET is_primary = TRUE WHERE id = ?`, [existing.id]);
      existing.is_primary = true;
    }
    return { ...existing, id: Number(existing.id), stock_item_id: Number(existing.stock_item_id) };
  }

  const createdBy = posInt(actor && (actor.id || actor.userId));
  const inserted = await execGet(
    tx,
    `INSERT INTO core.item_aliases
       (stock_item_id, alias_type, alias_value, alias_norm, source_table, source_id, is_primary, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING *`,
    [stockItemId, aliasType, value, norm, clean(sourceTable), posInt(sourceId), Boolean(isPrimary), createdBy]
  );
  return {
    ...inserted,
    id: Number(inserted.id),
    stock_item_id: Number(inserted.stock_item_id),
    source_id: inserted.source_id != null ? Number(inserted.source_id) : null,
  };
}

async function addAlias(tx, stockItemId, aliasInput, actor = null) {
  const id = posInt(stockItemId);
  if (!id) throw httpError(400, 'Valid stock_item_id is required');
  const exists = await execGet(tx, `SELECT id FROM core.stock_items WHERE id = ?`, [id]);
  if (!exists) throw httpError(404, `Stock item #${id} not found`);
  return upsertAliasInternal(tx, id, aliasInput, actor);
}

async function removeAlias(tx, aliasId) {
  const id = posInt(aliasId);
  if (!id) throw httpError(400, 'Valid alias_id is required');
  const deleted = await execGet(tx, `DELETE FROM core.item_aliases WHERE id = ? RETURNING id, stock_item_id, alias_type, alias_value`, [id]);
  if (!deleted) throw httpError(404, `Alias #${id} not found`);
  return { ...deleted, id: Number(deleted.id), stock_item_id: Number(deleted.stock_item_id) };
}

/**
 * Deterministic item resolution. Strict priority:
 *   1. stockItemId (PK)
 *   2. storeItemId / productId / toolId (exact legacy ID alias -> source_table/source_id)
 *   3. barcode (unique alias)
 *   4. partNumber (unique part_number_norm -> part_number/oem_part_number aliases)
 *   5. name (exact lower(trim(name)) + legacy_name alias; returns ambiguous: true if >1 match)
 */
async function resolveItem(db, query = {}) {
  const activeOnly = query.activeOnly !== false;
  const activeFilter = activeOnly ? ' AND si.active IS TRUE' : '';
  const typeFilter = query.itemType ? inferItemType({ itemType: query.itemType }) : null;
  const typeSql = typeFilter ? ' AND si.item_type = ?' : '';
  const typeParams = typeFilter ? [typeFilter] : [];

  const finishSingle = (row, matchedBy) => {
    const item = formatItemRow(row);
    return { item, matchedBy, ambiguous: false, candidates: item ? [item] : [] };
  };

  const finishCandidates = (rows, matchedBy) => {
    const seen = new Map();
    for (const r of rows || []) {
      const id = Number(r.id);
      if (!seen.has(id)) seen.set(id, formatItemRow(r));
    }
    const candidates = [...seen.values()];
    if (candidates.length === 1) {
      return { item: candidates[0], matchedBy, ambiguous: false, candidates };
    }
    if (candidates.length > 1) {
      return { item: null, matchedBy: null, ambiguous: true, candidates };
    }
    return { item: null, matchedBy: null, ambiguous: false, candidates: [] };
  };

  // 1. Direct PK
  const pk = posInt(query.stockItemId || query.stock_item_id);
  if (pk) {
    const row = await execGet(db, `SELECT * FROM core.stock_items si WHERE si.id = ?`, [pk]);
    return finishSingle(row, row ? 'stock_item_id' : null);
  }

  // 2. Legacy integer source IDs
  const legacyChecks = [
    { id: posInt(query.storeItemId || query.store_item_id), aliasType: 'legacy_store_item_id', sourceTable: 'store_items', matchedBy: 'store_item_id' },
    { id: posInt(query.productId || query.product_id), aliasType: 'legacy_product_id', sourceTable: 'products', matchedBy: 'product_id' },
    { id: posInt(query.toolId || query.tool_id), aliasType: 'legacy_tool_id', sourceTable: 'workshop_tools', matchedBy: 'tool_id' },
  ];
  for (const chk of legacyChecks) {
    if (!chk.id) continue;
    const byAlias = await execGet(
      db,
      `SELECT si.*
         FROM core.item_aliases ia
         JOIN core.stock_items si ON si.id = ia.stock_item_id
        WHERE ia.alias_type = ? AND ia.alias_norm = ?
        LIMIT 1`,
      [chk.aliasType, String(chk.id)]
    );
    if (byAlias) return finishSingle(byAlias, chk.matchedBy);
    const bySrc = await execGet(
      db,
      `SELECT * FROM core.stock_items WHERE source_table = ? AND source_id = ? LIMIT 1`,
      [chk.sourceTable, chk.id]
    );
    if (bySrc) return finishSingle(bySrc, chk.matchedBy);
  }

  // 3. Barcode (unique)
  const barcodeNorm = normalizeAlias('barcode', query.barcode);
  if (barcodeNorm) {
    const byBarcode = await execGet(
      db,
      `SELECT si.*
         FROM core.item_aliases ia
         JOIN core.stock_items si ON si.id = ia.stock_item_id
        WHERE ia.alias_type = 'barcode' AND ia.alias_norm = ?${activeFilter}
        LIMIT 1`,
      [barcodeNorm]
    );
    if (byBarcode) return finishSingle(byBarcode, 'barcode');
  }

  // 4. Part Number (exact part_number_norm -> part_number alias -> oem_part_number alias)
  const pnNorm = normalizePartNumber(query.partNumber || query.part_number);
  if (pnNorm) {
    const byPn = await execGet(
      db,
      `SELECT si.* FROM core.stock_items si WHERE si.part_number_norm = ?${activeFilter} LIMIT 1`,
      [pnNorm]
    );
    if (byPn) return finishSingle(byPn, 'part_number');

    const byPnAlias = await execAll(
      db,
      `SELECT si.*
         FROM core.item_aliases ia
         JOIN core.stock_items si ON si.id = ia.stock_item_id
        WHERE ia.alias_type = 'part_number' AND ia.alias_norm = ?${activeFilter}`,
      [pnNorm]
    );
    if (byPnAlias.length) return finishCandidates(byPnAlias, 'part_number_alias');

    const byOemAlias = await execAll(
      db,
      `SELECT si.*
         FROM core.item_aliases ia
         JOIN core.stock_items si ON si.id = ia.stock_item_id
        WHERE ia.alias_type = 'oem_part_number' AND ia.alias_norm = ?${activeFilter}${typeSql}`,
      [pnNorm, ...typeParams]
    );
    if (byOemAlias.length) return finishCandidates(byOemAlias, 'oem_part_number');
  }

  // 5. Name (exact normalized name + legacy_name alias — strictly preserves ambiguity!)
  const nameRaw = clean(query.name);
  if (nameRaw) {
    const nameNorm = normalizeAlias('legacy_name', nameRaw);
    const directRows = await execAll(
      db,
      `SELECT si.*
         FROM core.stock_items si
        WHERE LOWER(TRIM(si.name)) = ?${activeFilter}${typeSql}
        ORDER BY si.id ASC`,
      [nameNorm, ...typeParams]
    );
    const aliasRows = await execAll(
      db,
      `SELECT si.*
         FROM core.item_aliases ia
         JOIN core.stock_items si ON si.id = ia.stock_item_id
        WHERE ia.alias_type = 'legacy_name' AND ia.alias_norm = ?${activeFilter}${typeSql}
        ORDER BY si.id ASC`,
      [nameNorm, ...typeParams]
    );
    return finishCandidates([...directRows, ...aliasRows], 'name');
  }

  return { item: null, matchedBy: null, ambiguous: false, candidates: [] };
}

async function createItem(tx, payload = {}, actor = null) {
  const name = clean(payload.name);
  if (!name) throw httpError(400, 'Item name is required');

  const itemType = inferItemType({
    itemType: payload.item_type ?? payload.itemType,
    section: payload.section,
    isGeneral: payload.is_general ?? payload.isGeneral,
  });
  const section = sectionForItemType(itemType);
  const prefix = (clean(payload.category_prefix || payload.prefix) || PREFIX_BY_ITEM_TYPE[itemType] || 'GEN')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);

  let partNumber = clean(payload.part_number || payload.partNumber);
  if (!partNumber) partNumber = await nextPartNumber(tx, prefix);
  const partNumberNorm = normalizePartNumber(partNumber);
  if (!partNumberNorm) throw httpError(400, 'Part number must contain letters or numbers');

  const dup = await execGet(
    tx,
    `SELECT id, name, part_number FROM core.stock_items WHERE part_number_norm = ? LIMIT 1`,
    [partNumberNorm]
  );
  if (dup) {
    throw httpError(
      409,
      `Part Number "${partNumber}" is already assigned to "${dup.name}" (#${dup.id})`,
      { conflict_stock_item_id: Number(dup.id), part_number: partNumber }
    );
  }

  const code = clean(payload.code) || partNumber;
  const codeDup = await execGet(tx, `SELECT id, name FROM core.stock_items WHERE code = ? LIMIT 1`, [code]);
  if (codeDup) {
    throw httpError(409, `Item code "${code}" is already assigned to "${codeDup.name}" (#${codeDup.id})`);
  }

  const unit = clean(payload.unit) || 'nos';
  const categoryId = posInt(payload.category_id ?? payload.categoryId);
  const rack = clean(payload.rack);
  const oemPartNumbers = clean(payload.oem_part_numbers || payload.oemPartNumbers);
  const barcode = clean(payload.barcode);
  const minStock = nonNegNum(payload.min_stock ?? payload.minStock, 0);
  const reorderPoint = nonNegNum(payload.reorder_point ?? payload.reorderPoint, minStock);
  const defaultWac = nonNegNum(
    payload.default_wac_unit_cost ?? payload.defaultWacUnitCost ?? payload.unit_cost ?? payload.unit_price,
    0
  );
  const sourceTable = clean(payload.source_table || payload.sourceTable) || 'item_master';
  const sourceId = posInt(payload.source_id ?? payload.sourceId);
  const actorId = posInt(actor && (actor.id || actor.userId));
  // Unique deterministic item_key to satisfy existing UNIQUE(section, item_key) without collision
  const itemKey = `${partNumberNorm}_${Date.now().toString(36)}`.slice(0, 120);

  // Keep sequence ahead of any legacy explicit-ID inserts (e.g. legacy quick-create)
  await execGet(
    tx,
    `SELECT setval(pg_get_serial_sequence('core.stock_items', 'id'), GREATEST(COALESCE(MAX(id), 1), 1), COUNT(*) > 0) FROM core.stock_items`
  );

  const inserted = await execGet(
    tx,
    `INSERT INTO core.stock_items
       (code, section, item_type, name, part_no, item_key, unit, unit_price,
        default_wac_unit_cost, source_table, source_id, active,
        part_number, part_number_norm, oem_part_numbers, category_prefix, category_id,
        on_hand_qty, reserved_qty, min_stock, reorder_point, rack, stock_tracking_enabled,
        updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?,
             ?, ?, ?, TRUE,
             ?, ?, ?, ?, ?,
             0, 0, ?, ?, ?, 1,
             ?, CURRENT_TIMESTAMP)
     RETURNING *`,
    [
      code,
      section,
      itemType,
      name,
      oemPartNumbers || partNumber,
      itemKey,
      unit,
      defaultWac > 0 ? defaultWac : null,
      defaultWac,
      sourceTable,
      sourceId,
      partNumber,
      partNumberNorm,
      oemPartNumbers,
      prefix,
      categoryId,
      minStock,
      reorderPoint,
      rack,
      actorId,
    ]
  );

  const stockItemId = Number(inserted.id);

  // Register deterministic aliases
  await upsertAliasInternal(tx, stockItemId, { aliasType: 'part_number', aliasValue: partNumber, isPrimary: true }, actor);
  await upsertAliasInternal(tx, stockItemId, { aliasType: 'legacy_name', aliasValue: name, isPrimary: true }, actor);

  if (oemPartNumbers) {
    for (const token of oemPartNumbers.split(/[,;/|]+/).map((s) => s.trim()).filter(Boolean)) {
      if (normalizeAlias('oem_part_number', token)) {
        await upsertAliasInternal(tx, stockItemId, { aliasType: 'oem_part_number', aliasValue: token }, actor);
      }
    }
  }
  if (barcode) {
    await upsertAliasInternal(tx, stockItemId, { aliasType: 'barcode', aliasValue: barcode, isPrimary: true }, actor);
  }
  const legacyStoreItemId = posInt(payload.legacy_store_item_id ?? payload.legacyStoreItemId ?? (sourceTable === 'store_items' ? sourceId : null));
  if (legacyStoreItemId) {
    await upsertAliasInternal(tx, stockItemId, {
      aliasType: 'legacy_store_item_id',
      aliasValue: String(legacyStoreItemId),
      sourceTable: 'store_items',
      sourceId: legacyStoreItemId,
    }, actor);
  }
  const legacyProductId = posInt(payload.legacy_product_id ?? payload.legacyProductId ?? (sourceTable === 'products' ? sourceId : null));
  if (legacyProductId) {
    await upsertAliasInternal(tx, stockItemId, {
      aliasType: 'legacy_product_id',
      aliasValue: String(legacyProductId),
      sourceTable: 'products',
      sourceId: legacyProductId,
    }, actor);
  }
  const legacyToolId = posInt(payload.legacy_tool_id ?? payload.legacyToolId ?? (sourceTable === 'workshop_tools' ? sourceId : null));
  if (legacyToolId) {
    await upsertAliasInternal(tx, stockItemId, {
      aliasType: 'legacy_tool_id',
      aliasValue: String(legacyToolId),
      sourceTable: 'workshop_tools',
      sourceId: legacyToolId,
    }, actor);
  }

  // Optionally seed zero-balance row in core.stock_item_balances (never mutates stock qty)
  const storeLocationId = posInt(payload.store_location_id ?? payload.storeLocationId ?? payload.store_id);
  if (storeLocationId) {
    await execRun(
      tx,
      `INSERT INTO core.stock_item_balances
         (stock_item_id, store_id, on_hand_qty, reserved_qty, wac_unit_cost, inventory_value_cents, min_stock, reorder_point, updated_at)
       VALUES (?, ?, 0, 0, ?, 0, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT (stock_item_id, store_id) DO NOTHING`,
      [stockItemId, storeLocationId, defaultWac, minStock, reorderPoint]
    );
  }

  return getById(tx, stockItemId, { includeAliases: true, includeBalances: Boolean(storeLocationId) });
}

async function updateItem(tx, stockItemId, patch = {}, actor = null) {
  const id = posInt(stockItemId);
  if (!id) throw httpError(400, 'Valid stock_item_id is required');
  const current = await execGet(tx, `SELECT * FROM core.stock_items WHERE id = ?`, [id]);
  if (!current) throw httpError(404, `Stock item #${id} not found`);

  const sets = [];
  const params = [];

  let nextName = current.name;
  if (patch.name !== undefined) {
    nextName = clean(patch.name);
    if (!nextName) throw httpError(400, 'Item name cannot be empty');
    sets.push('name = ?');
    params.push(nextName);
  }

  if (patch.item_type !== undefined || patch.itemType !== undefined) {
    const nextType = inferItemType({ itemType: patch.item_type ?? patch.itemType });
    sets.push('item_type = ?', 'section = ?');
    params.push(nextType, sectionForItemType(nextType));
  }

  let nextPartNumber = current.part_number;
  let nextPartNumberNorm = current.part_number_norm;
  const pnProvided = patch.part_number !== undefined || patch.partNumber !== undefined;
  if (pnProvided) {
    nextPartNumber = clean(patch.part_number ?? patch.partNumber);
    if (!nextPartNumber) throw httpError(400, 'Part number cannot be empty');
    nextPartNumberNorm = normalizePartNumber(nextPartNumber);
    if (!nextPartNumberNorm) throw httpError(400, 'Part number must contain letters or numbers');
    const dup = await execGet(
      tx,
      `SELECT id, name FROM core.stock_items WHERE part_number_norm = ? AND id <> ? LIMIT 1`,
      [nextPartNumberNorm, id]
    );
    if (dup) {
      throw httpError(
        409,
        `Part Number "${nextPartNumber}" is already assigned to "${dup.name}" (#${dup.id})`,
        { conflict_stock_item_id: Number(dup.id), part_number: nextPartNumber }
      );
    }
    sets.push('part_number = ?', 'part_number_norm = ?');
    params.push(nextPartNumber, nextPartNumberNorm);
  }

  if (patch.oem_part_numbers !== undefined || patch.oemPartNumbers !== undefined) {
    const oem = clean(patch.oem_part_numbers ?? patch.oemPartNumbers);
    sets.push('oem_part_numbers = ?', 'part_no = COALESCE(?, part_no)');
    params.push(oem, oem || nextPartNumber);
  }
  if (patch.unit !== undefined) {
    sets.push('unit = ?');
    params.push(clean(patch.unit) || 'nos');
  }
  if (patch.rack !== undefined) {
    sets.push('rack = ?');
    params.push(clean(patch.rack));
  }
  if (patch.category_id !== undefined || patch.categoryId !== undefined) {
    const catId = (patch.category_id ?? patch.categoryId) == null ? null : posInt(patch.category_id ?? patch.categoryId);
    sets.push('category_id = ?');
    params.push(catId);
  }
  if (patch.min_stock !== undefined || patch.minStock !== undefined) {
    sets.push('min_stock = ?');
    params.push(nonNegNum(patch.min_stock ?? patch.minStock, 0));
  }
  if (patch.reorder_point !== undefined || patch.reorderPoint !== undefined) {
    sets.push('reorder_point = ?');
    params.push(nonNegNum(patch.reorder_point ?? patch.reorderPoint, 0));
  }
  if (patch.active !== undefined) {
    sets.push('active = ?');
    params.push(Boolean(patch.active));
  }

  const actorId = posInt(actor && (actor.id || actor.userId));
  sets.push('updated_by = ?', 'updated_at = CURRENT_TIMESTAMP');
  params.push(actorId, id);

  await execRun(tx, `UPDATE core.stock_items SET ${sets.join(', ')} WHERE id = ?`, params);

  // Preserve historical part number / name continuity in core.item_aliases
  if (pnProvided && nextPartNumberNorm !== current.part_number_norm) {
    if (current.part_number && current.part_number_norm) {
      await execRun(
        tx,
        `UPDATE core.item_aliases SET is_primary = FALSE WHERE stock_item_id = ? AND alias_type = 'part_number' AND alias_norm = ?`,
        [id, current.part_number_norm]
      );
      await upsertAliasInternal(tx, id, { aliasType: 'oem_part_number', aliasValue: current.part_number, isPrimary: false }, actor);
    }
    await upsertAliasInternal(tx, id, { aliasType: 'part_number', aliasValue: nextPartNumber, isPrimary: true }, actor);
  }

  if (patch.name !== undefined && normalizeAlias('legacy_name', nextName) !== normalizeAlias('legacy_name', current.name)) {
    if (current.name) {
      await upsertAliasInternal(tx, id, { aliasType: 'legacy_name', aliasValue: current.name, isPrimary: false }, actor);
    }
    await upsertAliasInternal(tx, id, { aliasType: 'legacy_name', aliasValue: nextName, isPrimary: true }, actor);
  }

  return getById(tx, id, { includeAliases: true, includeBalances: false });
}

async function searchItems(db, options = {}) {
  const q = clean(options.q);
  const itemType = options.itemType ? inferItemType({ itemType: options.itemType }) : null;
  const section = clean(options.section);
  const storeLocationId = posInt(options.storeLocationId ?? options.store_id);
  const activeOnly = options.activeOnly !== false;
  const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 500);
  const offset = Math.max(Number(options.offset) || 0, 0);

  const where = [];
  const params = [];

  if (activeOnly) where.push('si.active IS TRUE');
  if (itemType) { where.push('si.item_type = ?'); params.push(itemType); }
  if (section) { where.push('si.section = ?'); params.push(section.toLowerCase()); }

  if (q) {
    const like = `%${q}%`;
    const pnNorm = normalizePartNumber(q);
    const nameNorm = normalizeAlias('legacy_name', q);
    where.push(`(
      si.name ILIKE ?
      OR COALESCE(si.part_number, '') ILIKE ?
      OR COALESCE(si.code, '') ILIKE ?
      OR COALESCE(si.oem_part_numbers, '') ILIKE ?
      OR EXISTS (
        SELECT 1 FROM core.item_aliases ia
         WHERE ia.stock_item_id = si.id
           AND (ia.alias_value ILIKE ? OR ia.alias_norm = ? OR ia.alias_norm = ?)
      )
    )`);
    params.push(like, like, like, like, like, pnNorm || '__NO_MATCH__', nameNorm || '__NO_MATCH__');
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const rows = storeLocationId
    ? await execAll(
        db,
        `SELECT si.*, ic.name AS category_name,
                COALESCE(sb.on_hand_qty, 0)::double precision AS store_on_hand_qty,
                COALESCE(sb.reserved_qty, 0)::double precision AS store_reserved_qty,
                COALESCE(sb.wac_unit_cost, si.default_wac_unit_cost, 0)::double precision AS store_wac_unit_cost,
                COALESCE(sb.inventory_value_cents, 0)::bigint AS store_inventory_value_cents
           FROM core.stock_items si
           LEFT JOIN core.item_categories ic ON ic.id = si.category_id
           LEFT JOIN core.stock_item_balances sb ON sb.stock_item_id = si.id AND sb.store_id = ?
           ${whereSql}
          ORDER BY si.name ASC, si.id ASC
          LIMIT ? OFFSET ?`,
        [storeLocationId, ...params, limit, offset]
      )
    : await execAll(
        db,
        `SELECT si.*, ic.name AS category_name
           FROM core.stock_items si
           LEFT JOIN core.item_categories ic ON ic.id = si.category_id
           ${whereSql}
          ORDER BY si.name ASC, si.id ASC
          LIMIT ? OFFSET ?`,
        [...params, limit, offset]
      );

  return rows.map((r) => {
    const formatted = formatItemRow(r);
    if (storeLocationId) {
      formatted.store_balance = {
        store_location_id: storeLocationId,
        on_hand_qty: Number(r.store_on_hand_qty || 0),
        reserved_qty: Number(r.store_reserved_qty || 0),
        wac_unit_cost: Number(r.store_wac_unit_cost || 0),
        inventory_value_cents: Number(r.store_inventory_value_cents || 0),
      };
    }
    return formatted;
  });
}

module.exports = {
  VALID_ITEM_TYPES,
  VALID_ALIAS_TYPES,
  normalizePartNumber,
  normalizeAlias,
  inferItemType,
  sectionForItemType,
  nextPartNumber,
  getById,
  resolveItem,
  createItem,
  updateItem,
  addAlias,
  removeAlias,
  searchItems,
};
