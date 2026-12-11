'use strict';

const { coreDb } = require('../runtime');
const { normalize, extractCode, missingAllocationQueries, missingAllocationResult } = require('../../lib/aliases');
const { toDbTime } = require('./authRepo');

const NUMERIC_TYPES = new Set([20, 21, 23, 700, 701, 1700]);

async function readAll(db, sql, params = []) {
  if (db.client === 'sqlite') return db.all(sql, params);
  const { rows, fields } = await db.query(sql, params);
  return rows.map((row) => Object.fromEntries(fields.map(({ name, dataTypeID }) => {
    const value = row[name];
    if (value == null) return [name, value];
    if (NUMERIC_TYPES.has(dataTypeID) || dataTypeID === 16) return [name, Number(value)];
    if (value instanceof Date) {
      if (dataTypeID === 1082) return [name, `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`];
      return [name, toDbTime(value.getTime())];
    }
    return [name, value];
  })));
}

async function readOne(db, sql, params) {
  if (db.client === 'sqlite') return db.get(sql, params);
  return (await readAll(db, sql, params))[0];
}

async function recordAlias(raw, { assetId = null, resolved = false, source = null } = {}, db = coreDb()) {
  const norm = normalize(raw);
  if (!norm) return null;
  const result = await db.run(`INSERT INTO core.asset_aliases AS al (raw_text, raw_norm, asset_id, resolved, hit_count, source)
    VALUES (?, ?, ?, ?, 1, ?)
    ON CONFLICT (raw_norm) DO UPDATE SET hit_count = al.hit_count + 1,
      asset_id = COALESCE(excluded.asset_id, al.asset_id),
      resolved = CASE WHEN excluded.resolved = 1 THEN 1 ELSE al.resolved END,
      updated_at = ${db.now()}`, [String(raw), norm, assetId, Number(resolved), source], { returning: 'id' });
  return Number(result.lastInsertRowid);
}

async function findAssetByNorm(norm, db) {
  const byCode = await readOne(db, 'SELECT id FROM core.assets WHERE code_norm = ? ORDER BY in_register DESC, id ASC LIMIT 1', [norm]);
  if (byCode) return { assetId: byCode.id, via: 'code_norm' };
  const byAlt = await readOne(db, `SELECT id FROM core.assets
    WHERE (UPPER(REPLACE(REPLACE(COALESCE(ec_code, ''), '-', ''), ' ', '')) = ?
      OR UPPER(REPLACE(REPLACE(COALESCE(registration, ''), '-', ''), ' ', '')) = ?)
      AND LOWER(COALESCE(status, 'active')) NOT IN ('scrapped', 'decommissioned', 'sold', 'disposed')
    ORDER BY in_register DESC, id ASC LIMIT 1`, [norm, norm]);
  return byAlt ? { assetId: byAlt.id, via: 'reg_or_ec' } : null;
}

async function resolveAsset(raw, { source = null, record = true } = {}, db = coreDb()) {
  const norm = normalize(raw);
  if (!norm) return { assetId: null, aliasId: null, resolved: false, via: 'empty' };
  const aliasAt = (key) => readOne(db, 'SELECT id, asset_id, resolved FROM core.asset_aliases WHERE raw_norm = ?', [key]);
  const bump = (assetId) => recordAlias(raw, { assetId, resolved: !!assetId, source }, db);
  const direct = await findAssetByNorm(norm, db);
  if (direct) return { ...direct, aliasId: record ? await bump(direct.assetId) : null, resolved: true };
  const alias = await aliasAt(norm);
  if (alias?.resolved && alias.asset_id) {
    if (record) await bump(alias.asset_id);
    return { assetId: alias.asset_id, aliasId: alias.id, resolved: true, via: 'alias' };
  }
  const token = normalize(extractCode(raw));
  if (token && token !== norm) {
    const match = await findAssetByNorm(token, db);
    if (match) return { assetId: match.assetId, aliasId: record ? await bump(match.assetId) : null, resolved: true, via: 'extracted_code' };
    const tokenAlias = await aliasAt(token);
    if (tokenAlias?.resolved && tokenAlias.asset_id) {
      return { assetId: tokenAlias.asset_id, aliasId: record ? await bump(tokenAlias.asset_id) : tokenAlias.id, resolved: true, via: 'extracted_alias' };
    }
  }
  return { assetId: null, aliasId: record ? await bump(null) : null, resolved: false, via: record ? 'pending' : 'unmatched' };
}

