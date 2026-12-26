'use strict';

/**
 * Integrated Hydraulic Hose Repair & Smart Billing Subsystem for WorkshopOne (:1949).
 *
 * Mounts at `/api/hydraulic` inside `src/server.js`:
 *   - Reuses WorkshopOne's single sign-on cookie (`wo_session_1949`), MFA, idle timeout,
 *     CSRF originGuard, and Access Control Matrix (`hydraulic` section + `hydraulic.*` caps).
 *   - Rewrites mounted paths (`/invoices/...` -> `/api/invoices/...`) so all 17 Hydraulic
 *     feature routers and the default-deny `endpointAuthorization` policy registry run
 *     unchanged with zero API namespace collisions against WorkshopOne.
 *   - Preserves Hydraulic's cost/margin `fieldScrubber`, SHA-256 hash-chained Labour Bill
 *     approvals, 7 SQLite immutability triggers, and double-entry General Ledger.
 */

const express = require('express');
const connection = require('./db');
const { migrateToLatest } = require('./migrate');
const { auditMiddleware } = require('./lib/audit');
const { authorizeEndpoint, fieldScrubber } = require('./lib/endpointAuthorization');
const { attachBridgedUser, bridgeAuthRouter } = require('./authBridge');
const labourBills = require('./services/labourBills');
const permissions = require('../lib/permissions');
const { hasCap } = require('../lib/auth');
const { allowSameOriginFraming } = require('../lib/security');
const emitter = require('../lib/emitter');
const { asyncHandler } = require('../lib/http');
const hydraulicRepo = require('../db/repos/hydraulicRepo');

const router = express.Router();

// 1. Path traversal guard + transparent /api prefix restoration so all Hydraulic
//    routers & default-deny POLICIES regexes work identically under /api/hydraulic/*.
router.use((req, res, next) => {
  const rawUrl = String(req.url || '/');
  if (rawUrl.includes('/..') || rawUrl.includes('../') || /%2e%2e/i.test(rawUrl)) {
    return res.status(403).json({
      error: 'Access denied: invalid path traversal detected.',
      code: 'PATH_TRAVERSAL_DETECTED',
    });
  }
  if (!rawUrl.startsWith('/api/') && rawUrl !== '/api') {
    req.url = '/api' + (rawUrl.startsWith('/') ? rawUrl : '/' + rawUrl);
  }
  next();
});

// 2. Attach bridged actor from WorkshopOne's authenticated session.
router.use(attachBridgedUser);

// 3. Health check scoped under /api/hydraulic/health
router.get('/api/health', asyncHandler(async (_req, res) => {
  try {
    const ok = await hydraulicRepo.healthCheck();
    res.json({
      ok,
      status: ok ? 'ok' : 'degraded',
      subsystem: 'hydraulic',
      database: ok ? 'connected' : 'degraded',
    });
  } catch (err) {
    res.status(503).json({ ok: false, status: 'error', subsystem: 'hydraulic', error: err.message });
  }
}));

// 4. Unified auth/status, sessions, logout, and read-only users roster.
//    `/api/auth/status` stays readable by any signed-in WorkshopOne user so the UI
//    can clearly show a "No Hydraulic Access" screen instead of a generic error.
router.use((req, res, next) => {
  if (req.path === '/api/auth/status' || req.path === '/api/auth/logout' || req.path === '/api/health') {
    return next();
  }
  const w1User = req.w1User || req.user;
  if (!w1User) return res.status(401).json({ error: 'Authentication required', code: 'UNAUTHENTICATED' });
  const allowed = Boolean(
    (w1User.roles && w1User.roles.includes('admin')) ||
    permissions.reaches(w1User, 'hydraulic') ||
    hasCap(w1User, 'hydraulic.view')
  );
  if (!allowed) {
    return res.status(403).json({
      error: 'Your WorkshopOne account does not have access to the Hydraulic Hose Shop module.',
      code: 'FORBIDDEN_MODULE_ACCESS',
    });
  }
  return next();
});

// 5. Default-deny endpoint policy gate (evaluated against WorkshopOne capabilities)
router.use(authorizeEndpoint);

// 6. Sensitive cost & margin field scrubber (strips UnitCostAtBilling/Cost/MarginPercent
//    unless the user holds `hydraulic.inventory.cost.view`)
router.use(fieldScrubber);

