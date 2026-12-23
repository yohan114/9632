'use strict';

/**
 * Fuel-Confirmed Working Vehicles & Machinery Report — Export Builders
 *
 * 1. buildWorkingFleetWorkbook(dataset) -> Complete untruncated 11-sheet ExcelJS workbook
 *    reconciled to the exact API dataset (with live Excel formulas).
 * 2. buildWorkingFleetPrintHtml(dataset) -> Grouped, paginated A4 HTML/PDF report
 *    (portrait summary + landscape wide registers, repeating headings, run ID footer).
 */

const ExcelJS = require('exceljs');

const COMPANY = 'Edward & Christie (Pvt) Ltd — Heavy Equipment & Fleet Division';
const MONEY = '#,##0.00';
const QTY_FMT = '#,##0.00';
const INT_FMT = '#,##0';
const THIN = { style: 'thin', color: { argb: 'FFD0D7DE' } };
const MED_NAVY = { style: 'medium', color: { argb: 'FF0F2744' } };

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

function border(c, bottom = THIN) {
  c.border = { top: THIN, left: THIN, bottom, right: THIN };
}

function titleBand(ws, ncols, title, sub) {
  ws.mergeCells(1, 1, 1, ncols);
  const a = ws.getCell(1, 1);
  a.value = COMPANY;
  a.font = { bold: true, size: 13, color: { argb: 'FFFFFFFF' } };
  a.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F2744' } };
  a.alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(1).height = 24;

  ws.mergeCells(2, 1, 2, ncols);
  const b = ws.getCell(2, 1);
  b.value = `${title} — ${sub}`;
  b.font = { bold: true, size: 10, color: { argb: 'FF0F2744' } };
  b.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDCE6F2' } };
  b.alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(2).height = 19;
  ws.views = [{ state: 'frozen', ySplit: 4 }];
  ws.pageSetup = {
    paperSize: 9, // A4
    orientation: ncols > 8 ? 'landscape' : 'portrait',
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
  };
}

function writeHeaderRow(ws, rowIdx, headers, widths = []) {
  const row = ws.getRow(rowIdx);
  row.height = 26;
  headers.forEach((h, i) => {
    const c = ws.getCell(rowIdx, i + 1);
    c.value = h;
    c.font = { bold: true, size: 9.5, color: { argb: 'FFFFFFFF' } };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A5F' } };
    c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    border(c, MED_NAVY);
    if (widths[i]) ws.getColumn(i + 1).width = widths[i];
  });
}

function putText(ws, r, c, val, opts = {}) {
  const cell = ws.getCell(r, c);
  cell.value = val == null ? '' : val;
  cell.font = { bold: !!opts.bold, size: opts.size || 9.5, color: opts.color ? { argb: opts.color } : undefined };
  cell.alignment = { horizontal: opts.align || 'left', vertical: 'middle', wrapText: Boolean(opts.wrap) };
  if (opts.fill) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: opts.fill } };
  border(cell, opts.bottom || THIN);
  return cell;
}

function putNum(ws, r, c, val, fmt = QTY_FMT, opts = {}) {
  const cell = ws.getCell(r, c);
  if (val == null) {
    cell.value = opts.maskedLabel || 'Restricted';
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.font = { italic: true, size: 9, color: { argb: 'FF64748B' } };
  } else {
    cell.value = fmt === INT_FMT ? Math.round(Number(val) || 0) : r2(val);
    cell.numFmt = fmt;
    cell.alignment = { horizontal: 'right', vertical: 'middle' };
    cell.font = { bold: !!opts.bold, size: opts.size || 9.5, color: opts.color ? { argb: opts.color } : undefined };
  }
  if (opts.fill) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: opts.fill } };
  border(cell, opts.bottom || THIN);
  return cell;
}

function putFormula(ws, r, c, formula, result, fmt = QTY_FMT, opts = {}) {
  const cell = ws.getCell(r, c);
  cell.value = { formula, result: fmt === INT_FMT ? Math.round(Number(result) || 0) : r2(result) };
  cell.numFmt = fmt;
  cell.alignment = { horizontal: 'right', vertical: 'middle' };
  cell.font = { bold: opts.bold !== false, size: opts.size || 9.5, color: opts.color ? { argb: opts.color } : undefined };
  if (opts.fill) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: opts.fill } };
  border(cell, opts.bottom || MED_NAVY);
  return cell;
}

function colLetter(n) {
  let s = '';
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = (n - m - 1) / 26;
  }
  return s;
}

function applyZebra(ws, rowIdx, ncols) {
  if (rowIdx % 2 === 0) {
    for (let i = 1; i <= ncols; i++) {
      const c = ws.getCell(rowIdx, i);
      if (!c.fill) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
    }
  }
}

function setAutoFilter(ws, headerRow, lastCol, lastRow) {
  if (lastRow >= headerRow) {
    ws.autoFilter = {
      from: { row: headerRow, column: 1 },
      to: { row: Math.max(headerRow, lastRow), column: lastCol },
    };
  }
}

function addPrintFooter(ws, meta) {
  ws.headerFooter = {
    oddFooter: `&L${meta.reportName} (${meta.fromDate} to ${meta.toDate})&CRun ${meta.runId}&RPage &P of &N`,
  };
}

function buildAssetRegisterSheet(wb, sheetName, title, sub, rows, costVisible, meta) {
  const ws = wb.addWorksheet(sheetName);
  const headers = [
    'S/N', 'Asset Code', 'Registration', 'EC Code', 'Category / Type', 'Make / Model',
    'Ownership', 'Lifecycle Status', 'First Fuel Date', 'Last Fuel Date',
    'Active Days', 'Sites Visited', 'Fuel Slips', 'Total Litres', 'Total Cost (LKR)',
    'Avg L / Active Day', 'Latest Meter', 'Unit', 'Meter Interval Δ', 'Latest Driver',
    'Operation Status', 'Same-Day / Interval / Fuel-Only / Conflict', 'Historical Operating Sites',
  ];
  const widths = [6, 13, 13, 12, 22, 20, 15, 13, 12, 12, 10, 10, 10, 13, 16, 12, 12, 7, 13, 18, 22, 24, 34];
  titleBand(ws, headers.length, title, sub);
  ws.mergeCells(3, 1, 3, headers.length);
  ws.getCell(3, 1).value = `Period: ${meta.fromDate} to ${meta.toDate} | Run ID: ${meta.runId} | Rows: ${rows.length} | Generated: ${meta.generatedAtSlst}`;
  ws.getCell(3, 1).font = { size: 9, italic: true, color: { argb: 'FF475569' } };
  writeHeaderRow(ws, 4, headers, widths);

  const firstData = 5;
  let r = firstData;
  rows.forEach((a, idx) => {
    putNum(ws, r, 1, idx + 1, INT_FMT);
    putText(ws, r, 2, a.assetCode, { bold: true });
    putText(ws, r, 3, a.registration || '—');
    putText(ws, r, 4, a.ecCode || '—');
    putText(ws, r, 5, a.category || 'Unclassified');
    putText(ws, r, 6, a.makeModel || '—');
    putText(ws, r, 7, a.ownershipLabel);
    putText(ws, r, 8, a.lifecycleStatus);
    putText(ws, r, 9, a.firstFuelDate, { align: 'center' });
    putText(ws, r, 10, a.lastFuelDate, { align: 'center' });
    putNum(ws, r, 11, a.activeDays, INT_FMT);
    putNum(ws, r, 12, a.sitesVisited, INT_FMT);
    putNum(ws, r, 13, a.issueCount, INT_FMT);
    putNum(ws, r, 14, a.totalLitres, QTY_FMT);
    putNum(ws, r, 15, costVisible ? a.totalCostLkr : null, MONEY);
    putNum(ws, r, 16, a.avgLitresPerDay, QTY_FMT);
    putNum(ws, r, 17, a.latestMeter, QTY_FMT, { maskedLabel: '—' });
    putText(ws, r, 18, a.meterType || '', { align: 'center' });
    putNum(ws, r, 19, a.meterIntervalDelta, QTY_FMT, { maskedLabel: '—' });
    putText(ws, r, 20, a.latestDriver || '—');
    putText(ws, r, 21, a.operationStatus, {
      bold: true,
      color: a.operationStatus === 'CONDITION-CONFLICT'
        ? 'FFC5221F'
        : (a.operationStatus === 'WORK-VERIFIED-SAME-DAY' ? 'FF137333' : 'FF1E3A5F'),
    });
    putText(ws, r, 22, `${a.sameDayVerifiedDays} / ${a.intervalVerifiedDays} / ${a.fuelOnlyDays} / ${a.conflictDays}`, { align: 'center' });
    putText(ws, r, 23, (a.historicalSites || []).join(', ') || 'Unresolved', { wrap: true });
    applyZebra(ws, r, headers.length);
    r++;
  });

  if (rows.length > 0) {
    const lastData = r - 1;
    ws.mergeCells(r, 1, r, 12);
    putText(ws, r, 1, `TOTAL (${rows.length} unique assets)`, { bold: true, fill: 'FFE8EEF5', bottom: MED_NAVY });
    for (let i = 2; i <= 12; i++) border(ws.getCell(r, i), MED_NAVY);
    putFormula(ws, r, 13, `SUM(M${firstData}:M${lastData})`, rows.reduce((s, x) => s + x.issueCount, 0), INT_FMT, { fill: 'FFE8EEF5' });
    putFormula(ws, r, 14, `SUM(N${firstData}:N${lastData})`, rows.reduce((s, x) => s + x.totalLitres, 0), QTY_FMT, { fill: 'FFE8EEF5' });
    if (costVisible) {
      putFormula(ws, r, 15, `SUM(O${firstData}:O${lastData})`, rows.reduce((s, x) => s + (x.totalCostLkr || 0), 0), MONEY, { fill: 'FFE8EEF5' });
    } else {
      putNum(ws, r, 15, null, MONEY, { fill: 'FFE8EEF5', bottom: MED_NAVY });
    }
    for (let i = 16; i <= headers.length; i++) {
      putText(ws, r, i, '', { fill: 'FFE8EEF5', bottom: MED_NAVY });
    }
    setAutoFilter(ws, 4, headers.length, lastData);
  }
  addPrintFooter(ws, meta);
  return { ws, firstData, lastData: r - 1 };
}

