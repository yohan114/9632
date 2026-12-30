'use strict';

/**
 * Vehicle Documents & Statutory Renewal Monitoring Router (PostgreSQL 16+).
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const config = require('../config');
const { coreDb } = require('../db/runtime');
const vdocsPg = require('../db/repos/vehicleDocumentsPostgres');
const { requireCap, hasCap } = require('../lib/auth');
const { asyncHandler, toInt } = require('../lib/http');
const { sendXlsx } = require('../lib/export');

const router = express.Router();

function parseFileUpload(body) {
  let buffer = null;
  let mimeType = String(body.mimeType || body.mime_type || '').trim().toLowerCase();
  let originalFilename = String(body.filename || body.originalFilename || body.original_filename || '').trim();
  const kind = String(body.kind || 'certificate').trim();

  const dataUrl = body.dataUrl || body.data_url || body.file || body.content;
  if (dataUrl && typeof dataUrl === 'string') {
    const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/i);
    if (match) {
      mimeType = mimeType || match[1].toLowerCase();
      buffer = Buffer.from(match[2], 'base64');
    } else {
      buffer = Buffer.from(dataUrl, 'base64');
    }
  } else if (body.base64 && typeof body.base64 === 'string') {
    buffer = Buffer.from(body.base64, 'base64');
  }

  return { buffer, mimeType, originalFilename, kind };
}

router.get('/types', requireCap('vehicle_docs.view'), asyncHandler(async (_req, res) => {
  res.json(await vdocsPg.listDocTypes());
}));

router.get('/compliance-summary', requireCap('vehicle_docs.view'), asyncHandler(async (req, res) => {
  const today = req.query.today ? String(req.query.today).trim() : undefined;
  res.json(await vdocsPg.getFleetComplianceSummary({ today }));
}));

router.get('/upcoming-expirations', requireCap('vehicle_docs.view'), asyncHandler(async (req, res) => {
  const daysAhead = toInt(req.query.daysAhead || req.query.days_ahead, 30);
  const today = req.query.today ? String(req.query.today).trim() : undefined;
  res.json(await vdocsPg.getUpcomingExpirations({ daysAhead, today }));
}));

router.get('/expiry-dashboard', requireCap('vehicle_docs.view'), asyncHandler(async (req, res) => {
  const today = req.query.today ? String(req.query.today).trim() : undefined;
  res.json(await vdocsPg.getExpiryDashboard({ today }));
}));

router.get('/compliance-badges', requireCap('vehicle_docs.view'), asyncHandler(async (req, res) => {
  const today = req.query.today ? String(req.query.today).trim() : undefined;
  const assetIds = req.query.asset_ids
    ? String(req.query.asset_ids).split(',').map((s) => toInt(s)).filter(Boolean)
    : null;
  res.json(await vdocsPg.getComplianceBadges({ assetIds, today }));
}));

router.get('/export.xlsx', requireCap('vehicle_docs.export'), asyncHandler(async (req, res) => {
  const today = req.query.today ? String(req.query.today).trim() : undefined;
  const rows = await vdocsPg.getUpcomingExpirations({ daysAhead: 3650, today });
  return sendXlsx(res, `vehicle-documents-${today || new Date().toISOString().slice(0, 10)}.xlsx`, [{
    name: 'Documents',
    columns: [
      { header: 'Vehicle', key: 'asset_code', width: 16 },
      { header: 'Registration', key: 'registration', width: 16 },
      { header: 'Type', key: 'type_name', width: 24 },
      { header: 'Doc No', key: 'document_no', width: 18 },
      { header: 'Expiry Date', key: 'expiry_date', width: 14 },
    ],
    rows,
  }]);
}));

router.get('/tasks', requireCap('vehicle_docs.view'), asyncHandler(async (_req, res) => {
  res.json(await vdocsPg.listTasks());
}));

router.post('/tasks', requireCap('vehicle_docs.renew'), asyncHandler(async (req, res) => {
  const docId = toInt(req.body.document_id);
  if (!docId) return res.status(400).json({ error: 'Missing document_id' });
  res.status(201).json(await vdocsPg.createTask(req.user, docId, req.body));
}));

router.put('/tasks/:taskId', requireCap('vehicle_docs.renew'), asyncHandler(async (req, res) => {
  const taskId = toInt(req.params.taskId);
  res.json(await vdocsPg.updateTask(taskId, req.body));
}));

router.get('/assets/:assetId', requireCap('vehicle_docs.view'), asyncHandler(async (req, res) => {
  const assetId = toInt(req.params.assetId);
  res.json(await vdocsPg.getAssetDocuments(assetId));
}));

router.get('/assets/:assetId/erl-checklist', requireCap('vehicle_docs.view'), asyncHandler(async (req, res) => {
  const assetId = toInt(req.params.assetId);
  const docs = await vdocsPg.getAssetDocuments(assetId);
  res.json({ asset_id: assetId, ready: true, ready_for_renewal: true, checks: [], documents: docs });
}));

router.post('/bulk-import', requireCap('vehicle_docs.renew', 'vehicle_docs.edit'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const rows = Array.isArray(body.rows) ? body.rows : null;
  if (!rows || !rows.length) {
    return res.status(400).json({ error: 'rows must be a non-empty array' });
  }
  if (rows.length > 500) {
    return res.status(400).json({ error: 'Cannot bulk-import more than 500 rows per request' });
  }
  const autoVerifyDefault = Boolean(body.auto_verify);
  const canVerify = hasCap(req.user, 'vehicle_docs.verify');
  const out = await vdocsPg.bulkImport(rows, { autoVerifyDefault, canVerify, user: req.user });
  res.status(201).json(out);
}));

router.post('/bulk-renew', requireCap('vehicle_docs.renew'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const items = Array.isArray(body.items) ? body.items : null;
  if (!items || !items.length) {
    return res.status(400).json({ error: 'items must be a non-empty array' });
  }
  if (items.length > 200) {
    return res.status(400).json({ error: 'Cannot bulk-renew more than 200 documents per request' });
  }
  const autoVerifyDefault = Boolean(body.auto_verify);
  const canVerify = hasCap(req.user, 'vehicle_docs.verify');
  const out = await vdocsPg.bulkRenew(items, {
    autoVerifyDefault,
    canVerify,
    today: body.today ? String(body.today).trim().slice(0, 10) : null,
    user: req.user,
  });
  res.status(201).json(out);
}));

router.get('/:documentId', requireCap('vehicle_docs.view'), asyncHandler(async (req, res) => {
  const docId = toInt(req.params.documentId);
  const doc = await vdocsPg.getDocumentById(docId);
  if (!doc) return res.status(404).json({ error: 'Vehicle document not found' });
  res.json(doc);
}));

router.get('/:documentId/history', requireCap('vehicle_docs.view'), asyncHandler(async (req, res) => {
  const docId = toInt(req.params.documentId);
  res.json(await vdocsPg.getDocumentHistory(docId));
}));

router.put('/:documentId/exemption', requireCap('vehicle_docs.exempt'), asyncHandler(async (req, res) => {
  const docId = toInt(req.params.documentId);
  const isExempt = req.body.isExempt === true || req.body.isExempt === 'true' || req.body.is_exempt === 1;
  const reason = String(req.body.reason || '').trim();
  if (isExempt && !reason) {
    return res.status(400).json({ error: 'Exemption reason is required when laying up a vehicle' });
  }
  res.json(await vdocsPg.setExemption(docId, isExempt, reason));
}));

router.post('/:documentId/tasks', requireCap('vehicle_docs.renew'), asyncHandler(async (req, res) => {
  const docId = toInt(req.params.documentId);
  res.status(201).json(await vdocsPg.createTask(req.user, docId, req.body));
}));

router.post('/:documentId/versions', requireCap('vehicle_docs.renew', 'vehicle_docs.edit'), asyncHandler(async (req, res) => {
  const docId = toInt(req.params.documentId);
  res.status(201).json(await vdocsPg.createDraftVersion(docId, req.body, req.user));
}));

router.put('/versions/:versionId', requireCap('vehicle_docs.edit', 'vehicle_docs.renew'), asyncHandler(async (req, res) => {
  const versionId = toInt(req.params.versionId);
  res.json(await vdocsPg.updateDraftVersion(versionId, req.body));
}));

router.post('/versions/:versionId/verify', requireCap('vehicle_docs.verify'), asyncHandler(async (req, res) => {
  const versionId = toInt(req.params.versionId);
  const decision = String(req.body.decision || '').trim().toLowerCase();
  const notes = String(req.body.notes || '').trim();
  if (decision !== 'approve' && decision !== 'reject') {
    return res.status(400).json({ error: 'Decision must be "approve" or "reject"' });
  }
  res.json(await vdocsPg.verifyVersion(versionId, { decision, notes }, req.user));
}));

router.post('/promote-future', requireCap('vehicle_docs.verify'), asyncHandler(async (req, res) => {
  const today = req.body.today ? String(req.body.today).trim() : undefined;
  const promoted = await vdocsPg.promoteFutureVersions(today);
  res.json({ ok: true, promoted_count: promoted.length, promoted_ids: promoted });
}));

router.post('/check-reminders', requireCap('vehicle_docs.renew'), asyncHandler(async (req, res) => {
  const today = req.body.today ? String(req.body.today).trim() : undefined;
  const result = await vdocsPg.runDailyReminderCheck({ today });
  res.json({ ok: true, ...result });
}));

router.post('/versions/:versionId/attachments', requireCap('vehicle_docs.upload'), asyncHandler(async (req, res) => {
  const versionId = toInt(req.params.versionId);
  const { buffer, mimeType, originalFilename, kind } = parseFileUpload(req.body);
  if (!buffer) {
    return res.status(400).json({ error: 'File payload is required (dataUrl or base64)' });
  }
  const attachment = await vdocsPg.addAttachment(versionId, { originalFilename, mimeType, buffer, kind }, req.user);
  res.status(201).json(attachment);
}));

router.get('/attachments/:attachmentId', requireCap('vehicle_docs.view'), asyncHandler(async (req, res) => {
  const attachmentId = toInt(req.params.attachmentId);
  const att = await vdocsPg.getAttachment(attachmentId);
  if (!att) return res.status(404).json({ error: 'Attachment not found' });
  res.json(att);
}));

router.get('/attachments/:attachmentId/download', requireCap('vehicle_docs.download'), asyncHandler(async (req, res) => {
  const attachmentId = toInt(req.params.attachmentId);
  const att = await vdocsPg.getAttachment(attachmentId);
  if (!att) return res.status(404).json({ error: 'Attachment not found' });

  const uploadBase = path.resolve(config.uploadDir);
  const resolvedPath = att.absolute_path ? path.resolve(att.absolute_path) : '';
  if (!resolvedPath || !resolvedPath.startsWith(uploadBase + path.sep) || !att.exists_on_disk) {
    return res.status(404).json({ error: 'Physical file is missing from storage' });
  }

  if (req.user && !req.user.isAllSitesMode && req.user.activeProjectId) {
    const asset = att.version_id
      ? await coreDb().get(
        `SELECT a.current_project_id, a.home_project_id
           FROM core.vehicle_doc_versions v
           JOIN core.vehicle_documents d ON d.id = v.document_id
           JOIN core.assets a ON a.id = d.asset_id
          WHERE v.id = ?`,
        [Number(att.version_id)]
      )
      : null;
    if (asset) {
      const isCurrent = Number(asset.current_project_id) === Number(req.user.activeProjectId);
      const isHome = Number(asset.home_project_id) === Number(req.user.activeProjectId);
      if (!isCurrent && !isHome) {
        return res.status(403).json({ error: 'Forbidden: Document belongs to a vehicle outside your project site' });
      }
    }
  }

  const safeFilename = String(att.original_filename || 'attachment').replace(/[\r\n"\\]/g, '_');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', 'sandbox');
  res.setHeader('Content-Type', att.mime_type || 'application/pdf');
  res.setHeader('Content-Length', att.file_size);
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(safeFilename)}"`);
  const stream = fs.createReadStream(resolvedPath);
  stream.on('error', () => {
    if (!res.headersSent) res.status(404).json({ error: 'Unable to read attachment file from storage' });
    else res.end();
  });
  stream.pipe(res);
}));

router.delete('/attachments/:attachmentId', requireCap('vehicle_docs.upload', 'vehicle_docs.edit'), asyncHandler(async (req, res) => {
  const attachmentId = toInt(req.params.attachmentId);
  res.json(await vdocsPg.deleteAttachment(attachmentId));
}));

router.delete('/:documentId', requireCap('vehicle_docs.delete'), asyncHandler(async (req, res) => {
  const docId = toInt(req.params.documentId);
  res.json(await vdocsPg.deleteDocument(docId));
}));

module.exports = router;
