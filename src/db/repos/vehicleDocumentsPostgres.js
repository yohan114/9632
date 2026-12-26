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

async function getAssetComplianceMap({ assetIds, today } = {}) {
  const core = coreDb();
  const refDate = today && /^\d{4}-\d{2}-\d{2}$/.test(today) ? today : new Date().toISOString().slice(0, 10);
  const by_asset_id = {};
  if (!Array.isArray(assetIds) || !assetIds.length) {
    return { as_of: refDate, by_asset_id };
  }
  const cleanIds = [...new Set(assetIds.map(Number).filter((n) => Number.isFinite(n) && n > 0))];
  if (!cleanIds.length) return { as_of: refDate, by_asset_id };
  const marks = cleanIds.map(() => '?').join(',');
  const rows = await safeAll(core, `
    SELECT d.asset_id, a.code AS asset_code, d.is_required, d.is_exempt, d.current_version_id,
           t.code AS doc_type_code, t.name AS doc_type_name, v.valid_until
      FROM core.vehicle_documents d
      JOIN core.vehicle_doc_types t ON t.id = d.doc_type_id
      LEFT JOIN core.assets a ON a.id = d.asset_id
      LEFT JOIN core.vehicle_doc_versions v ON v.id = d.current_version_id
     WHERE d.asset_id IN (${marks})
  `, cleanIds);

  for (const r of rows) {
    const aid = num(r.asset_id);
    const key = String(aid);
    if (!by_asset_id[key]) {
      by_asset_id[key] = {
        asset_id: aid,
        asset_code: r.asset_code || `#${aid}`,
        insurance_expired: false,
        rl_expired: false,
        expired_docs: [],
      };
    }
    const ev = evaluateDocStatusPg(r, r.current_version_id ? { valid_until: r.valid_until } : null, refDate);
    if (!ev.is_exempt && (ev.status === 'expired' || ev.status === 'expires_today')) {
      const code = String(r.doc_type_code || '').toLowerCase();
      if (code === 'insurance') by_asset_id[key].insurance_expired = true;
      if (code === 'revenue_licence') by_asset_id[key].rl_expired = true;
      by_asset_id[key].expired_docs.push({
        doc_type_code: r.doc_type_code,
        doc_type_name: r.doc_type_name,
        valid_until: r.valid_until ? String(r.valid_until).slice(0, 10) : null,
        days_remaining: ev.days_remaining,
      });
    }
  }
  return { as_of: refDate, by_asset_id };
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

async function lookupAssetForBulkImportPg(core, row = {}) {
  if (row.asset_id) {
    const a = await safeGet(core, 'SELECT id, code, registration, ec_code FROM core.assets WHERE id = ?', [Number(row.asset_id) || 0]);
    if (a) return a;
  }
  const raw = String(row.vehicle || row.code || row.registration || '').trim();
  if (!raw) return null;
  const norm = raw.toUpperCase().replace(/[^A-Z0-9]+/g, '');
  return safeGet(
    core,
    `SELECT id, code, registration, ec_code
       FROM core.assets
      WHERE UPPER(COALESCE(code_norm, '')) = ?
         OR UPPER(REGEXP_REPLACE(COALESCE(code, ''), '[^A-Za-z0-9]+', '', 'g')) = ?
         OR UPPER(REGEXP_REPLACE(COALESCE(registration, ''), '[^A-Za-z0-9]+', '', 'g')) = ?
         OR UPPER(REGEXP_REPLACE(COALESCE(ec_code, ''), '[^A-Za-z0-9]+', '', 'g')) = ?
      LIMIT 1`,
    [norm, norm, norm, norm]
  );
}

async function ensureContainerPg(core, assetId, docTypeId) {
  let container = await safeGet(
    core,
    'SELECT id FROM core.vehicle_documents WHERE asset_id = ? AND doc_type_id = ? LIMIT 1',
    [assetId, docTypeId]
  );
  if (container) return container;
  await core.run(
    `INSERT INTO core.vehicle_documents (asset_id, doc_type_id, created_at, updated_at)
     VALUES (?, ?, NOW(), NOW())
     ON CONFLICT (asset_id, doc_type_id) DO NOTHING`,
    [assetId, docTypeId]
  );
  return safeGet(
    core,
    'SELECT id FROM core.vehicle_documents WHERE asset_id = ? AND doc_type_id = ? LIMIT 1',
    [assetId, docTypeId]
  );
}

async function bulkImport(rows, { autoVerifyDefault = false, canVerify = false, user = null } = {}) {
  const core = coreDb();
  const docTypes = await listDocTypes();
  const findDocType = (raw) => {
    const k = String(raw || '').trim().toLowerCase();
    if (!k) return null;
    return docTypes.find((t) => String(t.code).toLowerCase() === k || String(t.name).toLowerCase() === k) || null;
  };

  const imported = [];
  const skipped = [];

  for (let idx = 0; idx < rows.length; idx++) {
    const r = rows[idx] || {};
    const asset = await lookupAssetForBulkImportPg(core, r);
    if (!asset) {
      skipped.push({ index: idx, reason: 'vehicle_not_found', input: r.vehicle || r.code || r.registration || r.asset_id || null });
      continue;
    }

    const docType = findDocType(r.doc_type || r.doc_type_code);
    if (!docType) {
      skipped.push({ index: idx, asset_id: asset.id, reason: 'invalid_doc_type', input: r.doc_type || r.doc_type_code || null });
      continue;
    }

    const validUntil = r.valid_until ? String(r.valid_until).trim().slice(0, 10) : '';
    if (validUntil && !/^\d{4}-\d{2}-\d{2}$/.test(validUntil)) {
      skipped.push({ index: idx, asset_id: asset.id, doc_type: docType.code, reason: 'invalid_valid_until_date' });
      continue;
    }
    if (docType.is_renewable && !validUntil) {
      skipped.push({ index: idx, asset_id: asset.id, doc_type: docType.code, reason: 'valid_until_required' });
      continue;
    }

    const docNumber = String(r.doc_number || '').trim()
      || (validUntil ? `BULK-${String(docType.code).toUpperCase()}-${validUntil}` : `BULK-${String(docType.code).toUpperCase()}-${asset.id}`);
    const validFrom = r.valid_from ? String(r.valid_from).trim().slice(0, 10) : undefined;
    const issueDate = r.issue_date ? String(r.issue_date).trim().slice(0, 10) : undefined;

    const container = await ensureContainerPg(core, Number(asset.id), Number(docType.id));
    if (!container) {
      skipped.push({ index: idx, asset_id: asset.id, doc_type: docType.code, reason: 'document_container_missing' });
      continue;
    }

    const ver = await createDraftVersion(container.id, {
      doc_number: docNumber,
      issuer_name: r.issuer_name || null,
      issue_date: issueDate,
      valid_from: validFrom,
      valid_until: validUntil || undefined,
      cost_amount: r.cost_amount != null ? Number(r.cost_amount) : 0,
      notes: r.notes || null,
      status: 'pending_verification',
    }, user);

    let finalVer = ver;
    const shouldVerify = r.verify !== undefined ? Boolean(r.verify) : autoVerifyDefault;
    if (shouldVerify && canVerify && ver && ver.id) {
      finalVer = await verifyVersion(ver.id, {
        decision: 'approve',
        notes: 'Bulk import verified',
      }, user);
    }

    imported.push({
      index: idx,
      asset_id: Number(asset.id),
      asset_code: asset.code,
      document_id: Number(container.id),
      version_id: Number(finalVer.id),
      doc_type: docType.code,
      doc_number: finalVer.doc_number,
      valid_until: finalVer.valid_until,
      status: finalVer.status,
    });
  }

  return {
    ok: true,
    imported_count: imported.length,
    skipped_count: skipped.length,
    imported,
    skipped,
  };
}

async function bulkRenew(items, { autoVerifyDefault = false, canVerify = false, today = null, user = null } = {}) {
  const core = coreDb();
  const todayStr = today && /^\d{4}-\d{2}-\d{2}$/.test(today)
    ? today
    : new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(new Date());
  const renewed = [];
  const skipped = [];

  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx] || {};
    const docId = Number(it.document_id) || 0;
    if (!docId) {
      skipped.push({ index: idx, reason: 'missing_document_id' });
      continue;
    }
    const container = await safeGet(core, 'SELECT id, asset_id, doc_type_id FROM core.vehicle_documents WHERE id = ?', [docId]);
    if (!container) {
      skipped.push({ index: idx, document_id: docId, reason: 'document_not_found' });
      continue;
    }
    const validUntil = it.valid_until ? String(it.valid_until).trim().slice(0, 10) : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(validUntil)) {
      skipped.push({ index: idx, document_id: docId, reason: 'invalid_valid_until_date' });
      continue;
    }

    const validFrom = it.valid_from ? String(it.valid_from).trim().slice(0, 10) : todayStr;
    const issueDate = it.issue_date ? String(it.issue_date).trim().slice(0, 10) : validFrom;
    const docNumber = String(it.doc_number || '').trim() || `REN-${docId}-${validUntil}`;

    const ver = await createDraftVersion(docId, {
      doc_number: docNumber,
      issuer_name: it.issuer_name || null,
      issue_date: issueDate,
      valid_from: validFrom,
      valid_until: validUntil,
      cost_amount: it.cost_amount != null ? Number(it.cost_amount) : 0,
      notes: it.notes || 'Bulk statutory renewal',
      status: 'pending_verification',
    }, user);

    let finalVer = ver;
    const shouldVerify = it.verify !== undefined ? Boolean(it.verify) : autoVerifyDefault;
    if (shouldVerify && canVerify && ver && ver.id) {
      finalVer = await verifyVersion(ver.id, {
        decision: 'approve',
        notes: 'Bulk renewal verified',
      }, user);
    }

    renewed.push({
      index: idx,
      document_id: docId,
      asset_id: Number(container.asset_id),
      version_id: Number(finalVer.id),
      doc_number: finalVer.doc_number,
      valid_until: finalVer.valid_until,
      status: finalVer.status,
    });
  }

  return {
    ok: true,
    renewed_count: renewed.length,
    skipped_count: skipped.length,
    renewed,
    skipped,
  };
}

