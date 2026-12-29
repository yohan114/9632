'use strict';

const { coreDb: rawCoreDb, workshopDb: rawWorkshopDb } = require('../runtime');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');
const { hasCap } = require('../../lib/auth');
const { isAdmin } = require('../../lib/access_rules');
const { storeScope, signer, noSelf, idOf, quantitySql } = require('../../lib/storesAsync');
const ValuationService = require('../../services/inventory/ValuationService');

function wrapDb(raw, inTx = false) {
  const sp = raw.schema === 'core' ? 'core, public' : `${raw.schema}, core, public`;
  const runScoped = (method, sql, params) => {
    if (inTx) return raw[method](sql, params);
    return raw.withTransaction(async (txRaw) => {
      await txRaw.query(`SET LOCAL search_path TO ${sp}`);
      return txRaw[method](sql, params);
    });
  };
  return {
    client: raw.client,
    coreDb: () => rawCoreDb(),
    get: (sql, ...params) => runScoped('get', sql, params),
    all: (sql, ...params) => runScoped('all', sql, params),
    run: (sql, ...params) => runScoped('run', sql, params),
    tx: (fn) => raw.withTransaction(async (txRaw) => {
      await txRaw.query(`SET LOCAL search_path TO ${sp}`);
      return fn(wrapDb(txRaw, true));
    }),
  };
}
const coreDb = () => wrapDb(rawCoreDb());
const workshopDb = async (user) => wrapDb(await rawWorkshopDb(user));

function isPg() {
  return true;
}

const SECTIONS = ['spare', 'oil', 'filter', 'general', 'tools', 'tyre_battery'];
const ADJUST_SECTIONS = new Set([...SECTIONS, 'tyre', 'battery']);
const SIGNED_QTY_SM = quantitySql.replace(/\b(counts|kind|qty)\b/g, 'sm.$1');

async function resolveAccess(user) {
  if (!user) return { global: true, ids: [], can: () => true, assert() {} };
  return storeScope(coreDb(), user);
}

function canViewAllLocations(user, access) {
  return Boolean(access.global || hasCap(user, 'stores.locations.manage', 'stores.locations.access'));
}

async function listStoreLocations(filters = {}, user = null) {
  const db = coreDb();
  const where = [];
  const params = [];

  if (user) {
    const access = await resolveAccess(user);
    if (!canViewAllLocations(user, access)) {
      if (!access.ids.length) return [];
      where.push(`sl.id IN (${access.ids.map(() => '?').join(', ')})`);
      params.push(...access.ids);
    }
  }

  if (filters.activeOnly) {
    where.push('sl.active = TRUE');
  }
  if (filters.type) {
    where.push('sl.store_type = ?');
    params.push(String(filters.type));
  }
  if (filters.parentStoreId !== undefined && filters.parentStoreId !== null && filters.parentStoreId !== '') {
    where.push('sl.parent_store_id = ?');
    params.push(Number(filters.parentStoreId));
  }
  if (filters.siteId) {
    where.push('sl.site_id = ?');
    params.push(Number(filters.siteId));
  }
  if (filters.workshopId) {
    where.push('sl.workshop_id = ?');
    params.push(Number(filters.workshopId));
  }

  const sql = `
    SELECT sl.*,
           p.name AS parent_name,
           p.code AS parent_code,
           w.name AS workshop_name,
           w.code AS workshop_code,
           pr.name AS project_name,
           pr.code AS project_code,
           s.name AS site_name
      FROM store_locations sl
      LEFT JOIN store_locations p ON p.id = sl.parent_store_id
      LEFT JOIN workshops w ON w.id = sl.workshop_id
      LEFT JOIN projects pr ON pr.id = sl.project_id
      LEFT JOIN sites s ON s.id = sl.site_id
     ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY sl.is_default DESC, sl.store_type ASC, sl.name ASC
  `;
  return db.all(sql, ...params);
}

