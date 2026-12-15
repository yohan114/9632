'use strict';

// Job Request (Transport) — a formal 3-stage e-signed request that a job be done
// on a vehicle/machine. Transport Assistant Manager raises it → Transport Manager
// certifies → Operational Manager approves.
//
// Approval does NOT make the job card. It clears the request, and the WORKSHOP then opens the card
// against it (POST /api/jobs with job_request_id — see routes/jobcards.js), which is also what
// links the two. Approval used to insert the card itself; every card made that way is still linked,
// and reads the same, through job_requests.job_id.

const express = require('express');
const { get, all, run, tx } = require('../db');
const { requireCap, hasCap } = require('../lib/auth');
// The segregation-of-duties checks below exempt the admin. isAdmin() is the one admin test: routes
// no longer check role names (Stage 1).
const { isAdmin } = require('../lib/access_rules');
const { asyncHandler, require_, toInt } = require('../lib/http');
const audit = require('../lib/audit');
const aliases = require('../lib/aliases');
const jobstate = require('../lib/jobstate');
const requestRules = require('../lib/request_rules');   // Step 3a: no self sign-off; what was certified is approved

const router = express.Router();
const scope = require('../lib/scope');
const workshops = require('../lib/workshops');
const batchAPg = require('../db/repos/batchAPostgres');

// Stage 3: a request of another workshop is out of reach for anyone outside head office.
router.param('id', (req, res, next, id) => {
  if (batchAPg.isPg()) return next();
  const no = scope.jobRequestRefusal(req.user, toInt(id));
  return no ? res.status(no.status || 403).json(no) : next();
});

// Next request number — continues from the last JR-#### (editable in the form).
function nextJrNo() {
  let max = 0;
  for (const r of all("SELECT jr_no FROM job_requests WHERE jr_no LIKE 'JR-%'")) {
    const m = String(r.jr_no).match(/(\d+)\s*$/);
    if (m) { const n = parseInt(m[1], 10); if (Number.isFinite(n) && n > max) max = n; }
  }
  return 'JR-' + String(max + 1).padStart(4, '0');
}

const standIn = require('../lib/stand_in');
const signer = (userId, actingFor = null) => {
  const u = get('SELECT full_name, username, signature FROM users WHERE id = ?', userId);
  return {
    name: standIn.formatSignerName(u, actingFor),
    sig: u ? u.signature : null,
    baseName: u ? (u.full_name || u.username) : 'user',
  };
};

const TYPES = ['repair', 'service', 'fabrication'];
const FAB_KINDS = ['new', 'repair', 'service'];
const SEVERITIES = ['major', 'minor'];
const PRIORITIES = ['normal', 'urgent'];

// ---- next number ----------------------------------------------------------
router.get('/numbers', asyncHandler(async (req, res) => {
  if (batchAPg.isPg()) return res.json({ next_jr: await batchAPg.nextJrNo(req.user) });
  res.json({ next_jr: nextJrNo() });
}));

// ---- list -----------------------------------------------------------------
router.get('/', asyncHandler(async (req, res) => {
  if (batchAPg.isPg()) return res.json(await batchAPg.listJobRequests(req.user, req.query || {}));
  const clauses = [];
  const params = [];
  if (req.query.q) {
    const like = '%' + String(req.query.q).trim() + '%';
    clauses.push('(r.jr_no LIKE ? OR r.description LIKE ? OR a.code LIKE ? OR a.registration LIKE ? OR a.ec_code LIKE ?)');
    params.push(like, like, like, like, like);
  }
  // Fabrication row-level hiding
  const fabClause = scope.fabricationClause(req.user, 'r');
  if (fabClause) clauses.push(fabClause);

  // Stage 3: your own workshop's requests (head office: all, or the one asked for).
  const own = scope.filter(req.user, 'r.workshop_id', { store: false });
  if (own.sql) { clauses.push(own.sql); params.push(...own.params); }
  if (req.query.workshop_id) { clauses.push('r.workshop_id = ?'); params.push(toInt(req.query.workshop_id)); }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  res.json(all(
    `SELECT r.*, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
            p.name AS project_name, j.job_no AS job_no, (SELECT code FROM workshops w WHERE w.id = r.workshop_id) AS workshop_code,
            s.job_no AS service_job_no, s.service_date
       FROM job_requests r
       LEFT JOIN assets a ON a.id = r.asset_id
       LEFT JOIN projects p ON p.id = r.project_id
       LEFT JOIN job_cards j ON j.id = r.job_id
       LEFT JOIN service_jobs s ON s.id = r.service_id
       ${where} ORDER BY r.id DESC LIMIT ${toInt(req.query.limit, 300)}`,
    ...params
  ));
}));

