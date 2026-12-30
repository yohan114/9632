'use strict';

/**
 * ===========================================================================
 * Fabrication Section & Costing Router (PostgreSQL 16+)
 *
 * REST Endpoints:
 * - Categories: Listing, creation, updates, and deactivation for General Works.
 * - Drawings: Secure upload and download/streaming with capability protection.
 * - Settings: Overhead rate and fabrication feature toggle.
 * - Costing Sheet: Draft -> Submit -> Approve / Reject lifecycle with Segregation of Duties.
 * - Adjustments: Manual non-stock and outsourced work line tracking.
 * - Summaries: KPI metrics and card listing for Fabrication Officers and Managers.
 * ===========================================================================
 */

const express = require('express');
const path = require('path');
const fs = require('fs');
const { workshopDb } = require('../db/runtime');
const authRepo = require('../db/repos/authRepo');
const b2Pg = require('../db/repos/batchB2Postgres');
const CanonicalCostingService = require('../services/costing/CanonicalCostingService');
const { requireCap } = require('../lib/auth');
const { isAdmin } = require('../lib/access_async');
const config = require('../config');
const { asyncHandler, toInt } = require('../lib/http');

const router = express.Router();

function parseDrawingUpload(body) {
  let buffer = null;
  let mimeType = String(body.mimeType || body.mime_type || '').trim().toLowerCase();
  let originalFilename = String(body.filename || body.originalFilename || body.original_filename || '').trim();
  const drawingRef = String(body.drawing_ref || body.drawingRef || '').trim();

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

  return { buffer, mimeType, originalFilename, drawingRef };
}

// ---------------------------------------------------------------------------
// 1. Categories Management
// ---------------------------------------------------------------------------

router.get('/categories', asyncHandler(async (req, res) => {
  res.json(await b2Pg.listFabricationCategories(req.user));
}));

router.post('/categories', requireCap('fabrication.settings'), asyncHandler(async (req, res) => {
  const label = String(req.body.label || '').trim();
  if (!label) return res.status(400).json({ error: 'Category label is required.' });

  const rawKey = String(req.body.key || label).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const key = rawKey || 'cat_' + Date.now();
  const description = req.body.description ? String(req.body.description).trim() : null;
  const order = toInt(req.body.display_order, 50);

  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const existing = await ws.get(`SELECT id FROM ${s}.fabrication_categories WHERE key = ?`, [key]);
  if (existing) return res.status(409).json({ error: `Category with key '${key}' already exists.` });
  const ins = await ws.run(
    `INSERT INTO ${s}.fabrication_categories (key, label, description, display_order, is_active) VALUES (?, ?, ?, ?, TRUE)`,
    [key, label, description, order],
    { returning: 'id' }
  );
  const id = Number(ins.lastInsertRowid);
  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'fabrication_category',
    entityId: id,
    action: 'create',
    after: { key, label, description, order },
  }).catch(() => {});
  res.status(201).json(await ws.get(`SELECT * FROM ${s}.fabrication_categories WHERE id = ?`, [id]));
}));

router.put('/categories/:id', requireCap('fabrication.settings'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const cat = await ws.get(`SELECT * FROM ${s}.fabrication_categories WHERE id = ?`, [id]);
  if (!cat) return res.status(404).json({ error: 'Category not found' });
  const label = req.body.label != null ? String(req.body.label).trim() : cat.label;
  const description = req.body.description != null ? String(req.body.description).trim() : cat.description;
  const order = req.body.display_order != null ? toInt(req.body.display_order) : cat.display_order;
  const isActive = req.body.is_active != null ? Boolean(req.body.is_active) : Boolean(cat.is_active);
  await ws.run(
    `UPDATE ${s}.fabrication_categories SET label = ?, description = ?, display_order = ?, is_active = ? WHERE id = ?`,
    [label, description, order, isActive, id]
  );
  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'fabrication_category',
    entityId: id,
    action: 'update',
    before: cat,
    after: { label, description, display_order: order, is_active: isActive },
  }).catch(() => {});
  res.json(await ws.get(`SELECT * FROM ${s}.fabrication_categories WHERE id = ?`, [id]));
}));