const COMMERCIAL_FITNESS_TYPES = new Set([
  'lorry', 'truck', 'mixer', 'truck mixer', 'self loader mixer', 'bowser',
  'bitumen bowser', 'tipper', 'bus', 'prime mover', 'trailer', 'bed',
  'crane', 'mobile crane', 'pump truck', 'boom truck', 'heavy_commercial', 'commercial',
]);

function getColomboToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Colombo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function getColomboNow() {
  const d = new Date();
  const dateStr = getColomboToday();
  const timeStr = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Colombo',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(d);
  return `${dateStr} ${timeStr}`;
}

function calculateDaysRemaining(validUntil, fromDate = getColomboToday()) {
  if (!validUntil || !fromDate) return null;
  const d1 = new Date(`${fromDate}T00:00:00Z`);
  const d2 = new Date(`${validUntil}T00:00:00Z`);
  if (Number.isNaN(d1.getTime()) || Number.isNaN(d2.getTime())) return null;
  return Math.round((d2.getTime() - d1.getTime()) / (1000 * 60 * 60 * 24));
}

function evaluateDocStatus(doc, currentVersion, options = {}) {
  const today = options.today || getColomboToday();
  if (doc && doc.is_exempt) {
    return {
      status: 'exempt',
      days_remaining: null,
      is_expired: false,
      is_exempt: true,
      badge: { text: 'Exempt', color: 'gray', level: 'exempt' },
      needs_action: false,
    };
  }
  if (!currentVersion || currentVersion.status !== 'verified') {
    return {
      status: 'missing',
      days_remaining: null,
      is_expired: true,
      is_exempt: false,
      badge: { text: 'Missing', color: 'red', level: 'danger' },
      needs_action: true,
    };
  }
  if (currentVersion.valid_until === '9999-12-31' || !currentVersion.valid_until) {
    return {
      status: 'valid',
      days_remaining: null,
      is_expired: false,
      is_exempt: false,
      badge: { text: 'Active (Master)', color: 'green', level: 'ok' },
      needs_action: false,
    };
  }
  const days = calculateDaysRemaining(currentVersion.valid_until, today);
  if (days < 0) {
    const overdueDays = Math.abs(days);
    return {
      status: 'expired',
      days_remaining: days,
      overdue_days: overdueDays,
      is_expired: true,
      is_exempt: false,
      badge: { text: `Expired (${overdueDays}d ago)`, color: 'red', level: 'danger' },
      needs_action: true,
    };
  }
  if (days === 0) {
    return { status: 'expires_today', days_remaining: 0, is_expired: false, is_exempt: false, badge: { text: 'Expires Today', color: 'red', level: 'danger' }, needs_action: true };
  }
  if (days <= 7) {
    return { status: 'critical', days_remaining: days, is_expired: false, is_exempt: false, badge: { text: `${days}d Left`, color: 'red', level: 'critical' }, needs_action: true };
  }
  if (days <= 14) {
    return { status: 'expiring_soon', days_remaining: days, is_expired: false, is_exempt: false, badge: { text: `${days}d Left`, color: 'amber', level: 'warning' }, needs_action: true };
  }
  if (days <= 30) {
    return { status: 'due_for_renewal', days_remaining: days, is_expired: false, is_exempt: false, badge: { text: `${days}d Left`, color: 'blue', level: 'info' }, needs_action: true };
  }
  return { status: 'valid', days_remaining: days, is_expired: false, is_exempt: false, badge: { text: 'Valid', color: 'green', level: 'ok' }, needs_action: false };
}

