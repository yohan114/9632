'use strict';

// Buying what the workshop asked for (PostgreSQL 16+).

const express = require('express');
const purchasingPg = require('../db/repos/purchasingPostgres');
const { workshopDb } = require('../db/runtime');
const { requireAuth, requireCap } = require('../lib/auth');
const { asyncHandler, toInt } = require('../lib/http');
const { scopedIdempotencyGuard } = require('../lib/idempotency');
const emitter = require('../lib/emitter');
const flow = require('../lib/purchasing_flow');
const scope = require('../lib/scope');
const { sendXlsx } = require('../lib/export');

const router = express.Router();
router.use(scopedIdempotencyGuard('purchasing'));

router.param('id', (req, res, next, id) => {
  return Promise.resolve()
    .then(async () => {
      const ws = await workshopDb(req.user);
      const l = await ws.get(`SELECT mrn_id FROM ${ws.schema}.mrn_lines WHERE id = ?`, [Number(id) || 0]);
      if (!l || !l.mrn_id) return next();
      const no = await scope.mrnRefusalAsync(req.user, l.mrn_id);
      return no ? res.status(no.status || 403).json(no) : next();
    })
    .catch(next);
});

router.get('/flow/monitor', requireAuth, asyncHandler(async (req, res) => {
  res.json(await purchasingPg.monitor(req.user));
}));

router.get('/queue', requireAuth, asyncHandler(async (req, res) => {
  res.json(await purchasingPg.lines(req.user, req.query));
}));

router.get('/counts', requireAuth, asyncHandler(async (req, res) => {
  const m = await purchasingPg.monitor(req.user);
  const mine = flow.channelsFor(req.user);
  const to_buy = !mine.length ? 0
    : (mine.length === flow.CHANNELS.length ? m.pipeline.to_buy_total
      : (mine.includes('head_office') ? m.pipeline.to_buy_ho : m.pipeline.to_buy_local));

  res.json({
    to_buy,
    to_buy_ho: m.pipeline.to_buy_ho,
    to_buy_local: m.pipeline.to_buy_local,
    urgent: m.urgency.urgent_total,
    p1_critical: m.urgency.p1_critical,
    p2_urgent: m.urgency.p2_urgent,
    p3_routine: m.urgency.p3_routine,
    p4_low: m.urgency.p4_low,
    unassigned: m.pipeline.unassigned,
    ordered: m.pipeline.ordered,
    bought: m.pipeline.bought_total,
    unpriced: m.watch.unpriced,
  });
}));

router.post('/seen', requireAuth, asyncHandler(async (req, res) => {
  res.json(await purchasingPg.markSeen(req.user));
}));

const editsLine = require('../lib/permissions').requireModule('purchasing', 'edit');

router.post('/lines/:id/source', requireAuth, editsLine, asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const out = await purchasingPg.setLineSource(req.user, id, req.body);
  emitter.emit('data_changed', { what: 'purchasing' });
  res.json(out);
}));

router.post('/lines/:id/priority', requireAuth, requireCap('purchasing.priority_edit'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const out = await purchasingPg.setLinePriority(req.user, id, req.body);
  emitter.emit('data_changed', { what: 'purchasing' });
  res.json(out);
}));

router.get('/lines/:id/priority-history', requireAuth, requireCap('purchasing.view', 'purchasing.priority_edit', 'stores.view', 'jobs.view'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  res.json({ rows: await purchasingPg.priorityHistory(req.user, id) });
}));

router.post('/lines/:id/delivery-location', requireAuth, requireCap('purchasing.priority_edit', 'purchasing.head_office', 'purchasing.local', 'purchasing.all_channels', 'stores.mrn.edit', 'stores.mrn.approve'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const out = await purchasingPg.setLineDeliveryLocation(req.user, id, req.body);
  emitter.emit('data_changed', { what: 'purchasing' });
  res.json(out);
}));

router.post('/lines/:id/purchase', requireAuth, editsLine, asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const out = await purchasingPg.markLinePurchased(req.user, id, req.body);
  emitter.emit('data_changed', { what: 'purchasing' });
  res.json(out);
}));

router.delete('/lines/:id/purchase', requireAuth, editsLine, asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const out = await purchasingPg.clearLinePurchase(req.user, id);
  emitter.emit('data_changed', { what: 'purchasing' });
  res.json(out);
}));

router.get('/lines/:id', requireAuth, asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const line = await purchasingPg.getLine(req.user, id);
  if (!line) return res.status(404).json({ error: 'Item not found' });
  line.invoices = [];
  line.priority_history = await purchasingPg.priorityHistory(req.user, id);
  line.receipts = [];
  line.price_check = null;
  res.json(line);
}));

router.get('/export.xlsx', requireAuth, asyncHandler(async (req, res) => {
  const result = await purchasingPg.lines(req.user, { ...req.query, limit: 5000 });
  const rows = result.rows.map((r) => ({
    priority: flow.PRIORITY_LABELS[r.buying_priority] || 'P3 Routine',
    priority_note: r.priority_note || '',
    priority_updated_by: r.priority_updated_by || '',
    mrn_no: r.mrn_no || '',
    asset: r.asset_code || r.asset_reg || '',
    item: r.description || '',
    qty: r.qty,
    unit: r.unit || '',
    channel: flow.CHANNEL_LABEL[r.purchase_source] || (r.purchase_source ? r.purchase_source : 'Unassigned'),
    req_date: r.req_date ? String(r.req_date).slice(0, 10) : '',
    required_date: r.required_date ? String(r.required_date).slice(0, 10) : '',
    supplier: r.supplier || '',
    invoice_no: r.invoice_no || '',
    purchase_amount: r.purchase_amount != null ? r.purchase_amount : '',
    purchased_at: r.purchased_at ? String(r.purchased_at).slice(0, 10) : '',
    purchased_by: r.purchased_by || '',
  }));

  await sendXlsx(res, `procurement-${req.query.tab || 'queue'}.xlsx`, [{
    name: 'Procurement Backlog',
    columns: [
      { header: 'Priority', key: 'priority', width: 14 },
      { header: 'Priority Note', key: 'priority_note', width: 28 },
      { header: 'MRN No', key: 'mrn_no', width: 14 },
      { header: 'Vehicle', key: 'asset', width: 14 },
      { header: 'Item Description', key: 'item', width: 36 },
      { header: 'Qty', key: 'qty', width: 8 },
      { header: 'Unit', key: 'unit', width: 8 },
      { header: 'Channel', key: 'channel', width: 16 },
      { header: 'Required Date', key: 'required_date', width: 14 },
      { header: 'Req Date', key: 'req_date', width: 12 },
      { header: 'Supplier', key: 'supplier', width: 20 },
      { header: 'Invoice No', key: 'invoice_no', width: 14 },
      { header: 'Amount', key: 'purchase_amount', width: 12 },
      { header: 'Bought Date', key: 'purchased_at', width: 12 },
      { header: 'Bought By', key: 'purchased_by', width: 14 },
    ],
    rows,
  }]);
}));

module.exports = router;
