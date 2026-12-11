'use strict';

// ===========================================================================
// SAP Enterprise User Activity Logs & Security Audit Trail API (Z_WO_AUDIT)
// Standard: SAP NetWeaver Security Audit Log (SM20) & Application Log (SLG1)
// Access: Strict Dual Guard (Admin Role + audit.logs.view Capability)
// ===========================================================================

const express = require('express');
const { runtimeDb } = require('../db/runtime');
const { requireCap, hasCap } = require('../lib/auth');
const { asyncHandler, toInt } = require('../lib/http');
const { sendXlsx } = require('../lib/export');

const router = express.Router();

// Access & governance entities (viewable by access.manage even without full audit.logs.view)
const ACCESS_ENTITIES = [
  'user', 'role', 'role_permission', 'role_capability',
  'user_permission', 'user_capability', 'approval_limit',
  'sod_governance_exception', 'role_security_alert',
  'store_location_access', 'stand_in_delegation', 'user_workshops',
];

const hasFullAudit = (user) => !!(user && ((user.roles && user.roles.includes('admin')) || hasCap(user, 'audit.logs.view')));
const hasFullExport = (user) => !!(user && ((user.roles && user.roles.includes('admin')) || hasCap(user, 'audit.logs.export')));

const guardAuditView = [requireCap('audit.logs.view', 'access.manage')];
const guardAuditExport = [requireCap('audit.logs.export', 'access.manage')];

function criticalActions(column, like) {
  return `(${['delete', 'void', 'scrap', 'revoke', 'kill', 'deactivate'].map((action) => `${column} ${like} '%${action}%'`).join(' OR ')})`;
}

