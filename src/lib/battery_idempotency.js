'use strict';

const { createHash } = require('node:crypto');
const { middleware, batteryKey } = require('./idempotency');

function fingerprint(action, req) {
  return `${action}:${createHash('sha256').update(JSON.stringify([req.params, req.body || {}])).digest('hex')}`;
}

function batteryIdempotency(action, options = {}) {
  return middleware((req) => fingerprint(action, req), batteryKey, {
    ...options,
    actionConflict: true,
  });
}

// Battery routes own their transaction. A competing insert waits for the first request's
// commit (or rollback), so neither a pending claim nor a partial event can become visible.
async function transact(db, req, operation, work) {
  return db.withTransaction(async (tx) => {
    const key = batteryKey(req);
    if (!key) return work(tx);

    const table = tx.withSchema('public').table('idempotency_keys');
    const workshop = tx.schema || null;
    const action = fingerprint(workshop ? `${workshop}:${operation}` : operation, req);
    const expired = `${tx.now()} - INTERVAL '7 days'`;
    const stale = `${tx.now()} - INTERVAL '60 seconds'`;
    await tx.run(`DELETE FROM ${table} WHERE key = ? AND (created_at < ${expired}
      OR (status IN ('pending', 'in_flight') AND created_at < ${stale}))`, [key]);
    const claim = await tx.run(`INSERT INTO ${table} (key, user_id, action, status)
      VALUES (?, ?, ?, 'pending') ON CONFLICT (key) DO NOTHING`, [key, req.user.id, action]);
    if (!claim.changes) {
      const row = await tx.get(`SELECT action, status, response_code, response_body FROM ${table} WHERE key = ?`, [key]);
      if (row.action !== action) return { status: 409, body: { error: 'Idempotency key was already used for a different battery operation' } };
      if (row.status === 'completed' && row.response_code != null) {
        return { status: Number(row.response_code), body: JSON.parse(row.response_body), replayed: true };
      }
      return { status: 409, body: { error: 'A request with this idempotency key is currently processing', idempotency_key: key } };
    }

    const result = await work(tx);
    await tx.run(`UPDATE ${table} SET status = 'completed', response_code = ?, response_body = ?, updated_at = ${tx.now()}
      WHERE key = ?`, [result.status, JSON.stringify(result.body), key]);
    return result;
  });
}

module.exports = batteryIdempotency;
module.exports.transact = transact;
