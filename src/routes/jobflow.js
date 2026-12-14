'use strict';

// Job Cards: the Monitor, the Requests list (job cards plan, Part 1), Ongoing (Part 2), Finishing and
// Ready to close (Part 3). See src/lib/jobs_flow.js.
// Open to anyone who may see job cards or job requests; each part of the answer is kept to what the
// person may see, and every decision still goes through the route that makes it.

const express = require('express');
const { asyncHandler, toInt } = require('../lib/http');
const { requireCap } = require('../lib/auth');
const scope = require('../lib/scope');
const { sendXlsx } = require('../lib/export');
const flow = require('../lib/jobs_flow');
const jobBlockers = require('../lib/job_blockers');
const audit = require('../lib/audit');
const { clientName } = require('../db/adapter');
const jobFlowPg = require('../db/repos/jobFlowPostgres');

const router = express.Router();

router.use((req, res, next) => (flow.sees(req.user, 'jobs') || flow.sees(req.user, 'jobrequests')
  ? next() : res.status(403).json({ error: 'Your role has no view access to job cards or job requests' })));

router.get('/monitor', asyncHandler(async (req, res) => {
  if (clientName === 'postgres') return res.json(await jobFlowPg.monitor(req.user));
  res.json(flow.monitor(req.user));
}));
router.get('/requests', asyncHandler(async (req, res) => {
  if (clientName === 'postgres') {
    const [rows, counts] = await Promise.all([jobFlowPg.requests(req.user, req.query), jobFlowPg.counts(req.user)]);
    return res.json({ rows, counts });
  }
  res.json({ rows: flow.requests(req.user, req.query), counts: flow.counts(req.user) });
}));

// ---- Ongoing (Part 2): every card in the workshop, attended or not ----------------------------
const cardsOnly = (req, res, next) => (flow.sees(req.user, 'jobs') ? next() : res.status(403).json({ error: 'Your role has no view access to job cards' }));
router.get('/ongoing', cardsOnly, asyncHandler(async (req, res) => {
  if (clientName === 'postgres') return res.json(await jobFlowPg.ongoing(req.user, req.query));
  res.json(flow.ongoing(req.user, req.query));
}));
// Say why a card is not being worked on (JC-D5). Anyone allowed; the card must be within reach.
router.post('/jobs/:id/reason', cardsOnly, requireCap('jobs.reason'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (clientName === 'postgres') {
    return res.status(201).json(await jobFlowPg.setReason(req.user, id, req.body || {}));
  }
  const no = scope.jobRefusal(req.user, id);
  if (no) return res.status(403).json(no);
  flow.setReason(req.user, id, req.body || {});
  audit.record({ userId: req.user && req.user.id, entity: 'job_hold_reason', entityId: id, action: 'set_reason', after: req.body || {} });
  res.status(201).json(flow.attendanceOf(req.user, id));
}));

// ---- Finishing and Ready to close (Part 3): cards whose work is done, until they close ----------
// Closing, one card or many, goes through /api/jobs/:id/transition and /api/jobs/bulk-transition,
// which make the close check and the approval-limit check themselves.
router.get('/finishing', cardsOnly, asyncHandler(async (req, res) => {
  if (clientName === 'postgres') return res.json(await jobFlowPg.finishing(req.user, req.query));
  res.json(flow.finishing(req.user, req.query));
}));
router.get('/ready', cardsOnly, asyncHandler(async (req, res) => {
  if (clientName === 'postgres') return res.json(await jobFlowPg.ready(req.user, req.query));
  res.json(flow.ready(req.user, req.query));
}));
router.get('/blockers', cardsOnly, asyncHandler(async (req, res) => {
  if (clientName === 'postgres') return res.json(await jobFlowPg.blockers(req.user, req.query));
  res.json(jobBlockers.getBlockerSummary(req.user, req.query));
}));

const KIND = { jr: 'Job request', card: 'Job card', reopen: 'Reopen request' };
router.get('/requests/export.xlsx', asyncHandler(async (req, res) => {
  const rows = clientName === 'postgres'
    ? await jobFlowPg.requests(req.user, { ...req.query, limit: 5000 })
    : flow.requests(req.user, { ...req.query, limit: 5000 });
  await sendXlsx(res, `job-requests-${req.query.step || 'open'}.xlsx`, [{
    name: 'Requests',
    columns: [
      { header: 'Kind', key: 'kind', width: 14 }, { header: 'No', key: 'no', width: 16 }, { header: 'Date', key: 'date', width: 11 },
      { header: 'Vehicle', key: 'vehicle', width: 16 }, { header: 'Type', key: 'type', width: 9 }, { header: 'Work', key: 'description', width: 40 },
      { header: 'Asked by', key: 'requested_by', width: 16 }, { header: 'Waiting for', key: 'waiting_for', width: 30 },
      { header: 'Since', key: 'since', width: 11 }, { header: 'Days', key: 'days', width: 6 }, { header: 'Job card', key: 'job_no', width: 16 },
    ],
    rows: rows.map((r) => ({ ...r, kind: KIND[r.kind], vehicle: r.asset_reg || r.asset_code || '' })),
  }]);
}));

module.exports = router;
