'use strict';

const { handlers } = require('./fluidsRepo');
const { resolveAsset } = require('./assetsRepo');
const config = require('../../config');

function itemKey(name) {
  return String(name || '').toUpperCase().replace(/\([^)]*\)/g, ' ').replace(/[^A-Z0-9]/g, '') || 'UNKNOWN';
}

const storeColumn = (column) => `COALESCE(${column}, (SELECT id FROM workshops WHERE is_default = TRUE ORDER BY id LIMIT 1))`;
const countRefusal = 'Stock is kept in more than one store. Use the store stock count instead.';

module.exports = handlers('oil', (repo) => {
  const { get, all, run } = repo;
  const currentBalance = async (productId) => (await get(
    'SELECT balance_after FROM stock_ledger WHERE product_id = ? ORDER BY id DESC LIMIT 1', productId,
  ))?.balance_after ?? 0;
  const allBalances = async () => {
    const sql = repo.client === 'postgres'
      ? 'SELECT DISTINCT ON (product_id) product_id, balance_after::double precision AS balance_after FROM stock_ledger ORDER BY product_id, id DESC'
      : 'SELECT product_id, balance_after FROM stock_ledger WHERE id IN (SELECT MAX(id) FROM stock_ledger GROUP BY product_id)';
    const rows = await all(sql);
    return new Map(rows.map((r) => [Number(r.product_id), Number(r.balance_after) || 0]));
  };
  const multiStore = async () => (await get('SELECT COUNT(*) AS n FROM workshops WHERE own_store = TRUE AND active = TRUE')).n > 1;
  async function entryStore(user, jobId, date) {
    const job = jobId ? await get('SELECT workshop_id, type, issue_store_location_id FROM job_cards WHERE id = ?', jobId) : null;
    if (job?.type === 'fabrication') return job.issue_store_location_id || 1;
    const home = job?.workshop_id || user.workshop_id || user.activeWorkshopId || null;
    const workshop = home ? await get('SELECT id, own_store, store_opened, uses_store FROM workshops WHERE id = ?', home) : null;
    if (workshop?.own_store && (!workshop.store_opened || workshop.store_opened <= date)) return workshop.id;
    return workshop?.uses_store || (await get('SELECT id FROM workshops WHERE is_default = TRUE ORDER BY id LIMIT 1'))?.id || 1;
  }
  async function ownStore(user) {
    if (repo.client === 'sqlite') return require('../../lib/scope').ownStore(user);
    if (!user || user.isAllSitesMode || user.roles?.includes('admin')) return null;
    return await multiStore() ? entryStore(user, null, new Date().toISOString().slice(0, 10)) : null;
  }
  async function storeFilter(user, column) {
    const store = await ownStore(user);
    return store == null ? { sql: '', params: [] } : { sql: `${storeColumn(column)} = ?`, params: [store] };
  }
  async function shelf(store) {
    const moves = await all(`SELECT item_key, ROUND(COALESCE(SUM(CASE WHEN counts = 0 THEN 0
      WHEN kind IN ('in', 'opening', 'adjust') THEN qty ELSE -qty END), 0), 2) AS balance
      FROM stock_moves WHERE section = 'oil' AND ${storeColumn('store_id')} = ? GROUP BY item_key`, store);
    const levels = await all("SELECT item_key, level FROM store_reorder WHERE store_id = ? AND section = 'oil'", store);
    return { balances: new Map(moves.map((r) => [r.item_key, r.balance])), levels: new Map(levels.map((r) => [r.item_key, r.level])) };
  }
  async function onOwnShelf(user, rows) {
    const store = await ownStore(user);
    if (!store) {
      if (repo.client === 'postgres' && rows.length) {
        const balMap = await allBalances();
        for (const row of rows) {
          row.stock_qty = balMap.get(Number(row.id)) ?? 0;
          if ('total_value' in row) row.total_value = Math.round(row.stock_qty * row.unit_price * 100) / 100;
        }
      }
      return rows;
    }
    const { balances, levels } = await shelf(store);
    for (const row of rows) {
      const key = itemKey(row.code || row.name);
      row.stock_qty = balances.get(key) || 0;
      row.reorder_level = levels.get(key) || 0;
      if ('total_value' in row) row.total_value = Math.round(row.stock_qty * row.unit_price * 100) / 100;
    }
    return rows;
  }
  async function forecast(user) {
    const windowDays = config.forecastWindowDays;
    const lowStockDays = config.lowStockDays;
    const since = new Date(Date.now() - windowDays * 86400000).toISOString().slice(0, 10);
    const store = await ownStore(user);
    const [position, productRows, consRows, balMap] = await Promise.all([
      store ? shelf(store) : Promise.resolve(null),
      all('SELECT * FROM products ORDER BY name'),
      all(`SELECT product_id, COALESCE(SUM(ABS(qty)), 0) AS consumption
             FROM stock_ledger
            WHERE kind = 'issue' AND txn_date >= ? AND COALESCE(voided, FALSE) = FALSE${store ? ` AND ${storeColumn('store_id')} = ?` : ''}
            GROUP BY product_id`, since, ...(store ? [store] : [])),
      store ? Promise.resolve(null) : allBalances(),
    ]);
    const consMap = new Map(consRows.map((r) => [Number(r.product_id), Number(r.consumption) || 0]));
    const products = [];
    for (const p of productRows) {
      const consumption = consMap.get(Number(p.id)) || 0;
      const key = itemKey(p.code || p.name);
      const balance = position ? position.balances.get(key) || 0 : (balMap.get(Number(p.id)) ?? 0);
      const reorder = position ? position.levels.get(key) || 0 : p.reorder_level;
      const rate = consumption / windowDays;
      const cover = rate > 0 ? balance / rate : null;
      const low = (cover != null && cover <= lowStockDays) || (reorder > 0 && balance <= reorder);
      products.push({ product_id: p.id, id: p.id, name: p.name, unit: p.unit, balance, reorder_level: reorder,
        consumption_window: consumption, daily_rate: Math.round(rate * 100) / 100,
        days_of_cover: cover == null ? null : Math.round(cover), low, suggested_reorder: low });
    }
    products.sort((a, b) => Number(b.low) - Number(a.low) || (a.days_of_cover ?? Infinity) - (b.days_of_cover ?? Infinity));
    return { window_days: windowDays, low_stock_days: lowStockDays, products };
  }
  async function syncLedger(id) {
    const row = await get(`SELECT s.*, p.code, p.name FROM stock_ledger s JOIN products p ON p.id = s.product_id
      WHERE s.id = ? AND s.source_issue_id IS NULL AND s.mtn_id IS NULL AND s.mtn_no IS NULL
      AND COALESCE(s.consumer, '') <> 'Site Transfer'`, id);
    if (!row) return;
    const kind = { adjustment: 'adjust', opening: 'opening', issue: 'out' }[row.kind] || 'in';
    const opening = await get("SELECT * FROM stock_opening WHERE section = 'oil'");
    const cutoff = opening?.mode === 'cutover' ? opening.cutover : null;
    await run(`INSERT INTO stock_moves (section, kind, item_key, item_name, qty, unit_price, txn_date,
      asset_id, job_id, ref, note, source_table, source_id, store_id, physical_store_id, counts)
      VALUES ('oil', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'stock_ledger', ?, ?, ?, ?)`, kind,
    itemKey(row.code || row.name), row.name, kind === 'adjust' ? row.qty : Math.abs(row.qty), row.unit_price,
    row.txn_date, row.asset_id, row.job_id, row.mr_no, row.consumer, row.id, row.store_id, row.physical_store_id,
    Number(!cutoff || row.txn_date >= cutoff));
  }
  async function siteAtDate(assetId, date, { explicitProjectId, jobCardId }) {
    if (repo.client === 'sqlite') return require('../../lib/site_attribution').resolveSiteAtDate(assetId, date, { explicitProjectId, jobCardId });
    if (explicitProjectId > 0) return { project_id: explicitProjectId, project_id_source: 'explicit' };
    const job = jobCardId ? await get('SELECT project_id FROM job_cards WHERE id = ?', jobCardId) : null;
    if (job?.project_id) return { project_id: job.project_id, project_id_source: 'parent_jc' };
    const assignment = assetId ? await get(`SELECT project_id FROM fleet_asset_assignments WHERE asset_id = ?
      AND project_id IS NOT NULL AND start_date <= ? AND (end_date IS NULL OR end_date >= ?)
      ORDER BY start_date DESC, id DESC LIMIT 1`, assetId, date, date) : null;
    return { project_id: assignment?.project_id ?? null, project_id_source: assignment ? 'assignment_history' : null };
  }
  return { ...repo, ownStore, storeFilter, onOwnShelf, currentBalance, allBalances, forecast, entryStore, syncLedger, siteAtDate,
    resolveAsset: (raw, options) => resolveAsset(raw, options, repo.coreDb()),
    wholeCountRefusal: async () => await multiStore() ? countRefusal : null,
    companyCountsRefusal: async (user) => await ownStore(user) && await multiStore() ? countRefusal : null,
    catalogue: () => all('SELECT id, code, name, category, unit, unit_price FROM products WHERE COALESCE(active, TRUE) = TRUE ORDER BY code, name'),
    unresolvedAliases: (limit) => all('SELECT * FROM lubricant_aliases WHERE resolved = 0 ORDER BY hit_count DESC, raw_text LIMIT ?', limit),
    notLubricantAliases: (limit) => all('SELECT * FROM lubricant_aliases WHERE resolved = 1 AND product_id IS NULL ORDER BY hit_count DESC, raw_text LIMIT ?', limit),
    async setAlias(id, productId, username, { reset }) {
      await run(`UPDATE lubricant_aliases SET product_id = ?, resolved = ?, source = COALESCE(?, source),
        updated_at = datetime('now') WHERE id = ?`, reset ? null : productId, reset ? 0 : 1,
      username ? `${reset ? 'reopened' : 'resolved'}:${username}` : null, id);
      return get('SELECT * FROM lubricant_aliases WHERE id = ?', id);
    },
  };
});
