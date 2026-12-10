'use strict';

const { createHash } = require('node:crypto');
const { middleware } = require('./idempotency');

function fingerprint(action, req) {
  return `${action}:${createHash('sha256').update(JSON.stringify([req.params, req.body || {}])).digest('hex')}`;
}

function batteryIdempotency(action, options = {}) {
  return middleware((req) => fingerprint(action, req), require('./idempotency').batteryKey, {
    ...options,
    actionConflict: true,
  });
}

module.exports = batteryIdempotency;
