'use strict';

const express = require('express');
const { requireCap } = require('../lib/auth');
const { asyncHandler, require_, toInt } = require('../lib/http');
const { sendXlsx } = require('../lib/export');
const permissions = require('../lib/permissions');
const { requireModule } = permissions;
const batchAPg = require('../db/repos/batchAPostgres');

const router = express.Router();

router.get('/', asyncHandler(async (req, res) => {
  const hasAccess = req.user && (req.user.roles.includes('admin') || permissions.meets(permissions.effectiveLevel(req.user, 'projects'), 'view'));
  res.json(await batchAPg.listProjects(req.user, req.query || {}, hasAccess));
}));

router.post('/', requireCap('projects.manage'), asyncHandler(async (req, res) => {
  require_(req.body, ['name']);
  const created = await batchAPg.createProject(req.user, req.body || {});
  res.status(201).json(created);
}));

router.get('/:id', requireModule('projects'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const detail = await batchAPg.getProjectDetail(req.user, id, req.query || {});
  if (!detail) return res.status(404).json({ error: 'Project not found' });
  res.json(detail);
}));

router.patch('/:id', requireCap('projects.manage'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const out = await batchAPg.updateProject(id, req.body || {});
  if (!out) return res.status(404).json({ error: 'Project not found' });
  res.json(out.after);
}));

router.get('/:id/cost', requireModule('projects'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const rows = await batchAPg.getProjectCost(req.user, id, req.query || {});
  if (req.query.format === 'xlsx') {
    return sendXlsx(res, 'project-cost.xlsx', [{
      name: 'By Month',
      columns: [
        { header: 'Month', key: 'month' }, { header: 'Labour', key: 'labour' },
        { header: 'Material', key: 'material' }, { header: 'Oil', key: 'oil' },
        { header: 'General', key: 'general' }, { header: 'External', key: 'external' },
        { header: 'Total', key: 'total' },
      ],
      rows,
    }]);
  }
  res.json(rows);
}));

router.get('/:id/sites', asyncHandler(async (req, res) => {
  res.json(await batchAPg.listProjectSites(toInt(req.params.id)));
}));

router.post('/:id/sites', requireCap('projects.manage'), asyncHandler(async (req, res) => {
  require_(req.body, ['name']);
  const id = toInt(req.params.id);
  res.status(201).json(await batchAPg.createProjectSite(id, req.body.name));
}));

module.exports = router;
