'use strict';

/**
 * Year-End Costing Report Export Builders:
 *   1. buildYearEndWorkbook(data)  -> 14-sheet styled ExcelJS workbook with live formulas
 *   2. buildYearEndPrintHtml(data) -> Executive printable HTML / Save-as-PDF report
 */

const ExcelJS = require('exceljs');

const MONEY = '#,##0.00';
const INT_FMT = '#,##0';
const PCT_FMT = '0.0%';
const THIN = { style: 'thin', color: { argb: 'FFD0D7DE' } };
const MED_NAVY = { style: 'medium', color: { argb: 'FF1E3A5F' } };

const num = (v) => (v == null ? 0 : Number(v) || 0);
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

function colL(n) {
  let s = '';
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = (n - m - 1) / 26;
  }
  return s;
}

function border(c) { c.border = { top: THIN, left: THIN, bottom: THIN, right: THIN }; }

function styleHeader(c) {
  c.font = { bold: true, size: 10, color: { argb: 'FFFFFFFF' } };
  c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
  c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A5F' } };
  border(c);
  return c;
}

function styleSubHeader(ws, row, ncols, text) {
  ws.mergeCells(row, 1, row, ncols);
  const c = ws.getCell(row, 1);
  c.value = text;
  c.font = { bold: true, size: 11, color: { argb: 'FF1E3A5F' } };
  c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF5' } };
  c.alignment = { horizontal: 'left', vertical: 'middle' };
  ws.getRow(row).height = 22;
  for (let i = 1; i <= ncols; i++) border(ws.getCell(row, i));
  return row + 1;
}

function titleBand(ws, ncols, title, subtitle, company) {
  ws.mergeCells(1, 1, 1, ncols);
  const a = ws.getCell(1, 1);
  a.value = company;
  a.font = { bold: true, size: 14, color: { argb: 'FFFFFFFF' } };
  a.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F2744' } };
  a.alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(1).height = 26;

  ws.mergeCells(2, 1, 2, ncols);
  const b = ws.getCell(2, 1);
  b.value = `${title} — ${subtitle}`;
  b.font = { bold: true, size: 11, color: { argb: 'FF1E3A5F' } };
  b.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDCE6F2' } };
  b.alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(2).height = 20;

  ws.views = [{ state: 'frozen', ySplit: 4 }];
}

function putText(ws, row, col, val, opts = {}) {
  const c = ws.getCell(row, col);
  c.value = val == null ? '' : val;
  c.alignment = { horizontal: opts.align || 'left', vertical: 'middle', wrapText: !!opts.wrap };
  if (opts.bold) c.font = { bold: true, color: opts.color ? { argb: opts.color } : undefined };
  if (opts.fill) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: opts.fill } };
  border(c);
  return c;
}

function putMoney(ws, row, col, val, opts = {}) {
  const c = ws.getCell(row, col);
  c.value = r2(val);
  c.numFmt = MONEY;
  c.alignment = { horizontal: 'right', vertical: 'middle' };
  if (opts.bold) c.font = { bold: true, color: opts.color ? { argb: opts.color } : undefined };
  if (opts.fill) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: opts.fill } };
  border(c);
  return c;
}

function putInt(ws, row, col, val, opts = {}) {
  const c = ws.getCell(row, col);
  c.value = Math.round(num(val));
  c.numFmt = INT_FMT;
  c.alignment = { horizontal: 'right', vertical: 'middle' };
  if (opts.bold) c.font = { bold: true };
  if (opts.fill) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: opts.fill } };
  border(c);
  return c;
}

function putFormulaMoney(ws, row, col, formula, result, opts = {}) {
  const c = ws.getCell(row, col);
  c.value = { formula, result: r2(result) };
  c.numFmt = MONEY;
  c.alignment = { horizontal: 'right', vertical: 'middle' };
  c.font = { bold: opts.bold !== false, color: opts.color ? { argb: opts.color } : undefined };
  if (opts.fill) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: opts.fill } };
  c.border = { top: THIN, left: THIN, bottom: MED_NAVY, right: THIN };
  return c;
}

function addSignatures(ws, startRow, ncols) {
  const r = startRow + 2;
  const span = Math.max(1, Math.floor(ncols / 3));
  const sigs = [
    { role: 'Prepared By', title: '(Cost Officer)' },
    { role: 'Checked By', title: '(Mechanical Engineer)' },
    { role: 'Approved By', title: '(Senior Operation Manager)' },
  ];
  sigs.forEach((s, i) => {
    const col = 1 + i * span;
    ws.getCell(r, col).value = '.............................................';
    const rc = ws.getCell(r + 1, col);
    rc.value = s.role;
    rc.font = { bold: true };
    ws.getCell(r + 2, col).value = s.title;
  });
}

function addHeaders(ws, row, headers) {
  headers.forEach((h, i) => styleHeader(ws.getCell(row, i + 1)).value = h);
  ws.getRow(row).height = 24;
  return row + 1;
}