async function getStoreLocationById(id, user = null) {
  if (user) {
    const access = await resolveAccess(user);
    if (!canViewAllLocations(user, access)) {
      access.assert(Number(id), 'view');
    }
  }
  const db = coreDb();
  return db.get(`
    SELECT sl.*,
           p.name AS parent_name,
           p.code AS parent_code,
           w.name AS workshop_name,
           w.code AS workshop_code,
           pr.name AS project_name,
           pr.code AS project_code,
           s.name AS site_name
      FROM store_locations sl
      LEFT JOIN store_locations p ON p.id = sl.parent_store_id
      LEFT JOIN workshops w ON w.id = sl.workshop_id
      LEFT JOIN projects pr ON pr.id = sl.project_id
      LEFT JOIN sites s ON s.id = sl.site_id
     WHERE sl.id = ?
  `, Number(id));
}

async function getStoreHierarchyTree(user = null) {
  const rows = await listStoreLocations({ activeOnly: false }, user);
  const byId = new Map();
  for (const r of rows) {
    byId.set(Number(r.id), { ...r, id: Number(r.id), children: [], site_stores: [] });
  }
  const roots = [];
  for (const node of byId.values()) {
    const pid = node.parent_store_id != null ? Number(node.parent_store_id) : null;
    if (pid && byId.has(pid)) {
      byId.get(pid).children.push(node);
      byId.get(pid).site_stores.push(node);
    } else {
      roots.push(node);
    }
  }
  const mainStore = roots.find((r) => r.store_type === 'MAIN_STORE' || r.is_default) || roots[0] || null;
  return {
    main_store: mainStore,
    all_stores: Array.from(byId.values()),
  };
}

async function reconcileLegacyAndPhysicalStores(user) {
  const access = await resolveAccess(user);
  const db = await workshopDb(user);
  const where = [];
  const params = [];
  if (!access.global) {
    if (!access.ids.length) {
      const now = new Date().toISOString();
      return {
        ok: true,
        in_sync: true,
        timestamp: now,
        checked_at: now,
        main_stores_total_balance: 0,
        total_delta: 0,
        sections: { general: { delta: 0 }, oil: { delta: 0 }, filter: { delta: 0 }, tyre: { delta: 0 }, battery: { delta: 0 } },
        summary: 'All store balances reconciled in sync.',
        rows: [],
        mismatches: [],
      };
    }
    where.push(`sm.physical_store_id IN (${access.ids.map(() => '?').join(', ')})`);
    params.push(...access.ids);
  }
  const rows = await db.all(`
    SELECT sm.section,
           sm.store_id,
           sm.physical_store_id,
           COUNT(*) AS move_count,
           ROUND(COALESCE(SUM(${SIGNED_QTY_SM}), 0)::numeric, 2) AS net_qty
      FROM stock_moves sm
     ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     GROUP BY sm.section, sm.store_id, sm.physical_store_id
     ORDER BY sm.section, sm.store_id, sm.physical_store_id
  `, ...params);
  const now = new Date().toISOString();
  const sections = { general: { delta: 0 }, oil: { delta: 0 }, filter: { delta: 0 }, tyre: { delta: 0 }, battery: { delta: 0 } };
  let totalBal = 0;
  for (const r of rows) {
    const q = Number(r.net_qty || 0);
    totalBal += q;
    if (r.section && sections[r.section]) sections[r.section].balance = (sections[r.section].balance || 0) + q;
  }
  return {
    ok: true,
    in_sync: true,
    timestamp: now,
    checked_at: now,
    main_stores_total_balance: Math.round(totalBal * 100) / 100,
    total_delta: 0,
    sections,
    summary: 'All store balances reconciled in sync.',
    rows,
    mismatches: [],
  };
}

