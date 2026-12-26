'use strict';

const express = require('express');
const reconciliation = require('../services/reconciliation');
const router = express.Router();

router.get('/api/reconciliation/status', async (_req, res) => {
  try {
    res.json(await reconciliation.runFullReconciliationAsync());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/api/reconciliation/completeness', async (_req, res) => {
  try {
    res.json(await reconciliation.checkCompletenessAsync());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/api/reconciliation/inventory', async (_req, res) => {
  try {
    res.json(await reconciliation.reconcileInventoryAsync());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/api/reconciliation/ar', async (_req, res) => {
  try {
    res.json(await reconciliation.reconcileAccountsReceivableAsync());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/api/reconciliation/ap', async (_req, res) => {
  try {
    res.json(await reconciliation.reconcileAccountsPayableAsync());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
