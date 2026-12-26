'use strict';

// Dashboard — read-only aggregates across every subsystem (PostgreSQL 16+).
// No requireModule gate: any authenticated user may see the dashboard, with
// financial figures and sensitive rollups gated per-field inside dashboardPostgres.

const express = require('express');
const dashboardPg = require('../db/repos/dashboardPostgres');
const { requireAuth } = require('../lib/auth');
const { asyncHandler } = require('../lib/http');

const router = express.Router();

router.use(requireAuth);

router.get('/overview', asyncHandler(async (req, res) => {
  res.json(await dashboardPg.getDashboardOverview(req.user));
}));

router.get('/workflow-monitor', asyncHandler(async (req, res) => {
  res.json(await dashboardPg.getWorkflowMonitor(req.user));
}));

router.get('/stores-controls', asyncHandler(async (req, res) => {
  res.json(await dashboardPg.getStoresControls(req.user));
}));

router.get('/live-stats', asyncHandler(async (req, res) => {
  res.json(await dashboardPg.getLiveStats(req.user));
}));

module.exports = router;
