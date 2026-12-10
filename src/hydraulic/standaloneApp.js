'use strict';

/**
 * Standalone Express wrapper around the Hydraulic routers, used strictly by
 * the ported Hydraulic subsystem test suite (`test/hydraulic/*.test.js`) to
 * verify full parity on WorkshopOne's Express 4 + better-sqlite3 runtime.
 *
 * Production traffic inside WorkshopOne :1949 uses `src/hydraulic/index.js`
 * mounted at `/api/hydraulic` with unified WorkshopOne auth & RBAC.
 */

const express = require('express');
const connection = require('./db');
const { auditMiddleware } = require('./lib/audit');
const { router: authRouter, requireAuth, viewerReadOnlyGuard } = require('./routes/auth');
const { authorizeEndpoint, fieldScrubber } = require('./lib/endpointAuthorization');

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const pair of cookieHeader.split(';')) {
    const idx = pair.indexOf('=');
    if (idx !== -1) {
      const k = pair.slice(0, idx).trim();
      const v = pair.slice(idx + 1).trim();
      try { cookies[k] = decodeURIComponent(v); } catch (_) { cookies[k] = v; }
    }
  }
  return cookies;
}

app.use((req, _res, next) => {
  req.cookies = parseCookies(req.headers.cookie);
  next();
});

app.use((req, res, next) => {
  if (!req.path.startsWith('/api/')) return next();
  if (req.path === '/api/auth/login' || req.path === '/api/auth/status' || req.path === '/api/auth/logout' || req.path === '/api/health') return next();
  return requireAuth(req, res, next);
});

app.use(authorizeEndpoint);
app.use(fieldScrubber);
app.use(viewerReadOnlyGuard);
app.use(auditMiddleware(connection));

app.get('/api/health', (_req, res) => {
  try {
    const row = connection._db.prepare('SELECT 1 AS ok').get();
    res.json({ status: 'ok', database: row && row.ok === 1 ? 'connected' : 'degraded' });
  } catch (err) {
    res.status(503).json({ status: 'error', database: 'disconnected', error: err.message });
  }
});

app.use(authRouter);
app.use(require('./routes/inventory'));
app.use(require('./routes/invoices'));
app.use(require('./routes/suppliers'));
app.use(require('./routes/customers'));
app.use(require('./routes/payments'));
app.use(require('./routes/reports'));
app.use(require('./routes/finance'));
app.use(require('./routes/users'));
app.use(require('./routes/jobProfit'));
app.use(require('./routes/pricing'));
app.use(require('./routes/ledger'));
app.use(require('./routes/procurement'));
app.use(require('./routes/jobs'));
app.use(require('./routes/controls'));
app.use(require('./routes/credits'));
app.use(require('./routes/reconciliation'));
app.use(require('./routes/labourBills'));

module.exports = { app };
