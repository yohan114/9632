'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../../config');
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

function evaluateDocStatusPg(doc, curVer, refDate) {
  if (doc.is_exempt) {
    return { status: 'exempt', is_exempt: true, days_remaining: null, badge: { text: 'Exempt', color: 'gray', level: 'muted' } };
  }
  if (!curVer || !curVer.valid_until) {
    return { status: 'missing', is_exempt: false, days_remaining: null, badge: { text: 'Missing', color: 'amber', level: 'warning' } };
  }
  const expStr = String(curVer.valid_until).slice(0, 10);
  if (expStr === '9999-12-31') {
    return { status: 'valid', is_exempt: false, days_remaining: 9999, badge: { text: 'Permanent', color: 'green', level: 'ok' } };
  }
  const refMs = Date.parse(refDate + 'T00:00:00Z');
  const diffDays = Math.round((Date.parse(expStr + 'T00:00:00Z') - refMs) / 86400000);
  if (diffDays < 0) return { status: 'expired', is_exempt: false, days_remaining: diffDays, badge: { text: `Expired (${Math.abs(diffDays)}d)`, color: 'red', level: 'danger' } };
  if (diffDays === 0) return { status: 'expires_today', is_exempt: false, days_remaining: 0, badge: { text: 'Expires Today', color: 'red', level: 'danger' } };
  if (diffDays <= 7) return { status: 'critical', is_exempt: false, days_remaining: diffDays, badge: { text: `${diffDays}d Left`, color: 'red', level: 'critical' } };
  if (diffDays <= 30) return { status: 'expiring_soon', is_exempt: false, days_remaining: diffDays, badge: { text: `${diffDays}d Left`, color: 'amber', level: 'warning' } };
  return { status: 'valid', is_exempt: false, days_remaining: diffDays, badge: { text: 'Valid', color: 'green', level: 'ok' } };
}

