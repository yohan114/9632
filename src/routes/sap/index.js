'use strict';

const express = require('express');
const router = express.Router();
const odataRouter = require('./odata');
const { getOpenApiSpec } = require('./spec');
const { requireSapAuth } = require('./auth');
const { asyncHandler } = require('../../lib/http');
const sapSync = require('../../lib/sap_sync');
const sapAnalytics = require('../../lib/sap_analytics');

// 1. Gateway Information & Health
router.get('/', requireSapAuth(), (_req, res) => {
  res.json({
    service: 'WorkshopOne SAP Integration Gateway',
    version: '1.0.0',
    standards: ['OData v4', 'OpenAPI 3.0.3', 'SAP API Style Guide 2025.01'],
    endpoints: {
      odataServiceDocument: '/api/sap/v1/odata/',
      odataMetadata: '/api/sap/v1/odata/$metadata',
      openApiSpec: '/api/sap/v1/openapi.json',
      health: '/api/sap/v1/healthz',
    },
    'x-sap-stateInfo': {
      state: 'active',
    },
  });
});

router.get('/healthz', (_req, res) => {
  res.json({
    status: 'UP',
    gateway: 'active',
    timestamp: new Date().toISOString(),
  });
});

// 2. OpenAPI 3.0 Specification
router.get('/openapi.json', requireSapAuth(), (_req, res) => {
  res.json(getOpenApiSpec());
});

// 3. SAP BTP MDI Sync & Queue Status
router.get('/sync/status', requireSapAuth(), asyncHandler(async (_req, res) => {
  res.json(await sapSync.getSyncStatusAsync());
}));

// 4. SAP Analytics, CDS & Datasphere Exporter
router.get('/analytics/datasphere-package', requireSapAuth(), asyncHandler(async (req, res) => {
  res.json(await sapAnalytics.extractDataspherePackageAsync(req.user));
}));

router.get('/analytics/cds-models', requireSapAuth(), (_req, res) => {
  res.type('text/plain').send(sapAnalytics.getCdsAnalyticalModels());
});

router.get('/analytics/hana-ddl', requireSapAuth(), (_req, res) => {
  res.type('text/plain').send(sapAnalytics.getHanaSqlScriptDdl());
});

// 5. Mount OData v4 engine
router.use('/odata', odataRouter);

module.exports = router;
