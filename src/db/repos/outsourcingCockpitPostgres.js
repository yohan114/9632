'use strict';

const crypto = require('crypto');
const { coreDb, workshopDb } = require('../runtime');
const authRepo = require('./authRepo');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');
const outsourcingAccess = require('../../lib/outsourcing_access');
const outsourcingValidation = require('../../lib/outsourcing_validation');
const outsourcingPdf = require('../../lib/outsourcing_pdf');
const storesRepo = require('./storesRepo');
const { storeScope } = require('../../lib/storesAsync');
const ValuationService = require('../../services/inventory/ValuationService');

const num = (v) => (v == null ? 0 : Number(v) || 0);
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

async function safeGet(db, sql, params = [], fallback = null) {
  try { return (await db.get(sql, params)) || fallback; } catch (err) { rethrowIfPgSqlError(err); return fallback; }
}
async function safeAll(db, sql, params = []) {
  try { return (await db.all(sql, params)) || []; } catch (err) { rethrowIfPgSqlError(err); return []; }
}

// ===========================================================================
// 1. Outsourcing
// ===========================================================================
async function listVendors() {
  const core = coreDb();
  const vendors = await safeAll(core, 'SELECT * FROM core.outsourcing_vendors WHERE COALESCE(active, TRUE) = TRUE ORDER BY name ASC');
  const contacts = await safeAll(core, 'SELECT * FROM core.outsourcing_vendor_contacts WHERE COALESCE(active, TRUE) = TRUE ORDER BY is_default DESC, id ASC');
  const byVendor = new Map();
  for (const c of contacts) {
    const vid = num(c.vendor_id);
    if (!byVendor.has(vid)) byVendor.set(vid, []);
    byVendor.get(vid).push(c);
  }
  return vendors.map((v) => ({ ...v, id: num(v.id), contacts: byVendor.get(num(v.id)) || [] }));
}

async function createVendor(user, body = {}) {
  const core = coreDb();
  const name = String(body.name || '').trim();
  if (!name) throw httpError(400, 'Vendor name is required');
  const code = String(body.code || `VND-${Date.now().toString(36).toUpperCase()}`).trim().toUpperCase();
  const res = await core.run(
    'INSERT INTO core.outsourcing_vendors (name, code, email, phone, address, notes, active) VALUES (?, ?, ?, ?, ?, ?, TRUE)',
    [name, code, body.email || null, body.phone || null, body.address || null, body.notes || body.specialty || null],
    { returning: 'id' }
  );
  return safeGet(core, 'SELECT * FROM core.outsourcing_vendors WHERE id = ?', [Number(res.lastInsertRowid)]);
}

async function createVendorContact(vendorId, body = {}) {
  const core = coreDb();
  const vid = Number(vendorId);
  const v = await safeGet(core, 'SELECT id FROM core.outsourcing_vendors WHERE id = ?', [vid]);
  if (!v) throw httpError(404, 'Vendor not found');
  const name = String(body.name || '').trim();
  const email = String(body.email || '').trim();
  if (!name || !email || !outsourcingValidation.isValidEmail(email)) {
    throw httpError(400, 'Valid contact name and email address are required');
  }
  const isDefault = Boolean(body.is_default);
  if (isDefault) {
    await core.run('UPDATE core.outsourcing_vendor_contacts SET is_default = FALSE WHERE vendor_id = ?', [vid]);
  }
  const res = await core.run(
    'INSERT INTO core.outsourcing_vendor_contacts (vendor_id, name, designation, email, phone, is_default, active) VALUES (?, ?, ?, ?, ?, ?, TRUE)',
    [vid, name, body.designation || body.role || null, email, body.phone || null, isDefault],
    { returning: 'id' }
  );
  return safeGet(core, 'SELECT * FROM core.outsourcing_vendor_contacts WHERE id = ?', [Number(res.lastInsertRowid)]);
}

async function listApprovalInbox(user = null) {
  const isGlobalAdmin = !user || user.role === 'admin' || (user.roles || []).includes('admin');
  const extra = isGlobalAdmin ? '' : ' AND (r.assigned_engineer_id = ? OR r.assigned_engineer_id IS NULL)';
  const params = isGlobalAdmin ? [] : [Number(user.id)];
  return safeAll(coreDb(), `
    SELECT r.*, a.code AS asset_code, a.registration AS asset_registration, a.registration,
           v.name AS vendor_name, u.full_name AS created_by_name, eng.full_name AS assigned_engineer_name
      FROM core.outsourcing_requests r
      LEFT JOIN core.assets a ON a.id = r.asset_id
      LEFT JOIN core.outsourcing_vendors v ON v.id = r.vendor_id
      LEFT JOIN core.users u ON u.id = r.created_by
      LEFT JOIN core.users eng ON eng.id = r.assigned_engineer_id
     WHERE UPPER(COALESCE(r.status,'')) IN ('SUBMITTED','PENDING_APPROVAL','PENDING')${extra}
     ORDER BY r.required_date ASC NULLS LAST, r.id DESC LIMIT 200
  `, params);
}

async function listRequests(query = {}) {
  const conds = [];
  const params = [];
  if (query.status && query.status !== 'all') { conds.push("UPPER(COALESCE(r.status,'')) = ?"); params.push(String(query.status).toUpperCase()); }
  if (query.asset_id) { conds.push('r.asset_id = ?'); params.push(Number(query.asset_id)); }
  if (query.workshop_id) { conds.push('r.workshop_id = ?'); params.push(Number(query.workshop_id)); }
  if (query.repair_job_id) { conds.push('r.repair_job_id = ?'); params.push(Number(query.repair_job_id)); }
  if (query.service_record_id) { conds.push('r.service_record_id = ?'); params.push(Number(query.service_record_id)); }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = await safeAll(coreDb(), `
    SELECT r.*, a.code AS asset_code, a.registration AS asset_registration, a.registration,
           v.name AS vendor_name, u.full_name AS created_by_name, eng.full_name AS assigned_engineer_name,
           (SELECT COUNT(*)::int FROM core.outsourcing_request_lines rl WHERE rl.request_id = r.id) AS lines_count,
           (SELECT d.id FROM core.outsourcing_documents d WHERE d.request_id = r.id ORDER BY d.id DESC LIMIT 1) AS latest_document_id,
           (SELECT cl.amount FROM core.outsourcing_cost_links cl WHERE cl.request_id = r.id ORDER BY cl.id DESC LIMIT 1) AS posted_invoice_amount,
           (SELECT cl.invoice_no FROM core.outsourcing_cost_links cl WHERE cl.request_id = r.id ORDER BY cl.id DESC LIMIT 1) AS posted_invoice_no
      FROM core.outsourcing_requests r
      LEFT JOIN core.assets a ON a.id = r.asset_id
      LEFT JOIN core.outsourcing_vendors v ON v.id = r.vendor_id
      LEFT JOIN core.users u ON u.id = r.created_by
      LEFT JOIN core.users eng ON eng.id = r.assigned_engineer_id
      ${where}
     ORDER BY r.id DESC LIMIT 300
  `, params);
  return { requests: rows, rows, count: rows.length };
}

async function resolveWorkshopDbForRequest(reqRow, fallbackUser) {
  const wsId = Number(reqRow && reqRow.workshop_id) || Number(fallbackUser && (fallbackUser.activeWorkshopId || fallbackUser.workshop_id)) || 1;
  try {
    return await workshopDb({ ...(fallbackUser || {}), activeWorkshopId: wsId, workshop_id: wsId });
  } catch (_) {
    return workshopDb(fallbackUser || null);
  }
}

