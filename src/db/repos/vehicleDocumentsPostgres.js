'use strict';

const { coreDb } = require('../runtime');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');

const num = (v) => (v == null ? 0 : Number(v) || 0);

async function safeGet(db, sql, params = [], fallback = null) {
  try { return (await db.get(sql, params)) || fallback; } catch (err) { rethrowIfPgSqlError(err); return fallback; }
}
async function safeAll(db, sql, params = []) {
  try { return (await db.all(sql, params)) || []; } catch (err) { rethrowIfPgSqlError(err); return []; }
}

async function listDocTypes() {
  return safeAll(coreDb(), 'SELECT * FROM core.vehicle_doc_types WHERE active IS TRUE ORDER BY sort_order, id');
}

async function getFleetComplianceSummary({ today } = {}) {
  const core = coreDb();
  const refDate = today && /^\d{4}-\d{2}-\d{2}$/.test(today) ? today : new Date().toISOString().slice(0, 10);
  const [types, docs, tasks] = await Promise.all([
    listDocTypes(),
    safeAll(core, `
      SELECT d.id, d.asset_id, d.doc_type_id, d.is_required, d.is_exempt, d.current_version_id,
             v.valid_until AS expiry_date, v.valid_until, v.status AS version_status,
             t.code AS type_code, t.name AS type_name
        FROM core.vehicle_documents d
        LEFT JOIN core.vehicle_doc_versions v ON v.id = d.current_version_id
        LEFT JOIN core.vehicle_doc_types t ON t.id = d.doc_type_id
    `),
    safeGet(core, "SELECT COUNT(*)::int AS n FROM core.vehicle_renewal_tasks WHERE LOWER(COALESCE(stage,'')) NOT IN ('completed','cancelled')", [], { n: 0 }),
  ]);

  let valid = 0, expiring_soon = 0, expired = 0, missing = 0, exempt = 0;
  const refMs = Date.parse(refDate + 'T00:00:00Z');
  for (const d of docs) {
    if (d.is_exempt) { exempt++; continue; }
    if (!d.current_version_id || !d.expiry_date) { missing++; continue; }
    const expStr = String(d.expiry_date).slice(0, 10);
    const diffDays = Math.round((Date.parse(expStr + 'T00:00:00Z') - refMs) / 86400000);
    if (diffDays < 0) expired++;
    else if (diffDays <= 30) expiring_soon++;
    else valid++;
  }

  return {
    as_of: refDate,
    total_documents: docs.length,
    valid,
    expiring_soon,
    expired,
    missing,
    exempt,
    open_tasks: num(tasks.n),
    types_count: types.length,
    by_type: types.map((t) => ({
      id: num(t.id),
      code: t.code,
      name: t.name,
      valid: 0,
      expiring_soon: 0,
      expired: 0,
      missing: 0,
    })),
  };
}

async function getUpcomingExpirations({ daysAhead = 30, today } = {}) {
  const core = coreDb();
  const refDate = today && /^\d{4}-\d{2}-\d{2}$/.test(today) ? today : new Date().toISOString().slice(0, 10);
  const limitDate = new Date(Date.parse(refDate + 'T00:00:00Z') + Math.max(1, Number(daysAhead) || 30) * 86400000).toISOString().slice(0, 10);
  return safeAll(core, `
    SELECT d.id AS document_id, d.asset_id, a.code AS asset_code, a.registration,
           t.code AS type_code, t.name AS type_name,
           v.doc_number AS document_no, v.doc_number, v.issue_date, v.valid_until AS expiry_date, v.valid_until
      FROM core.vehicle_documents d
      JOIN core.vehicle_doc_versions v ON v.id = d.current_version_id
      JOIN core.vehicle_doc_types t ON t.id = d.doc_type_id
      JOIN core.assets a ON a.id = d.asset_id
     WHERE d.is_exempt IS NOT TRUE
       AND v.valid_until IS NOT NULL
       AND v.valid_until <> '9999-12-31'
       AND CAST(v.valid_until AS TEXT) <= ?
     ORDER BY v.valid_until ASC
     LIMIT 300
  `, [limitDate]);
}

async function getExpiryDashboard({ today } = {}) {
  const rows = await getUpcomingExpirations({ daysAhead: 30, today });
  const refDate = today && /^\d{4}-\d{2}-\d{2}$/.test(today) ? today : new Date().toISOString().slice(0, 10);
  const refMs = Date.parse(refDate + 'T00:00:00Z');
  const buckets = { expired: [], within_7: [], within_14: [], within_30: [] };
  for (const r of rows) {
    const expStr = String(r.expiry_date || '').slice(0, 10);
    const diff = Math.round((Date.parse(expStr + 'T00:00:00Z') - refMs) / 86400000);
    if (diff < 0) buckets.expired.push(r);
    else if (diff <= 7) buckets.within_7.push(r);
    else if (diff <= 14) buckets.within_14.push(r);
    else buckets.within_30.push(r);
  }
  return { as_of: refDate, ...buckets, counts: { expired: buckets.expired.length, within_7: buckets.within_7.length, within_14: buckets.within_14.length, within_30: buckets.within_30.length } };
}

