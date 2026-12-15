'use strict';

// Full audit trail: who changed what, when, and why.
const run = (...args) => require('../db').run(...args);
const emitter = require('./emitter');

// notify=false keeps an entry out of the live 'data_changed' broadcast. Security events (a failed
// sign-in, a lockout) are for the record only — they change no data, and broadcasting each one
// would make every open screen refresh while someone is guessing passwords.
function record({ userId = null, entity, entityId = null, action, before = null, after = null, reason = null, notify = true }) {
  run(
    `INSERT INTO audit_log (user_id, entity, entity_id, action, before_json, after_json, reason)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    userId,
    entity,
    entityId,
    action,
    before == null ? null : JSON.stringify(before),
    after == null ? null : JSON.stringify(after),
    reason
  );
  // Real-time: every audited mutation broadcasts one generic 'data_changed' so clients
  // can auto-refresh any affected view. audit.record is called post-commit throughout,
  // so this fires after the write lands. Best-effort — never break the write on notify.
  if (!notify) return;
  try {
    emitter.notify(entity, action, {
      id: entityId,
      reason: reason || null,
      actor_id: userId || null,
      asset_id: after && after.asset_id,
      job_id: after && after.job_id
    });
  } catch (e) { /* notify is advisory */ }
}

async function recordAsync({ userId = null, entity, entityId = null, action, before = null, after = null, reason = null, notify = true }) {
  const { clientName } = require('../db/adapter');
  if (clientName === 'postgres') {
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
    return;
  }
  return record({ userId, entity, entityId, action, before, after, reason, notify });
}

module.exports = { record, recordAsync };