// ---- detail ---------------------------------------------------------------
router.get('/:id', asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (batchAPg.isPg()) {
    const detail = await batchAPg.getJobRequest(req.user, id);
    if (!detail) return res.status(404).json({ error: 'Job request not found' });
    return res.json(detail);
  }
  const jr = get(
    `SELECT r.*, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
            p.name AS project_name, j.job_no AS job_no, j.status AS job_status,
            s.job_no AS service_job_no, s.service_date,
            (SELECT name FROM workshops w WHERE w.id = r.workshop_id) AS workshop_name
       FROM job_requests r
       LEFT JOIN assets a ON a.id = r.asset_id
       LEFT JOIN projects p ON p.id = r.project_id
       LEFT JOIN job_cards j ON j.id = r.job_id
       LEFT JOIN service_jobs s ON s.id = r.service_id
      WHERE r.id = ?`, id);
  if (!jr || (jr.type === 'fabrication' && !isAdmin(req.user) && !hasCap(req.user, 'fabrication.view', 'jobrequests.approve'))) {
    return res.status(404).json({ error: 'Job request not found' });
  }
  res.json({
    request: jr,
    approvals: all('SELECT a.*, u.username FROM job_request_approvals a LEFT JOIN users u ON u.id = a.approver_id WHERE a.job_request_id = ? ORDER BY a.id', id),
  });
}));