function addDateBound(clauses, params, operator, value, isPostgres) {
  if (!isPostgres) {
    clauses.push(`datetime(a.created_at) ${operator} datetime(?)`);
    params.push(value);
    return;
  }

  // SQLite interprets a date or timestamp without an offset as UTC and ignores invalid dates.
  const utcValue = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value} 00:00:00+00`
    : /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(value) ? `${value}+00`
    : value;
  clauses.push(`date_trunc('second', a.created_at) ${operator} CASE
    WHEN pg_input_is_valid(?, 'timestamp with time zone') THEN date_trunc('second', CAST(? AS TIMESTAMPTZ)) END`);
  params.push(utcValue, utcValue);
}

// Preserve the numeric IDs and UTC timestamp text exposed by the SQLite route.
const auditId = (id) => typeof id === 'string' && /^-?\d+$/.test(id) ? Number(id) : id;
const auditTimestamp = (timestamp) => timestamp instanceof Date
  ? timestamp.toISOString().slice(0, 19).replace('T', ' ')
  : timestamp;

function buildAuditWhere(q, user, db, forExport = false) {
  const clauses = [];
  const params = [];
  const fullAllowed = forExport ? hasFullExport(user) : hasFullAudit(user);
  const isPostgres = db.client === 'postgres';
  const like = isPostgres ? 'ILIKE' : 'LIKE';

  // Access managers without full audit capability stay scoped to governance & access events
  if (!fullAllowed) {
    clauses.push(`a.entity IN (${ACCESS_ENTITIES.map(() => '?').join(', ')})`);
    params.push(...ACCESS_ENTITIES);
  } else if (q.category && q.category !== 'all') {
    const cat = String(q.category).trim();
    if (cat === 'access') {
      clauses.push(`a.entity IN (${ACCESS_ENTITIES.map(() => '?').join(', ')})`);
      params.push(...ACCESS_ENTITIES);
    } else if (cat === 'auth') {
      clauses.push("a.entity = 'session'");
    } else if (cat === 'critical') {
      clauses.push(criticalActions('a.action', like));
    }
  }

  if (q.userId) {
    clauses.push('a.user_id = ?');
    params.push(toInt(q.userId));
  }

  if (q.entity && q.entity !== 'all') {
    const parts = String(q.entity).split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length === 1) {
      clauses.push('a.entity = ?');
      params.push(parts[0]);
    } else if (parts.length > 1) {
      clauses.push(`a.entity IN (${parts.map(() => '?').join(', ')})`);
      params.push(...parts);
    }
  }

  if (q.action && q.action !== 'all') {
    clauses.push('a.action = ?');
    params.push(String(q.action).trim());
  }

  if (q.dateFrom) {
    addDateBound(clauses, params, '>=', String(q.dateFrom).trim(), isPostgres);
  }
  if (q.dateTo) {
    const dateTo = String(q.dateTo).trim();
    addDateBound(clauses, params, '<=', dateTo + (q.dateTo.length === 10 ? ' 23:59:59' : ''), isPostgres);
  }

  const search = q.search && String(q.search).trim();
  if (search) {
    const term = '%' + search + '%';
    const match = db.client === 'postgres' ? "ILIKE ? ESCAPE ''" : 'LIKE ?';
    clauses.push(`(a.reason ${match} OR a.entity ${match} OR a.action ${match} OR u.username ${match} OR u.full_name ${match})`);
    params.push(term, term, term, term, term);
  }

  return {
    whereSql: clauses.length ? 'WHERE ' + clauses.join(' AND ') : '',
    params,
  };
}

/**
 * Compute field-level differences between before_json and after_json.
 */
function computeDiff(before, after) {
  const b = before && typeof before === 'object' ? before : {};
  const a = after && typeof after === 'object' ? after : {};
  const diff = {
    added: {},
    removed: {},
    changed: {},
    unchanged: {},
  };

  const allKeys = new Set([...Object.keys(b), ...Object.keys(a)]);
  for (const k of allKeys) {
    const hasB = Object.prototype.hasOwnProperty.call(b, k);
    const hasA = Object.prototype.hasOwnProperty.call(a, k);

    if (hasB && !hasA) {
      diff.removed[k] = b[k];
    } else if (!hasB && hasA) {
      diff.added[k] = a[k];
    } else {
      const valB = b[k];
      const valA = a[k];
      const same = JSON.stringify(valB) === JSON.stringify(valA);
      if (same) {
        diff.unchanged[k] = valA;
      } else {
        diff.changed[k] = { before: valB, after: valA };
      }
    }
  }

  return diff;
}

/**
 * 1. GET /api/audit-logs
 * Paginated and filterable audit log stream.
 */
router.get('/', ...guardAuditView, asyncHandler(async (req, res) => {
  const db = runtimeDb().withSchema('core');
  const auditLog = db.table('audit_log');
  const users = db.table('users');
  const workshops = db.table('workshops');
  const { whereSql, params } = buildAuditWhere(req.query || {}, req.user, db);

  // Count total matching records for pagination
  const countRow = await db.get(`
    SELECT COUNT(*) as total
      FROM ${auditLog} a
      LEFT JOIN ${users} u ON u.id = a.user_id
     ${whereSql}
  `, params);
  const total = Number(countRow?.total ?? 0);

  // Pagination bounds
  const limit = Math.min(Math.max(toInt(req.query.limit, 50), 10), 200);
  const offset = Math.max(toInt(req.query.offset, 0), 0);

  // Fetch paginated logs
  const rows = await db.all(`
    SELECT a.id, a.user_id, a.entity, a.entity_id, a.action,
           a.before_json, a.after_json, a.reason, a.created_at,
           u.username, u.full_name,
           w.name AS workshop_name
      FROM ${auditLog} a
      LEFT JOIN ${users} u ON u.id = a.user_id
      LEFT JOIN ${workshops} w ON w.id = u.workshop_id
     ${whereSql}
     ORDER BY a.id DESC
     LIMIT ? OFFSET ?
  `, [...params, limit, offset]);

  // Parse JSON payloads and compute delta summaries for quick display
  const logs = rows.map((r) => {
    let before = null;
    let after = null;
    try { if (r.before_json) before = JSON.parse(r.before_json); } catch {}
    try { if (r.after_json) after = JSON.parse(r.after_json); } catch {}

    const diff = computeDiff(before, after);
    const changedCount = Object.keys(diff.changed).length;
    const addedCount = Object.keys(diff.added).length;
    const removedCount = Object.keys(diff.removed).length;

    return {
      id: auditId(r.id),
      user_id: auditId(r.user_id),
      username: r.username || (r.user_id ? `User #${r.user_id}` : 'System / Anonymous'),
      full_name: r.full_name || '',
      workshop_name: r.workshop_name || '',
      entity: r.entity,
      entity_id: auditId(r.entity_id),
      action: r.action,
      reason: r.reason || '',
      has_changes: (r.before_json != null || r.after_json != null),
      changes_summary: `${changedCount} changed, ${addedCount} added, ${removedCount} removed`,
      created_at: auditTimestamp(r.created_at),
    };
  });

  // Extract distinct entities and actions for client-side filter pickers
  const fullAllowed = hasFullAudit(req.user);
  const scopeWhere = fullAllowed ? '' : `WHERE entity IN (${ACCESS_ENTITIES.map(() => '?').join(', ')})`;
  const scopeParams = fullAllowed ? [] : [...ACCESS_ENTITIES];
  const [entityRows, actionRows, actorRows] = await Promise.all([
    db.all(`SELECT DISTINCT entity FROM ${auditLog} ${scopeWhere} ORDER BY entity`, scopeParams),
    db.all(`SELECT DISTINCT action FROM ${auditLog} ${scopeWhere} ORDER BY action`, scopeParams),
    db.all(`
      SELECT DISTINCT u.id, u.username, u.full_name
        FROM ${auditLog} a
        JOIN ${users} u ON u.id = a.user_id
       ${fullAllowed ? '' : `WHERE a.entity IN (${ACCESS_ENTITIES.map(() => '?').join(', ')})`}
       ORDER BY u.username
    `, scopeParams),
  ]);

  res.json({
    logs,
    can_view_all: fullAllowed,
    can_export_all: hasFullExport(req.user),
    pagination: {
      total,
      limit,
      offset,
      pages: Math.ceil(total / limit),
      currentPage: Math.floor(offset / limit) + 1,
    },
    filterOptions: {
      entities: entityRows.map((r) => r.entity),
      actions: actionRows.map((r) => r.action),
      actors: actorRows.map((r) => ({ ...r, id: auditId(r.id) })),
    },
  });
}));