/**
 * 1. Build Complete 11-Sheet ExcelJS Workbook
 */
async function buildWorkingFleetWorkbook(dataset) {
  const {
    runMeta: meta,
    summary: S,
    reconciliation: R,
    classificationSummary,
    hiredCrossCut,
    ownershipSummary,
    uniqueAssets,
    dailyRows,
    siteSummary,
    dailySiteSummary,
    evidenceRows,
    exceptions,
    exceptionCounts,
    noFuelAssets,
    sourceIssues,
  } = dataset;

  const costVisible = Boolean(S.costVisible);
  const sub = `${meta.fromDate} to ${meta.toDate} | Run ${meta.runId}`;
  const wb = new ExcelJS.Workbook();
  wb.creator = 'WorkshopOne';
  wb.created = new Date(meta.generatedAt);

  // Sheet 1 — Report Summary (created first, populated after references exist or via formulas)
  const ws1 = wb.addWorksheet('1. Report Summary');
  titleBand(ws1, 6, 'FUEL-CONFIRMED WORKING FLEET REGISTER — EXECUTIVE SUMMARY', sub);
  ws1.views = [{ state: 'frozen', ySplit: 2 }];
  ws1.pageSetup = { paperSize: 9, orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
  [36, 20, 16, 16, 20, 26].forEach((w, i) => { ws1.getColumn(i + 1).width = w; });

  // Sheet 2 — Unique Working Fleet List
  const s2 = buildAssetRegisterSheet(wb, '2. Unique Working Fleet', 'UNIQUE WORKING VEHICLES & MACHINERY LIST', sub, uniqueAssets, costVisible, meta);

  // Sheet 3 — Daily Asset-Site Register
  const ws3 = wb.addWorksheet('3. Daily Asset-Site Register');
  const dHeaders = [
    'Date (SLST)', 'Operating Project', 'Sub-Site', 'Attribution Source', 'Site Confidence',
    'Asset Code', 'Registration', 'EC Code', 'Category / Type', 'Make / Model',
    'Ownership', 'Fuel Type', 'Fuel Slips', 'Total Litres', 'Total Cost (LKR)',
    'Latest Meter', 'Unit', 'Driver / Operator', 'Issue Numbers', 'Fuel Source (Tank/Pump)',
    'Dispensing Tank Project', 'Operating Status', 'Warnings',
  ];
  const dWidths = [11, 24, 15, 22, 13, 12, 13, 11, 20, 18, 14, 13, 9, 13, 15, 11, 6, 18, 22, 22, 22, 22, 26];
  titleBand(ws3, dHeaders.length, 'DAILY WORKING FLEET REGISTER (ASSET + DATE + OPERATING SITE)', sub);
  ws3.mergeCells(3, 1, 3, dHeaders.length);
  ws3.getCell(3, 1).value = `Granularity: 1 row per canonical Asset + SLST Date + Operating Project | Rows: ${dailyRows.length} | Run ID: ${meta.runId}`;
  ws3.getCell(3, 1).font = { size: 9, italic: true, color: { argb: 'FF475569' } };
  writeHeaderRow(ws3, 4, dHeaders, dWidths);
  let r3 = 5;
  for (const d of dailyRows) {
    const warnings = [];
    if (d.siteUnresolved) warnings.push('SITE-UNRESOLVED');
    if (d.multiSiteDay) warnings.push('MULTI-SITE-DAY');
    if (d.sourceDiffersFromOperating) warnings.push('TANK≠OPERATING');
    if (d.meterFaulty) warnings.push('METER-FAULTY');
    putText(ws3, r3, 1, d.date, { align: 'center' });
    putText(ws3, r3, 2, d.operatingProjectName, { bold: d.siteUnresolved, color: d.siteUnresolved ? 'FFC5221F' : undefined });
    putText(ws3, r3, 3, d.operatingSiteName);
    putText(ws3, r3, 4, d.operatingSiteSourceLabel);
    putText(ws3, r3, 5, d.siteConfidence, { align: 'center' });
    putText(ws3, r3, 6, d.assetCode, { bold: true });
    putText(ws3, r3, 7, d.registration || '—');
    putText(ws3, r3, 8, d.ecCode || '—');
    putText(ws3, r3, 9, d.category);
    putText(ws3, r3, 10, d.makeModel || '—');
    putText(ws3, r3, 11, d.ownershipLabel);
    putText(ws3, r3, 12, d.fuelType);
    putNum(ws3, r3, 13, d.issueCount, INT_FMT);
    putNum(ws3, r3, 14, d.totalLitres, QTY_FMT);
    putNum(ws3, r3, 15, costVisible ? d.totalCostLkr : null, MONEY);
    putNum(ws3, r3, 16, d.meterReading, QTY_FMT, { maskedLabel: '—' });
    putText(ws3, r3, 17, d.meterType || '', { align: 'center' });
    putText(ws3, r3, 18, d.driverName || '—');
    putText(ws3, r3, 19, (d.issueNos || []).join(', '), { wrap: true });
    putText(ws3, r3, 20, d.fuelSource || '—');
    putText(ws3, r3, 21, d.fuelSourceProject || '—');
    putText(ws3, r3, 22, d.operationStatus, { bold: true });
    putText(ws3, r3, 23, warnings.join(', ') || '—');
    applyZebra(ws3, r3, dHeaders.length);
    r3++;
  }
  const s3Last = r3 - 1;
  if (dailyRows.length > 0) {
    ws3.mergeCells(r3, 1, r3, 12);
    putText(ws3, r3, 1, `TOTAL (${dailyRows.length} site-asset-days)`, { bold: true, fill: 'FFE8EEF5', bottom: MED_NAVY });
    for (let i = 2; i <= 12; i++) border(ws3.getCell(r3, i), MED_NAVY);
    putFormula(ws3, r3, 13, `SUM(M5:M${s3Last})`, S.totalFuelIssues, INT_FMT, { fill: 'FFE8EEF5' });
    putFormula(ws3, r3, 14, `SUM(N5:N${s3Last})`, S.totalLitres, QTY_FMT, { fill: 'FFE8EEF5' });
    if (costVisible) {
      putFormula(ws3, r3, 15, `SUM(O5:O${s3Last})`, S.totalCostLkr, MONEY, { fill: 'FFE8EEF5' });
    } else {
      putNum(ws3, r3, 15, null, MONEY, { fill: 'FFE8EEF5', bottom: MED_NAVY });
    }
    for (let i = 16; i <= dHeaders.length; i++) putText(ws3, r3, i, '', { fill: 'FFE8EEF5', bottom: MED_NAVY });
    setAutoFilter(ws3, 4, dHeaders.length, s3Last);
  }
  addPrintFooter(ws3, meta);

  // Sheet 4 — Site-Wise Fleet Summary
  const ws4 = wb.addWorksheet('4. Site-Wise Fleet Summary');
  const stHeaders = [
    'Project Code', 'Operating Project / Site', 'Distinct Vehicles', 'Distinct Machinery',
    'Unclassified', 'Total Unique Assets', 'Active Days', 'Fuel Slips',
    'Total Litres', 'Total Cost (LKR)', 'First Fuel Date', 'Last Fuel Date',
  ];
  titleBand(ws4, stHeaders.length, 'SITE-WISE WORKING FLEET SUMMARY (HISTORICAL OPERATING SITE)', sub);
  ws4.mergeCells(3, 1, 3, stHeaders.length);
  ws4.getCell(3, 1).value = 'Note: An asset working at 2 sites counts once under each site, while company-wide unique asset count deduplicates across sites.';
  ws4.getCell(3, 1).font = { size: 9, italic: true, color: { argb: 'FF475569' } };
  writeHeaderRow(ws4, 4, stHeaders, [13, 30, 13, 14, 12, 14, 11, 10, 14, 16, 12, 12]);
  let r4 = 5;
  for (const s of siteSummary) {
    putText(ws4, r4, 1, s.projectCode, { bold: true });
    putText(ws4, r4, 2, s.projectName, { bold: true, color: s.unresolved ? 'FFC5221F' : undefined });
    putNum(ws4, r4, 3, s.distinctVehicles, INT_FMT);
    putNum(ws4, r4, 4, s.distinctMachinery, INT_FMT);
    putNum(ws4, r4, 5, s.distinctUnclassified, INT_FMT);
    putNum(ws4, r4, 6, s.totalUniqueAssets, INT_FMT, { bold: true });
    putNum(ws4, r4, 7, s.distinctActiveDays, INT_FMT);
    putNum(ws4, r4, 8, s.issueCount, INT_FMT);
    putNum(ws4, r4, 9, s.totalLitres, QTY_FMT);
    putNum(ws4, r4, 10, costVisible ? s.totalCostLkr : null, MONEY);
    putText(ws4, r4, 11, s.firstFuelDate, { align: 'center' });
    putText(ws4, r4, 12, s.lastFuelDate, { align: 'center' });
    applyZebra(ws4, r4, stHeaders.length);
    r4++;
  }
  const s4Last = r4 - 1;
  if (siteSummary.length > 0) {
    putText(ws4, r4, 1, 'TOTAL', { bold: true, fill: 'FFE8EEF5', bottom: MED_NAVY });
    putText(ws4, r4, 2, `Company-Wide Distinct Assets: ${S.uniqueAssets}`, { bold: true, fill: 'FFE8EEF5', bottom: MED_NAVY });
    for (let i = 3; i <= 7; i++) putText(ws4, r4, i, '—', { align: 'center', fill: 'FFE8EEF5', bottom: MED_NAVY });
    putFormula(ws4, r4, 8, `SUM(H5:H${s4Last})`, S.totalFuelIssues, INT_FMT, { fill: 'FFE8EEF5' });
    putFormula(ws4, r4, 9, `SUM(I5:I${s4Last})`, S.totalLitres, QTY_FMT, { fill: 'FFE8EEF5' });
    if (costVisible) {
      putFormula(ws4, r4, 10, `SUM(J5:J${s4Last})`, S.totalCostLkr, MONEY, { fill: 'FFE8EEF5' });
    } else {
      putNum(ws4, r4, 10, null, MONEY, { fill: 'FFE8EEF5', bottom: MED_NAVY });
    }
    putText(ws4, r4, 11, meta.fromDate, { align: 'center', fill: 'FFE8EEF5', bottom: MED_NAVY });
    putText(ws4, r4, 12, meta.toDate, { align: 'center', fill: 'FFE8EEF5', bottom: MED_NAVY });
    r4 += 2;
    ws4.mergeCells(r4, 1, r4, stHeaders.length);
    putText(ws4, r4, 1, 'SITE-WISE ASSET BREAKDOWN', { bold: true, fill: 'FFDCE6F2', color: 'FF0F2744' });
    r4++;
    writeHeaderRow(ws4, r4, ['Project Code', 'Operating Project', 'Asset Code', 'Registration', 'Category', 'Ownership', 'Active Days', 'Fuel Slips', 'Total Litres', 'Total Cost (LKR)', 'First Date', 'Last Date']);
    r4++;
    for (const s of siteSummary) {
      for (const a of s.assets) {
        putText(ws4, r4, 1, s.projectCode);
        putText(ws4, r4, 2, s.projectName);
        putText(ws4, r4, 3, a.assetCode, { bold: true });
        putText(ws4, r4, 4, a.registration || '—');
        putText(ws4, r4, 5, a.category);
        putText(ws4, r4, 6, a.ownershipLabel);
        putNum(ws4, r4, 7, a.activeDays, INT_FMT);
        putNum(ws4, r4, 8, a.issueCount, INT_FMT);
        putNum(ws4, r4, 9, a.totalLitres, QTY_FMT);
        putNum(ws4, r4, 10, costVisible ? a.totalCostLkr : null, MONEY);
        putText(ws4, r4, 11, a.firstFuelDate, { align: 'center' });
        putText(ws4, r4, 12, a.lastFuelDate, { align: 'center' });
        applyZebra(ws4, r4, 12);
        r4++;
      }
    }
  }
  addPrintFooter(ws4, meta);

  // Sheet 5 — Daily Site Summary
  const ws5 = wb.addWorksheet('5. Daily Site Summary');
  const dsHeaders = [
    'Date (SLST)', 'Project Code', 'Operating Project / Site', 'Vehicles', 'Machinery',
    'Unclassified', 'Total Unique Assets', 'Co. Distinct Assets (Date)', 'Multi-Site Assets',
    'Fuel Slips', 'Total Litres', 'Total Cost (LKR)',
  ];
  titleBand(ws5, dsHeaders.length, 'DAY-WISE SITE ACTIVITY SUMMARY', sub);
  ws5.mergeCells(3, 1, 3, dsHeaders.length);
  ws5.getCell(3, 1).value = 'Note: "Co. Distinct Assets (Date)" deduplicates assets appearing at 2+ sites on the same day.';
  ws5.getCell(3, 1).font = { size: 9, italic: true, color: { argb: 'FF475569' } };
  writeHeaderRow(ws5, 4, dsHeaders, [12, 12, 28, 10, 11, 12, 14, 16, 13, 10, 13, 16]);
  let r5 = 5;
  for (const ds of dailySiteSummary) {
    putText(ws5, r5, 1, ds.date, { align: 'center' });
    putText(ws5, r5, 2, ds.projectCode);
    putText(ws5, r5, 3, ds.projectName);
    putNum(ws5, r5, 4, ds.vehicles, INT_FMT);
    putNum(ws5, r5, 5, ds.machinery, INT_FMT);
    putNum(ws5, r5, 6, ds.unclassified, INT_FMT);
    putNum(ws5, r5, 7, ds.totalUniqueAssets, INT_FMT, { bold: true });
    putNum(ws5, r5, 8, ds.companyWideDistinctAssetsOnDate, INT_FMT);
    putNum(ws5, r5, 9, ds.multiSiteAssets, INT_FMT);
    putNum(ws5, r5, 10, ds.issueCount, INT_FMT);
    putNum(ws5, r5, 11, ds.totalLitres, QTY_FMT);
    putNum(ws5, r5, 12, costVisible ? ds.totalCostLkr : null, MONEY);
    applyZebra(ws5, r5, dsHeaders.length);
    r5++;
  }
  if (dailySiteSummary.length > 0) setAutoFilter(ws5, 4, dsHeaders.length, r5 - 1);
  addPrintFooter(ws5, meta);

  // Sheet 6 — Vehicle Register
  const vehicleRows = uniqueAssets.filter((a) => a.isVehicle);
  buildAssetRegisterSheet(wb, '6. Vehicle Register', 'ROAD VEHICLES REGISTER (FUEL-CONFIRMED)', sub, vehicleRows, costVisible, meta);

  // Sheet 7 — Machinery Register
  const machineryRows = uniqueAssets.filter((a) => a.isMachinery);
  buildAssetRegisterSheet(wb, '7. Machinery Register', 'MACHINERY & POWERED EQUIPMENT REGISTER (FUEL-CONFIRMED)', sub, machineryRows, costVisible, meta);

  // Sheet 8 — Operating Evidence Cross-Check
  const ws8 = wb.addWorksheet('8. Operating Evidence');
  const eHeaders = ['Asset Display', 'Category', 'Date (SLST)', 'Operating Project', 'Fuel Issue', 'Running Chart', 'Daily Condition', 'Work / Breakdown / Interval', 'Verification Status', 'Detail'];
  titleBand(ws8, eHeaders.length, 'OPERATIONAL EVIDENCE CROSS-CHECK', sub);
  ws8.mergeCells(3, 1, 3, eHeaders.length);
  ws8.getCell(3, 1).value = 'Fuel confirmation does not prove productive work. Meter deltas are explicitly labeled as interval evidence, not proof of one exact day.';
  ws8.getCell(3, 1).font = { size: 9, italic: true, color: { argb: 'FF475569' } };
  writeHeaderRow(ws8, 4, eHeaders, [22, 18, 12, 24, 18, 22, 18, 28, 23, 38]);
  let r8 = 5;
  for (const e of evidenceRows) {
    putText(ws8, r8, 1, e.assetDisplay, { bold: true });
    putText(ws8, r8, 2, e.category);
    putText(ws8, r8, 3, e.date, { align: 'center' });
    putText(ws8, r8, 4, e.operatingProjectName);
    putText(ws8, r8, 5, e.fuelIssueSummary);
    putText(ws8, r8, 6, e.runningChart);
    putText(ws8, r8, 7, e.dailyCondition);
    putText(ws8, r8, 8, e.workRecord);
    putText(ws8, r8, 9, e.result, {
      bold: true,
      color: e.result === 'CONDITION-CONFLICT' ? 'FFC5221F' : (e.result === 'WORK-VERIFIED-SAME-DAY' ? 'FF137333' : 'FF1E3A5F'),
    });
    putText(ws8, r8, 10, e.resultDetail, { wrap: true });
    applyZebra(ws8, r8, eHeaders.length);
    r8++;
  }
  if (evidenceRows.length > 0) setAutoFilter(ws8, 4, eHeaders.length, r8 - 1);
  addPrintFooter(ws8, meta);

  // Sheet 9 — Fuel Exception Register
  const ws9 = wb.addWorksheet('9. Fuel Exceptions');
  const xHeaders = ['Exception ID', 'Type', 'Severity', 'Excluded From Main?', 'Date', 'Issue Ref', 'Asset Display', 'Operating Site', 'Dispensing Site', 'Litres', 'Cost (LKR)', 'Reason', 'Review Status'];
  titleBand(ws9, xHeaders.length, 'FUEL, ASSET & SITE EXCEPTION REGISTER', sub);
  ws9.mergeCells(3, 1, 3, xHeaders.length);
  ws9.getCell(3, 1).value = `Total Exceptions: ${exceptions.length} | Excluded audit rows are retained here and never silently deleted.`;
  ws9.getCell(3, 1).font = { size: 9, italic: true, color: { argb: 'FF475569' } };
  writeHeaderRow(ws9, 4, xHeaders, [11, 26, 10, 14, 11, 18, 22, 22, 22, 11, 14, 44, 18]);
  let r9 = 5;
  for (const x of exceptions) {
    putText(ws9, r9, 1, x.id);
    putText(ws9, r9, 2, x.type, { bold: true });
    putText(ws9, r9, 3, x.severity, { align: 'center', color: x.severity === 'HIGH' ? 'FFC5221F' : undefined });
    putText(ws9, r9, 4, x.excludedFromMain ? 'YES' : 'NO', { align: 'center' });
    putText(ws9, r9, 5, x.localDate || '—', { align: 'center' });
    putText(ws9, r9, 6, x.issueNo || '—');
    putText(ws9, r9, 7, x.assetDisplay);
    putText(ws9, r9, 8, x.operatingProjectName);
    putText(ws9, r9, 9, x.dispensingProjectName);
    putNum(ws9, r9, 10, x.litres, QTY_FMT, { maskedLabel: '—' });
    putNum(ws9, r9, 11, costVisible ? x.totalCostLkr : null, MONEY, { maskedLabel: x.totalCostLkr == null ? '—' : 'Restricted' });
    putText(ws9, r9, 12, x.reason, { wrap: true });
    putText(ws9, r9, 13, x.reviewStatus, { align: 'center' });
    applyZebra(ws9, r9, xHeaders.length);
    r9++;
  }
  if (exceptions.length > 0) setAutoFilter(ws9, 4, xHeaders.length, r9 - 1);
  addPrintFooter(ws9, meta);

  // Sheet 10 — No Fuel Activity (optional registered fleet reconciliation)
  const ws10 = wb.addWorksheet('10. No Fuel Activity');
  const nfHeaders = ['Asset Code', 'Registration', 'EC Code', 'Category', 'Make / Model', 'Ownership', 'Lifecycle Status', 'Current Project', 'Period Status'];
  titleBand(ws10, nfHeaders.length, 'REGISTERED FLEET WITHOUT FUEL ACTIVITY (RECONCILIATION ONLY)', sub);
  ws10.mergeCells(3, 1, 3, nfHeaders.length);
  ws10.getCell(3, 1).value = `Separate from the Working Fleet Register: ${noFuelAssets.length} registered fleet asset(s) had NO valid fuel issue in ${meta.fromDate} to ${meta.toDate}.`;
  ws10.getCell(3, 1).font = { size: 9, italic: true, color: { argb: 'FF475569' } };
  writeHeaderRow(ws10, 4, nfHeaders, [13, 14, 12, 22, 22, 15, 14, 24, 34]);
  let r10 = 5;
  for (const nf of noFuelAssets) {
    putText(ws10, r10, 1, nf.assetCode, { bold: true });
    putText(ws10, r10, 2, nf.registration || '—');
    putText(ws10, r10, 3, nf.ecCode || '—');
    putText(ws10, r10, 4, nf.category);
    putText(ws10, r10, 5, nf.makeModel || '—');
    putText(ws10, r10, 6, nf.ownershipLabel);
    putText(ws10, r10, 7, nf.lifecycleStatus);
    putText(ws10, r10, 8, nf.currentProjectName);
    putText(ws10, r10, 9, nf.status);
    applyZebra(ws10, r10, nfHeaders.length);
    r10++;
  }
  if (noFuelAssets.length > 0) setAutoFilter(ws10, 4, nfHeaders.length, r10 - 1);
  addPrintFooter(ws10, meta);

  // Sheet 11 — Source Fuel Issue Register (1 row per valid fuel issue)
  const ws11 = wb.addWorksheet('11. Source Fuel Issues');
  const srcHeaders = [
    'Issue No', 'SLST Date', 'Raw Timestamp', 'Asset Code', 'Registration', 'EC Code',
    'Category', 'Ownership', 'Fuel Type', 'Litres', 'Unit Price (LKR)', 'Total Cost (LKR)',
    'Meter Reading', 'Meter Type', 'Meter Faulty', 'Driver / Recipient',
    'Operating Project', 'Operating Sub-Site', 'Attribution Source', 'Site Confidence',
    'Dispensing Tank', 'Dispensing Tank Project', 'Pump / Station', 'Source Type',
    'Running Chart No', 'Operation Status', 'Multi-Site Day', 'Tank ≠ Operating',
  ];
  titleBand(ws11, srcHeaders.length, 'SOURCE VALID FUEL ISSUE REGISTER (AUDIT TRAIL)', sub);
  ws11.mergeCells(3, 1, 3, srcHeaders.length);
  ws11.getCell(3, 1).value = `Every qualifying valid positive-litre non-transfer fuel issue (${sourceIssues.length} rows). Summary sheets reconcile directly to this table.`;
  ws11.getCell(3, 1).font = { size: 9, italic: true, color: { argb: 'FF475569' } };
  writeHeaderRow(ws11, 4, srcHeaders, [18, 11, 19, 12, 13, 11, 20, 14, 13, 11, 13, 15, 11, 8, 9, 18, 22, 14, 22, 12, 22, 22, 20, 13, 14, 22, 11, 11]);
  let r11 = 5;
  for (const fi of sourceIssues) {
    putText(ws11, r11, 1, fi.issueNo, { bold: true });
    putText(ws11, r11, 2, fi.localDate, { align: 'center' });
    putText(ws11, r11, 3, fi.issueDateRaw || '');
    putText(ws11, r11, 4, fi.assetCode);
    putText(ws11, r11, 5, fi.registration || '—');
    putText(ws11, r11, 6, fi.ecCode || '—');
    putText(ws11, r11, 7, fi.category);
    putText(ws11, r11, 8, fi.ownershipLabel);
    putText(ws11, r11, 9, fi.fuelType);
    putNum(ws11, r11, 10, fi.litres, QTY_FMT);
    putNum(ws11, r11, 11, costVisible ? fi.unitPriceLkr : null, MONEY);
    putNum(ws11, r11, 12, costVisible ? fi.totalCostLkr : null, MONEY);
    putNum(ws11, r11, 13, fi.meterReading, QTY_FMT, { maskedLabel: '—' });
    putText(ws11, r11, 14, fi.meterType, { align: 'center' });
    putText(ws11, r11, 15, fi.meterFaulty ? 'YES' : 'NO', { align: 'center' });
    putText(ws11, r11, 16, fi.driverName || '—');
    putText(ws11, r11, 17, fi.operatingProjectName);
    putText(ws11, r11, 18, fi.operatingSiteName || 'Not recorded');
    putText(ws11, r11, 19, fi.operatingSiteSourceLabel);
    putText(ws11, r11, 20, fi.siteConfidence, { align: 'center' });
    putText(ws11, r11, 21, fi.fuelSourceTankName || '—');
    putText(ws11, r11, 22, fi.fuelSourceProjectName || '—');
    putText(ws11, r11, 23, fi.pumpLocation || '—');
    putText(ws11, r11, 24, fi.sourceType);
    putText(ws11, r11, 25, fi.runningChartNo || '—');
    putText(ws11, r11, 26, fi.operationStatus);
    putText(ws11, r11, 27, fi.multiSiteDay ? 'YES' : 'NO', { align: 'center' });
    putText(ws11, r11, 28, fi.sourceDiffersFromOperating ? 'YES' : 'NO', { align: 'center' });
    applyZebra(ws11, r11, srcHeaders.length);
    r11++;
  }
  const s11Last = r11 - 1;
  if (sourceIssues.length > 0) {
    ws11.mergeCells(r11, 1, r11, 9);
    putText(ws11, r11, 1, `SOURCE TOTAL (${sourceIssues.length} qualifying valid slips)`, { bold: true, fill: 'FFE8EEF5', bottom: MED_NAVY });
    for (let i = 2; i <= 9; i++) border(ws11.getCell(r11, i), MED_NAVY);
    putFormula(ws11, r11, 10, `SUM(J5:J${s11Last})`, S.totalLitres, QTY_FMT, { fill: 'FFE8EEF5' });
    putText(ws11, r11, 11, '', { fill: 'FFE8EEF5', bottom: MED_NAVY });
    if (costVisible) {
      putFormula(ws11, r11, 12, `SUM(L5:L${s11Last})`, S.totalCostLkr, MONEY, { fill: 'FFE8EEF5' });
    } else {
      putNum(ws11, r11, 12, null, MONEY, { fill: 'FFE8EEF5', bottom: MED_NAVY });
    }
    for (let i = 13; i <= srcHeaders.length; i++) putText(ws11, r11, i, '', { fill: 'FFE8EEF5', bottom: MED_NAVY });
    setAutoFilter(ws11, 4, srcHeaders.length, s11Last);
  }
  addPrintFooter(ws11, meta);

  // Now populate Sheet 1 — Report Summary
  let r1 = 4;
  ws1.mergeCells(r1, 1, r1, 6);
  putText(ws1, r1, 1, '1. REPORT CONTROL & SCOPE METADATA', { bold: true, fill: 'FFE8EEF5', color: 'FF0F2744' });
  r1++;
  const metaRows = [
    ['Report Name', meta.reportName, 'Report Run ID', meta.runId],
    ['Reporting Period (SLST)', `${meta.fromDate} to ${meta.toDate}`, 'Report Version', meta.reportVersion],
    ['Generated At', meta.generatedAtSlst, 'Source Cut-Off', meta.sourceCutoff || 'Live Snapshot'],
    ['Project / Site Filter', meta.filters.projectId || 'All Permitted Sites', 'Category Filter', meta.filters.category || 'All'],
    ['Ownership Filter', meta.filters.ownership || 'All', 'Fuel Type Filter', meta.filters.fuelType || 'All'],
    ['Generated By', meta.user ? `${meta.user.name} (${meta.user.username})` : 'System', 'Access Scope', meta.scope.scoped ? `Site/Tank Locked (Project ${meta.scope.projectId || 'N/A'})` : 'All Sites'],
  ];
  for (const [k1, v1, k2, v2] of metaRows) {
    putText(ws1, r1, 1, k1, { bold: true, fill: 'FFF8FAFC' });
    ws1.mergeCells(r1, 2, r1, 3);
    putText(ws1, r1, 2, v1);
    putText(ws1, r1, 4, k2, { bold: true, fill: 'FFF8FAFC' });
    ws1.mergeCells(r1, 5, r1, 6);
    putText(ws1, r1, 5, v2);
    r1++;
  }

  r1++;
  ws1.mergeCells(r1, 1, r1, 6);
  putText(ws1, r1, 1, '2. WORKING FLEET EXECUTIVE SUMMARY KPIs', { bold: true, fill: 'FFE8EEF5', color: 'FF0F2744' });
  r1++;
  const kpiPairs = [
    ['Total Unique Fuel-Confirmed Assets', S.uniqueAssets, INT_FMT, 'Unique Road Vehicles', S.uniqueVehicles, INT_FMT],
    ['Unique Machinery / Equipment', S.uniqueMachinery, INT_FMT, 'Unclassified (Incomplete Master)', S.uniqueUnclassified, INT_FMT],
    ['Total Asset-Days (Asset + Date)', S.totalAssetDays, INT_FMT, 'Total Site Asset-Days (Asset+Date+Site)', S.totalSiteAssetDays, INT_FMT],
    ['Active Resolved Sites / Projects', S.activeSitesCount, INT_FMT, 'Total Valid Fuel Issue Slips', S.totalFuelIssues, INT_FMT],
    ['Total Fuel Litres', S.totalLitres, QTY_FMT, 'Total Fuel Cost (LKR)', costVisible ? S.totalCostLkr : null, MONEY],
    ['Average Litres / Issue Slip', S.avgLitresPerIssue, QTY_FMT, 'Average Active Assets / Day', S.avgActiveAssetsPerDay, QTY_FMT],
    ['Same-Day Work Verified Assets', S.assetsWithSameDayEvidence, INT_FMT, 'Interval Meter Evidence Only Assets', S.assetsWithIntervalEvidenceOnly, INT_FMT],
    ['Fuel Issued Only (No Work Record)', S.assetsFuelIssuedOnly, INT_FMT, 'Condition Conflict Assets', S.assetsWithConditionConflict, INT_FMT],
    ['Unmatched Fuel Asset Exceptions', S.unmatchedFuelAssetCount, INT_FMT, 'Unresolved Operating-Site Issues', S.unresolvedOperatingSiteIssueCount, INT_FMT],
    ['Excluded Voided / Non-Machine Rows', S.excludedVoidedCount + S.excludedNonMachineCount, INT_FMT, 'No Fuel Activity (Fleet Master)', S.noFuelRegisteredFleetCount, INT_FMT],
  ];
  for (const [l1, v1, f1, l2, v2, f2] of kpiPairs) {
    ws1.mergeCells(r1, 1, r1, 2);
    putText(ws1, r1, 1, l1, { bold: true });
    putNum(ws1, r1, 3, v1, f1, { bold: true });
    ws1.mergeCells(r1, 4, r1, 5);
    putText(ws1, r1, 4, l2, { bold: true });
    putNum(ws1, r1, 6, v2, f2, { bold: true });
    r1++;
  }

  r1++;
  ws1.mergeCells(r1, 1, r1, 6);
  putText(ws1, r1, 1, '3. VEHICLE VS MACHINERY CLASSIFICATION SUMMARY', { bold: true, fill: 'FFE8EEF5', color: 'FF0F2744' });
  r1++;
  writeHeaderRow(ws1, r1, ['Classification Group', 'Unique Assets', 'Active Days', 'Fuel Slips', 'Total Litres', 'Total Cost (LKR)']);
  r1++;
  for (const c of [...classificationSummary, hiredCrossCut]) {
    const isCross = c.groupKey === 'HIRED_LEASED_CROSS_CUT';
    putText(ws1, r1, 1, c.groupLabel, { bold: isCross, fill: isCross ? 'FFFFFBEB' : undefined });
    putNum(ws1, r1, 2, c.assetCount, INT_FMT, { fill: isCross ? 'FFFFFBEB' : undefined });
    putNum(ws1, r1, 3, c.activeDays, INT_FMT, { fill: isCross ? 'FFFFFBEB' : undefined });
    putNum(ws1, r1, 4, c.issueCount, INT_FMT, { fill: isCross ? 'FFFFFBEB' : undefined });
    putNum(ws1, r1, 5, c.totalLitres, QTY_FMT, { fill: isCross ? 'FFFFFBEB' : undefined });
    putNum(ws1, r1, 6, costVisible ? c.totalCostLkr : null, MONEY, { fill: isCross ? 'FFFFFBEB' : undefined });
    r1++;
  }

  r1++;
  ws1.mergeCells(r1, 1, r1, 6);
  putText(ws1, r1, 1, '4. CROSS-SHEET RECONCILIATION CHECK', { bold: true, fill: 'FFE8EEF5', color: 'FF0F2744' });
  r1++;
  writeHeaderRow(ws1, r1, ['Sheet / Register', 'Fuel Slips', 'Total Litres', 'Total Cost (LKR)', 'Matches Source?', 'Notes']);
  r1++;
  const srcRef = `'11. Source Fuel Issues'`;
  const recRows = [
    ['11. Source Fuel Issues', sourceIssues.length ? `${srcRef}!A${r11}` : null, S.totalFuelIssues, sourceIssues.length ? `${srcRef}!J${r11}` : null, S.totalLitres, sourceIssues.length ? `${srcRef}!L${r11}` : null, S.totalCostLkr, 'Baseline'],
    ['2. Unique Working Fleet', null, R.assetIssues, uniqueAssets.length ? `'2. Unique Working Fleet'!N${s2.lastData + 1}` : null, R.assetLitres, uniqueAssets.length ? `'2. Unique Working Fleet'!O${s2.lastData + 1}` : null, R.assetCostCents / 100, '1 row / asset'],
    ['3. Daily Asset-Site Register', null, R.dailyIssues, dailyRows.length ? `'3. Daily Asset-Site Register'!N${r3}` : null, R.dailyLitres, dailyRows.length ? `'3. Daily Asset-Site Register'!O${r3}` : null, R.dailyCostCents / 100, '1 row / asset+date+site'],
    ['4. Site-Wise Fleet Summary', null, R.siteIssues, siteSummary.length ? `'4. Site-Wise Fleet Summary'!I${4 + siteSummary.length + 1}` : null, R.siteLitres, siteSummary.length ? `'4. Site-Wise Fleet Summary'!J${4 + siteSummary.length + 1}` : null, R.siteCostCents / 100, 'By historical operating site'],
  ];
  for (const [lbl, _if, ic, lf, lv, cf, cv, note] of recRows) {
    const match = ic === S.totalFuelIssues && Math.abs(lv - S.totalLitres) <= 0.05 && Math.abs(r2(cv * 100) - S.totalCostCents) === 0;
    putText(ws1, r1, 1, lbl, { bold: true });
    putNum(ws1, r1, 2, ic, INT_FMT);
    if (lf) putFormula(ws1, r1, 3, lf, lv, QTY_FMT, { bold: false, bottom: THIN });
    else putNum(ws1, r1, 3, lv, QTY_FMT);
    if (costVisible && cf) putFormula(ws1, r1, 4, cf, cv, MONEY, { bold: false, bottom: THIN });
    else putNum(ws1, r1, 4, costVisible ? cv : null, MONEY);
    putText(ws1, r1, 5, match ? 'RECONCILED' : 'CHECK', { align: 'center', bold: true, color: match ? 'FF137333' : 'FFC5221F' });
    putText(ws1, r1, 6, note);
    r1++;
  }

  r1++;
  ws1.mergeCells(r1, 1, r1, 6);
  putText(ws1, r1, 1, '5. OWNERSHIP & EXCEPTION COUNTS', { bold: true, fill: 'FFE8EEF5', color: 'FF0F2744' });
  r1++;
  for (const ow of ownershipSummary) {
    putText(ws1, r1, 1, ow.ownershipLabel);
    putNum(ws1, r1, 2, ow.assetCount, INT_FMT);
    putNum(ws1, r1, 3, ow.issueCount, INT_FMT);
    putNum(ws1, r1, 4, ow.totalLitres, QTY_FMT);
    putNum(ws1, r1, 5, costVisible ? ow.totalCostLkr : null, MONEY);
    putText(ws1, r1, 6, 'Ownership split');
    r1++;
  }
  Object.entries(exceptionCounts).sort().forEach(([k, cnt]) => {
    putText(ws1, r1, 1, `Exception: ${k}`);
    putNum(ws1, r1, 2, cnt, INT_FMT);
    ws1.mergeCells(r1, 3, r1, 6);
    putText(ws1, r1, 3, 'See Sheet 9 — Fuel Exceptions', { color: 'FF475569' });
    r1++;
  });

  addPrintFooter(ws1, meta);
  return wb;
}

function fmtMoney(v, costVisible) {
  if (!costVisible || v == null) return 'Restricted';
  return 'Rs ' + Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtQty(v, dec = 2) {
  if (v == null) return '—';
  return Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
}

function badgeClass(st) {
  if (st === 'WORK-VERIFIED-SAME-DAY') return 'ok';
  if (st === 'WORK-VERIFIED-INTERVAL') return 'info';
  if (st === 'CONDITION-CONFLICT' || st === 'SITE-UNRESOLVED' || st === 'ASSET-UNMATCHED') return 'err';
  return 'warn';
}

/**
 * 2. Build Complete Grouped, Paginated A4 Print/PDF HTML Report
 *    (Portrait Summary Page + Landscape Wide Registers + Repeating Headings + Footer Run ID)
 */
function buildWorkingFleetPrintHtml(dataset) {
  const {
    runMeta: meta,
    summary: S,
    reconciliation: R,
    classificationSummary,
    siteSummary,
    uniqueAssets,
    dailyRows,
    dailySiteSummary,
    exceptions,
    exceptionCounts,
  } = dataset;
  const costVisible = Boolean(S.costVisible);

  const siteRowsHtml = siteSummary.map((s) => `
    <tr>
      <td><b>${esc(s.projectCode)}</b></td>
      <td>${esc(s.projectName)}</td>
      <td class="num">${s.distinctVehicles}</td>
      <td class="num">${s.distinctMachinery}</td>
      <td class="num">${s.distinctUnclassified}</td>
      <td class="num"><b>${s.totalUniqueAssets}</b></td>
      <td class="num">${s.distinctActiveDays}</td>
      <td class="num">${s.issueCount}</td>
      <td class="num">${fmtQty(s.totalLitres)}</td>
      <td class="num">${fmtMoney(s.totalCostLkr, costVisible)}</td>
      <td>${esc(s.firstFuelDate)} → ${esc(s.lastFuelDate)}</td>
    </tr>`).join('');

  const daySiteRowsHtml = dailySiteSummary.map((ds) => `
    <tr>
      <td>${esc(ds.date)}</td>
      <td><b>${esc(ds.projectCode)}</b> — ${esc(ds.projectName)}</td>
      <td class="num">${ds.vehicles}</td>
      <td class="num">${ds.machinery}</td>
      <td class="num">${ds.unclassified}</td>
      <td class="num"><b>${ds.totalUniqueAssets}</b></td>
      <td class="num">${ds.companyWideDistinctAssetsOnDate}</td>
      <td class="num">${ds.issueCount}</td>
      <td class="num">${fmtQty(ds.totalLitres)}</td>
      <td class="num">${fmtMoney(ds.totalCostLkr, costVisible)}</td>
    </tr>`).join('');

  const assetRowsHtml = uniqueAssets.map((a, i) => `
    <tr>
      <td class="num">${i + 1}</td>
      <td><b>${esc(a.assetDisplay)}</b></td>
      <td>${esc(a.category)}</td>
      <td>${esc(a.ownershipLabel)}</td>
      <td>${esc(a.lifecycleStatus)}</td>
      <td>${esc(a.firstFuelDate)}</td>
      <td>${esc(a.lastFuelDate)}</td>
      <td class="num">${a.activeDays}</td>
      <td class="num">${a.sitesVisited}</td>
      <td class="num">${a.issueCount}</td>
      <td class="num">${fmtQty(a.totalLitres)}</td>
      <td class="num">${fmtMoney(a.totalCostLkr, costVisible)}</td>
      <td class="num">${a.latestMeter != null ? `${fmtQty(a.latestMeter, 1)} ${esc(a.meterType)}` : '—'}</td>
      <td><span class="tag ${badgeClass(a.operationStatus)}">${esc(a.operationStatus)}</span></td>
      <td>${esc((a.historicalSites || []).join(', ') || 'Unresolved')}</td>
    </tr>`).join('');

  // Group daily rows by SLST Date for clean print pagination
  const dailyByDate = new Map();
  for (const d of dailyRows) {
    if (!dailyByDate.has(d.date)) dailyByDate.set(d.date, []);
    dailyByDate.get(d.date).push(d);
  }
  const dailyGroupedHtml = [...dailyByDate.entries()].map(([date, rows]) => {
    const dayLitres = rows.reduce((s, x) => s + Number(x.totalLitres || 0), 0);
    const daySlips = rows.reduce((s, x) => s + x.issueCount, 0);
    const dayDistinct = new Set(rows.map((x) => x.assetId)).size;
    return `
      <tr class="group-hdr">
        <td colspan="12">${esc(date)} — ${dayDistinct} distinct asset(s) · ${daySlips} slip(s) · ${fmtQty(dayLitres)} L</td>
      </tr>
      ${rows.map((d) => `
      <tr>
        <td>${esc(d.operatingProjectName)}${d.operatingSiteName && d.operatingSiteName !== 'Not recorded' ? ` / ${esc(d.operatingSiteName)}` : ''}</td>
        <td><b>${esc(d.assetDisplay)}</b></td>
        <td>${esc(d.category)}</td>
        <td>${esc(d.ownershipLabel)}</td>
        <td>${esc(d.fuelType)}</td>
        <td class="num">${d.issueCount}</td>
        <td class="num">${fmtQty(d.totalLitres)}</td>
        <td class="num">${fmtMoney(d.totalCostLkr, costVisible)}</td>
        <td class="num">${d.meterReading != null ? `${fmtQty(d.meterReading, 1)} ${esc(d.meterType)}` : '—'}</td>
        <td>${esc(d.fuelSource || '—')}${d.fuelSourceProject ? ` (${esc(d.fuelSourceProject)})` : ''}</td>
        <td>${esc((d.issueNos || []).join(', '))}</td>
        <td><span class="tag ${badgeClass(d.operationStatus)}">${esc(d.operationStatus)}</span>${d.multiSiteDay ? ' <span class="tag warn">MULTI-SITE-DAY</span>' : ''}${d.siteUnresolved ? ' <span class="tag err">SITE-UNRESOLVED</span>' : ''}</td>
      </tr>`).join('')}`;
  }).join('');

  const excSummaryHtml = Object.entries(exceptionCounts).sort().map(([k, cnt]) =>
    `<tr><td><b>${esc(k)}</b></td><td class="num">${cnt}</td></tr>`
  ).join('') || '<tr><td colspan="2">No exceptions recorded.</td></tr>';

  const excRowsHtml = exceptions.map((x) => `
    <tr>
      <td>${esc(x.id)}</td>
      <td><b>${esc(x.type)}</b></td>
      <td>${esc(x.severity)}</td>
      <td>${x.excludedFromMain ? 'YES' : 'NO'}</td>
      <td>${esc(x.localDate || '—')}</td>
      <td>${esc(x.issueNo || '—')}</td>
      <td>${esc(x.assetDisplay)}</td>
      <td>${esc(x.operatingProjectName)}</td>
      <td>${esc(x.dispensingProjectName)}</td>
      <td class="num">${x.litres != null ? fmtQty(x.litres) : '—'}</td>
      <td>${esc(x.reason)}</td>
    </tr>`).join('');

  const clsRowsHtml = classificationSummary.map((c) => `
    <tr>
      <td>${esc(c.groupLabel)}</td>
      <td class="num">${c.assetCount}</td>
      <td class="num">${c.activeDays}</td>
      <td class="num">${c.issueCount}</td>
      <td class="num">${fmtQty(c.totalLitres)}</td>
      <td class="num">${fmtMoney(c.totalCostLkr, costVisible)}</td>
    </tr>`).join('');

  const exportQs = new URLSearchParams({
    fromDate: meta.fromDate,
    toDate: meta.toDate,
  });
  if (meta.filters.projectId) exportQs.set('projectId', String(meta.filters.projectId));
  if (meta.filters.category) exportQs.set('category', meta.filters.category);
  if (meta.filters.ownership) exportQs.set('ownership', meta.filters.ownership);
  if (meta.filters.fuelType) exportQs.set('fuelType', meta.filters.fuelType);
  if (meta.filters.assetSearch) exportQs.set('assetSearch', meta.filters.assetSearch);
  if (meta.filters.operationStatus) exportQs.set('operationStatus', meta.filters.operationStatus);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Fuel-Confirmed Working Fleet Register (${esc(meta.fromDate)} to ${esc(meta.toDate)})</title>
<style>
  @page { size: A4 landscape; margin: 10mm 10mm 14mm 10mm; @bottom-left { content: "Fuel-Confirmed Working Fleet Register | Run ${esc(meta.runId)}"; font-size: 8px; color: #64748b; } @bottom-right { content: "Page " counter(page) " of " counter(pages); font-size: 8px; color: #64748b; } }
  @page portrait_summary { size: A4 portrait; margin: 12mm 12mm 15mm 12mm; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; color: #0f172a; font-size: 9.5px; margin: 0; padding: 14px; }
  .summary-page { page: portrait_summary; page-break-after: always; }
  .landscape-sec { page-break-before: always; }
  .banner { background: #0f2744; color: #fff; padding: 12px 16px; border-radius: 6px; display: flex; justify-content: space-between; align-items: center; }
  .banner h1 { margin: 0; font-size: 16px; }
  .no-print { margin: 0 0 12px; display: flex; gap: 8px; }
  .btn { background: #1e3a5f; color: #fff; border: none; padding: 6px 12px; border-radius: 4px; cursor: pointer; font-weight: 600; text-decoration: none; font-size: 11px; }
  .kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin: 12px 0; }
  .kpi { border: 1px solid #cbd5e1; border-radius: 5px; padding: 8px 10px; background: #f8fafc; }
  .kpi .lbl { font-size: 8px; text-transform: uppercase; color: #475569; font-weight: 700; }
  .kpi .val { font-size: 14px; font-weight: 800; color: #0f2744; margin-top: 2px; }
  h2 { font-size: 12px; color: #0f2744; border-bottom: 2px solid #1e3a5f; padding-bottom: 3px; margin: 14px 0 6px; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 10px; font-size: 8.5px; }
  thead { display: table-header-group; }
  tr { page-break-inside: avoid; }
  th, td { border: 1px solid #cbd5e1; padding: 3px 5px; vertical-align: top; }
  th { background: #1e3a5f; color: #fff; text-align: left; font-size: 8px; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  tr:nth-child(even) td { background: #f8fafc; }
  tr.group-hdr td { background: #dbeafe !important; font-weight: 700; color: #0f2744; }
  .tag { display: inline-block; padding: 1px 4px; border-radius: 3px; font-size: 7.5px; font-weight: 700; white-space: nowrap; }
  .tag.ok { background: #dcfce7; color: #166534; }
  .tag.info { background: #dbeafe; color: #1e40af; }
  .tag.warn { background: #fef3c7; color: #92400e; }
  .tag.err { background: #fee2e2; color: #991b1b; }
  .meta { font-size: 9px; color: #334155; margin: 6px 0; }
  .rec-ok { color: #166534; font-weight: 700; }
  .rec-bad { color: #991b1b; font-weight: 700; }
  .print-footer { margin-top: 10px; border-top: 1px solid #cbd5e1; padding-top: 4px; font-size: 8px; color: #64748b; display: flex; justify-content: space-between; }
  @media print { .no-print { display: none; } body { padding: 0; } }
</style>
</head>
<body>
  <div class="no-print">
    <button class="btn" onclick="window.print()">Print / Save as PDF</button>
    <a class="btn" href="/api/fuel/working-fleet/export.xlsx?${esc(exportQs.toString())}">Download 11-Sheet Excel</a>
  </div>

  <section class="summary-page">
    <div class="banner">
      <div>
        <h1>Fuel-Confirmed Working Fleet Register</h1>
        <div>${esc(COMPANY)}</div>
      </div>
      <div style="text-align:right;font-size:10px">
        <div><b>${esc(meta.fromDate)}</b> to <b>${esc(meta.toDate)}</b></div>
        <div>Run ID: ${esc(meta.runId)}</div>
      </div>
    </div>

    <div class="meta">
      <b>Generated:</b> ${esc(meta.generatedAtSlst)} &nbsp;|&nbsp;
      <b>User:</b> ${esc(meta.user ? `${meta.user.name} (${meta.user.username})` : 'System')} &nbsp;|&nbsp;
      <b>Scope:</b> ${meta.scope.scoped ? `Site-Locked (Project ${esc(meta.scope.projectId || 'N/A')})` : 'All Permitted Sites'} &nbsp;|&nbsp;
      <b>Site Filter:</b> ${esc(meta.filters.projectId || 'All')} &nbsp;|&nbsp;
      <b>Ownership:</b> ${esc(meta.filters.ownership || 'All')} &nbsp;|&nbsp;
      <b>Fuel Type:</b> ${esc(meta.filters.fuelType || 'All')}
    </div>

    <div class="kpis">
      <div class="kpi"><div class="lbl">Unique Working Assets</div><div class="val">${S.uniqueAssets}</div><div>${S.uniqueVehicles} Vehicles · ${S.uniqueMachinery} Machinery</div></div>
      <div class="kpi"><div class="lbl">Asset-Days / Site-Days</div><div class="val">${S.totalAssetDays} / ${S.totalSiteAssetDays}</div><div>${S.activeSitesCount} active site(s)</div></div>
      <div class="kpi"><div class="lbl">Total Fuel Issued</div><div class="val">${fmtQty(S.totalLitres)} L</div><div>${S.totalFuelIssues} valid slips</div></div>
      <div class="kpi"><div class="lbl">Total Fuel Cost</div><div class="val">${fmtMoney(S.totalCostLkr, costVisible)}</div><div>Avg ${fmtQty(S.avgLitresPerIssue)} L / slip</div></div>
    </div>

    <p class="meta">
      <b>Definition Notice:</b> A valid positive-litre fuel issue confirms fuel dispensing (<b>FUEL-CONFIRMED</b>), NOT productive work on that exact date.
      Same-day work evidence (<b>WORK-VERIFIED-SAME-DAY</b>) is separated from meter interval deltas (<b>WORK-VERIFIED-INTERVAL</b>),
      fuel-only slips (<b>FUEL-ISSUED-ONLY</b>), and breakdown/idle conflicts (<b>CONDITION-CONFLICT</b>).
    </p>

    <h2>1. Classification Summary</h2>
    <table>
      <thead><tr><th>Classification</th><th class="num">Assets</th><th class="num">Active Days</th><th class="num">Slips</th><th class="num">Litres</th><th class="num">Cost (LKR)</th></tr></thead>
      <tbody>${clsRowsHtml}</tbody>
    </table>

    <h2>2. Reconciliation Check</h2>
    <p class="meta">
      Status: <span class="${R.ok ? 'rec-ok' : 'rec-bad'}">${R.ok ? 'RECONCILED (Source = Unique = Daily = Site)' : 'CHECK DISCREPANCY'}</span><br/>
      Source: ${R.sourceIssues} slips / ${fmtQty(R.sourceLitres)} L &nbsp;|&nbsp;
      Daily: ${R.dailyIssues} slips / ${fmtQty(R.dailyLitres)} L &nbsp;|&nbsp;
      Assets: ${R.assetIssues} slips / ${fmtQty(R.assetLitres)} L &nbsp;|&nbsp;
      Sites: ${R.siteIssues} slips / ${fmtQty(R.siteLitres)} L
    </p>

    <h2>3. Exception Counts</h2>
    <table>
      <thead><tr><th>Exception Type</th><th class="num">Count</th></tr></thead>
      <tbody>${excSummaryHtml}</tbody>
    </table>
    <div class="print-footer"><span>${esc(meta.reportName)}</span><span>Run ${esc(meta.runId)} · Generated ${esc(meta.generatedAtSlst)}</span></div>
  </section>

  <section class="landscape-sec">
    <h2>4. Site-Wise Working Fleet Summary (${siteSummary.length} site group(s))</h2>
    <table>
      <thead><tr><th>Code</th><th>Operating Project</th><th class="num">Vehicles</th><th class="num">Machinery</th><th class="num">Unclass.</th><th class="num">Total Unique</th><th class="num">Days</th><th class="num">Slips</th><th class="num">Litres</th><th class="num">Cost (LKR)</th><th>Date Span</th></tr></thead>
      <tbody>${siteRowsHtml || '<tr><td colspan="11">No qualifying activity.</td></tr>'}</tbody>
    </table>

    <h2>4b. Day-Wise Site Activity Summary (${dailySiteSummary.length} site-day row(s))</h2>
    <table>
      <thead><tr><th>Date</th><th>Operating Project / Site</th><th class="num">Vehicles</th><th class="num">Machinery</th><th class="num">Unclass.</th><th class="num">Site Unique</th><th class="num">Co. Distinct (Date)</th><th class="num">Slips</th><th class="num">Litres</th><th class="num">Cost (LKR)</th></tr></thead>
      <tbody>${daySiteRowsHtml || '<tr><td colspan="10">No qualifying daily site rows.</td></tr>'}</tbody>
    </table>
  </section>

  <section class="landscape-sec">
    <h2>5. Unique Working Vehicles &amp; Machinery List (${uniqueAssets.length} asset(s))</h2>
    <table>
      <thead><tr><th class="num">#</th><th>Vehicle / Machine</th><th>Category</th><th>Ownership</th><th>Lifecycle</th><th>First Fuel</th><th>Last Fuel</th><th class="num">Days</th><th class="num">Sites</th><th class="num">Slips</th><th class="num">Litres</th><th class="num">Cost</th><th class="num">Latest Meter</th><th>Status</th><th>Historical Sites</th></tr></thead>
      <tbody>${assetRowsHtml || '<tr><td colspan="15">No qualifying assets.</td></tr>'}</tbody>
    </table>
  </section>

  <section class="landscape-sec">
    <h2>6. Daily Working Fleet Register (${dailyRows.length} asset-date-site rows)</h2>
    <table>
      <thead><tr><th>Operating Project / Site</th><th>Vehicle / Machine</th><th>Category</th><th>Ownership</th><th>Fuel</th><th class="num">Slips</th><th class="num">Litres</th><th class="num">Cost</th><th class="num">Meter</th><th>Fuel Source (Tank Project)</th><th>Issue Numbers</th><th>Status / Flags</th></tr></thead>
      <tbody>${dailyGroupedHtml || '<tr><td colspan="12">No qualifying daily rows.</td></tr>'}</tbody>
    </table>
  </section>

  <section class="landscape-sec">
    <h2>7. Fuel, Asset &amp; Site Exceptions (${exceptions.length} item(s))</h2>
    <table>
      <thead><tr><th>ID</th><th>Type</th><th>Sev.</th><th>Excl.</th><th>Date</th><th>Issue Ref</th><th>Asset</th><th>Operating Site</th><th>Dispensing Site</th><th class="num">Litres</th><th>Reason</th></tr></thead>
      <tbody>${excRowsHtml || '<tr><td colspan="11">No exceptions.</td></tr>'}</tbody>
    </table>
    <div class="print-footer"><span>${esc(meta.reportName)} — End of Report</span><span>Run ${esc(meta.runId)} · Generated ${esc(meta.generatedAtSlst)}</span></div>
  </section>
</body>
</html>`;
}

module.exports = {
  buildWorkingFleetWorkbook,
  buildWorkingFleetPrintHtml,
};
