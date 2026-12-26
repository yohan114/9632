'use strict';

const { createHash } = require('node:crypto');
const { workshopDb } = require('../runtime');
const { clientName } = require('../adapter');
const { readAll, readOne } = require('./assetsRepo');
const { chainKey } = require('../../lib/idempotency');

const shared = new Set(`users roles user_roles role_capabilities approval_limits stand_in_delegations
  store_locations store_location_access store_location_mappings workshops assets asset_aliases asset_moves
  item_categories products lubricant_aliases product_prices projects audit_log tb_specs settings`.split(/\s+/));

function requestAction(req, scope, action) {
  const fingerprint = createHash('sha256').update(JSON.stringify([scope, req.user.id, action, req.params, req.body])).digest('hex');
  return `stores:${fingerprint}`;
}

function replay(previous, action, legacyAction, userId) {
  if (previous?.status === 'completed' && (previous.action === action ||
      (previous.action === legacyAction && Number(previous.user_id) === userId))) {
    return { status: Number(previous.response_code), body: JSON.parse(previous.response_body), replayed: true };
  }
  return { status: 409, body: { error: 'Idempotency key was already used for a different request or is pending' } };
}

function repository(db, schema) {
  const pg = db.client === 'postgres';
  const table = (name) => db.withSchema(name === 'idempotency_keys' ? 'public' : shared.has(name) ? 'core' : schema).table(name);
  // Only SQL authored by Stores and its costing helpers reaches this boundary.
  const qualify = (sql) => pg ? sql.replace(
    /'(?:''|[^'])*'|\b(FROM|JOIN|INTO|UPDATE)\s+([a-z_][a-z_\d]*)(?![.\w])/gi,
    (match, clause, name) => !name || ['set', 'of', 'excluded', 'select', 'lateral'].includes(name.toLowerCase())
      ? match : `${clause} ${table(name)}`,
  ) : sql;
  const repo = {
    schema, client: db.client, table, now: () => db.now(),
    coreDb: () => db.withSchema('core'),
    forWorkshop: (name) => repository(db.withSchema(name), name),
    get: (sql, ...args) => readOne(db, qualify(sql), args),
    all: (sql, ...args) => readAll(db, qualify(sql), args),
    run: (sql, ...args) => db.run(qualify(sql), args),
    tx: (work) => db.withTransaction((connection) => work(repository(connection, schema))),
    async insert(sql, ...args) {
      return Number((await db.run(qualify(sql), args, { returning: 'id' })).lastInsertRowid);
    },
    // Keep document numbering, cross-document pricing and shelf checks in one lock order.
    // A transfer or price change can touch several shelves and job cards.
    async mutation(req, action, work) {
      return db.withTransaction(async (connection) => {
        const tx = repository(connection, schema);
        if (pg) await tx.get("SELECT pg_advisory_xact_lock(hashtext('workshopone:stores'))");
        const key = chainKey(req);
        if (!key) return work(tx);
        const operation = requestAction(req, schema, action);
        const expired = pg ? "NOW() - INTERVAL '7 days'" : "datetime('now', '-7 days')";
        await tx.run(`DELETE FROM idempotency_keys WHERE key = ? AND created_at < ${expired}`, key);
        const claim = await tx.run(`INSERT INTO idempotency_keys (key, user_id, action, status)
          VALUES (?, ?, ?, 'pending') ON CONFLICT (key) DO NOTHING`, key, req.user.id, operation);
        if (!claim.changes) return replay(await tx.get('SELECT * FROM idempotency_keys WHERE key = ?', key), operation, action, req.user.id);
        const result = await work(tx);
        await tx.run(`UPDATE idempotency_keys SET status = 'completed', response_code = ?, response_body = ?,
          updated_at = ${tx.now()} WHERE key = ?`, result.status || 200, JSON.stringify(result.body), key);
        return result;
      });
    },
    audit: (user, entity, id, action, after, reason = null) => repo.run(`INSERT INTO audit_log
      (user_id, entity, entity_id, action, after_json, reason) VALUES (?, ?, ?, ?, ?, ?)`,
    user.id, entity, id, action, JSON.stringify(after), reason),
  };
  return repo;
}

async function forUser(user) {
  if (clientName === 'sqlite') require('..');
  const db = await workshopDb(user);
  return repository(db, db.schema);
}

// The legacy SQLite stock helpers must run on the same synchronous connection as their
// callers. An adapter transaction on another connection cannot include those writes.
function sqliteMutation(req, action, work) {
  const { db, get, run } = require('..');
  const key = chainKey(req);
  if (!key) return work();
  const operation = requestAction(req, db.name, action);
  return db.transaction(() => {
    run("DELETE FROM idempotency_keys WHERE key = ? AND created_at < datetime('now', '-7 days')", key);
    const previous = get('SELECT * FROM idempotency_keys WHERE key = ?', key);
    if (previous) return replay(previous, operation, action, req.user.id);
    const result = work();
    if (result.status < 400) {
      run(`INSERT INTO idempotency_keys (key, user_id, action, status, response_code, response_body)
        VALUES (?, ?, ?, 'completed', ?, ?)`, key, req.user.id, operation, result.status, JSON.stringify(result.body));
    }
    return result;
  }).immediate();
}

function sendResult(res, result) {
  if (result.replayed) res.setHeader('Idempotent-Replayed', 'true');
  return res.status(result.status || 200).json(result.body);
}

module.exports = { clientName, forUser, sqliteMutation, sendResult };