/**
 * 2. GET /api/audit-logs/stats
 * Real-time analytical KPI metrics (SAP Fiori KPI tiles).
 */
router.get('/stats', ...guardAuditView, asyncHandler(async (req, res) => {
  const db = runtimeDb().withSchema('core');
  const auditLog = db.table('audit_log');
  const users = db.table('users');
  const isPostgres = db.client === 'postgres';
  const like = isPostgres ? 'ILIKE' : 'LIKE';
  const isToday = isPostgres
    ? "CAST(a.created_at AT TIME ZONE 'UTC' AS DATE) = CAST(CURRENT_TIMESTAMP AT TIME ZONE 'UTC' AS DATE)"
    : "date(a.created_at) = date('now')";
  const fullAllowed = hasFullAudit(req.user);
  const scopeClause = fullAllowed ? '' : `a.entity IN (${ACCESS_ENTITIES.map(() => '?').join(', ')})`;
  const scopeParams = fullAllowed ? [] : [...ACCESS_ENTITIES];
  const andScope = scopeClause ? ` AND ${scopeClause}` : '';
  const whereScope = scopeClause ? `WHERE ${scopeClause}` : '';
  const count = async (sql, params) => Number((await db.get(sql, params))?.c ?? 0);

  const [totalEvents, todayEvents, criticalDeletes, todayLogins, failedLoginsToday, activeUsersToday, topEntities, topActorsToday] = await Promise.all([
    count(`SELECT COUNT(*) as c FROM ${auditLog} a ${whereScope}`, scopeParams),
    count(`
      SELECT COUNT(*) as c FROM ${auditLog} a
       WHERE ${isToday}${andScope}
    `, scopeParams),
    count(`
      SELECT COUNT(*) as c FROM ${auditLog} a
       WHERE ${criticalActions('a.action', like)}${andScope}
    `, scopeParams),
    fullAllowed ? count(`
      SELECT COUNT(*) as c FROM ${auditLog} a
       WHERE a.entity = 'session' AND (a.action = 'login' OR a.action = 'login_password_ok') AND ${isToday}
    `) : 0,
    fullAllowed ? count(`
      SELECT COUNT(*) as c FROM ${auditLog} a
       WHERE a.entity = 'session' AND a.action ${like} 'login_fail%' AND ${isToday}
    `) : 0,
    count(`
      SELECT COUNT(DISTINCT a.user_id) as c FROM ${auditLog} a
       WHERE a.user_id IS NOT NULL AND ${isToday}${andScope}
    `, scopeParams),
    db.all(`
      SELECT a.entity, COUNT(*) as count
        FROM ${auditLog} a ${whereScope}
       GROUP BY a.entity
       ORDER BY count DESC
       LIMIT 5
    `, scopeParams),
    db.all(`
      SELECT u.username, u.full_name, COUNT(*) as count
        FROM ${auditLog} a
        JOIN ${users} u ON u.id = a.user_id
       WHERE ${isToday}${andScope}
       GROUP BY a.user_id, u.username, u.full_name
       ORDER BY count DESC
       LIMIT 5
    `, scopeParams),
  ]);

  res.json({
    can_view_all: fullAllowed,
    totalEvents,
    todayEvents,
    criticalDeletes,
    todayLogins,
    failedLoginsToday,
    activeUsersToday,
    topEntities: topEntities.map((r) => ({ ...r, count: Number(r.count) })),
    topActorsToday: topActorsToday.map((r) => ({ ...r, count: Number(r.count) })),
  });
}));