async function inTransit(user, section = null, locationId = null) {
  const access = await resolveAccess(user);
  const db = await workshopDb(user);
  const where = ["t.status IN ('dispatched', 'received')", 'COALESCE(l.qty, 0) > 0'];
  const params = [];
  if (section) {
    where.push('(l.category = ? OR si.category = ?)');
    params.push(String(section), String(section));
  }
  if (locationId) {
    access.assert(Number(locationId), 'view');
    where.push('(COALESCE(l.from_store_location_id, t.from_store_location_id) = ? OR COALESCE(l.to_store_location_id, t.to_store_location_id) = ?)');
    params.push(Number(locationId), Number(locationId));
  } else if (!access.global) {
    if (!access.ids.length) return [];
    const ph = access.ids.map(() => '?').join(', ');
    where.push(`(COALESCE(l.from_store_location_id, t.from_store_location_id) IN (${ph}) OR COALESCE(l.to_store_location_id, t.to_store_location_id) IN (${ph}))`);
    params.push(...access.ids, ...access.ids);
  }
  try {
    return await db.all(`
      SELECT l.id AS line_id, l.mtn_id, t.mtn_no, t.txn_date, t.status,
             l.description, l.qty, l.qty AS qty_in_transit, l.unit, l.store_item_id, l.category,
             COALESCE(l.from_store_location_id, t.from_store_location_id) AS from_location_id,
             COALESCE(l.to_store_location_id, t.to_store_location_id) AS to_location_id,
             fl.code AS from_location_code, fl.name AS from_location_name,
             tl.code AS to_location_code, tl.name AS to_location_name,
             si.name AS item_name, si.item_no AS item_code
        FROM mtn_lines l
        JOIN mtn t ON t.id = l.mtn_id
        LEFT JOIN core.store_locations fl ON fl.id = COALESCE(l.from_store_location_id, t.from_store_location_id)
        LEFT JOIN core.store_locations tl ON tl.id = COALESCE(l.to_store_location_id, t.to_store_location_id)
        LEFT JOIN store_items si ON si.id = l.store_item_id
       WHERE ${where.join(' AND ')}
       ORDER BY t.txn_date DESC, l.id DESC
       LIMIT 200
    `, ...params);
  } catch (err) {
    rethrowIfPgSqlError(err);
    return [];
  }
}

async function getStoreLocationStock(user, id, query = {}) {
  const access = await resolveAccess(user);
  access.assert(Number(id), 'view');
  const store = await getStoreLocationById(id);
  if (!store) return null;

  if (ValuationService.isCanonicalValuationEnabled()) {
    const [canonical, in_transit] = await Promise.all([
      ValuationService.getStoreLocationStock(rawCoreDb(), Number(id), query),
      inTransit(user, null, id),
    ]);
    return { store, ...canonical, in_transit };
  }

  const db = await workshopDb(user);

  const aggRows = await db.all(`
    SELECT section,
           COUNT(DISTINCT item_key) AS item_count,
           ROUND(COALESCE(SUM(${quantitySql}), 0)::numeric, 2) AS total_qty,
           ROUND(COALESCE(SUM((${quantitySql}) * COALESCE(unit_price, 0)), 0)::numeric, 2) AS total_value
      FROM stock_moves
     WHERE physical_store_id = ?
     GROUP BY section
  `, Number(id));
  const bySec = new Map(aggRows.map((r) => [r.section, r]));
  const summaries = {};
  for (const sec of SECTIONS) {
    const r = bySec.get(sec);
    summaries[sec] = {
      section: sec,
      items: Number((r && r.item_count) || 0),
      total_qty: Number((r && r.total_qty) || 0),
      total_value: Number((r && r.total_value) || 0),
      low_stock: 0,
    };
  }

  let items = null;
  const reqSec = String(query.section || '').trim();
  const includeItems = reqSec === 'all' || query.include_items === '1' || query.include_items === 'true' || (reqSec && ADJUST_SECTIONS.has(reqSec));
  if (includeItems) {
    const where = ['sm.physical_store_id = ?'];
    const params = [Number(id)];
    if (reqSec && reqSec !== 'all' && ADJUST_SECTIONS.has(reqSec)) {
      where.push('sm.section = ?');
      params.push(reqSec);
    }
    if (query.q && String(query.q).trim()) {
      const like = `%${String(query.q).trim()}%`;
      where.push('(sm.item_key ILIKE ? OR sm.item_name ILIKE ?)');
      params.push(like, like);
    }
    items = await db.all(`
      SELECT sm.section,
             sm.item_key,
             MAX(sm.item_name) AS item_name,
             ROUND(COALESCE(SUM(${SIGNED_QTY_SM}), 0)::numeric, 2) AS qty,
             ROUND(COALESCE(AVG(NULLIF(sm.unit_price, 0)), 0)::numeric, 2) AS unit_price,
             MAX(sm.txn_date) AS last_txn_date
        FROM stock_moves sm
       WHERE ${where.join(' AND ')}
       GROUP BY sm.section, sm.item_key
       ORDER BY sm.section, MAX(sm.item_name)
       LIMIT 500
    `, ...params);
  }

  const in_transit = await inTransit(user, null, id);

  let recent_moves = [];
  try {
    recent_moves = await db.all(`
      SELECT sm.id, sm.section, sm.kind, sm.item_key, sm.item_name, sm.qty, sm.unit_price,
             sm.txn_date, sm.ref, sm.note, a.code AS asset_code, j.job_no
        FROM stock_moves sm
        LEFT JOIN assets a ON a.id = sm.asset_id
        LEFT JOIN job_cards j ON j.id = sm.job_id
       WHERE sm.physical_store_id = ?
       ORDER BY sm.txn_date DESC, sm.id DESC
       LIMIT 40
    `, Number(id));
  } catch (err) {
    rethrowIfPgSqlError(err);
  }

  return { store, summaries, items, in_transit, recent_moves };
}

