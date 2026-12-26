'use strict';

// Full audit trail (PostgreSQL 16+): who changed what, when, and why.
const emitter = require('./emitter');

async function recordAsync({ userId = null, entity, entityId = null, action, before = null, after = null, reason = null, notify = true }) {
  const { coreDb } = require('../db/runtime');
  await coreDb().run(
    `INSERT INTO core.audit_log (user_id, entity, entity_id, action, before_json, after_json, reason)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      userId,
      entity,
      entityId,
      action,
      before == null ? null : JSON.stringify(before),
      after == null ? null : JSON.stringify(after),
      reason,
    ]
  );
  if (!notify) return;
  try {
    emitter.notify(entity, action, {
      id: entityId,
      reason: reason || null,
      actor_id: userId || null,
      asset_id: after && after.asset_id,
      job_id: after && after.job_id,
    });
  } catch (e) { /* notify is advisory */ }
}

module.exports = { recordAsync };