/**
 * 3. GET /api/audit-logs/export.xlsx
 * Export filtered audit log records to Excel (.xlsx).
 */
router.get('/export.xlsx', ...guardAuditExport, asyncHandler(async (req, res) => {
  const db = runtimeDb().withSchema('core');
  const { whereSql, params } = buildAuditWhere(req.query || {}, req.user, db, true);

  const rows = await db.all(`
    SELECT a.id, a.created_at,
           COALESCE(u.username, 'System') AS actor_username,
           COALESCE(u.full_name, '') AS actor_full_name,
           COALESCE(w.name, '') AS workshop,
           a.entity, a.entity_id, a.action,
           a.reason, a.before_json, a.after_json
      FROM ${db.table('audit_log')} a
      LEFT JOIN ${db.table('users')} u ON u.id = a.user_id
      LEFT JOIN ${db.table('workshops')} w ON w.id = u.workshop_id
     ${whereSql}
     ORDER BY a.id DESC
     LIMIT 5000
  `, params);

  const exportRows = rows.map((r) => {
    let before = null;
    let after = null;
    try { if (r.before_json) before = JSON.parse(r.before_json); } catch {}
    try { if (r.after_json) after = JSON.parse(r.after_json); } catch {}
    const diff = computeDiff(before, after);
    const summary = `${Object.keys(diff.changed).length} changed, ${Object.keys(diff.added).length} added, ${Object.keys(diff.removed).length} removed`;

    return {
      id: auditId(r.id),
      timestamp: auditTimestamp(r.created_at),
      actor_username: r.actor_username,
      actor_full_name: r.actor_full_name,
      workshop: r.workshop,
      entity: r.entity,
      entity_id: auditId(r.entity_id) || '',
      action: r.action,
      reason: r.reason || '',
      changes_summary: summary,
    };
  });

  const timestampStr = new Date().toISOString().slice(0, 10);
  await sendXlsx(res, `security-audit-trail-${timestampStr}.xlsx`, [{
    name: 'Security Audit Trail',
    columns: [
      { header: 'Event ID', key: 'id', width: 12 },
      { header: 'Timestamp', key: 'timestamp', width: 22 },
      { header: 'Username', key: 'actor_username', width: 18 },
      { header: 'Full Name', key: 'actor_full_name', width: 22 },
      { header: 'Workshop Location', key: 'workshop', width: 20 },
      { header: 'Module / Entity', key: 'entity', width: 20 },
      { header: 'Entity ID', key: 'entity_id', width: 14 },
      { header: 'Action', key: 'action', width: 18 },
      { header: 'Reason / Notes', key: 'reason', width: 30 },
      { header: 'Changes Summary', key: 'changes_summary', width: 26 },
    ],
    rows: exportRows,
  }]);
}));

/**
 * 4. GET /api/audit-logs/:id
 * Single record detail with full before/after JSON states and computed diff.
 */
router.get('/:id(\\d+)', ...guardAuditView, asyncHandler(async (req, res) => {
  const db = runtimeDb().withSchema('core');
  const id = toInt(req.params.id);
  const row = await db.get(`
    SELECT a.*,
           u.username, u.full_name,
           w.name AS workshop_name
      FROM ${db.table('audit_log')} a
      LEFT JOIN ${db.table('users')} u ON u.id = a.user_id
      LEFT JOIN ${db.table('workshops')} w ON w.id = u.workshop_id
     WHERE a.id = ?
  `, [id]);

  if (!row) return res.status(404).json({ error: 'Audit log entry not found' });
  if (!hasFullAudit(req.user) && !ACCESS_ENTITIES.includes(row.entity)) {
    return res.status(403).json({ error: 'Access denied for this audit entity.' });
  }

  let before = null;
  let after = null;
  try { if (row.before_json) before = JSON.parse(row.before_json); } catch {}
  try { if (row.after_json) after = JSON.parse(row.after_json); } catch {}

  const diff = computeDiff(before, after);

  res.json({
    id: auditId(row.id),
    user_id: auditId(row.user_id),
    username: row.username || (row.user_id ? `User #${row.user_id}` : 'System / Anonymous'),
    full_name: row.full_name || '',
    workshop_name: row.workshop_name || '',
    entity: row.entity,
    entity_id: auditId(row.entity_id),
    action: row.action,
    reason: row.reason || '',
    created_at: auditTimestamp(row.created_at),
    before,
    after,
    diff,
  });
}));

module.exports = router;
