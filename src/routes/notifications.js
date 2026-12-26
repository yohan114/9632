'use strict';

// ===========================================================================
// Real-Time Privilege/Permission-Scoped Notification Center API (PostgreSQL 16+)
// ===========================================================================

const express = require('express');
const { requireAuth } = require('../lib/auth');
const { asyncHandler } = require('../lib/http');
const dashboardPg = require('../db/repos/dashboardPostgres');

const router = express.Router();

router.use(requireAuth);

router.get('/', asyncHandler(async (req, res) => {
  res.json(await dashboardPg.getNotifications(req.user));
}));

router.get('/nav-badges', asyncHandler(async (req, res) => {
  res.json(await dashboardPg.getNavBadges(req.user));
}));

router.post('/read', asyncHandler(async (req, res) => {
  const keys = Array.isArray(req.body.keys)
    ? req.body.keys
    : (req.body.key ? [req.body.key] : []);
  const marked = await dashboardPg.markNotificationsRead(req.user.id, keys);
  res.json({ ok: true, marked });
}));

router.post('/read-all', asyncHandler(async (req, res) => {
  const current = await dashboardPg.getNotifications(req.user);
  const marked = await dashboardPg.markNotificationsRead(req.user.id, current.notifications.map((n) => n.key));
  res.json({ ok: true, marked });
}));

module.exports = router;