router.delete('/categories/:id', requireCap('fabrication.settings'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const cat = await ws.get(`SELECT * FROM ${s}.fabrication_categories WHERE id = ?`, [id]);
  if (!cat) return res.status(404).json({ error: 'Category not found' });
  await ws.run(`UPDATE ${s}.fabrication_categories SET is_active = FALSE WHERE id = ?`, [id]);
  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'fabrication_category',
    entityId: id,
    action: 'deactivate',
  }).catch(() => {});
  res.json({ ok: true, message: `Category '${cat.label}' deactivated.` });
}));

// ---------------------------------------------------------------------------
// 2. Drawings Upload & Streaming
// ---------------------------------------------------------------------------

// No .svg: an SVG can carry script, and a drawing is served from this site's own origin.
const ALLOWED_DRAWING_EXTS = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.dwg', '.dxf', '.step', '.stp']);

router.post('/drawings', requireCap('fabrication.drawings', 'fabrication.edit', 'jobrequests.create_fabrication'), asyncHandler((req, res) => {
  const { buffer, originalFilename, drawingRef } = parseDrawingUpload(req.body);
  if (!buffer || !buffer.length) {
    return res.status(400).json({ error: 'No drawing file data provided.' });
  }

  const ext = path.extname(originalFilename || '').toLowerCase();
  if (!ALLOWED_DRAWING_EXTS.has(ext)) {
    return res.status(400).json({
      error: `Unsupported drawing file type '${ext}'. Allowed types: ${Array.from(ALLOWED_DRAWING_EXTS).join(', ')}`,
    });
  }

  if (buffer.length > 25 * 1024 * 1024) {
    return res.status(400).json({ error: 'Drawing file exceeds maximum limit of 25 MB.' });
  }

  const drawingsDir = path.join(config.uploadDir, 'drawings');
  if (!fs.existsSync(drawingsDir)) {
    fs.mkdirSync(drawingsDir, { recursive: true });
  }

  const safeBasename = path.basename(originalFilename, ext).replace(/[^a-z0-9_-]/gi, '_');
  const storedFilename = `dwg_${Date.now()}_${safeBasename}${ext}`;
  const targetPath = path.join(drawingsDir, storedFilename);

  fs.writeFileSync(targetPath, buffer);

  const drawingPath = `/uploads/drawings/${storedFilename}`;
  res.status(201).json({
    ok: true,
    drawing_ref: drawingRef || originalFilename,
    drawing_path: drawingPath,
    drawing_filename: originalFilename || storedFilename,
    file_size: buffer.length,
  });
}));

router.get('/drawings/:filename', requireCap('fabrication.drawings', 'fabrication.view'), asyncHandler((req, res) => {
  const filename = path.basename(req.params.filename);
  const filePath = path.join(config.uploadDir, 'drawings', filename);

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Drawing file not found.' });
  }

  res.setHeader('Content-Security-Policy', 'sandbox');
  res.attachment(filename);
  res.sendFile(filePath, (err) => {
    if (err && !res.headersSent) {
      res.status(err.statusCode || 404).json({ error: 'Drawing file not found.' });
    }
  });
}));

// ---------------------------------------------------------------------------
// 3. Settings
// ---------------------------------------------------------------------------

router.get('/settings', requireCap('fabrication.view', 'fabrication.settings'), asyncHandler(async (_req, res) => {
  res.json(await b2Pg.getFabricationSettings());
}));

router.post('/settings', requireCap('fabrication.settings'), asyncHandler(async (req, res) => {
  res.json(await b2Pg.saveFabricationSettings(req.body || {}));
}));