async function getComplianceBadges({ assetIds } = {}) {
  const core = coreDb();
  if (Array.isArray(assetIds) && assetIds.length) {
    const marks = assetIds.map(() => '?').join(',');
    const rows = await safeAll(core, `SELECT asset_id, COUNT(*)::int AS docs FROM core.vehicle_documents WHERE asset_id IN (${marks}) GROUP BY asset_id`, assetIds);
    return Object.fromEntries(rows.map((r) => [String(r.asset_id), { status: 'ok', docs: num(r.docs) }]));
  }
  return {};
}

async function listTasks() {
  return safeAll(coreDb(), `
    SELECT t.*, a.code AS asset_code, a.registration
      FROM core.vehicle_renewal_tasks t
      LEFT JOIN core.vehicle_documents d ON d.id = t.document_id
      LEFT JOIN core.assets a ON a.id = d.asset_id
     ORDER BY t.id DESC
     LIMIT 200
  `);
}

async function getAssetDocuments(assetId) {
  const core = coreDb();
  const id = Number(assetId) || 0;
  const rows = await safeAll(core, `
    SELECT d.*, t.code AS type_code, t.name AS type_name,
           v.doc_number AS document_no, v.doc_number, v.issue_date, v.valid_until AS expiry_date, v.valid_until, v.verified_at
      FROM core.vehicle_documents d
      JOIN core.vehicle_doc_types t ON t.id = d.doc_type_id
      LEFT JOIN core.vehicle_doc_versions v ON v.id = d.current_version_id
     WHERE d.asset_id = ?
     ORDER BY t.sort_order, d.id
  `, [id]);
  return { asset_id: id, documents: rows };
}

async function getDocumentById(docId) {
  return safeGet(coreDb(), `
    SELECT d.*, t.code AS type_code, t.name AS type_name,
           v.doc_number AS document_no, v.doc_number, v.issue_date, v.valid_until AS expiry_date, v.valid_until
      FROM core.vehicle_documents d
      JOIN core.vehicle_doc_types t ON t.id = d.doc_type_id
      LEFT JOIN core.vehicle_doc_versions v ON v.id = d.current_version_id
     WHERE d.id = ?
  `, [Number(docId) || 0]);
}

async function getDocumentHistory(docId) {
  return safeAll(coreDb(), 'SELECT * FROM core.vehicle_doc_versions WHERE document_id = ? ORDER BY id DESC', [Number(docId) || 0]);
}

async function getAttachment(attId) {
  return safeGet(coreDb(), 'SELECT * FROM core.vehicle_doc_attachments WHERE id = ?', [Number(attId) || 0]);
}

async function createTask(user, docId, body = {}) {
  const core = coreDb();
  const stage = body.stage || body.status || 'not_started';
  const res = await core.run(
    `INSERT INTO core.vehicle_renewal_tasks (document_id, stage, target_date, assigned_to, checklist_json, estimated_cost, temporary_receipt_no)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      Number(docId),
      stage,
      body.target_date || null,
      body.assigned_to ? Number(body.assigned_to) : (user ? user.id : null),
      body.checklist_json || null,
      Number(body.estimated_cost || 0),
      body.temporary_receipt_no || null,
    ],
    { returning: 'id' }
  );
  return safeGet(core, 'SELECT * FROM core.vehicle_renewal_tasks WHERE id = ?', [Number(res.lastInsertRowid)]);
}

async function updateTask(taskId, body = {}) {
  const core = coreDb();
  const stage = body.stage || body.status || null;
  await core.run(
    `UPDATE core.vehicle_renewal_tasks
        SET stage = COALESCE(?, stage),
            target_date = COALESCE(?, target_date),
            assigned_to = COALESCE(?, assigned_to),
            temporary_receipt_no = COALESCE(?, temporary_receipt_no),
            updated_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
    [stage, body.target_date || null, body.assigned_to ? Number(body.assigned_to) : null, body.temporary_receipt_no || null, Number(taskId)]
  );
  return safeGet(core, 'SELECT * FROM core.vehicle_renewal_tasks WHERE id = ?', [Number(taskId)]);
}

async function setExemption(docId, isExempt, reason) {
  const core = coreDb();
  await core.run(
    `UPDATE core.vehicle_documents SET is_exempt = ?, exemption_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [Boolean(isExempt), isExempt ? (reason || null) : null, Number(docId)]
  );
  return getDocumentById(docId);
}

async function deleteDocument(docId) {
  const core = coreDb();
  await core.run('DELETE FROM core.vehicle_documents WHERE id = ?', [Number(docId)]);
  return { ok: true, id: Number(docId) };
}

async function deleteAttachment(attId) {
  const core = coreDb();
  await core.run('DELETE FROM core.vehicle_doc_attachments WHERE id = ?', [Number(attId)]);
  return { ok: true, id: Number(attId) };
}

module.exports = {
  listDocTypes,
  getFleetComplianceSummary,
  getUpcomingExpirations,
  getExpiryDashboard,
  getComplianceBadges,
  listTasks,
  getAssetDocuments,
  getDocumentById,
  getDocumentHistory,
  getAttachment,
  createTask,
  updateTask,
  setExemption,
  deleteDocument,
  deleteAttachment,
};
