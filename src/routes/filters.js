'use strict';

// Filter Price Book, Cross-References, Services & Service Plan (PostgreSQL 16+).

const express = require('express');
const filtersPg = require('../db/repos/filtersPostgres');
const { asyncHandler, toInt } = require('../lib/http');
const { requireCap, hasCap } = require('../lib/auth');
const { scopedIdempotencyGuard } = require('../lib/idempotency');
const permissions = require('../lib/permissions');
const { sendXlsx } = require('../lib/export');

const router = express.Router();
router.use(scopedIdempotencyGuard('filters'));

const MAX_ATTACHMENT = 15 * 1024 * 1024;
const PDF_MAGIC = Buffer.from('%PDF-');

// ---- reference lists ------------------------------------------------------
router.get('/reference', asyncHandler(async (req, res) => {
  res.json(await filtersPg.reference(req.user));
}));

router.get('/resolve-site', asyncHandler(async (req, res) => {
  res.json(await filtersPg.resolveSite(req.user, toInt(req.query.asset_id)));
}));

// ---- stats & price book ---------------------------------------------------
router.get('/stats', asyncHandler(async (req, res) => {
  res.json(await filtersPg.stats(req.user));
}));

router.get('/prices', asyncHandler(async (req, res) => {
  res.json(await filtersPg.listPrices(req.user, req.query || {}));
}));

router.get('/categories', asyncHandler(async (req, res) => {
  res.json(await filtersPg.listCategories(req.user));
}));

router.get('/prices/lookup', asyncHandler(async (req, res) => {
  const row = await filtersPg.lookupPrice(req.user, req.query.no);
  res.json(row ? { found: true, ...row } : { found: false });
}));

router.get('/search', asyncHandler(async (req, res) => {
  res.json(await filtersPg.searchFilters(req.user, req.query || {}));
}));

router.get('/stock-context', asyncHandler(async (req, res) => {
  res.json(await filtersPg.stockContext(req.user, req.query || {}));
}));

router.get('/stock-search', asyncHandler(async (req, res) => {
  res.json(await filtersPg.stockSearch(req.user, req.query || {}));
}));

router.post('/prices', permissions.requireModule('filters', 'edit'), asyncHandler(async (req, res) => {
  res.json(await filtersPg.savePrice(req.user, req.body || {}));
}));

// ---- filter cross-references ----------------------------------------------
router.get('/xref/brands', asyncHandler(async (req, res) => {
  res.json(await filtersPg.xrefBrands(req.user));
}));

router.get('/xref/lookup', asyncHandler(async (req, res) => {
  res.json(await filtersPg.xrefLookup(req.user, req.query.no));
}));

router.get('/xref/vehicle/:assetId', asyncHandler(async (req, res) => {
  const out = await filtersPg.xrefVehicle(req.user, toInt(req.params.assetId));
  if (!out) return res.status(404).json({ error: 'Vehicle not found' });
  res.json(out);
}));

router.get('/xref/catalogue/:id', asyncHandler(async (req, res) => {
  const out = await filtersPg.xrefCatalogue(req.user, toInt(req.params.id));
  if (!out) return res.status(404).json({ error: 'Catalogue item not found' });
  res.json(out);
}));

router.post('/xref', asyncHandler(async (req, res) => {
  res.status(201).json(await filtersPg.saveXref(req.user, req.body || {}));
}));

// ---- pending service requests & service records ---------------------------
router.get('/pending-requests', asyncHandler(async (req, res) => {
  res.json(await filtersPg.pendingRequests(req.user));
}));

router.get('/services', asyncHandler(async (req, res) => {
  res.json(await filtersPg.listServices(req.user, req.query || {}));
}));

router.get('/outside-suggestions', asyncHandler(async (req, res) => {
  res.json(await filtersPg.getOutsideSuggestions(req.user, req.query || {}));
}));

router.get('/services/overlap-check', asyncHandler(async (req, res) => {
  res.json(await filtersPg.overlapCheck(req.user, req.query || {}));
}));

router.post('/services', asyncHandler(async (req, res) => {
  res.status(201).json(await filtersPg.createService(req.user, req.body || {}));
}));

