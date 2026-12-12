'use strict';

/**
 * Additive, idempotent migration for:
 *  - Unique normalized Part Numbers on canonical stock_items (across all 5 sections)
 *  - Category-prefix sequence generator (FLT-, LUB-, HYD-, ENG-, ELC-, CON-, ...)
 *  - Per-store live balances (stock_item_balances: on_hand_qty, reserved_qty)
 *  - Append-only immutable StockTransaction ledger (stock_transactions + SQLite triggers)
 *  - Two-gate MRN -> GRN -> Issue Part Number linking columns & LEGACY_UNMAPPED preservation
 *
 * Zero table drops, zero destructive resets, 100% preservation of historical job_parts & costing.
 */

const CATEGORY_PREFIXES = [
  { prefix: 'FLT', label: 'Filters' },
  { prefix: 'LUB', label: 'Lubricants & Fluids' },
  { prefix: 'HYD', label: 'Hydraulics' },
  { prefix: 'ENG', label: 'Engine Parts' },
  { prefix: 'ELC', label: 'Electrical' },
  { prefix: 'CON', label: 'Consumables' },
  { prefix: 'BRK', label: 'Brakes & Clutch' },
  { prefix: 'TRN', label: 'Transmission & Drivetrain' },
  { prefix: 'SUS', label: 'Suspension & Steering' },
  { prefix: 'BRG', label: 'Bearings & Seals' },
  { prefix: 'BLT', label: 'Belts & Hoses' },
  { prefix: 'BDY', label: 'Body & Cabin' },
  { prefix: 'TYR', label: 'Tyres & Wheels' },
  { prefix: 'BAT', label: 'Battery' },
  { prefix: 'HDW', label: 'Hardware & Fasteners' },
  { prefix: 'TOL', label: 'Tools' },
  { prefix: 'WLD', label: 'Welding & Gas' },
  { prefix: 'GEN', label: 'General Items' },
  { prefix: 'OTH', label: 'Other' },
];

const VALID_PREFIX_SET = new Set(CATEGORY_PREFIXES.map((p) => p.prefix));

function normalizePartNumber(raw) {
  if (raw == null) return null;
  const s = String(raw).trim().toUpperCase().replace(/\s+/g, '');
  return s || null;
}

function cleanPartNumberDisplay(raw) {
  if (raw == null) return null;
  const s = String(raw).trim().toUpperCase().replace(/\s+/g, '-');
  return s || null;
}

function prefixForCategory({ section = '', categoryName = '', categoryCode = '', parentCode = '' } = {}) {
  const code = String(parentCode || categoryCode || '').trim().toUpperCase();
  const sec = String(section || '').trim().toLowerCase();
  const name = String(categoryName || '').trim().toLowerCase();

  // Confirmed workshop canonical prefixes: FLT-, LUB-, HYD-, ENG-, ELC-, CON-
  if (code === 'FIL' || code === 'FLT' || sec === 'filter' || /filter/.test(name)) return 'FLT';
  if (code === 'LUB' || code === 'OIL' || sec === 'oil' || /lubric|oil|grease|fluid/.test(name)) return 'LUB';
  if (code === 'HYD' || /hydraul/.test(name)) return 'HYD';
  if (code === 'ENG' || /engine/.test(name)) return 'ENG';
  if (code === 'ELE' || code === 'ELC' || /electr/.test(name)) return 'ELC';
  if (code === 'CON' || /consum/.test(name)) return 'CON';
  if (VALID_PREFIX_SET.has(code)) return code;

  if (sec === 'tyre' || /tyre|tire|wheel/.test(name)) return 'TYR';
  if (sec === 'battery' || /batter/.test(name)) return 'BAT';
  if (/brake|clutch/.test(name)) return 'BRK';
  if (/transmis|drivetrain|gear/.test(name)) return 'TRN';
  if (/suspen|steer/.test(name)) return 'SUS';
  if (/bearing|seal/.test(name)) return 'BRG';
  if (/belt|hose/.test(name)) return 'BLT';
  if (/body|cabin/.test(name)) return 'BDY';
  if (/hardware|fasten|bolt|nut/.test(name)) return 'HDW';
  if (/tool/.test(name)) return 'TOL';
  if (/weld|gas/.test(name)) return 'WLD';
  return 'GEN';
}

function hasTable(db, table) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
}

function ensureColumn(db, table, col, def) {
  if (!hasTable(db, table)) return;
  const exists = db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
  if (!exists) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}

