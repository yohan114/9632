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
    const result = jobs.createQuotation({ ...(req.body || {}), postedBy: actor(req) });
    res.locals.audit = { entity: 'quotation', entityId: result.quoteId, action: 'create' };
    res.json({ success: true, ...result });
  } catch (err) { fail(res, err); }
});

router.post('/api/quotations/:id/convert', async (req, res) => {
  try {
    const result = jobs.quotationToJob(sql.n(req.params.id), req.body || {});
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
    const hydPg = require('../../db/repos/hydraulicExtraPostgres');
    if (hydPg.isPg()) {
      const connection = require('../db');
      const b = req.body || {};
      const jobNo = `JOB-${new Date().getFullYear()}-${Date.now().toString().slice(-5)}`;
      const recv = String(b.JobDate || b.receivedAt || new Date().toISOString().slice(0, 10));
      const custId = b.CustomerID ?? b.customerId;
      const machId = b.MachineID ?? b.machineId;
      const w1JobId = b.W1JobCardID ?? b.w1JobCardId;
      const info = await connection.execute(
        `INSERT INTO JobCards (JobNo, CustomerID, MachineID, Description, HoseSpec, Status, Priority, ReceivedAt, Notes, W1JobCardID, CreatedAt, UpdatedAt)
         VALUES (${sql.q(jobNo)}, ${custId ? sql.n(custId) : 'NULL'}, ${machId ? sql.n(machId) : 'NULL'},
                 ${sql.q(b.Description || b.description || '')}, ${sql.q(b.HoseSpec || b.hoseSpec || '')},
                 ${sql.q(b.Status || b.status || 'Open')}, ${sql.q(b.Priority || b.priority || 'Normal')},
                 ${sql.q(recv)}, ${sql.q(b.Notes || b.notes || '')}, ${w1JobId ? sql.n(w1JobId) : 'NULL'}, Now(), Now())`
      );
      const jobId = Number(info.lastInsertRowid);
      if (Array.isArray(b.items)) {
        for (const it of b.items) {
          await connection.execute(
            `INSERT INTO JobCardItems (JobID, InventoryID, Description, Unit, Qty, Rate)
             VALUES (${jobId}, ${it.itemId || it.inventoryId ? sql.n(it.itemId || it.inventoryId) : 'NULL'},
                     ${sql.q(it.description || it.Description || '')}, ${sql.q(it.unit || it.Unit || 'pcs')},
                     ${sql.n(it.qty ?? it.Qty, 1)}, ${sql.n(it.unitPrice ?? it.rate ?? it.Rate, 0)})`
          );
        }
      }
      res.locals.audit = { entity: 'job', entityId: jobId, action: 'create' };
      return res.json({ success: true, jobId, jobNo });
    }
    const result = jobs.createJob({ ...(req.body || {}), postedBy: actor(req) });
    res.locals.audit = { entity: 'job', entityId: result.jobId, action: 'create' };
    res.json({ success: true, ...result });
  } catch (err) { fail(res, err); }
});

router.put('/api/jobs/:id', async (req, res) => {
  try {
    const id = sql.n(req.params.id);
    const hydPg = require('../../db/repos/hydraulicExtraPostgres');
    if (hydPg.isPg()) {
      const connection = require('../db');
      const b = req.body || {};
      const sets = [];
      if (b.status !== undefined || b.Status !== undefined) sets.push(`Status = ${sql.q(b.status ?? b.Status)}`);
      if (b.description !== undefined || b.Description !== undefined) sets.push(`Description = ${sql.q(b.description ?? b.Description)}`);
      if (b.notes !== undefined || b.Notes !== undefined) sets.push(`Notes = ${sql.q(b.notes ?? b.Notes)}`);
      if (b.priority !== undefined || b.Priority !== undefined) sets.push(`Priority = ${sql.q(b.priority ?? b.Priority)}`);
      sets.push('UpdatedAt = Now()');
      await connection.execute(`UPDATE JobCards SET ${sets.join(', ')} WHERE JobID = ${id}`);
      if (Array.isArray(b.items)) {
        await connection.execute(`DELETE FROM JobCardItems WHERE JobID = ${id}`);
        for (const it of b.items) {
          await connection.execute(
            `INSERT INTO JobCardItems (JobID, InventoryID, Description, Unit, Qty, Rate)
             VALUES (${id}, ${it.itemId || it.inventoryId ? sql.n(it.itemId || it.inventoryId) : 'NULL'},
                     ${sql.q(it.description || it.Description || '')}, ${sql.q(it.unit || it.Unit || 'pcs')},
                     ${sql.n(it.qty ?? it.Qty, 1)}, ${sql.n(it.unitPrice ?? it.rate ?? it.Rate, 0)})`
          );
        }
      }
      const job = await hydraulicRepo.getJob(id);
      res.locals.audit = { entity: 'job', entityId: id, action: 'update' };
      return res.json({ success: true, job });
    }
    const job = jobs.updateJob(id, req.body || {});
    if (Array.isArray((req.body || {}).items)) jobs.setJobItems(id, req.body.items);
    res.locals.audit = { entity: 'job', entityId: id, action: 'update' };
    res.json({ success: true, job });
  } catch (err) { fail(res, err); }
});

/** The payload to hand to /api/invoices/finalize for this job. */
router.get('/api/jobs/:id/invoice-payload', async (req, res) => {
  try {
    const hydPg = require('../../db/repos/hydraulicExtraPostgres');
    if (hydPg.isPg()) {
      const out = await hydPg.jobInvoicePayload(sql.n(req.params.id));
      if (!out) return res.status(404).json({ error: 'Job not found' });
      return res.json(out);
    }
    const { job, payload } = jobs.invoicePayloadFor(sql.n(req.params.id));
    res.json({ jobNo: job.JobNo, ...payload });
  } catch (err) { fail(res, err); }
});

router.post('/api/jobs/:id/invoiced', async (req, res) => {
  try {
    const id = sql.n(req.params.id);
    const invoiceId = sql.n((req.body || {}).invoiceId);
    jobs.markInvoiced(id, invoiceId);
    res.locals.audit = { entity: 'job', entityId: id, action: 'invoiced' };
    res.json({ success: true });
  } catch (err) { fail(res, err); }
});

// -------------------------------------------------------------- labour

router.post('/api/jobs/:id/labour', async (req, res) => {
  try {
    const result = jobs.addJobLabour(sql.n(req.params.id), { ...(req.body || {}), postedBy: actor(req) });
    res.locals.audit = { entity: 'job-labour', entityId: result.jobLabourId, action: 'accrue' };
    res.json({ success: true, ...result });
  } catch (err) { fail(res, err); }
});

router.get('/api/labour/owed', async (req, res) => {
  try {
    const hydPg = require('../../db/repos/hydraulicExtraPostgres');
    if (hydPg.isPg()) return res.json(await hydPg.labourOwed());
    res.json(jobs.labourOwed());
  } catch (err) { fail(res, err); }
});

router.post('/api/labour/pay', async (req, res) => {
  try {
    const result = jobs.payJobLabour({ ...(req.body || {}), postedBy: actor(req) });
    res.locals.audit = { entity: 'labour-payment', entityId: result.labourPaymentId, action: 'pay' };
    res.json({ success: true, ...result });
  } catch (err) { fail(res, err); }
});

module.exports = router;
