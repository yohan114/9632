'use strict';

/**
 * Machine Hire, Costing Options, Rates, Consumption Bands, Allocator,
 * Breakdown Monitoring, Billing & Smart Rebuilder API Routes (PostgreSQL 16+).
 *
 * Mounts at /api/hire (and /api/billing alias)
 */

const express = require('express');
const router = express.Router();

const hbPg = require('../db/repos/hireBillingPostgres');
const siteSummaryPg = require('../db/repos/siteSummaryPostgres');
const rebuilderPg = require('../db/repos/smartBillRebuilderPostgres');
const authRepo = require('../db/repos/authRepo');
const { requireAuth, requireCap } = require('../lib/auth');
const { asyncHandler } = require('../lib/http');
const { scopedIdempotencyGuard } = require('../lib/idempotency');
const siteSummaryDoc = require('../lib/billing/site_summary_document');
const { sendPdf } = require('../lib/pdf_generator');
const { sendXlsx } = require('../lib/export');
const emitter = require('../lib/emitter');

router.use(requireAuth);
router.use(scopedIdempotencyGuard('hire_billing'));

// ---------------------------------------------------------------------------
// 0. Costing Options
// ---------------------------------------------------------------------------
router.get('/costing-options', requireAuth, requireCap('hire.billing.view', 'hire.rates.view', 'allocations.view'), asyncHandler(async (_req, res) => {
  res.json(await hbPg.getCostingOptions());
}));

router.put('/costing-options', requireAuth, requireCap('hire.rates.manage', 'costing.manage', 'hire.billing.generate'), asyncHandler(async (req, res) => {
  res.json(await hbPg.updateCostingOptions(req.body || {}));
}));

// ---------------------------------------------------------------------------
// 1. Rental Bills, Site Summaries, Auto-Prefill, Revisions & Finalisation
// ---------------------------------------------------------------------------
router.get('/bills', requireAuth, requireCap('hire.billing.view', 'costing.view'), asyncHandler(async (req, res) => {
  res.json(await hbPg.listBills(req.user, req.query || {}));
}));

router.get('/sites-catalog', requireAuth, requireCap('hire.billing.view', 'hire.rates.view', 'costing.view', 'allocations.view'), asyncHandler(async (_req, res) => {
  res.json(await hbPg.sitesCatalog());
}));

router.get('/bills/site-preview', requireAuth, requireCap('hire.billing.view', 'hire.rates.view'), asyncHandler(async (req, res) => {
  res.json(await hbPg.sitePreview(req.user, req.query || {}));
}));

router.get('/bills/site-summary', requireAuth, requireCap('hire.billing.view', 'hire.rates.view', 'costing.view'), asyncHandler(async (req, res) => {
  res.json(await hbPg.siteSummary(req.user, req.query || {}));
}));