async function getFleetComplianceSummary({ today, projectId = null } = {}) {
  const core = coreDb();
  const refDate = today && /^\d{4}-\d{2}-\d{2}$/.test(today) ? today : new Date().toISOString().slice(0, 10);
  const assetConds = ["registration IS NOT NULL", "TRIM(registration) <> ''", "LOWER(COALESCE(status, 'active')) NOT IN ('scrapped', 'sold', 'decommissioned')"];
  const assetParams = [];
  if (projectId) {
    assetConds.push('(current_project_id = ? OR home_project_id = ?)');
    assetParams.push(Number(projectId), Number(projectId));
  }
  const [types, assets, docs, openTaskRows, attRows] = await Promise.all([
    listDocTypes(),
    safeAll(core, `
      SELECT id, code, registration, type, asset_class, status, home_project_id, current_project_id
        FROM core.assets
       WHERE ${assetConds.join(' AND ')}
       ORDER BY code ASC
    `, assetParams),
    safeAll(core, `
      SELECT d.*,
             t.code AS type_code, t.code AS doc_type_code,
             t.name AS type_name, t.name AS doc_type_name,
             COALESCE(t.category, 'statutory') AS doc_type_category,
             v.id AS v_id, v.doc_number, v.issue_date, v.valid_from, v.valid_until,
             v.verified_at, v.status AS version_status
        FROM core.vehicle_documents d
        JOIN core.vehicle_doc_types t ON t.id = d.doc_type_id
        LEFT JOIN core.vehicle_doc_versions v ON v.id = d.current_version_id
       ORDER BY t.sort_order, d.id
    `),
    safeAll(core, "SELECT * FROM core.vehicle_renewal_tasks WHERE LOWER(COALESCE(stage,'')) NOT IN ('completed','cancelled') ORDER BY id DESC"),
    safeAll(core, 'SELECT id, version_id, kind, original_filename, mime_type, file_size, uploaded_at FROM core.vehicle_doc_attachments ORDER BY id DESC'),
  ]);

  const docsByAsset = new Map();
  for (const d of docs) {
    const aid = num(d.asset_id);
    if (!docsByAsset.has(aid)) docsByAsset.set(aid, []);
    docsByAsset.get(aid).push(d);
  }
  const taskByDoc = new Map();
  for (const t of openTaskRows) {
    const did = num(t.document_id);
    if (!taskByDoc.has(did)) taskByDoc.set(did, t);
  }
  const attByVer = new Map();
  for (const a of attRows) {
    const vid = num(a.version_id);
    if (!attByVer.has(vid)) attByVer.set(vid, []);
    attByVer.get(vid).push(a);
  }

  const typeBreakdown = {
    revenue_licence: { valid: 0, critical: 0, warning: 0, expiring_soon: 0, expired: 0, missing: 0, exempt: 0 },
    insurance: { valid: 0, critical: 0, warning: 0, expiring_soon: 0, expired: 0, missing: 0, exempt: 0 },
    emission: { valid: 0, critical: 0, warning: 0, expiring_soon: 0, expired: 0, missing: 0, exempt: 0 },
    fitness: { valid: 0, critical: 0, warning: 0, expiring_soon: 0, expired: 0, missing: 0, exempt: 0 },
  };
  for (const t of types) {
    const k = String(t.code || '').toLowerCase();
    if (k && !typeBreakdown[k]) {
      typeBreakdown[k] = { id: num(t.id), code: t.code, name: t.name, valid: 0, critical: 0, warning: 0, expiring_soon: 0, expired: 0, missing: 0, exempt: 0 };
    }
  }

  let fullyCompliant = 0, criticalCount = 0, warningCount = 0, expiredCount = 0, missingCount = 0, exemptCount = 0;
  let validDocs = 0, expSoonDocs = 0, expiredDocs = 0, missingDocs = 0, exemptDocs = 0;
  const vehicleDetails = [];

  for (const asset of assets) {
    const aid = num(asset.id);
    const rawDocs = docsByAsset.get(aid) || [];
    const mappedDocs = rawDocs.map((d) => {
      const curVer = d.current_version_id ? {
        id: num(d.current_version_id),
        doc_number: d.doc_number,
        issue_date: d.issue_date,
        valid_from: d.valid_from,
        valid_until: d.valid_until,
        verified_at: d.verified_at,
        status: d.version_status,
      } : null;
      const evaluation = evaluateDocStatusPg(d, curVer, refDate);
      return {
        ...d,
        id: num(d.id),
        asset_id: aid,
        doc_type_id: num(d.doc_type_id),
        current_version: curVer,
        evaluation,
        active_task: taskByDoc.get(num(d.id)) || null,
        attachments: curVer ? (attByVer.get(curVer.id) || []) : [],
      };
    });

    let hasExpired = false, hasCritical = false, hasWarning = false, hasMissing = false;
    let allExempt = mappedDocs.length > 0;
    for (const d of mappedDocs) {
      if (d.is_required === false) continue;
      if (!d.is_exempt) allExempt = false;
      const ev = d.evaluation;
      const tb = typeBreakdown[String(d.doc_type_code || '').toLowerCase()];
      if (ev.is_exempt) { exemptDocs++; if (tb) tb.exempt++; }
      else if (ev.status === 'expired' || ev.status === 'expires_today') { expiredDocs++; hasExpired = true; if (tb) tb.expired++; }
      else if (ev.status === 'critical') { expSoonDocs++; hasCritical = true; if (tb) { tb.critical++; tb.expiring_soon++; } }
      else if (ev.status === 'expiring_soon') { expSoonDocs++; hasWarning = true; if (tb) { tb.warning++; tb.expiring_soon++; } }
      else if (ev.status === 'missing') { missingDocs++; hasMissing = true; if (tb) tb.missing++; }
      else { validDocs++; if (tb) tb.valid++; }
    }

    let overallStatus = 'compliant';
    if (!mappedDocs.length) { overallStatus = 'missing'; missingCount++; }
    else if (allExempt) { overallStatus = 'exempt'; exemptCount++; }
    else if (hasExpired) { overallStatus = 'expired'; expiredCount++; }
    else if (hasCritical) { overallStatus = 'critical'; criticalCount++; }
    else if (hasWarning) { overallStatus = 'warning'; warningCount++; }
    else if (hasMissing) { overallStatus = 'missing'; missingCount++; }
    else { fullyCompliant++; }

    vehicleDetails.push({
      asset_id: aid,
      code: asset.code,
      registration: asset.registration,
      type: asset.type,
      overall_status: overallStatus,
      documents: mappedDocs,
    });
  }

  const totalVehicles = assets.length;
  const pct = totalVehicles > 0 ? Math.round((fullyCompliant / totalVehicles) * 100) : 100;
  const upcomingExpirations = await getUpcomingExpirations({ daysAhead: 60, today: refDate, projectId });

  return {
    as_of: refDate,
    as_of_date: refDate,
    kpis: {
      total_vehicles: totalVehicles,
      fully_compliant: fullyCompliant,
      compliance_percentage: pct,
      expired_count: expiredCount,
      critical_count: criticalCount,
      warning_count: warningCount,
      missing_count: missingCount,
      exempt_count: exemptCount,
    },
    type_breakdown: typeBreakdown,
    vehicles: vehicleDetails,
    upcoming_expirations: upcomingExpirations,
    total_documents: docs.length,
    valid: validDocs,
    expiring_soon: expSoonDocs,
    expired: expiredDocs,
    missing: missingDocs,
    exempt: exemptDocs,
    open_tasks: openTaskRows.length,
    types_count: types.length,
    by_type: Object.entries(typeBreakdown).map(([code, v]) => ({ code, ...v })),
  };
}