router.put('/services/:id', asyncHandler(async (req, res) => {
  const out = await filtersPg.updateService(req.user, toInt(req.params.id), req.body || {});
  if (!out) return res.status(404).json({ error: 'Service not found' });
  res.json(out);
}));

router.delete('/services/:id', requireCap('services.delete'), asyncHandler(async (req, res) => {
  const out = await filtersPg.deleteService(req.user, toInt(req.params.id), req.body && req.body.reason);
  if (!out) return res.status(404).json({ error: 'Service not found' });
  res.json(out);
}));

// ---- service & filter plan (4-Stage Selective Lifecycle) ------------------
router.get('/service-plan', requireCap('service_plan.view'), asyncHandler(async (req, res) => {
  if (req.query.format === 'xlsx' && !hasCap(req.user, 'service_plan.export')) {
    return res.status(403).json({
      error: 'Your role does not allow exporting the Service & Filter Plan',
      need: ['service_plan.export'],
    });
  }

  const plan = await filtersPg.servicePlan(req.user, req.query || {});

  if (req.query.format !== 'xlsx') {
    return res.json(plan);
  }

  if (req.query.local === '1') {
    const localCols = [
      { header: 'Machine', key: 'asset', width: 14 }, { header: 'Registration', key: 'reg', width: 14 },
      { header: 'Site', key: 'site', width: 18 }, { header: 'Last service', key: 'last_service', width: 13 },
      { header: 'Projected due', key: 'projected_due', width: 13 },
      { header: 'Filter', key: 'category', width: 24 }, { header: 'Suggested part', key: 'part', width: 24 },
    ];
    const localRows = (list) => list.flatMap((v) => (v.core && v.core.length ? v.core : [{ category: '(no history)' }]).map((c) => ({
      asset: v.asset_code, reg: v.asset_reg, site: v.site, last_service: v.last_service, projected_due: v.due_date,
      category: c.category, part: c.part || '',
    })));
    return sendXlsx(res, `service-filter-plan-${plan.month}-local.xlsx`, [
      { name: 'Overdue', columns: localCols, rows: localRows(plan.carry || []) },
      { name: 'Due Soon', columns: localCols, rows: localRows(plan.due || []) },
    ]);
  }

  const wantedRowsFor = (list) => {
    const out = [];
    for (const v of list || []) {
      const t = v.timing || {};
      const f = v.fuel || {};
      const bd = v.breakdowns || {};
      const base = {
        asset: v.asset_code,
        reg: v.asset_reg || '',
        ec: v.asset_ec || '',
        category_name: v.category || '',
        site: v.site || '',
        fuel_sites: (f.sites_since || []).map((s) => `${s.site_name} (${s.litres}L)`).join(', '),
        litres_since: f.litres_since_service ?? 0,
        bd_days_month: bd.breakdown_days_in_month ?? 0,
        active_rate: t.active_rate_per_day ?? '',
        basis: v.meter_type || 'HOURS',
        interval: v.interval,
        used: t.used_since != null ? Math.round(t.used_since * 10) / 10 : 0,
        used_source: t.used_source || '',
        over_by: t.remaining_units != null && t.remaining_units < 0 ? Math.round(-t.remaining_units * 10) / 10 : null,
        left: t.remaining_units != null && t.remaining_units >= 0 ? Math.round(t.remaining_units * 10) / 10 : null,
        last_service: v.last_service || '',
        next_seq: `#${v.next_service_seq || 1} (${v.next_milestone_units || v.interval} ${v.unit || 'hr'})`,
        projected_due: t.projected_due_date || '',
        skipped_note: `${(v.clean_filters || []).length} clean, ${(v.skipped_filters || []).length} skipped`,
      };
      const wanted = v.wanted_filters || [];
      if (!wanted.length) {
        out.push({ ...base, category: '(no filters due to change)', part: '', qty: 0, cycle: '', reason: '' });
        continue;
      }
      for (const wf of wanted) {
        out.push({
          ...base,
          category: wf.category,
          part: wf.part_no || '(confirm at machine)',
          qty: wf.qty || 1,
          cycle: `Every ${wf.every_n_services}x`,
          reason: wf.reason || '',
        });
      }
    }
    return out;
  };

  const machineCols = [
    { header: 'Machine', key: 'asset', width: 13 },
    { header: 'Registration', key: 'reg', width: 13 },
    { header: 'E&C', key: 'ec', width: 12 },
    { header: 'Type', key: 'category_name', width: 16 },
    { header: 'Site', key: 'site', width: 18 },
    { header: 'All-Site Fuel Since Service', key: 'fuel_sites', width: 32 },
    { header: 'Total Fuel (L)', key: 'litres_since', width: 13 },
    { header: 'Month BD Days', key: 'bd_days_month', width: 13 },
    { header: 'Active Rate/Day', key: 'active_rate', width: 14 },
    { header: 'Basis', key: 'basis', width: 8 },
    { header: 'Interval', key: 'interval', width: 10 },
    { header: 'Used Since', key: 'used', width: 11 },
    { header: 'Source', key: 'used_source', width: 14 },
    { header: 'Over By', key: 'over_by', width: 10 },
    { header: 'Remaining', key: 'left', width: 10 },
    { header: 'Last Service', key: 'last_service', width: 12 },
    { header: 'Next Milestone', key: 'next_seq', width: 16 },
    { header: 'Projected Due', key: 'projected_due', width: 13 },
    { header: 'Filter To Change (X)', key: 'category', width: 22 },
    { header: 'Part Number', key: 'part', width: 20 },
    { header: 'Qty', key: 'qty', width: 7 },
    { header: 'Cycle', key: 'cycle', width: 10 },
    { header: 'Clean / Skip Summary', key: 'skipped_note', width: 20 },
    { header: 'Reason', key: 'reason', width: 34 },
  ];

  const allTrackedVehicles = [
    ...(plan.breakdown_opportunities || []),
    ...(plan.carry || []),
    ...(plan.due || []),
    ...(plan.on_breakdown || []),
  ];

  const fuelTraceRows = [];
  const monthBdRows = [];
  const matrixRows = [];
  for (const v of allTrackedVehicles) {
    for (const s of (v.fuel && v.fuel.sites_since) || []) {
      fuelTraceRows.push({
        asset: v.asset_code,
        reg: v.asset_reg || '',
        status: v.state,
        site: s.site_name,
        tanks: (s.tanks || []).join(', '),
        issues: s.issues,
        litres: s.litres,
        first_day: s.first_date,
        last_day: s.last_date,
      });
    }
    for (const b of (v.breakdowns && v.breakdowns.episodes_in_month) || []) {
      monthBdRows.push({
        asset: v.asset_code,
        reg: v.asset_reg || '',
        plan_status: v.state,
        start: b.start,
        end: b.end,
        days_in_month: b.days_in_month,
        site: b.site || '',
        source: b.source || '',
        job_no: b.job_no || '',
        jr_no: b.jr_no || '',
        bd_status: b.status || '',
        reason: b.reason || '',
      });
    }
    for (const m of v.filter_matrix || []) {
      matrixRows.push({
        asset: v.asset_code,
        status: v.state,
        seq: v.next_service_seq,
        category: m.category,
        decision: m.decision,
        action: m.action,
        cycle: `Every ${m.every_n_services}x`,
        part: m.part_no || '',
        qty: m.qty,
        last_date: m.last_replaced_date || '',
        on_hand: m.in_stock ?? m.on_hand ?? 0,
        equivalents: (m.equivalents_in_stock || []).map((e) => `${e.part_no} (${e.in_stock})`).join(', '),
        reason: m.reason || '',
      });
    }
  }

  await sendXlsx(res, `service-filter-plan-${plan.month}.xlsx`, [
    { name: 'Breakdown Opportunities', columns: machineCols, rows: wantedRowsFor(plan.breakdown_opportunities) },
    { name: 'Overdue', columns: machineCols, rows: wantedRowsFor(plan.carry) },
    { name: 'Due This Month', columns: machineCols, rows: wantedRowsFor(plan.due) },
    {
      name: 'All-Site Fuel Trace',
      columns: [
        { header: 'Machine', key: 'asset', width: 13 }, { header: 'Reg', key: 'reg', width: 13 },
        { header: 'Plan Status', key: 'status', width: 18 }, { header: 'Fuel Site', key: 'site', width: 22 },
        { header: 'Tank / Station', key: 'tanks', width: 22 }, { header: 'Issues', key: 'issues', width: 9 },
        { header: 'Litres', key: 'litres', width: 11 }, { header: 'First Day', key: 'first_day', width: 12 },
        { header: 'Last Day', key: 'last_day', width: 12 },
      ],
      rows: fuelTraceRows,
    },
    {
      name: 'Month Breakdowns',
      columns: [
        { header: 'Machine', key: 'asset', width: 13 }, { header: 'Reg', key: 'reg', width: 13 },
        { header: 'Plan Status', key: 'plan_status', width: 18 }, { header: 'Start', key: 'start', width: 12 },
        { header: 'End', key: 'end', width: 12 }, { header: 'Days in Month', key: 'days_in_month', width: 14 },
        { header: 'Site', key: 'site', width: 20 }, { header: 'Source', key: 'source', width: 14 },
        { header: 'Job Card', key: 'job_no', width: 14 }, { header: 'Job Req', key: 'jr_no', width: 12 },
        { header: 'BD Status', key: 'bd_status', width: 14 }, { header: 'Reason / Defect', key: 'reason', width: 34 },
      ],
      rows: monthBdRows,
    },
    {
      name: 'Vehicle Filter Matrix',
      columns: [
        { header: 'Machine', key: 'asset', width: 13 }, { header: 'Plan Status', key: 'status', width: 18 },
        { header: 'Svc Seq', key: 'seq', width: 9 }, { header: 'Category', key: 'category', width: 22 },
        { header: 'Decision', key: 'decision', width: 10 }, { header: 'Code', key: 'action', width: 8 },
        { header: 'Cycle', key: 'cycle', width: 10 }, { header: 'Part No', key: 'part', width: 20 },
        { header: 'Qty', key: 'qty', width: 7 }, { header: 'Last Replaced', key: 'last_date', width: 13 },
        { header: 'On Hand', key: 'on_hand', width: 9 }, { header: 'Equivalents', key: 'equivalents', width: 22 },
        { header: 'Reason', key: 'reason', width: 36 },
      ],
      rows: matrixRows,
    },
    {
      name: 'Order by Category',
      columns: [
        { header: 'Category', key: 'category', width: 26 }, { header: 'Qty Needed (Change Only)', key: 'qty', width: 20 },
        { header: 'Vehicles', key: 'vehicles', width: 10 }, { header: 'On Hand', key: 'on_hand', width: 10 },
        { header: 'Shortfall', key: 'shortfall', width: 11 },
      ],
      rows: plan.categories || [],
    },
    {
      name: 'Order by Part',
      columns: [
        { header: 'Part Number', key: 'part', width: 22 }, { header: 'Category', key: 'category', width: 24 },
        { header: 'Vehicles', key: 'vehicles', width: 10 }, { header: 'Qty Needed', key: 'qty', width: 12 },
        { header: 'On Hand', key: 'on_hand', width: 10 }, { header: 'To Buy', key: 'to_buy', width: 10 },
        { header: 'Unit Price', key: 'unit_price', width: 12 }, { header: 'Value', key: 'value', width: 14 },
        { header: 'Equivalents in Stock', key: 'equivs', width: 28 },
        { header: 'Not on Stock Sheet', key: 'no_stock_row', width: 18 },
      ],
      rows: (plan.parts || []).map((p) => ({
        ...p,
        equivs: (p.equivalents_in_stock || []).map((e) => `${e.part_no} (${e.in_stock})`).join(', '),
        no_stock_row: p.no_stock_row ? 'yes' : '',
      })),
    },
    {
      name: 'How this was worked out',
      columns: [{ header: 'Note', key: 'note', width: 120 }],
      rows: [
        { note: `Month ${plan.month} (${plan.month_start} to ${plan.month_end}, evaluated as at ${plan.as_of} Asia/Colombo +05:30). Rule version ${plan.rule_version}.` },
        { note: 'Stage 1: Every non-voided fuel issue across ALL sites, bowsers, and external stations is aggregated per canonical vehicle.' },
        { note: 'Stage 2: Unified breakdown episodes in the month are subtracted from elapsed days so active working burn rate reflects actual running days.' },
        { note: 'Stage 3: Governing running = MAX(trusted meter growth, fuel-derived running). Vehicles currently on breakdown within <= 20% of service are flagged SERVICE_ON_BREAKDOWN to combine repair + service.' },
        { note: 'Stage 4: Every filter in the kit is classified CHANGE (X), CLEAN/INSPECT (E), or SKIP (OK) by its cycle (1x/2x/4x) + breakdown risk + recent repair issues. Store picklists order ONLY CHANGE (X) items.' },
        { note: `Fleet summary: ${plan.totals.service_on_breakdown} breakdown opportunities · ${plan.totals.overdue} overdue · ${plan.totals.due_in_month} due this month · ${plan.totals.on_breakdown} on breakdown · ${plan.totals.filters_saved_by_plan} filter changes saved by selective lifecycle.` },
      ],
    },
  ]);
}));