// ---- create (Transport Assistant Manager) ---------------------------------
router.post('/', requireCap('jobrequests.create', 'jobrequests.create_fabrication'), asyncHandler(async (req, res) => {
  const b = req.body;
  require_(b, ['description']);
  if (batchAPg.isPg()) {
    const created = await batchAPg.createJobRequest(req.user, b);
    return res.status(201).json(created);
  }
  const type = TYPES.includes(b.type) ? b.type : 'repair';
  if (type !== 'fabrication' && !hasCap(req.user, 'jobrequests.create') && !isAdmin(req.user)) {
    return res.status(403).json({ error: 'Permission denied: jobrequests.create required.' });
  }
  let fabricationKind = null;
  let issueStoreLocationId = null;

  let workTarget = 'vehicle';
  let category = null;
  let drawingRef = null;
  let drawingPath = null;
  let drawingFilename = null;
  let costCentre = null;
  let quantityOrSize = null;
  let deliverTo = null;

  if (type === 'fabrication') {
    const fabSetting = get("SELECT value FROM settings WHERE key = 'fabrication.enabled'")?.value;
    if (fabSetting !== '1') {
      return res.status(403).json({ error: 'Fabrication section is currently disabled.' });
    }
    if (!hasCap(req.user, 'jobrequests.create_fabrication')) {
      return res.status(403).json({ error: 'Permission denied: jobrequests.create_fabrication required.' });
    }
    fabricationKind = String(b.fabrication_kind || 'new').toLowerCase().trim();
    if (!FAB_KINDS.includes(fabricationKind)) {
      return res.status(400).json({ error: 'fabrication_kind must be one of: new, repair, service' });
    }
    issueStoreLocationId = toInt(b.issue_store_location_id) || 1; // Default Central Main Stores
    workTarget = b.work_target === 'general' ? 'general' : 'vehicle';
    if (workTarget === 'general') {
      category = String(b.category || '').trim();
      if (!category) return res.status(400).json({ error: 'General works requires a category.' });
      costCentre = String(b.cost_centre || '').trim();
      if (!costCentre) return res.status(400).json({ error: 'General works requires a cost centre (project or department).' });
      drawingRef = String(b.drawing_ref || b.drawing_notes || '').trim();
      if (!drawingRef && !b.drawing_path) {
        return res.status(400).json({ error: 'General works requires a drawing reference or justification.' });
      }
      drawingPath = b.drawing_path || null;
      drawingFilename = b.drawing_filename || null;
      quantityOrSize = b.quantity_or_size || null;
      deliverTo = b.deliver_to || null;
    }
  }
  const severity = SEVERITIES.includes(b.severity) ? b.severity : null;
  const priority = PRIORITIES.includes(b.priority) ? b.priority : 'normal';

  // Resolve the vehicle/machine through the master resolver.
  let assetId = toInt(b.asset_id);
  let unresolved = null;
  if (!assetId && b.asset) {
    const r = aliases.resolveAsset(b.asset, { source: 'job_request' });
    assetId = r.assetId;
    if (!r.resolved) unresolved = { aliasId: r.aliasId, raw: b.asset };
  }
  const jrNo = String(b.jr_no || '').trim() || nextJrNo();
  if (get('SELECT id FROM job_requests WHERE jr_no = ?', jrNo)) {
    return res.status(409).json({ error: `Job request number ${jrNo} already exists` });
  }
  const ru = get('SELECT full_name, username, signature FROM users WHERE id = ?', req.user.id);
  const reqBy = String(b.requested_by || '').trim() || (ru ? (ru.full_name || ru.username) : null);
  // The workshop it is for: the one chosen, else the raiser's own (Stage 3).
  const workshopId = workshops.forNew(req.user, b.workshop_id);
  const serviceType = type === 'service' ? (String(b.service_type || '').trim() || null) : null;
  const meterReading = String(b.meter_reading || '').trim() || null;
  const driverName = String(b.driver_name || '').trim() || null;
  const contactNo = String(b.contact_no || b.contact_number || '').trim() || null;
  const result = run(
    `INSERT INTO job_requests (jr_no, req_date, asset_id, project_id, type, severity, priority, description,
                               required_date, requested_by, requested_by_user, requested_sig, workshop_id,
                               service_type, meter_reading, fabrication_kind, issue_store_location_id,
                               work_target, category, drawing_ref, drawing_path, drawing_filename, cost_centre, quantity_or_size, deliver_to,
                               driver_name, contact_no)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    jrNo, b.req_date || new Date().toISOString().slice(0, 10), assetId || null, toInt(b.project_id),
    type, severity, priority, b.description, b.required_date || null, reqBy, req.user.id, ru ? ru.signature : null, workshopId,
    serviceType, meterReading, fabricationKind, issueStoreLocationId,
    workTarget, category, drawingRef, drawingPath, drawingFilename, costCentre, quantityOrSize, deliverTo,
    driverName, contactNo
  );
  try {
    if (assetId && meterReading) {
      require('../lib/asset_meters').syncFromText(null, {
        assetId,
        meterText: meterReading,
        dateStr: b.req_date || new Date().toISOString().slice(0, 10),
      });
    }
  } catch (_) {}
  audit.record({ userId: req.user.id, entity: 'job_request', entityId: result.lastInsertRowid, action: 'create', after: { jr_no: jrNo } });
  // Raising a request is never blocked — transport must always be able to log a fault.
  // The one-open-card rule bites at approval, so flag it here as a heads-up instead.
  res.status(201).json({
    request: get('SELECT * FROM job_requests WHERE id = ?', result.lastInsertRowid),
    unresolved,
    open_job: jobstate.openJobFor(assetId),
  });
}));

// ---- pre-approval edit (Assistant Transport Manager / Transport / Workshop) ----
// A job request may be corrected right up until Operational Manager approval.
// Editing a CERTIFIED request withdraws that certification so it must be re-certified
// against the updated request (Step 3a seal protection).
router.patch('/:id', requireCap('jobrequests.edit'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (batchAPg.isPg()) {
    const updated = await batchAPg.updateJobRequest(req.user, id, req.body || {});
    if (!updated) return res.status(404).json({ error: 'Job request not found' });
    return res.json(updated);
  }
  const jr = get('SELECT * FROM job_requests WHERE id = ?', id);
  if (!jr || (jr.type === 'fabrication' && !isAdmin(req.user) && !hasCap(req.user, 'fabrication.view', 'jobrequests.certify', 'jobrequests.approve'))) {
    return res.status(404).json({ error: 'Job request not found' });
  }
  if (jr.approval_status === 'approved') {
    return res.status(409).json({ error: 'Already approved — a job request cannot be edited after approval' });
  }
  if (jr.approval_status === 'rejected') {
    return res.status(409).json({ error: 'This request was rejected — raise a new request instead' });
  }
  if (jr.job_id || jr.service_id) {
    return res.status(409).json({ error: 'A job card or service record is already linked to this request' });
  }

  const b = req.body || {};
  const sets = [];
  const params = [];
  const before = {};
  const after = {};

  const track = (col, nextVal) => {
    const prevNorm = jr[col] == null ? null : jr[col];
    const nextNorm = nextVal == null ? null : nextVal;
    if (String(prevNorm ?? '') === String(nextNorm ?? '')) return;
    sets.push(`${col} = ?`);
    params.push(nextNorm);
    before[col] = prevNorm;
    after[col] = nextNorm;
  };

  if (b.jr_no !== undefined) {
    const nextNo = String(b.jr_no || '').trim();
    if (!nextNo) return res.status(400).json({ error: 'jr_no cannot be blank' });
    const clash = get('SELECT id FROM job_requests WHERE jr_no = ? AND id <> ?', nextNo, id);
    if (clash) return res.status(409).json({ error: `Job request number ${nextNo} already exists` });
    track('jr_no', nextNo);
  }
  if (b.req_date !== undefined) {
    const rd = String(b.req_date || '').trim().slice(0, 10);
    if (!rd) return res.status(400).json({ error: 'req_date cannot be blank' });
    track('req_date', rd);
  }
  if (b.required_date !== undefined) {
    track('required_date', b.required_date ? String(b.required_date).trim().slice(0, 10) : null);
  }

  const nextType = b.type !== undefined ? (TYPES.includes(b.type) ? b.type : null) : jr.type;
  if (!nextType) return res.status(400).json({ error: 'type must be repair, service, or fabrication' });
  if (nextType === 'fabrication' && jr.type !== 'fabrication') {
    const fabSetting = get("SELECT value FROM settings WHERE key = 'fabrication.enabled'")?.value;
    if (fabSetting !== '1') return res.status(403).json({ error: 'Fabrication section is currently disabled.' });
    if (!hasCap(req.user, 'jobrequests.create_fabrication')) {
      return res.status(403).json({ error: 'Permission denied: jobrequests.create_fabrication required.' });
    }
  }
  if (b.type !== undefined) track('type', nextType);

  let unresolved = null;
  if (b.asset_id !== undefined || b.asset !== undefined) {
    let nextAssetId = b.asset_id !== undefined && b.asset_id !== '' && b.asset_id !== null ? toInt(b.asset_id) : null;
    if (!nextAssetId && b.asset && String(b.asset).trim()) {
      const resolved = aliases.resolveAsset(String(b.asset).trim(), { source: 'job_request' });
      nextAssetId = resolved.assetId;
      if (!resolved.resolved) unresolved = { aliasId: resolved.aliasId, raw: b.asset };
    }
    track('asset_id', nextAssetId);
  }
  if (b.project_id !== undefined) {
    track('project_id', b.project_id !== '' && b.project_id !== null ? toInt(b.project_id) : null);
  }
  if (b.severity !== undefined) {
    if (b.severity && !SEVERITIES.includes(b.severity)) {
      return res.status(400).json({ error: 'severity must be major or minor' });
    }
    track('severity', b.severity || null);
  }
  if (b.priority !== undefined) {
    if (!PRIORITIES.includes(b.priority)) {
      return res.status(400).json({ error: 'priority must be normal or urgent' });
    }
    track('priority', b.priority);
  }
  if (b.description !== undefined) {
    const desc = String(b.description || '').trim();
    if (!desc) return res.status(400).json({ error: 'description is required' });
    track('description', desc);
  }
  if (b.requested_by !== undefined) {
    track('requested_by', String(b.requested_by || '').trim() || null);
  }
  if (b.service_type !== undefined || (b.type !== undefined && nextType !== 'service')) {
    const svc = nextType === 'service' ? (String((b.service_type !== undefined ? b.service_type : jr.service_type) || '').trim() || null) : null;
    track('service_type', svc);
  }
  if (b.meter_reading !== undefined) track('meter_reading', String(b.meter_reading || '').trim() || null);
  if (b.driver_name !== undefined) track('driver_name', String(b.driver_name || '').trim() || null);
  if (b.contact_no !== undefined || b.contact_number !== undefined) {
    const rawContact = b.contact_no !== undefined ? b.contact_no : b.contact_number;
    track('contact_no', String(rawContact || '').trim() || null);
  }
  if (b.workshop_id !== undefined && b.workshop_id !== '' && b.workshop_id !== null) {
    track('workshop_id', workshops.forNew(req.user, b.workshop_id));
  }

  if (nextType === 'fabrication') {
    const nextFabKind = b.fabrication_kind !== undefined
      ? String(b.fabrication_kind || 'new').toLowerCase().trim()
      : (jr.fabrication_kind || 'new');
    if (!FAB_KINDS.includes(nextFabKind)) {
      return res.status(400).json({ error: 'fabrication_kind must be one of: new, repair, service' });
    }
    track('fabrication_kind', nextFabKind);
    if (b.issue_store_location_id !== undefined) {
      track('issue_store_location_id', toInt(b.issue_store_location_id) || 1);
    }
    const nextTarget = b.work_target !== undefined
      ? (b.work_target === 'general' ? 'general' : 'vehicle')
      : (jr.work_target || 'vehicle');
    track('work_target', nextTarget);
    if (nextTarget === 'general') {
      const cat = String((b.category !== undefined ? b.category : jr.category) || '').trim();
      const cc = String((b.cost_centre !== undefined ? b.cost_centre : jr.cost_centre) || '').trim();
      const dRef = String((b.drawing_ref !== undefined ? b.drawing_ref : (b.drawing_notes !== undefined ? b.drawing_notes : jr.drawing_ref)) || '').trim();
      if (!cat) return res.status(400).json({ error: 'General works requires a category.' });
      if (!cc) return res.status(400).json({ error: 'General works requires a cost centre (project or department).' });
      if (!dRef && !jr.drawing_path && !b.drawing_path) {
        return res.status(400).json({ error: 'General works requires a drawing reference or justification.' });
      }
      track('category', cat);
      track('cost_centre', cc);
      track('drawing_ref', dRef || null);
      if (b.quantity_or_size !== undefined) track('quantity_or_size', b.quantity_or_size || null);
      if (b.deliver_to !== undefined) track('deliver_to', b.deliver_to || null);
    }
  }

  let recertificationRequired = false;
  const wasCertified = jr.approval_status === 'certified';

  if (sets.length > 0) {
    tx(() => {
      run(`UPDATE job_requests SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
      if (wasCertified) {
        requestRules.withdrawJobRequest(jr, req.user.id);
        recertificationRequired = true;
      }
    });
    audit.record({
      userId: req.user.id,
      entity: 'job_request',
      entityId: id,
      action: 'update',
      before,
      after,
      reason: recertificationRequired ? 'edited before approval — certification withdrawn' : 'edited before approval',
    });
  }

  const updated = get(
    `SELECT r.*, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
            p.name AS project_name, j.job_no AS job_no, j.status AS job_status,
            s.job_no AS service_job_no, s.service_date,
            (SELECT name FROM workshops w WHERE w.id = r.workshop_id) AS workshop_name
       FROM job_requests r
       LEFT JOIN assets a ON a.id = r.asset_id
       LEFT JOIN projects p ON p.id = r.project_id
       LEFT JOIN job_cards j ON j.id = r.job_id
       LEFT JOIN service_jobs s ON s.id = r.service_id
      WHERE r.id = ?`, id);

  try {
    if (updated && updated.asset_id && updated.meter_reading) {
      require('../lib/asset_meters').syncFromText(null, {
        assetId: updated.asset_id,
        meterText: updated.meter_reading,
        dateStr: updated.req_date || null,
      });
    }
  } catch (_) {}

  res.json({
    request: updated,
    unresolved,
    recertification_required: recertificationRequired,
    open_job: jobstate.openJobFor(updated.asset_id),
  });
}));

