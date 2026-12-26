'use strict';

const { createHash } = require('node:crypto');
const { workshopDb } = require('../runtime');
const { chainKey } = require('../../lib/idempotency');

const CORE = new Set(`assets asset_aliases asset_moves projects sites workshops users user_roles roles
  approval_limits user_approval_limits role_capabilities stand_in_delegations audit_log products store_locations
  fleet_asset_assignments fuel_issues fuel_tanks fleet_bills lubricant_aliases product_prices outsourcing_requests outsourcing_vendors
  outsourcing_cost_links settings dual_auth_requests`.split(/\s+/));
const NUMERIC = new Set([16, 20, 21, 23, 700, 701, 1700]);

function repository(db, schema) {
  const pg = db.client === 'postgres';
  const table = (name) => db.withSchema(name === 'idempotency_keys' ? 'public' : CORE.has(name) ? 'core' : schema).table(name);
  // Only static SQL from this module and the Job Card helpers reaches this boundary.
  // Qualify relation names without changing aliases, literals, or already qualified names.
  const qualify = (sql) => pg ? sql.replace(
    /'(?:''|[^'])*'|\b(FROM|JOIN|UPDATE|INTO|LOCK TABLE)\s+([a-z_][a-z_\d]*)(?![.\w])/gi,
    (match, keyword, name) => !name || ['set', 'of', 'excluded', 'select', 'lateral'].includes(name.toLowerCase())
      ? match : `${keyword} ${table(name.toLowerCase())}`,
  ) : sql;
  async function all(sql, ...params) {
    if (!pg) return db.all(sql, params);
    const { rows, fields } = await db.query(qualify(sql), params);
    return rows.map((row) => Object.fromEntries(fields.map(({ name, dataTypeID }) => {
      const value = row[name];
      if (value != null && NUMERIC.has(dataTypeID)) return [name, Number(value)];
      if (value instanceof Date) return [name, dataTypeID === 1082
        ? value.toISOString().slice(0, 10) : value.toISOString().replace('T', ' ').slice(0, 19)];
      return [name, value];
    })));
  }
  const get = pg ? async (sql, ...params) => (await all(sql, ...params))[0] : (sql, ...params) => db.get(sql, params);
  const run = async (sql, ...params) => {
    const insert = /^\s*INSERT\s+(?:OR IGNORE\s+)?INTO\s+(\w+)/i.exec(sql);
    const returning = pg && insert && !['settings', 'idempotency_keys'].includes(insert[1]) ? { returning: 'id' } : undefined;
    const result = await db.run(qualify(sql), params, returning);
    return { ...result, lastInsertRowid: result.lastInsertRowid == null ? null : Number(result.lastInsertRowid) };
  };
  const tx = (fn) => db.withTransaction((connection) => fn(repository(connection, schema)));
  const forUpdate = pg ? ' FOR UPDATE' : '';
  const now = () => db.now();
  const repo = { all, get, run, tx, now, table, schema, forUpdate, client: db.client,
    audit: ({ userId, entity, entityId, action, before, after, reason }) => run(`INSERT INTO audit_log
      (user_id, entity, entity_id, action, before_json, after_json, reason) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    userId ?? null, entity, entityId ?? null, action, before == null ? null : JSON.stringify(before),
    after == null ? null : JSON.stringify(after), reason ?? null),
    async mutation(req, action, work) {
      return tx(async (connection) => {
        const key = chainKey(req);
        if (!key) return work(connection);
        const scope = `${schema}:${req.user.id}:${action}`;
        const fingerprint = createHash('sha256').update(JSON.stringify([scope, req.params, req.body || {}])).digest('hex');
        const expired = pg ? "NOW() - INTERVAL '7 days'" : "datetime('now', '-7 days')";
        const keys = table('idempotency_keys');
        await connection.run(`DELETE FROM ${keys} WHERE key = ? AND created_at < ${expired}`, key);
        const claim = await connection.run(`INSERT INTO ${keys} (key, user_id, action, status)
          VALUES (?, ?, ?, 'pending') ON CONFLICT (key) DO NOTHING`, key, req.user.id, `job:${fingerprint}`);
        if (!claim.changes) {
          const previous = await connection.get(`SELECT * FROM ${keys} WHERE key = ?`, key);
          if (previous?.action === `job:${fingerprint}` && previous.status === 'completed') {
            return { status: Number(previous.response_code), body: JSON.parse(previous.response_body), replayed: true };
          }
          return { status: 409, body: { error: 'Idempotency key was already used for a different request or is pending' } };
        }
        const result = await work(connection);
        await connection.run(`UPDATE ${keys} SET status = 'completed', response_code = ?, response_body = ?, updated_at = ${now()} WHERE key = ?`,
          result.status || 200, JSON.stringify(result.body), key);
        return result;
      });
    },
  };
  return repo;
}

async function forUser(user) {
  // Initialize the legacy schema and split context before opening a SQLite adapter.
  if (require('../adapter').clientName === 'sqlite') require('..');
  const db = await workshopDb(user);
  return repository(db, db.schema);
}

module.exports = { forUser };
