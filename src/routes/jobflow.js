'use strict';

// Job Cards flow: Monitor, Requests, Ongoing, Finishing, Ready to close, and Blockers (PostgreSQL 16+).

const express = require('express');
const { asyncHandler, toInt } = require('../lib/http');
const { requireCap } = require('../lib/auth');
const { sendXlsx } = require('../lib/export');
const flow = require('../lib/jobs_flow');
const jobFlowPg = require('../db/repos/jobFlowPostgres');

const router = express.Router();

router.use((req, res, next) => (flow.sees(req.user, 'jobs') || flow.sees(req.user, 'jobrequests')
  ? next() : res.status(403).json({ error: 'Your role has no view access to job cards or job requests' })));

router.get('/monitor', asyncHandler(async (req, res) => {
  res.json(await jobFlowPg.monitor(req.user));
}));

router.get('/requests', asyncHandler(async (req, res) => {
  const [rows, counts] = await Promise.all([jobFlowPg.requests(req.user, req.query), jobFlowPg.counts(req.user)]);
  res.json({ rows, counts });
}));

const cardsOnly = (req, res, next) => (flow.sees(req.user, 'jobs') ? next() : res.status(403).json({ error: 'Your role has no view access to job cards' }));

router.get('/ongoing', cardsOnly, asyncHandler(async (req, res) => {
  res.json(await jobFlowPg.ongoing(req.user, req.query));
}));

router.post('/jobs/:id/reason', cardsOnly, requireCap('jobs.reason'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  res.status(201).json(await jobFlowPg.setReason(req.user, id, req.body || {}));
}));

router.get('/finishing', cardsOnly, asyncHandler(async (req, res) => {
  res.json(await jobFlowPg.finishing(req.user, req.query));
}));

router.get('/ready', cardsOnly, asyncHandler(async (req, res) => {
  res.json(await jobFlowPg.ready(req.user, req.query));
}));

router.get('/blockers', cardsOnly, asyncHandler(async (req, res) => {
  res.json(await jobFlowPg.blockers(req.user, req.query));
}));

const KIND = { jr: 'Job request', card: 'Job card', reopen: 'Reopen request' };
router.get('/requests/export.xlsx', asyncHandler(async (req, res) => {
  const rows = await jobFlowPg.requests(req.user, { ...req.query, limit: 5000 });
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