// ---- cancel / delete unapproved job request -------------------------------
router.delete('/:id', asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (batchAPg.isPg()) {
    const out = await batchAPg.deleteJobRequest(req.user, id);
    if (!out) return res.status(404).json({ error: 'Job request not found' });
    return res.json(out);
  }
  const jr = get('SELECT * FROM job_requests WHERE id = ?', id);
  if (!jr || (jr.type === 'fabrication' && !isAdmin(req.user) && !hasCap(req.user, 'fabrication.view', 'jobrequests.certify', 'jobrequests.approve'))) {
    return res.status(404).json({ error: 'Job request not found' });
  }
  const canDeleteAny = isAdmin(req.user) || hasCap(req.user, 'jobrequests.delete');
  const canWithdrawOwn = hasCap(req.user, 'jobrequests.edit') && jr.requested_by_user === req.user.id && jr.approval_status === 'requested';
  if (!canDeleteAny && !canWithdrawOwn) {
    return res.status(403).json({ error: 'Permission denied: jobrequests.delete is required (or edit permission on your own uncertified request).' });
  }
  if (jr.approval_status === 'approved' || jr.job_id || jr.service_id) {
    return res.status(409).json({ error: 'Approved or linked job request cannot be deleted' });
  }
  tx(() => {
    run('DELETE FROM job_request_approvals WHERE job_request_id = ?', id);
    run('DELETE FROM job_requests WHERE id = ?', id);
  });
  audit.record({
    userId: req.user.id,
    entity: 'job_request',
    entityId: id,
    action: 'delete',
    before: { jr_no: jr.jr_no, approval_status: jr.approval_status, description: jr.description },
  });
  res.json({ ok: true, id });
}));