async function getUpcomingExpirations({ daysAhead = 30, today, projectId = null } = {}) {
  const core = coreDb();
  const refDate = today && /^\d{4}-\d{2}-\d{2}$/.test(today) ? today : new Date().toISOString().slice(0, 10);
  const refMs = Date.parse(refDate + 'T00:00:00Z');
  const limitDate = new Date(refMs + Math.max(1, Number(daysAhead) || 30) * 86400000).toISOString().slice(0, 10);
  const params = [limitDate];
  let assetFilter = '';
  if (projectId) {
    assetFilter = ' AND (a.current_project_id = ? OR a.home_project_id = ?)';
    params.push(Number(projectId), Number(projectId));
  }
  const rows = await safeAll(core, `
    SELECT d.id AS document_id, d.asset_id, d.is_exempt,
           a.code AS asset_code, a.registration, a.type AS asset_type,
           t.code AS type_code, t.code AS doc_type_code,
           t.name AS type_name, t.name AS doc_type_name,
           v.id AS version_id, v.doc_number AS document_no, v.doc_number,
           v.issue_date, v.valid_from, v.valid_until AS expiry_date, v.valid_until,
           v.status AS version_status
      FROM core.vehicle_documents d
      JOIN core.vehicle_doc_versions v ON v.id = d.current_version_id
      JOIN core.vehicle_doc_types t ON t.id = d.doc_type_id
      JOIN core.assets a ON a.id = d.asset_id
     WHERE d.is_exempt IS NOT TRUE
       AND v.valid_until IS NOT NULL
       AND CAST(v.valid_until AS TEXT) <> '9999-12-31'
       AND CAST(v.valid_until AS TEXT) <= ?
       ${assetFilter}
     ORDER BY v.valid_until ASC
     LIMIT 300
  `, params);
  return rows.map((r) => {
    const expStr = String(r.valid_until || '').slice(0, 10);
    const days = Math.round((Date.parse(expStr + 'T00:00:00Z') - refMs) / 86400000);
    const badge = days < 0
      ? { text: `Expired (${Math.abs(days)}d ago)`, color: 'red', level: 'danger' }
      : days === 0
        ? { text: 'Expires Today', color: 'red', level: 'danger' }
        : days <= 7
          ? { text: `${days}d Left`, color: 'red', level: 'critical' }
          : days <= 14
            ? { text: `${days}d Left`, color: 'amber', level: 'warning' }
            : { text: `${days}d Left`, color: 'blue', level: 'info' };
    return { ...r, days_remaining: days, is_expired: days < 0, badge };
  });
}

