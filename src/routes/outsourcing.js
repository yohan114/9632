'use strict';

/**
 * CCOM Outsourced Service & Repair Requests API Routes (PostgreSQL 16+)
 *
 * Mounts at /api/outsourcing
 */

const express = require('express');
const fs = require('fs');

const ocPg = require('../db/repos/outsourcingCockpitPostgres');
const audit = require('../lib/audit');
const validation = require('../lib/outsourcing_validation');
const access = require('../lib/outsourcing_access');
const outsourcingPdf = require('../lib/outsourcing_pdf');
const { allowSameOriginFraming } = require('../lib/security');

const router = express.Router();

function requireCap(...caps) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (req.user.role === 'admin' || req.user.roles?.includes('admin')) return next();
    for (const c of caps) {
      if (access.hasCap(req.user, c)) return next();
    }
    return res.status(403).json({ error: `Permission denied: Requires capability '${caps.join("' or '")}'` });
  };
}

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function clean(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s.length ? s : null;
}

router.get('/vendors', requireCap('outsourcing.view', 'outsourcing.create'), asyncHandler(async (_req, res) => {
  res.json({ vendors: await ocPg.listVendors() });
}));

router.post('/vendors', requireCap('outsourcing.settings'), asyncHandler(async (req, res) => {
  const created = await ocPg.createVendor(req.user, req.body);
  await audit.recordAsync({ userId: req.user.id, entity: 'outsourcing_vendor', entityId: created && created.id, action: 'create', after: created });
  res.status(201).json(created);
}));

router.post('/vendors/:id/contacts', requireCap('outsourcing.settings'), asyncHandler(async (req, res) => {
  res.status(201).json(await ocPg.createVendorContact(req.params.id, req.body));
}));

router.get('/approval-inbox', requireCap('outsourcing.approve'), asyncHandler(async (req, res) => {
  res.json({ requests: await ocPg.listApprovalInbox(req.user) });
}));

router.get('/requests', requireCap('outsourcing.view'), asyncHandler(async (req, res) => {
  res.json(await ocPg.listRequests(req.query));
}));

router.post('/requests', requireCap('outsourcing.create'), asyncHandler(async (req, res) => {
  const created = await ocPg.createRequest(req.user, req.body);
  await audit.recordAsync({ userId: req.user.id, entity: 'outsourcing_request', entityId: created && created.id, action: 'create', after: { status: 'draft' } });
  res.status(201).json(created);
}));

router.get('/requests/:id', requireCap('outsourcing.view'), asyncHandler(async (req, res) => {
  const row = await ocPg.getRequestById(req.params.id, req.user);
  if (!row) return res.status(404).json({ error: 'Request not found' });
  res.json(row);
}));

router.patch('/requests/:id', requireCap('outsourcing.edit_draft'), asyncHandler(async (req, res) => {
  const row = await ocPg.updateRequest(req.params.id, req.body, req.user);
  if (!row) return res.status(404).json({ error: 'Request not found' });
  res.json(row);
}));

router.post('/requests/:id/submit', requireCap('outsourcing.submit'), asyncHandler(async (req, res) => {
  const out = await ocPg.submitRequest(req.user, req.params.id);
  if (!out) return res.status(404).json({ error: 'Request not found' });
  await audit.recordAsync({ userId: req.user.id, entity: 'outsourcing_request', entityId: Number(req.params.id), action: 'submit', after: { status: out.status, ref_no: out.ref_no } });
  res.json(out);
}));

router.post('/requests/:id/return', requireCap('outsourcing.approve'), asyncHandler(async (req, res) => {
  const out = await ocPg.returnRequest(req.user, req.params.id, req.body || {});
  if (!out) return res.status(404).json({ error: 'Request not found' });
  await audit.recordAsync({ userId: req.user.id, entity: 'outsourcing_request', entityId: Number(req.params.id), action: 'return', after: { status: 'returned', reason: out.reason } });
  res.json(out);
}));

router.post('/requests/:id/approve', requireCap('outsourcing.approve'), asyncHandler(async (req, res) => {
  const out = await ocPg.approveRequest(req.user, req.params.id, req.body || {});
  if (!out) return res.status(404).json({ error: 'Request not found' });
  await audit.recordAsync({ userId: req.user.id, entity: 'outsourcing_request', entityId: Number(req.params.id), action: 'approve', after: { status: 'approved', signed_name: out.approval && out.approval.signed_name } });
  res.json(out);
}));