// ---- certify (Transport Manager) ------------------------------------------
router.post('/:id/certify', requireCap('jobrequests.certify'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (batchAPg.isPg()) {
    const out = await batchAPg.transitionJobRequest(req.user, id, 'certify', {
      reason: req.body && req.body.reason,
      signature: req.body && req.body.signature,
      stand_in_for: req.body && req.body.stand_in_for,
    });
    if (!out) return res.status(404).json({ error: 'Job request not found' });
    return res.json(out);
  }
  const jr = get('SELECT * FROM job_requests WHERE id = ?', id);
  if (!jr || (jr.type === 'fabrication' && !isAdmin(req.user) && !hasCap(req.user, 'fabrication.view', 'jobrequests.certify'))) {
    return res.status(404).json({ error: 'Job request not found' });
  }
  if (jr.approval_status === 'approved') return res.status(409).json({ error: 'Already approved — cannot re-certify' });
  if (jr.approval_status === 'rejected') return res.status(409).json({ error: 'This request was rejected' });
  const actingFor = standIn.resolveActingFor(req.user, 'jobrequests.certify', req.body.stand_in_for);
  { const no = requestRules.selfRefusal(req.user, 'jr', jr, 'certify', actingFor); if (no) return res.status(403).json(no); }   // Step 3a & 3b
  const s = signer(req.user.id, actingFor); const sig = req.body.signature || s.sig || null;
  const certRole = actingFor ? 'stand_in' : 'transport_manager';
  tx(() => {
    // Step 3a: sealed as certified — approval checks nothing has changed since.
    run(`UPDATE job_requests SET approval_status = 'certified', certified_by = ?, certified_at = datetime('now'), certified_sig = ?, certified_seal = ? WHERE id = ?`,
      s.name, sig, requestRules.seal('jr', id), id);
    run(`INSERT INTO job_request_approvals (job_request_id, stage, role, approver_id, signed_name, signature, decision, reason) VALUES (?, 'certify', ?, ?, ?, ?, 'approved', ?)`, id, certRole, req.user.id, s.name, sig, req.body.reason || null);
  });
  audit.record({ userId: req.user.id, entity: 'job_request', entityId: id, action: 'certify', after: { certified_by: s.name, stand_in_for: actingFor ? actingFor.id : null }, reason: req.body.reason });
  res.json(get('SELECT * FROM job_requests WHERE id = ?', id));
}));

