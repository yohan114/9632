'use strict';

/**
 * HTML → PDF via headless Chromium (puppeteer).
 *
 * puppeteer is an OPTIONAL dependency: the whole app must still boot and print
 * via the browser dialog if it isn't installed. So it is required lazily here
 * and {@link isAvailable} lets callers return a graceful 501 instead of a crash.
 *
 * Resolution order for the browser engine:
 *   1. `puppeteer` (bundles its own Chromium — the normal install)
 *   2. `puppeteer-core` (no bundled browser; needs an executable path)
 * and the executable is taken from PUPPETEER_EXECUTABLE_PATH when set (also lets
 * puppeteer-core reuse a system Chrome/Chromium).
 */

let _pptr;
function getPuppeteer() {
  if (_pptr !== undefined) return _pptr;
  try { _pptr = require('puppeteer'); }
  catch (_) {
    try { _pptr = require('puppeteer-core'); }
    catch (_2) { _pptr = null; }
  }
  return _pptr;
}

function getSystemPdfGenerator() {
  try {
    const gen = require('../../lib/pdf_generator');
    if (gen && typeof gen.findBrowserPath === 'function' && gen.findBrowserPath()) {
      return gen;
    }
  } catch (_) {}
  return null;
}

function isAvailable() {
  return Boolean(getPuppeteer() || getSystemPdfGenerator());
}

/**
 * Render an HTML string to an A4 PDF buffer.
 * Uses Puppeteer when installed, otherwise falls back to WorkshopOne's native
 * headless Edge/Chrome print-to-pdf generator (src/lib/pdf_generator.js).
 * @param {string} html self-contained HTML (inline CSS, embedded assets)
 * @returns {Promise<Buffer>}
 */
async function htmlToPdf(html) {
  const puppeteer = getPuppeteer();
  if (!puppeteer) {
    const sysGen = getSystemPdfGenerator();
    if (sysGen) {
      return sysGen.generatePdfBuffer(html);
    }
    throw new Error('PDF engine not installed (no puppeteer or Chrome/Edge found on host)');
  }

  const launchOpts = { args: ['--no-sandbox', '--disable-setuid-sandbox'] };
  if (process.env.PUPPETEER_EXECUTABLE_PATH) launchOpts.executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;

  const browser = await puppeteer.launch(launchOpts);
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'networkidle0' });
    return await page.pdf({
      format: 'A4',
      preferCSSPageSize: true,
      printBackground: true,
      // No PDF margin — the invoice HTML is a full-A4 flex sheet that controls its
      // own padding and pins the footer to the bottom of the page.
      margin: { top: '0', bottom: '0', left: '0', right: '0' },
    });
  } finally {
    await browser.close();
  }
}

module.exports = { htmlToPdf, isAvailable };