async function createRequest(user, body = {}) {
  const core = coreDb();
  const vendorId = Number(body.vendor_id) || null;
  if (!vendorId) throw httpError(400, 'vendor_id is required');
  const repairJobId = Number(body.repair_job_id || body.job_id) || null;
  const serviceRecordId = repairJobId ? null : (Number(body.service_record_id) || null);
  if (!repairJobId && !serviceRecordId) {
    throw httpError(400, 'Either repair_job_id (job_id) or service_record_id is required');
  }
  const reqType = serviceRecordId ? 'service' : (body.request_type === 'service' ? 'service' : 'repair');
  const priority = ['normal', 'high', 'urgent', 'critical', 'low'].includes(String(body.priority || '').toLowerCase())
    ? String(body.priority).toLowerCase()
    : 'normal';
  const meterUnit = ['hours', 'km'].includes(String(body.meter_unit || '').toLowerCase()) ? String(body.meter_unit).toLowerCase() : 'hours';
  const refNo = body.ref_no || body.request_no ? String(body.ref_no || body.request_no).trim() : null;

  let assetId = body.asset_id ? Number(body.asset_id) : null;
  let workshopId = body.workshop_id ? Number(body.workshop_id) : (user && (user.activeWorkshopId || user.workshop_id) ? Number(user.activeWorkshopId || user.workshop_id) : 1);
  let projectId = body.project_id ? Number(body.project_id) : null;

  try {
    const ws = await resolveWorkshopDbForRequest({ workshop_id: workshopId }, user);
    if (repairJobId) {
      const job = await safeGet(ws, `SELECT asset_id, workshop_id, project_id FROM ${ws.schema}.job_cards WHERE id = ?`, [repairJobId]);
      if (job) {
        if (!assetId && job.asset_id) assetId = Number(job.asset_id);
        if (job.workshop_id) workshopId = Number(job.workshop_id);
        if (!projectId && job.project_id) projectId = Number(job.project_id);
      }
    } else if (serviceRecordId) {
      const srv = await safeGet(ws, `SELECT asset_id, workshop_id, project_id FROM ${ws.schema}.service_jobs WHERE id = ?`, [serviceRecordId]);
      if (srv) {
        if (!assetId && srv.asset_id) assetId = Number(srv.asset_id);
        if (srv.workshop_id) workshopId = Number(srv.workshop_id);
        if (!projectId && srv.project_id) projectId = Number(srv.project_id);
      }
    }
  } catch (_) { /* keep caller values when parent schema lookup is unavailable */ }

  let assetSnapshot = null;
  if (assetId) {
    const a = await safeGet(core, 'SELECT id, code, registration, brand, model_no, yom, type FROM core.assets WHERE id = ?', [assetId]);
    if (a) {
      assetSnapshot = JSON.stringify({
        id: Number(a.id),
        code: a.code,
        registration: a.registration,
        brand: a.brand,
        make: a.brand,
        model_no: a.model_no,
        model: a.model_no,
        yom: a.yom,
        type: a.type,
      });
    }
  }

  const newId = await core.withTransaction(async (tx) => {
    const res = await tx.run(
      `INSERT INTO core.outsourcing_requests
         (ref_no, repair_job_id, service_record_id, vendor_id, vendor_contact_id, assigned_engineer_id,
          request_type, required_date, priority, meter_reading, meter_unit,
          contact_name, contact_number, informed_by, status, version, created_by, workshop_id, asset_id, asset_snapshot, project_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 1, ?, ?, ?, ?, ?)`,
      [
        refNo, repairJobId, serviceRecordId, vendorId,
        body.vendor_contact_id ? Number(body.vendor_contact_id) : null,
        body.assigned_engineer_id ? Number(body.assigned_engineer_id) : null,
        reqType, body.required_date ? String(body.required_date).slice(0, 10) : null, priority,
        body.meter_reading != null && body.meter_reading !== '' ? Number(body.meter_reading) : null, meterUnit,
        outsourcingValidation.sanitizeOneLine(body.contact_name) || null,
        outsourcingValidation.sanitizeOneLine(body.contact_number) || null,
        outsourcingValidation.sanitizeOneLine(body.informed_by) || null,
        Number(user.id), workshopId, assetId, assetSnapshot, projectId,
      ],
      { returning: 'id' }
    );
    const reqId = Number(res.lastInsertRowid);
    const lines = Array.isArray(body.lines) ? body.lines : [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i] || {};
      const desc = outsourcingValidation.sanitizeOneLine(l.description);
      if (!desc) continue;
      await tx.run(
        `INSERT INTO core.outsourcing_request_lines (request_id, line_no, description, location, remarks)
         VALUES (?, ?, ?, ?, ?)`,
        [reqId, Number(l.line_no) || (i + 1), desc, outsourcingValidation.sanitizeOneLine(l.location) || null, outsourcingValidation.sanitizeOneLine(l.remarks) || null]
      );
    }
    await tx.run(
      'INSERT INTO core.outsourcing_events (request_id, event_type, user_id, details_json) VALUES (?, ?, ?, ?)',
      [reqId, 'created', Number(user.id), JSON.stringify({ status: 'draft', request_type: reqType, description: body.description || '', estimated_cost: num(body.estimated_cost) })]
    );
    return reqId;
  });

  return getRequestById(newId);
}

async function getRequestById(id, user = null) {
  const core = coreDb();
  const reqId = Number(id) || 0;
  const reqRow = await safeGet(core, `
    SELECT r.*, r.ref_no AS request_no,
           a.code AS asset_code, a.registration AS asset_registration, a.registration,
           a.brand AS asset_make, a.model_no AS asset_model,
           TRIM(COALESCE(a.brand, '') || ' ' || COALESCE(a.model_no, '')) AS asset_make_model,
           v.name AS vendor_name, v.code AS vendor_code, v.email AS vendor_email,
           vc.name AS vendor_contact_name, vc.email AS vendor_contact_email,
           u.full_name AS created_by_name, u.username AS created_by_username,
           eng.full_name AS assigned_engineer_name
      FROM core.outsourcing_requests r
      LEFT JOIN core.assets a ON a.id = r.asset_id
      LEFT JOIN core.outsourcing_vendors v ON v.id = r.vendor_id
      LEFT JOIN core.outsourcing_vendor_contacts vc ON vc.id = r.vendor_contact_id
      LEFT JOIN core.users u ON u.id = r.created_by
      LEFT JOIN core.users eng ON eng.id = r.assigned_engineer_id
     WHERE r.id = ?
  `, [reqId]);
  if (!reqRow) return null;

  let parentJobNo = null;
  if (reqRow.repair_job_id || reqRow.service_record_id) {
    try {
      const ws = await resolveWorkshopDbForRequest(reqRow, user);
      if (reqRow.repair_job_id) {
        const j = await safeGet(ws, `SELECT job_no FROM ${ws.schema}.job_cards WHERE id = ?`, [Number(reqRow.repair_job_id)]);
        if (j) parentJobNo = j.job_no;
      } else if (reqRow.service_record_id) {
        const sv = await safeGet(ws, `SELECT job_no FROM ${ws.schema}.service_jobs WHERE id = ?`, [Number(reqRow.service_record_id)]);
        if (sv) parentJobNo = sv.job_no;
      }
    } catch (_) {}
  }

  const [lines, revisions, approvals, documents, emails, cost_links, events] = await Promise.all([
    safeAll(core, 'SELECT * FROM core.outsourcing_request_lines WHERE request_id = ? ORDER BY line_no ASC, id ASC', [reqId]),
    safeAll(core, 'SELECT id, revision_no, content_hash, submitted_by, submitted_at FROM core.outsourcing_revisions WHERE request_id = ? ORDER BY revision_no DESC', [reqId]),
    safeAll(core, 'SELECT * FROM core.outsourcing_approvals WHERE request_id = ? ORDER BY id DESC', [reqId]),
    safeAll(core, 'SELECT * FROM core.outsourcing_documents WHERE request_id = ? ORDER BY id DESC', [reqId]),
    safeAll(core, 'SELECT * FROM core.outsourcing_email_outbox WHERE request_id = ? ORDER BY id DESC', [reqId]),
    safeAll(core, 'SELECT * FROM core.outsourcing_cost_links WHERE request_id = ? ORDER BY id DESC', [reqId]),
    safeAll(core, `
      SELECT e.*, u.full_name AS user_name, u.username
        FROM core.outsourcing_events e
        LEFT JOIN core.users u ON u.id = e.user_id
       WHERE e.request_id = ?
       ORDER BY e.id ASC
    `, [reqId]),
  ]);
  return {
    ...reqRow,
    parent_job_no: parentJobNo,
    repair_job_no: reqRow.repair_job_id ? parentJobNo : null,
    lines,
    revisions,
    approvals,
    documents,
    emails,
    cost_links,
    events,
  };
}