// ---- approve (Operational Manager) → clears it for the workshop ------------
// This is the last signature, not the job card. The workshop opens the card against the approved
// request (POST /api/jobs with job_request_id), and the one-open-card-per-vehicle rule is checked
// THERE, where a card is actually made. Here it is only reported: a request that has been through
// three signatures must not be left unapprovable because of an unrelated card still open on the
// vehicle — by the time the workshop opens this one, that card may well be closed.
router.post('/:id/approve', requireCap('jobrequests.approve'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (batchAPg.isPg()) {
    const out = await batchAPg.transitionJobRequest(req.user, id, 'approve', {
      reason: req.body && req.body.reason,
      signature: req.body && req.body.signature,
      stand_in_for: req.body && req.body.stand_in_for,
    });
    if (!out) return res.status(404).json({ error: 'Job request not found' });
    let openJob = null;
    if (out.asset_id) {
      const jobCardsRepo = require('../db/repos/jobCardsRepo');
      const repo = await jobCardsRepo.forUser(req.user);
      openJob = await jobstate.openJobForAsync(repo, out.asset_id);
    }
    return res.json({ request: out, open_job: openJob });
  }
  const jr = get('SELECT * FROM job_requests WHERE id = ?', id);
  if (!jr || (jr.type === 'fabrication' && !isAdmin(req.user) && !hasCap(req.user, 'fabrication.view', 'jobrequests.certify', 'jobrequests.approve'))) {
    return res.status(404).json({ error: 'Job request not found' });
  }
  if (jr.approval_status === 'rejected') return res.status(409).json({ error: 'This request was rejected' });
  if (jr.approval_status === 'approved') return res.status(409).json({ error: 'Already approved' });
  if (jr.approval_status !== 'certified') return res.status(409).json({ error: 'Request must be certified (Transport Manager) before Operational Manager approval' });
  const actingFor = standIn.resolveActingFor(req.user, 'jobrequests.approve', req.body.stand_in_for);
  { const no = requestRules.selfRefusal(req.user, 'jr', jr, 'approve', actingFor); if (no) return res.status(403).json(no); }   // Step 3a & 3b
  const certRow = get(`SELECT approver_id FROM job_request_approvals WHERE job_request_id = ? AND stage = 'certify' AND decision = 'approved' ORDER BY id DESC LIMIT 1`, id);
  if (certRow && (certRow.approver_id === req.user.id || (actingFor && certRow.approver_id === actingFor.id)) && !isAdmin(req.user)) {
    return res.status(403).json({ error: 'Segregation of duties violation: approver cannot be the same person who certified the job request.' });
  }
  // Step 3a: what was certified is what gets approved. Changed since: it goes back to be certified.
  if (requestRules.changedSinceCertified('jr', jr)) {
    tx(() => requestRules.withdrawJobRequest(jr, req.user.id));
    audit.record({ userId: req.user.id, entity: 'job_request', entityId: id, action: 'update', reason: 'certification withdrawn — the request changed after signing' });
    return res.status(409).json({ error: requestRules.CHANGED, recertification_required: true });
  }
  const s = signer(req.user.id, actingFor); const sig = req.body.signature || s.sig || null;
  const appRole = actingFor ? 'stand_in' : 'operational_manager';
  tx(() => {
    run(`UPDATE job_requests SET approval_status = 'approved', approved_by = ?, approved_at = datetime('now'), approved_sig = ? WHERE id = ?`, s.name, sig, id);
    run(`INSERT INTO job_request_approvals (job_request_id, stage, role, approver_id, signed_name, signature, decision, reason) VALUES (?, 'approve', ?, ?, ?, ?, 'approved', ?)`, id, appRole, req.user.id, s.name, sig, req.body.reason || null);
  });
  audit.record({ userId: req.user.id, entity: 'job_request', entityId: id, action: 'approve', after: { approved_by: s.name, stand_in_for: actingFor ? actingFor.id : null }, reason: req.body.reason });
  res.json({
    request: get('SELECT * FROM job_requests WHERE id = ?', id),
    // A heads-up, not a refusal — the same one raising a request already gives.
    open_job: jobstate.openJobFor(jr.asset_id),
  });
}));