router.get('/service-plan/vehicle/:assetId', requireCap('service_plan.view'), asyncHandler(async (req, res) => {
  const out = await filtersPg.servicePlanVehicle(req.user, req.params.assetId, req.query || {});
  if (!out) return res.status(404).json({ error: 'Vehicle not found in Service & Filter Plan' });
  res.json(out);
}));

router.get('/service-plan/category-rules', requireCap('service_plan.view'), asyncHandler(async (req, res) => {
  res.json(await filtersPg.servicePlanCategoryRules(req.user));
}));

router.put('/service-plan/category-rules', requireCap('service_plan.override_interval'), asyncHandler(async (req, res) => {
  res.json(await filtersPg.saveCategoryRules(req.user, req.body || {}));
}));

router.put('/service-plan/vehicle/:assetId/filter-schedule', requireCap('service_plan.override_interval'), asyncHandler(async (req, res) => {
  const out = await filtersPg.saveVehicleFilterSchedule(req.user, toInt(req.params.assetId), req.body || {});
  if (!out) return res.status(404).json({ error: 'Vehicle not found' });
  res.json(out);
}));

router.post('/service-plan/vehicle/:assetId/create-service-request', requireCap('service_plan.manage', 'jobrequests.create'), asyncHandler(async (req, res) => {
  const out = await filtersPg.createServiceRequest(req.user, toInt(req.params.assetId), req.body || {});
  if (!out) return res.status(404).json({ error: 'Vehicle not found' });
  res.status(201).json(out);
}));