// 7. Allow same-origin framing strictly on printable HTML report/invoice sheets
router.use((req, res, next) => {
  if (
    req.method === 'GET' && (
      /^\/api\/invoices\/\d+\/(html|pdf)$/.test(req.path) ||
      req.path === '/api/invoices/bulk-html' ||
      req.path === '/api/job-profit/html' ||
      req.path === '/api/job-profit/pdf' ||
      /^\/api\/labour-bills\/summary\/(html|pdf)$/.test(req.path) ||
      /^\/api\/labour-bills\/\d+\/(html|pdf)$/.test(req.path)
    )
  ) {
    allowSameOriginFraming(res);
  }
  next();
});

// 8. Audit trail + live Socket.IO broadcast on successful mutations
router.use(auditMiddleware(connection));
router.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  res.on('finish', () => {
    if (res.statusCode >= 200 && res.statusCode < 300) {
      const payload = { path: req.path, method: req.method, at: new Date().toISOString() };
      emitter.emit('hydraulic_updated', payload);
      if (req.path.startsWith('/api/labour-bills')) {
        emitter.emit('hydraulic_labour_bill_updated', payload);
      }
      emitter.emit('dashboard_refresh', { source: 'hydraulic' });
    }
  });
  next();
});

// 9. Unified auth/users bridge + optional asset-bridge routes + all 17 operational routers
router.use(bridgeAuthRouter);

// Asset bridge router (loaded lazily if present; populated in Phase 5)
try {
  const assetBridge = require('./assetBridge');
  if (assetBridge && assetBridge.router) router.use(assetBridge.router);
} catch (_) {}

router.use(require('./routes/inventory'));
router.use(require('./routes/invoices'));
router.use(require('./routes/suppliers'));
router.use(require('./routes/customers'));
router.use(require('./routes/payments'));
router.use(require('./routes/reports'));
router.use(require('./routes/finance'));
router.use(require('./routes/jobProfit'));
router.use(require('./routes/pricing'));
router.use(require('./routes/ledger'));
router.use(require('./routes/procurement'));
router.use(require('./routes/jobs'));
router.use(require('./routes/controls'));
router.use(require('./routes/credits'));
router.use(require('./routes/reconciliation'));
router.use(require('./routes/labourBills'));

let _initialized = false;

async function init(opts = {}) {
  if (_initialized) return;
  if (hydraulicRepo.isPg()) {
    // PostgreSQL hydraulic schema is managed by src/db/postgres_migrate.js;
    // reset metadata cache so newly applied PG migrations (001..004) are visible immediately.
    if (typeof connection.resetMetaCache === 'function') connection.resetMetaCache();
    _initialized = true;
    return;
  }
  const { baseline, migrations } = await migrateToLatest(connection, {
    backup: opts.backup !== false,
    log: opts.log || ((m) => console.log('  [hydraulic]', m)),
  });
  if (baseline && baseline.failed && baseline.failed.length) {
    console.warn('[hydraulic] Baseline warnings:', baseline.failed.map((f) => `${f.name}: ${f.error}`).join('; '));
  }
  if (migrations && migrations.applied && migrations.applied.length) {
    console.log('[hydraulic] Migrations applied:', migrations.applied.join(', '));
  }
  if (migrations && migrations.drifted && migrations.drifted.length) {
    console.warn('[hydraulic] Migration checksum drift:', migrations.drifted.map((d) => `${d.version} ${d.name}`).join(', '));
  }

  // Sync canonical Machine <-> WorkshopOne asset links if bridge module is installed
  try {
    const assetBridge = require('./assetBridge');
    if (assetBridge && typeof assetBridge.autoSyncMachineLinks === 'function') {
      assetBridge.autoSyncMachineLinks();
    }
    if (assetBridge && typeof assetBridge.backfillUnlinkedInternalInvoices === 'function') {
      assetBridge.backfillUnlinkedInternalInvoices();
    }
  } catch (e) {
    console.warn('[hydraulic] Asset bridge auto-sync warning:', e.message);
  }

  // Start automated labour bill trigger evaluator (disabled in unit tests unless requested)
  if (opts.startSchedulers !== false && process.env.NODE_ENV !== 'test') {
    try {
      const trig = await labourBills.evaluateTriggers({ actor: 'system' });
      if (trig && trig.triggered) {
        console.log(`[hydraulic] Labour Bill Auto-Generated: ${trig.billNo} (${trig.triggerReason}) — Rs. ${trig.totalAmount} across ${trig.jobCount} jobs.`);
      }
      labourBills.startLabourBillScheduler();
    } catch (e) {
      console.warn('[hydraulic] Labour bill scheduler warning:', e.message);
    }
  }
  _initialized = true;
}

function shutdown() {
  try { labourBills.stopLabourBillScheduler(); } catch (_) {}
  try { connection.close(); } catch (_) {}
}

module.exports = {
  router,
  init,
  shutdown,
  connection,
};