// ---- reject (Transport Manager or Operational Manager) --------------------
router.post('/:id/reject', requireCap('jobrequests.reject'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (batchAPg.isPg()) {
    if (!String((req.body && req.body.reason) || '').trim()) return res.status(400).json({ error: 'A reason is required to reject' });
    const out = await batchAPg.transitionJobRequest(req.user, id, 'reject', {
      reason: req.body.reason,
      signature: req.body && req.body.signature,
      stand_in_for: req.body && req.body.stand_in_for,
    });
    if (!out) return res.status(404).json({ error: 'Job request not found' });
    return res.json(out);
  }
  const jr = get('SELECT * FROM job_requests WHERE id = ?', id);
  if (!jr || (jr.type === 'fabrication' && !isAdmin(req.user) && !hasCap(req.user, 'fabrication.view', 'jobrequests.certify', 'jobrequests.approve'))) {
    return res.status(404).json({ error: 'Job request not found' });
  }
  if (jr.approval_status === 'approved') return res.status(409).json({ error: 'Already approved — cannot reject' });
  if (!String(req.body.reason || '').trim()) return res.status(400).json({ error: 'A reason is required to reject' });
  const actingFor = standIn.resolveActingFor(req.user, 'jobrequests.reject', req.body.stand_in_for);
  const s = signer(req.user.id, actingFor);
  const asApprover = hasCap(req.user, 'jobrequests.approve');
  const stage = asApprover ? 'approve' : 'certify';
  const role = actingFor ? 'stand_in' : (asApprover ? 'operational_manager' : 'transport_manager');
  tx(() => {
    run(`UPDATE job_requests SET approval_status = 'rejected' WHERE id = ?`, id);
    run(`INSERT INTO job_request_approvals (job_request_id, stage, role, approver_id, signed_name, signature, decision, reason) VALUES (?, ?, ?, ?, ?, ?, 'rejected', ?)`,
      id, stage, role, req.user.id, s.name, req.body.signature || s.sig || null, req.body.reason);
  });
  audit.record({ userId: req.user.id, entity: 'job_request', entityId: id, action: 'reject', after: { by: s.name, stand_in_for: actingFor ? actingFor.id : null }, reason: req.body.reason });
  res.json(get('SELECT * FROM job_requests WHERE id = ?', id));
}));