async function sendSiteSummaryXlsx(res, result) {
  const siteSummaryRows = [];
  const lineRows = [];
  const exclRows = [];
  for (const s of result.summaries) {
    siteSummaryRows.push({
      siteCode: s.siteCode,
      siteName: s.siteName,
      periodKey: s.periodKey,
      status: s.status,
      machines: s.lines.length,
      fuelLitres: s.fuelLitres,
      grossRentalRs: Math.round(s.grossRentalCents != null ? s.grossRentalCents : s.rentalCents) / 100,
      breakdownDeductRs: Math.round(s.breakdownDeductCents || 0) / 100,
      rentalRs: Math.round(s.rentalCents) / 100,
      fuelRs: Math.round(s.fuelCostCents) / 100,
      grandTotalRs: Math.round(s.grandTotalCents) / 100,
      repairCostRs: Math.round(s.totalWorkshopRepairCostCents || 0) / 100,
      lostHireRs: Math.round(s.totalLostHireRevenueCents || 0) / 100,
      totalBdImpactRs: Math.round(s.totalBreakdownImpactCents || 0) / 100,
      availabilityPct: s.fleetAvailabilityPct != null ? s.fleetAvailabilityPct : 100,
    });
    for (const l of s.lines) {
      lineRows.push({
        siteCode: s.siteCode,
        siteName: s.siteName,
        machine: l.code,
        regNo: l.regNo || '',
        days: l.workingDaysHere != null && l.workingDaysInMonth
          ? `${l.workingDaysHere} / ${l.workingDaysInMonth}`
          : `${l.daysHere} / ${l.daysInMonth}`,
        bdDays: l.breakdownDays || 0,
        consTyp: l.consRefUnits != null ? `${l.consRefUnits} ${l.unit}` : '',
        consRate: l.consTypRate != null ? `${l.consTypRate} L/${l.unit}` : '',
        meter: l.actualUnits != null ? `${l.actualUnits} ${l.unit}` : '',
        billable: `${l.billableUnits} ${l.unit}`,
        billedOn: l.billedOn,
        rateRs: l.rateCents != null ? Math.round(l.rateCents) / 100 : null,
        grossRentalRs: Math.round(l.grossRentalCents != null ? l.grossRentalCents : l.rentalCents) / 100,
        bdDeductRs: Math.round(l.breakdownDeductCents || 0) / 100,
        rentalRs: Math.round(l.rentalCents) / 100,
        fuelLitres: l.fuelLitres,
        fuelRs: Math.round(l.fuelCostCents) / 100,
        totalRs: Math.round(l.lineTotalCents) / 100,
        repairCostRs: Math.round(l.workshopRepairCostCents || 0) / 100,
        lostHireRs: Math.round(l.lostHireRevenueCents || 0) / 100,
        totalBdImpactRs: Math.round(l.totalBreakdownImpactCents || 0) / 100,
        availabilityPct: l.availabilityPct != null ? l.availabilityPct : 100,
      });
    }
    for (const t of s.transfersExcluded || []) {
      exclRows.push({
        siteCode: s.siteCode,
        type: 'TRANSFER / CORRECTION',
        ref: t.ref,
        description: t.description,
        litres: t.litres,
        amountRs: Math.round(t.amountCents) / 100,
      });
    }
    if (s.noFuelHere && s.noFuelHere.length) {
      exclRows.push({ siteCode: s.siteCode, type: 'ZERO FUEL ON SITE', ref: s.noFuelHere.join(', '), description: 'Posted here, drew 0 L from site pumps', litres: 0, amountRs: 0 });
    }
    if (s.billedDirect && s.billedDirect.length) {
      exclRows.push({ siteCode: s.siteCode, type: 'SETTLED DIRECT', ref: s.billedDirect.join(', '), description: 'Hired / settled direct with owner', litres: 0, amountRs: 0 });
    }
  }
  const flat = (s) => String(s || '').replace(/[^A-Za-z0-9]/g, '');
  const filename = result.isAll
    ? `sitesummaries_ALL_${flat(result.month)}.xlsx`
    : `sitesummary_${flat(result.summary.siteCode)}_${flat(result.month)}.xlsx`;
  return sendXlsx(res, filename, [
    {
      name: 'Site Totals',
      columns: [
        { header: 'Site Code', key: 'siteCode', width: 14 },
        { header: 'Site Name', key: 'siteName', width: 28 },
        { header: 'Period', key: 'periodKey', width: 11 },
        { header: 'Status', key: 'status', width: 10 },
        { header: 'Machines', key: 'machines', width: 10 },
        { header: 'Fuel Issued (L)', key: 'fuelLitres', width: 15 },
        { header: 'Gross Rental (Rs)', key: 'grossRentalRs', width: 16 },
        { header: 'BD Deduct (Rs)', key: 'breakdownDeductRs', width: 15 },
        { header: 'Net Rental (Rs)', key: 'rentalRs', width: 16 },
        { header: 'Fuel Cost (Rs)', key: 'fuelRs', width: 16 },
        { header: 'Site Total (Rs)', key: 'grandTotalRs', width: 18 },
        { header: 'Workshop Repairs (Rs)', key: 'repairCostRs', width: 18 },
        { header: 'Lost Hire (Rs)', key: 'lostHireRs', width: 16 },
        { header: 'Total BD Impact (Rs)', key: 'totalBdImpactRs', width: 18 },
        { header: 'Availability %', key: 'availabilityPct', width: 13 },
      ],
      rows: siteSummaryRows,
    },
    {
      name: 'Machines Posted',
      columns: [
        { header: 'Site', key: 'siteCode', width: 12 },
        { header: 'Machine', key: 'machine', width: 14 },
        { header: 'Reg No', key: 'regNo', width: 14 },
        { header: 'Working Days', key: 'days', width: 12 },
        { header: 'BD Days', key: 'bdDays', width: 9 },
        { header: 'Actual (Cons Typ)', key: 'consTyp', width: 16 },
        { header: 'Typ Rate', key: 'consRate', width: 14 },
        { header: 'Actual (Meter)', key: 'meter', width: 15 },
        { header: 'Billable', key: 'billable', width: 15 },
        { header: 'Billed On', key: 'billedOn', width: 14 },
        { header: 'Rate (Rs)', key: 'rateRs', width: 12 },
        { header: 'Gross Rental (Rs)', key: 'grossRentalRs', width: 15 },
        { header: 'BD Deduct (Rs)', key: 'bdDeductRs', width: 14 },
        { header: 'Net Rental (Rs)', key: 'rentalRs', width: 15 },
        { header: 'Fuel (L)', key: 'fuelLitres', width: 11 },
        { header: 'Fuel (Rs)', key: 'fuelRs', width: 14 },
        { header: 'Total (Rs)', key: 'totalRs', width: 16 },
        { header: 'Repairs (Rs)', key: 'repairCostRs', width: 14 },
        { header: 'Lost Hire (Rs)', key: 'lostHireRs', width: 14 },
        { header: 'BD Impact (Rs)', key: 'totalBdImpactRs', width: 15 },
        { header: 'Avail %', key: 'availabilityPct', width: 10 },
      ],
      rows: lineRows,
    },
    {
      name: 'Excluded & Transfers',
      columns: [
        { header: 'Site', key: 'siteCode', width: 12 },
        { header: 'Category', key: 'type', width: 22 },
        { header: 'Reference / Codes', key: 'ref', width: 32 },
        { header: 'Description', key: 'description', width: 40 },
        { header: 'Litres', key: 'litres', width: 12 },
        { header: 'Amount (Rs)', key: 'amountRs', width: 15 },
      ],
      rows: exclRows,
    },
  ]);
}

