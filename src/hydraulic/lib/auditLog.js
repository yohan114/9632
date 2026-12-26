'use strict';

/**
 * Hardened Transactional Business Audit Log & Security Audit Log (PostgreSQL 16+).
 *
 * Scenarios:
 *   T26: Injected DB error on BusinessAuditLog write -> Financial transaction rolls back completely.
 *   T27: Sensitive export requested -> Request authorized; entry written to SecurityAuditLog with IP & row count.
 */

const crypto = require('crypto');

/**
 * Asynchronous in-transaction BusinessAuditLog insert for PostgreSQL.
 * Throws on failure so the enclosing PG transaction rolls back (T26).
 */
async function recordBusinessAuditAsync(txOrConn, {
  txId,
  actorId,
  actorRole,
  action,
  entityType,
  entityId,
  payloadBefore,
  payloadAfter,
  reason,
}) {
  const conn = txOrConn || require('../db');
  const transactionId = txId || crypto.randomUUID();
  const beforeStr = payloadBefore != null ? (typeof payloadBefore === 'string' ? payloadBefore : JSON.stringify(payloadBefore)) : null;
  const afterStr = payloadAfter != null ? (typeof payloadAfter === 'string' ? payloadAfter : JSON.stringify(payloadAfter)) : null;

  await conn.execute(
    `INSERT INTO BusinessAuditLog (TxID, At, ActorID, ActorRole, Action, EntityType, EntityID, PayloadBefore, PayloadAfter, Reason)
     VALUES (?, NOW(), ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      transactionId,
      String(actorId || 'system'),
      actorRole || null,
      String(action),
      String(entityType),
      String(entityId),
      beforeStr,
      afterStr,
      reason || null,
    ]
  );

  return transactionId;
}

/**
 * Async SecurityAuditLog record for access events, downloads, and policy checks.
 */
async function recordSecurityAuditAsync({
  actorId,
  actorRole,
  action,
  resource,
  ip,
  rowCount,
  details,
}, conn = null) {
  try {
    const detailsStr = details != null ? (typeof details === 'string' ? details : JSON.stringify(details)) : null;
    const c = conn || require('../db');
    await c.execute(
      `INSERT INTO SecurityAuditLog (At, ActorID, ActorRole, Action, Resource, IPAddress, RowCount, Details)
       VALUES (NOW(), ?, ?, ?, ?, ?, ?, ?)`,
      [String(actorId || 'anonymous'), actorRole || null, String(action), resource || null, ip || null, rowCount != null ? Number(rowCount) : null, detailsStr]
    );
  } catch (err) {
    console.error('Failed to write SecurityAuditLog:', err.message);
  }
}

function recordSecurityAudit(_ignoredDb, payload) {
  recordSecurityAuditAsync(payload).catch(() => {});
}

module.exports = {
  recordBusinessAuditAsync,
  recordSecurityAuditAsync,
  recordSecurityAudit,
};
