'use strict';

const { createHash } = require('node:crypto');

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const IN_FLIGHT_MS = 60 * 1000;

function tableFor(db) {
  return typeof db.table === 'function'
    ? db.table('public', 'idempotency_keys')
    : 'public.idempotency_keys';
}

function nowFor(db) {
  return typeof db.now === 'function' ? db.now() : 'NOW()';
}

function makeDb(options = {}) {
  if (options.db) return options.db;
  if (typeof options.adapterFactory === 'function') return options.adapterFactory(options);
  return require('../db/runtime').runtimeDb();
}

function parseBody(value) {
  if (value == null) return value;
  try { return JSON.parse(value); } catch { return value; }
}

async function claim(db, { key, userId, action, actionConflict = false }) {
  return db.withTransaction(async (tx) => {
    const table = tableFor(tx);
    const now = nowFor(tx);
    const stalePending = `created_at < (${now} - INTERVAL '60 seconds')`;
    const expired = `created_at < (${now} - INTERVAL '7 days')`;
    await tx.run(`DELETE FROM ${table} WHERE ${expired}`, []);
    const inserted = await tx.run(`
      INSERT INTO ${table} (key, user_id, action, status)
      VALUES (?, ?, ?, 'pending')
      ON CONFLICT(key) DO NOTHING
    `, [key, userId == null ? null : userId, action]);

    if (inserted.changes > 0) return { kind: 'claimed' };
    const existing = await tx.get(`SELECT * FROM ${table} WHERE key = ? FOR UPDATE`, [key]);
    if (!existing) return { kind: 'claimed' };
    if (existing.status === 'completed' && existing.response_code != null) {
      if (actionConflict && existing.action !== action) return { kind: 'conflict' };
      return { kind: 'replay', existing };
    }
    if (['pending', 'in_flight'].includes(existing.status)) {
      const wasExpired = await tx.get(`SELECT 1 AS expired FROM ${table} WHERE key = ? AND ${expired}`, [key]);
      if (wasExpired) {
        await tx.run(`DELETE FROM ${table} WHERE key = ?`, [key]);
        await tx.run(`INSERT INTO ${table} (key, user_id, action, status) VALUES (?, ?, ?, 'pending')`, [key, userId == null ? null : userId, action]);
        return { kind: 'claimed' };
      }
      const isStale = await tx.get(`SELECT 1 AS stale FROM ${table} WHERE key = ? AND ${stalePending}`, [key]);
      if (isStale) {
        await tx.run(`UPDATE ${table} SET status = 'pending', action = ?, user_id = ?, created_at = ${now}, updated_at = ${now} WHERE key = ?`, [action, userId == null ? null : userId, key]);
        return { kind: 'claimed' };
      }
    }
    if (actionConflict && existing.action !== action) return { kind: 'conflict' };
    return { kind: 'pending', existing };
  });
}

function sendReplay(res, existing) {
  res.setHeader('Idempotent-Replayed', 'true');
  return res.status(Number(existing.response_code) || 200).json(parseBody(existing.response_body));
}

function pendingResponse(res, key) {
  return res.status(409).json({
    error: 'A request with this idempotency key is currently processing',
    idempotency_key: key,
  });
}

function stableStringify(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Buffer.isBuffer(value)) return JSON.stringify(`buf:${createHash('sha256').update(value).digest('hex')}`);
  if (Array.isArray(value)) return '[' + value.map((item) => stableStringify(item)).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',') + '}';
}

function requestFingerprint(scopeName, req) {
  const userId = req.user ? req.user.id : null;
  const method = String(req.method || '').toUpperCase();
  const routePath = `${req.baseUrl || ''}${req.path || ''}`;
  const query = req.query || {};
  let bodyPart;
  if (Buffer.isBuffer(req.body)) {
    bodyPart = `buf:${createHash('sha256').update(req.body).digest('hex')}`;
  } else if (req.body !== undefined) {
    bodyPart = req.body;
  } else if (req.headers && req.headers['content-length']) {
    bodyPart = `len:${req.headers['content-length']}`;
  } else {
    bodyPart = {};
  }
  const digest = createHash('sha256')
    .update(stableStringify([scopeName, userId, method, routePath, query, bodyPart]))
    .digest('hex');
  return `${scopeName}:${digest}`;
}