function isFitnessRequiredForAsset(asset) {
  if (!asset) return false;
  const t = String(asset.type || '').trim().toLowerCase();
  const c = String(asset.asset_class || '').trim().toLowerCase();
  if (c === 'heavy_commercial') return true;
  for (const k of COMMERCIAL_FITNESS_TYPES) {
    if (t.includes(k)) return true;
  }
  return false;
}

function buildErlChecklist(asset, docs, targetDate) {
  const byCode = new Map(docs.map((d) => [d.doc_type_code, d]));
  const items = [];

  const crDoc = byCode.get('cr');
  const hasCr = Boolean(crDoc && crDoc.current_version && crDoc.current_version.status === 'verified');
  items.push({
    key: 'cr',
    label: 'Certificate of Registration (CR)',
    required: true,
    passed: hasCr,
    details: hasCr ? `CR No: ${crDoc.current_version.doc_number} on file` : 'CR document missing or not verified',
  });

  const rlDoc = byCode.get('revenue_licence');
  const hasPrevRl = Boolean(rlDoc && rlDoc.current_version);
  items.push({
    key: 'previous_rl',
    label: 'Previous Revenue Licence',
    required: true,
    passed: hasPrevRl,
    details: hasPrevRl
      ? `Previous Licence No: ${rlDoc.current_version.doc_number} (Exp: ${rlDoc.current_version.valid_until})`
      : 'No previous revenue licence on record (first registration requires DMT assessment)',
  });

  const insDoc = byCode.get('insurance');
  const hasActiveIns = Boolean(insDoc && insDoc.current_version && insDoc.current_version.status === 'verified' && insDoc.current_version.valid_until >= targetDate);
  items.push({
    key: 'insurance',
    label: 'Active Insurance Coverage',
    required: true,
    passed: hasActiveIns,
    details: hasActiveIns
      ? `Policy No: ${insDoc.current_version.doc_number} (Valid until ${insDoc.current_version.valid_until})`
      : (insDoc && insDoc.current_version ? `Policy expired on ${insDoc.current_version.valid_until} — renewal requires valid cover` : 'Insurance policy record missing'),
  });

  const emDoc = byCode.get('emission');
  const hasValidEmission = Boolean(emDoc && emDoc.current_version && emDoc.current_version.status === 'verified' && emDoc.current_version.valid_until >= targetDate);
  items.push({
    key: 'emission',
    label: 'Valid Vehicle Emission Certificate',
    required: true,
    passed: hasValidEmission,
    details: hasValidEmission
      ? `Test Certificate No: ${emDoc.current_version.doc_number} (Valid until ${emDoc.current_version.valid_until})`
      : (emDoc && emDoc.current_version ? `Emission test expired on ${emDoc.current_version.valid_until} — must pass test first` : 'Emission certificate missing'),
  });

  const fitDoc = byCode.get('fitness');
  const fitnessRequired = isFitnessRequiredForAsset(asset);
  if (!fitnessRequired) {
    items.push({ key: 'fitness', label: 'Vehicle Fitness Certificate', required: false, passed: true, details: 'Not required for this vehicle category (light / non-commercial)' });
  } else {
    const hasValidFitness = Boolean(fitDoc && fitDoc.current_version && fitDoc.current_version.status === 'verified' && fitDoc.current_version.valid_until >= targetDate);
    items.push({
      key: 'fitness',
      label: 'Vehicle Fitness Certificate (Commercial/Heavy)',
      required: true,
      passed: hasValidFitness,
      details: hasValidFitness
        ? `Fitness Certificate No: ${fitDoc.current_version.doc_number} (Valid until ${fitDoc.current_version.valid_until})`
        : (fitDoc && fitDoc.current_version ? `Fitness certificate expired on ${fitDoc.current_version.valid_until}` : 'Fitness inspection certificate missing for commercial vehicle'),
    });
  }

  const mandatoryItems = items.filter((i) => i.required);
  const ready = mandatoryItems.every((i) => i.passed);
  const blockers = items.filter((i) => i.required && !i.passed).map((i) => i.label);

  return {
    asset_id: asset.id,
    registration: asset.registration,
    asset_code: asset.code,
    ready_for_renewal: ready,
    items,
    blockers,
    evaluated_at: getColomboNow(),
  };
}