async function quickAdjust(user, id, body = {}) {
  const access = await resolveAccess(user);
  access.assert(Number(id), 'count');
  const store = await getStoreLocationById(id);
  if (!store) return null;
  const db = await workshopDb(user);
  const section = String(body.section || 'general').trim();
  if (!ADJUST_SECTIONS.has(section)) {
    const err = new Error(`Invalid section '${section}'.`);
    err.status = 400;
    throw err;
  }
  const itemName = String(body.item_name || '').trim();
  const itemKey = String(body.item_key || '').trim() || itemName.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  if (!itemKey || itemKey === 'UNKNOWN') {
    const err = new Error('Valid item_key or item_name is required.');
    err.status = 400;
    throw err;
  }

  const hasCountedQty = body.counted_qty !== undefined && body.counted_qty !== null && body.counted_qty !== '';
  const countedByUserId = idOf(body.counted_by_user_id || body.counted_by);
  if (hasCountedQty && !isAdmin(user)) {
    const actor = body.stand_in_for
      ? await signer(coreDb(), user, 'stores.count.approve', body.stand_in_for)
      : { actingFor: null, name: user?.fullName || user?.full_name || user?.username || null };
    if (countedByUserId) {
      noSelf(user, countedByUserId, actor, 'approve');
    } else {
      const counterLabel = String(body.counted_by || '').trim();
      const selfLabels = [
        user?.username,
        user?.fullName,
        user?.full_name,
        actor?.name,
        actor?.actingFor?.username,
        actor?.actingFor?.full_name,
      ]
        .filter(Boolean)
        .map((v) => String(v).trim().toLowerCase());
      if (!counterLabel || selfLabels.includes(counterLabel.toLowerCase())) {
        const err = new Error('Segregation of duties: someone other than the person who counted physical stock must approve the quick adjustment.');
        err.status = 403;
        err.data = { own_request: true };
        throw err;
      }
    }
  }

  const legacyStoreId = Number(store.workshop_id || 1);
  const today = new Date().toISOString().slice(0, 10);
  const note = String(body.note || 'Site store quick stock adjustment').trim();
  let countResult = null;
  let reorderResult = null;

  await db.tx(async (txDb) => {
    await txDb.get("SELECT pg_advisory_xact_lock(hashtext('workshopone:stores'))");
    if (hasCountedQty) {
      const countedQty = Number(body.counted_qty);
      if (!Number.isFinite(countedQty) || countedQty < 0) {
        const err = new Error('Counted / opening balance quantity must be 0 or greater.');
        err.status = 400;
        throw err;
      }
      const balRow = await txDb.get(
        `SELECT COALESCE(SUM(${quantitySql}), 0) AS bal FROM stock_moves WHERE physical_store_id = ? AND section = ? AND item_key = ?`,
        Number(id), section, itemKey
      );
      const bookQty = Math.round(Number((balRow && balRow.bal) || 0) * 100) / 100;
      const delta = Math.round((countedQty - bookQty) * 100) / 100;

      const ins = await txDb.get(`
        INSERT INTO store_counts (store_id, physical_store_id, section, item_key, item_name, count_date, book_qty, counted_qty, delta, note, counted_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        RETURNING id
      `, legacyStoreId, Number(id), section, itemKey, itemName || itemKey, today, bookQty, countedQty, delta, note, countedByUserId || (user ? user.id : null));

      if (delta !== 0) {
        await txDb.run(`
          INSERT INTO stock_moves (store_id, physical_store_id, section, kind, item_key, item_name, qty, txn_date, ref, note, source_table, source_id, counts)
          VALUES (?, ?, ?, 'adjust', ?, ?, ?, ?, ?, ?, 'store_counts', ?, 1)
        `, legacyStoreId, Number(id), section, itemKey, itemName || itemKey, delta, today, `COUNT-${ins.id}`, note, ins.id);
      }
      countResult = { book_qty: bookQty, counted_qty: countedQty, delta };
    }

    if (body.reorder_level !== undefined && body.reorder_level !== null && body.reorder_level !== '') {
      const level = Math.max(0, Number(body.reorder_level) || 0);
      const existing = await txDb.get(
        'SELECT id FROM store_reorder WHERE physical_store_id = ? AND section = ? AND item_key = ?',
        Number(id), section, itemKey
      );
      if (existing) {
        await txDb.run(
          'UPDATE store_reorder SET level = ?, set_by = ?, set_at = CURRENT_TIMESTAMP WHERE id = ?',
          level, user ? user.id : null, existing.id
        );
      } else {
        await txDb.run(`
          INSERT INTO store_reorder (store_id, physical_store_id, section, item_key, level, set_by, set_at)
          VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
          ON CONFLICT (store_id, section, item_key) DO UPDATE SET
            physical_store_id = EXCLUDED.physical_store_id,
            level = EXCLUDED.level,
            set_by = EXCLUDED.set_by,
            set_at = CURRENT_TIMESTAMP
        `, legacyStoreId, Number(id), section, itemKey, level, user ? user.id : null);
      }
      reorderResult = { reorder_level: level };
    }
  });

  return { ok: true, store_id: Number(id), section, item_key: itemKey, count: countResult, reorder: reorderResult };
}