async function getExpiryDashboard({ today, projectId = null } = {}) {
  const core = coreDb();
  const refDate = today && /^\d{4}-\d{2}-\d{2}$/.test(today) ? today : new Date().toISOString().slice(0, 10);
  const [rows, missingRow] = await Promise.all([
    getUpcomingExpirations({ daysAhead: 30, today: refDate, projectId }),
    safeGet(core, `
      SELECT COUNT(*)::int AS c
        FROM core.vehicle_documents vd
        JOIN core.assets a ON a.id = vd.asset_id
        LEFT JOIN core.vehicle_doc_versions v ON v.id = vd.current_version_id
       WHERE vd.is_required IS TRUE
         AND vd.is_exempt IS NOT TRUE
         AND LOWER(COALESCE(a.status, 'active')) NOT IN ('scrapped', 'sold', 'decommissioned')
         AND (v.id IS NULL OR COALESCE(v.status, '') <> 'verified')
    `, [], { c: 0 }),
  ]);
  const buckets = { expired: [], critical_7d: [], warning_14d: [], upcoming_30d: [] };
  for (const r of rows) {
    if (r.days_remaining < 0) buckets.expired.push(r);
    else if (r.days_remaining <= 7) buckets.critical_7d.push(r);
    else if (r.days_remaining <= 14) buckets.warning_14d.push(r);
    else buckets.upcoming_30d.push(r);
  }
  const totalWithin30 = buckets.critical_7d.length + buckets.warning_14d.length + buckets.upcoming_30d.length;
  return {
    as_of: refDate,
    buckets,
    expired: buckets.expired,
    within_7: buckets.critical_7d,
    within_14: buckets.warning_14d,
    within_30: buckets.upcoming_30d,
    counts: {
      expired: buckets.expired.length,
      critical_7d: buckets.critical_7d.length,
      warning_14d: buckets.warning_14d.length,
      upcoming_30d: buckets.upcoming_30d.length,
      total_within_30d: totalWithin30,
      missing_mandatory_count: num(missingRow?.c),
      within_7: buckets.critical_7d.length,
      within_14: buckets.warning_14d.length,
      within_30: buckets.upcoming_30d.length,
    },
  };
}