// ---------------------------------------------------------------------------
// 4. Fabrication Costing Sheet Lifecycle
// ---------------------------------------------------------------------------

router.get('/costing/:jobId', requireCap('fabrication.cost.view', 'fabrication.cost.edit', 'fabrication.view'), asyncHandler(async (req, res) => {
  const jobId = toInt(req.params.jobId);
  const out = await b2Pg.getFabricationCosting(req.user, jobId);
  if (!out) return res.status(404).json({ error: 'Fabrication job not found' });
  res.json(out);
}));

router.post('/costing/:jobId/save', requireCap('fabrication.cost.edit'), asyncHandler(async (req, res) => {
  const jobId = toInt(req.params.jobId);
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const job = await ws.get(`SELECT id, job_no, type FROM ${s}.job_cards WHERE id = ?`, [jobId]);
  if (!job) return res.status(404).json({ error: 'Job card not found' });
  const sheet = await ws.get(`SELECT * FROM ${s}.fabrication_costing_sheets WHERE job_id = ?`, [jobId]);
  if (sheet && sheet.status === 'approved') return res.status(400).json({ error: 'Cannot edit an already approved costing sheet.' });
  const estMaterials = Math.max(0, Number(req.body.estimated_materials || 0));
  const estLabour = Math.max(0, Number(req.body.estimated_labour || 0));
  const estTotal = req.body.estimated_total != null ? Math.max(0, Number(req.body.estimated_total)) : (estMaterials + estLabour);
  const outsideQuote = Math.max(0, Number(req.body.outside_quotation || 0));
  const overheadPct = Math.max(0, Number(req.body.overhead_percentage != null ? req.body.overhead_percentage : 0));
  const notes = req.body.notes != null ? String(req.body.notes).trim() : (sheet ? sheet.notes : null);
  const nowIso = new Date().toISOString();
  let sheetId;
  if (sheet) {
    await ws.run(
      `UPDATE ${s}.fabrication_costing_sheets
          SET estimated_materials = ?, estimated_labour = ?, estimated_total = ?,
              outside_quotation = ?, overhead_percentage = ?, notes = ?,
              prepared_by = ?, prepared_at = ?, updated_at = NOW(),
              status = CASE WHEN status = 'rejected' THEN 'draft' ELSE status END
        WHERE id = ?`,
      [estMaterials, estLabour, estTotal, outsideQuote, overheadPct, notes, req.user.id, nowIso, sheet.id]
    );
    sheetId = Number(sheet.id);
  } else {
    const ins = await ws.run(
      `INSERT INTO ${s}.fabrication_costing_sheets (job_id, status, estimated_materials, estimated_labour, estimated_total,
                                                    outside_quotation, overhead_percentage, notes, prepared_by, prepared_at)
       VALUES (?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [jobId, estMaterials, estLabour, estTotal, outsideQuote, overheadPct, notes, req.user.id, nowIso],
      { returning: 'id' }
    );
    sheetId = Number(ins.lastInsertRowid);
  }
  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'fabrication_costing_sheet',
    entityId: sheetId,
    action: 'save',
    after: { job_id: jobId, estimated_total: estTotal },
  }).catch(() => {});
  res.json({ ok: true, sheet: await ws.get(`SELECT * FROM ${s}.fabrication_costing_sheets WHERE id = ?`, [sheetId]) });
}));

router.post('/costing/:jobId/submit', requireCap('fabrication.cost.edit'), asyncHandler(async (req, res) => {
  const jobId = toInt(req.params.jobId);
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const sheet = await ws.get(`SELECT * FROM ${s}.fabrication_costing_sheets WHERE job_id = ?`, [jobId]);
  if (!sheet) return res.status(400).json({ error: 'Please save a draft of the costing sheet before submitting.' });
  if (sheet.status === 'approved') return res.status(400).json({ error: 'Costing sheet is already approved.' });
  await ws.run(
    `UPDATE ${s}.fabrication_costing_sheets SET status = 'submitted', submitted_at = ?, prepared_by = ?, updated_at = NOW() WHERE id = ?`,
    [new Date().toISOString(), req.user.id, sheet.id]
  );
  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'fabrication_costing_sheet',
    entityId: sheet.id,
    action: 'submit',
    after: { status: 'submitted' },
  }).catch(() => {});
  res.json({
    ok: true,
    message: 'Costing sheet submitted for approval.',
    sheet: await ws.get(`SELECT * FROM ${s}.fabrication_costing_sheets WHERE id = ?`, [sheet.id]),
  });
}));

router.post('/costing/:jobId/approve', requireCap('fabrication.cost.approve'), asyncHandler(async (req, res) => {
  const jobId = toInt(req.params.jobId);
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const sheet = await ws.get(`SELECT * FROM ${s}.fabrication_costing_sheets WHERE job_id = ?`, [jobId]);
  if (!sheet) return res.status(400).json({ error: 'Costing sheet does not exist.' });
  if (sheet.status === 'approved') return res.status(409).json({ error: 'Costing sheet is already approved.' });
  if (sheet.prepared_by && Number(sheet.prepared_by) === Number(req.user.id) && !isAdmin(req.user)) {
    return res.status(403).json({ error: 'Segregation of Duties violation: The person who prepared the costing sheet cannot approve it.' });
  }
  await ws.run(
    `UPDATE ${s}.fabrication_costing_sheets
        SET status = 'approved', approved_by = ?, approved_at = NOW(),
            rejected_by = NULL, rejected_at = NULL, rejection_reason = NULL, updated_at = NOW()
      WHERE id = ?`,
    [req.user.id, sheet.id]
  );
  await CanonicalCostingService.syncJobCost(ws, s, jobId);
  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'fabrication_costing_sheet',
    entityId: sheet.id,
    action: 'approve',
    after: { status: 'approved', approved_by: req.user.id },
  }).catch(() => {});
  res.json({
    ok: true,
    message: 'Fabrication Costing Sheet approved successfully.',
    sheet: await ws.get(`SELECT * FROM ${s}.fabrication_costing_sheets WHERE id = ?`, [sheet.id]),
    job: await ws.get(`SELECT id, job_no, total_cost, other_cost FROM ${s}.job_cards WHERE id = ?`, [jobId]),
  });
}));

router.post('/costing/:jobId/reject', requireCap('fabrication.cost.approve'), asyncHandler(async (req, res) => {
  const jobId = toInt(req.params.jobId);
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const sheet = await ws.get(`SELECT * FROM ${s}.fabrication_costing_sheets WHERE job_id = ?`, [jobId]);
  if (!sheet) return res.status(400).json({ error: 'Costing sheet does not exist.' });
  if (sheet.status === 'approved') return res.status(400).json({ error: 'Approved costing sheet cannot be rejected.' });
  const reason = String(req.body.reason || req.body.rejection_reason || '').trim();
  if (!reason) return res.status(400).json({ error: 'A rejection reason is mandatory.' });
  await ws.run(
    `UPDATE ${s}.fabrication_costing_sheets
        SET status = 'rejected', rejected_by = ?, rejected_at = ?, rejection_reason = ?, updated_at = NOW()
      WHERE id = ?`,
    [req.user.id, new Date().toISOString(), reason, sheet.id]
  );
  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'fabrication_costing_sheet',
    entityId: sheet.id,
    action: 'reject',
    reason,
  }).catch(() => {});
  res.json({
    ok: true,
    message: 'Costing sheet rejected.',
    sheet: await ws.get(`SELECT * FROM ${s}.fabrication_costing_sheets WHERE id = ?`, [sheet.id]),
  });
}));

// ---------------------------------------------------------------------------
// 5. Costing Adjustments (Non-stock purchases & outsourced work)
// ---------------------------------------------------------------------------

router.post('/costing/:jobId/adjustments', requireCap('fabrication.cost.edit'), asyncHandler(async (req, res) => {
  const jobId = toInt(req.params.jobId);
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  let sheet = await ws.get(`SELECT * FROM ${s}.fabrication_costing_sheets WHERE job_id = ?`, [jobId]);
  if (!sheet) {
    const ins = await ws.run(
      `INSERT INTO ${s}.fabrication_costing_sheets (job_id, status, prepared_by, prepared_at) VALUES (?, 'draft', ?, ?)`,
      [jobId, req.user.id, new Date().toISOString()],
      { returning: 'id' }
    );
    sheet = await ws.get(`SELECT * FROM ${s}.fabrication_costing_sheets WHERE id = ?`, [Number(ins.lastInsertRowid)]);
  }
  if (sheet.status === 'approved') return res.status(400).json({ error: 'Cannot add adjustments to an approved costing sheet.' });
  const kind = String(req.body.kind || 'non_stock_purchase').trim();
  if (!['non_stock_purchase', 'outsourced_work', 'other'].includes(kind)) {
    return res.status(400).json({ error: 'kind must be non_stock_purchase, outsourced_work, or other' });
  }
  const description = String(req.body.description || '').trim();
  if (!description) return res.status(400).json({ error: 'Description is required.' });
  const amount = Number(req.body.amount || 0);
  if (isNaN(amount) || amount <= 0) return res.status(400).json({ error: 'Amount must be greater than zero.' });
  const reason = String(req.body.reason || '').trim();
  if (!reason) return res.status(400).json({ error: 'Reason for adjustment is required.' });
  const supplier = req.body.supplier_or_contractor ? String(req.body.supplier_or_contractor).trim() : null;
  const invoiceRef = req.body.invoice_ref ? String(req.body.invoice_ref).trim() : null;
  const ins = await ws.run(
    `INSERT INTO ${s}.fabrication_costing_adjustments (sheet_id, job_id, kind, description, amount, reason, supplier_or_contractor, invoice_ref, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [sheet.id, jobId, kind, description, amount, reason, supplier, invoiceRef, req.user.id],
    { returning: 'id' }
  );
  const adjId = Number(ins.lastInsertRowid);
  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'fabrication_costing_adjustment',
    entityId: adjId,
    action: 'create',
    after: { job_id: jobId, kind, description, amount, reason },
  }).catch(() => {});
  res.status(201).json(await ws.get(`SELECT * FROM ${s}.fabrication_costing_adjustments WHERE id = ?`, [adjId]));
}));