async function updateRequest(id, body = {}, user = null) {
  const core = coreDb();
  const reqId = Number(id);
  const existing = await getRequestById(reqId, user);
  if (!existing) return null;
  if (!['draft', 'returned'].includes(String(existing.status || '').toLowerCase())) {
    throw httpError(403, `Cannot edit request in '${existing.status}' status`);
  }
  const sets = [];
  const params = [];
  for (const field of ['vendor_id', 'vendor_contact_id', 'assigned_engineer_id', 'request_type', 'required_date', 'priority', 'meter_reading', 'meter_unit', 'contact_name', 'contact_number', 'informed_by', 'asset_id', 'project_id']) {
    if (body[field] !== undefined) { sets.push(`${field} = ?`); params.push(body[field]); }
  }
  await core.withTransaction(async (tx) => {
    if (sets.length) {
      await tx.run(
        `UPDATE core.outsourcing_requests SET ${sets.join(', ')}, version = version + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [...params, reqId]
      );
    }
    if (Array.isArray(body.lines)) {
      await tx.run('DELETE FROM core.outsourcing_request_lines WHERE request_id = ?', [reqId]);
      for (let i = 0; i < body.lines.length; i++) {
        const l = body.lines[i] || {};
        const desc = outsourcingValidation.sanitizeOneLine(l.description);
        if (!desc) continue;
        await tx.run(
          'INSERT INTO core.outsourcing_request_lines (request_id, line_no, description, location, remarks) VALUES (?, ?, ?, ?, ?)',
          [reqId, i + 1, desc, outsourcingValidation.sanitizeOneLine(l.location) || null, outsourcingValidation.sanitizeOneLine(l.remarks) || null]
        );
      }
    }
    await tx.run(
      'INSERT INTO core.outsourcing_events (request_id, event_type, user_id, details_json) VALUES (?, ?, ?, ?)',
      [reqId, 'updated', user ? Number(user.id) : null, JSON.stringify({ version: num(existing.version) + 1 })]
    );
  });
  return getRequestById(reqId, user);
}

async function submitRequest(user, id) {
  const core = coreDb();
  const reqId = Number(id);
  const existing = await getRequestById(reqId, user);
  if (!existing) return null;
  if (!['draft', 'returned'].includes(String(existing.status || '').toLowerCase())) {
    throw httpError(400, `Only draft or returned requests can be submitted (current status: '${existing.status}')`);
  }

  const year = new Date().getFullYear();
  let refNo = existing.ref_no;

  await core.withTransaction(async (tx) => {
    if (!refNo) {
      const cnt = await tx.get('SELECT COUNT(*)::int AS c FROM core.outsourcing_requests WHERE ref_no LIKE ?', [`CCOM-${year}-%`]);
      const nextSeq = String(num(cnt && cnt.c) + 1).padStart(4, '0');
      refNo = `CCOM-${year}-${nextSeq}`;
    }
    const revCount = await tx.get('SELECT COUNT(*)::int AS c FROM core.outsourcing_revisions WHERE request_id = ?', [reqId]);
    const revNo = num(revCount && revCount.c) + 1;
    const contentJson = JSON.stringify({ request: { ...existing, ref_no: refNo }, lines: existing.lines || [] });
    const contentHash = crypto.createHash('sha256').update(contentJson).digest('hex');

    const revRes = await tx.run(
      `INSERT INTO core.outsourcing_revisions (request_id, revision_no, content_json, content_hash, submitted_by)
       VALUES (?, ?, ?, ?, ?)`,
      [reqId, revNo, contentJson, contentHash, Number(user.id)],
      { returning: 'id' }
    );
    const revId = Number(revRes.lastInsertRowid);

    await tx.run(
      `UPDATE core.outsourcing_requests
          SET ref_no = ?, status = 'pending_approval', current_revision_id = ?,
              version = version + 1, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`,
      [refNo, revId, reqId]
    );
    await tx.run(
      'INSERT INTO core.outsourcing_events (request_id, event_type, user_id, details_json) VALUES (?, ?, ?, ?)',
      [reqId, 'submitted', Number(user.id), JSON.stringify({ ref_no: refNo, revision_no: revNo, hash: contentHash })]
    );
  });

  const submitted = await getRequestById(reqId, user);
  return { ok: true, status: 'pending_approval', ref_no: refNo, request: submitted, ...submitted };
}

async function returnRequest(user, id, body = {}) {
  const core = coreDb();
  const reqId = Number(id);
  const existing = await getRequestById(reqId, user);
  if (!existing) return null;

  const appCheck = outsourcingAccess.canApproveRequest(user, existing);
  if (!appCheck.allowed) throw httpError(403, appCheck.reason);

  const reason = outsourcingValidation.sanitizeOneLine(body.reason || body.return_reason || body.note);
  if (!reason) throw httpError(400, 'A clear reason is required when returning a request for correction');

  const signedName = user.fullName || user.full_name || user.username || 'Engineer';

  await core.withTransaction(async (tx) => {
    let revId = existing.current_revision_id ? Number(existing.current_revision_id) : null;
    if (!revId) {
      const contentJson = JSON.stringify({ request: existing, lines: existing.lines || [] });
      const revRes = await tx.run(
        `INSERT INTO core.outsourcing_revisions (request_id, revision_no, content_json, content_hash, submitted_by)
         VALUES (?, 1, ?, ?, ?)`,
        [reqId, contentJson, crypto.createHash('sha256').update(contentJson).digest('hex'), Number(existing.created_by || user.id)],
        { returning: 'id' }
      );
      revId = Number(revRes.lastInsertRowid);
    }
    await tx.run(
      `INSERT INTO core.outsourcing_approvals (request_id, revision_id, engineer_id, decision, approval_note, signed_name)
       VALUES (?, ?, ?, 'returned', ?, ?)`,
      [reqId, revId, Number(user.id), reason, signedName]
    );
    await tx.run(
      `UPDATE core.outsourcing_requests
          SET status = 'returned', current_revision_id = COALESCE(current_revision_id, ?),
              version = version + 1, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`,
      [revId, reqId]
    );
    await tx.run(
      'INSERT INTO core.outsourcing_events (request_id, event_type, user_id, details_json) VALUES (?, ?, ?, ?)',
      [reqId, 'returned', Number(user.id), JSON.stringify({ reason })]
    );
  });

  return { ok: true, status: 'returned', reason, request: await getRequestById(reqId, user) };
}

async function approveRequest(user, id, body = {}) {
  const core = coreDb();
  const reqId = Number(id);
  const existing = await getRequestById(reqId, user);
  if (!existing) return null;

  const appCheck = outsourcingAccess.canApproveRequest(user, existing);
  if (!appCheck.allowed) throw httpError(403, appCheck.reason);

  const isGlobalAdmin = user.role === 'admin' || (user.roles || []).includes('admin');
  if (!isGlobalAdmin) {
    const okReauth = await outsourcingAccess.verifyEngineerReauthAsync(user, body.password);
    if (!okReauth) {
      throw httpError(401, 'Re-authentication failed: Please enter your correct password to electronically sign this CCOM request.');
    }
  }

  const approvalNote = outsourcingValidation.sanitizeOneLine(body.approval_note || body.note) || 'Approved for C.COM inspection & repair';
  const signedName = user.fullName || user.full_name || user.username || 'Engineer';
  const signatureData = user.signature || null;

  let approvalRow = null;
  await core.withTransaction(async (tx) => {
    let revId = existing.current_revision_id ? Number(existing.current_revision_id) : null;
    if (!revId) {
      const contentJson = JSON.stringify({ request: existing, lines: existing.lines || [] });
      const revRes = await tx.run(
        `INSERT INTO core.outsourcing_revisions (request_id, revision_no, content_json, content_hash, submitted_by)
         VALUES (?, 1, ?, ?, ?)`,
        [reqId, contentJson, crypto.createHash('sha256').update(contentJson).digest('hex'), Number(existing.created_by || user.id)],
        { returning: 'id' }
      );
      revId = Number(revRes.lastInsertRowid);
    }

    const appRes = await tx.run(
      `INSERT INTO core.outsourcing_approvals
         (request_id, revision_id, engineer_id, decision, approval_note, signed_name, signature_data)
       VALUES (?, ?, ?, 'approved', ?, ?, ?)`,
      [reqId, revId, Number(user.id), approvalNote, signedName, signatureData],
      { returning: 'id' }
    );
    const appId = Number(appRes.lastInsertRowid);
    approvalRow = await tx.get('SELECT * FROM core.outsourcing_approvals WHERE id = ?', [appId]);

    await tx.run(
      `UPDATE core.outsourcing_requests
          SET status = 'approved', current_revision_id = COALESCE(current_revision_id, ?),
              version = version + 1, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`,
      [revId, reqId]
    );
    await tx.run(
      'INSERT INTO core.outsourcing_events (request_id, event_type, user_id, details_json) VALUES (?, ?, ?, ?)',
      [reqId, 'approved', Number(user.id), JSON.stringify({ approval_id: appId, signed_name: signedName })]
    );
  });

  const updated = await getRequestById(reqId, user);
  let document = null;
  let pdfWarning = null;
  try {
    document = await outsourcingPdf.generateAndStoreApprovedPdfAsync(updated, updated.lines || [], approvalRow);
  } catch (err) {
    pdfWarning = err.message;
  }

  return { ok: true, status: 'approved', approval: approvalRow, document, ...(pdfWarning ? { pdf_warning: pdfWarning } : {}), request: updated };
}

async function sendRequest(user, id, body = {}) {
  const core = coreDb();
  const reqId = Number(id);
  const existing = await getRequestById(reqId, user);
  if (!existing) return null;

  const curStatus = String(existing.status || '').toLowerCase();
  if (!['approved', 'sent'].includes(curStatus)) {
    throw httpError(400, `Only approved requests can be emailed to vendor (current status: '${existing.status}')`);
  }

  const rawTo = body.to || body.to_emails || existing.vendor_contact_email || existing.vendor_email || '';
  const rawSubject = body.subject || `Request for Repair / Service — ${existing.ref_no || `REQ-${reqId}`}`;
  const val = outsourcingValidation.validateEmailPayload({
    to: rawTo,
    cc: body.cc || body.cc_emails || '',
    subject: rawSubject,
    body: body.body || body.note || `Please find attached outsourcing request ${existing.ref_no || `REQ-${reqId}`}.`,
  });
  if (!val.valid) throw httpError(400, val.errors.join(' '));

  const latestDoc = (existing.documents && existing.documents[0]) || null;
  const docId = latestDoc ? Number(latestDoc.id) : null;
  const attachmentsJson = latestDoc && latestDoc.file_path
    ? JSON.stringify([{ document_id: docId, file_path: latestDoc.file_path, file_hash: latestDoc.file_hash || null, filename: `${existing.ref_no || `REQ-${reqId}`}.pdf` }])
    : null;
  const toJson = JSON.stringify(val.data.to);
  const ccJson = JSON.stringify(val.data.cc || []);
  const idemKey = body.idempotency_key
    ? String(body.idempotency_key)
    : `send_${reqId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const existingOutbox = body.idempotency_key
    ? await safeGet(core, 'SELECT * FROM core.outsourcing_email_outbox WHERE idempotency_key = ?', [idemKey])
    : null;
  if (existingOutbox) {
    return { ok: true, status: existing.status, outbox: existingOutbox, deduplicated: true, request: existing };
  }

  let outboxId = null;
  await core.withTransaction(async (tx) => {
    const res = await tx.run(
      `INSERT INTO core.outsourcing_email_outbox
         (request_id, document_id, to_emails, cc_emails, subject, body, attachments_json, status, idempotency_key, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
      [
        reqId, docId, toJson, ccJson, val.data.subject, val.data.body || null,
        attachmentsJson, idemKey, Number(user.id),
      ],
      { returning: 'id' }
    );
    outboxId = Number(res.lastInsertRowid);
    await tx.run(
      `UPDATE core.outsourcing_requests SET status = 'sent', version = version + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [reqId]
    );
    await tx.run(
      'INSERT INTO core.outsourcing_events (request_id, event_type, user_id, details_json) VALUES (?, ?, ?, ?)',
      [reqId, 'sent', Number(user.id), JSON.stringify({ outbox_id: outboxId, to: val.data.to, subject: val.data.subject })]
    );
  });

  const outbox = await safeGet(core, 'SELECT * FROM core.outsourcing_email_outbox WHERE id = ?', [outboxId]);
  const updated = await getRequestById(reqId, user);
  return { ok: true, status: 'sent', outbox, request: updated };
}

async function postCost(user, id, body = {}) {
  const core = coreDb();
  const reqId = Number(id);
  const existing = await getRequestById(reqId, user);
  if (!existing) return null;

  const invoiceNo = outsourcingValidation.sanitizeOneLine(body.invoice_no);
  const invoiceDate = body.invoice_date ? String(body.invoice_date).slice(0, 10) : new Date().toISOString().slice(0, 10);
  const amount = Number(body.amount);
  if (!invoiceNo) throw httpError(400, 'Invoice number is required');
  if (!Number.isFinite(amount) || amount <= 0) throw httpError(400, 'Invoice amount must be greater than 0');

  const dup = await safeGet(core, 'SELECT id FROM core.outsourcing_cost_links WHERE request_id = ? AND posted_to_parent = TRUE', [reqId]);
  if (dup) throw httpError(400, 'An authoritative cost posting has already been recorded for this outsourcing request');

  let costType = 'unlinked';
  const nowIso = new Date().toISOString();
  const ws = (existing.repair_job_id || existing.service_record_id)
    ? await resolveWorkshopDbForRequest(existing, user)
    : null;
  const s = ws ? ws.schema : null;

  let costLinkId = null;
  await core.withTransaction(async (tx) => {
    if (existing.repair_job_id && s) {
      costType = 'job_cards_external_cost';
      const job = await tx.get(`SELECT external_cost, total_cost FROM ${s}.job_cards WHERE id = ?`, [Number(existing.repair_job_id)]);
      if (job) {
        const newExt = r2(num(job.external_cost) + amount);
        const newTot = r2(num(job.total_cost) + amount);
        await tx.run(
          `UPDATE ${s}.job_cards SET external_cost = ?, total_cost = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [newExt, newTot, Number(existing.repair_job_id)]
        );
      }
    } else if (existing.service_record_id && s) {
      costType = 'service_jobs_outside_estimate';
      const srv = await tx.get(`SELECT outside_estimate, grand_total FROM ${s}.service_jobs WHERE id = ?`, [Number(existing.service_record_id)]);
      if (srv) {
        const newEst = r2(num(srv.outside_estimate) + amount);
        const newGrand = r2(num(srv.grand_total) + amount);
        await tx.run(
          `UPDATE ${s}.service_jobs SET outside_estimate = ?, grand_total = ? WHERE id = ?`,
          [newEst, newGrand, Number(existing.service_record_id)]
        );
      }
    }

    const clRes = await tx.run(
      `INSERT INTO core.outsourcing_cost_links
         (request_id, invoice_no, invoice_date, amount, posted_to_parent, parent_cost_type, posted_by, posted_at, notes)
       VALUES (?, ?, ?, ?, TRUE, ?, ?, ?, ?)`,
      [reqId, invoiceNo, invoiceDate, r2(amount), costType, Number(user.id), nowIso, outsourcingValidation.sanitizeOneLine(body.notes || body.note) || null],
      { returning: 'id' }
    );
    costLinkId = Number(clRes.lastInsertRowid);

    await tx.run(
      `UPDATE core.outsourcing_requests SET status = 'closed', version = version + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [reqId]
    );
    await tx.run(
      'INSERT INTO core.outsourcing_events (request_id, event_type, user_id, details_json) VALUES (?, ?, ?, ?)',
      [reqId, 'cost_posted', Number(user.id), JSON.stringify({ invoice_no: invoiceNo, amount: r2(amount), cost_type: costType, cost_link_id: costLinkId })]
    );
  });

  const costLink = await safeGet(core, 'SELECT * FROM core.outsourcing_cost_links WHERE id = ?', [costLinkId]);
  return { ok: true, status: 'closed', invoice_no: invoiceNo, amount: r2(amount), cost_type: costType, cost_link: costLink };
}

async function cancelRequest(user, id, body = {}) {
  const core = coreDb();
  const reqId = Number(id);
  const existing = await getRequestById(reqId, user);
  if (!existing) return null;

  if (['closed', 'cancelled'].includes(String(existing.status || '').toLowerCase())) {
    throw httpError(400, `Cannot cancel request in '${existing.status}' state`);
  }
  const reason = outsourcingValidation.sanitizeOneLine(body.reason || body.note);
  if (!reason) throw httpError(400, 'A cancellation reason is required');

  await core.withTransaction(async (tx) => {
    await tx.run(
      `UPDATE core.outsourcing_requests
          SET status = 'cancelled', cancellation_reason = ?, cancelled_by = ?,
              cancelled_at = NOW(), version = version + 1, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`,
      [reason, Number(user.id), reqId]
    );
    await tx.run(
      'INSERT INTO core.outsourcing_events (request_id, event_type, user_id, details_json) VALUES (?, ?, ?, ?)',
      [reqId, 'cancelled', Number(user.id), JSON.stringify({ reason })]
    );
  });

  return { ok: true, status: 'cancelled', reason, cancelled_by: Number(user.id), request: await getRequestById(reqId, user) };
}

const STATUS_MAP = {
  DRAFT: 'draft',
  SUBMITTED: 'pending_approval',
  PENDING_APPROVAL: 'pending_approval',
  RETURNED: 'returned',
  APPROVED: 'approved',
  SENT: 'sent',
  ACKNOWLEDGED: 'acknowledged',
  IN_PROGRESS: 'in_progress',
  COMPLETED: 'completed',
  COST_POSTED: 'closed',
  CLOSED: 'closed',
  CANCELLED: 'cancelled',
};

async function transitionRequest(user, id, newStatus, note = null) {
  const core = coreDb();
  const existing = await getRequestById(id, user);
  if (!existing) return null;
  const mapped = STATUS_MAP[String(newStatus || '').toUpperCase()] || String(newStatus || '').toLowerCase();
  if (mapped === 'cancelled') {
    await core.run(
      'UPDATE core.outsourcing_requests SET status = ?, cancellation_reason = ?, cancelled_by = ?, cancelled_at = NOW(), version = version + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      [mapped, note || 'Cancelled', Number(user.id), Number(id)]
    );
  } else {
    await core.run(
      'UPDATE core.outsourcing_requests SET status = ?, version = version + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      [mapped, Number(id)]
    );
  }
  await core.run(
    'INSERT INTO core.outsourcing_events (request_id, event_type, user_id, details_json) VALUES (?, ?, ?, ?)',
    [Number(id), mapped, Number(user.id), note ? JSON.stringify({ note }) : null]
  ).catch((err) => { rethrowIfPgSqlError(err); });
  return getRequestById(id, user);
}

async function listRequestEmails(id) {
  return safeAll(coreDb(), 'SELECT * FROM core.outsourcing_email_outbox WHERE request_id = ? ORDER BY id DESC', [Number(id) || 0]);
}

async function listRequestEvents(id) {
  return safeAll(coreDb(), `
    SELECT e.*, u.full_name AS user_name, u.username
      FROM core.outsourcing_events e
      LEFT JOIN core.users u ON u.id = e.user_id
     WHERE e.request_id = ?
     ORDER BY e.id ASC
  `, [Number(id) || 0]);
}

// ===========================================================================
// 2. Stock Cockpit
// ===========================================================================
async function cockpitOverview(user, query = {}) {
  const core = coreDb();
  const ws = await workshopDb(user);
  const s = ws.schema;

  if (ValuationService.isCanonicalValuationEnabled()) {
    let storeIds = null;
    const rawStore = query && (query.store_id ?? query.store_location_id);
    const rawStoreStr = rawStore == null ? '' : String(rawStore).trim();
    const access = user ? await storeScope(await storesRepo.forUser(user), user) : { global: true, ids: [], assert() {} };
    if (rawStoreStr && rawStoreStr.toLowerCase() !== 'all') {
      const sid = Number(rawStoreStr);
      if (!Number.isSafeInteger(sid) || sid <= 0) throw httpError(400, 'Invalid store_id');
      access.assert(sid, 'view');
      storeIds = [sid];
    } else if (!access.global) {
      storeIds = access.ids;
    }

    const recentStoreClause = storeIds && storeIds.length
      ? ` WHERE st.store_id IN (${storeIds.map(() => '?').join(', ')})`
      : (storeIds && storeIds.length === 0 ? ' WHERE FALSE' : '');
    const recentParams = storeIds && storeIds.length ? [...storeIds] : [];

    const [val, pendingMrns, openMtns, batCount, recentRows] = await Promise.all([
      ValuationService.getValuationSummary(core, { storeIds, includeLowStock: true, lowLimit: 50 }),
      safeGet(ws, `SELECT COUNT(*)::int AS n FROM ${s}.mrn WHERE approval_status IN ('pending','submitted','approved')`, [], { n: 0 }),
      safeGet(ws, `SELECT COUNT(*)::int AS n FROM ${s}.mtn WHERE status IN ('pending','dispatched','in_transit')`, [], { n: 0 }),
      safeGet(ws, `SELECT COUNT(*)::int AS n FROM ${s}.batteries WHERE state = 'in_store'`, [], { n: 0 }),
      safeAll(core, `
        SELECT st.id::bigint AS id,
               si.section,
               si.item_key,
               si.name AS item_name,
               st.txn_type AS kind,
               COALESCE(st.qty_delta, 0)::double precision AS qty,
               COALESCE(st.unit_cost, 0)::double precision AS unit_price,
               LEFT(CAST(st.created_at AS TEXT), 10) AS txn_date,
               st.source_table,
               st.source_id,
               st.store_id,
               st.store_id AS physical_store_id,
               sl.name AS store_name
          FROM core.stock_transactions st
          JOIN core.stock_items si ON si.id = st.stock_item_id
          LEFT JOIN core.store_locations sl ON sl.id = st.store_id${recentStoreClause}
         ORDER BY st.id DESC
         LIMIT 25
      `, recentParams),
    ]);

    const lowItems = val.low_stock || [];
    const criticalCount = lowItems.filter((i) => num(i.current_stock) <= 0).length;
    const totalEstCost = r2(lowItems.reduce((acc, i) => acc + Math.max(0, num(i.reorder_level) - num(i.current_stock)) * num(i.unit_price), 0));
    const gen = val.by_section.general;
    const oil = val.by_section.oil;
    const fil = val.by_section.filter;
    const tyr = val.by_section.tyre;
    const bat = val.by_section.battery;
    const tol = val.by_section.tool;

    return {
      total_valuation: val.total_value,
      valuation_breakdown: {
        general: gen.value,
        oil: oil.value,
        filters: fil.value,
        tyre: tyr.value,
        battery: bat.value,
        tool: tol.value,
      },
      negative_exposure_value: val.negative_exposure_value,
      negative_item_count: val.negative_item_count,
      sku_counts: {
        general: gen.items,
        oil: oil.items,
        filters: fil.items,
        tyre: tyr.items,
        battery: bat.items,
        tool: tol.items,
        in_store_batteries: num(batCount.n),
        total: val.total_items,
      },
      reorder_alerts: lowItems,
      reorder_summary: {
        total_alerts: lowItems.length,
        critical_count: criticalCount,
        low_count: lowItems.length - criticalCount,
        total_estimated_cost: totalEstCost,
      },
      summary: {
        total_items: val.total_items,
        pending_mrns: num(pendingMrns.n),
        open_mtns: num(openMtns.n),
        negative_stock_count: val.negative_item_count,
        negative_exposure_value: val.negative_exposure_value,
      },
      low_stock: lowItems,
      recent_moves: recentRows,
      valuation_source: 'canonical',
      generated_at: new Date().toISOString(),
    };
  }

  const [stockCount, pendingMrns, openMtns, negCount, genAgg, oilAgg, filterAgg, batCount, lowItems, recentMoves] = await Promise.all([
    safeGet(core, 'SELECT COUNT(*)::int AS n FROM core.stock_items WHERE active IS TRUE', [], { n: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS n FROM ${s}.mrn WHERE approval_status IN ('pending','submitted','approved')`, [], { n: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS n FROM ${s}.mtn WHERE status IN ('pending','dispatched','in_transit')`, [], { n: 0 }),
    safeGet(core, 'SELECT COUNT(*)::int AS n FROM core.stock_items WHERE active IS TRUE AND COALESCE(on_hand_qty, 0) < 0', [], { n: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(COALESCE(balance,0) * COALESCE(unit_cost,0)), 0)::double precision AS val FROM ${s}.store_items`, [], { cnt: 0, val: 0 }),
    safeGet(core, `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(COALESCE(stock_qty,0) * COALESCE(unit_price,0)), 0)::double precision AS val FROM core.products WHERE active IS TRUE`, [], { cnt: 0, val: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(COALESCE(qty_in_stock,0) * COALESCE(unit_cost,0)), 0)::double precision AS val FROM ${s}.filter_stock`, [], { cnt: 0, val: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS n FROM ${s}.batteries WHERE state = 'in_store'`, [], { n: 0 }),
    safeAll(ws, `SELECT id, name, category, unit, COALESCE(balance,0)::double precision AS current_stock, COALESCE(min_stock,0)::double precision AS reorder_level, COALESCE(unit_cost,0)::double precision AS unit_price FROM ${s}.store_items WHERE COALESCE(min_stock,0) > 0 AND COALESCE(balance,0) <= COALESCE(min_stock,0) ORDER BY balance ASC LIMIT 50`),
    safeAll(ws, `
      SELECT sm.id, sm.section, sm.item_key, sm.item_name, sm.kind,
             COALESCE(sm.qty, 0)::double precision AS qty,
             COALESCE(sm.unit_price, 0)::double precision AS unit_price,
             CAST(sm.txn_date AS TEXT) AS txn_date,
             sm.source_table, sm.source_id, sm.store_id, sm.physical_store_id,
             COALESCE(sl.name, w.name) AS store_name
        FROM ${s}.stock_moves sm
        LEFT JOIN core.store_locations sl ON sl.id = sm.physical_store_id
        LEFT JOIN core.workshops w ON w.id = sm.store_id
       ORDER BY sm.id DESC
       LIMIT 25
    `),
  ]);
  const genVal = r2(genAgg.val);
  const oilVal = r2(oilAgg.val);
  const filVal = r2(filterAgg.val);
  const totalVal = r2(genVal + oilVal + filVal);
  const criticalCount = lowItems.filter((i) => num(i.current_stock) <= 0).length;
  const totalEstCost = r2(lowItems.reduce((acc, i) => acc + Math.max(0, num(i.reorder_level) - num(i.current_stock)) * num(i.unit_price), 0));
  return {
    total_valuation: totalVal,
    valuation_breakdown: { general: genVal, oil: oilVal, filters: filVal },
    sku_counts: {
      general: num(genAgg.cnt),
      oil: num(oilAgg.cnt),
      filters: num(filterAgg.cnt),
      in_store_batteries: num(batCount.n),
      total: num(genAgg.cnt) + num(oilAgg.cnt) + num(filterAgg.cnt) + num(batCount.n),
    },
    reorder_alerts: lowItems.map((i) => ({ ...i, section: 'general', status: num(i.current_stock) <= 0 ? 'critical' : 'low' })),
    reorder_summary: {
      total_alerts: lowItems.length,
      critical_count: criticalCount,
      low_count: lowItems.length - criticalCount,
      total_estimated_cost: totalEstCost,
    },
    summary: {
      total_items: num(stockCount.n),
      pending_mrns: num(pendingMrns.n),
      open_mtns: num(openMtns.n),
      negative_stock_count: num(negCount.n),
    },
    low_stock: lowItems,
    recent_moves: recentMoves,
    generated_at: new Date().toISOString(),
  };
}

async function cockpitSearch(user, query = {}) {
  const core = coreDb();
  const q = String(query.q || '').trim();
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 100, 1), 500);
  const where = q ? "WHERE active IS TRUE AND (LOWER(COALESCE(name,'')) LIKE ? OR LOWER(COALESCE(part_number,'')) LIKE ? OR LOWER(COALESCE(code,'')) LIKE ?)" : 'WHERE active IS TRUE';
  const params = q ? [`%${q.toLowerCase()}%`, `%${q.toLowerCase()}%`, `%${q.toLowerCase()}%`, limit] : [limit];
  return safeAll(core, `
    SELECT id, code, part_number, name, section, unit, COALESCE(on_hand_qty, 0) AS on_hand_qty,
           COALESCE(min_stock, 0) AS min_stock, COALESCE(unit_price, 0) AS unit_price
      FROM core.stock_items ${where}
     ORDER BY name ASC LIMIT ?
  `, params);
}

const n2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const slToday = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
const SECTIONS = ['oil', 'filter', 'tyre', 'battery', 'general'];
function sectionOfCat(category) {
  const c = String(category || '').toLowerCase();
  if (/filter/.test(c)) return 'filter';
  if (/oil|lubric|grease|fluid/.test(c)) return 'oil';
  if (/tyre|tire/.test(c)) return 'tyre';
  if (/batter/.test(c)) return 'battery';
  return 'general';
}
function itemKeyOf(section, name, code = '') {
  const base = String(code || name || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `${section}:${base || 'item'}`;
}

async function cockpitNegativeStock(user = null) {
  const core = coreDb();
  const ws = await workshopDb(user);
  const s = ws.schema;
  const [generalItems, oilRaw, oilDriftRow, shelfItems, policy] = await Promise.all([
    safeAll(ws, `
      SELECT id, item_no, name, category, unit,
             COALESCE(balance, 0)::double precision AS balance,
             COALESCE(unit_cost, 0)::double precision AS unit_cost, rack
        FROM ${s}.store_items
       WHERE COALESCE(balance, 0) < -0.001
       ORDER BY balance ASC, name ASC
       LIMIT 300
    `),
    safeAll(ws, `
      SELECT p.id, p.code, p.name, p.category, p.unit,
             COALESCE(p.stock_qty, 0)::double precision AS stock_qty,
             COALESCE(p.unit_price, 0)::double precision AS unit_price,
             (SELECT sl.balance_after::double precision
                FROM ${s}.stock_ledger sl
               WHERE sl.product_id = p.id AND COALESCE(sl.voided, FALSE) = FALSE
               ORDER BY sl.id DESC LIMIT 1) AS ledger_balance
        FROM core.products p
       WHERE COALESCE(p.stock_qty, 0) < -0.001
          OR COALESCE((SELECT sl.balance_after
                         FROM ${s}.stock_ledger sl
                        WHERE sl.product_id = p.id AND COALESCE(sl.voided, FALSE) = FALSE
                        ORDER BY sl.id DESC LIMIT 1), 0) < -0.001
       ORDER BY COALESCE(p.stock_qty, 0) ASC, p.name ASC
       LIMIT 200
    `),
    safeGet(ws, `
      SELECT COUNT(*)::int AS n
        FROM core.products p
       WHERE EXISTS (SELECT 1 FROM ${s}.stock_ledger sl WHERE sl.product_id = p.id AND COALESCE(sl.voided, FALSE) = FALSE)
         AND ABS(COALESCE(p.stock_qty, 0) - COALESCE((
               SELECT sl.balance_after
                 FROM ${s}.stock_ledger sl
                WHERE sl.product_id = p.id AND COALESCE(sl.voided, FALSE) = FALSE
                ORDER BY sl.id DESC LIMIT 1
             ), 0)) > 0.01
    `, [], { n: 0 }),
    safeAll(ws, `
      SELECT sm.section, sm.item_key, sm.store_id,
             w.code AS store_code, w.name AS store_name,
             MAX(sm.item_name) AS item_name,
             CASE WHEN sm.section = 'oil' THEN 'L' ELSE 'nos' END AS unit,
             ROUND(SUM(CASE WHEN sm.kind IN ('in','opening','adjust') THEN COALESCE(sm.qty, 0) ELSE -COALESCE(sm.qty, 0) END)::numeric, 2)::double precision AS balance
        FROM ${s}.stock_moves sm
        LEFT JOIN core.workshops w ON w.id = sm.store_id
       WHERE COALESCE(sm.counts, 1) = 1
       GROUP BY sm.section, sm.item_key, sm.store_id, w.code, w.name
      HAVING SUM(CASE WHEN sm.kind IN ('in','opening','adjust') THEN COALESCE(sm.qty, 0) ELSE -COALESCE(sm.qty, 0) END) < -0.001
       ORDER BY balance ASC, item_name ASC
       LIMIT 500
    `),
    getGuardPolicy(),
  ]);

  const oilProducts = oilRaw.map((p) => {
    const legBal = p.ledger_balance != null ? Number(p.ledger_balance) : Number(p.stock_qty);
    return {
      ...p,
      ledger_balance: n2(legBal),
      stock_qty: n2(p.stock_qty),
      has_drift: Math.abs(Number(p.stock_qty) - legBal) > 0.01,
    };
  });

  return {
    policy: { block_negative_issue: Boolean(policy.block_negative_issue), per_store: policy.per_store || [] },
    general_items: generalItems,
    oil_products: oilProducts,
    shelf_items: shelfItems,
    summary: {
      general_count: generalItems.length,
      oil_count: oilProducts.length,
      oil_drift_count: num(oilDriftRow.n),
      shelf_count: shelfItems.length,
      total_ledger_negatives: generalItems.length + oilProducts.length,
    },
    items: generalItems,
    rows: generalItems,
    count: generalItems.length,
  };
}

async function syncOilStockCachePg(actor) {
  const ws = await workshopDb(actor);
  const s = ws.schema;
  const drifted = await ws.all(`
    SELECT p.id, p.name, p.stock_qty,
           (SELECT sl.balance_after::double precision
              FROM ${s}.stock_ledger sl
             WHERE sl.product_id = p.id AND COALESCE(sl.voided, FALSE) = FALSE
             ORDER BY sl.id DESC LIMIT 1) AS ledger_balance
      FROM core.products p
     WHERE EXISTS (SELECT 1 FROM ${s}.stock_ledger sl WHERE sl.product_id = p.id AND COALESCE(sl.voided, FALSE) = FALSE)
       AND ABS(COALESCE(p.stock_qty, 0) - COALESCE((
             SELECT sl.balance_after
               FROM ${s}.stock_ledger sl
              WHERE sl.product_id = p.id AND COALESCE(sl.voided, FALSE) = FALSE
              ORDER BY sl.id DESC LIMIT 1
           ), 0)) > 0.01
  `);

  if (drifted.length) {
    await ws.withTransaction(async (tx) => {
      for (const r of drifted) {
        await tx.run('UPDATE core.products SET stock_qty = ? WHERE id = ?', [n2(r.ledger_balance), r.id]);
      }
    });
    if (actor) {
      await authRepo.auditAsync({
        userId: actor.id,
        entity: 'products',
        action: 'sync_oil_stock_cache',
        after: { synced: drifted.length, ids: drifted.map((r) => Number(r.id)) },
      }).catch(() => {});
    }
  }
  return { ok: true, synced: drifted.length };
}

async function reconcileNegativeItemsPg(items, actor) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) {
    const e = new Error('Select at least one negative-stock item to reconcile');
    e.status = 400;
    throw e;
  }
  for (const it of list) {
    const type = String(it && it.target_type || '').trim();
    if (!['general_item', 'oil_product', 'shelf'].includes(type)) {
      const e = new Error(`Unsupported reconciliation target_type: ${type || '(empty)'}`);
      e.status = 400;
      throw e;
    }
    const counted = Number(it.counted_qty);
    if (!Number.isFinite(counted) || counted < 0) {
      const e = new Error('Physical counted quantity must be a number >= 0');
      e.status = 400;
      throw e;
    }
    const reason = String(it.reason || '').trim();
    if (reason.length < 3) {
      const e = new Error('Reconciliation reason (at least 3 characters) is required');
      e.status = 400;
      throw e;
    }
  }

  const ws = await workshopDb(actor);
  const s = ws.schema;
  const today = slToday();
  const defWs = await coreDb().get('SELECT id FROM core.workshops WHERE is_default = TRUE ORDER BY id LIMIT 1').catch(() => null);
  const defaultStore = Number(defWs?.id || actor?.activeWorkshopId || actor?.workshop_id || 1);
  const results = [];

  await ws.withTransaction(async (tx) => {
    const shelfBalance = async (section, itemKey, storeId) => {
      const r = await tx.get(
        `SELECT COALESCE(SUM(CASE WHEN kind IN ('in','opening','adjust') THEN COALESCE(qty, 0) ELSE -COALESCE(qty, 0) END), 0)::double precision AS bal
           FROM ${s}.stock_moves
          WHERE section = ? AND item_key = ? AND store_id = ? AND COALESCE(counts, 1) = 1`,
        [section, itemKey, storeId]
      );
      return n2(r?.bal || 0);
    };

    const recordShelfAdjustment = async (section, itemKey, itemName, storeId, bookQty, countedQty, note) => {
      const delta = n2(countedQty - bookQty);
      if (Math.abs(delta) <= 0.001) return;
      const scRes = await tx.run(
        `INSERT INTO ${s}.store_counts
           (store_id, section, item_key, item_name, count_date, book_qty, counted_qty, delta, note, counted_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [storeId, section, itemKey, itemName, today, bookQty, countedQty, delta, note.slice(0, 200), actor ? actor.id : null],
        { returning: 'id' }
      );
      const scId = Number(scRes.lastInsertRowid);
      await tx.run(
        `INSERT INTO ${s}.stock_moves
           (section, item_key, item_name, kind, qty, txn_date, source_table, source_id, counts, store_id, note)
         VALUES (?, ?, ?, 'adjust', ?, ?, 'store_counts', ?, 1, ?, ?)`,
        [section, itemKey, itemName, delta, today, scId, storeId, note.slice(0, 200)]
      );
    };

    for (const it of list) {
      const type = String(it.target_type).trim();
      const counted = n2(it.counted_qty);
      const reason = String(it.reason).trim().slice(0, 180);
      const storeId = Number(it.store_id) || defaultStore;
      const note = `NEG-RECON: ${reason}`;

      if (type === 'general_item') {
        const itemId = Number(it.id);
        const si = await tx.get(`SELECT * FROM ${s}.store_items WHERE id = ?`, [itemId]);
        if (!si) { const e = new Error(`Store item #${itemId} not found`); e.status = 404; throw e; }

        const prevRow = await tx.get(`SELECT balance_after FROM ${s}.general_item_txns WHERE store_item_id = ? ORDER BY id DESC LIMIT 1`, [si.id]);
        const prev = prevRow ? Number(prevRow.balance_after) : Number(si.balance || 0);
        const delta = n2(counted - prev);
        await tx.run(
          `INSERT INTO ${s}.general_item_txns (store_item_id, txn_type, qty, balance_after, unit_price, ref, txn_date, store_id)
           VALUES (?, 'adjustment', ?, ?, ?, ?, ?, ?)`,
          [si.id, delta, counted, si.unit_cost || null, note, today, storeId]
        );
        await tx.run(`UPDATE ${s}.store_items SET balance = ? WHERE id = ?`, [counted, si.id]);

        const sec = sectionOfCat(si.category);
        const itemKey = itemKeyOf(sec, si.name);
        const shelfBal = await shelfBalance(sec, itemKey, storeId);
        await recordShelfAdjustment(sec, itemKey, si.name, storeId, shelfBal, counted, note);

        results.push({ target_type: type, id: Number(si.id), name: si.name, before: prev, after: counted });
      } else if (type === 'oil_product') {
        const prodId = Number(it.id);
        const p = await tx.get('SELECT * FROM core.products WHERE id = ?', [prodId]);
        if (!p) { const e = new Error(`Oil product #${prodId} not found`); e.status = 404; throw e; }

        const lastRow = await tx.get(
          `SELECT id, balance_after, CAST(txn_date AS TEXT) AS txn_date FROM ${s}.stock_ledger WHERE product_id = ? AND COALESCE(voided, FALSE) = FALSE ORDER BY id DESC LIMIT 1`,
          [p.id]
        );
        const prev = lastRow ? Number(lastRow.balance_after) : Number(p.stock_qty || 0);
        const delta = n2(counted - prev);
        const effDate = lastRow && lastRow.txn_date && lastRow.txn_date > today ? lastRow.txn_date.slice(0, 10) : today;

        await tx.run(
          `INSERT INTO ${s}.stock_ledger (product_id, kind, qty, balance_after, unit_price, txn_date, note, store_id)
           VALUES (?, 'adjustment', ?, ?, ?, ?, ?, ?)`,
          [p.id, delta, counted, p.unit_price || null, effDate, note, storeId]
        );
        await tx.run('UPDATE core.products SET stock_qty = ? WHERE id = ?', [counted, p.id]);

        const oilKey = itemKeyOf('oil', p.name, p.code || p.name);
        const shelfBal = await shelfBalance('oil', oilKey, storeId);
        await recordShelfAdjustment('oil', oilKey, p.name, storeId, shelfBal, counted, note);

        results.push({ target_type: type, id: Number(p.id), name: p.name, before: prev, after: counted });
      } else if (type === 'shelf') {
        const section = String(it.section || '').toLowerCase();
        const itemKey = String(it.item_key || '').trim();
        if (!SECTIONS.includes(section) || !itemKey) {
          const e = new Error('Shelf reconciliation requires valid section and item_key');
          e.status = 400;
          throw e;
        }
        const mv = await tx.get(
          `SELECT item_name FROM ${s}.stock_moves WHERE section = ? AND item_key = ? ORDER BY id DESC LIMIT 1`,
          [section, itemKey]
        );
        const itemName = String(it.item_name || mv?.item_name || itemKey);
        const book = await shelfBalance(section, itemKey, storeId);
        await recordShelfAdjustment(section, itemKey, itemName, storeId, book, counted, note);
        results.push({ target_type: type, section, item_key: itemKey, store_id: storeId, before: book, after: counted });
      }
    }
  });

  if (actor) {
    await authRepo.auditAsync({
      userId: actor.id,
      entity: 'stock_reconciliation',
      action: 'reconcile_negative',
      reason: String(list[0].reason || '').trim(),
      after: { reconciled: results.length, items: results.slice(0, 30) },
    }).catch(() => {});
  }

  return { ok: true, reconciled: results.length, results };
}

async function getGuardPolicy() {
  const core = coreDb();
  const [r, allWs] = await Promise.all([
    safeGet(core, "SELECT value FROM core.settings WHERE key = 'stock.block_negative_issue'", [], null),
    safeAll(core, 'SELECT id, code, name FROM core.workshops WHERE COALESCE(active, TRUE) = TRUE ORDER BY id'),
  ]);
  return {
    block_negative_issue: r ? r.value === '1' : false,
    per_store: allWs.map((w) => ({
      store_id: Number(w.id),
      store_code: w.code,
      store_name: w.name,
      rules: [],
    })),
  };
}

async function setGuardPolicy(user, body = {}) {
  const block = body.block_negative_issue === true || body.block_negative_issue === '1' || body.block_negative_issue === 1;
  await coreDb().run(
    `INSERT INTO core.settings (key, value) VALUES ('stock.block_negative_issue', ?)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [block ? '1' : '0']
  );
  await authRepo.auditAsync({ userId: user.id, entity: 'settings', entityId: null, action: 'stock_guard_policy', after: { block_negative_issue: block } }).catch(() => {});
  return getGuardPolicy();
}

module.exports = {
  listVendors, createVendor, createVendorContact, listApprovalInbox, listRequests, createRequest,
  getRequestById, updateRequest, submitRequest, returnRequest, approveRequest, sendRequest,
  postCost, cancelRequest, transitionRequest, listRequestEmails, listRequestEvents,
  cockpitOverview, cockpitSearch, cockpitNegativeStock, reconcileNegativeItemsPg, syncOilStockCachePg,
  getGuardPolicy, setGuardPolicy,
};