async function getComplianceBadges({ assetIds } = {}) {
  const core = coreDb();
  const refDate = new Date().toISOString().slice(0, 10);
  const by_asset_id = {};
  const by_code = {};
  if (Array.isArray(assetIds) && assetIds.length) {
    const marks = assetIds.map(() => '?').join(',');
    const rows = await safeAll(core, `
      SELECT d.asset_id, a.code, d.is_required, d.is_exempt, d.current_version_id, v.valid_until
        FROM core.vehicle_documents d
        LEFT JOIN core.assets a ON a.id = d.asset_id
        LEFT JOIN core.vehicle_doc_versions v ON v.id = d.current_version_id
       WHERE d.asset_id IN (${marks})
    `, assetIds.map(Number));
    const grouped = new Map();
    for (const r of rows) {
      const aid = num(r.asset_id);
      if (!grouped.has(aid)) grouped.set(aid, { code: r.code, expired: 0, critical: 0, warning: 0, missing: 0, valid: 0, exempt: 0, total: 0 });
      const g = grouped.get(aid);
      g.total++;
      const ev = evaluateDocStatusPg(r, r.current_version_id ? { valid_until: r.valid_until } : null, refDate);
      if (ev.is_exempt) g.exempt++;
      else if (ev.status === 'expired' || ev.status === 'expires_today') g.expired++;
      else if (ev.status === 'critical') g.critical++;
      else if (ev.status === 'expiring_soon') g.warning++;
      else if (ev.status === 'missing') g.missing++;
      else g.valid++;
    }
    for (const [aid, g] of grouped.entries()) {
      const status = g.expired > 0 ? 'expired' : g.critical > 0 ? 'critical' : g.warning > 0 ? 'warning' : g.missing > 0 ? 'missing' : 'compliant';
      const entry = { status, docs: g.total, expired: g.expired, critical: g.critical, warning: g.warning, missing: g.missing, valid: g.valid };
      by_asset_id[String(aid)] = entry;
      if (g.code) by_code[String(g.code)] = entry;
    }
  }
  return { as_of: refDate, by_asset_id, by_code };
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
    SELECT d.*,
           t.code AS type_code, t.code AS doc_type_code,
           t.name AS type_name, t.name AS doc_type_name,
           COALESCE(t.category, 'statutory') AS doc_type_category,
           v.doc_number AS document_no, v.doc_number, v.issue_date,
           v.valid_until AS expiry_date, v.valid_until, v.verified_at,
           v.status AS version_status
      FROM core.vehicle_documents d
      JOIN core.vehicle_doc_types t ON t.id = d.doc_type_id
      LEFT JOIN core.vehicle_doc_versions v ON v.id = d.current_version_id
     WHERE d.asset_id = ?
     ORDER BY t.sort_order, d.id
  `, [id]);
  const verIds = rows.map((r) => Number(r.current_version_id)).filter(Boolean);
  const attByVer = new Map();
  if (verIds.length) {
    const marks = verIds.map(() => '?').join(',');
    const atts = await safeAll(core, `
      SELECT id, version_id, kind, original_filename, mime_type, file_size, uploaded_at
        FROM core.vehicle_doc_attachments
       WHERE version_id IN (${marks})
       ORDER BY id DESC
    `, verIds);
    for (const a of atts) {
      const k = Number(a.version_id);
      if (!attByVer.has(k)) attByVer.set(k, []);
      attByVer.get(k).push(a);
    }
  }
  const refMs = Date.parse(new Date().toISOString().slice(0, 10) + 'T00:00:00Z');
  return rows.map((r) => {
    let badge = { text: 'Missing', color: 'amber' };
    let status = 'missing';
    let daysRemaining = null;
    if (r.is_exempt) {
      badge = { text: 'Exempt', color: 'gray' };
      status = 'exempt';
    } else if (r.current_version_id && r.valid_until) {
      const expStr = String(r.valid_until).slice(0, 10);
      if (expStr === '9999-12-31') {
        badge = { text: 'Permanent', color: 'green' };
        status = 'valid';
      } else {
        daysRemaining = Math.round((Date.parse(expStr + 'T00:00:00Z') - refMs) / 86400000);
        if (daysRemaining < 0) { badge = { text: `Expired (${Math.abs(daysRemaining)}d)`, color: 'red' }; status = 'expired'; }
        else if (daysRemaining <= 14) { badge = { text: `Expiring (${daysRemaining}d)`, color: 'amber' }; status = 'expiring'; }
        else if (daysRemaining <= 30) { badge = { text: `Due soon (${daysRemaining}d)`, color: 'blue' }; status = 'due_soon'; }
        else { badge = { text: 'Valid', color: 'green' }; status = 'valid'; }
      }
    }
    return {
      ...r,
      current_version: r.current_version_id ? {
        id: r.current_version_id,
        doc_number: r.doc_number,
        issue_date: r.issue_date,
        valid_until: r.valid_until,
        verified_at: r.verified_at,
        status: r.version_status,
      } : null,
      evaluation: { status, days_remaining: daysRemaining, badge },
      attachments: r.current_version_id ? (attByVer.get(Number(r.current_version_id)) || []) : [],
    };
  });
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
  const row = await safeGet(coreDb(), 'SELECT * FROM core.vehicle_doc_attachments WHERE id = ?', [Number(attId) || 0]);
  if (!row) return null;
  const rel = String(row.file_path || '').replace(/^\/+/, '');
  const abs = rel ? path.resolve(config.uploadDir, rel.replace(/^uploads[\\/]/, '')) : null;
  return { ...row, absolute_path: abs, exists_on_disk: Boolean(abs && fs.existsSync(abs)) };
}

async function addAttachment(versionId, { originalFilename, mimeType, buffer, kind = 'certificate' }, user) {
  const core = coreDb();
  const ver = await safeGet(core, `
    SELECT v.id, v.document_id, d.asset_id
      FROM core.vehicle_doc_versions v
      JOIN core.vehicle_documents d ON d.id = v.document_id
     WHERE v.id = ?
  `, [Number(versionId) || 0]);
  if (!ver) {
    const err = new Error('Document version not found');
    err.status = 404;
    throw err;
  }
  const safeName = String(originalFilename || 'attachment.bin').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  const stored = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${safeName}`;
  const relPath = `vehicle_documents/${ver.asset_id}/${stored}`;
  const absPath = path.resolve(config.uploadDir, relPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, buffer);
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const res = await core.run(
    `INSERT INTO core.vehicle_doc_attachments
       (version_id, kind, original_filename, stored_filename, file_path, mime_type, file_size, sha256, uploaded_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [ver.id, kind || 'certificate', safeName, stored, relPath, mimeType || 'application/octet-stream', buffer.length, sha256, user ? user.id : null],
    { returning: 'id' }
  );
  return getAttachment(res.lastInsertRowid);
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

async function createDraftVersion(docId, body = {}, user = null) {
  const core = coreDb();
  const doc = await safeGet(core, 'SELECT * FROM core.vehicle_documents WHERE id = ?', [Number(docId) || 0]);
  if (!doc) { const e = new Error('Vehicle document not found'); e.status = 404; throw e; }
  const today = new Date().toISOString().slice(0, 10);
  const docNumber = String(body.doc_number || body.document_number || body.policy_number || `DOC-${doc.id}-${Date.now()}`).trim();
  const issueDate = String(body.issue_date || today).slice(0, 10);
  const validFrom = String(body.valid_from || issueDate).slice(0, 10);
  const validUntil = String(body.valid_until || body.valid_to || body.expiry_date || '2027-12-31').slice(0, 10);
  const issuerName = body.issuer_name || body.provider || null;
  const costAmount = Number(body.cost_amount ?? body.renewal_cost ?? 0) || 0;
  const status = ['draft', 'pending_verification'].includes(String(body.status || '')) ? String(body.status) : 'draft';
  const verNoRow = await safeGet(core, 'SELECT COALESCE(MAX(version_no), 0)::int AS m FROM core.vehicle_doc_versions WHERE document_id = ?', [doc.id]);
  const nextVer = Number(verNoRow?.m || 0) + 1;
  const res = await core.run(
    `INSERT INTO core.vehicle_doc_versions
       (document_id, version_no, doc_number, issuer_name, issue_date, valid_from, valid_until, valid_until_time,
        cost_amount, policy_type, responsible_user_id, notes, status, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      doc.id, nextVer, docNumber, issuerName, issueDate, validFrom, validUntil, body.valid_until_time || null,
      costAmount, body.policy_type || null, body.responsible_user_id ? Number(body.responsible_user_id) : (user ? user.id : null),
      body.notes || null, status, user ? user.id : null,
    ],
    { returning: 'id' }
  );
  return safeGet(core, 'SELECT * FROM core.vehicle_doc_versions WHERE id = ?', [Number(res.lastInsertRowid)]);
}

