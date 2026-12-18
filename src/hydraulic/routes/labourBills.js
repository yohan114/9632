'use strict';

const express = require('express');
const connection = require('../db');
const money = require('../lib/money');
const labourBills = require('../services/labourBills');
const jobProfit = require('../services/jobProfit');
const { buildExportModel } = require('../services/jobProfitExport');
const pdf = require('../services/pdf');
const { buildLabourBillHtml, buildLabourBillsSummaryHtml } = require('../services/labourBillPdf');
const { wantsBrowserHtml, injectPrintToolbar } = require('../lib/printToolbar');
const router = express.Router();

function getActor(req) {
  return (req.user && (req.user.username || req.user.sub)) || 'system';
}

function getRole(req) {
  return (req.user && req.user.role) || 'viewer';
}

/**
 * Verify workflow stage authorization:
 * - When running unified inside WorkshopOne (:1949), trusts WorkshopOne's
 *   capability engine (role templates + multi-role accounts like `ops` +
 *   per-person Access Control overrides + stand-in delegations).
 * - In standalone Hydraulic mode, preserves strict Hydraulic role checks.
 */
function hasStageAccess(req, allowedRoles, w1Caps) {
  if (req.user && req.user._w1Bridged && typeof req.user._w1HasCap === 'function') {
    const caps = Array.isArray(w1Caps) ? w1Caps : [w1Caps];
    return caps.some((c) => req.user._w1HasCap(c));
  }
  return allowedRoles.includes(getRole(req));
}

function stageActorRole(req, canonicalRole) {
  const r = getRole(req);
  if (r === 'admin') return 'admin';
  if (req.user && req.user._w1Bridged) return canonicalRole;
  return r;
}

