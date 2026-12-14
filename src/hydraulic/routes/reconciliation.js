'use strict';

const express = require('express');
const connection = require('../db');
const reconciliation = require('../services/reconciliation');
const hydPg = require('../../db/repos/hydraulicExtraPostgres');
const router = express.Router();

router.get('/api/reconciliation/status', async (req, res) => {
  try {
    if (hydPg.isPg()) return res.json(await hydPg.runFullReconciliation());
    const report = reconciliation.runFullReconciliation(connection._db);
    res.json(report);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/api/reconciliation/completeness', async (req, res) => {
  try {
    if (hydPg.isPg()) return res.json(await hydPg.checkCompleteness());
    const completeness = reconciliation.checkCompleteness(connection._db);
    res.json(completeness);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/api/reconciliation/inventory', async (req, res) => {
  try {
    if (hydPg.isPg()) return res.json(await hydPg.reconcileInventory());
    const inv = reconciliation.reconcileInventory(connection._db);
    res.json(inv);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/api/reconciliation/ar', async (req, res) => {
  try {
    if (hydPg.isPg()) return res.json(await hydPg.reconcileAR());
    const ar = reconciliation.reconcileAccountsReceivable(connection._db);
    res.json(ar);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/api/reconciliation/ap', async (req, res) => {
  try {
    if (hydPg.isPg()) return res.json(await hydPg.reconcileAP());
    const ap = reconciliation.reconcileAccountsPayable(connection._db);
    res.json(ap);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