async function updateDraftVersion(versionId, body = {}) {
  const core = coreDb();
  const ver = await safeGet(core, 'SELECT * FROM core.vehicle_doc_versions WHERE id = ?', [Number(versionId) || 0]);
  if (!ver) { const e = new Error('Document version not found'); e.status = 404; throw e; }
  if (ver.status === 'active' || ver.status === 'verified') {
    const e = new Error('Verified/active document versions cannot be edited'); e.status = 409; throw e;
  }
  const sets = [];
  const params = [];
  const docNo = body.doc_number ?? body.document_number;
  if (docNo !== undefined) { sets.push('doc_number = ?'); params.push(String(docNo).trim()); }
  if (body.issuer_name !== undefined || body.provider !== undefined) { sets.push('issuer_name = ?'); params.push(body.issuer_name ?? body.provider ?? null); }
  if (body.issue_date !== undefined) { sets.push('issue_date = ?'); params.push(String(body.issue_date).slice(0, 10)); }
  if (body.valid_from !== undefined) { sets.push('valid_from = ?'); params.push(String(body.valid_from).slice(0, 10)); }
  if (body.valid_until !== undefined || body.valid_to !== undefined || body.expiry_date !== undefined) {
    sets.push('valid_until = ?'); params.push(String(body.valid_until ?? body.valid_to ?? body.expiry_date).slice(0, 10));
  }
  if (body.cost_amount !== undefined || body.renewal_cost !== undefined) {
    sets.push('cost_amount = ?'); params.push(Number(body.cost_amount ?? body.renewal_cost ?? 0) || 0);
  }
  if (body.policy_type !== undefined) { sets.push('policy_type = ?'); params.push(body.policy_type || null); }
  if (body.notes !== undefined) { sets.push('notes = ?'); params.push(body.notes || null); }
  if (body.status !== undefined) { sets.push('status = ?'); params.push(String(body.status)); }
  if (sets.length) {
    await core.run(`UPDATE core.vehicle_doc_versions SET ${sets.join(', ')} WHERE id = ?`, [...params, ver.id]);
  }
  return safeGet(core, 'SELECT * FROM core.vehicle_doc_versions WHERE id = ?', [ver.id]);
}

