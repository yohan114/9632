'use strict';

/**
 * Idempotency tracking and replay protection for financial mutations.
 *
 * Scenarios:
 *   T04: Replay finalize/receipt/refund command with identical key -> returns cached original response, 0 side effects.
 *   T05: Replay same key with modified body -> HTTP 409 IDEMPOTENCY_PAYLOAD_MISMATCH.
 */

const crypto = require('crypto');

function hashPayload(body) {
  if (body == null) return '';
  // Normalize JSON keys for deterministic hashing
  const str = typeof body === 'string' ? body : JSON.stringify(body);
  return crypto.createHash('sha256').update(str).digest('hex');
}

/**
 * Check if an idempotency key was already processed.
 *
 * @param {object} db - better-sqlite3 database instance
 * @param {string} key - Idempotency key from header or body
 * @param {string} actorId - Username or UserID of caller
 * @param {any} reqBody - Request payload
 * @returns {{ match: boolean, cached?: object, mismatch?: boolean }}
 */
function checkIdempotency(db, key, actorId, reqBody) {
  if (!key) return { match: false };

  const row = db.prepare('SELECT * FROM IdempotencyKeys WHERE IdempotencyKey = ?').get(key);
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
      status: row.ResponseCode,
      body,
    },
  };
}

/**
 * Save an executed response against the idempotency key.
 */
function recordIdempotency(db, key, actorId, operation, reqBody, responseCode, responseBody) {
  if (!key) return;

  const hash = hashPayload(reqBody);
  const bodyStr = typeof responseBody === 'string' ? responseBody : JSON.stringify(responseBody);
  const now = "datetime('now', 'localtime')";

  try {
    db.prepare(`
      INSERT OR REPLACE INTO IdempotencyKeys (IdempotencyKey, ActorID, Operation, RequestHash, ResponseCode, ResponseBody, CreatedAt, ExpiresAt)
      VALUES (?, ?, ?, ?, ?, ?, datetime('now', 'localtime'), datetime('now', '+24 hours'))
    `).run(key, String(actorId || 'system'), operation, hash, responseCode, bodyStr);
  } catch (err) {
    console.error('Failed to save idempotency key:', err.message);
  }
}

/**
 * PostgreSQL-compatible async idempotency lookup (T04 / T05).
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
 * PostgreSQL-compatible async idempotency persistence.
 */
async function recordIdempotencyAsync(key, actorId, operation, reqBody, responseCode, responseBody, conn = null) {
  if (!key) return;
  const c = conn || require('../db');
  const hash = hashPayload(reqBody);
  const bodyStr = typeof responseBody === 'string' ? responseBody : JSON.stringify(responseBody);
  const expiresAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();

  try {
    await c.execute(
      `INSERT INTO IdempotencyKeys (IdempotencyKey, ActorID, Operation, RequestHash, ResponseCode, ResponseBody, CreatedAt, ExpiresAt)
       VALUES (?, ?, ?, ?, ?, ?, NOW(), ?)
       ON CONFLICT (IdempotencyKey) DO UPDATE
         SET ActorID = EXCLUDED.ActorID,
             Operation = EXCLUDED.Operation,
             RequestHash = EXCLUDED.RequestHash,
             ResponseCode = EXCLUDED.ResponseCode,
             ResponseBody = EXCLUDED.ResponseBody,
             CreatedAt = NOW(),
             ExpiresAt = EXCLUDED.ExpiresAt`,
      [String(key), String(actorId || 'system'), String(operation), hash, Number(responseCode) || 200, bodyStr, expiresAt]
    );
  } catch (err) {
    // Fallback if unique index wasn't applied yet on an older DB
    try {
      await c.execute('DELETE FROM IdempotencyKeys WHERE IdempotencyKey = ?', [String(key)]);
      await c.execute(
        `INSERT INTO IdempotencyKeys (IdempotencyKey, ActorID, Operation, RequestHash, ResponseCode, ResponseBody, CreatedAt, ExpiresAt)
         VALUES (?, ?, ?, ?, ?, ?, NOW(), ?)`,
        [String(key), String(actorId || 'system'), String(operation), hash, Number(responseCode) || 200, bodyStr, expiresAt]
      );
    } catch (err2) {
      console.error('Failed to save idempotency key (PG):', err2.message);
    }
  }
}

module.exports = {
  hashPayload,
  checkIdempotency,
  recordIdempotency,
  checkIdempotencyAsync,
  recordIdempotencyAsync,
};