router.get('/requests/:id/preview', requireCap('outsourcing.view'), asyncHandler(async (req, res) => {
  const row = await ocPg.getRequestById(req.params.id, req.user);
  if (!row) return res.status(404).send('Request not found');
  const approval = (row.approvals || []).find((a) => a.decision === 'approved') || null;
  const isDraft = !['approved', 'sent', 'acknowledged', 'in_progress', 'completed', 'closed'].includes(String(row.status || '').toLowerCase());
  const html = outsourcingPdf.buildHtml(row, row.lines || [], approval, isDraft);
  allowSameOriginFraming(res);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

router.get('/requests/:id/pdf', requireCap('outsourcing.view'), asyncHandler(async (req, res) => {
  const row = await ocPg.getRequestById(req.params.id, req.user);
  if (!row) return res.status(404).json({ error: 'Request not found' });
  const approval = (row.approvals || []).find((a) => a.decision === 'approved') || null;
  const isDraft = !['approved', 'sent', 'acknowledged', 'in_progress', 'completed', 'closed'].includes(String(row.status || '').toLowerCase());
  const safeFilename = `${(row.ref_no || `REQ-${row.id}`).replace(/[^a-zA-Z0-9_-]/g, '_')}.pdf`;
  const doc = (row.documents && row.documents[0]) || null;
  if (!isDraft && doc && doc.file_path && fs.existsSync(doc.file_path)) {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
    const stream = fs.createReadStream(doc.file_path);
    stream.on('error', () => {
      if (!res.headersSent) res.status(404).json({ error: 'Unable to read document from storage' });
      else res.end();
    });
    return stream.pipe(res);
  }
  const buf = await outsourcingPdf.generatePdf(row, row.lines || [], approval, isDraft);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
  res.setHeader('Content-Length', buf.length);
  res.end(buf);
}));

router.post('/requests/:id/send', requireCap('outsourcing.send'), asyncHandler(async (req, res) => {
  const out = await ocPg.sendRequest(req.user, req.params.id, req.body || {});
  if (!out) return res.status(404).json({ error: 'Request not found' });
  await audit.recordAsync({ userId: req.user.id, entity: 'outsourcing_email', entityId: out.outbox && out.outbox.id, action: 'send', after: { to: out.outbox && out.outbox.to_emails, status: out.outbox && out.outbox.status } });
  res.json(out);
}));

router.get('/requests/:id/emails', requireCap('outsourcing.send', 'outsourcing.view'), asyncHandler(async (req, res) => {
  res.json({ emails: await ocPg.listRequestEmails(req.params.id) });
}));

router.post('/requests/:id/progress', requireCap('outsourcing.record_progress'), asyncHandler(async (req, res) => {
  const st = clean(req.body && req.body.status) || 'in_progress';
  if (!['acknowledged', 'in_progress', 'completed'].includes(st)) {
    return res.status(400).json({ error: "Invalid progress status. Must be 'acknowledged', 'in_progress', or 'completed'." });
  }
  const row = await ocPg.transitionRequest(req.user, req.params.id, st.toUpperCase(), (req.body && (req.body.notes || req.body.note)) || null);
  if (!row) return res.status(404).json({ error: 'Request not found' });
  await audit.recordAsync({ userId: req.user.id, entity: 'outsourcing_request', entityId: Number(req.params.id), action: 'progress', after: { status: st } });
  res.json({ ok: true, status: st, request: row });
}));

router.post('/requests/:id/verify-completion', requireCap('outsourcing.verify_completion'), asyncHandler(async (req, res) => {
  const notes = validation.sanitizeOneLine(req.body && (req.body.verification_note || req.body.note)) || 'Work completed and verified by Mechanical Engineer';
  const row = await ocPg.transitionRequest(req.user, req.params.id, 'COMPLETED', notes);
  if (!row) return res.status(404).json({ error: 'Request not found' });
  await audit.recordAsync({ userId: req.user.id, entity: 'outsourcing_request', entityId: Number(req.params.id), action: 'verify_completion', after: { status: 'completed', notes } });
  res.json({ ok: true, status: 'completed', notes, request: row });
}));

router.post('/requests/:id/post-cost', requireCap('outsourcing.cost.post'), asyncHandler(async (req, res) => {
  const out = await ocPg.postCost(req.user, req.params.id, req.body || {});
  if (!out) return res.status(404).json({ error: 'Request not found' });
  await audit.recordAsync({ userId: req.user.id, entity: 'outsourcing_request', entityId: Number(req.params.id), action: 'post_cost', after: { invoice_no: out.invoice_no, amount: out.amount, cost_type: out.cost_type } });
  res.json(out);
}));

router.post('/requests/:id/cancel', requireCap('outsourcing.cancel'), asyncHandler(async (req, res) => {
  const out = await ocPg.cancelRequest(req.user, req.params.id, req.body || {});
  if (!out) return res.status(404).json({ error: 'Request not found' });
  await audit.recordAsync({ userId: req.user.id, entity: 'outsourcing_request', entityId: Number(req.params.id), action: 'cancel', after: { status: 'cancelled', reason: out.reason } });
  res.json(out);
}));

router.get('/requests/:id/events', requireCap('outsourcing.view'), asyncHandler(async (req, res) => {
  res.json({ events: await ocPg.listRequestEvents(req.params.id) });
}));

module.exports = router;
