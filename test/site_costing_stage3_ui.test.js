'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const UI_FILES = [
  'public/modules/cost_teardown.js',
  'public/modules/fleet_profitability.js',
  'public/modules/vehicle_costing.js',
  'public/app.js',
  'public/sw.js',
];

test('Stage 3 UI: all upgraded frontend JS files parse cleanly with zero syntax errors', () => {
  for (const rel of UI_FILES) {
    const src = readText(rel);
    assert.doesNotThrow(() => new vm.Script(src, { filename: rel }), `${rel} must parse cleanly`);
  }
});

test('Stage 3 UI: zero CSP violations (inline handlers, javascript: URLs, inline scripts) in upgraded files', () => {
  const INLINE_HANDLER = /[\s"'`]on[a-z]+=["'`$\\]/;
  const JS_URL = /javascript:/i;
  for (const rel of [...UI_FILES, 'public/index.html']) {
    const src = readText(rel);
    assert.equal(INLINE_HANDLER.test(src), false, `${rel} must not contain inline event handlers`);
    assert.equal(JS_URL.test(src), false, `${rel} must not contain javascript: URLs`);
  }
});

test('Stage 3 UI: Cost Teardown supports independent Site & Section filters, Site Context Banner, Transferred-Out badges, and Single-Vehicle site slicing', () => {
  const src = readText('public/modules/cost_teardown.js');
  const css = readText('public/styles.css');

  // Independent Site + Section controls and URL param handling
  assert.match(src, /id="ct_project_select"/);
  assert.match(src, /id="ct_section_select"/);
  assert.match(src, /sp\.get\('project_id'\)\s*\|\|\s*sp\.get\('site_id'\)/);
  // Always forward project_id regardless of groupBy
  assert.match(src, /if \(state\.projectId\) p\.set\('project_id', state\.projectId\)/);

  // Site Context Banner (Invalid, Empty Site Historical, Zero Activity, Active Site)
  assert.match(src, /id="ct_site_banner"/);
  assert.match(src, /function renderSiteContextBanner\(data\)/);
  assert.match(src, /Empty Site Today \(0 Current\)/);
  assert.match(src, /Invalid Site Filter:/);
  assert.match(src, /Zero Financial Activity/);

  // Site-wise Empty Site Historical badge + Vehicle-wise Current vs Transferred-Out + Multi-Site
  assert.match(src, /Empty Site \(Historical\)/);
  assert.match(src, /data-ct-sitest="TRANSFERRED_OUT"/);
  assert.match(src, /Transferred Out \/ Historical/);
  assert.match(src, /Current at Site/);
  assert.match(src, /multi_site_in_period/);

  // Single-Vehicle Deep Teardown site slicing + site_breakdown + itemized Site column
  assert.match(src, /if \(state\.projectId && state\.vehicleSiteScope === 'site'\)/);
  assert.match(src, /data-vd-sitescope="site"/);
  assert.match(src, /data-vd-sitescope="all"/);
  assert.match(src, /vd\.site_breakdown/);
  assert.match(src, /data-vd-pick-site=/);
  assert.match(src, /projectId:\s*activeSiteSliceId/);

  // Final Reports tab independent site & section filters
  assert.match(src, /id="ct_rpt_project"/);
  assert.match(src, /id="ct_rpt_section"/);

  // Dark-mode-safe CSS classes present
  assert.match(css, /\.ct-site-banner\s*\{/);
  assert.match(css, /\.ct-site-badge\.transferred\s*\{/);
  assert.match(css, /\.ct-site-badge\.current\s*\{/);
  assert.match(css, /\.ct-site-badge\.multisite\s*\{/);
  assert.match(css, /\.ct-site-split-strip\s*\{/);
});

test('Stage 3 UI: Services module has Site filter, Site column, and point-in-time Site auto-fill on Add/Edit form', () => {
  const src = readText('public/app.js');
  assert.match(src, /id="sproj"/);
  assert.match(src, /if \(projId\) p\.set\('project_id', projId\)/);
  assert.match(src, /id="svc_project_id"/);
  assert.match(src, /id="svc_site_hint"/);
  assert.match(src, /\/filters\/resolve-site\?/);
  assert.match(src, /project_id:\s*qs\('#svc_project_id', c\)/);
  assert.match(src, /id="svc_site_redetect"/);
});

test('Stage 3 UI: Fleet Profitability, Vehicle Costing, and Project Detail support site filters, historical transferred-out badges, and Cost Teardown links', () => {
  const fp = readText('public/modules/fleet_profitability.js');
  assert.match(fp, /id="pl_filter_project"/);
  assert.match(fp, /id="pl_site_banner"/);
  assert.match(fp, /params\.set\('project_id', projectId\)/);
  assert.match(fp, /r\.isTransferredOut/);
  assert.match(fp, /r\.serviceCostCents/);

  const vc = readText('public/modules/vehicle_costing.js');
  assert.match(vc, /id="costing_filter_project"/);
  assert.match(vc, /qStr\.set\('project_id', selectedProjectId\)/);
  assert.match(vc, /v\.is_transferred_out/);
  assert.match(vc, /totals\.total_service_cost/);
  assert.match(vc, /id="vc_site_clear"/);

  const app = readText('public/app.js');
  assert.match(app, /p\.site_cost_summary/);
  assert.match(app, /p\.historical_assets/);
  assert.match(app, /Historical \/ Transferred-Out Vehicles/);
  assert.match(app, /#\/teardown\?group_by=project&project_id=\$\{p\.project\.id\}&mode=year/);
});

test('Stage 3 UI: index.html and sw.js cache-bust version tokens stay in sync (v25+)', () => {
  const html = readText('public/index.html');
  const sw = readText('public/sw.js');
  const m = sw.match(/const CACHE = 'workshopone-v(\d+)';/);
  assert.ok(m, 'sw.js must declare workshopone-v<N> cache version');
  const v = Number(m[1]);
  assert.ok(v >= 25, `Expected sw.js cache version >= 25, got v${v}`);
  assert.ok(html.includes(`/styles.css?v=${v}`), `styles.css must use ?v=${v}`);
  assert.ok(html.includes(`/app.js?v=${v}`), `app.js must use ?v=${v}`);
  assert.ok(html.includes(`/modules/cost_teardown.js?v=${v}`), `cost_teardown.js must use ?v=${v}`);
  assert.ok(html.includes(`/modules/fleet_profitability.js?v=${v}`), `fleet_profitability.js must use ?v=${v}`);
  assert.ok(html.includes(`/modules/vehicle_costing.js?v=${v}`), `vehicle_costing.js must use ?v=${v}`);
  assert.equal(html.includes('?v=23'), false, 'index.html should not retain stale ?v=23 tokens');
  assert.equal(html.includes('?v=24'), false, 'index.html should not retain stale ?v=24 tokens');
});