router.delete('/costing/adjustments/:adjustmentId', requireCap('fabrication.cost.edit'), asyncHandler(async (req, res) => {
  const adjId = toInt(req.params.adjustmentId);
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const adj = await ws.get(
    `SELECT a.*, sh.status FROM ${s}.fabrication_costing_adjustments a JOIN ${s}.fabrication_costing_sheets sh ON sh.id = a.sheet_id WHERE a.id = ?`,
    [adjId]
  );
  if (!adj) return res.status(404).json({ error: 'Adjustment line not found.' });
  if (adj.status === 'approved') return res.status(400).json({ error: 'Cannot delete adjustments from an approved costing sheet.' });
  await ws.run(`DELETE FROM ${s}.fabrication_costing_adjustments WHERE id = ?`, [adjId]);
  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'fabrication_costing_adjustment',
    entityId: adjId,
    action: 'delete',
  }).catch(() => {});
  res.json({ ok: true, message: 'Adjustment line deleted.' });
}));

// ---------------------------------------------------------------------------
// 6. Fabrication Summary & Job Cards List
// ---------------------------------------------------------------------------

router.get('/summary', requireCap('fabrication.view'), asyncHandler(async (req, res) => {
  res.json(await b2Pg.getFabricationSummary(req.user));
}));

module.exports = router;
