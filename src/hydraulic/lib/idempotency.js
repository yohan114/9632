'use strict';

/**
 * Idempotency tracking and replay protection for Hydraulic financial mutations (PostgreSQL 16+).
 *
 * Scenarios:
 *   T04: Replay finalize/receipt/refund/procurement command with identical key -> returns
 *        cached original response, 0 side effects.
 *   T05: Replay same key with modified body -> HTTP 409 IDEMPOTENCY_PAYLOAD_MISMATCH.
 *   Concurrent duplicate key races: serialized via transaction-scoped PostgreSQL advisory lock
 *   (`pg_advisory_xact_lock`) AND defensive handling of `23505` on `uidx_hyd_idempotency_key`
 *   so duplicate concurrent callers receive clean replay/mismatch responses rather than 500s.
 */

const crypto = require('crypto');

function hashPayload(body) {
  if (body == null) return '';
  const str = typeof body === 'string' ? body : JSON.stringify(body);
  return crypto.createHash('sha256').update(str).digest('hex');
}

function isUniqueViolation(err) {
  if (!err) return false;
  if (String(err.code || '') === '23505') return true;
  return /unique constraint|uidx_hyd_idempotency_key|SQLITE_CONSTRAINT_UNIQUE/i.test(String(err.message || ''));
}

async function lockIdempotencyKeyAsync(tx, key) {
  if (!key || !tx || !tx.supportsAdvisoryLock) return;
  await tx.query('SELECT pg_advisory_xact_lock(hashtext(?))', [`hyd_idem:${String(key)}`]);
}

/**
 * PostgreSQL async idempotency lookup (T04 / T05). Participates in the active transaction
 * when `conn` is supplied.
 */
async function checkIdempotencyAsync(key, actorId, reqBody, conn = null) {
  if (!key) return { match: false };
  const c = conn || require('../db');
  const rows = await c.query('SELECT * FROM IdempotencyKeys WHERE IdempotencyKey = ?', [String(key)]);
  const row = rows && rows[0];
  if (!row) return { match: false };

  const currentHash = hashPayload(reqBody);
  if (row.RequestHash !== currentHash) {
    return { match: true, mismatch: true };
  }

  let body = row.ResponseBody;
  try {
    body = JSON.parse(row.ResponseBody);
  } catch (_) {}

  return {
    match: true,
    mismatch: false,
    cached: {
      status: Number(row.ResponseCode) || 200,
      body,
    },
  };
}

/**
 * PostgreSQL async idempotency persistence participating in the active transaction (`conn`).
 * Handles concurrent duplicate keys via `ON CONFLICT (IdempotencyKey) DO NOTHING` so an
 * existing committed record is never silently overwritten and never aborts the transaction.
 */
async function recordIdempotencyAsync(key, actorId, operation, reqBody, responseCode, responseBody, conn = null) {
  if (!key) return { stored: false };
  const c = conn || require('../db');
  const hash = hashPayload(reqBody);
  const bodyStr = typeof responseBody === 'string' ? responseBody : JSON.stringify(responseBody);
  const expiresAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();

  const ins = await c.execute(
    `INSERT INTO IdempotencyKeys (IdempotencyKey, ActorID, Operation, RequestHash, ResponseCode, ResponseBody, CreatedAt, ExpiresAt)
     VALUES (?, ?, ?, ?, ?, ?, NOW(), ?)
     ON CONFLICT (IdempotencyKey) DO NOTHING`,
    [String(key), String(actorId || 'system'), String(operation), hash, Number(responseCode) || 200, bodyStr, expiresAt]
  );

  if (ins && Number(ins.changes || 0) === 0) {
    // Another concurrent transaction already recorded this IdempotencyKey
    const existing = await checkIdempotencyAsync(key, actorId, reqBody, c);
    return { stored: false, existing };
  }
  return { stored: true };
}

/**
 * Execute a Hydraulic write operation atomically inside `connection.withTransaction` with
 * full transactional idempotency (`T04` replay, `T05` payload mismatch, `23505` race recovery).
 *
 * `workFn(tx)` should return either `{ status, body, meta }` (if `envelope: true`) or the
 * plain JSON response body (status 200).
 */
async function runIdempotentTxAsync({ key, actorId, operation, reqBody, workFn, conn = null }) {
  const db = conn || require('../db');
  const idemKey = key ? String(key).trim() : '';

  if (!idemKey) {
    const out = await db.withTransaction((tx) => workFn(tx));
    return { status: 200, body: out, replayed: false };
  }

  try {
    return await db.withTransaction(async (tx) => {
      await lockIdempotencyKeyAsync(tx, idemKey);
      const check = await checkIdempotencyAsync(idemKey, actorId, reqBody, tx);
      if (check.match) {
        if (check.mismatch) {
          return {
            status: 409,
            body: { error: 'Payload does not match idempotency key.', code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' },
            replayed: false,
          };
        }
        return {
          status: check.cached.status,
          body: check.cached.body,
          replayed: true,
        };
      }

      const body = await workFn(tx);
      const rec = await recordIdempotencyAsync(idemKey, actorId, operation, reqBody, 200, body, tx);
      if (rec && rec.existing && rec.existing.match) {
        if (rec.existing.mismatch) {
          const e = new Error('Payload does not match idempotency key.');
          e.httpStatus = 409;
          e.code = 'IDEMPOTENCY_PAYLOAD_MISMATCH';
          throw e;
        }
        const replayErr = new Error('IDEMPOTENCY_RACE_REPLAY');
        replayErr._idempotencyReplay = rec.existing.cached;
        throw replayErr;
      }
      return { status: 200, body, replayed: false };
    });
  } catch (err) {
    if (err && err._idempotencyReplay) {
      return {
        status: err._idempotencyReplay.status,
        body: err._idempotencyReplay.body,
        replayed: true,
      };
    }
    if (isUniqueViolation(err)) {
      const check = await checkIdempotencyAsync(idemKey, actorId, reqBody, db);
      if (check.match) {
        if (check.mismatch) {
          return {
            status: 409,
            body: { error: 'Payload does not match idempotency key.', code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' },
            replayed: false,
          };
        }
        return {
          status: check.cached.status,
          body: check.cached.body,
          replayed: true,
        };
      }
    }
    throw err;
  }
}

module.exports = {
  hashPayload,
  isUniqueViolation,
  lockIdempotencyKeyAsync,
  checkIdempotencyAsync,
  recordIdempotencyAsync,
  runIdempotentTxAsync,
};