async function linkAlias(id, assetId, db, ws) {
  const existing = await readOne(db, 'SELECT * FROM core.asset_aliases WHERE id = ?', [id]);
  await db.run(`UPDATE core.asset_aliases SET asset_id = ?, resolved = 1, hit_count = hit_count + 1,
    updated_at = ${db.now()} WHERE id = ?`, [assetId, id]);
  if (existing?.raw_text) {
    const raw = String(existing.raw_text).trim();
    const norm = existing.raw_norm;
    const statements = [
      [`UPDATE ${ws.table('service_jobs')} SET asset_id = ? WHERE asset_id IS NULL AND (vehicle_label = ? OR vehicle_label = ?)`, [assetId, raw, norm]],
      // The PostgreSQL baseline has no legacy vehicle label on daily-work rows.
      ...(db.client === 'sqlite' ? [[`UPDATE ${ws.table('job_daily_work')} SET asset_id = ? WHERE asset_id IS NULL AND (vehicle = ? OR vehicle = ?)`, [assetId, raw, norm]]] : []),
      [`UPDATE ${ws.table('issues')} SET asset_id = ? WHERE asset_id IS NULL AND (purpose = ? OR purpose LIKE ?)`, [assetId, raw, `%${raw}%`]],
      [`UPDATE ${ws.table('job_requests')} SET asset_id = ? WHERE asset_id IS NULL AND (description LIKE ? OR description LIKE ?)`, [assetId, `%${raw}%`, `%${norm}%`]],
    ];
    try {
      for (const [sql, params] of statements) await db.run(sql, params);
    } catch (error) {
      // Partial SQLite schemas historically treated these backfills as best effort.
      if (db.client !== 'sqlite') throw error;
    }
  }
  return readOne(db, 'SELECT * FROM core.asset_aliases WHERE id = ?', [id]);
}

async function syncAssetCanonicalAliases(asset, source = 'manual', db = coreDb(), ws = db) {
  if (!asset?.id) return { linked: 0 };
  let linked = 0;
  const seen = new Set();
  for (const value of [asset.code, asset.registration, asset.ec_code]) {
    const raw = String(value ?? '').trim();
    const norm = normalize(raw);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    const pending = await readOne(db, 'SELECT id FROM core.asset_aliases WHERE raw_norm = ? AND resolved = 0', [norm]);
    if (pending) {
      await linkAlias(pending.id, asset.id, db, ws);
      linked++;
    }
    await recordAlias(raw, { assetId: asset.id, resolved: true, source }, db);
  }
  return { linked };
}

async function queryAliasQueue({ resolved, source, q, limit = 500 } = {}) {
  const db = coreDb();
  const clauses = [];
  const params = [];
  if (resolved != null && resolved !== '') { clauses.push('al.resolved = ?'); params.push(Number(resolved) ? 1 : 0); }
  if (source && String(source).trim()) { clauses.push('al.source = ?'); params.push(String(source).trim()); }
  if (q && String(q).trim()) {
    clauses.push(`al.raw_text ${db.client === 'postgres' ? 'ILIKE' : 'LIKE'} ?`);
    params.push(`%${String(q).trim()}%`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const capped = limit || 500;
  return readAll(db, `SELECT al.*, a.code AS asset_code FROM core.asset_aliases al
    LEFT JOIN core.assets a ON a.id = al.asset_id ${where}
    ORDER BY al.resolved ASC, al.updated_at DESC, al.hit_count DESC ${capped < 0 ? '' : 'LIMIT ?'}`,
  capped < 0 ? params : [...params, capped]);
}

async function getMissingAllocations(user, ws) {
  const core = coreDb();
  const queries = missingAllocationQueries(user, ws.table, core.table);
  const rows = await Promise.all(Object.entries(queries).map(async ([key, sql]) => [key, await readAll(ws, sql)]));
  return missingAllocationResult(Object.fromEntries(rows));
}

module.exports = { readAll, readOne, recordAlias, resolveAsset, syncAssetCanonicalAliases, linkAlias, queryAliasQueue, getMissingAllocations };
