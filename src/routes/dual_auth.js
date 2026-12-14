'use strict';

const express = require('express');
const { get, all, run, tx } = require('../db');
const { requireAuth, requireCap } = require('../lib/auth');
const { asyncHandler, toInt, require_ } = require('../lib/http');
const dualAuth = require('../lib/dual_auth');
const audit = require('../lib/audit');
const batchAPg = require('../db/repos/batchAPostgres');

const router = express.Router();

router.use(requireAuth);

// 1. List pending Dual-Authorization requests
router.get('/pending', asyncHandler(async (req, res) => {
  if (batchAPg.isPg()) {
    const list = await batchAPg.listPendingDualAuth(req.user);
    return res.json({ total: list.length, requests: list });
  }
  const list = dualAuth.listPendingDualAuth(req.user);
  res.json({
    total: list.length,
    requests: list
  });
}));

// 2. Cryptographic Audit Ledger Integrity Verification
router.get('/integrity', requireCap('system.status', 'access.manage'), asyncHandler(async (req, res) => {
  if (batchAPg.isPg()) return res.json(await batchAPg.verifyLedgerIntegrity());
  const result = dualAuth.verifyLedgerIntegrity();
  res.json(result);
}));

// 3. Approve a Dual-Authorization Request (Enforces 4-Eyes Principle)
// Deciding someone else's 4-eyes request is itself privileged: it needs dual_auth.override.
router.post('/:id/approve', requireCap('dual_auth.override'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const note = req.body.note ? String(req.body.note).trim() : '';

  if (batchAPg.isPg()) {
    const out = await batchAPg.approveDualAuth(req.user, id, note);
    const { status, ...body } = out;
    return res.status(status).json(body);
  }

  const request = get('SELECT * FROM dual_auth_requests WHERE id = ?', id);
  if (!request) return res.status(404).json({ error: 'Request not found' });
  if (request.status !== 'PENDING') return res.status(400).json({ error: `Request already ${request.status}` });

  // 4-Eyes Guard: Cannot self-approve!
  if (Number(request.requested_by) === Number(req.user.id)) {
    return res.status(403).json({
      error: '4-Eyes Violation: The person who requested this action cannot approve it. An independent second manager must authorize this operation.'
    });
  }

  // A job is reopened from its job card and nowhere else: that path puts it back in the cost-report
  // month it was first closed in and records the reopen. A raw UPDATE of job_cards here skipped
  // both, so its cost moved to whatever month it was next closed in. The request stays PENDING.
  if (request.operation_type === 'job_reopen') {
    return res.status(409).json({
      error: 'Reopen this job from its job card (status change, or "Request reopen" when partial close is on). That keeps it in its original cost-report month. This request has not been applied.',
      job_id: request.entity_id,
    });
  }

  // Execute underlying action upon dual-approval
  let executionResult = null;
  tx(() => {
    dualAuth.approveDualAuthRequest(id, req.user.id, note);

    // Apply operation based on type
    if (request.operation_type === 'stock_scrap') {
      if (request.entity_type === 'tool') {
        run("UPDATE tools SET status = 'scrapped', updated_at = datetime('now') WHERE id = ?", request.entity_id);
      } else if (request.entity_type === 'battery') {
        run("UPDATE batteries SET state = 'scrapped', updated_at = datetime('now') WHERE id = ?", request.entity_id);
      }
      executionResult = { scrapped_entity: request.entity_type, id: request.entity_id };
    }
  });

  res.json({
    ok: true,
    message: 'Dual-authorization granted. Action executed.',
    request_id: id,
    executionResult
  });
}));

// 4. Reject a Dual-Authorization Request
router.post('/:id/reject', requireCap('dual_auth.override'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const note = req.body.note ? String(req.body.note).trim() : 'Rejected by second reviewer';

  if (batchAPg.isPg()) {
    const out = await batchAPg.rejectDualAuth(req.user, id, note);
    const { status, ...body } = out;
    return res.status(status).json(body);
  }

  const request = get('SELECT * FROM dual_auth_requests WHERE id = ?', id);
  if (!request) return res.status(404).json({ error: 'Request not found' });
  if (request.status !== 'PENDING') return res.status(400).json({ error: `Request already ${request.status}` });

  if (Number(request.requested_by) === Number(req.user.id)) {
    return res.status(403).json({ error: 'Cannot reject your own request. Cancel it instead.' });
  }

  dualAuth.rejectDualAuthRequest(id, req.user.id, note);
  res.json({ ok: true, message: 'Request rejected', request_id: id });
}));

// 5. Multi-Workshop Cluster Assignment
router.get('/users/:userId/workshops', requireCap('users.manage', 'access.manage'), asyncHandler(async (req, res) => {
  const userId = toInt(req.params.userId);
  if (batchAPg.isPg()) {
    const workshops = await batchAPg.workshopsForUser(userId);
    return res.json({ user_id: userId, workshops });
  }
  const workshops = dualAuth.workshopsForUser(userId);
  res.json({ user_id: userId, workshops });
}));

router.post('/users/:userId/workshops', requireCap('users.manage', 'access.manage'), asyncHandler(async (req, res) => {
  const userId = toInt(req.params.userId);
  const workshopIds = Array.isArray(req.body.workshop_ids) ? req.body.workshop_ids.map(Number).filter(Boolean) : [];
  const primaryId = toInt(req.body.primary_workshop_id) || (workshopIds[0] || null);
  if (batchAPg.isPg()) {
    const workshops = await batchAPg.setUserWorkshops(userId, workshopIds, primaryId);
    return res.json({ ok: true, user_id: userId, workshops });
  }
  const rules = require('../lib/access_rules');
  rules.assertNotSelf(req.user, userId);
  rules.assertCanManageUser(req.user, userId);

  const multidb = require('../db/multidb');
  if (multidb.isMultiDb()) {
    const cDb = multidb.getCoreDb();
    dualAuth.initDualAuthTables(cDb);
    cDb.transaction(() => {
      cDb.prepare('DELETE FROM user_workshops WHERE user_id = ?').run(userId);
      for (const wsId of workshopIds) {
        cDb.prepare(
          `INSERT INTO user_workshops (user_id, workshop_id, is_primary) VALUES (?, ?, ?)`
        ).run(userId, wsId, wsId === primaryId ? 1 : 0);
      }
      if (primaryId) {
        cDb.prepare('UPDATE users SET workshop_id = ? WHERE id = ?').run(primaryId, userId);
      }
    })();
  } else {
    tx(() => {
      run('DELETE FROM user_workshops WHERE user_id = ?', userId);
      for (const wsId of workshopIds) {
        run(
          `INSERT INTO user_workshops (user_id, workshop_id, is_primary) VALUES (?, ?, ?)`,
          userId, wsId, wsId === primaryId ? 1 : 0
        );
      }
      if (primaryId) {
        run('UPDATE users SET workshop_id = ? WHERE id = ?', primaryId, userId);
      }
    });
  }

  audit.record({
    userId: req.user.id,
    entity: 'user_workshops',
    entityId: userId,
    action: 'cluster_assign',
    after: { workshopIds, primaryId }
  });

  res.json({ ok: true, user_id: userId, workshops: dualAuth.workshopsForUser(userId) });
}));

module.exports = router;