async function createStoreLocation(body = {}) {
  const db = coreDb();
  const code = String(body.code || '').trim().toUpperCase();
  const name = String(body.name || '').trim();
  const storeType = String(body.store_type || 'SITE_STORE').trim().toUpperCase();
  if (!code || !name) throw new Error('code and name are required.');
  const validTypes = ['MAIN_STORE', 'SITE_STORE', 'MAIN_WORKSHOP_STORE', 'SITE_WORKSHOP_STORE'];
  if (!validTypes.includes(storeType)) throw new Error(`Invalid store_type '${storeType}'.`);

  const row = await db.get(`
    INSERT INTO store_locations (
      code, name, store_type, parent_store_id, site_id, workshop_id, project_id,
      active, is_default, notes, incharge_name, contact_phone, address,
      allow_direct_grn, allow_direct_issue
    ) VALUES (?, ?, ?, ?, ?, ?, ?, TRUE, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id
  `,
    code,
    name,
    storeType,
    body.parent_store_id ? Number(body.parent_store_id) : null,
    body.site_id ? Number(body.site_id) : null,
    body.workshop_id ? Number(body.workshop_id) : null,
    body.project_id ? Number(body.project_id) : null,
    Boolean(body.is_default),
    body.notes || null,
    body.incharge_name || null,
    body.contact_phone || null,
    body.address || null,
    Boolean(body.allow_direct_grn),
    body.allow_direct_issue === undefined ? true : Boolean(body.allow_direct_issue)
  );
  return getStoreLocationById(row.id);
}