router.get('/bills/site-summary/print.html', requireAuth, requireCap('hire.billing.view', 'hire.rates.view', 'costing.view'), asyncHandler(async (req, res) => {
  const result = await siteSummaryPg.resolveSiteSummaryQueryPg(req.user, req.query || {});
  if (!result.summaries.length) {
    return res.status(404).send(`No site summary data found for ${result.month}`);
  }
  const qStr = new URLSearchParams(req.query).toString();
  const basePath = req.baseUrl || '/api/hire';
  const html = siteSummaryDoc.renderSiteSummaryHtml(result.summaries, {
    forPdf: false,
    downloadUrl: `${basePath}/bills/site-summary/download.pdf?${qStr}`,
  });
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

router.get('/bills/site-summary/download.pdf', requireAuth, requireCap('hire.billing.view', 'hire.rates.view', 'costing.view'), asyncHandler(async (req, res) => {
  const result = await siteSummaryPg.resolveSiteSummaryQueryPg(req.user, req.query || {});
  if (!result.summaries.length) {
    return res.status(404).json({ error: `No site summary data found for ${result.month}` });
  }
  const flat = (s) => String(s || '').replace(/[^A-Za-z0-9]/g, '');
  const filename = result.isAll
    ? `sitesummaries_ALL_${flat(result.month)}.pdf`
    : `sitesummary_${flat(result.summary.siteCode)}_${flat(result.month)}.pdf`;
  const html = siteSummaryDoc.renderSiteSummaryHtml(result.summaries, { forPdf: true });
  await sendPdf(res, filename, html);
}));

router.get('/bills/site-summary/download.xlsx', requireAuth, requireCap('hire.billing.view', 'hire.rates.view', 'costing.view'), asyncHandler(async (req, res) => {
  const result = await siteSummaryPg.resolveSiteSummaryQueryPg(req.user, req.query || {});
  if (!result.summaries.length) {
    return res.status(404).json({ error: `No site summary data found for ${result.month}` });
  }
  await sendSiteSummaryXlsx(res, result);
}));

router.post('/bills/site-summary/generate', requireAuth, requireCap('hire.billing.generate', 'costing.manage'), asyncHandler(async (req, res) => {
  const out = await siteSummaryPg.generateSiteSummaryBillsPg(req.user, req.body || {});
  if (out.statusCode === 201) {
    try {
      await authRepo.auditAsync({
        userId: req.user ? req.user.id : null,
        entity: 'fleet_bill',
        entityId: out.auditEntityId,
        action: 'hire.bill.site_summary_generated',
        after: {
          month: out.payload.month,
          projectId: out.payload.projectId,
          generatedBills: out.payload.generatedBills,
          refreshedBills: out.payload.refreshedBills,
          skippedBreakdownsCount: out.payload.skippedBreakdownsCount,
          status: out.targetStatus,
        },
      });
    } catch (_) {}
  }
  res.status(out.statusCode).json(out.payload);
}));

router.get('/bills/prefill', requireAuth, requireCap('hire.billing.view', 'hire.rates.view'), asyncHandler(async (req, res) => {
  res.json(await hbPg.prefillBill(req.user, req.query || {}));
}));

router.get('/bills/:id', requireAuth, requireCap('hire.billing.view', 'costing.view'), asyncHandler(async (req, res) => {
  const bill = await hbPg.getBill(req.user, req.params.id);
  if (!bill) return res.status(404).json({ error: 'Rental bill not found' });
  res.json(bill);
}));

router.post('/bills/generate', requireAuth, requireCap('hire.billing.generate', 'costing.manage'), asyncHandler(async (req, res) => {
  const bill = await hbPg.generateBill(req.user, req.body || {});
  res.status(201).json({ ok: true, id: bill.id, bill });
}));

router.post('/bills/generate-site', requireAuth, requireCap('hire.billing.generate', 'costing.manage'), asyncHandler(async (req, res) => {
  const out = await hbPg.generateSiteBills(req.user, req.body || {});
  res.status(out.statusCode).json(out.payload);
}));

router.post('/bills/:id/revise', requireAuth, requireCap('hire.billing.generate', 'hire.billing.finalise'), asyncHandler(async (req, res) => {
  const out = await hbPg.reviseBill(req.user, req.params.id, req.body || {});
  res.status(out.statusCode).json(out.payload);
}));

router.post('/bills/:id/finalise', requireAuth, requireCap('hire.billing.finalise', 'costing.manage'), asyncHandler(async (req, res) => {
  const out = await hbPg.finaliseBill(req.user, req.params.id);
  if (!out) return res.status(404).json({ error: 'Rental bill not found' });
  res.json({ ok: true, id: out.id, status: out.status, invoice_number: out.invoice_number, bill: out });
}));

router.post('/bills/finalise-site', requireAuth, requireCap('hire.billing.finalise', 'costing.manage'), asyncHandler(async (req, res) => {
  const out = await hbPg.finaliseSiteBills(req.user, req.body || {});
  res.status(out.statusCode).json(out.payload);
}));

// ---------------------------------------------------------------------------
// 2. Period Locks, Payments & Aging
// ---------------------------------------------------------------------------
router.get('/period-locks', requireAuth, requireCap('hire.billing.view', 'costing.view'), asyncHandler(async (_req, res) => {
  res.json(await hbPg.periodLocks());
}));

router.post('/period-locks', requireAuth, requireCap('hire.billing.finalise', 'costing.manage'), asyncHandler(async (req, res) => {
  res.json(await hbPg.setPeriodLock(req.user, req.body || {}));
}));

router.post('/bills/:id/payments', requireAuth, requireCap('hire.billing.generate', 'hire.billing.finalise', 'costing.manage'), asyncHandler(async (req, res) => {
  const out = await hbPg.recordBillPayment(req.user, req.params.id, req.body || {});
  if (!out) return res.status(404).json({ error: 'Rental bill not found' });
  res.json(out);
}));

router.get('/aging', requireAuth, requireCap('hire.billing.view', 'costing.view'), asyncHandler(async (req, res) => {
  res.json(await hbPg.aging(req.user));
}));

// ---------------------------------------------------------------------------
// 3. Rental Rates & Consumption Bands
// ---------------------------------------------------------------------------
router.get('/rates', requireAuth, requireCap('hire.rates.view', 'fuel.view'), asyncHandler(async (req, res) => {
  res.json(await hbPg.listRates(req.user));
}));

router.get('/rates-overview', requireAuth, requireCap('hire.rates.view', 'fuel.view'), asyncHandler(async (req, res) => {
  res.json(await hbPg.ratesOverview(req.user, req.query || {}));
}));

router.post('/rates', requireAuth, requireCap('hire.rates.manage', 'costing.manage'), asyncHandler(async (req, res) => {
  res.status(201).json(await hbPg.saveRate(req.user, req.body || {}));
}));

router.get('/rates-unrated', requireAuth, requireCap('hire.rates.view', 'hire.billing.view', 'costing.view'), asyncHandler(async (req, res) => {
  res.json(await hbPg.ratesUnrated(req.user));
}));

router.post('/rates/assign-template', requireAuth, requireCap('hire.rates.manage', 'costing.manage'), asyncHandler(async (req, res) => {
  res.status(201).json(await hbPg.assignRateTemplate(req.user, req.body || {}));
}));

router.post('/rates/mark-hired', requireAuth, requireCap('hire.rates.manage', 'costing.manage'), asyncHandler(async (req, res) => {
  res.json(await hbPg.markAssetHired(req.user, req.body || {}));
}));

// ---------------------------------------------------------------------------
// 4. Machine Site Allocations
// ---------------------------------------------------------------------------
router.get('/allocations', requireAuth, requireCap('allocations.view', 'hire.billing.view'), asyncHandler(async (req, res) => {
  res.json(await hbPg.listAllocations(req.user, req.query || {}));
}));

router.post('/allocations/sync-from-fuel', requireAuth, requireCap('allocations.manage', 'hire.billing.generate'), asyncHandler(async (req, res) => {
  res.json(await hbPg.syncAllocationsFromFuel(req.user, req.body || {}));
}));

router.post('/allocations', requireAuth, requireCap('allocations.manage', 'hire.billing.generate'), asyncHandler(async (req, res) => {
  res.status(201).json(await hbPg.createAllocation(req.user, req.body || {}));
}));

router.patch('/allocations/:id', requireAuth, requireCap('allocations.manage', 'hire.billing.generate'), asyncHandler(async (req, res) => {
  res.json(await hbPg.patchAllocation(req.user, req.params.id, req.body || {}));
}));

// ---------------------------------------------------------------------------
// 5. Breakdown Monitoring & Adjustments
// ---------------------------------------------------------------------------
router.get('/breakdowns', requireAuth, requireCap('hire.billing.view', 'fuel.view', 'jobs.view'), asyncHandler(async (req, res) => {
  res.json(await hbPg.listBreakdowns(req.user, req.query || {}));
}));

router.post('/breakdowns', requireAuth, requireCap('hire.billing.generate', 'field.create', 'jobs.breakdown'), asyncHandler(async (req, res) => {
  res.status(201).json(await hbPg.createBreakdown(req.user, req.body || {}));
}));

router.patch('/breakdowns/:id', requireAuth, requireCap('hire.breakdowns.adjust'), asyncHandler(async (req, res) => {
  const updated = await hbPg.adjustBreakdown(req.user, req.params.id, req.body || {});
  res.json({ ok: true, breakdown: updated });
}));

router.post('/breakdowns/adjust', requireAuth, requireCap('hire.breakdowns.adjust'), asyncHandler(async (req, res) => {
  const key = (req.body && (req.body.id || req.body.key)) || '';
  const updated = await hbPg.adjustBreakdown(req.user, key, req.body || {});
  res.json({ ok: true, breakdown: updated });
}));

// ---------------------------------------------------------------------------
// 6. Sync to Costing & Smart Bill Rebuilder
// ---------------------------------------------------------------------------
router.post('/sync-to-costing', requireAuth, requireCap('hire.billing.generate', 'costing.manage'), asyncHandler(async (req, res) => {
  const out = await hbPg.syncToCosting(req.user, req.body || {});
  res.status(out.statusCode).json(out.payload);
}));

router.get('/rebuilder/vehicles', requireAuth, requireCap('hire.billing.view', 'costing.view'), asyncHandler(async (req, res) => {
  res.json(await rebuilderPg.listRebuilderVehiclesPg(req.user, req.query || {}));
}));

router.get('/rebuilder/vehicle/:assetId', requireAuth, requireCap('hire.billing.view', 'costing.view'), asyncHandler(async (req, res) => {
  res.json(await rebuilderPg.getVehicleBillProposalPg(req.user, { ...(req.query || {}), asset_id: req.params.assetId }));
}));

router.post('/rebuilder/vehicle/:assetId/approve', requireAuth, requireCap('hire.billing.generate', 'hire.billing.finalise', 'costing.manage'), asyncHandler(async (req, res) => {
  const out = await rebuilderPg.approveVehicleBillsPg(req.user, req.params.assetId, req.body || {});
  emitter.emit('data_changed', { type: 'fleet_bills', asset_id: Number(req.params.assetId), action: 'rebuilder_approve' });
  res.json(out);
}));

router.get('/rebuilder/export.xlsx', requireAuth, requireCap('hire.billing.view', 'costing.view'), asyncHandler(async (req, res) => {
  const list = await rebuilderPg.listRebuilderVehiclesPg(req.user, req.query || {});
  return sendXlsx(res, `Smart-Bill-Rebuilder-Queue-${list.year}.xlsx`, rebuilderPg.exportProposalsXlsxSheets(list));
}));

module.exports = router;
