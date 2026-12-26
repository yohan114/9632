'use strict';

/**
 * Workshop endpoints — quotations, job cards, technician labour.
 *
 * Invoicing a job deliberately does NOT reimplement billing: it builds the
 * payload and the caller posts it through the existing finalize endpoint, so
 * stock checks, race-free numbering and ledger posting all still apply.
 */

const express = require('express');
const sql = require('../lib/sql');
const jobs = require('../services/jobs');
const { asyncHandler } = require('../../lib/http');
const hydraulicRepo = require('../../db/repos/hydraulicRepo');
const { validate, z } = require('../../middleware/validate');
const createJobValidation = validate({
  body: z.object({
    CustomerID: z.coerce.number().int().positive().optional(),
    customerId: z.coerce.number().int().positive().optional(),
    MachineID: z.coerce.number().int().positive().optional(),
    machineId: z.coerce.number().int().positive().optional(),
    Description: z.string().trim().min(1).max(2000).optional(),
    description: z.string().trim().min(1).max(2000).optional(),
    JobDate: z.string().optional(),
  }).passthrough().superRefine((b, ctx) => {
    if (!(b.CustomerID || b.customerId)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['CustomerID'], message: 'CustomerID or customerId is required' });
    }
    if (!(b.Description || b.description)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['Description'], message: 'Description or description is required' });
    }
  }),
});
const router = express.Router();

function fail(res, err) {
  res.status(err && err.httpStatus ? err.httpStatus : 500).json({ error: err.message || String(err) });
}
const actor = (req) => (req.user && req.user.username) || null;

// ------------------------------------------------------------ quotations

router.get('/api/quotations', asyncHandler(async (req, res) => {
  try {
    const rows = await hydraulicRepo.listQuotations();
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: 'Could not load quotations. Run "npm run migrate" first. ' + err.message });
  }
}));

router.post('/api/quotations', async (req, res) => {
  try {
    const result = await jobs.createQuotationAsync({ ...(req.body || {}), postedBy: actor(req) });
    res.locals.audit = { entity: 'quotation', entityId: result.quoteId, action: 'create' };
    res.json({ success: true, ...result });
  } catch (err) { fail(res, err); }
});

router.post('/api/quotations/:id/convert', async (req, res) => {
  try {
    const result = await jobs.quotationToJobAsync(sql.n(req.params.id), req.body || {});
    res.locals.audit = { entity: 'quotation', entityId: req.params.id, action: 'convert' };
    res.json({ success: true, ...result });
  } catch (err) { fail(res, err); }
});

// ------------------------------------------------------------- job cards

router.get('/api/jobs', asyncHandler(async (req, res) => {
  try {
    const rows = await hydraulicRepo.listJobs({
      status: req.query.status,
      openOnly: req.query.open === '1',
    });
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: 'Could not load job cards. Run "npm run migrate" first. ' + err.message });
  }
}));

router.get('/api/jobs/:id', asyncHandler(async (req, res) => {
  try {
    const id = sql.n(req.params.id);
    const job = await hydraulicRepo.getJob(id);
    if (!job) return res.status(404).json({ error: 'Job card not found' });
    res.json(job);
  } catch (err) { fail(res, err); }
}));

router.post('/api/jobs', createJobValidation, async (req, res) => {
  try {
    const result = await jobs.createJobAsync({ ...(req.body || {}), postedBy: actor(req) });
    res.locals.audit = { entity: 'job', entityId: result.jobId, action: 'create' };
    res.json({ success: true, ...result });
  } catch (err) { fail(res, err); }
});

router.put('/api/jobs/:id', async (req, res) => {
  try {
    const id = sql.n(req.params.id);
    const job = await jobs.updateJobAsync(id, req.body || {});
    res.locals.audit = { entity: 'job', entityId: id, action: 'update' };
    res.json({ success: true, job });
  } catch (err) { fail(res, err); }
});

/** The payload to hand to /api/invoices/finalize for this job. */
router.get('/api/jobs/:id/invoice-payload', async (req, res) => {
  try {
    const { job, payload } = await jobs.invoicePayloadForAsync(sql.n(req.params.id));
    res.json({ jobNo: job.JobNo, ...payload });
  } catch (err) { fail(res, err); }
});

router.post('/api/jobs/:id/invoiced', async (req, res) => {
  try {
    const id = sql.n(req.params.id);
    const invoiceId = sql.n((req.body || {}).invoiceId);
    await jobs.markInvoicedAsync(id, invoiceId);
    res.locals.audit = { entity: 'job', entityId: id, action: 'invoiced' };
    res.json({ success: true });
  } catch (err) { fail(res, err); }
});

// -------------------------------------------------------------- labour

router.post('/api/jobs/:id/labour', async (req, res) => {
  try {
    const result = await jobs.addJobLabourAsync(sql.n(req.params.id), { ...(req.body || {}), postedBy: actor(req) });
    res.locals.audit = { entity: 'job-labour', entityId: result.jobLabourId, action: 'accrue' };
    res.json({ success: true, ...result });
  } catch (err) { fail(res, err); }
});

router.get('/api/labour/owed', async (req, res) => {
  try {
    res.json(await jobs.labourOwedAsync());
  } catch (err) { fail(res, err); }
});

router.post('/api/labour/pay', async (req, res) => {
  try {
    const result = await jobs.payJobLabourAsync({ ...(req.body || {}), postedBy: actor(req) });
    res.locals.audit = { entity: 'labour-payment', entityId: result.labourPaymentId, action: 'pay' };
    res.json({ success: true, ...result });
  } catch (err) { fail(res, err); }
});

module.exports = router;
