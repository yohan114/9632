'use strict';

/**
 * Post-boot API & UI smoke test for WorkshopOne staging (:3401) or production verification.
 * Exits 0 only if every checked endpoint returns an expected non-5xx status and valid payload.
 *
 * Env:
 *   SMOKE_URL=http://127.0.0.1:3401
 *   SMOKE_USERNAME=...   (optional; enables authenticated module checks)
 *   SMOKE_PASSWORD=...   (optional)
 *   SMOKE_COOKIE=...     (optional; alternative to username/password when MFA is enabled)
 *   SMOKE_PROJECT_ID=38  (optional; Galagedara CEP-03F project id for running-charts check)
 *   SMOKE_MONTH=2026-11  (optional)
 */

const BASE_URL = (process.env.SMOKE_URL || 'http://127.0.0.1:3401').replace(/\/+$/, '');
const PROJECT_ID = process.env.SMOKE_PROJECT_ID || '38';
const YEAR_MONTH = process.env.SMOKE_MONTH || '2026-11';

let cookie = process.env.SMOKE_COOKIE || '';

async function req(method, urlPath, body) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE_URL}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const sc of setCookies) {
    const kv = sc.split(';')[0];
    if (kv && kv.startsWith('wo_session=')) cookie = kv;
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, ok: res.ok, json, text };
}

function assertCheck(name, ok, detail) {
  if (!ok) {
    console.error(`  FAIL  ${name}: ${detail}`);
    process.exitCode = 1;
    return false;
  }
  console.log(`  PASS  ${name}${detail ? ` (${detail})` : ''}`);
  return true;
}

(async () => {
  console.log(`=== WorkshopOne Smoke Test: ${BASE_URL} ===`);

  // 1. Public health & frontend HTML checks
  const health = await req('GET', '/api/health');
  assertCheck('GET /api/health', health.status === 200 && health.json && health.json.ok === true, `HTTP ${health.status}`);

  const indexHtml = await req('GET', '/');
  assertCheck('GET / (index.html)', indexHtml.status === 200 && /WorkshopOne/i.test(indexHtml.text), `HTTP ${indexHtml.status}`);

  const unauthMe = await req('GET', '/api/auth/me');
  if (!cookie) {
    assertCheck('Auth gate active on /api/auth/me', unauthMe.status === 401, `HTTP ${unauthMe.status}`);
  }

  // 2. Optional authenticated checks
  const username = process.env.SMOKE_USERNAME;
  const password = process.env.SMOKE_PASSWORD;
  if (!cookie && username && password) {
    const login = await req('POST', '/api/auth/login', { username, password });
    if (login.json && login.json.mfaRequired) {
      console.log('  SKIP  Authenticated checks (account has MFA enabled — pass SMOKE_COOKIE to test protected routes)');
      return;
    }
    if (!assertCheck('POST /api/auth/login', login.status === 200 && Boolean(cookie), `HTTP ${login.status}`)) {
      return;
    }
  }

  if (!cookie) {
    console.log('  INFO  Set SMOKE_USERNAME/SMOKE_PASSWORD or SMOKE_COOKIE to also test protected API endpoints.');
    return;
  }

  const protectedChecks = [
    ['GET /api/auth/me', '/api/auth/me', (r) => r.status === 200 && r.json && r.json.username],
    ['GET /api/assets?limit=5', '/api/assets?limit=5', (r) => r.status === 200 && Array.isArray(r.json)],
    ['GET /api/fuel/tanks', '/api/fuel/tanks', (r) => r.status === 200],
    ['GET /api/fuel/issues?limit=5', '/api/fuel/issues?limit=5', (r) => r.status === 200],
    ['GET /api/fuel/alerts', `/api/fuel/alerts?month=${encodeURIComponent(YEAR_MONTH)}`, (r) => r.status === 200 && r.json && Array.isArray(r.json.alerts)],
    ['GET /api/running-charts/meta', '/api/running-charts/meta', (r) => r.status === 200 && r.json && Array.isArray(r.json.projects)],
    [
      `GET /api/running-charts (${YEAR_MONTH})`,
      `/api/running-charts?project_id=${encodeURIComponent(PROJECT_ID)}&month=${encodeURIComponent(YEAR_MONTH)}&limit=5`,
      (r) => r.status === 200 && r.json && Array.isArray(r.json.entries),
    ],
    ['GET /api/meters?limit=5', '/api/meters?limit=5', (r) => r.status === 200 && Array.isArray(r.json)],
    ['GET /api/job-cards?limit=5', '/api/job-cards?limit=5', (r) => r.status === 200],
    ['GET /api/stores/items?limit=5', '/api/stores/items?limit=5', (r) => r.status === 200],
  ];

  for (const [label, urlPath, checkFn] of protectedChecks) {
    const r = await req('GET', urlPath);
    const ok = r.status < 500 && Boolean(checkFn(r));
    assertCheck(label, ok, `HTTP ${r.status}`);
  }
})().catch((err) => {
  console.error('SMOKE_TEST_FATAL:', err.message);
  process.exit(1);
});