function mergeOemTokens(...values) {
  const seen = new Set();
  const out = [];
  for (const v of values) {
    if (!v) continue;
    const parts = String(v).split(/[|,\n;]+/);
    for (const raw of parts) {
      const tok = raw.trim();
      if (!tok) continue;
      const key = tok.toUpperCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(tok);
    }
  }
  return out.length ? out.join(' | ').slice(0, 500) : null;
}

function defaultStoreLocationId(db) {
  const tbl = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='store_locations'").get();
  if (!tbl) return 1;
  const row = db.prepare('SELECT id FROM store_locations WHERE is_default = 1 AND active = 1 ORDER BY id LIMIT 1').get()
    || db.prepare('SELECT id FROM store_locations WHERE active = 1 ORDER BY id LIMIT 1').get();
  return row ? row.id : 1;
}

function normItemKey(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim() || 'item';
}

function apply(db) {
  // ---- 1. Additive schema columns on stock_items & legacy masters -----------
  ensureColumn(db, 'stock_items', 'part_number', 'TEXT');
  ensureColumn(db, 'stock_items', 'part_number_norm', 'TEXT');
  ensureColumn(db, 'stock_items', 'oem_part_numbers', 'TEXT');
  ensureColumn(db, 'stock_items', 'category_prefix', 'TEXT');
  ensureColumn(db, 'stock_items', 'category_id', 'INTEGER REFERENCES item_categories(id)');
  ensureColumn(db, 'stock_items', 'on_hand_qty', 'REAL NOT NULL DEFAULT 0');
  ensureColumn(db, 'stock_items', 'reserved_qty', 'REAL NOT NULL DEFAULT 0');
  ensureColumn(db, 'stock_items', 'min_stock', 'REAL NOT NULL DEFAULT 0');
  ensureColumn(db, 'stock_items', 'rack', 'TEXT');
  ensureColumn(db, 'stock_items', 'baseline_at', 'TEXT');
  ensureColumn(db, 'stock_items', 'stock_tracking_enabled', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'stock_items', 'updated_at', 'TEXT');

  ensureColumn(db, 'store_items', 'stock_item_id', 'INTEGER REFERENCES stock_items(id)');
  ensureColumn(db, 'products', 'stock_item_id', 'INTEGER REFERENCES stock_items(id)');
  ensureColumn(db, 'filter_stock', 'stock_item_id', 'INTEGER REFERENCES stock_items(id)');

  // ---- 2. Additive linking columns on MRN lines, GRN, Issues, Counts --------
  ensureColumn(db, 'mrn_lines', 'stock_item_id', 'INTEGER REFERENCES stock_items(id)');
  ensureColumn(db, 'mrn_lines', 'part_number', 'TEXT');
  ensureColumn(db, 'mrn_lines', 'mapping_status', "TEXT NOT NULL DEFAULT 'LEGACY_UNMAPPED'");
  ensureColumn(db, 'mrn_lines', 'available_qty_at_request', 'REAL');
  ensureColumn(db, 'mrn_lines', 'reserved_qty', 'REAL NOT NULL DEFAULT 0');
  ensureColumn(db, 'mrn_lines', 'non_stock_reason', 'TEXT');
  ensureColumn(db, 'mrn_lines', 'mapped_by', 'INTEGER REFERENCES users(id)');
  ensureColumn(db, 'mrn_lines', 'mapped_at', 'TEXT');

  ensureColumn(db, 'grn', 'stock_item_id', 'INTEGER REFERENCES stock_items(id)');
  ensureColumn(db, 'grn', 'part_number', 'TEXT');
  ensureColumn(db, 'grn', 'mapping_status', "TEXT NOT NULL DEFAULT 'LEGACY_UNMAPPED'");

  ensureColumn(db, 'issues', 'stock_item_id', 'INTEGER REFERENCES stock_items(id)');
  ensureColumn(db, 'issues', 'part_number', 'TEXT');
  ensureColumn(db, 'issues', 'mapping_status', "TEXT NOT NULL DEFAULT 'LEGACY_UNMAPPED'");
  ensureColumn(db, 'issues', 'non_stock_reason', 'TEXT');
  ensureColumn(db, 'issues', 'received_by', 'TEXT');
  ensureColumn(db, 'issues', 'line_total', 'REAL');

  ensureColumn(db, 'count_lines', 'stock_item_id', 'INTEGER REFERENCES stock_items(id)');
  ensureColumn(db, 'count_lines', 'part_number', 'TEXT');
  ensureColumn(db, 'store_counts', 'stock_item_id', 'INTEGER REFERENCES stock_items(id)');
  ensureColumn(db, 'store_counts', 'part_number', 'TEXT');

  // ---- 3. New tables: part_number_sequences, stock_item_balances, stock_transactions
  db.exec(`
    CREATE TABLE IF NOT EXISTS part_number_sequences (
      prefix     TEXT PRIMARY KEY,
      label      TEXT NOT NULL,
      last_seq   INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS stock_item_balances (
      stock_item_id INTEGER NOT NULL REFERENCES stock_items(id),
      store_id      INTEGER NOT NULL,
      on_hand_qty   REAL NOT NULL DEFAULT 0,
      reserved_qty  REAL NOT NULL DEFAULT 0,
      baseline_date TEXT,
      updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (stock_item_id, store_id)
    );

    CREATE TABLE IF NOT EXISTS stock_transactions (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      txn_no          TEXT NOT NULL UNIQUE,
      stock_item_id   INTEGER NOT NULL REFERENCES stock_items(id),
      part_number     TEXT NOT NULL,
      store_id        INTEGER NOT NULL,
      txn_type        TEXT NOT NULL CHECK(txn_type IN (
                        'OPENING_BALANCE','GRN_IN','ISSUE_OUT','RETURN_IN',
                        'ADJUSTMENT','TRANSFER_IN','TRANSFER_OUT'
                      )),
      qty_delta       REAL NOT NULL,
      balance_before  REAL NOT NULL,
      balance_after   REAL NOT NULL,
      unit_cost       REAL,
      total_value     REAL,
      ref_type        TEXT,
      ref_id          INTEGER,
      ref_no          TEXT,
      job_id          INTEGER,
      asset_id        INTEGER,
      recipient_name  TEXT,
      notes           TEXT,
      created_by      INTEGER,
      created_by_name TEXT,
      created_at      TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_stock_balances_store ON stock_item_balances(store_id, stock_item_id);
    CREATE INDEX IF NOT EXISTS idx_stx_item_date ON stock_transactions(stock_item_id, created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_stx_store_item ON stock_transactions(store_id, stock_item_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_stx_ref ON stock_transactions(ref_type, ref_id);

    CREATE TRIGGER IF NOT EXISTS trg_stock_transactions_no_update
    BEFORE UPDATE ON stock_transactions
    BEGIN
      SELECT RAISE(ABORT, 'stock_transactions is immutable; post an ADJUSTMENT or RETURN_IN instead');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_stock_transactions_no_delete
    BEFORE DELETE ON stock_transactions
    BEGIN
      SELECT RAISE(ABORT, 'stock_transactions is immutable and cannot be deleted');
    END;
  `);

  if (hasTable(db, 'stock_items')) {
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_items_part_number_norm
        ON stock_items(part_number_norm)
        WHERE part_number_norm IS NOT NULL AND part_number_norm <> '';
      CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_items_source
        ON stock_items(source_table, source_id)
        WHERE source_table IS NOT NULL AND source_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_stock_items_prefix ON stock_items(category_prefix);
      CREATE INDEX IF NOT EXISTS idx_stock_items_oem ON stock_items(oem_part_numbers);
    `);
  }
  if (hasTable(db, 'mrn_lines')) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_mrn_lines_mapping ON mrn_lines(mapping_status, stock_item_id);');
  }
  if (hasTable(db, 'grn')) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_grn_stock_item ON grn(stock_item_id);');
  }
  if (hasTable(db, 'issues')) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_issues_stock_item ON issues(stock_item_id);');
  }
  if (hasTable(db, 'store_items')) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_store_items_stock_item ON store_items(stock_item_id);');
  }

  // Seed prefix sequences (idempotent)
  const insPrefix = db.prepare(
    'INSERT OR IGNORE INTO part_number_sequences (prefix, label, last_seq) VALUES (?, ?, 0)'
  );
  for (const p of CATEGORY_PREFIXES) {
    insPrefix.run(p.prefix, p.label);
  }

  // ---- 4. One-time idempotent backfill (zero data loss) ---------------------
  if (!hasTable(db, 'stock_items') || !hasTable(db, 'store_items')) return;
  const hasSettings = hasTable(db, 'settings');
  const doneFlag = hasSettings
    ? db.prepare("SELECT value FROM settings WHERE key = 'migration.unique_part_numbers_v1'").get()
    : null;
  if (doneFlag && doneFlag.value === '1') return;

  db.transaction(() => {
    const defStoreId = defaultStoreLocationId(db);

    // Load category lookup for prefix resolution
    const catMap = new Map();
    const hasCats = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='item_categories'").get();
    if (hasCats) {
      const cats = db.prepare(`
        SELECT c.id, c.code, c.name, p.code AS parent_code, p.name AS parent_name
          FROM item_categories c
          LEFT JOIN item_categories p ON p.id = c.parent_id
      `).all();
      for (const c of cats) catMap.set(c.id, c);
    }

    // Track existing stock_items codes and (section, item_key) pairs to avoid UNIQUE collisions
    const usedCodes = new Set(db.prepare('SELECT code FROM stock_items').all().map((r) => r.code));
    const usedKeys = new Set(
      db.prepare('SELECT section, item_key FROM stock_items').all().map((r) => `${r.section}::${r.item_key}`)
    );

    const nextUniqueCode = (preferred, fallbackPrefix, id) => {
      const pref = String(preferred || '').trim();
      if (pref && !usedCodes.has(pref)) {
        usedCodes.add(pref);
        return pref;
      }
      let cand = `${fallbackPrefix}-S${String(id).padStart(4, '0')}`;
      let n = 1;
      while (usedCodes.has(cand)) {
        cand = `${fallbackPrefix}-S${id}-${n++}`;
      }
      usedCodes.add(cand);
      return cand;
    };

    const nextUniqueKey = (section, rawName, idTag) => {
      const base = normItemKey(rawName);
      if (!usedKeys.has(`${section}::${base}`)) {
        usedKeys.add(`${section}::${base}`);
        return base;
      }
      let cand = `${base} #${idTag}`;
      let n = 1;
      while (usedKeys.has(`${section}::${cand}`)) {
        cand = `${base} #${idTag}-${n++}`;
      }
      usedKeys.add(`${section}::${cand}`);
      return cand;
    };

    const insStock = db.prepare(`
      INSERT INTO stock_items (
        code, section, name, part_no, item_key, unit, unit_price,
        source_table, source_id, active, oem_part_numbers, category_prefix,
        category_id, on_hand_qty, min_stock, rack, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, datetime('now'))
    `);

    // 4a. Backfill every store_items row missing from stock_items (resolves the 1,273 item_key collisions)
    const missingStoreItems = db.prepare(`
      SELECT si.*
        FROM store_items si
       WHERE NOT EXISTS (
         SELECT 1 FROM stock_items sk
          WHERE sk.source_table = 'store_items' AND sk.source_id = si.id
       )
       ORDER BY si.id
    `).all();

    for (const si of missingStoreItems) {
      const cat = si.category_id ? catMap.get(si.category_id) : null;
      const prefix = prefixForCategory({
        section: 'general',
        categoryName: (cat && (cat.parent_name || cat.name)) || si.category || '',
        categoryCode: cat ? cat.code : '',
        parentCode: cat ? cat.parent_code : '',
      });
      const section = prefix === 'FLT' ? 'filter' : (prefix === 'LUB' ? 'oil' : 'general');
      const code = nextUniqueCode(si.item_no, prefix, si.id);
      const itemKey = nextUniqueKey(section, si.name, `si${si.id}`);
      const oem = mergeOemTokens(si.part_number, si.part_numbers);
      insStock.run(
        code,
        section,
        si.name,
        si.part_number || null,
        itemKey,
        si.unit || 'nos',
        Number(si.unit_cost) || 0,
        'store_items',
        si.id,
        oem,
        prefix,
        si.category_id || null,
        Number(si.balance) || 0,
        Number(si.min_stock) || 0,
        si.rack || null
      );
    }

    // 4b. Backfill any products (lubricants) missing from stock_items
    const missingProducts = db.prepare(`
      SELECT p.*
        FROM products p
       WHERE NOT EXISTS (
         SELECT 1 FROM stock_items sk
          WHERE sk.source_table = 'products' AND sk.source_id = p.id
       )
       ORDER BY p.id
    `).all();
    for (const p of missingProducts) {
      const code = nextUniqueCode(p.code, 'OIL', p.id);
      const itemKey = nextUniqueKey('oil', p.name, `pr${p.id}`);
      insStock.run(
        code,
        'oil',
        p.name,
        p.code || null,
        itemKey,
        p.unit || 'L',
        Number(p.unit_price) || 0,
        'products',
        p.id,
        p.code || null,
        'LUB',
        null,
        Number(p.stock_qty) || 0,
        Number(p.reorder_level) || 0,
        null
      );
    }

    // 4c. Link store_items.stock_item_id and products.stock_item_id
    db.exec(`
      UPDATE store_items
         SET stock_item_id = (
           SELECT sk.id FROM stock_items sk
            WHERE sk.source_table = 'store_items' AND sk.source_id = store_items.id
            LIMIT 1
         )
       WHERE stock_item_id IS NULL;

      UPDATE products
         SET stock_item_id = (
           SELECT sk.id FROM stock_items sk
            WHERE sk.source_table = 'products' AND sk.source_id = products.id
            LIMIT 1
         )
       WHERE stock_item_id IS NULL;
    `);

    // 4d. Link filter_stock to matching filter stock_items (by part_no) or insert missing filter_stock items
    const hasFilterStock = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='filter_stock'").get();
    if (hasFilterStock) {
      const filterStockRows = db.prepare('SELECT * FROM filter_stock ORDER BY id').all();
      const findFilterSk = db.prepare(`
        SELECT id FROM stock_items
         WHERE section = 'filter'
           AND (UPPER(REPLACE(TRIM(COALESCE(part_no,'')),' ','')) = ?
                OR UPPER(REPLACE(TRIM(COALESCE(oem_part_numbers,'')),' ','')) LIKE ?)
         LIMIT 1
      `);
      const updFs = db.prepare('UPDATE filter_stock SET stock_item_id = ? WHERE id = ?');
      for (const fsRow of filterStockRows) {
        if (fsRow.stock_item_id) continue;
        const pNorm = normalizePartNumber(fsRow.part_no);
        let sk = pNorm ? findFilterSk.get(pNorm, `%${pNorm}%`) : null;
        if (!sk) {
          const dispName = [fsRow.filter_type, fsRow.brand, fsRow.part_no].filter(Boolean).join(' ') || `Filter #${fsRow.id}`;
          const code = nextUniqueCode(null, 'FIL', fsRow.id);
          const itemKey = nextUniqueKey('filter', fsRow.part_no || dispName, `fs${fsRow.id}`);
          const res = insStock.run(
            code,
            'filter',
            dispName,
            fsRow.part_no || null,
            itemKey,
            fsRow.unit || 'nos',
            Number(fsRow.unit_cost) || 0,
            'filter_stock',
            fsRow.id,
            fsRow.part_no || null,
            'FLT',
            null,
            Number(fsRow.qty_in_stock) || 0,
            Number(fsRow.reorder_level) || 0,
            null
          );
          sk = { id: res.lastInsertRowid };
        }
        updFs.run(sk.id, fsRow.id);
      }
    }

    // 4e. Enrich existing stock_items with category_id, category_prefix, oem_part_numbers, min_stock, rack, initial on_hand_qty
    // Preserve ALL legacy store_items.part_number/part_numbers and filter_prices.part_no in oem_part_numbers
    // so zero OEM/spec codes are lost while keeping canonical stock_items.part_number clean for unique assignment.
    const allStock = db.prepare('SELECT * FROM stock_items ORDER BY id').all();
    const getStoreItem = db.prepare('SELECT * FROM store_items WHERE id = ?');
    const getProduct = db.prepare('SELECT * FROM products WHERE id = ?');
    const getFilterStockBySk = hasFilterStock
      ? db.prepare('SELECT qty_in_stock, reorder_level, part_no FROM filter_stock WHERE stock_item_id = ? LIMIT 1')
      : null;
    const updStockMeta = db.prepare(`
      UPDATE stock_items
         SET oem_part_numbers = ?,
             category_prefix  = ?,
             category_id      = COALESCE(category_id, ?),
             min_stock        = ?,
             rack             = COALESCE(rack, ?),
             on_hand_qty      = ?,
             updated_at       = datetime('now')
       WHERE id = ?
    `);
    const upsertBal = db.prepare(`
      INSERT INTO stock_item_balances (stock_item_id, store_id, on_hand_qty, reserved_qty, baseline_date, updated_at)
      VALUES (?, ?, ?, 0, NULL, datetime('now'))
      ON CONFLICT(stock_item_id, store_id) DO UPDATE SET
        on_hand_qty = excluded.on_hand_qty,
        updated_at = datetime('now')
    `);

    for (const sk of allStock) {
      let catId = sk.category_id || null;
      let catName = '';
      let catCode = '';
      let parentCode = '';
      let minStock = Number(sk.min_stock) || 0;
      let rack = sk.rack || null;
      let bookQty = Number(sk.on_hand_qty) || 0;
      let extraOem1 = null;
      let extraOem2 = null;

      if (sk.source_table === 'store_items' && sk.source_id) {
        const si = getStoreItem.get(sk.source_id);
        if (si) {
          catId = catId || si.category_id || null;
          catName = si.category || '';
          minStock = Number(si.min_stock) || minStock;
          rack = rack || si.rack || null;
          bookQty = Number(si.balance) || 0;
          extraOem1 = si.part_number;
          extraOem2 = si.part_numbers;
        }
      } else if (sk.source_table === 'products' && sk.source_id) {
        const p = getProduct.get(sk.source_id);
        if (p) {
          catName = p.category || 'Lubricants';
          minStock = Number(p.reorder_level) || minStock;
          bookQty = Number(p.stock_qty) || 0;
          extraOem1 = p.code;
        }
      } else if (sk.section === 'filter' && getFilterStockBySk) {
        const fsRow = getFilterStockBySk.get(sk.id);
        if (fsRow) {
          bookQty = Number(fsRow.qty_in_stock) || 0;
          minStock = Number(fsRow.reorder_level) || minStock;
          extraOem1 = fsRow.part_no;
        }
      }

      if (catId && catMap.has(catId)) {
        const c = catMap.get(catId);
        catName = c.parent_name || c.name || catName;
        catCode = c.code || '';
        parentCode = c.parent_code || '';
      }

      const prefix = sk.category_prefix || prefixForCategory({
        section: sk.section,
        categoryName: catName,
        categoryCode: catCode,
        parentCode,
      });
      const oem = mergeOemTokens(sk.oem_part_numbers, sk.part_no, extraOem1, extraOem2);
      const roundedQty = Math.round(bookQty * 100) / 100;

      updStockMeta.run(oem, prefix, catId, minStock, rack, roundedQty, sk.id);
      upsertBal.run(sk.id, defStoreId, roundedQty);
    }

    // 4f. Non-destructive historical link backfill on mrn_lines, grn, issues
    //     Preserves mapping_status = 'LEGACY_UNMAPPED' on all pre-cutover rows so historical costing never changes.
    if (hasTable(db, 'mrn_lines')) {
      db.exec(`
        UPDATE mrn_lines
           SET stock_item_id = (
             SELECT si.stock_item_id FROM store_items si WHERE si.id = mrn_lines.store_item_id LIMIT 1
           )
         WHERE store_item_id IS NOT NULL AND stock_item_id IS NULL;
      `);
    }
    if (hasTable(db, 'grn')) {
      db.exec(`
        UPDATE grn
           SET stock_item_id = COALESCE(
             (SELECT si.stock_item_id FROM store_items si WHERE si.id = grn.store_item_id LIMIT 1),
             ${hasTable(db, 'mrn_lines') ? '(SELECT ml.stock_item_id FROM mrn_lines ml WHERE ml.id = grn.mrn_line_id LIMIT 1)' : 'NULL'}
           )
         WHERE stock_item_id IS NULL
           AND (store_item_id IS NOT NULL OR mrn_line_id IS NOT NULL);
      `);
    }
    if (hasTable(db, 'issues')) {
      db.exec(`
        UPDATE issues
           SET stock_item_id = (
             SELECT si.stock_item_id FROM store_items si WHERE si.id = issues.store_item_id LIMIT 1
           )
         WHERE store_item_id IS NOT NULL AND stock_item_id IS NULL;

        UPDATE issues
           SET line_total = ROUND(COALESCE(qty, 0) * COALESCE(unit_price, 0), 2)
         WHERE line_total IS NULL AND unit_price IS NOT NULL;
      `);
      if (hasTable(db, 'min_notes')) {
        db.exec(`
          UPDATE issues
             SET received_by = (
               SELECT mn.received_by FROM min_notes mn WHERE mn.id = issues.min_id LIMIT 1
             )
           WHERE min_id IS NOT NULL AND (received_by IS NULL OR TRIM(received_by) = '');
        `);
      }
    }

    if (hasSettings) {
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('migration.unique_part_numbers_v1', '1')").run();
    }
  })();
}

module.exports = {
  CATEGORY_PREFIXES,
  VALID_PREFIX_SET,
  normalizePartNumber,
  cleanPartNumberDisplay,
  prefixForCategory,
  mergeOemTokens,
  defaultStoreLocationId,
  apply,
};