// 1. List bills (enriched with bill-by-bill Job Profit & consolidated grand totals)
router.get('/api/labour-bills', async (req, res) => {
  try {
    const hydPg = require('../../db/repos/hydraulicExtraPostgres');
    if (hydPg.isPg()) return res.json(await hydPg.listLabourBills(req.query || {}));
    const data = labourBills.listBills(req.query);
    const enriched = await labourBills.enrichBillsWithProfit(data.bills);
    res.json({
      ...data,
      bills: enriched.bills,
      summaryTotals: enriched.summaryTotals,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function renderLabourBillsSummaryHtmlForRequest(req) {
  const includeJobs = req.query.includeJobs === '1' || req.query.includeJobs === 'true';
  const data = labourBills.listBills(req.query);
  const enriched = await labourBills.enrichBillsWithProfit(data.bills, { includeItems: includeJobs });

  const filterParts = [];
  if (req.query.ids) {
    filterParts.push(`Selected ${enriched.bills.length} Bill${enriched.bills.length === 1 ? '' : 's'}`);
  } else if (req.query.status && req.query.status !== 'all') {
    filterParts.push(`Status: ${String(req.query.status).replace(/,/g, ', ')}`);
  } else {
    filterParts.push(`All Labour Bills (${enriched.bills.length})`);
  }
  if (req.query.from || req.query.to) {
    filterParts.push(`${req.query.from || 'Start'} to ${req.query.to || 'Present'}`);
  }
  const filterLabel = req.query.label
    ? String(req.query.label).trim().slice(0, 80)
    : filterParts.join(' · ');

  const cumulativeCutoff = req.query.to ? String(req.query.to).trim().slice(0, 10) : null;
  const cumulativeSummary = await labourBills.getCumulativeProfitSummary(cumulativeCutoff);

  const html = buildLabourBillsSummaryHtml(enriched.bills, enriched.summaryTotals, {
    filterLabel,
    includeJobs,
    generatedBy: getActor(req),
    cumulativeSummary,
  });
  return { bills: enriched.bills, summaryTotals: enriched.summaryTotals, cumulativeSummary, html, filterLabel };
}

// 1c. Consolidated Bill-by-Bill Total Profit & Total Jobs Print-ready HTML
router.get('/api/labour-bills/summary/html', async (req, res) => {
  try {
    const hydPg = require('../../db/repos/hydraulicExtraPostgres');
    if (hydPg.isPg()) {
      const includeJobs = req.query.includeJobs === '1' || req.query.includeJobs === 'true';
      const data = await hydPg.listLabourBills({ ...(req.query || {}), includeJobs: includeJobs ? '1' : '0' });
      const cumulativeSummary = await hydPg.computeCumulativeProfitSummaryPg(req.query.to ? String(req.query.to).slice(0, 10) : null);
      const html = buildLabourBillsSummaryHtml(data.bills, data.summaryTotals, {
        filterLabel: req.query.label ? String(req.query.label).trim().slice(0, 80) : `All Labour Bills (${data.bills.length})`,
        includeJobs,
        generatedBy: getActor(req),
        cumulativeSummary,
      });
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.send(injectPrintToolbar(html, 'Labour Bills — Bill-by-Bill Profit & Jobs Summary'));
    }
    const out = await renderLabourBillsSummaryHtmlForRequest(req);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(injectPrintToolbar(out.html, 'Labour Bills — Bill-by-Bill Profit & Jobs Summary'));
  } catch (err) {
    res.status(500).json({ error: 'Could not render Labour Bills summary print view. ' + err.message });
  }
});

// 1d. Consolidated Bill-by-Bill Total Profit & Total Jobs PDF (Puppeteer or print-ready HTML fallback)
router.get('/api/labour-bills/summary/pdf', async (req, res) => {
  try {
    const hydPg = require('../../db/repos/hydraulicExtraPostgres');
    if (hydPg.isPg()) {
      return res.status(501).json({ error: 'PDF export is not available in PostgreSQL mode.', code: 'PDF_UNAVAILABLE' });
    }
    const out = await renderLabourBillsSummaryHtmlForRequest(req);
    if (!pdf.isAvailable()) {
      if (wantsBrowserHtml(req)) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.send(injectPrintToolbar(out.html, 'Labour Bills — Bill-by-Bill Profit & Jobs Summary'));
      }
      return res.status(501).json({
        error: 'PDF export is not available on the server (puppeteer is not installed).',
        code: 'PDF_UNAVAILABLE',
      });
    }
    const buffer = await pdf.htmlToPdf(out.html);
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Labour_Bills_Profit_Summary_${stamp}.pdf"`);
    res.send(buffer);
  } catch (err) {
    console.error('Labour bills summary PDF generation failed:', err.message);
    res.status(500).json({ error: 'Could not generate Labour Bills summary PDF. ' + err.message });
  }
});

// 1b. Unbilled pool
router.get('/api/labour-bills/unbilled', async (req, res) => {
  try {
    const hydPg = require('../../db/repos/hydraulicExtraPostgres');
    if (hydPg.isPg()) return res.json(await hydPg.getUnbilledLabour());
    const settings = labourBills.getSettings();
    const allData = labourBills.fetchUnbilledLabour(connection._db, { startDate: null });
    const activeData = labourBills.fetchUnbilledLabour(connection._db, { startDate: settings?.EffectiveDate || null });
    res.json({
      items: allData.items,
      totals: allData.totals,
      allTotals: allData.totals,
      allItems: allData.items,
      activeTotals: activeData.totals,
      activeItems: activeData.items,
      effectiveDate: settings?.EffectiveDate || null,
      filteredByEffectiveDate: Boolean(settings?.EffectiveDate),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Settings endpoints
router.get('/api/labour-bills/settings', async (req, res) => {
  try {
    const hydPg = require('../../db/repos/hydraulicExtraPostgres');
    if (hydPg.isPg()) return res.json(await hydPg.getLabourBillSettings());
    res.json(labourBills.getSettings());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/api/labour-bills/settings', async (req, res) => {
  try {
    const hydPg = require('../../db/repos/hydraulicExtraPostgres');
    if (hydPg.isPg()) {
      const connection = require('../db');
      const sql = require('../lib/sql');
      const b = req.body || {};
      const sets = [];
      if (b.minAmount !== undefined || b.min_amount !== undefined) sets.push(`MinAmount = ${sql.n(b.minAmount ?? b.min_amount, 0)}`);
      if (b.minJobs !== undefined || b.min_jobs !== undefined) sets.push(`MinJobs = ${sql.n(b.minJobs ?? b.min_jobs, 0)}`);
      if (b.maxDays !== undefined || b.max_days !== undefined) sets.push(`MaxDays = ${sql.n(b.maxDays ?? b.max_days, 0)}`);
      if (b.enabled !== undefined || b.auto_generate !== undefined) sets.push(`Enabled = ${(b.enabled ?? b.auto_generate) ? 'TRUE' : 'FALSE'}`);
      sets.push(`UpdatedBy = ${sql.q(getActor(req))}`, 'UpdatedAt = Now()');
      await connection.execute(`UPDATE LabourBillSettings SET ${sets.join(', ')} WHERE SettingsID = 1`);
      const updated = await hydPg.getLabourBillSettings();
      return res.json({ success: true, settings: updated });
    }
    const updated = labourBills.updateSettings(req.body, getActor(req));
    res.json({ success: true, settings: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3. Trigger check / manual generate
router.post('/api/labour-bills/check-now', async (req, res) => {
  try {
    const hydPg = require('../../db/repos/hydraulicExtraPostgres');
    if (hydPg.isPg()) {
      const unbilled = await hydPg.getUnbilledLabour();
      const settings = await hydPg.getLabourBillSettings();
      const force = Boolean(req.body && req.body.force);
      const meets = force || (unbilled.activeTotals.totalAmount >= Number(settings.MinAmount || 15000)) || (unbilled.activeTotals.jobCount >= Number(settings.MinJobs || 5));
      if (meets && unbilled.activeItems.length) {
        const created = await hydPg.createLabourBillFromInvoices(unbilled.activeItems.map((i) => i.InvoiceID), { actor: getActor(req), reason: (req.body && req.body.reason) || 'Trigger check' });
        return res.json({ triggered: true, bill: created.bill, items: created.items });
      }
      return res.json({ triggered: false, unbilled: unbilled.activeTotals, settings });
    }
    const force = Boolean(req.body && req.body.force);
    const reason = req.body && req.body.reason;
    const result = await labourBills.evaluateTriggers({
      actor: getActor(req),
      force,
      reason,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3b. Create Labour Bill from explicitly selected invoices
router.post('/api/labour-bills/create-selected', async (req, res) => {
  try {
    const invoiceIds = req.body && req.body.invoiceIds;
    const reason = req.body && req.body.reason;
    const hydPg = require('../../db/repos/hydraulicExtraPostgres');
    if (hydPg.isPg()) {
      const result = await hydPg.createLabourBillFromInvoices(invoiceIds, { actor: getActor(req), reason });
      return res.json({ success: true, ...result });
    }
    const result = await labourBills.createBillFromInvoices(invoiceIds, {
      actor: getActor(req),
      role: getRole(req),
      reason,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(err.httpStatus || 500).json({ error: err.message, code: err.code });
  }
});

// 4. Bill details
router.get('/api/labour-bills/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const hydPg = require('../../db/repos/hydraulicExtraPostgres');
    if (hydPg.isPg()) {
      const details = await hydPg.getLabourBill(id);
      if (!details) return res.status(404).json({ error: 'Labour bill not found' });
      return res.json(details);
    }
    const details = labourBills.getBillDetails(id);
    if (!details) return res.status(404).json({ error: 'Labour bill not found' });

    let profitSummary = null;
    if (details.items && details.items.length > 0) {
      const invoiceNumbers = details.items.map((i) => i.InvoiceNo);
      try {
        const profitData = await jobProfit.jobProfitData({ invoices: invoiceNumbers });
        const exportModel = buildExportModel(profitData);
        const totalGain = money.round2(exportModel.totals.outsideTotal - exportModel.totals.ourCost);
        profitSummary = {
          ourCost: exportModel.totals.ourCost,
          materialCost: exportModel.totals.materialCost,
          sundry: exportModel.totals.sundry,
          outsideTotal: exportModel.totals.outsideTotal,
          profit: totalGain,
          marginPct: exportModel.totals.outsideTotal > 0
            ? Math.round((totalGain / exportModel.totals.outsideTotal) * 1000) / 10
            : 0,
          itemProfits: Object.fromEntries(
            exportModel.blocks.map((b) => [
              b.invoiceNo,
              {
                ourCost: b.ourCost,
                outsideTotal: b.outsideTotal,
                profit: money.round2(b.outsideTotal - b.ourCost),
                marginPct: b.outsideTotal > 0 ? Math.round(((b.outsideTotal - b.ourCost) / b.outsideTotal) * 1000) / 10 : 0,
                hoseSize: b.hoseSize,
              },
            ])
          ),
        };
      } catch (e) {
        console.warn('Could not compute profit summary for bill details:', e.message);
      }
    }

    let cumulativeSummary = null;
    try {
      cumulativeSummary = await labourBills.getCumulativeProfitSummary(details.bill.PeriodTo || null);
    } catch (e) {
      console.warn('Could not compute cumulative profit summary for bill details:', e.message);
    }

    res.json({ ...details, profitSummary, cumulativeSummary });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function renderLabourBillHtmlForRequest(req, res) {
  const id = parseInt(req.params.id, 10);
  const hydPg = require('../../db/repos/hydraulicExtraPostgres');
  const details = hydPg.isPg()
    ? await hydPg.getLabourBill(id)
    : labourBills.getBillDetails(id);
  if (!details) return { notFound: true };

  const sectionsParam = req.query.sections ? String(req.query.sections).split(',') : null;
  const sections = {
    voucher: sectionsParam ? sectionsParam.includes('voucher') : req.query.voucher !== 'false',
    cumulative: sectionsParam ? sectionsParam.includes('cumulative') : req.query.cumulative !== 'false',
    labourItems: sectionsParam ? sectionsParam.includes('labourItems') : req.query.labourItems !== 'false',
    jobProfit: sectionsParam ? sectionsParam.includes('jobProfit') : req.query.jobProfit !== 'false',
    approvals: sectionsParam ? sectionsParam.includes('approvals') : req.query.approvals !== 'false',
    integrity: sectionsParam ? sectionsParam.includes('integrity') : req.query.integrity !== 'false',
  };

  let profitModel = null;
  if ((sections.jobProfit || sections.voucher) && details.items && details.items.length > 0) {
    const invoiceNumbers = details.items.map((i) => i.InvoiceNo);
    try {
      const profitData = await jobProfit.jobProfitData({ invoices: invoiceNumbers });
      profitModel = buildExportModel(profitData);
    } catch (e) {
      console.warn('Could not generate job profit model for labour bill PDF:', e.message);
    }
  }

  let cumulativeSummary = null;
  if (sections.cumulative) {
    try {
      cumulativeSummary = hydPg.isPg()
        ? await hydPg.computeCumulativeProfitSummaryPg(details.bill.PeriodTo || null)
        : await labourBills.getCumulativeProfitSummary(details.bill.PeriodTo || null);
    } catch (e) {
      console.warn('Could not compute cumulative profit summary for labour bill PDF:', e.message);
    }
  }

  const html = buildLabourBillHtml(details, profitModel, { sections, cumulativeSummary });
  return { details, html };
}

// 4a. Print-ready HTML (browser Print -> Save as PDF, zero puppeteer required)
router.get('/api/labour-bills/:id/html', async (req, res) => {
  try {
    const hydPg = require('../../db/repos/hydraulicExtraPostgres');
    if (hydPg.isPg()) {
      const details = await hydPg.getLabourBill(parseInt(req.params.id, 10));
      if (!details) return res.status(404).json({ error: 'Labour bill not found' });
      let profitModel = null;
      if (details.items && details.items.length) {
        try {
          const pd = await jobProfit.jobProfitData({ invoices: details.items.map((i) => i.InvoiceNo) });
          profitModel = buildExportModel(pd);
        } catch (_) {}
      }
      const html = buildLabourBillHtml(details, profitModel, { cumulativeSummary: details.cumulativeSummary });
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.send(injectPrintToolbar(html, `Labour Bill ${details.bill.BillNo}`));
    }
    const out = await renderLabourBillHtmlForRequest(req, res);
    if (out.notFound) return res.status(404).json({ error: 'Labour bill not found' });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(injectPrintToolbar(out.html, `Labour Bill ${out.details.bill.BillNo}`));
  } catch (err) {
    res.status(500).json({ error: 'Could not render Labour Bill print view. ' + err.message });
  }
});

// 4b. Download Comprehensive PDF (Labour Bill + Job Profit Analysis + Selected Sections)
router.get('/api/labour-bills/:id/pdf', async (req, res) => {
  try {
    if (!pdf.isAvailable()) {
      if (wantsBrowserHtml(req)) {
        const out = await renderLabourBillHtmlForRequest(req, res);
        if (out.notFound) return res.status(404).json({ error: 'Labour bill not found' });
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.send(injectPrintToolbar(out.html, `Labour Bill ${out.details.bill.BillNo}`));
      }
      return res.status(501).json({
        error: 'PDF export is not available on the server (puppeteer is not installed).',
        code: 'PDF_UNAVAILABLE',
      });
    }

    const out = await renderLabourBillHtmlForRequest(req, res);
    if (out.notFound) return res.status(404).json({ error: 'Labour bill not found' });

    const buffer = await pdf.htmlToPdf(out.html);

    const safeBillNo = String(out.details.bill.BillNo).replace(/[^a-zA-Z0-9_-]/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Labour_Bill_${safeBillNo}.pdf"`);
    res.send(buffer);
  } catch (err) {
    console.error('Labour bill PDF generation failed:', err.message);
    res.status(500).json({ error: 'Could not generate Labour Bill PDF. ' + err.message });
  }
});

// 5. Decrypt and inspect sealed archive
router.get('/api/labour-bills/:id/sealed', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const hydPg = require('../../db/repos/hydraulicExtraPostgres');
    if (hydPg.isPg()) {
      const details = await hydPg.getLabourBill(id);
      if (!details) return res.status(404).json({ error: 'Labour bill not found' });
      return res.json({ ...details, sealed: Boolean(details.bill && details.bill.SealedArchive) });
    }
    const ip = req.ip || (req.socket && req.socket.remoteAddress) || '127.0.0.1';
    const result = labourBills.openSealedBill(id, {
      actor: getActor(req),
      role: getRole(req),
      ip,
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// 5b. Remove job from draft bill (defers job back to unbilled pool for next bill)
router.delete('/api/labour-bills/:id/items/:itemId', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const itemId = parseInt(req.params.itemId, 10);
    if (!hasStageAccess(req, ['workshop_supervisor', 'admin'], 'hydraulic.labourbill.certify')) {
      return res.status(403).json({ error: 'Only Workshop Supervisor or Admin can modify jobs in a labour bill.' });
    }
    const reason = (req.body && req.body.reason) || req.query.reason || '';
    const hydPg = require('../../db/repos/hydraulicExtraPostgres');
    const result = hydPg.isPg()
      ? await hydPg.removeJobFromLabourBill(id, itemId, {
          actor: getActor(req),
          role: stageActorRole(req, 'workshop_supervisor'),
          reason,
        })
      : await labourBills.removeJobFromBill(id, itemId, {
          actor: getActor(req),
          role: stageActorRole(req, 'workshop_supervisor'),
          reason,
        });
    res.json(result);
  } catch (err) {
    res.status(err.httpStatus || 400).json({ error: err.message, code: err.code });
  }
});

// 5c. Add unbilled job to draft bill
router.post('/api/labour-bills/:id/items', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!hasStageAccess(req, ['workshop_supervisor', 'admin'], 'hydraulic.labourbill.certify')) {
      return res.status(403).json({ error: 'Only Workshop Supervisor or Admin can modify jobs in a labour bill.' });
    }
    const invoiceId = parseInt(req.body && req.body.invoiceId, 10);
    if (!invoiceId) return res.status(400).json({ error: 'invoiceId is required' });
    const reason = req.body && req.body.reason;
    const hydPg = require('../../db/repos/hydraulicExtraPostgres');
    const result = hydPg.isPg()
      ? await hydPg.addJobToLabourBill(id, invoiceId, {
          actor: getActor(req),
          role: stageActorRole(req, 'workshop_supervisor'),
          reason,
        })
      : await labourBills.addJobToBill(id, invoiceId, {
          actor: getActor(req),
          role: stageActorRole(req, 'workshop_supervisor'),
          reason,
        });
    res.json(result);
  } catch (err) {
    res.status(err.httpStatus || 400).json({ error: err.message, code: err.code });
  }
});

// 6. Workflow Action: Workshop Certify
router.post('/api/labour-bills/:id/certify', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!hasStageAccess(req, ['workshop_supervisor', 'admin'], 'hydraulic.labourbill.certify')) {
      return res.status(403).json({ error: 'Only Workshop Supervisor or Admin can certify labour bills.' });
    }
    const hydPg = require('../../db/repos/hydraulicExtraPostgres');
    if (hydPg.isPg()) {
      const updated = await hydPg.transitionLabourBill(id, { action: 'CERTIFIED', nextStatus: 'CERTIFIED', actor: getActor(req), role: stageActorRole(req, 'workshop_supervisor'), note: req.body && req.body.note });
      return res.json({ success: true, bill: updated.bill, integrity: updated.integrity });
    }
    const updated = await labourBills.certifyBill(id, {
      actor: getActor(req),
      role: stageActorRole(req, 'workshop_supervisor'),
      note: req.body && req.body.note,
    });
    res.json({ success: true, bill: updated.bill, integrity: updated.integrity });
  } catch (err) {
    res.status(err.httpStatus || 400).json({ error: err.message, code: err.code });
  }
});

// 7. Workflow Action: Operations Manager Approve
router.post('/api/labour-bills/:id/approve-om', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!hasStageAccess(req, ['operations_manager', 'admin'], 'hydraulic.labourbill.approve_om')) {
      return res.status(403).json({ error: 'Only Operations Manager or Admin can grant OM approval.' });
    }
    const hydPg = require('../../db/repos/hydraulicExtraPostgres');
    if (hydPg.isPg()) {
      const updated = await hydPg.transitionLabourBill(id, { action: 'OM_APPROVED', nextStatus: 'OM_APPROVED', actor: getActor(req), role: stageActorRole(req, 'operations_manager'), note: req.body && req.body.note });
      return res.json({ success: true, bill: updated.bill, integrity: updated.integrity });
    }
    const updated = await labourBills.approveOmBill(id, {
      actor: getActor(req),
      role: stageActorRole(req, 'operations_manager'),
      note: req.body && req.body.note,
    });
    res.json({ success: true, bill: updated.bill, integrity: updated.integrity });
  } catch (err) {
    res.status(err.httpStatus || 400).json({ error: err.message, code: err.code });
  }
});

// 8. Workflow Action: Head Office Accounts Approve
router.post('/api/labour-bills/:id/approve-ho', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!hasStageAccess(req, ['ho_accounts', 'admin'], 'hydraulic.labourbill.approve_ho')) {
      return res.status(403).json({ error: 'Only Head Office Accounts or Admin can grant final approval.' });
    }
    const hydPg = require('../../db/repos/hydraulicExtraPostgres');
    if (hydPg.isPg()) {
      const updated = await hydPg.transitionLabourBill(id, { action: 'HO_APPROVED', nextStatus: 'HO_APPROVED', actor: getActor(req), role: stageActorRole(req, 'ho_accounts'), note: req.body && req.body.note });
      return res.json({ success: true, bill: updated.bill, integrity: updated.integrity });
    }
    const updated = await labourBills.approveHoBill(id, {
      actor: getActor(req),
      role: stageActorRole(req, 'ho_accounts'),
      note: req.body && req.body.note,
    });
    res.json({ success: true, bill: updated.bill, integrity: updated.integrity });
  } catch (err) {
    res.status(err.httpStatus || 400).json({ error: err.message, code: err.code });
  }
});

// 9. Workflow Action: Reject / Return to Workshop
router.post('/api/labour-bills/:id/reject', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!hasStageAccess(req, ['operations_manager', 'ho_accounts', 'admin'], ['hydraulic.labourbill.approve_om', 'hydraulic.labourbill.approve_ho'])) {
      return res.status(403).json({ error: 'You do not have permission to return or reject this bill.' });
    }
    const reason = req.body && req.body.reason;
    const hydPg = require('../../db/repos/hydraulicExtraPostgres');
    if (hydPg.isPg()) {
      const updated = await hydPg.transitionLabourBill(id, { action: 'REJECTED', nextStatus: 'REJECTED', actor: getActor(req), role: getRole(req), note: reason });
      return res.json({ success: true, bill: updated.bill, integrity: updated.integrity });
    }
    const updated = await labourBills.rejectBill(id, {
      actor: getActor(req),
      role: getRole(req),
      reason,
    });
    res.json({ success: true, bill: updated.bill, integrity: updated.integrity });
  } catch (err) {
    res.status(err.httpStatus || 400).json({ error: err.message, code: err.code });
  }
});

// 10. Workflow Action: Workshop Accounts Pay & Close
router.post('/api/labour-bills/:id/pay', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!hasStageAccess(req, ['workshop_accounts', 'admin'], 'hydraulic.labourbill.pay')) {
      return res.status(403).json({ error: 'Only Workshop Accounts or Admin can record settlement and close the bill.' });
    }
    const b = req.body || {};
    const hydPg = require('../../db/repos/hydraulicExtraPostgres');
    if (hydPg.isPg()) {
      const updated = await hydPg.transitionLabourBill(id, { action: 'PAID', nextStatus: 'PAID', actor: getActor(req), role: stageActorRole(req, 'workshop_accounts'), note: b.notes, payment: b });
      return res.json({ success: true, bill: updated.bill, integrity: updated.integrity });
    }
    const updated = await labourBills.payAndCloseBill(id, {
      actor: getActor(req),
      role: stageActorRole(req, 'workshop_accounts'),
      paymentDate: b.paymentDate,
      method: b.method,
      paymentRef: b.paymentRef,
      paidTo: b.paidTo,
      notes: b.notes,
    });
    res.json({ success: true, bill: updated.bill, integrity: updated.integrity });
  } catch (err) {
    res.status(err.httpStatus || 400).json({ error: err.message, code: err.code });
  }
});

module.exports = router;