async function buildYearEndWorkbook(data) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'WorkshopOne — Year-End Costing Reporter';
  wb.created = new Date();

  const ct = data.meta.company_title;
  const pl = data.meta.period_label;
  const T = data.totals;

  // =========================================================================
  // SHEET 1: Executive Summary & Total Year Cost
  // =========================================================================
  {
    const ws = wb.addWorksheet('1. Executive Summary');
    [4, 34, 18, 18, 18, 16, 28].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 7, 'YEAR-END COSTING & FINANCIAL EXECUTIVE REPORT', pl, ct);

    let r = 4;
    r = styleSubHeader(ws, r, 7, 'A. GRAND CONSOLIDATED TOTAL YEAR COST (NON-OVERLAPPING WORKSHOP BASIS)');
    r = addHeaders(ws, r, ['#', 'Cost Pillar', 'Count / Txns', 'Annual Cost (Rs.)', 'Monthly Avg (Rs.)', '% Share', 'Accounting Basis']);

    const pillars = [
      ['1', 'Repair Materials, Oils & External (Excl. Internal Labour)', `${T.repair_jobs} jobs`, T.repair_non_labour, 'Material + Job Oil + External (internal labour paid in Salaries below)'],
      ['2', 'Service Filters, Oils & Parts (Excl. Internal Labour)', `${T.service_count} services`, T.service_non_labour, 'Service oils at line total; filters at qty x price (labour in Salaries)'],
      ['3', 'Oils & Lubrication (Direct / Non-Job, Non-Service)', `${T.oil_direct_count} issues`, T.oil_direct_total, 'Excludes transfers & job/service oils (zero double-count)'],
      ['4', 'General Items & Consumables (Direct / Non-Job)', `${T.general_direct_count} issues`, T.general_direct_total, 'Deduplicated via source_issue_id; normalized categories'],
      ['5', 'Battery Cost', `${T.battery_count} issues`, T.battery_total, 'Tyre/Battery ledger + direct store battery issues'],
      ['6', 'Tyre Work Cost', `${T.tyre_count} issues`, T.tyre_total, 'Tyre/Battery ledger + direct store tyre issues'],
      ['7', 'Fabrication Materials (Excl. Internal Labour)', `${T.fabrication_count} jobs`, T.fabrication_non_labour, 'Closed + pending fabrication materials'],
      ['8a', 'Salaries — Workshop Staff (Attendance Real Day-Rate)', '12 months', T.salaries_staff, 'Admin / supervisory staff actual wages'],
      ['8b', 'Salaries — Workshop Mechanics (Attendance Real Day-Rate)', '12 months', T.salaries_mechanics, 'Actual mechanic wages paid (replaces internal job labour — zero double-count)'],
      ['9', 'Workshop Vehicles (Fuel & Rental)', '12 months', T.ws_vehicles_cost, 'Internal workshop support vehicles'],
      ['10', 'Other Site Overheads (Utilities + Overhead Vehicles)', '12 months', T.other_overheads, 'Electricity, internet, telephone, fixed/temp overhead vehicles & misc'],
      ['11', 'Workshop Sundry Allowance (1%)', '12 months', T.total_sundry, '1% sundry on repair, service & fabrication'],
    ];

    const startRow = r;
    const pillarSum = r2(pillars.reduce((a, p) => a + num(p[3]), 0));
    for (const p of pillars) {
      putText(ws, r, 1, p[0], { align: 'center' });
      putText(ws, r, 2, p[1], { bold: true });
      putText(ws, r, 3, p[2], { align: 'right' });
      putMoney(ws, r, 4, p[3]);
      putMoney(ws, r, 5, num(p[3]) / (T.active_months || 1));
      const pct = ws.getCell(r, 6);
      pct.value = pillarSum > 0 ? num(p[3]) / pillarSum : 0;
      pct.numFmt = PCT_FMT;
      pct.alignment = { horizontal: 'right' };
      border(pct);
      putText(ws, r, 7, p[4], { wrap: true });
      r++;
    }
    const endRow = r - 1;
    putText(ws, r, 1, '', { fill: 'FFF2F4F8' });
    putText(ws, r, 2, 'GRAND TOTAL — WORKSHOP ANNUAL COST (RECONCILED)', { bold: true, fill: 'FFE8EEF5' });
    putText(ws, r, 3, `${T.active_months} active mos`, { align: 'right', bold: true, fill: 'FFE8EEF5' });
    putFormulaMoney(ws, r, 4, `SUM(D${startRow}:D${endRow})`, pillarSum, { fill: 'FFE8EEF5' });
    putMoney(ws, r, 5, pillarSum / (T.active_months || 1), { bold: true, fill: 'FFE8EEF5' });
    putText(ws, r, 6, '100.0%', { align: 'right', bold: true, fill: 'FFE8EEF5' });
    putText(ws, r, 7, `Exact Match vs 12 Monthly Reports (Diff: Rs. ${r2(pillarSum - T.grand_total)})`, { bold: true, fill: 'FFE8EEF5' });
    r++;
    putText(ws, r, 1, 'MEMO', { align: 'center', fill: 'FFFEF9E7' });
    putText(ws, r, 2, 'Booked Internal Job Labour (Repair + Service — Memo Only)', { bold: true, fill: 'FFFEF9E7' });
    putText(ws, r, 3, `Recovery: ${T.labour_recovery_pct}%`, { align: 'right', bold: true, fill: 'FFFEF9E7' });
    putMoney(ws, r, 4, T.booked_labour_total, { bold: true, fill: 'FFFEF9E7' });
    putMoney(ws, r, 5, T.booked_labour_total / (T.active_months || 1), { fill: 'FFFEF9E7' });
    putText(ws, r, 6, 'Memo', { align: 'right', fill: 'FFFEF9E7' });
    putText(ws, r, 7, `Repair Labour (${T.repair_labour.toLocaleString()}) + Service Labour (${T.service_labour.toLocaleString()}) vs Mechanic Wages Paid (${T.salaries_mechanics.toLocaleString()})`, { wrap: true, fill: 'FFFEF9E7' });
    r += 2;

    // Separate Annexures (Fuel + Hydraulic)
    r = styleSubHeader(ws, r, 7, 'B. SEPARATE FLEET ANNEXURES (EXCLUDED FROM WORKSHOP MAINTENANCE TOTAL)');
    r = addHeaders(ws, r, ['#', 'Annexure', 'Volume', 'Annual Cost (Rs.)', 'Monthly Avg (Rs.)', 'Scope', 'Notes']);
    putText(ws, r, 1, 'A1', { align: 'center' });
    putText(ws, r, 2, 'Fleet Fuel Consumption (core.fuel_issues)', { bold: true });
    putText(ws, r, 3, `${data.fuel_annex.total_litres.toLocaleString()} L (${data.fuel_annex.total_slips} slips)`, { align: 'right' });
    putMoney(ws, r, 4, data.fuel_annex.total_cost);
    putMoney(ws, r, 5, data.fuel_annex.total_cost / (T.active_months || 1));
    putText(ws, r, 6, 'Fleet Fuel');
    putText(ws, r, 7, 'Tracked separately so maintenance cost stays pure');
    r++;
    putText(ws, r, 1, 'A2', { align: 'center' });
    putText(ws, r, 2, 'Hydraulic Workshop Jobs (hydraulic schema)', { bold: true });
    putText(ws, r, 3, `${data.hydraulic_annex.job_count} jobs`, { align: 'right' });
    putMoney(ws, r, 4, data.hydraulic_annex.total_amount);
    putMoney(ws, r, 5, data.hydraulic_annex.total_amount / (T.active_months || 1));
    putText(ws, r, 6, 'Hydraulic');
    putText(ws, r, 7, 'Separate sibling ledger');
    r++;
    putText(ws, r, 1, '', { fill: 'FFF9FAFB' });
    putText(ws, r, 2, 'TOTAL COMBINED FLEET & WORKSHOP SPEND (INCL. FUEL & HYDRAULIC)', { bold: true, fill: 'FFF2F4F8' });
    putText(ws, r, 3, '', { fill: 'FFF2F4F8' });
    putMoney(ws, r, 4, data.reconciliation.total_fleet_spend_incl_annexes, { bold: true, fill: 'FFF2F4F8' });
    putMoney(ws, r, 5, data.reconciliation.total_fleet_spend_incl_annexes / (T.active_months || 1), { bold: true, fill: 'FFF2F4F8' });
    putText(ws, r, 6, 'Full TCO', { fill: 'FFF2F4F8' });
    putText(ws, r, 7, 'Workshop Grand Total + Fleet Fuel + Hydraulic', { fill: 'FFF2F4F8' });
    r += 2;

    // Workshop P&L + Quarterly Rollup
    r = styleSubHeader(ws, r, 7, 'C. QUARTERLY PERFORMANCE & WORKSHOP PROFIT / LOSS (IN-HOUSE VS OUTSIDE)');
    r = addHeaders(ws, r, ['Quarter', 'Months', 'Workshop Grand Total', 'In-House Absorbed', 'Outside Equivalent', 'Net Saving / (Loss)', 'Saving %']);
    for (const q of data.quarters) {
      putText(ws, r, 1, q.quarter, { bold: true, align: 'center' });
      putText(ws, r, 2, q.months, { align: 'center' });
      putMoney(ws, r, 3, q.grand_total);
      putMoney(ws, r, 4, q.absorbed_cost);
      putMoney(ws, r, 5, q.outside_equiv);
      putMoney(ws, r, 6, q.pl_saving, { bold: true, color: q.pl_saving >= 0 ? 'FF137333' : 'FFC5221F' });
      putText(ws, r, 7, `${q.pl_pct}%`, { align: 'right', bold: true });
      r++;
    }
    putText(ws, r, 1, 'FULL YEAR', { bold: true, align: 'center', fill: 'FFE8EEF5' });
    putText(ws, r, 2, 'Jan–Dec', { align: 'center', bold: true, fill: 'FFE8EEF5' });
    putMoney(ws, r, 3, T.grand_total, { bold: true, fill: 'FFE8EEF5' });
    putMoney(ws, r, 4, T.absorbed_cost, { bold: true, fill: 'FFE8EEF5' });
    putMoney(ws, r, 5, T.outside_equiv, { bold: true, fill: 'FFE8EEF5' });
    putMoney(ws, r, 6, T.pl_saving, { bold: true, fill: 'FFE8EEF5', color: T.pl_saving >= 0 ? 'FF137333' : 'FFC5221F' });
    putText(ws, r, 7, `${T.pl_pct}%`, { align: 'right', bold: true, fill: 'FFE8EEF5' });
    r += 2;

    // Gross-vs-Net Deduplication Bridge
    r = styleSubHeader(ws, r, 7, 'D. GROSS-VS-NET DEDUPLICATION BRIDGE (ZERO DOUBLE-COUNTING PROOF)');
    r = addHeaders(ws, r, ['#', 'Category', 'Gross Total Spend', 'Inside Repairs', 'Inside Services', 'Net Standalone', 'Reconciliation Rule']);
    data.reconciliation.deduplication_bridge.forEach((b, idx) => {
      putText(ws, r, 1, String(idx + 1), { align: 'center' });
      putText(ws, r, 2, b.pillar, { bold: true });
      putMoney(ws, r, 3, b.gross_consumption, { bold: true });
      putMoney(ws, r, 4, b.inside_repairs);
      putMoney(ws, r, 5, b.inside_services);
      putMoney(ws, r, 6, b.net_standalone_bucket);
      putText(ws, r, 7, b.note, { wrap: true });
      r++;
    });

    addSignatures(ws, r, 7);
  }

  // =========================================================================
  // SHEET 2: Monthwise Master Matrix (Jan–Dec)
  // =========================================================================
  {
    const ws = wb.addWorksheet('2. Monthwise Matrix');
    [12, 8, 15, 15, 15, 15, 13, 13, 15, 14, 14, 17, 15, 10].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 14, 'MONTHWISE MASTER COST MATRIX (JAN – DEC)', pl, ct);
    let r = addHeaders(ws, 4, [
      'Month', 'Jobs', 'Repair Cost', 'Service Cost', 'Direct Oils', 'Direct General',
      'Battery', 'Tyre', 'Salaries', 'WS Vehicles', 'Overheads', 'Grand Total', 'P&L Saving', 'MoM %',
    ]);
    const sRow = r;
    for (const m of data.monthly_matrix) {
      putText(ws, r, 1, m.month_name, { bold: true });
      putInt(ws, r, 2, m.repair_jobs + m.service_count);
      putMoney(ws, r, 3, m.repair_total);
      putMoney(ws, r, 4, m.service_total);
      putMoney(ws, r, 5, m.oil_direct_total);
      putMoney(ws, r, 6, m.general_direct_total);
      putMoney(ws, r, 7, m.battery_total);
      putMoney(ws, r, 8, m.tyre_total);
      putMoney(ws, r, 9, m.salaries_total);
      putMoney(ws, r, 10, m.ws_vehicles_cost);
      putMoney(ws, r, 11, m.other_overheads);
      putMoney(ws, r, 12, m.grand_total, { bold: true, fill: 'FFF7FAFC' });
      putMoney(ws, r, 13, m.pl_saving, { color: m.pl_saving >= 0 ? 'FF137333' : 'FFC5221F' });
      putText(ws, r, 14, `${m.mom_pct >= 0 ? '+' : ''}${m.mom_pct}%`, { align: 'right' });
      r++;
    }
    const eRow = r - 1;
    putText(ws, r, 1, 'TOTAL', { bold: true, fill: 'FFE8EEF5' });
    putInt(ws, r, 2, T.repair_jobs + T.service_count, { bold: true, fill: 'FFE8EEF5' });
    const colVals = [
      T.repair_total, T.service_total, T.oil_direct_total, T.general_direct_total,
      T.battery_total, T.tyre_total, T.salaries_total, T.ws_vehicles_cost, T.other_overheads, T.grand_total, T.pl_saving,
    ];
    colVals.forEach((v, idx) => {
      const col = idx + 3;
      const L = colL(col);
      putFormulaMoney(ws, r, col, `SUM(${L}${sRow}:${L}${eRow})`, v, { fill: 'FFE8EEF5' });
    });
    putText(ws, r, 14, '100%', { align: 'right', bold: true, fill: 'FFE8EEF5' });
  }

  // =========================================================================
  // SHEET 3: Lubricants & Oils Annual Report
  // =========================================================================
  {
    const ws = wb.addWorksheet('3. Lubricants & Oils');
    [28, 8, 10, 14, 14, 16, 16, 16, 16].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 9, 'LUBRICANTS & OILS ANNUAL REPORT (GROSS & NET)', pl, ct);
    let r = 4;
    r = styleSubHeader(ws, r, 9, `A. GROSS OIL CONSUMPTION BY PRODUCT / GRADE (Total Litres: ${data.lubricants.gross_ledger_litres.toLocaleString()} | Gross Value: Rs. ${data.lubricants.gross_ledger_cost.toLocaleString()})`);
    r = addHeaders(ws, r, ['Oil Product / Grade', 'Unit', 'Issues', 'Total Qty', 'Avg Rate/L', 'Gross Cost (Rs.)', 'Direct Oil', 'Repair Oil', 'Service Oil']);
    const sRow = r;
    for (const p of data.lubricants.by_product) {
      putText(ws, r, 1, p.product, { bold: true });
      putText(ws, r, 2, p.unit, { align: 'center' });
      putInt(ws, r, 3, p.lines);
      putMoney(ws, r, 4, p.qty);
      putMoney(ws, r, 5, p.avg_unit_price);
      putMoney(ws, r, 6, p.cost, { bold: true });
      putMoney(ws, r, 7, p.direct_cost);
      putMoney(ws, r, 8, p.repair_cost);
      putMoney(ws, r, 9, p.service_cost);
      r++;
    }
    if (r > sRow) {
      putText(ws, r, 1, 'TOTAL', { bold: true, fill: 'FFE8EEF5' });
      putText(ws, r, 2, '', { fill: 'FFE8EEF5' });
      putInt(ws, r, 3, data.lubricants.gross_ledger_lines, { bold: true, fill: 'FFE8EEF5' });
      putMoney(ws, r, 4, data.lubricants.gross_ledger_litres, { bold: true, fill: 'FFE8EEF5' });
      putText(ws, r, 5, '', { fill: 'FFE8EEF5' });
      putFormulaMoney(ws, r, 6, `SUM(F${sRow}:F${r - 1})`, data.lubricants.gross_ledger_cost, { fill: 'FFE8EEF5' });
      putFormulaMoney(ws, r, 7, `SUM(G${sRow}:G${r - 1})`, data.lubricants.by_product.reduce((a, x) => a + x.direct_cost, 0), { fill: 'FFE8EEF5' });
      putFormulaMoney(ws, r, 8, `SUM(H${sRow}:H${r - 1})`, data.lubricants.by_product.reduce((a, x) => a + x.repair_cost, 0), { fill: 'FFE8EEF5' });
      putFormulaMoney(ws, r, 9, `SUM(I${sRow}:I${r - 1})`, data.lubricants.by_product.reduce((a, x) => a + x.service_cost, 0), { fill: 'FFE8EEF5' });
      r += 2;
    }

    r = styleSubHeader(ws, r, 9, 'B. TOP 25 OIL-CONSUMING VEHICLES / EQUIPMENT');
    r = addHeaders(ws, r, ['Vehicle / Equipment', 'Issues', 'Total Qty (L)', 'Total Oil Cost (Rs.)', '', '', '', '', '']);
    for (const v of data.lubricants.top_vehicles) {
      putText(ws, r, 1, v.vehicle, { bold: true });
      putInt(ws, r, 2, v.lines);
      putMoney(ws, r, 3, v.qty);
      putMoney(ws, r, 4, v.cost, { bold: true });
      r++;
    }
  }

  // =========================================================================
  // SHEET 4: Filters Annual Report
  // =========================================================================
  {
    const ws = wb.addWorksheet('4. Filters Annual');
    [24, 12, 12, 16, 16, 16, 16, 10].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 8, 'FILTERS ANNUAL CONSUMPTION & COST REPORT', pl, ct);
    let r = 4;
    r = styleSubHeader(ws, r, 8, `A. FILTERS BY CATEGORY (Total Qty: ${data.filters.total_qty} | Total Spend: Rs. ${data.filters.total_cost.toLocaleString()})`);
    r = addHeaders(ws, r, ['Filter Category', 'Lines', 'Total Qty', 'Total Cost (Rs.)', 'Service Filters', 'Repair Filters', 'Direct Store', '% Share']);
    const sRow = r;
    for (const c of data.filters.by_category) {
      putText(ws, r, 1, c.category, { bold: true });
      putInt(ws, r, 2, c.lines);
      putMoney(ws, r, 3, c.qty);
      putMoney(ws, r, 4, c.cost, { bold: true });
      putMoney(ws, r, 5, c.service_cost);
      putMoney(ws, r, 6, c.repair_cost);
      putMoney(ws, r, 7, c.direct_cost);
      putText(ws, r, 8, data.filters.total_cost > 0 ? `${r2((c.cost / data.filters.total_cost) * 100)}%` : '0%', { align: 'right' });
      r++;
    }
    if (r > sRow) {
      putText(ws, r, 1, 'TOTAL FILTERS', { bold: true, fill: 'FFE8EEF5' });
      putInt(ws, r, 2, data.filters.total_lines, { bold: true, fill: 'FFE8EEF5' });
      putMoney(ws, r, 3, data.filters.total_qty, { bold: true, fill: 'FFE8EEF5' });
      putFormulaMoney(ws, r, 4, `SUM(D${sRow}:D${r - 1})`, data.filters.total_cost, { fill: 'FFE8EEF5' });
      putFormulaMoney(ws, r, 5, `SUM(E${sRow}:E${r - 1})`, data.filters.service_cost, { fill: 'FFE8EEF5' });
      putFormulaMoney(ws, r, 6, `SUM(F${sRow}:F${r - 1})`, data.filters.repair_cost, { fill: 'FFE8EEF5' });
      putFormulaMoney(ws, r, 7, `SUM(G${sRow}:G${r - 1})`, data.filters.direct_cost, { fill: 'FFE8EEF5' });
      putText(ws, r, 8, '100%', { align: 'right', bold: true, fill: 'FFE8EEF5' });
      r += 2;
    }

    r = styleSubHeader(ws, r, 8, 'B. TOP 40 FILTER PART NUMBERS (ABC SPEND ANALYSIS)');
    r = addHeaders(ws, r, ['Filter Part No / Name', 'Category', 'Lines', 'Qty', 'Total Cost (Rs.)', 'Share %', 'Cum %', 'ABC']);
    for (const p of data.filters.top_parts) {
      putText(ws, r, 1, p.part_no, { bold: true });
      putText(ws, r, 2, p.category);
      putInt(ws, r, 3, p.lines);
      putMoney(ws, r, 4, p.qty);
      putMoney(ws, r, 5, p.cost);
      putText(ws, r, 6, `${p.share_pct}%`, { align: 'right' });
      putText(ws, r, 7, `${p.cum_share_pct}%`, { align: 'right' });
      putText(ws, r, 8, p.abc_class, { align: 'center', bold: true });
      r++;
    }
  }

  // =========================================================================
  // SHEET 5: General Items & Consumables ABC
  // =========================================================================
  {
    const ws = wb.addWorksheet('5. General Items');
    [34, 20, 10, 12, 16, 10, 10, 8].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 8, 'GENERAL ITEMS & CONSUMABLES — ABC ANALYSIS', pl, ct);
    let r = 4;
    r = styleSubHeader(ws, r, 8, `TOP 60 GENERAL ITEMS BY SPEND (Direct Net: Rs. ${data.general_items.net_direct_cost.toLocaleString()} | Inside Repairs: Rs. ${data.general_items.repair_general_cost.toLocaleString()})`);
    r = addHeaders(ws, r, ['Item Description', 'Normalized Category', 'Issues', 'Total Qty', 'Total Cost (Rs.)', 'Share %', 'Cum %', 'ABC']);
    const sRow = r;
    for (const g of data.general_items.abc_items) {
      putText(ws, r, 1, g.item, { bold: g.abc_class === 'A' });
      putText(ws, r, 2, g.category);
      putInt(ws, r, 3, g.lines);
      putMoney(ws, r, 4, g.qty);
      putMoney(ws, r, 5, g.cost);
      putText(ws, r, 6, `${g.share_pct}%`, { align: 'right' });
      putText(ws, r, 7, `${g.cum_share_pct}%`, { align: 'right' });
      putText(ws, r, 8, g.abc_class, { align: 'center', bold: true });
      r++;
    }
    if (r > sRow) {
      putText(ws, r, 1, 'SUBTOTAL (TOP 60 ITEMS)', { bold: true, fill: 'FFE8EEF5' });
      putText(ws, r, 2, '', { fill: 'FFE8EEF5' });
      putText(ws, r, 3, '', { fill: 'FFE8EEF5' });
      putText(ws, r, 4, '', { fill: 'FFE8EEF5' });
      putFormulaMoney(ws, r, 5, `SUM(E${sRow}:E${r - 1})`, data.general_items.abc_items.reduce((a, x) => a + x.cost, 0), { fill: 'FFE8EEF5' });
    }
  }

  // =========================================================================
  // SHEET 6: Repair Details Register + Open WIP Accrual
  // =========================================================================
  {
    const ws = wb.addWorksheet('6. Repair Details');
    [10, 14, 12, 18, 18, 30, 14, 14, 13, 13, 13, 15, 15].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 13, 'REPAIR DETAILS FULL-YEAR REGISTER & OPEN WIP ACCRUAL', pl, ct);
    let r = 4;
    r = styleSubHeader(ws, r, 13, `A. COMPLETED & PARTIALLY-CLOSED REPAIR JOBS (${data.repairs.closed_jobs.length} jobs)`);
    r = addHeaders(ws, r, ['Month', 'Job No', 'Completed', 'Vehicle', 'Project / Site', 'Work Description', 'Labour', 'Material', 'Oil', 'General', 'External', 'Total Cost', 'Outside Est.']);
    const sRow = r;
    for (const j of data.repairs.closed_jobs) {
      putText(ws, r, 1, j.ym);
      putText(ws, r, 2, j.job_no, { bold: true });
      putText(ws, r, 3, String(j.completed_at || '').slice(0, 10));
      putText(ws, r, 4, j.vehicle || j.reg || j.code || '');
      putText(ws, r, 5, j.project || j.site || '');
      putText(ws, r, 6, String(j.description || '').slice(0, 120), { wrap: true });
      putMoney(ws, r, 7, j.labour);
      putMoney(ws, r, 8, j.material);
      putMoney(ws, r, 9, j.oil);
      putMoney(ws, r, 10, j.general);
      putMoney(ws, r, 11, j.other);
      putMoney(ws, r, 12, j.total, { bold: true });
      putMoney(ws, r, 13, j.outside_estimate);
      r++;
    }
    if (r > sRow) {
      putText(ws, r, 1, 'TOTAL', { bold: true, fill: 'FFE8EEF5' });
      putFormulaMoney(ws, r, 12, `SUM(L${sRow}:L${r - 1})`, data.repairs.closed_jobs.reduce((a, x) => a + num(x.total), 0), { fill: 'FFE8EEF5' });
      putFormulaMoney(ws, r, 13, `SUM(M${sRow}:M${r - 1})`, data.repairs.closed_jobs.reduce((a, x) => a + num(x.outside_estimate), 0), { fill: 'FFE8EEF5' });
      r += 2;
    }

    r = styleSubHeader(ws, r, 13, `B. YEAR-END OPEN WIP ACCRUAL (${data.repairs.open_wip_count} open jobs — Accrued Cost: Rs. ${data.repairs.open_wip_accrued_total.toLocaleString()})`);
    r = addHeaders(ws, r, ['Status', 'Job No', 'Opened', 'Vehicle', 'Project / Site', 'Work Description', 'Labour', 'Material', 'Oil', 'General', 'External', 'Accrued WIP', 'Type']);
    for (const w of data.repairs.open_wip) {
      putText(ws, r, 1, w.status, { bold: true });
      putText(ws, r, 2, w.job_no);
      putText(ws, r, 3, w.created_at);
      putText(ws, r, 4, w.vehicle);
      putText(ws, r, 5, w.project || '');
      putText(ws, r, 6, String(w.description || '').slice(0, 120));
      putMoney(ws, r, 7, w.labour_cost);
      putMoney(ws, r, 8, w.material_cost);
      putMoney(ws, r, 9, w.oil_cost);
      putMoney(ws, r, 10, w.general_cost);
      putMoney(ws, r, 11, w.external_cost);
      putMoney(ws, r, 12, w.accrued_cost, { bold: true });
      putText(ws, r, 13, w.type || 'repair');
      r++;
    }
  }

  // =========================================================================
  // SHEET 7: Service Details Register
  // =========================================================================
  {
    const ws = wb.addWorksheet('7. Service Details');
    [10, 12, 14, 18, 16, 18, 14, 14, 13, 13, 13, 15, 15].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 13, 'SERVICE DETAILS FULL-YEAR REGISTER', pl, ct);
    let r = addHeaders(ws, 4, ['Month', 'Date', 'Job No', 'Vehicle', 'Asset Type', 'Site / Project', 'Filters', 'Oils', 'Parts', 'Labour', 'Sundry', 'Total Cost', 'Outside Est.']);
    const sRow = r;
    for (const sv of data.services.rows) {
      putText(ws, r, 1, sv.ym);
      putText(ws, r, 2, String(sv.service_date || '').slice(0, 10));
      putText(ws, r, 3, sv.job_no || '');
      putText(ws, r, 4, sv.vehicle || '', { bold: true });
      putText(ws, r, 5, sv.atype || '');
      putText(ws, r, 6, sv.site_location || '');
      putMoney(ws, r, 7, sv.filter);
      putMoney(ws, r, 8, sv.oil);
      putMoney(ws, r, 9, sv.other);
      putMoney(ws, r, 10, sv.labour);
      putMoney(ws, r, 11, sv.sundry);
      putMoney(ws, r, 12, sv.total, { bold: true });
      putMoney(ws, r, 13, sv.outsideWithTrn || sv.outside_estimate);
      r++;
    }
    if (r > sRow) {
      putText(ws, r, 1, 'TOTAL', { bold: true, fill: 'FFE8EEF5' });
      [7, 8, 9, 10, 11, 12, 13].forEach((col) => {
        const L = colL(col);
        putFormulaMoney(ws, r, col, `SUM(${L}${sRow}:${L}${r - 1})`, 0, { fill: 'FFE8EEF5' });
      });
    }
  }

  // =========================================================================
  // SHEET 8: Fleet Asset-Wise Annual TCO & Pareto 80/20
  // =========================================================================
  {
    const ws = wb.addWorksheet('8. Fleet Asset TCO');
    [7, 20, 16, 8, 15, 8, 15, 14, 14, 14, 16, 10, 8, 15, 16].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 15, 'FLEET ASSET-WISE ANNUAL TCO & PARETO 80/20', pl, ct);
    let r = addHeaders(ws, 4, [
      'Rank', 'Vehicle / Asset', 'Asset Type', 'Rep #', 'Repair Cost', 'Svc #', 'Service Cost',
      'Direct Oil', 'Direct Gen', 'Bat + Tyre', 'Maint. Total', 'Cum %', 'ABC', 'Fuel Annex', 'TCO incl. Fuel',
    ]);
    for (const v of data.vehicles.rows) {
      putInt(ws, r, 1, v.rank);
      putText(ws, r, 2, v.vehicle, { bold: v.abc_class === 'A' });
      putText(ws, r, 3, v.asset_type);
      putInt(ws, r, 4, v.repair_count);
      putMoney(ws, r, 5, v.repair_cost);
      putInt(ws, r, 6, v.service_count);
      putMoney(ws, r, 7, v.service_cost);
      putMoney(ws, r, 8, v.direct_oil_cost);
      putMoney(ws, r, 9, v.direct_general_cost);
      putMoney(ws, r, 10, v.battery_cost + v.tyre_cost);
      putMoney(ws, r, 11, v.maintenance_total, { bold: true });
      putText(ws, r, 12, `${v.cum_share_pct}%`, { align: 'right' });
      putText(ws, r, 13, v.abc_class, { align: 'center', bold: true });
      putMoney(ws, r, 14, v.fuel_cost);
      putMoney(ws, r, 15, v.tco_with_fuel, { bold: true });
      r++;
    }
  }

  // =========================================================================
  // SHEET 9: Project / Site Cost Attribution
  // =========================================================================
  {
    const ws = wb.addWorksheet('9. Project & Site Cost');
    [32, 10, 10, 16, 16, 15, 15, 15, 17, 10].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 10, 'PROJECT / SITE ANNUAL COST ATTRIBUTION', pl, ct);
    let r = addHeaders(ws, 4, ['Project / Site', 'Jobs', 'Services', 'Repair Cost', 'Service Cost', 'Direct Oil', 'Direct Gen', 'Bat & Tyre', 'Total Cost', '% Share']);
    const sRow = r;
    for (const p of data.projects) {
      putText(ws, r, 1, p.project, { bold: true });
      putInt(ws, r, 2, p.job_count);
      putInt(ws, r, 3, p.service_count);
      putMoney(ws, r, 4, p.repair_cost);
      putMoney(ws, r, 5, p.service_cost);
      putMoney(ws, r, 6, p.direct_oil_cost);
      putMoney(ws, r, 7, p.direct_general_cost);
      putMoney(ws, r, 8, p.battery_tyre_cost);
      putMoney(ws, r, 9, p.total_cost, { bold: true });
      putText(ws, r, 10, `${p.share_pct}%`, { align: 'right' });
      r++;
    }
    if (r > sRow) {
      putText(ws, r, 1, 'TOTAL', { bold: true, fill: 'FFE8EEF5' });
      putFormulaMoney(ws, r, 9, `SUM(I${sRow}:I${r - 1})`, data.projects.reduce((a, x) => a + x.total_cost, 0), { fill: 'FFE8EEF5' });
    }
  }

  // =========================================================================
  // SHEET 10: Purchase Source & Top Suppliers
  // =========================================================================
  {
    const ws = wb.addWorksheet('10. Purchase & Suppliers');
    [36, 14, 18, 12].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 4, 'PURCHASE SOURCE & TOP SUPPLIERS (GRN)', pl, ct);
    let r = 4;
    r = styleSubHeader(ws, r, 4, 'A. BY PURCHASE SOURCE');
    r = addHeaders(ws, r, ['Purchase Source', 'GRN Lines', 'Total Spend (Rs.)', '% Share']);
    const totSrc = data.purchasing.by_source.reduce((a, x) => a + num(x.total_cost), 0);
    for (const s of data.purchasing.by_source) {
      putText(ws, r, 1, s.source, { bold: true });
      putInt(ws, r, 2, s.grn_lines);
      putMoney(ws, r, 3, s.total_cost, { bold: true });
      putText(ws, r, 4, totSrc > 0 ? `${r2((num(s.total_cost) / totSrc) * 100)}%` : '0%', { align: 'right' });
      r++;
    }
    r += 1;
    r = styleSubHeader(ws, r, 4, 'B. TOP 20 SUPPLIERS');
    r = addHeaders(ws, r, ['Supplier Name', 'GRN Lines', 'Total Spend (Rs.)', '% Share']);
    for (const sp of data.purchasing.top_suppliers) {
      putText(ws, r, 1, sp.supplier, { bold: true });
      putInt(ws, r, 2, sp.grn_lines);
      putMoney(ws, r, 3, sp.total_cost);
      putText(ws, r, 4, totSrc > 0 ? `${r2((num(sp.total_cost) / totSrc) * 100)}%` : '0%', { align: 'right' });
      r++;
    }
  }

  // =========================================================================
  // SHEET 11: Salaries, Labour & Overheads
  // =========================================================================
  {
    const ws = wb.addWorksheet('11. Salaries & Overheads');
    [14, 16, 16, 16, 16, 16, 18].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 7, 'SALARIES, LABOUR & WORKSHOP OVERHEADS (12 MONTHS)', pl, ct);
    let r = addHeaders(ws, 4, ['Month', 'Staff Salaries', 'Mechanic Wages', 'Total Salaries', 'WS Vehicles', 'Site Overheads', 'Total Absorbed']);
    const sRow = r;
    for (const m of data.monthly_matrix) {
      putText(ws, r, 1, m.month_name, { bold: true });
      putMoney(ws, r, 2, m.salaries_staff);
      putMoney(ws, r, 3, m.salaries_mechanics);
      putMoney(ws, r, 4, m.salaries_total, { bold: true });
      putMoney(ws, r, 5, m.ws_vehicles_cost);
      putMoney(ws, r, 6, m.other_overheads);
      putMoney(ws, r, 7, m.absorbed_cost, { bold: true, fill: 'FFF7FAFC' });
      r++;
    }
    putText(ws, r, 1, 'TOTAL', { bold: true, fill: 'FFE8EEF5' });
    [2, 3, 4, 5, 6, 7].forEach((col, i) => {
      const L = colL(col);
      const vals = [T.salaries_staff, T.salaries_mechanics, T.salaries_total, T.ws_vehicles_cost, T.other_overheads, T.absorbed_cost];
      putFormulaMoney(ws, r, col, `SUM(${L}${sRow}:${L}${r - 1})`, vals[i], { fill: 'FFE8EEF5' });
    });
  }

  // =========================================================================
  // SHEET 12: Tyres, Batteries & Fabrication Annex
  // =========================================================================
  {
    const ws = wb.addWorksheet('12. Tyres, Bat & Fab');
    [10, 12, 12, 18, 18, 26, 10, 14, 16].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 9, 'TYRES, BATTERIES & FABRICATION SCHEDULE', pl, ct);
    let r = addHeaders(ws, 4, ['Month', 'Type', 'Date', 'Vehicle', 'Site', 'Category / Description', 'Qty', 'Unit Price', 'Total Cost']);
    for (const b of data.tyres_batteries_fab.battery_rows) {
      putText(ws, r, 1, b.ym); putText(ws, r, 2, 'Battery', { bold: true }); putText(ws, r, 3, b.issue_date);
      putText(ws, r, 4, b.vehicle); putText(ws, r, 5, b.site); putText(ws, r, 6, b.category);
      putMoney(ws, r, 7, b.qty); putMoney(ws, r, 8, b.unit_price); putMoney(ws, r, 9, b.cost, { bold: true });
      r++;
    }
    for (const t of data.tyres_batteries_fab.tyre_rows) {
      putText(ws, r, 1, t.ym); putText(ws, r, 2, 'Tyre', { bold: true }); putText(ws, r, 3, t.issue_date);
      putText(ws, r, 4, t.vehicle); putText(ws, r, 5, t.site); putText(ws, r, 6, t.category);
      putMoney(ws, r, 7, t.qty); putMoney(ws, r, 8, t.unit_price); putMoney(ws, r, 9, t.cost, { bold: true });
      r++;
    }
    for (const f of data.tyres_batteries_fab.fabrication_rows) {
      putText(ws, r, 1, f.ym); putText(ws, r, 2, 'Fabrication', { bold: true }); putText(ws, r, 3, String(f.completed_at || '').slice(0, 10));
      putText(ws, r, 4, f.vehicle || f.job_no); putText(ws, r, 5, f.project || f.site); putText(ws, r, 6, f.description || '');
      putInt(ws, r, 7, 1); putMoney(ws, r, 8, f.total); putMoney(ws, r, 9, f.total, { bold: true });
      r++;
    }
  }

  // =========================================================================
  // SHEET 13: Fleet Fuel & Hydraulic Annex
  // =========================================================================
  {
    const ws = wb.addWorksheet('13. Fuel & Hydraulic');
    [22, 12, 16, 18].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 4, 'SEPARATE ANNEX: FLEET FUEL & HYDRAULIC JOBS', pl, ct);
    let r = 4;
    r = styleSubHeader(ws, r, 4, 'A. FLEET FUEL BY MONTH (core.fuel_issues)');
    r = addHeaders(ws, r, ['Month', 'Fuel Slips', 'Litres', 'Total Cost (Rs.)']);
    for (const f of data.fuel_annex.monthly) {
      putText(ws, r, 1, f.month_short, { bold: true });
      putInt(ws, r, 2, f.slips);
      putMoney(ws, r, 3, f.litres);
      putMoney(ws, r, 4, f.cost, { bold: true });
      r++;
    }
    putText(ws, r, 1, 'TOTAL FUEL', { bold: true, fill: 'FFE8EEF5' });
    putInt(ws, r, 2, data.fuel_annex.total_slips, { bold: true, fill: 'FFE8EEF5' });
    putMoney(ws, r, 3, data.fuel_annex.total_litres, { bold: true, fill: 'FFE8EEF5' });
    putMoney(ws, r, 4, data.fuel_annex.total_cost, { bold: true, fill: 'FFE8EEF5' });
    r += 2;
    r = styleSubHeader(ws, r, 4, 'B. HYDRAULIC WORKSHOP SUMMARY');
    putText(ws, r, 1, 'Hydraulic Job Cards', { bold: true });
    putInt(ws, r, 2, data.hydraulic_annex.job_count);
    putText(ws, r, 3, 'Total Value');
    putMoney(ws, r, 4, data.hydraulic_annex.total_amount, { bold: true });
  }

  // =========================================================================
  // SHEET 14: Year-End Audit & Exceptions Pack
  // =========================================================================
  {
    const ws = wb.addWorksheet('14. Audit & Exceptions');
    [36, 22, 14, 16, 28].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 5, 'YEAR-END AUDIT, RECONCILIATION & DATA EXCEPTIONS', pl, ct);
    let r = 4;
    r = styleSubHeader(ws, r, 5, 'A. 12-MONTH RECONCILIATION PROOF');
    r = addHeaders(ws, r, ['Check Item', 'Sum of 12 Monthly Reports', 'Year-End Total', 'Variance', 'Status']);
    putText(ws, r, 1, 'Workshop Grand Total Reconciliation', { bold: true });
    putMoney(ws, r, 2, data.reconciliation.sum_of_12_monthly_reports);
    putMoney(ws, r, 3, data.reconciliation.year_end_grand_total);
    putMoney(ws, r, 4, data.reconciliation.variance);
    putText(ws, r, 5, data.reconciliation.is_balanced ? 'BALANCED (0.00 DIFF)' : 'CHECK VARIANCE', {
      bold: true, color: data.reconciliation.is_balanced ? 'FF137333' : 'FFC5221F',
    });
    r += 2;

    r = styleSubHeader(ws, r, 5, 'B. UNPRICED LINES & DATA INTEGRITY EXCEPTIONS');
    r = addHeaders(ws, r, ['Source Table / Check', 'Category', 'Exception Count', 'Unpriced Qty', 'Action Required']);
    for (const a of data.audit.by_table) {
      putText(ws, r, 1, a.label, { bold: true });
      putText(ws, r, 2, a.tbl === 'unresolved_aliases' ? 'Alias Linkage' : 'Zero/Null Unit Price');
      putInt(ws, r, 3, a.unpriced_count, { bold: true });
      putMoney(ws, r, 4, a.unpriced_qty);
      putText(ws, r, 5, a.tbl === 'unresolved_aliases' ? 'Link pending aliases in Alias Queue' : 'Review & enter unit prices before final lock');
      r++;
    }
    r += 1;

    r = styleSubHeader(ws, r, 5, 'C. TOP 25 UNPRICED ITEMS IN STORE ISSUES (PRIORITY PRICING LIST)');
    r = addHeaders(ws, r, ['Item Description', 'Category', 'Unpriced Lines', 'Total Qty', 'Priority']);
    data.audit.top_unpriced_items.forEach((u, idx) => {
      putText(ws, r, 1, u.item);
      putText(ws, r, 2, u.category);
      putInt(ws, r, 3, u.lines);
      putMoney(ws, r, 4, u.total_qty);
      putText(ws, r, 5, idx < 10 ? 'HIGH' : 'MEDIUM', { align: 'center', bold: idx < 10 });
      r++;
    });
  }

  return wb;
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fmtMoney(v) {
  return 'Rs. ' + Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function buildYearEndPrintHtml(data) {
  const T = data.totals;
  const plPositive = T.pl_saving >= 0;
  const monthRows = data.monthly_matrix.map((m) => `
    <tr>
      <td><b>${esc(m.month_name)}</b></td>
      <td class="num">${m.repair_jobs + m.service_count}</td>
      <td class="num">${fmtMoney(m.repair_total)}</td>
      <td class="num">${fmtMoney(m.service_total)}</td>
      <td class="num">${fmtMoney(m.oil_direct_total)}</td>
      <td class="num">${fmtMoney(m.general_direct_total)}</td>
      <td class="num">${fmtMoney(m.battery_total + m.tyre_total)}</td>
      <td class="num">${fmtMoney(m.salaries_total)}</td>
      <td class="num">${fmtMoney(m.ws_vehicles_cost + m.other_overheads)}</td>
      <td class="num"><b>${fmtMoney(m.grand_total)}</b></td>
      <td class="num" style="color:${m.pl_saving >= 0 ? '#137333' : '#c5221f'}">${fmtMoney(m.pl_saving)}</td>
    </tr>`).join('');

  const filterCatRows = data.filters.by_category.map((c) => `
    <tr>
      <td><b>${esc(c.category)}</b></td>
      <td class="num">${c.lines}</td>
      <td class="num">${c.qty}</td>
      <td class="num">${fmtMoney(c.service_cost)}</td>
      <td class="num">${fmtMoney(c.repair_cost)}</td>
      <td class="num">${fmtMoney(c.direct_cost)}</td>
      <td class="num"><b>${fmtMoney(c.cost)}</b></td>
    </tr>`).join('');

  const oilProdRows = data.lubricants.by_product.slice(0, 15).map((p) => `
    <tr>
      <td><b>${esc(p.product)}</b></td>
      <td class="num">${p.lines}</td>
      <td class="num">${Number(p.qty).toLocaleString()} ${esc(p.unit)}</td>
      <td class="num">${fmtMoney(p.avg_unit_price)}</td>
      <td class="num"><b>${fmtMoney(p.cost)}</b></td>
    </tr>`).join('');

  const topVehRows = data.vehicles.rows.slice(0, 15).map((v) => `
    <tr>
      <td class="num">${v.rank}</td>
      <td><b>${esc(v.vehicle)}</b></td>
      <td>${esc(v.asset_type)}</td>
      <td class="num">${v.repair_count} / ${v.service_count}</td>
      <td class="num">${fmtMoney(v.repair_cost)}</td>
      <td class="num">${fmtMoney(v.service_cost)}</td>
      <td class="num">${fmtMoney(v.direct_oil_cost + v.direct_general_cost)}</td>
      <td class="num"><b>${fmtMoney(v.maintenance_total)}</b></td>
      <td class="num">${v.cum_share_pct}%</td>
    </tr>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Year-End Costing Report — ${esc(data.meta.period_label)}</title>
<style>
  @page { size: A4 landscape; margin: 12mm; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #1f2937; font-size: 11px; margin: 0; padding: 18px; }
  .banner { background: #0f2744; color: #fff; padding: 14px 18px; border-radius: 6px; display: flex; justify-content: space-between; align-items: center; }
  .banner h1 { margin: 0; font-size: 18px; letter-spacing: 0.3px; }
  .banner .sub { font-size: 12px; opacity: 0.9; margin-top: 3px; }
  .no-print { margin: 12px 0; display: flex; gap: 8px; }
  .btn { background: #1e3a5f; color: #fff; border: none; padding: 7px 14px; border-radius: 4px; cursor: pointer; font-weight: 600; text-decoration: none; font-size: 12px; }
  .kpis { display: grid; grid-template-columns: repeat(5, 1fr); gap: 10px; margin: 14px 0; }
  .kpi { border: 1px solid #d0d7de; border-radius: 6px; padding: 10px 12px; background: #f8fafc; }
  .kpi .lbl { font-size: 10px; text-transform: uppercase; color: #64748b; font-weight: 600; }
  .kpi .val { font-size: 15px; font-weight: 700; margin-top: 4px; color: #0f2744; }
  .kpi .sub { font-size: 10px; color: #475569; margin-top: 2px; }
  h2 { font-size: 13px; color: #0f2744; border-bottom: 2px solid #1e3a5f; padding-bottom: 4px; margin: 18px 0 8px; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 12px; }
  th, td { border: 1px solid #d0d7de; padding: 5px 7px; }
  th { background: #1e3a5f; color: #fff; text-align: left; font-size: 10px; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  tr:nth-child(even) td { background: #f8fafc; }
  tr.total td { background: #e8eef5 !important; font-weight: 700; border-top: 2px solid #1e3a5f; }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
  .sigs { display: grid; grid-template-columns: repeat(3, 1fr); gap: 24px; margin-top: 32px; page-break-inside: avoid; }
  .sig { border-top: 1px dashed #64748b; padding-top: 6px; text-align: center; }
  .page-break { page-break-before: always; }
  @media print { .no-print { display: none; } body { padding: 0; } }
</style>
</head>
<body>
  <div class="no-print">
    <button class="btn" onclick="window.print()">🖨 Print / Save as PDF</button>
    <a class="btn" href="/api/reports/year-end/export.xlsx?year=${data.meta.year}${data.meta.workshop_id ? '&workshop_id=' + data.meta.workshop_id : ''}">⬇ Download 14-Sheet Excel</a>
  </div>
  <div class="banner">
    <div>
      <h1>${esc(data.meta.company_title)}</h1>
      <div class="sub">YEAR-END COSTING &amp; FINANCIAL EXECUTIVE REPORT — ${esc(data.meta.period_label)}</div>
    </div>
    <div style="text-align:right;font-size:11px">
      <div>Generated: ${esc(data.meta.generated_at.slice(0, 16).replace('T', ' '))} UTC</div>
      <div>Reconciliation: <b>${data.reconciliation.is_balanced ? 'BALANCED (Rs. 0.00 Diff)' : 'CHECK'}</b></div>
    </div>
  </div>

  <div class="kpis">
    <div class="kpi"><div class="lbl">Grand Total Workshop Cost</div><div class="val">${fmtMoney(T.grand_total)}</div><div class="sub">Avg ${fmtMoney(T.monthly_avg_grand_total)} / mo</div></div>
    <div class="kpi"><div class="lbl">Workshop P&amp;L (${plPositive ? 'PROFIT' : 'LOSS'})</div><div class="val" style="color:${plPositive ? '#137333' : '#c5221f'}">${fmtMoney(T.pl_saving)}</div><div class="sub">${T.pl_pct}% vs Outside (${fmtMoney(T.outside_equiv)})</div></div>
    <div class="kpi"><div class="lbl">Repairs &amp; Services</div><div class="val">${fmtMoney(T.repair_total + T.service_total)}</div><div class="sub">${T.repair_jobs} Repairs | ${T.service_count} Services</div></div>
    <div class="kpi"><div class="lbl">Lubricants &amp; Filters (Gross)</div><div class="val">${fmtMoney(data.lubricants.total_reconciled_oil_spend + data.filters.total_cost)}</div><div class="sub">Oil: ${data.lubricants.gross_ledger_litres.toLocaleString()} L | Filters: ${data.filters.total_qty}</div></div>
    <div class="kpi"><div class="lbl">Year-End Audit Flags</div><div class="val">${data.audit.total_unpriced_lines.toLocaleString()} unpriced</div><div class="sub">Open WIP: ${data.repairs.open_wip_count} jobs (${fmtMoney(data.repairs.open_wip_accrued_total)})</div></div>
  </div>

  <h2>1. Monthwise Master Cost Matrix (Jan – Dec ${data.meta.year})</h2>
  <table>
    <thead><tr>
      <th>Month</th><th class="num">Jobs+Svc</th><th class="num">Repairs</th><th class="num">Services</th>
      <th class="num">Direct Oils</th><th class="num">Direct Gen</th><th class="num">Bat+Tyre</th>
      <th class="num">Salaries</th><th class="num">Overheads</th><th class="num">Grand Total</th><th class="num">P&amp;L Saving</th>
    </tr></thead>
    <tbody>
      ${monthRows}
      <tr class="total">
        <td>FULL YEAR TOTAL</td>
        <td class="num">${T.repair_jobs + T.service_count}</td>
        <td class="num">${fmtMoney(T.repair_total)}</td>
        <td class="num">${fmtMoney(T.service_total)}</td>
        <td class="num">${fmtMoney(T.oil_direct_total)}</td>
        <td class="num">${fmtMoney(T.general_direct_total)}</td>
        <td class="num">${fmtMoney(T.battery_total + T.tyre_total)}</td>
        <td class="num">${fmtMoney(T.salaries_total)}</td>
        <td class="num">${fmtMoney(T.ws_vehicles_cost + T.other_overheads)}</td>
        <td class="num">${fmtMoney(T.grand_total)}</td>
        <td class="num" style="color:${plPositive ? '#137333' : '#c5221f'}">${fmtMoney(T.pl_saving)}</td>
      </tr>
    </tbody>
  </table>

  <div class="grid2 page-break">
    <div>
      <h2>2. Lubricants &amp; Oils (Top 15 Grades — Gross)</h2>
      <table>
        <thead><tr><th>Product / Grade</th><th class="num">Issues</th><th class="num">Qty</th><th class="num">Avg Rate</th><th class="num">Gross Cost</th></tr></thead>
        <tbody>${oilProdRows}</tbody>
      </table>
    </div>
    <div>
      <h2>3. Filters Annual Breakdown by Category</h2>
      <table>
        <thead><tr><th>Filter Category</th><th class="num">Lines</th><th class="num">Qty</th><th class="num">Service</th><th class="num">Repair</th><th class="num">Direct</th><th class="num">Total</th></tr></thead>
        <tbody>${filterCatRows}</tbody>
      </table>
    </div>
  </div>

  <h2>4. Top 15 Cost-Driver Vehicles (Maintenance TCO — Pareto 80/20)</h2>
  <table>
    <thead><tr>
      <th class="num">#</th><th>Vehicle / Asset</th><th>Type</th><th class="num">Rep / Svc</th>
      <th class="num">Repair Cost</th><th class="num">Service Cost</th><th class="num">Direct Oil+Gen</th>
      <th class="num">Maint. Total</th><th class="num">Cum %</th>
    </tr></thead>
    <tbody>${topVehRows}</tbody>
  </table>

  <div class="sigs">
    <div class="sig"><b>Prepared By</b><br/>(Cost Officer)</div>
    <div class="sig"><b>Checked By</b><br/>(Mechanical Engineer)</div>
    <div class="sig"><b>Approved By</b><br/>(Senior Operation Manager)</div>
  </div>
</body>
</html>`;
}

module.exports = {
  buildYearEndWorkbook,
  buildYearEndPrintHtml,
};