router.get('/services/:id', asyncHandler(async (req, res) => {
  const out = await filtersPg.getService(req.user, toInt(req.params.id));
  if (!out) return res.status(404).json({ error: 'Service not found' });
  res.json(out);
}));

// ---- scanned service sheets -----------------------------------------------
router.get('/services/:id/attachments', asyncHandler(async (req, res) => {
  res.json(await filtersPg.getServiceAttachments(req.user, toInt(req.params.id)));
}));

router.post(
  '/services/:id/attachments',
  requireCap('services.attachments'),
  express.raw({ type: ['application/pdf', 'application/octet-stream'], limit: MAX_ATTACHMENT }),
  asyncHandler(async (req, res) => {
    const id = toInt(req.params.id);
    const data = Buffer.isBuffer(req.body) ? req.body : null;
    if (!data || !data.length) return res.status(400).json({ error: 'No file received' });
    if (!data.subarray(0, 5).equals(PDF_MAGIC)) return res.status(400).json({ error: 'That file is not a PDF' });

    const raw = String(req.query.filename || 'service.pdf');
    const filename = raw.split(/[\\/]/).pop().replace(/[\r\n"]/g, '').slice(0, 160) || 'service.pdf';
    const note = req.query.note ? String(req.query.note).slice(0, 300) : null;

    const att = await filtersPg.uploadServiceAttachment(req.user, id, { filename, note, data });
    if (!att) return res.status(404).json({ error: 'Service not found' });
    res.status(201).json({ ok: true, attachment: att });
  })
);

router.get('/attachments/:aid', asyncHandler(async (req, res) => {
  const a = await filtersPg.getAttachment(req.user, toInt(req.params.aid));
  if (!a) return res.status(404).send('Attachment not found');
  const disp = req.query.download ? 'attachment' : 'inline';
  res.setHeader('Content-Type', a.mime || 'application/pdf');
  if (a.size_bytes != null) res.setHeader('Content-Length', a.size_bytes);
  res.setHeader('Content-Disposition', `${disp}; filename="${String(a.filename || 'service.pdf').replace(/"/g, '')}"`);
  res.send(a.data);
}));

router.delete(
  '/attachments/:aid',
  requireCap('services.attachments'),
  asyncHandler(async (req, res) => {
    const out = await filtersPg.deleteServiceAttachment(req.user, toInt(req.params.aid));
    if (!out) return res.status(404).json({ error: 'Attachment not found' });
    res.json(out);
  })
);

// Printable service form — matches the paper "Vehicle/Machinery Service Details".
router.get('/services/:id/print.html', asyncHandler(async (req, res) => {
  const out = await filtersPg.getService(req.user, toInt(req.params.id));
  if (!out) return res.status(404).send('Service not found');
  const s = out.service || out;
  const oils = out.oils || [];
  const filters = (out.filters || []).map((f) => ({ ...f, book: f.price != null ? f.price : f.book_price }));
  const parts = out.parts || [];

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const d = (v) => (v ? String(v).slice(0, 10) : '');
  const m = (n) => 'Rs ' + (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const veh = [s.asset_reg || s.reg_id, (s.asset_ec && s.asset_ec !== s.asset_reg) ? s.asset_ec : ''].filter(Boolean).join(' · ') || s.vehicle_label || s.asset_code || '';
  const oilRows = oils.map((o) => `<tr><td>${esc(o.oil_name)}</td><td>${esc(o.oil_type || '')}</td><td class="c">${esc(o.action_type || '')}</td><td class="num">${o.qty || ''}</td><td class="num">${o.price ? m(o.price) : ''}</td></tr>`).join('') || '<tr><td colspan="5" class="c" style="color:#666">No oils recorded</td></tr>';
  const filRows = filters.map((f) => `<tr><td>${esc(f.category || '')}</td><td>${esc(f.filter_no || '')}</td><td class="num">${f.qty || ''}</td><td class="c">${esc(f.action_type || '')}</td><td class="num">${f.book ? m(f.book) : ''}</td></tr>`).join('') || '<tr><td colspan="5" class="c" style="color:#666">No filters recorded</td></tr>';
  const partRows = parts.map((p, i) => `<tr><td class="c">${i + 1}</td><td>${esc(p.description || '')}</td><td>${esc(p.unit || '')}</td><td class="num">${p.rate ? m(p.rate) : ''}</td><td class="num">${p.qty || ''}</td><td class="num">${m(p.amount)}</td></tr>`).join('');
  const grand = s.grand_total || 0;
  const perfBy = s.performed_by_type === 'EXTERNAL_VENDOR'
    ? `External Vendor${s.vendor_name ? ' — ' + s.vendor_name : ''}`
    : 'Internal Workshop';
  const meterStr = [s.meter_reading, s.meter_unit].filter(Boolean).join(' ');
  const nextStr = [s.next_service_meter, s.next_service_date ? `Due ${d(s.next_service_date)}` : ''].filter(Boolean).join(' · ');
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Service ${esc(d(s.service_date))} — ${esc(veh)}</title>
<style>
  @page { size: A4 portrait; margin: 10mm; } body { font-family: Arial, sans-serif; color:#000; font-size:11px; margin:0; }
  .sheet { border:1.5px solid #000; }
  .hd { text-align:center; font-weight:bold; padding:6px; border-bottom:1.5px solid #000; } .hd .co { font-size:15px; } .hd .ti { font-size:13px; }
  .meta { display:grid; grid-template-columns:1fr 1fr; } .meta div { padding:3px 8px; border-bottom:1px solid #000; } .meta b { display:inline-block; min-width:104px; }
  .meta div:nth-child(odd){ border-right:1px solid #000; }
  .cols { display:grid; grid-template-columns:1fr 1fr; } .cols > div:first-child { border-right:1.5px solid #000; }
  table { width:100%; border-collapse:collapse; } th,td { border:1px solid #000; padding:2px 5px; } th { background:#eee; font-size:10px; }
  td.c { text-align:center; } td.num { text-align:right; }
  .tot { display:flex; justify-content:flex-end; } .tot table { width:auto; } .tot td { border:none; padding:2px 10px; } .tot .g td { border-top:1.5px solid #000; font-weight:bold; }
  .foot { padding:5px 8px; border-top:1.5px solid #000; } .rd { min-height:42px; }
  .void-banner { background:#fee2e2; color:#991b1b; font-weight:bold; text-align:center; padding:4px; border-bottom:1.5px solid #991b1b; }
  button { padding:8px 14px; font-size:14px; margin:10px 0; cursor:pointer; } @media print { .noprint { display:none; } }
</style></head><body>
<button class="noprint" data-print>🖨 Print / Save as PDF</button><script src="/js/dom-actions.js"></script>
<div class="sheet">
  <div class="hd"><div class="co">Edward and Christie (Pvt) Ltd</div><div class="ti">Vehicle / Machinery Service Details</div></div>
  ${s.status === 'VOIDED' ? `<div class="void-banner">VOIDED SERVICE RECORD — ${esc(s.void_reason || 'Deleted')}</div>` : ''}
  <div class="meta">
    <div><b>Date:</b> ${esc(d(s.service_date))}</div><div><b>Job / Service No.:</b> ${esc(s.job_no || '')}</div>
    <div><b>Reg. ID:</b> ${esc(s.asset_reg || s.reg_id || '')}</div><div><b>Invoice / Bill No.:</b> ${esc(s.invoice_no || '—')}</div>
    <div><b>E&amp;C Code:</b> ${esc(s.asset_ec || '')}</div><div><b>Meter Reading:</b> ${esc(meterStr)}</div>
    <div><b>Model:</b> ${esc(s.model_no || '')}</div><div><b>Next Service Due:</b> ${esc(nextStr || '—')}</div>
    <div><b>Vehicle:</b> ${esc(veh)}</div><div><b>Service Type:</b> ${esc(s.service_type || '')}</div>
    <div><b>Performed By:</b> ${esc(perfBy)}</div><div><b>Location (Site):</b> ${esc(s.site_location || '')}</div>
  </div>
  <div class="cols">
    <div><table><thead><tr><th>Oil Name</th><th>Type</th><th>C/V</th><th>Liters</th><th>Price</th></tr></thead><tbody>${oilRows}</tbody></table></div>
    <div><table><thead><tr><th>Filter</th><th>Filter No.</th><th>Qty</th><th>X/E</th><th>Price</th></tr></thead><tbody>${filRows}</tbody></table></div>
  </div>
  ${partRows ? `<table><thead><tr><th>No.</th><th>Description (Other Costs)</th><th>Unit</th><th>Rate</th><th>Qty</th><th>Amount</th></tr></thead><tbody>${partRows}</tbody></table>` : ''}
  <div class="tot"><table>
    <tr><td>Materials Subtotal (Oils + Filters + Consumables)</td><td class="num">${m(s.parts_subtotal)}</td></tr>
    <tr><td>Labour Charge ${s.labour_mode === 'FIXED' ? '(Fixed)' : `(${s.labour_rate || 0}%)`}</td><td class="num">${m(s.labour_charge)}</td></tr>
    ${Number(s.sundry_amount) > 0 ? `<tr><td>Sundry ${s.labour_mode === 'FIXED' ? '(Fixed)' : `(${s.sundry_rate || 0}%)`}</td><td class="num">${m(s.sundry_amount)}</td></tr>` : ''}
    ${Number(s.external_service_charge) > 0 ? `<tr><td>External Vendor Service Charge</td><td class="num">${m(s.external_service_charge)}</td></tr>` : ''}
    <tr class="g"><td>Grand Total</td><td class="num">${m(grand)}</td></tr>
  </table></div>
  <div class="foot"><b>Up-keeping of Equipment/Vehicle:</b> ${esc(s.upkeeping || '')} &nbsp;&nbsp; (Good - G / Fair - F / Bad - B)
    <div style="margin-top:4px"><b>Vehicle/Machinery Repair &amp; Service Details:</b></div><div class="rd">${esc(s.repair_details || '')}</div>
    ${s.notes ? `<div style="margin-top:4px"><b>Notes:</b> ${esc(s.notes)}</div>` : ''}</div>
</div>
</body></html>`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

module.exports = router;