const vehicleDocumentsSql = (table) => `
    SELECT vd.*,
           vdt.code AS doc_type_code,
           vdt.name AS doc_type_name,
           vdt.category AS doc_type_category,
           vdt.is_renewable,
           vdt.is_master,
           vdt.default_remind_days,
           vdt.requires_fitness
      FROM ${table('vehicle_documents')} vd
      JOIN ${table('vehicle_doc_types')} vdt ON vdt.id = vd.doc_type_id
     WHERE vd.asset_id = ?
     ORDER BY vdt.sort_order, vdt.id
  `;

async function getVehicleDocumentsAsync(assetId, options = {}, db = coreDb()) {
  const { readAll, readOne } = require('./assetsRepo');
  const today = options.today || getColomboToday();
  const table = (name) => db.table(name);
  await db.run(`INSERT INTO ${table('vehicle_documents')} (asset_id, doc_type_id, is_required)
    SELECT ?, id, TRUE FROM ${table('vehicle_doc_types')} WHERE active = TRUE
    ON CONFLICT (asset_id, doc_type_id) DO NOTHING`, [assetId]);
  const rows = await readAll(db, vehicleDocumentsSql(table), [assetId]);
  return Promise.all(rows.map(async (doc) => {
    const [curVer, futureVer, activeTask] = await Promise.all([
      doc.current_version_id ? readOne(db, `SELECT * FROM ${table('vehicle_doc_versions')} WHERE id = ?`, [doc.current_version_id]) : null,
      readOne(db, `SELECT * FROM ${table('vehicle_doc_versions')} WHERE document_id = ? AND status = 'verified'
        AND valid_from > ? ORDER BY valid_from ASC LIMIT 1`, [doc.id, today]),
      readOne(db, `SELECT * FROM ${table('vehicle_renewal_tasks')} WHERE document_id = ? AND stage != 'completed' ORDER BY id DESC LIMIT 1`, [doc.id]),
    ]);
    return {
      ...doc,
      current_version: curVer,
      future_version: futureVer,
      evaluation: evaluateDocStatus(doc, curVer, { today }),
      active_renewal_task: activeTask,
      attachments: curVer
        ? await readAll(db, `SELECT * FROM ${table('vehicle_doc_attachments')} WHERE version_id = ?`, [curVer.id])
        : [],
    };
  }));
}

async function evaluateErlChecklistAsync(assetId, options = {}, db = coreDb()) {
  const { readOne } = require('./assetsRepo');
  const targetDate = options.targetDate || getColomboToday();
  const asset = await readOne(db, `SELECT * FROM ${db.table('assets')} WHERE id = ?`, [assetId]);
  if (!asset) throw Object.assign(new Error(`Asset #${assetId} not found`), { status: 404 });
  const docs = await getVehicleDocumentsAsync(assetId, { today: targetDate }, db);
  return buildErlChecklist(asset, docs, targetDate);
}

module.exports = {
  listDocTypes,
  getFleetComplianceSummary,
  getUpcomingExpirations,
  getExpiryDashboard,
  getComplianceBadges,
  getAssetComplianceMap,
  listTasks,
  getAssetDocuments,
  getVehicleDocumentsAsync,
  evaluateErlChecklistAsync,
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
  bulkImport,
  bulkRenew,
};
