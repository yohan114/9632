'use strict';

/**
 * Audit trail middleware (PostgreSQL `hydraulic` schema).
 *
 * Records one row per state-changing API call (POST/PUT/PATCH/DELETE) once the
 * response status is known. Auditing never breaks a request.
 */

const SENSITIVE = /password|token|secret|hash/i;
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const MAX_JSON = 4000;

function redact(value) {
  if (value == null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(redact);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE.test(k) ? '[redacted]' : redact(v);
  }
  return out;
}

function toJson(value) {
  if (value === undefined || value === null) return null;
  try {
    const s = JSON.stringify(redact(value));
    return s == null ? null : (s.length > MAX_JSON ? s.slice(0, MAX_JSON) + '…' : s);
  } catch (_) {
    return null;
  }
}

function entityFromPath(p) {
  const parts = String(p || '').split('/').filter(Boolean);
  if (parts[0] !== 'api' || parts.length < 2) return { entity: null, entityId: null };
  const entity = parts[1];
  const maybeId = parts[2];
  return { entity, entityId: maybeId && /^\d+$/.test(maybeId) ? maybeId : null };
}

function auditMiddleware(_connection, opts = {}) {
  const userOf = opts.userOf || ((req) => req.user || {});

  return function audit(req, res, next) {
    if (!MUTATING.has(req.method) || !req.path.startsWith('/api/')) return next();

    const requestBody = toJson(req.body);

    res.on('finish', () => {
      try {
        const extra = res.locals.audit || {};
        const guess = entityFromPath(req.path);
        const user = userOf(req) || {};
        const entry = {
          At: new Date().toISOString().replace('T', ' ').slice(0, 19),
          Username: user.username || user.sub || null,
          Role: user.role || null,
          Method: req.method,
          Path: req.originalUrl || req.path,
          Entity: extra.entity || guess.entity,
          EntityID: extra.entityId != null ? String(extra.entityId) : guess.entityId,
          Action: extra.action || null,
          Status: res.statusCode,
          Before: toJson(extra.before),
          After: extra.after !== undefined ? toJson(extra.after) : requestBody,
          IP: req.ip || (req.socket && req.socket.remoteAddress) || null,
        };
        require('../../db/repos/hydraulicRepo').recordAudit(entry).catch(() => {});
      } catch (_) {
        // Never let auditing break a request.
      }
    });

    next();
  };
}

module.exports = { auditMiddleware, redact, toJson, entityFromPath };
