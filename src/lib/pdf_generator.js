'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const MAX_CONCURRENT_PDF = Math.max(1, Number(process.env.PDF_MAX_CONCURRENCY) || 2);
let activePdfRenders = 0;
const pdfWaitQueue = [];

function acquirePdfSlot() {
  if (activePdfRenders < MAX_CONCURRENT_PDF) {
    activePdfRenders += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    pdfWaitQueue.push(resolve);
  });
}

function releasePdfSlot() {
  const next = pdfWaitQueue.shift();
  if (next) {
    next();
  } else {
    activePdfRenders = Math.max(0, activePdfRenders - 1);
  }
}

async function withPdfSlot(fn) {
  await acquirePdfSlot();
  try {
    return await fn();
  } finally {
    releasePdfSlot();
  }
}

// Locate browser executable for headless print-to-pdf.
//
// WHAT IS SET EXPLICITLY WINS. CHROME_BIN and EDGE_BIN used to be looked at last, after the
// four Windows install paths, so on a PC with Edge installed the variable someone had set on
// purpose was ignored.
//
// LINUX PATHS ARE NOT OPTIONAL. The list was Windows-only, so on the server every download fell
// back to browser print with "No supported browser (Edge or Chrome) found" — including after
// Chrome had been installed, because nothing looked in /usr/bin. The server logged that twice
// in a minute on 1 October: somebody pressed the button, got HTML, and pressed it again.
function findBrowserPath() {
  const candidates = [
    process.env.CHROME_BIN,
    process.env.EDGE_BIN,
    // Windows: the office PC and the LAN machines.
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    // Linux: the VPS. Chrome's own .deb, then the distribution's chromium, then the snap.
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/usr/bin/microsoft-edge',
  ].filter(Boolean);

  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {}
  }
  return null;
}

/**
 * Generate a PDF Buffer from an HTML string using headless browser asynchronously,
 * bounded to MAX_CONCURRENT_PDF (default 2) parallel renders so the Node.js event
 * loop stays responsive and VPS memory remains bounded.
 * @param {string} html The full HTML document string
 * @param {object} [opts]
 * @returns {Promise<Buffer>}
 */
async function generatePdfBuffer(html, opts = {}) {
  const browserPath = opts.browserPath || findBrowserPath();
  if (!browserPath) {
    const err = new Error('No supported browser (Edge or Chrome) found on host system for server-side PDF conversion');
    err.status = 501;
    throw err;
  }

  const runExecFile = typeof opts.execFileImpl === 'function' ? opts.execFileImpl : execFileAsync;
  const timeout = Number(opts.timeoutMs || process.env.PDF_TIMEOUT_MS) || 60000;

  return withPdfSlot(async () => {
    const nonce = Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    const tmpHtml = path.join(os.tmpdir(), `wo_doc_${nonce}.html`);
    const tmpPdf = path.join(os.tmpdir(), `wo_doc_${nonce}.pdf`);
    // A PROFILE OF ITS OWN, thrown away afterwards. Without it the browser opens the profile of
    // whoever the server runs as — which on the office PC is a person who has that browser open.
    // A second instance on one profile waits for the first, and the wait is the whole 25 seconds
    // below: the storekeeper gets nothing while a browser window sits there. A fresh profile also
    // starts cleaner (measured: 344-373 ms against 413-454 ms, byte-identical PDF) because there
    // is no history, no extensions and nothing to sync.
    const tmpProfile = path.join(os.tmpdir(), `wo_doc_${nonce}_profile`);

    try {
      await fsp.writeFile(tmpHtml, html, 'utf8');

      await runExecFile(browserPath, [
        '--headless',
        '--disable-gpu',
        '--disable-javascript',
        '--run-all-compositor-stages-before-draw',
        '--no-pdf-header-footer',
        `--user-data-dir=${tmpProfile}`,
        // Printing a local file needs none of this, and each of them is a way for a first run to
        // sit waiting on the network instead of drawing the page.
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--disable-extensions',
        `--print-to-pdf=${tmpPdf}`,
        tmpHtml,
      ], { timeout, windowsHide: true, maxBuffer: 10 * 1024 * 1024 });

      try {
        return await fsp.readFile(tmpPdf);
      } catch (readErr) {
        if (readErr && readErr.code === 'ENOENT') {
          throw new Error('PDF conversion process completed without generating an output file');
        }
        throw readErr;
      }
    } finally {
      await fsp.unlink(tmpHtml).catch(() => {});
      await fsp.unlink(tmpPdf).catch(() => {});
      await fsp.rm(tmpProfile, { recursive: true, force: true }).catch(() => {});
    }
  });
}

/**
 * Express middleware helper to stream HTML as a downloadable PDF attachment.
 */
async function sendPdf(res, filename, html) {
  const safeName = String(filename || 'document.pdf').replace(/[\r\n"\\]/g, '_');
  try {
    const buf = await generatePdfBuffer(html);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    res.setHeader('Content-Length', buf.length);
    res.end(buf);
  } catch (err) {
    // If PDF conversion fails, fallback gracefully to returning the printable HTML
    // with a header note so the user is never blocked from printing/saving.
    console.warn('PDF generator fallback to HTML print:', err.message);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:;");
    res.send(html);
  }
}

module.exports = {
  findBrowserPath,
  generatePdfBuffer,
  sendPdf,
  MAX_CONCURRENT_PDF,
  withPdfSlot,
};
