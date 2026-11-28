'use strict';

/**
 * CSP-clean screen-only Print / Save-as-PDF toolbar for server-rendered Hydraulic HTML sheets.
 * Uses `data-print` / `data-close-window` handled by `/js/dom-actions.js` (zero inline onclick).
 */

function wantsBrowserHtml(req) {
  const accept = String((req && req.headers && req.headers.accept) || '');
  return accept.includes('text/html');
}

function injectPrintToolbar(html, title = 'Print / Save as PDF') {
  const safeTitle = String(title || 'Print Preview')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  const styleBlock = `
<style>
  .wo-hyd-print-bar {
    position: sticky;
    top: 0;
    z-index: 999;
    background: #1e293b;
    color: #fff;
    padding: 10px 20px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
    font-size: 13px;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.18);
  }
  .wo-hyd-print-bar .wo-hyd-bar-title { font-weight: 700; display: flex; align-items: center; gap: 8px; }
  .wo-hyd-print-bar .wo-hyd-bar-hint { color: #cbd5e1; font-size: 11.5px; font-weight: 400; }
  .wo-hyd-print-bar .wo-hyd-bar-actions { display: flex; align-items: center; gap: 8px; }
  .wo-hyd-print-btn {
    background: #4f46e5;
    color: #fff;
    border: none;
    padding: 7px 14px;
    border-radius: 7px;
    font-weight: 600;
    font-size: 12.5px;
    cursor: pointer;
  }
  .wo-hyd-print-btn:hover { background: #4338ca; }
  .wo-hyd-close-btn {
    background: transparent;
    color: #e2e8f0;
    border: 1px solid #475569;
    padding: 7px 12px;
    border-radius: 7px;
    font-weight: 500;
    font-size: 12.5px;
    cursor: pointer;
  }
  .wo-hyd-close-btn:hover { background: #334155; color: #fff; }
  @media print { .wo-hyd-print-bar { display: none !important; } }
</style>`;

  const barHtml = `
<div class="wo-hyd-print-bar">
  <div class="wo-hyd-bar-title">
    <span>${safeTitle}</span>
    <span class="wo-hyd-bar-hint">Tip: Choose "Save as PDF" in the print dialog</span>
  </div>
  <div class="wo-hyd-bar-actions">
    <button type="button" class="wo-hyd-print-btn" data-print>Print / Save PDF</button>
    <button type="button" class="wo-hyd-close-btn" data-close-window>Close</button>
  </div>
</div>`;

  let out = String(html || '');
  if (/<\/head>/i.test(out)) {
    out = out.replace(/<\/head>/i, `${styleBlock}\n</head>`);
  }
  if (/<body[^>]*>/i.test(out)) {
    out = out.replace(/<body[^>]*>/i, (m) => `${m}\n${barHtml}`);
  }
  if (/<\/body>/i.test(out) && !out.includes('/js/dom-actions.js')) {
    out = out.replace(/<\/body>/i, '  <script src="/js/dom-actions.js"></script>\n</body>');
  }
  return out;
}

module.exports = { wantsBrowserHtml, injectPrintToolbar };