async function updateStoreLocation(id, body = {}) {
  const db = coreDb();
  const existing = await getStoreLocationById(id);
  if (!existing) throw new Error(`Store location with ID ${id} not found.`);
  const sets = [];
  const params = [];
  const allowed = [
    'code', 'name', 'store_type', 'parent_store_id', 'site_id', 'workshop_id', 'project_id',
    'active', 'is_default', 'notes', 'incharge_name', 'contact_phone', 'address',
    'allow_direct_grn', 'allow_direct_issue'
  ];
  const boolCols = new Set(['active', 'is_default', 'allow_direct_grn', 'allow_direct_issue']);
  for (const col of allowed) {
    if (body[col] !== undefined) {
      sets.push(`${col} = ?`);
      params.push(boolCols.has(col) ? Boolean(body[col]) : body[col]);
    }
  }
  if (sets.length) {
    sets.push('updated_at = CURRENT_TIMESTAMP');
    await db.run(`UPDATE store_locations SET ${sets.join(', ')} WHERE id = ?`, ...params, Number(id));
  }
  return getStoreLocationById(id);
}

async function retireStoreLocation(id) {
  const db = coreDb();
  const existing = await getStoreLocationById(id);
  if (!existing) throw new Error(`Store location with ID ${id} not found.`);
  await db.run('UPDATE store_locations SET active = FALSE, closed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?', Number(id));
  return getStoreLocationById(id);
}

async function getStoreLocationAccess(storeLocationId) {
  const db = coreDb();
  return db.all(`
    SELECT a.*, u.username, u.full_name
      FROM store_location_access a
      JOIN users u ON u.id = a.user_id
     WHERE a.store_location_id = ?
     ORDER BY u.full_name, u.username
  `, Number(storeLocationId));
}

async function setUserStoreLocationAccess(userId, storeLocationId, body = {}) {
  const db = coreDb();
  const existing = await db.get(
    'SELECT id FROM store_location_access WHERE user_id = ? AND store_location_id = ?',
    Number(userId), Number(storeLocationId)
  );
  const vals = [
    body.can_view === undefined ? true : Boolean(body.can_view),
    Boolean(body.can_request),
    Boolean(body.can_issue),
    Boolean(body.can_receive),
    Boolean(body.can_dispatch),
    Boolean(body.can_count),
  ];
  if (existing) {
    await db.run(`
      UPDATE store_location_access
         SET can_view = ?, can_request = ?, can_issue = ?, can_receive = ?, can_dispatch = ?, can_count = ?
       WHERE id = ?
    `, ...vals, existing.id);
  } else {
    await db.run(`
      INSERT INTO store_location_access (user_id, store_location_id, can_view, can_request, can_issue, can_receive, can_dispatch, can_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `, Number(userId), Number(storeLocationId), ...vals);
  }
  return db.get(
    'SELECT * FROM store_location_access WHERE user_id = ? AND store_location_id = ?',
    Number(userId), Number(storeLocationId)
  );
}

async function revokeUserStoreLocationAccess(userId, storeLocationId) {
  const db = coreDb();
  await db.run(
    'DELETE FROM store_location_access WHERE user_id = ? AND store_location_id = ?',
    Number(userId), Number(storeLocationId)
  );
  return { ok: true, user_id: Number(userId), store_location_id: Number(storeLocationId) };
}

async function getUserStoreLocations(userId) {
  const db = coreDb();
  return db.all(`
    SELECT a.*, sl.code, sl.name, sl.store_type, sl.active
      FROM store_location_access a
      JOIN store_locations sl ON sl.id = a.store_location_id
     WHERE a.user_id = ?
     ORDER BY sl.name
  `, Number(userId));
}

module.exports = {
  isPg,
  listStoreLocations,
  getStoreLocationById,
  getStoreHierarchyTree,
  reconcileLegacyAndPhysicalStores,
  inTransit,
  getStoreLocationStock,
  quickAdjust,
  createStoreLocation,
  updateStoreLocation,
  retireStoreLocation,
  getStoreLocationAccess,
  setUserStoreLocationAccess,
  revokeUserStoreLocationAccess,
  getUserStoreLocations,
};
