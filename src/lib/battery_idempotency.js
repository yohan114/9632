'use strict';

const { createHash } = require('node:crypto');
const { get, run } = require('../db');

function fingerprint(action, req) {
  return `${action}:${createHash('sha256').update(JSON.stringify([req.params, req.body || {}])).digest('hex')}`;
}

function batteryIdempotency(action) {
  return (req, res, next) => {
    const supplied = String(req.get('Idempotency-Key') || '').trim();
    if (!supplied) return next();
    const key = `battery:${req.user.id}:${createHash('sha256').update(supplied).digest('hex')}`;
    const actionFingerprint = fingerprint(action, req);
    const existing = get('SELECT action, response_code, response_body FROM idempotency_keys WHERE key = ?', key);
    if (existing) {
      if (existing.action !== actionFingerprint) return res.status(409).json({ error: 'Idempotency key was already used for a different battery operation' });
      res.setHeader('Idempotent-Replayed', 'true');
      return res.status(existing.response_code || 200).json(JSON.parse(existing.response_body));
    }
    run("INSERT INTO idempotency_keys (key, user_id, action, status) VALUES (?, ?, ?, 'pending')", key, req.user.id, actionFingerprint);
    const original = res.json.bind(res);
    res.json = (body) => {
      run(`UPDATE idempotency_keys SET status = 'completed', response_code = ?, response_body = ?, updated_at = CURRENT_TIMESTAMP WHERE key = ?`, res.statusCode || 200, JSON.stringify(body), key);
      return original(body);
    };
    next();
  };
}

module.exports = batteryIdempotency;