async function verifyVersion(versionId, { decision, notes = '' }, user = null) {
  const core = coreDb();
  const ver = await safeGet(core, 'SELECT * FROM core.vehicle_doc_versions WHERE id = ?', [Number(versionId) || 0]);
  if (!ver) { const e = new Error('Document version not found'); e.status = 404; throw e; }
  const today = new Date().toISOString().slice(0, 10);
  if (decision === 'reject') {
    await core.run(
      `UPDATE core.vehicle_doc_versions SET status = 'rejected', verified_by = ?, verified_at = NOW(), verification_notes = ? WHERE id = ?`,
      [user ? user.id : null, notes || null, ver.id]
    );
  } else {
    const isFuture = String(ver.valid_from || '').slice(0, 10) > today;
    const nextStatus = isFuture ? 'future_verified' : 'active';
    await core.withTransaction(async (tx) => {
      if (!isFuture) {
        await tx.run(
          `UPDATE core.vehicle_doc_versions SET status = 'superseded' WHERE document_id = ? AND id <> ? AND status = 'active'`,
          [ver.document_id, ver.id]
        );
        await tx.run(
          `UPDATE core.vehicle_documents SET current_version_id = ?, updated_at = NOW() WHERE id = ?`,
          [ver.id, ver.document_id]
        );
      }
      await tx.run(
        `UPDATE core.vehicle_doc_versions SET status = ?, verified_by = ?, verified_at = NOW(), verification_notes = ? WHERE id = ?`,
        [nextStatus, user ? user.id : null, notes || null, ver.id]
      );
    });
  }
  return safeGet(core, 'SELECT * FROM core.vehicle_doc_versions WHERE id = ?', [ver.id]);
}

async function promoteFutureVersions(todayStr) {
  const core = coreDb();
  const today = String(todayStr || new Date().toISOString().slice(0, 10)).slice(0, 10);
  const due = await safeAll(
    core,
    `SELECT id, document_id FROM core.vehicle_doc_versions WHERE status = 'future_verified' AND valid_from <= ?`,
    [today]
  );
  const promoted = [];
  for (const v of due) {
    await core.withTransaction(async (tx) => {
      await tx.run(`UPDATE core.vehicle_doc_versions SET status = 'superseded' WHERE document_id = ? AND id <> ? AND status = 'active'`, [v.document_id, v.id]);
      await tx.run(`UPDATE core.vehicle_doc_versions SET status = 'active' WHERE id = ?`, [v.id]);
      await tx.run(`UPDATE core.vehicle_documents SET current_version_id = ?, updated_at = NOW() WHERE id = ?`, [v.id, v.document_id]);
    });
    promoted.push(Number(v.id));
  }
  return promoted;
}

async function runDailyReminderCheck({ today } = {}) {
  const promoted = await promoteFutureVersions(today);
  const summary = await getFleetComplianceSummary();
  return { promoted_count: promoted.length, reminders_logged: 0, summary };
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
  addAttachment,
  createTask,
  updateTask,
  setExemption,
  deleteDocument,
  deleteAttachment,
  createDraftVersion,
  updateDraftVersion,
  verifyVersion,
  promoteFutureVersions,
  runDailyReminderCheck,
};