// ---- printable Job Request form (with e-signature blocks) -----------------
router.get('/:id/print.html', asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const jr = batchAPg.isPg()
    ? ((await batchAPg.getJobRequest(req.user, id)) || {}).request
    : get(
    `SELECT r.*, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec, p.name AS project_name, j.job_no AS job_no
       FROM job_requests r LEFT JOIN assets a ON a.id = r.asset_id LEFT JOIN projects p ON p.id = r.project_id
       LEFT JOIN job_cards j ON j.id = r.job_id WHERE r.id = ?`, id);
  if (!jr) return res.status(404).send('Job request not found');
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const d = (v) => (v ? String(v).slice(0, 10) : '');
  // Vehicle number first, then E&C number (matches the on-screen convention).
  const veh = [jr.asset_reg, (jr.asset_ec && jr.asset_ec !== jr.asset_reg) ? jr.asset_ec : ''].filter(Boolean).join(' · ') || jr.asset_code || '';
  // Only render a signature image when it is a genuine base64 image data-URL (prevents an
  // attribute-breakout XSS from an arbitrary stored signature string).
  const sigSrc = (v) => (/^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(String(v || '')) ? String(v) : '');
  const sigBlock = (title, name, dateVal, designation, sigImg, isLast) => {
    const safe = sigSrc(sigImg);
    return `
    <div class="${isLast ? '' : 'l'}"><b>${title}</b>
      ${safe ? `<div style="height:36px;margin:2px 0"><img src="${safe}" style="max-height:36px;max-width:160px"></div>`
        : '<div class="sig-line" style="margin-top:22px">Signature</div>'}
      <div class="rowline"><span class="k">Name:</span> ${name ? esc(name) + (safe ? '' : ' <span style="color:#0a7a0a;font-size:9px">&#10003; e-signed</span>') : ''}</div>
      <div class="rowline"><span class="k">Designation:</span> ${esc(designation)}</div>
      <div class="rowline"><span class="k">Date:</span> ${dateVal ? esc(d(dateVal)) : ''}</div></div>`;
  };
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Job Request ${esc(jr.jr_no)}</title>
<style>
  @page { size: A4; margin: 12mm; }
  body { font-family: Arial, sans-serif; color: #000; margin: 0; font-size: 12px; }
  .sheet { border: 1.5px solid #000; }
  .hd { display: flex; align-items: stretch; border-bottom: 1.5px solid #000; }
  .hd .co { flex: 1; padding: 6px 10px; font-weight: bold; font-size: 15px; border-right: 1.5px solid #000; display:flex; align-items:center; }
  .hd .ti { width: 210px; padding: 6px 10px; font-weight: bold; font-size: 15px; display:flex; align-items:center; justify-content:center; }
  .meta { display: grid; grid-template-columns: 1fr 1fr 1fr; border-bottom: 1.5px solid #000; }
  .meta div { padding: 4px 10px; border-right: 1px solid #000; }
  .meta div:last-child { border-right: none; }
  .meta b { display:inline-block; min-width: 74px; }
  .desc { padding: 8px 10px; border-bottom: 1.5px solid #000; min-height: 90px; }
  .desc .k { font-weight: bold; display:block; margin-bottom: 4px; }
  .sign { display: grid; grid-template-columns: 1fr 1fr 1fr; }
  .sign > div { padding: 8px 10px; }
  .sign .l { border-right: 1.5px solid #000; }
  .sig-line { margin-top: 26px; border-top: 1px solid #000; padding-top: 2px; font-size: 11px; }
  .foot { display:flex; justify-content: space-between; padding: 4px 10px; border-top: 1.5px solid #000; font-size: 10px; color:#222; }
  .rowline { display:flex; gap:6px; margin: 6px 0; font-size: 11px; } .rowline .k { min-width: 78px; }
  button { padding: 8px 14px; font-size: 14px; margin: 10px; cursor: pointer; }
  @media print { .noprint { display: none; } }
</style></head>
<body>
<button class="noprint" data-print>🖨 Print / Save as PDF</button><script src="/js/dom-actions.js"></script>
<div class="sheet">
  <div class="hd"><div class="co">Edward and Christie (Pvt) Ltd</div><div class="ti">Job Request</div></div>
  <div class="meta">
    <div><b>JR No.:</b> ${esc(jr.jr_no)}</div>
    <div><b>Date:</b> ${esc(d(jr.req_date))}</div>
    <div><b>Type:</b> ${esc((jr.type || '').toUpperCase())}${jr.severity ? ' / ' + esc(jr.severity) : ''}</div>
    <div><b>Vehicle:</b> ${esc(veh)}</div>
    <div><b>Project:</b> ${esc(jr.project_name || '')}</div>
    <div><b>Required Date:</b> ${esc(d(jr.required_date))}</div>
    <div><b>Priority:</b> ${esc(jr.priority || 'normal')}</div>
    <div><b>Job Card:</b> ${esc(jr.job_no || '(opened by the workshop)')}</div>
    <div><b>Requested by:</b> ${esc(jr.requested_by || '')}</div>
  </div>
  <div class="desc"><span class="k">Work requested</span>${esc(jr.description || '')}</div>
  <div class="sign">
    ${sigBlock('Requested By', jr.requested_by, jr.req_date, 'Transport Assistant Manager', jr.requested_sig, false)}
    ${sigBlock('Certified By', jr.certified_by, jr.certified_at, 'Transport Manager', jr.certified_sig, false)}
    ${sigBlock('Approved By', jr.approved_by, jr.approved_at, 'Operational Manager', jr.approved_sig, true)}
  </div>
  <div class="foot"><span>Doc. No.: EC1.TR.FO.01</span><span>WorkshopOne — Job Request</span></div>
</div>
</body></html>`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

module.exports = router;