function middleware(actionName, keyFromRequest, options = {}) {
  const conflictMessage = options.conflictMessage || 'Idempotency key was already used for a different battery operation';
  const releaseOnError = options.releaseOnError === true;

  return (req, res, next) => {
    if (typeof options.skip === 'function' && options.skip(req)) return next();
    const key = keyFromRequest(req);
    if (!key) return next();

    return (async () => {
      const db = makeDb(options);
      const action = typeof actionName === 'function' ? actionName(req) : actionName;
      const result = await claim(db, {
        key,
        userId: req.user ? req.user.id : null,
        action,
        actionConflict: options.actionConflict === true,
      });
      if (result.kind === 'replay') return sendReplay(res, result.existing);
      if (result.kind === 'conflict') {
        return res.status(409).json({ error: conflictMessage });
      }
      if (result.kind === 'pending') return pendingResponse(res, key);

      let capturedStatus = null;
      const originalStatus = typeof res.status === 'function' ? res.status.bind(res) : null;
      if (originalStatus) {
        res.status = (code) => {
          capturedStatus = code;
          return originalStatus(code);
        };
      }

      const releasePending = async () => {
        const table = tableFor(db);
        await db.run(`DELETE FROM ${table} WHERE key = ? AND status = 'pending'`, [key]);
      };

      const originalJson = res.json.bind(res);
      let responseWrite = null;
      res.json = (body) => {
        // Cache once even if application code accidentally calls json more than once.
        if (!responseWrite) {
          const finalStatus = capturedStatus != null ? capturedStatus : (res.statusCode || 200);
          responseWrite = (async () => {
            if (releaseOnError && finalStatus >= 400) {
              await releasePending();
              return;
            }
            const serialized = JSON.stringify(body);
            const table = tableFor(db);
            const now = nowFor(db);
            await db.run(`
              UPDATE ${table}
                 SET status = 'completed', response_code = ?, response_body = ?, updated_at = ${now}
               WHERE key = ? AND status = 'pending'
            `, [finalStatus, serialized, key]);
          })();
        }
        responseWrite.then(() => originalJson(body)).catch(next);
        return res;
      };

      if (releaseOnError && typeof res.on === 'function') {
        let finalized = false;
        const onTeardown = () => {
          if (finalized || responseWrite) return;
          finalized = true;
          const status = capturedStatus != null ? capturedStatus : (res.statusCode || 500);
          if (status >= 200 && status < 400 && res.writableEnded) {
            const table = tableFor(db);
            const now = nowFor(db);
            db.run(`
              UPDATE ${table}
                 SET status = 'completed', response_code = ?, response_body = ?, updated_at = ${now}
               WHERE key = ? AND status = 'pending'
            `, [status, 'null', key]).catch(() => {});
          } else {
            releasePending().catch(() => {});
          }
        };
        res.on('finish', onTeardown);
        res.on('close', onTeardown);
      }

      return next();
    })().catch(next);
  };
}

function chainKey(req) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return '';
  return String(
    (req.headers && (req.headers['idempotency-key'] || req.headers['x-idempotency-key'])) ||
    (req.body && req.body.idempotency_key) || ''
  ).trim();
}

function batteryKey(req) {
  const supplied = String(typeof req.get === 'function' ? req.get('Idempotency-Key') || '' :
    (req.headers && (req.headers['idempotency-key'] || req.headers['Idempotency-Key'])) || '').trim();
  if (!supplied) return '';
  return `battery:${req.user.id}:${createHash('sha256').update(supplied).digest('hex')}`;
}

function idempotencyGuard(actionName = 'stores_op', options = {}) {
  return middleware(actionName, chainKey, options);
}

function scopedIdempotencyGuard(scopeName = 'api', options = {}) {
  return middleware(
    (req) => requestFingerprint(scopeName, req),
    chainKey,
    {
      actionConflict: true,
      releaseOnError: true,
      conflictMessage: 'Idempotency key was already used for a different request',
      ...options,
    }
  );
}

module.exports = {
  middleware,
  idempotencyGuard,
  scopedIdempotencyGuard,
  requestFingerprint,
  chainKey,
  batteryKey,
  claim,
  makeDb,
  sendReplay,
  pendingResponse,
  IN_FLIGHT_MS,
  DEFAULT_TTL_MS,
};
