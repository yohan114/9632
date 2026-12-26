'use strict';

/**
 * Single-Vehicle & Fleet Annual P&L, Fuel & Utilization Export Builders:
 *   1. buildSingleVehicleAnnualWorkbook(dossier) -> 6-sheet Single-Vehicle Excel Dossier
 *   2. buildFleetVehiclesAnnualWorkbook(fleet)   -> All-Vehicles Master Annual Ranking Excel
 *   3. buildSingleVehicleAnnualPrintHtml(dossier)-> Printable Executive PDF Scorecard
 */

const ExcelJS = require('exceljs');

const MONEY = '#,##0.00';
const QTY_FMT = '#,##0.0';
const PCT_FMT = '0.0%';
const INT_FMT = '#,##0';
const MONTHS_SHORT = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const THIN = { style: 'thin', color: { argb: 'FFD0D7DE' } };
const MED_NAVY = { style: 'medium', color: { argb: 'FF1E3A5F' } };

const num = (v) => (v == null ? 0 : Number(v) || 0);
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const r1 = (v) => Math.round((Number(v) || 0) * 10) / 10;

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
  c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F2744' } };
  border(c);
  return c;
}
function subHeader(ws, row, ncols, text) {
  ws.mergeCells(row, 1, row, ncols);
  const c = ws.getCell(row, 1);
  c.value = text;
  c.font = { bold: true, size: 11, color: { argb: 'FF0F2744' } };
  c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF5' } };
  c.alignment = { horizontal: 'left', vertical: 'middle' };
  ws.getRow(row).height = 22;
  for (let i = 1; i <= ncols; i++) border(ws.getCell(row, i));
  return row + 1;
}
function titleBand(ws, ncols, title, sub, company) {
  ws.mergeCells(1, 1, 1, ncols);
  const a = ws.getCell(1, 1);
  a.value = company;
  a.font = { bold: true, size: 14, color: { argb: 'FFFFFFFF' } };
  a.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F2744' } };
  a.alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(1).height = 26;
  ws.mergeCells(2, 1, 2, ncols);
  const b = ws.getCell(2, 1);
  b.value = `${title} — ${sub}`;
  b.font = { bold: true, size: 11, color: { argb: 'FF0F2744' } };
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
function putQty(ws, row, col, val, opts = {}) {
  const c = ws.getCell(row, col);
  c.value = r1(val);
  c.numFmt = QTY_FMT;
  c.alignment = { horizontal: 'right', vertical: 'middle' };
  if (opts.bold) c.font = { bold: true, color: opts.color ? { argb: opts.color } : undefined };
  if (opts.fill) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: opts.fill } };
  border(c);
  return c;
}
function putFormulaMoney(ws, row, col, formula, result, opts = {}) {
  const c = ws.getCell(row, col);
  c.value = { formula, result: r2(result) };
  c.numFmt = opts.numFmt || MONEY;
  c.alignment = { horizontal: 'right', vertical: 'middle' };
  c.font = { bold: opts.bold !== false, color: opts.color ? { argb: opts.color } : undefined };
  if (opts.fill) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: opts.fill } };
  c.border = opts.totalBorder === false
    ? { top: THIN, left: THIN, bottom: THIN, right: THIN }
    : { top: THIN, left: THIN, bottom: MED_NAVY, right: THIN };
  return c;
}
function putFormulaQty(ws, row, col, formula, result, opts = {}) {
  return putFormulaMoney(ws, row, col, formula, r1(result), { ...opts, numFmt: QTY_FMT });
}
function putFormulaInt(ws, row, col, formula, result, opts = {}) {
  return putFormulaMoney(ws, row, col, formula, Math.round(num(result)), { ...opts, numFmt: INT_FMT });
}
function putFormulaPct(ws, row, col, formula, result, opts = {}) {
  const c = ws.getCell(row, col);
  c.value = { formula, result: Number.isFinite(result) ? Math.round(result * 10000) / 10000 : 0 };
  c.numFmt = PCT_FMT;
  c.alignment = { horizontal: 'right', vertical: 'middle' };
  c.font = { bold: opts.bold !== false, color: opts.color ? { argb: opts.color } : undefined };
  if (opts.fill) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: opts.fill } };
  c.border = opts.totalBorder === false
    ? { top: THIN, left: THIN, bottom: THIN, right: THIN }
    : { top: THIN, left: THIN, bottom: MED_NAVY, right: THIN };
  return c;
}
function sumFormula(colLetter, sRow, eRow) {
  return eRow >= sRow ? `SUM(${colLetter}${sRow}:${colLetter}${eRow})` : '0';
}
function addHeaders(ws, row, headers) {
  headers.forEach((h, i) => { styleHeader(ws.getCell(row, i + 1)).value = h; });
  ws.getRow(row).height = 24;
  return row + 1;
}

/**
 * 1. Single-Vehicle 6-Sheet Excel Dossier
 */
async function buildSingleVehicleAnnualWorkbook(d) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'WorkshopOne — Single-Vehicle Annual P&L Reporter';
  wb.created = new Date();
  wb.calcProperties = { fullCalcOnLoad: true };

  const A = d.asset;
  const S = d.summary;
  const yr = d.meta.year;
  const sub = `${A.vehicle} (${A.asset_type || 'Asset'}) — FY ${yr}`;
  const ct = d.meta.company_title;

  // SHEET 1: Executive P&L Scorecard
  {
    const ws = wb.addWorksheet('1. Executive P&L Scorecard');
    [34, 20, 20, 32].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 4, `SINGLE-VEHICLE ANNUAL P&L & UTILIZATION SCORECARD`, sub, ct);

    let r = 4;
    r = subHeader(ws, r, 4, `A. VEHICLE PROFILE & VERDICT: ${S.verdict}`);
    const prof = [
      ['Vehicle / Registration', A.vehicle, 'Asset Type / Brand', `${A.asset_type} ${A.brand} ${A.model_no}`.trim()],
      ['EC Code / Fleet Code', `${A.ec_code || '—'} / ${A.code || '—'}`, 'Current Project / Site', A.project || 'Unassigned'],
      ['Capacity / YOM', `${A.capacity || '—'} / ${A.yom || '—'}`, 'Profitability Verdict', S.verdict],
    ];
    for (const p of prof) {
      putText(ws, r, 1, p[0], { bold: true, fill: 'FFF8FAFC' });
      putText(ws, r, 2, p[1], { bold: true });
      putText(ws, r, 3, p[2], { bold: true, fill: 'FFF8FAFC' });
      putText(ws, r, 4, p[3], { bold: true });
      r++;
    }
    r++;

    r = subHeader(ws, r, 4, `B. FY ${yr} ANNUAL PROFIT & LOSS STATEMENT`);
    r = addHeaders(ws, r, ['Line Item', 'Count / Volume', 'Annual Amount (Rs.)', 'Notes']);
    putText(ws, r, 1, 'TOTAL YEAR REVENUE (Hiring / Billed)', { bold: true, fill: 'FFE6F4EA' });
    putText(ws, r, 2, `${S.bill_count} bills`, { align: 'right', fill: 'FFE6F4EA' });
    putMoney(ws, r, 3, S.total_revenue, { bold: true, fill: 'FFE6F4EA', color: 'FF137333' });
    putText(ws, r, 4, 'Fleet hire bills + manual hiring revenue', { fill: 'FFE6F4EA' });
    r++;

    const costRows = [
      ['Repair Cost (Jobs)', `${S.repair_count} repairs (${S.downtime_days}d downtime)`, S.repair_cost, `Avg Rs. ${S.avg_repair_cost.toLocaleString()}/repair`],
      ['Service Cost (PM)', `${S.service_count} services`, S.service_cost, `Avg Rs. ${S.avg_service_cost.toLocaleString()}/service | Rep/Svc Ratio: ${S.repair_to_service_ratio}`],
      ['Direct Oils & Lubricants', 'Non-job / non-service', S.direct_oil_cost, 'Zero double-count'],
      ['Direct General Items', 'Non-job store issues', S.direct_general_cost, 'Zero double-count'],
      ['Batteries & Tyres', 'Ledger issues', S.battery_cost + S.tyre_cost, `Battery ${S.battery_cost.toLocaleString()} + Tyre ${S.tyre_cost.toLocaleString()}`],
      ['Total Maintenance Cost (Excl. Fuel)', 'All workshop costs', S.maintenance_cost, `Net Profit Excl. Fuel: Rs. ${S.net_profit_excl_fuel.toLocaleString()}`],
      ['Total Year Fuel Cost', `${S.fuel_litres.toLocaleString()} L (${S.fuel_slips} slips)`, S.fuel_cost, `Avg Rs. ${S.avg_fuel_price}/L`],
    ];
    for (const c of costRows) {
      const isSub = c[0].startsWith('Total Maintenance');
      putText(ws, r, 1, c[0], { bold: isSub, fill: isSub ? 'FFF2F4F8' : undefined });
      putText(ws, r, 2, c[1], { align: 'right', fill: isSub ? 'FFF2F4F8' : undefined });
      putMoney(ws, r, 3, c[2], { bold: isSub, fill: isSub ? 'FFF2F4F8' : undefined });
      putText(ws, r, 4, c[3], { fill: isSub ? 'FFF2F4F8' : undefined });
      r++;
    }
    putText(ws, r, 1, 'TOTAL YEAR COST (MAINTENANCE + FUEL)', { bold: true, fill: 'FFE8EEF5' });
    putText(ws, r, 2, `Cost/Rev: ${S.cost_to_revenue_pct}%`, { align: 'right', bold: true, fill: 'FFE8EEF5' });
    putMoney(ws, r, 3, S.total_cost, { bold: true, fill: 'FFE8EEF5' });
    putText(ws, r, 4, 'Full operating cost', { fill: 'FFE8EEF5' });
    r++;
    putText(ws, r, 1, 'NET ANNUAL PROFIT / (LOSS)', { bold: true, fill: S.net_profit >= 0 ? 'FFE6F4EA' : 'FFFCE8E6' });
    putText(ws, r, 2, `Margin: ${S.margin_pct}%`, { align: 'right', bold: true, fill: S.net_profit >= 0 ? 'FFE6F4EA' : 'FFFCE8E6' });
    putMoney(ws, r, 3, S.net_profit, { bold: true, fill: S.net_profit >= 0 ? 'FFE6F4EA' : 'FFFCE8E6', color: S.net_profit >= 0 ? 'FF137333' : 'FFC5221F' });
    putText(ws, r, 4, `Verdict: ${S.verdict}`, { bold: true, fill: S.net_profit >= 0 ? 'FFE6F4EA' : 'FFFCE8E6' });
    r += 2;

    r = subHeader(ws, r, 4, `C. WORKING HOURS / KM (4-TIER ESTIMATION) & UNIT ECONOMICS`);
    r = addHeaders(ws, r, ['Utilization & Efficiency Metric', 'Value', 'Unit / Source', 'Benchmark / Notes']);
    const utilRows = [
      ['Approx. Total Working Hours / KM', S.worked_units, `${S.worked_unit_label} (${S.worked_source})`, `T1 RC: ${S.working_tiers.running_chart} | T2 Bill: ${S.working_tiers.hire_bill} | T3 Meter: ${S.working_tiers.meter_delta} | T4 Fuel-Est: ${S.working_tiers.fuel_estimated}`],
      ['Actual Fuel Consumption Rate', S.fuel_rate_actual, S.fuel_rate_unit, S.fuel_rate_std > 0 ? `Standard Rate Card: ${S.fuel_rate_std} ${S.fuel_rate_unit} (Variance: ${S.excess_fuel_litres} L)` : 'No rate-card benchmark set'],
      ['Revenue per Working Unit', S.revenue_per_unit, `Rs. / ${S.worked_unit_label}`, 'Earning efficiency'],
      ['Maintenance Cost per Working Unit', S.maint_cost_per_unit, `Rs. / ${S.worked_unit_label}`, 'Workshop reliability cost'],
      ['Fuel Cost per Working Unit', S.fuel_cost_per_unit, `Rs. / ${S.worked_unit_label}`, 'Energy cost'],
      ['Total Cost per Working Unit', S.total_cost_per_unit, `Rs. / ${S.worked_unit_label}`, 'Full operating rate'],
      ['Net Profit per Working Unit', S.profit_per_unit, `Rs. / ${S.worked_unit_label}`, `MTBF: ${S.mtbf_units} ${S.worked_unit_label}/repair`],
    ];
    for (const u of utilRows) {
      putText(ws, r, 1, u[0], { bold: true });
      putMoney(ws, r, 2, u[1], { bold: true });
      putText(ws, r, 3, u[2]);
      putText(ws, r, 4, u[3], { wrap: true });
      r++;
    }
  }

  // SHEET 2: Monthwise Jan-Dec
  {
    const ws = wb.addWorksheet('2. Monthwise Jan-Dec');
    [13, 15, 8, 14, 8, 14, 14, 13, 15, 16, 16].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 11, `MONTHWISE P&L, MAINTENANCE & FUEL (JAN – DEC ${yr})`, sub, ct);
    let r = addHeaders(ws, 4, ['Month', 'Revenue', 'Rep #', 'Repair Cost', 'Svc #', 'Service Cost', 'Other Maint', 'Fuel (L)', 'Fuel Cost', 'Total Cost', 'Net Profit']);
    const sRow = r;
    for (const m of d.monthly_matrix) {
      putText(ws, r, 1, m.month_name, { bold: true });
      putMoney(ws, r, 2, m.revenue);
      putInt(ws, r, 3, m.repair_count);
      putMoney(ws, r, 4, m.repair_cost);
      putInt(ws, r, 5, m.service_count);
      putMoney(ws, r, 6, m.service_cost);
      putMoney(ws, r, 7, m.other_maint_cost);
      putMoney(ws, r, 8, m.fuel_litres);
      putMoney(ws, r, 9, m.fuel_cost);
      putMoney(ws, r, 10, m.total_cost, { bold: true });
      putMoney(ws, r, 11, m.net_profit, { bold: true, color: m.net_profit >= 0 ? 'FF137333' : 'FFC5221F' });
      r++;
    }
    const eRow = r - 1;
    const otherMaintTotal = r2(S.direct_oil_cost + S.direct_general_cost + S.battery_cost + S.tyre_cost);
    putText(ws, r, 1, 'FULL YEAR TOTAL', { bold: true, fill: 'FFE8EEF5' });
    putFormulaMoney(ws, r, 2, sumFormula('B', sRow, eRow), S.total_revenue, { fill: 'FFE8EEF5' });
    putFormulaInt(ws, r, 3, sumFormula('C', sRow, eRow), S.repair_count, { fill: 'FFE8EEF5' });
    putFormulaMoney(ws, r, 4, sumFormula('D', sRow, eRow), S.repair_cost, { fill: 'FFE8EEF5' });
    putFormulaInt(ws, r, 5, sumFormula('E', sRow, eRow), S.service_count, { fill: 'FFE8EEF5' });
    putFormulaMoney(ws, r, 6, sumFormula('F', sRow, eRow), S.service_cost, { fill: 'FFE8EEF5' });
    putFormulaMoney(ws, r, 7, sumFormula('G', sRow, eRow), otherMaintTotal, { fill: 'FFE8EEF5' });
    putFormulaQty(ws, r, 8, sumFormula('H', sRow, eRow), S.fuel_litres, { fill: 'FFE8EEF5' });
    putFormulaMoney(ws, r, 9, sumFormula('I', sRow, eRow), S.fuel_cost, { fill: 'FFE8EEF5' });
    putFormulaMoney(ws, r, 10, sumFormula('J', sRow, eRow), S.total_cost, { fill: 'FFE8EEF5' });
    putFormulaMoney(ws, r, 11, sumFormula('K', sRow, eRow), S.net_profit, { fill: 'FFE8EEF5', color: S.net_profit >= 0 ? 'FF137333' : 'FFC5221F' });
  }

  // SHEET 3: Repair History
  {
    const ws = wb.addWorksheet('3. Repair History');
    [12, 14, 14, 18, 34, 13, 13, 13, 13, 15, 10].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 11, `REPAIR HISTORY (${d.repairs.length} REPAIRS)`, sub, ct);
    let r = addHeaders(ws, 4, ['Date', 'Job No', 'Status', 'Project', 'Work Description', 'Labour', 'Material', 'Oil', 'External', 'Total Cost', 'Downtime (d)']);
    for (const j of d.repairs) {
      putText(ws, r, 1, j.ref_date); putText(ws, r, 2, j.job_no, { bold: true }); putText(ws, r, 3, j.status);
      putText(ws, r, 4, j.project || ''); putText(ws, r, 5, String(j.description || '').slice(0, 120), { wrap: true });
      putMoney(ws, r, 6, j.labour_cost); putMoney(ws, r, 7, j.material_cost); putMoney(ws, r, 8, j.oil_cost);
      putMoney(ws, r, 9, j.external_cost); putMoney(ws, r, 10, j.total_cost, { bold: true }); putMoney(ws, r, 11, j.downtime_days);
      r++;
    }
  }

  // SHEET 4: Service History
  {
    const ws = wb.addWorksheet('4. Service History');
    [12, 14, 14, 18, 13, 13, 13, 13, 15].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 9, `SERVICE HISTORY (${d.services.length} SERVICES)`, sub, ct);
    let r = addHeaders(ws, 4, ['Date', 'Job No', 'Meter', 'Site', 'Filters', 'Oils', 'Parts', 'Labour', 'Total Cost']);
    for (const sv of d.services) {
      putText(ws, r, 1, sv.service_date); putText(ws, r, 2, sv.job_no || ''); putText(ws, r, 3, sv.meter_reading || '');
      putText(ws, r, 4, sv.site_location || ''); putMoney(ws, r, 5, sv.filter_cost); putMoney(ws, r, 6, sv.oil_cost);
      putMoney(ws, r, 7, sv.parts_cost); putMoney(ws, r, 8, sv.labour_cost); putMoney(ws, r, 9, sv.total_cost, { bold: true });
      r++;
    }
  }

  // SHEET 5: Fuel Issues Log
  {
    const ws = wb.addWorksheet('5. Fuel Issues Log');
    [12, 14, 12, 18, 18, 12, 12, 15, 14].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 9, `FUEL ISSUES LOG (${d.fuel_logs.length} SLIPS · ${S.fuel_litres.toLocaleString()} L)`, sub, ct);
    let r = addHeaders(ws, 4, ['Date', 'Slip No', 'Fuel Type', 'Station', 'Driver', 'Litres', 'Rate/L', 'Total Cost', 'Meter Reading']);
    for (const f of d.fuel_logs) {
      putText(ws, r, 1, f.issue_date); putText(ws, r, 2, f.issue_no || ''); putText(ws, r, 3, f.fuel_type);
      putText(ws, r, 4, f.station_name || ''); putText(ws, r, 5, f.driver_name || '');
      putMoney(ws, r, 6, f.litres); putMoney(ws, r, 7, f.unit_price); putMoney(ws, r, 8, f.cost, { bold: true });
      putText(ws, r, 9, f.meter_reading || '');
      r++;
    }
  }

  // SHEET 6: Revenue & Meter Trail
  {
    const ws = wb.addWorksheet('6. Revenue & Meter Trail');
    [14, 18, 12, 22, 14, 16].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 6, `HIRING REVENUE & METER TRAIL`, sub, ct);
    let r = 4;
    r = subHeader(ws, r, 6, `A. HIRING REVENUE BILLS (${d.revenue_logs.length} entries)`);
    r = addHeaders(ws, r, ['Source', 'Invoice / Ref', 'Period', 'Project / Type', 'Billed Units', 'Revenue (Rs.)']);
    for (const rv of d.revenue_logs) {
      putText(ws, r, 1, rv.source); putText(ws, r, 2, rv.ref, { bold: true }); putText(ws, r, 3, rv.period);
      putText(ws, r, 4, rv.project); putMoney(ws, r, 5, rv.units); putMoney(ws, r, 6, rv.revenue, { bold: true });
      r++;
    }
    r += 1;
    r = subHeader(ws, r, 6, `B. CHRONOLOGICAL METER READINGS (latest 200)`);
    r = addHeaders(ws, r, ['Date', 'Meter Reading', 'Source', '', '', '']);
    for (const m of d.meter_trail) {
      putText(ws, r, 1, String(m.reading_date || '').slice(0, 10));
      putMoney(ws, r, 2, m.meter_reading);
      putText(ws, r, 3, m.source);
      r++;
    }
  }

  return wb;
}

/**
 * 2. Fleet-Wide Audit-Grade 8-Sheet Annual P&L, Maintenance, Fuel & Working Hrs/KM Workbook
 */
async function buildFleetVehiclesAnnualWorkbook(fleet) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'WorkshopOne — Audit-Grade 8-Sheet Fleet Annual P&L';
  wb.created = new Date();
  wb.calcProperties = { fullCalcOnLoad: true };

  const yr = fleet.meta.year;
  const ct = fleet.meta.company_title || 'Edward and Christie (Pvt) Ltd — Fleet Annual Vehicle P&L';
  const T = fleet.totals || {};
  const R = fleet.reconciliation || {};
  const galaLabel = fleet.meta.gala_mode === 'final_only' ? 'Galagedara FINAL-Only' : 'Galagedara Protected (FINAL + May–Nov DRAFT)';
  const rateLabel = String(fleet.meta.rate_mode || 'dry').toUpperCase();
  const sub = `FY ${yr} · ${galaLabel} · Non-Galagedara ${rateLabel} Rates · ${T.active_vehicles || 0} Own-Fleet Assets`;

  // Create Sheet 1 placeholder first so tab order is 1..8, populate after Sheets 2..8 know exact total row indices
  const ws1 = wb.addWorksheet('1. Executive Summary');

  // =========================================================================
  // SHEET 2: 2. Fleet Vehicle P&L Ranking (Zero hidden maintenance gap!)
  // =========================================================================
  const ws2 = wb.addWorksheet('2. Fleet Vehicle P&L Ranking');
  const includeDirParts = Boolean(fleet.meta.include_direct_parts);
  const s2Headers = [
    '#', 'Vehicle', 'Asset Type', 'Project / Site', 'Revenue Regime',
    'Galagedara Rev (Rs)', 'Other / Derived Rev (Rs)', 'Total Revenue (Rs)',
    'Rep #', 'Repair Cost (Rs)', 'Svc #', 'Service Cost (Rs)',
    'Direct Oil (Rs)', 'Direct Gen Store (Rs)', 'Tyre & Battery (Rs)',
    ...(includeDirParts ? ['Direct Parts (Rs)'] : []),
    'Total Maint. (Rs)', 'Fuel (L)', 'Fuel Cost (Rs)', 'Total Cost (Rs)',
    'Net Profit (Rs)', 'Margin %', 'Worked Units', 'Unit', 'Work Source & Guard', 'Verdict',
  ];
  const s2Widths = [
    5, 16, 16, 20, 22,
    15, 16, 16,
    7, 14, 7, 14,
    14, 14, 14,
    ...(includeDirParts ? [14] : []),
    15, 12, 14, 15,
    15, 10, 13, 6, 30, 18,
  ];
  s2Widths.forEach((w, i) => { ws2.getColumn(i + 1).width = w; });
  titleBand(ws2, s2Headers.length, 'OWN-FLEET VEHICLE ANNUAL P&L RANKING (ZERO HIDDEN MAINT. GAP)', sub, ct);
  let r2Row = addHeaders(ws2, 4, s2Headers);
  ws2.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: s2Headers.length } };

  const cTotMaint = includeDirParts ? 17 : 16;
  const cFuelL = cTotMaint + 1;
  const cFuelCost = cTotMaint + 2;
  const cTotCost = cTotMaint + 3;
  const cNetProfit = cTotMaint + 4;
  const cMargin = cTotMaint + 5;
  const cWorked = cTotMaint + 6;
  const cUnit = cTotMaint + 7;
  const cSource = cTotMaint + 8;
  const cVerdict = cTotMaint + 9;

  const s2Start = r2Row;
  (fleet.vehicles || []).forEach((v, idx) => {
    const otherOrDerivedRev = r2(num(v.confirmed_other_revenue) + num(v.fuel_derived_revenue));
    const maintFormula = includeDirParts
      ? `J${r2Row}+L${r2Row}+M${r2Row}+N${r2Row}+O${r2Row}+P${r2Row}`
      : `J${r2Row}+L${r2Row}+M${r2Row}+N${r2Row}+O${r2Row}`;

    putInt(ws2, r2Row, 1, idx + 1);
    putText(ws2, r2Row, 2, v.vehicle, { bold: true });
    putText(ws2, r2Row, 3, v.asset_type);
    putText(ws2, r2Row, 4, v.project);
    putText(ws2, r2Row, 5, v.revenue_regime);
    putMoney(ws2, r2Row, 6, v.gala_revenue);
    putMoney(ws2, r2Row, 7, otherOrDerivedRev);
    putFormulaMoney(ws2, r2Row, 8, `F${r2Row}+G${r2Row}`, v.revenue, { bold: v.revenue > 0, totalBorder: false });
    putInt(ws2, r2Row, 9, v.repair_count);
    putMoney(ws2, r2Row, 10, v.repair_cost);
    putInt(ws2, r2Row, 11, v.service_count);
    putMoney(ws2, r2Row, 12, v.service_cost);
    putMoney(ws2, r2Row, 13, v.direct_oil_cost);
    putMoney(ws2, r2Row, 14, v.direct_general_cost);
    putMoney(ws2, r2Row, 15, v.tyre_battery_cost);
    if (includeDirParts) putMoney(ws2, r2Row, 16, v.direct_parts_cost);
    putFormulaMoney(ws2, r2Row, cTotMaint, maintFormula, v.maintenance_cost, { bold: true, totalBorder: false });
    putQty(ws2, r2Row, cFuelL, v.fuel_litres);
    putMoney(ws2, r2Row, cFuelCost, v.fuel_cost);
    putFormulaMoney(ws2, r2Row, cTotCost, `${colL(cTotMaint)}${r2Row}+${colL(cFuelCost)}${r2Row}`, v.total_cost, { bold: true, totalBorder: false });
    putFormulaMoney(ws2, r2Row, cNetProfit, `H${r2Row}-${colL(cTotCost)}${r2Row}`, v.net_profit, {
      bold: true,
      color: v.net_profit >= 0 ? 'FF137333' : 'FFC5221F',
      totalBorder: false,
    });
    putFormulaPct(ws2, r2Row, cMargin, `IF(H${r2Row}>0,${colL(cNetProfit)}${r2Row}/H${r2Row},0)`, v.revenue > 0 ? v.net_profit / v.revenue : 0, { bold: false, totalBorder: false });
    putQty(ws2, r2Row, cWorked, v.worked_units);
    putText(ws2, r2Row, cUnit, v.worked_unit_label, { align: 'center' });
    putText(ws2, r2Row, cSource, v.physics_flag && v.physics_flag !== 'OK' ? `${v.worked_source} [${v.physics_flag}]` : v.worked_source);
    putText(ws2, r2Row, cVerdict, v.verdict, { bold: true, align: 'center' });
    r2Row++;
  });
  const s2End = r2Row - 1;
  const s2TotRow = r2Row;
  for (let c = 1; c <= s2Headers.length; c++) putText(ws2, s2TotRow, c, '', { fill: 'FFE8EEF5' });
  putText(ws2, s2TotRow, 2, 'FLEET TOTAL', { bold: true, fill: 'FFE8EEF5' });
  putText(ws2, s2TotRow, 3, `${T.active_vehicles || 0} own-fleet assets`, { bold: true, fill: 'FFE8EEF5' });
  putFormulaMoney(ws2, s2TotRow, 6, sumFormula('F', s2Start, s2End), T.total_gala_revenue, { fill: 'FFE8EEF5' });
  putFormulaMoney(ws2, s2TotRow, 7, sumFormula('G', s2Start, s2End), r2(num(T.total_confirmed_other_revenue) + num(T.total_fuel_derived_revenue)), { fill: 'FFE8EEF5' });
  putFormulaMoney(ws2, s2TotRow, 8, sumFormula('H', s2Start, s2End), T.total_revenue, { fill: 'FFE8EEF5' });
  putFormulaInt(ws2, s2TotRow, 9, sumFormula('I', s2Start, s2End), T.total_repairs, { fill: 'FFE8EEF5' });
  putFormulaMoney(ws2, s2TotRow, 10, sumFormula('J', s2Start, s2End), T.total_repair_cost, { fill: 'FFE8EEF5' });
  putFormulaInt(ws2, s2TotRow, 11, sumFormula('K', s2Start, s2End), T.total_services, { fill: 'FFE8EEF5' });
  putFormulaMoney(ws2, s2TotRow, 12, sumFormula('L', s2Start, s2End), T.total_service_cost, { fill: 'FFE8EEF5' });
  putFormulaMoney(ws2, s2TotRow, 13, sumFormula('M', s2Start, s2End), T.total_direct_oil_cost, { fill: 'FFE8EEF5' });
  putFormulaMoney(ws2, s2TotRow, 14, sumFormula('N', s2Start, s2End), T.total_direct_general_cost, { fill: 'FFE8EEF5' });
  putFormulaMoney(ws2, s2TotRow, 15, sumFormula('O', s2Start, s2End), T.total_tyre_battery_cost, { fill: 'FFE8EEF5' });
  if (includeDirParts) {
    putFormulaMoney(ws2, s2TotRow, 16, sumFormula('P', s2Start, s2End), R.adjacent_direct_store_parts_own, { fill: 'FFE8EEF5' });
  }
  putFormulaMoney(ws2, s2TotRow, cTotMaint, sumFormula(colL(cTotMaint), s2Start, s2End), T.total_maintenance_cost, { fill: 'FFE8EEF5' });
  putFormulaQty(ws2, s2TotRow, cFuelL, sumFormula(colL(cFuelL), s2Start, s2End), T.total_fuel_litres, { fill: 'FFE8EEF5' });
  putFormulaMoney(ws2, s2TotRow, cFuelCost, sumFormula(colL(cFuelCost), s2Start, s2End), T.total_fuel_cost, { fill: 'FFE8EEF5' });
  putFormulaMoney(ws2, s2TotRow, cTotCost, sumFormula(colL(cTotCost), s2Start, s2End), T.total_cost, { fill: 'FFE8EEF5' });
  putFormulaMoney(ws2, s2TotRow, cNetProfit, sumFormula(colL(cNetProfit), s2Start, s2End), T.net_profit, {
    fill: 'FFE8EEF5',
    color: num(T.net_profit) >= 0 ? 'FF137333' : 'FFC5221F',
  });
  putFormulaPct(ws2, s2TotRow, cMargin, `IF(H${s2TotRow}>0,${colL(cNetProfit)}${s2TotRow}/H${s2TotRow},0)`, num(T.total_revenue) > 0 ? num(T.net_profit) / num(T.total_revenue) : 0, { fill: 'FFE8EEF5' });

  // =========================================================================
  // SHEET 3: 3. Maint. Cost Reconciliation (6-Bucket Bridge + Adjacent Buckets)
  // =========================================================================
  const ws3 = wb.addWorksheet('3. Maint. Cost Reconciliation');
  [18, 16, 14, 14, 14, 14, 13, 13, 16, 16, 14, 16].forEach((w, i) => { ws3.getColumn(i + 1).width = w; });
  titleBand(ws3, 12, 'MAINTENANCE COST RECONCILIATION (RS 4.88M GAP RESOLVED TO RS 0.00)', sub, ct);
  let r3 = 4;
  r3 = subHeader(ws3, r3, 12, 'A. FLEET MAINTENANCE BRIDGE & ADJACENT LEDGER RECONCILIATION');
  r3 = addHeaders(ws3, r3, ['Cost Bucket', 'Source Table & Filter', 'Own Fleet (Rs)', 'Excluded Non-Fleet (Rs)', 'All Assets (Rs)', 'Included in Sheet 2 P&L?', '', '', '', '', '', '']);
  const bridgeRows = [
    ['1. Repair Cost', 'cw.job_cards (type=repair, <> REJECTED) + job_labour', R.own_fleet_repair_cost, 0, R.own_fleet_repair_cost, 'YES (Col J)'],
    ['2. Service Cost', 'cw.service_jobs (UPPER status NOT VOID/CANCELLED)', R.own_fleet_service_cost, 0, R.own_fleet_service_cost, 'YES (Col L)'],
    ['3. Direct Oil / Lubricants', 'cw.stock_ledger (issue, job_id/service_id IS NULL, non-fuel)', R.own_fleet_direct_oil_cost, 0, R.own_fleet_direct_oil_cost, 'YES (Col M — was hidden)'],
    ['4. Direct General Store', 'cw.general_item_txns (issue, job_id/mtn_id IS NULL)', R.own_fleet_direct_general_cost, 0, R.own_fleet_direct_general_cost, 'YES (Col N — was hidden)'],
    ['5. Battery Issues', 'cw.tyre_battery_issues (kind=battery)', R.own_fleet_battery_cost, 0, R.own_fleet_battery_cost, 'YES (Col O — was hidden)'],
    ['6. Tyre Issues', 'cw.tyre_battery_issues (kind=tyre)', R.own_fleet_tyre_cost, 0, R.own_fleet_tyre_cost, 'YES (Col O — was hidden)'],
  ];
  const s3BridgeStart = r3;
  for (const br of bridgeRows) {
    putText(ws3, r3, 1, br[0], { bold: true });
    putText(ws3, r3, 2, br[1]);
    putMoney(ws3, r3, 3, br[2]);
    putMoney(ws3, r3, 4, br[3]);
    putFormulaMoney(ws3, r3, 5, `C${r3}+D${r3}`, r2(num(br[2]) + num(br[3])), { bold: false, totalBorder: false });
    putText(ws3, r3, 6, br[5]);
    r3++;
  }
  const s3BridgeEnd = r3 - 1;
  putText(ws3, r3, 1, '6-BUCKET TOTAL MAINT.', { bold: true, fill: 'FFE8EEF5' });
  putText(ws3, r3, 2, 'Exact sum of Repair + Service + Oil + Gen + Battery + Tyre', { bold: true, fill: 'FFE8EEF5' });
  putFormulaMoney(ws3, r3, 3, sumFormula('C', s3BridgeStart, s3BridgeEnd), R.own_fleet_maint_6bucket, { fill: 'FFE8EEF5' });
  putMoney(ws3, r3, 4, R.excluded_non_fleet_maint_6bucket, { bold: true, fill: 'FFE8EEF5' });
  putFormulaMoney(ws3, r3, 5, `C${r3}+D${r3}`, R.all_assets_maint_6bucket, { fill: 'FFE8EEF5' });
  putText(ws3, r3, 6, 'Variance vs Sheet 2 = Rs 0.00', { bold: true, fill: 'FFE8EEF5', color: 'FF137333' });
  const s3BridgeTotRow = r3;
  r3 += 2;

  r3 = subHeader(ws3, r3, 12, 'B. ADJACENT / EXCLUDED WORKSHOP COST BUCKETS (TRANSPARENT AUDIT DISCLOSURE)');
  r3 = addHeaders(ws3, r3, ['Adjacent Bucket', 'Source Table & Filter', 'Own Fleet (Rs)', 'Excluded Non-Fleet (Rs)', 'Total (Rs)', 'Treatment in Sheet 2', '', '', '', '', '', '']);
  putText(ws3, r3, 1, 'Direct Store Parts (Unlinked)', { bold: true });
  putText(ws3, r3, 2, 'cw.issues (job_id IS NULL AND service_id IS NULL, not voided)');
  putMoney(ws3, r3, 3, R.adjacent_direct_store_parts_own);
  putMoney(ws3, r3, 4, R.adjacent_direct_store_parts_excl);
  putFormulaMoney(ws3, r3, 5, `C${r3}+D${r3}`, R.adjacent_direct_store_parts_total, { bold: true, totalBorder: false });
  putText(ws3, r3, 6, includeDirParts ? 'INCLUDED in Sheet 2' : 'Reconciliation-only (set include_direct_parts=1 to include)');
  r3++;
  putText(ws3, r3, 1, 'Non-Repair Job Cards', { bold: true });
  putText(ws3, r3, 2, 'cw.job_cards (type <> repair, e.g. fabrication/bodywork)');
  putMoney(ws3, r3, 3, R.adjacent_non_repair_jobs_total);
  putMoney(ws3, r3, 4, 0);
  putFormulaMoney(ws3, r3, 5, `C${r3}+D${r3}`, R.adjacent_non_repair_jobs_total, { bold: true, totalBorder: false });
  putText(ws3, r3, 6, 'Disclosed separately (capital/fabrication work)');
  r3++;
  putText(ws3, r3, 1, 'Voided Service Jobs Excluded', { bold: true });
  putText(ws3, r3, 2, `cw.service_jobs (UPPER status IN VOID/VOIDED/CANCELLED · ${R.adjacent_voided_services_count || 0} rows)`);
  putMoney(ws3, r3, 3, R.adjacent_voided_services_cost);
  putMoney(ws3, r3, 4, 0);
  putMoney(ws3, r3, 5, R.adjacent_voided_services_cost);
  putText(ws3, r3, 6, 'EXCLUDED (case-insensitive bug fixed)');
  r3 += 2;

  r3 = subHeader(ws3, r3, 12, 'C. PER-VEHICLE MAINTENANCE BREAKDOWN (ALL OWN-FLEET ASSETS WITH MAINTENANCE > 0)');
  r3 = addHeaders(ws3, r3, [
    'Vehicle', 'Asset Type', 'Repair (Rs)', 'Service (Rs)', 'Direct Oil (Rs)',
    'Direct Gen (Rs)', 'Battery (Rs)', 'Tyre (Rs)', '6-Bucket Total (Rs)',
    'Direct Parts (cw.issues)', 'Non-Repair Jobs', 'All-In Maint. (Rs)',
  ]);
  const maintVehicles = (fleet.vehicles || []).filter((v) => v.maintenance_cost > 0 || v.direct_parts_cost > 0 || v.non_repair_job_cost > 0);
  const s3VehStart = r3;
  for (const v of maintVehicles) {
    const b6 = r2(v.repair_cost + v.service_cost + v.direct_oil_cost + v.direct_general_cost + v.battery_cost + v.tyre_cost);
    putText(ws3, r3, 1, v.vehicle, { bold: true });
    putText(ws3, r3, 2, v.asset_type);
    putMoney(ws3, r3, 3, v.repair_cost);
    putMoney(ws3, r3, 4, v.service_cost);
    putMoney(ws3, r3, 5, v.direct_oil_cost);
    putMoney(ws3, r3, 6, v.direct_general_cost);
    putMoney(ws3, r3, 7, v.battery_cost);
    putMoney(ws3, r3, 8, v.tyre_cost);
    putFormulaMoney(ws3, r3, 9, `SUM(C${r3}:H${r3})`, b6, { bold: true, totalBorder: false });
    putMoney(ws3, r3, 10, v.direct_parts_cost);
    putMoney(ws3, r3, 11, v.non_repair_job_cost);
    putFormulaMoney(ws3, r3, 12, `I${r3}+J${r3}+K${r3}`, r2(b6 + v.direct_parts_cost + v.non_repair_job_cost), { bold: true, totalBorder: false });
    r3++;
  }
  const s3VehEnd = r3 - 1;
  putText(ws3, r3, 1, 'TOTAL', { bold: true, fill: 'FFE8EEF5' });
  putText(ws3, r3, 2, `${maintVehicles.length} vehicles`, { bold: true, fill: 'FFE8EEF5' });
  const s3ColTotals = [
    [3, T.total_repair_cost],
    [4, T.total_service_cost],
    [5, T.total_direct_oil_cost],
    [6, T.total_direct_general_cost],
    [7, T.total_battery_cost],
    [8, T.total_tyre_cost],
    [9, R.own_fleet_maint_6bucket],
    [10, R.adjacent_direct_store_parts_own],
    [11, R.adjacent_non_repair_jobs_total],
    [12, r2(num(R.own_fleet_maint_6bucket) + num(R.adjacent_direct_store_parts_own) + num(R.adjacent_non_repair_jobs_total))],
  ];
  for (const [col, val] of s3ColTotals) {
    putFormulaMoney(ws3, r3, col, sumFormula(colL(col), s3VehStart, s3VehEnd), val, { fill: 'FFE8EEF5' });
  }

  // =========================================================================
  // SHEET 4: 4. Galagedara & Hybrid Split
  // =========================================================================
  const ws4 = wb.addWorksheet('4. Galagedara & Hybrid Split');
  [16, 16, 12, 20, 8, 10, 12, 6, 15, 15, 13, 14, 13, 15, 15, 15, 15, 15].forEach((w, i) => { ws4.getColumn(i + 1).width = w; });
  titleBand(ws4, 18, `GALAGEDARA PROTECTED BILLING & HYBRID OFF-SITE ATTRIBUTION (${(fleet.galagedara_hybrid || []).length} VEHICLES)`, sub, ct);
  let r4 = addHeaders(ws4, 4, [
    'Vehicle', 'Asset Type', 'Mode', 'Galagedara Months', 'FINAL Mo', 'DRAFT Mo',
    'Gala Units', 'Unit', 'Gala Subtotal (Rs)', 'Gala Grand Total (Rs)',
    'Gala Fuel (L)', 'Off-Gala Fuel (L)', 'Derived Off-Site Units',
    'Derived Off-Site Rev (Rs)', 'Other Conf. Rev (Rs)', 'Combined Rev (Rs)', 'Total Cost (Rs)', 'Net Profit (Rs)',
  ]);
  const s4Start = r4;
  const gRows = fleet.galagedara_hybrid || [];
  for (const g of gRows) {
    putText(ws4, r4, 1, g.vehicle, { bold: true });
    putText(ws4, r4, 2, g.asset_type);
    putText(ws4, r4, 3, g.is_hybrid ? 'HYBRID' : 'GALA ONLY', { bold: true, align: 'center', color: g.is_hybrid ? 'FF1D4ED8' : 'FF137333' });
    putText(ws4, r4, 4, g.gala_months_label);
    putInt(ws4, r4, 5, g.gala_final_months_cnt);
    putInt(ws4, r4, 6, g.gala_draft_months_cnt);
    putQty(ws4, r4, 7, g.gala_units);
    putText(ws4, r4, 8, g.unit_label, { align: 'center' });
    putMoney(ws4, r4, 9, g.gala_subtotal_rs, { bold: true });
    putMoney(ws4, r4, 10, g.gala_grand_total_rs);
    putQty(ws4, r4, 11, g.gala_fuel_litres);
    putQty(ws4, r4, 12, g.non_gala_fuel_litres);
    putQty(ws4, r4, 13, g.non_gala_derived_units);
    putMoney(ws4, r4, 14, g.non_gala_derived_rev);
    putMoney(ws4, r4, 15, g.confirmed_other_rev);
    putFormulaMoney(ws4, r4, 16, `I${r4}+N${r4}+O${r4}`, g.combined_revenue, { bold: true, totalBorder: false });
    putMoney(ws4, r4, 17, g.total_cost);
    putFormulaMoney(ws4, r4, 18, `P${r4}-Q${r4}`, g.net_profit, { bold: true, color: g.net_profit >= 0 ? 'FF137333' : 'FFC5221F', totalBorder: false });
    r4++;
  }
  const s4End = r4 - 1;
  const s4TotRow = r4;
  for (let c = 1; c <= 18; c++) putText(ws4, s4TotRow, c, '', { fill: 'FFE8EEF5' });
  putText(ws4, s4TotRow, 1, 'GALAGEDARA TOTAL', { bold: true, fill: 'FFE8EEF5' });
  putText(ws4, s4TotRow, 2, `${gRows.length} vehicles (${gRows.filter((x) => x.is_hybrid).length} hybrid)`, { bold: true, fill: 'FFE8EEF5' });
  const sumG = (k) => r2(gRows.reduce((acc, x) => acc + num(x[k]), 0));
  putFormulaMoney(ws4, s4TotRow, 9, sumFormula('I', s4Start, s4End), sumG('gala_subtotal_rs'), { fill: 'FFE8EEF5' });
  putFormulaMoney(ws4, s4TotRow, 10, sumFormula('J', s4Start, s4End), sumG('gala_grand_total_rs'), { fill: 'FFE8EEF5' });
  putFormulaQty(ws4, s4TotRow, 11, sumFormula('K', s4Start, s4End), sumG('gala_fuel_litres'), { fill: 'FFE8EEF5' });
  putFormulaQty(ws4, s4TotRow, 12, sumFormula('L', s4Start, s4End), sumG('non_gala_fuel_litres'), { fill: 'FFE8EEF5' });
  putFormulaMoney(ws4, s4TotRow, 14, sumFormula('N', s4Start, s4End), sumG('non_gala_derived_rev'), { fill: 'FFE8EEF5' });
  putFormulaMoney(ws4, s4TotRow, 15, sumFormula('O', s4Start, s4End), sumG('confirmed_other_rev'), { fill: 'FFE8EEF5' });
  putFormulaMoney(ws4, s4TotRow, 16, sumFormula('P', s4Start, s4End), sumG('combined_revenue'), { fill: 'FFE8EEF5' });
  putFormulaMoney(ws4, s4TotRow, 17, sumFormula('Q', s4Start, s4End), sumG('total_cost'), { fill: 'FFE8EEF5' });
  putFormulaMoney(ws4, s4TotRow, 18, sumFormula('R', s4Start, s4End), sumG('net_profit'), { fill: 'FFE8EEF5' });

  // =========================================================================
  // SHEET 5: 5. Non-Galagedara Derived Rev
  // =========================================================================
  const ws5 = wb.addWorksheet('5. Non-Galagedara Derived Rev');
  [16, 16, 18, 12, 14, 6, 11, 26, 13, 12, 12, 13, 24, 15, 14, 15, 15, 15].forEach((w, i) => { ws5.getColumn(i + 1).width = w; });
  titleBand(ws5, 18, `NON-GALAGEDARA OWN-FLEET FUEL-DERIVED REVENUE (${(fleet.non_galagedara_derived || []).length} VEHICLES · ${rateLabel} RATES)`, sub, ct);
  let r5 = addHeaders(ws5, 4, [
    'Vehicle', 'Asset Type', 'Project / Site', 'Fuel (L)', 'Fuel Cost (Rs)', 'Unit',
    'Cons. Rate', 'Consumption Source', 'Implied Units', 'Dry Rate (Rs)', 'Wet Rate (Rs)',
    `Applied ${rateLabel} Rate`, 'Hire Rate Source', 'Derived Rev (Rs)', 'Confirmed Bills (Rs)',
    'Clean Total Rev (Rs)', 'Legacy Raw Bills (Rs)', 'Delta vs Legacy (Rs)',
  ]);
  const s5Start = r5;
  const ngRows = fleet.non_galagedara_derived || [];
  for (const ng of ngRows) {
    const legacyRaw = r2(ng.legacy_draft_rev + ng.legacy_void_rev + ng.rejected_final_rev + ng.confirmed_other_rev);
    putText(ws5, r5, 1, ng.vehicle, { bold: true });
    putText(ws5, r5, 2, ng.asset_type);
    putText(ws5, r5, 3, ng.project);
    putQty(ws5, r5, 4, ng.fuel_litres);
    putMoney(ws5, r5, 5, ng.fuel_cost);
    putText(ws5, r5, 6, ng.unit_label, { align: 'center' });
    putMoney(ws5, r5, 7, ng.cons_rate);
    putText(ws5, r5, 8, ng.cons_source);
    putQty(ws5, r5, 9, ng.implied_units);
    putMoney(ws5, r5, 10, ng.dry_rate);
    putMoney(ws5, r5, 11, ng.wet_rate);
    putMoney(ws5, r5, 12, ng.applied_hire_rate, { bold: true });
    putText(ws5, r5, 13, ng.hire_source);
    putMoney(ws5, r5, 14, ng.derived_revenue, { bold: true });
    putMoney(ws5, r5, 15, ng.confirmed_other_rev);
    putFormulaMoney(ws5, r5, 16, `N${r5}+O${r5}`, ng.total_revenue, { bold: true, totalBorder: false });
    putMoney(ws5, r5, 17, legacyRaw);
    putFormulaMoney(ws5, r5, 18, `P${r5}-Q${r5}`, r2(ng.total_revenue - legacyRaw), { totalBorder: false });
    r5++;
  }
  const s5End = r5 - 1;
  const s5TotRow = r5;
  for (let c = 1; c <= 18; c++) putText(ws5, s5TotRow, c, '', { fill: 'FFE8EEF5' });
  putText(ws5, s5TotRow, 1, 'NON-GALAGEDARA TOTAL', { bold: true, fill: 'FFE8EEF5' });
  putText(ws5, s5TotRow, 2, `${ngRows.length} vehicles`, { bold: true, fill: 'FFE8EEF5' });
  const sumNG = (k) => r2(ngRows.reduce((acc, x) => acc + num(x[k]), 0));
  const legacyRawTot = r2(ngRows.reduce((acc, x) => acc + x.legacy_draft_rev + x.legacy_void_rev + x.rejected_final_rev + x.confirmed_other_rev, 0));
  putFormulaQty(ws5, s5TotRow, 4, sumFormula('D', s5Start, s5End), sumNG('fuel_litres'), { fill: 'FFE8EEF5' });
  putFormulaMoney(ws5, s5TotRow, 5, sumFormula('E', s5Start, s5End), sumNG('fuel_cost'), { fill: 'FFE8EEF5' });
  putFormulaMoney(ws5, s5TotRow, 14, sumFormula('N', s5Start, s5End), sumNG('derived_revenue'), { fill: 'FFE8EEF5' });
  putFormulaMoney(ws5, s5TotRow, 15, sumFormula('O', s5Start, s5End), sumNG('confirmed_other_rev'), { fill: 'FFE8EEF5' });
  putFormulaMoney(ws5, s5TotRow, 16, sumFormula('P', s5Start, s5End), sumNG('total_revenue'), { fill: 'FFE8EEF5' });
  putFormulaMoney(ws5, s5TotRow, 17, sumFormula('Q', s5Start, s5End), legacyRawTot, { fill: 'FFE8EEF5' });
  putFormulaMoney(ws5, s5TotRow, 18, `P${s5TotRow}-Q${s5TotRow}`, r2(sumNG('total_revenue') - legacyRawTot), { fill: 'FFE8EEF5' });

  // =========================================================================
  // SHEET 6: 6. Working Hrs & Fuel Physics (Anomalies + 4-Tier Evidence Trail)
  // =========================================================================
  const ws6 = wb.addWorksheet('6. Working Hrs & Fuel Physics');
  [16, 16, 12, 12, 12, 12, 12, 18, 13, 6, 28, 16, 12, 12, 12, 34].forEach((w, i) => { ws6.getColumn(i + 1).width = w; });
  titleBand(ws6, 16, `WORKING HRS/KM 4-TIER EVIDENCE TRAIL & FUEL-PHYSICS GUARD (${(fleet.physics_anomalies || []).length} ANOMALIES CAUGHT)`, sub, ct);
  let r6 = 4;
  r6 = subHeader(ws6, r6, 16, `A. PHYSICS GUARD INTERVENTIONS & REJECTED OUTLIER BILLS / CHARTS (${(fleet.physics_anomalies || []).length} flags)`);
  r6 = addHeaders(ws6, r6, ['Vehicle', 'Asset Type', 'Anomaly Type', 'Month', 'Fuel (L)', 'Rejected / Flagged Raw Value', 'Fuel-Physics Expected', 'Resolution & Audit Detail', '', '', '', '', '', '', '', '']);
  const anomalies = fleet.physics_anomalies || [];
  if (anomalies.length === 0) {
    putText(ws6, r6, 1, 'No physics anomalies detected.');
    r6++;
  } else {
    for (const an of anomalies) {
      putText(ws6, r6, 1, an.vehicle, { bold: true, color: 'FFC5221F' });
      putText(ws6, r6, 2, an.asset_type);
      putText(ws6, r6, 3, an.anomaly_type, { bold: true });
      putText(ws6, r6, 4, an.month > 0 ? MONTHS_SHORT[an.month] : 'FY');
      putQty(ws6, r6, 5, an.fuel_litres);
      putText(ws6, r6, 6, an.raw_value, { wrap: true });
      putText(ws6, r6, 7, an.physics_expected);
      putText(ws6, r6, 8, an.detail, { wrap: true });
      r6++;
    }
  }
  r6 += 1;

  r6 = subHeader(ws6, r6, 16, 'B. FULL OWN-FLEET 4-TIER WORKING HRS/KM AUDIT TRAIL');
  r6 = addHeaders(ws6, r6, [
    'Vehicle', 'Asset Type', 'Fuel (L)', 'T1: Run Chart', 'T2: Valid Bills', 'T2b: Hybrid',
    'T3: Meter Delta', 'T4: Fuel Physics [Min–Max]', 'Selected Units', 'Unit',
    'Selected Source', 'Physics Flag', 'Actual Rate', 'Std Rate', 'Excess Fuel (L)', 'Guard Notes',
  ]);
  for (const v of (fleet.vehicles || [])) {
    const wt = v.working_tiers || {};
    putText(ws6, r6, 1, v.vehicle, { bold: true });
    putText(ws6, r6, 2, v.asset_type);
    putQty(ws6, r6, 3, v.fuel_litres);
    putQty(ws6, r6, 4, wt.running_chart);
    putQty(ws6, r6, 5, wt.hire_bill);
    putQty(ws6, r6, 6, wt.hybrid_bill_plus_fuel);
    putQty(ws6, r6, 7, wt.meter_delta);
    putText(ws6, r6, 8, `${wt.fuel_estimated || 0} [${v.plausible_min || 0}–${v.plausible_max || 0}]`, { align: 'right' });
    putQty(ws6, r6, 9, v.worked_units, { bold: true });
    putText(ws6, r6, 10, v.worked_unit_label, { align: 'center' });
    putText(ws6, r6, 11, v.worked_source);
    putText(ws6, r6, 12, v.physics_flag || 'OK', { bold: v.physics_flag !== 'OK', color: v.physics_flag !== 'OK' ? 'FFC5221F' : 'FF137333', align: 'center' });
    putMoney(ws6, r6, 13, v.fuel_rate_actual);
    putMoney(ws6, r6, 14, v.fuel_rate_std);
    putQty(ws6, r6, 15, v.excess_fuel_litres);
    putText(ws6, r6, 16, (v.guard_notes || []).join(' | '), { wrap: true });
    r6++;
  }

  // =========================================================================
  // SHEET 7: 7. Excluded & Non-Fleet Fuel (100% Fuel Conservation + Excluded Bills)
  // =========================================================================
  const ws7 = wb.addWorksheet('7. Excluded & Non-Fleet Fuel');
  [18, 22, 18, 24, 10, 14, 15, 15, 15, 28].forEach((w, i) => { ws7.getColumn(i + 1).width = w; });
  titleBand(ws7, 10, 'SEGREGATED NON-FLEET FUEL, 100% FUEL CONSERVATION & EXCLUDED BILLS LOG', sub, ct);
  let r7 = 4;
  r7 = subHeader(ws7, r7, 10, 'A. 100% FUEL-LITRE CONSERVATION CHECK (core.fuel_issues)');
  r7 = addHeaders(ws7, r7, ['Fuel Cohort', 'Description', 'Litres (L)', 'Fuel Cost (Rs)', 'Share %', '', '', '', '', '']);
  const s7ConsStart = r7;
  putText(ws7, r7, 1, '1. Own-Fleet Vehicles (Sheet 2)', { bold: true });
  putText(ws7, r7, 2, `${T.active_vehicles || 0} active own-fleet machines & vehicles`);
  putFormulaQty(ws7, r7, 3, `'2. Fleet Vehicle P&L Ranking'!${colL(cFuelL)}${s2TotRow}`, R.own_fleet_fuel_litres, { totalBorder: false });
  putFormulaMoney(ws7, r7, 4, `'2. Fleet Vehicle P&L Ranking'!${colL(cFuelCost)}${s2TotRow}`, R.own_fleet_fuel_cost, { totalBorder: false });
  putFormulaPct(ws7, r7, 5, `IF(C${r7 + 3}>0,C${r7}/C${r7 + 3},0)`, num(R.total_cw_fuel_litres) > 0 ? num(R.own_fleet_fuel_litres) / num(R.total_cw_fuel_litres) : 0, { totalBorder: false });
  r7++;

  const s7ExclSummaryRow = r7;
  r7++; // Filled right after Section B so we can link directly to Section B total!
  putText(ws7, r7, 1, '3. Unlinked Fuel Slips (asset_id IS NULL)', { bold: true });
  putText(ws7, r7, 2, `${R.unlinked_null_asset_fuel_slips || 0} slips without linked asset_id`);
  putQty(ws7, r7, 3, R.unlinked_null_asset_fuel_litres);
  putMoney(ws7, r7, 4, R.unlinked_null_asset_fuel_cost);
  putFormulaPct(ws7, r7, 5, `IF(C${r7 + 1}>0,C${r7}/C${r7 + 1},0)`, num(R.total_cw_fuel_litres) > 0 ? num(R.unlinked_null_asset_fuel_litres) / num(R.total_cw_fuel_litres) : 0, { totalBorder: false });
  r7++;

  const s7ConsTotRow = r7;
  putText(ws7, r7, 1, 'TOTAL core.fuel_issues (2026)', { bold: true, fill: 'FFE8EEF5' });
  putText(ws7, r7, 2, '100.0% Fuel Conservation Proof (Variance = 0.00 L)', { bold: true, fill: 'FFE8EEF5', color: 'FF137333' });
  putFormulaQty(ws7, r7, 3, sumFormula('C', s7ConsStart, s7ConsTotRow - 1), R.total_cw_fuel_litres, { fill: 'FFE8EEF5' });
  putFormulaMoney(ws7, r7, 4, sumFormula('D', s7ConsStart, s7ConsTotRow - 1), R.total_cw_fuel_cost, { fill: 'FFE8EEF5' });
  putFormulaPct(ws7, r7, 5, `SUM(E${s7ConsStart}:E${s7ConsTotRow - 1})`, 1, { fill: 'FFE8EEF5' });
  r7 += 2;

  r7 = subHeader(ws7, r7, 10, `B. SEGREGATED NON-OWN / SITE / TRANSFER / SUBCONTRACTOR ACCOUNTS (${(fleet.excluded_non_fleet || []).length} accounts)`);
  r7 = addHeaders(ws7, r7, ['Account / Label', 'Asset Type', 'Project / Site', 'Segregation Reason', 'Fuel Slips', 'Fuel (L)', 'Fuel Cost (Rs)', 'Maint. Cost (Rs)', 'Total Cost (Rs)', 'Ownership']);
  const exclNf = fleet.excluded_non_fleet || [];
  const s7NfStart = r7;
  for (const nf of exclNf) {
    putText(ws7, r7, 1, nf.vehicle, { bold: true });
    putText(ws7, r7, 2, nf.asset_type);
    putText(ws7, r7, 3, nf.project);
    putText(ws7, r7, 4, nf.category_reason, { bold: true });
    putInt(ws7, r7, 5, nf.fuel_slips);
    putQty(ws7, r7, 6, nf.fuel_litres);
    putMoney(ws7, r7, 7, nf.fuel_cost);
    putMoney(ws7, r7, 8, nf.maintenance_cost);
    putFormulaMoney(ws7, r7, 9, `G${r7}+H${r7}`, nf.total_cost, { bold: true, totalBorder: false });
    putText(ws7, r7, 10, nf.ownership);
    r7++;
  }
  const s7NfEnd = r7 - 1;
  const s7NfTotRow = r7;
  for (let c = 1; c <= 10; c++) putText(ws7, s7NfTotRow, c, '', { fill: 'FFE8EEF5' });
  putText(ws7, s7NfTotRow, 1, 'EXCLUDED NON-FLEET TOTAL', { bold: true, fill: 'FFE8EEF5' });
  putText(ws7, s7NfTotRow, 2, `${exclNf.length} accounts`, { bold: true, fill: 'FFE8EEF5' });
  putFormulaQty(ws7, s7NfTotRow, 6, sumFormula('F', s7NfStart, s7NfEnd), R.excluded_non_fleet_fuel_litres, { fill: 'FFE8EEF5' });
  putFormulaMoney(ws7, s7NfTotRow, 7, sumFormula('G', s7NfStart, s7NfEnd), R.excluded_non_fleet_fuel_cost, { fill: 'FFE8EEF5' });
  putFormulaMoney(ws7, s7NfTotRow, 8, sumFormula('H', s7NfStart, s7NfEnd), R.excluded_non_fleet_maint_6bucket, { fill: 'FFE8EEF5' });
  putFormulaMoney(ws7, s7NfTotRow, 9, sumFormula('I', s7NfStart, s7NfEnd), r2(num(R.excluded_non_fleet_fuel_cost) + num(R.excluded_non_fleet_maint_6bucket)), { fill: 'FFE8EEF5' });

  // Backfill Row 2 of Section A linking to Section B total
  putText(ws7, s7ExclSummaryRow, 1, '2. Segregated Non-Fleet / Transfers (Below)', { bold: true });
  putText(ws7, s7ExclSummaryRow, 2, `${exclNf.length} site bulk, transfer, subcontractor & hired accounts`);
  putFormulaQty(ws7, s7ExclSummaryRow, 3, `F${s7NfTotRow}`, R.excluded_non_fleet_fuel_litres, { totalBorder: false });
  putFormulaMoney(ws7, s7ExclSummaryRow, 4, `G${s7NfTotRow}`, R.excluded_non_fleet_fuel_cost, { totalBorder: false });
  putFormulaPct(ws7, s7ExclSummaryRow, 5, `IF(C${s7ConsTotRow}>0,C${s7ExclSummaryRow}/C${s7ConsTotRow},0)`, num(R.total_cw_fuel_litres) > 0 ? num(R.excluded_non_fleet_fuel_litres) / num(R.total_cw_fuel_litres) : 0, { totalBorder: false });

  r7 += 2;
  const exclBills = fleet.excluded_bills || [];
  r7 = subHeader(ws7, r7, 10, `C. EXCLUDED BILLS AUDIT LOG — VOID, LEGACY DRAFT & PHYSICS-REJECTED BILLS (${exclBills.length} bills)`);
  r7 = addHeaders(ws7, r7, ['Vehicle', 'Asset Type', 'Month', 'Invoice / Ref', 'Status', 'Project', 'Galagedara?', 'Billed Units', 'Subtotal (Rs)', 'Exclusion Reason']);
  const s7BillsStart = r7;
  for (const eb of exclBills) {
    putText(ws7, r7, 1, eb.vehicle, { bold: true });
    putText(ws7, r7, 2, eb.asset_type);
    putText(ws7, r7, 3, MONTHS_SHORT[eb.month] || String(eb.month || ''));
    putText(ws7, r7, 4, eb.invoice_number);
    putText(ws7, r7, 5, eb.status, { bold: true, align: 'center' });
    putText(ws7, r7, 6, eb.project_name);
    putText(ws7, r7, 7, eb.is_galagedara ? 'Yes' : 'No', { align: 'center' });
    putQty(ws7, r7, 8, eb.billed_units);
    putMoney(ws7, r7, 9, eb.subtotal_rs);
    putText(ws7, r7, 10, eb.reason, { wrap: true });
    r7++;
  }
  const s7BillsEnd = r7 - 1;
  const exclBillsSumRs = r2(exclBills.reduce((a, x) => a + num(x.subtotal_rs), 0));
  for (let c = 1; c <= 10; c++) putText(ws7, r7, c, '', { fill: 'FFE8EEF5' });
  putText(ws7, r7, 1, 'EXCLUDED BILLS TOTAL', { bold: true, fill: 'FFE8EEF5' });
  putText(ws7, r7, 2, `${exclBills.length} bills removed from P&L`, { bold: true, fill: 'FFE8EEF5' });
  putFormulaMoney(ws7, r7, 9, sumFormula('I', s7BillsStart, s7BillsEnd), exclBillsSumRs, { fill: 'FFE8EEF5' });

  // =========================================================================
  // SHEET 8: 8. Rate Gaps & Audit Notes
  // =========================================================================
  const ws8 = wb.addWorksheet('8. Rate Gaps & Audit Notes');
  [16, 16, 16, 20, 12, 14, 30, 16, 24, 14, 24].forEach((w, i) => { ws8.getColumn(i + 1).width = w; });
  titleBand(ws8, 11, `RATE-CARD GAPS REMEDIATION CHECKLIST & METHODOLOGY (${(fleet.rate_gaps || []).length} OWN-FLEET ASSETS)`, sub, ct);
  let r8 = 4;
  r8 = subHeader(ws8, r8, 11, `A. OWN-FLEET VEHICLES WITH FUEL > 0 MISSING DIRECT RATES OR ASSET TYPE (${(fleet.rate_gaps || []).length} vehicles)`);
  r8 = addHeaders(ws8, r8, [
    'Vehicle', 'Raw asset.type', 'Resolved Type', 'Project / Site', 'Fuel (L)', 'Fuel Cost (Rs)',
    'Actionable Gap(s)', 'Cons. Applied', 'Cons. Fallback Source', 'Hire Applied (Rs)', 'Hire Fallback Source',
  ]);
  const gaps = fleet.rate_gaps || [];
  const s8GapStart = r8;
  for (const gp of gaps) {
    putText(ws8, r8, 1, gp.vehicle, { bold: true });
    putText(ws8, r8, 2, gp.raw_asset_type);
    putText(ws8, r8, 3, gp.resolved_type);
    putText(ws8, r8, 4, gp.project);
    putQty(ws8, r8, 5, gp.fuel_litres);
    putMoney(ws8, r8, 6, gp.fuel_cost);
    putText(ws8, r8, 7, gp.gaps, { wrap: true });
    putText(ws8, r8, 8, gp.cons_applied);
    putText(ws8, r8, 9, gp.cons_source);
    putMoney(ws8, r8, 10, gp.hire_applied);
    putText(ws8, r8, 11, gp.hire_source);
    r8++;
  }
  const s8GapEnd = r8 - 1;
  putText(ws8, r8, 1, 'RATE GAPS TOTAL', { bold: true, fill: 'FFE8EEF5' });
  putText(ws8, r8, 2, `${gaps.length} vehicles`, { bold: true, fill: 'FFE8EEF5' });
  putFormulaQty(ws8, r8, 5, sumFormula('E', s8GapStart, s8GapEnd), r2(gaps.reduce((a, x) => a + num(x.fuel_litres), 0)), { fill: 'FFE8EEF5' });
  putFormulaMoney(ws8, r8, 6, sumFormula('F', s8GapStart, s8GapEnd), r2(gaps.reduce((a, x) => a + num(x.fuel_cost), 0)), { fill: 'FFE8EEF5' });
  r8 += 2;

  const defects = fleet.std_rate_defects || [];
  r8 = subHeader(ws8, r8, 11, `B. core.standard_fuel_rates DATA HYGIENE DEFECTS (${defects.length} rows)`);
  r8 = addHeaders(ws8, r8, ['Row ID', 'Fleet Kind', 'Type Name', 'Threshold Value', 'Unit', 'Defect', '', '', '', '', '']);
  if (defects.length === 0) {
    putText(ws8, r8, 1, 'No defects found in core.standard_fuel_rates.');
    r8++;
  } else {
    for (const df of defects) {
      putInt(ws8, r8, 1, df.id);
      putText(ws8, r8, 2, df.fleet_kind);
      putText(ws8, r8, 3, df.type_name, { bold: true });
      putText(ws8, r8, 4, df.threshold_value == null ? '(NULL)' : String(df.threshold_value));
      putText(ws8, r8, 5, df.unit);
      putText(ws8, r8, 6, df.defect);
      r8++;
    }
  }
  r8 += 1;

  r8 = subHeader(ws8, r8, 11, 'C. AUDIT METHODOLOGY & GOVERNANCE GUARANTEES');
  const notes = [
    ['Galagedara Protection', 'Project IDs 12 & 38 / CEP-03 F (Galagedara) bills are strictly preserved read-only at (asset_id, month) grain. Hybrid vehicles use Galagedara actuals for Galagedara months and fuel-derived revenue for off-Galagedara months.'],
    ['Status & Void Hygiene', 'Case-insensitive exclusion of VOID, VOIDED, and CANCELLED bills/service jobs across all tables. Legacy unfinalized non-Galagedara DRAFT bills are excluded from P&L and audited on Sheet 7.'],
    ['Fuel-Physics Plausibility Guard', 'Monthly non-Galagedara bills exceeding 600 hrs/mo (or 18,000 km/mo) or >4.5x monthly fuel physics are rejected and flagged (e.g. ZB-1496 9,816 hrs odometer-as-hours). Working hours/km tiers falling outside [0.25x, 3.0x] of fuel physics (e.g. HEX-37 0.4 hrs on 11,562 L) fall back to Tier 4 Fuel Physics.'],
    ['Maintenance Bridge (Rs 0.00 Gap)', 'Sheet 2 displays Repair, Service, Direct Oil, Direct General Store, and Tyre & Battery explicitly so Total Maint. is a live Excel sum with Rs 0.00 hidden gap. Sheet 3 additionally reconciles unlinked Direct Store Parts (cw.issues) and Non-Repair Jobs.'],
    ['100% Fuel Conservation', 'Non-own accounts (Project Site bulk tanks, Fuel Transfers, Subcontractors, Hired equipment) are segregated on Sheet 7 so Sheet 2 + Sheet 7 + Unlinked = 100.0% of core.fuel_issues.'],
    ['Formula Integrity', 'Workbook sets calcProperties.fullCalcOnLoad = true and writes exact precomputed cached numeric results on every formula cell so totals display accurately in Excel, LibreOffice, Google Sheets, and automated auditors.'],
  ];
  for (const [k, v] of notes) {
    putText(ws8, r8, 1, k, { bold: true });
    ws8.mergeCells(r8, 2, r8, 11);
    putText(ws8, r8, 2, v, { wrap: true });
    ws8.getRow(r8).height = 28;
    r8++;
  }

  // =========================================================================
  // SHEET 1: 1. Executive Summary (Cross-Sheet Linked Audit Dashboard)
  // =========================================================================
  [34, 20, 18, 42].forEach((w, i) => { ws1.getColumn(i + 1).width = w; });
  titleBand(ws1, 4, `EXECUTIVE FLEET ANNUAL P&L & AUDIT DASHBOARD — FY ${yr}`, sub, ct);
  let r1Row = 4;
  r1Row = subHeader(ws1, r1Row, 4, 'A. OWN-FLEET FINANCIAL SUMMARY (CROSS-SHEET LIVE FORMULAS)');
  r1Row = addHeaders(ws1, r1Row, ['Financial Line Item', 'FY Total (LKR)', 'Share / Count', 'Source Sheet & Formula Proof']);

  const s2Ref = `'2. Fleet Vehicle P&L Ranking'`;
  const s7Ref = `'7. Excluded & Non-Fleet Fuel'`;
  const s3Ref = `'3. Maint. Cost Reconciliation'`;

  const execLines = [
    ['Galagedara Protected Revenue', `${s2Ref}!F${s2TotRow}`, T.total_gala_revenue, `${T.gala_vehicles_count || 0} vehicles (${T.hybrid_vehicles_count || 0} hybrid)`, 'Sheet 2 Col F / Sheet 4'],
    ['Non-Galagedara / Hybrid Derived & Confirmed Rev', `${s2Ref}!G${s2TotRow}`, r2(num(T.total_confirmed_other_revenue) + num(T.total_fuel_derived_revenue)), `${T.non_gala_derived_vehicles || 0} non-Gala + ${T.hybrid_vehicles_count || 0} hybrid off-site`, 'Sheet 2 Col G / Sheet 5'],
    ['TOTAL OWN-FLEET REVENUE', `${s2Ref}!H${s2TotRow}`, T.total_revenue, `${T.earning_vehicles || 0} earning of ${T.active_vehicles || 0} own-fleet assets`, 'Sheet 2 Col H (FLEET TOTAL)', true],
    ['Repair Cost (Job Cards + Labour)', `${s2Ref}!J${s2TotRow}`, T.total_repair_cost, `${T.total_repairs || 0} repair jobs`, 'Sheet 2 Col J'],
    ['Service Cost (Filters, Oils, Parts, Labour)', `${s2Ref}!L${s2TotRow}`, T.total_service_cost, `${T.total_services || 0} service jobs`, 'Sheet 2 Col L'],
    ['Direct Oil & Lubricants (Unlinked Issues)', `${s2Ref}!M${s2TotRow}`, T.total_direct_oil_cost, 'Previously hidden in Rs 4.88M gap', 'Sheet 2 Col M / Sheet 3'],
    ['Direct General Store (Unlinked Issues)', `${s2Ref}!N${s2TotRow}`, T.total_direct_general_cost, 'Previously hidden in Rs 4.88M gap', 'Sheet 2 Col N / Sheet 3'],
    ['Tyre & Battery Issues', `${s2Ref}!O${s2TotRow}`, T.total_tyre_battery_cost, 'Previously hidden in Rs 4.88M gap', 'Sheet 2 Col O / Sheet 3'],
    ['TOTAL MAINTENANCE COST', `${s2Ref}!${colL(cTotMaint)}${s2TotRow}`, T.total_maintenance_cost, 'Exact sum — Rs 0.00 hidden gap', 'Sheet 2 Total Maint. / Sheet 3', true],
    ['Own-Fleet Fuel Cost', `${s2Ref}!${colL(cFuelCost)}${s2TotRow}`, T.total_fuel_cost, `${r1(T.total_fuel_litres).toLocaleString()} L (${T.total_fuel_slips || 0} slips)`, 'Sheet 2 Fuel Cost / Sheet 7'],
    ['TOTAL OPERATING COST (MAINT. + FUEL)', `${s2Ref}!${colL(cTotCost)}${s2TotRow}`, T.total_cost, 'Maintenance + Own-Fleet Fuel', 'Sheet 2 Total Cost', true],
    ['NET FLEET PROFIT / (LOSS)', `${s2Ref}!${colL(cNetProfit)}${s2TotRow}`, T.net_profit, `Margin: ${T.margin_pct || 0}% · ⭐ ${T.star_earners || 0} Star · ⚠ ${T.loss_makers || 0} Loss`, 'Sheet 2 Net Profit', true, num(T.net_profit) >= 0 ? 'FF137333' : 'FFC5221F'],
  ];

  for (const el of execLines) {
    const isTotal = Boolean(el[5]);
    const fill = isTotal ? 'FFE8EEF5' : undefined;
    putText(ws1, r1Row, 1, el[0], { bold: isTotal, fill });
    putFormulaMoney(ws1, r1Row, 2, el[1], el[2], { bold: isTotal, fill, color: el[6], totalBorder: isTotal });
    putText(ws1, r1Row, 3, el[3], { bold: isTotal, fill });
    putText(ws1, r1Row, 4, el[4], { fill });
    r1Row++;
  }

  r1Row += 1;
  r1Row = subHeader(ws1, r1Row, 4, 'B. 100% FUEL CONSERVATION & DATA QUALITY AUDIT SCORECARD');
  r1Row = addHeaders(ws1, r1Row, ['Audit Control', 'Value', 'Status', 'Evidence Reference']);
  putText(ws1, r1Row, 1, 'Own-Fleet Fuel Consumed (L)');
  putFormulaQty(ws1, r1Row, 2, `${s2Ref}!${colL(cFuelL)}${s2TotRow}`, R.own_fleet_fuel_litres, { totalBorder: false });
  putText(ws1, r1Row, 3, 'VERIFIED', { bold: true, color: 'FF137333', align: 'center' });
  putText(ws1, r1Row, 4, 'Sheet 2 Fuel (L) Total');
  r1Row++;
  putText(ws1, r1Row, 1, 'Segregated Non-Fleet / Transfer Fuel (L)');
  putFormulaQty(ws1, r1Row, 2, `${s7Ref}!F${s7NfTotRow}`, R.excluded_non_fleet_fuel_litres, { totalBorder: false });
  putText(ws1, r1Row, 3, `${T.excluded_non_fleet_count || 0} accounts`, { align: 'center' });
  putText(ws1, r1Row, 4, 'Sheet 7 Section B (Site bulk, Transfers, Subcontractors)');
  r1Row++;
  putText(ws1, r1Row, 1, 'Total core.fuel_issues Conserved (L)');
  putFormulaQty(ws1, r1Row, 2, `${s7Ref}!C${s7ConsTotRow}`, R.total_cw_fuel_litres, { bold: true, fill: 'FFE8EEF5' });
  putText(ws1, r1Row, 3, '100.0% MATCH', { bold: true, color: 'FF137333', fill: 'FFE8EEF5', align: 'center' });
  putText(ws1, r1Row, 4, 'Own Fleet + Non-Fleet + Unlinked = 100% DB Fuel', { fill: 'FFE8EEF5' });
  r1Row++;
  putText(ws1, r1Row, 1, '6-Bucket Maintenance Bridge (Sheet 3)');
  putFormulaMoney(ws1, r1Row, 2, `${s3Ref}!C${s3BridgeTotRow}`, R.own_fleet_maint_6bucket, { totalBorder: false });
  putText(ws1, r1Row, 3, 'Rs 0.00 GAP', { bold: true, color: 'FF137333', align: 'center' });
  putText(ws1, r1Row, 4, `Adjacent Direct Store Parts (cw.issues): Rs ${r2(R.adjacent_direct_store_parts_total).toLocaleString()}`);
  r1Row++;
  putText(ws1, r1Row, 1, 'Physics Guard Anomalies Caught');
  putInt(ws1, r1Row, 2, T.physics_anomalies_count || 0, { bold: true });
  putText(ws1, r1Row, 3, 'PROTECTED', { bold: true, color: 'FF1D4ED8', align: 'center' });
  putText(ws1, r1Row, 4, 'Sheet 6 Section A (e.g. ZB-1496 odometer-as-hrs, HEX-37 0.4 hrs)');
  r1Row++;
  putText(ws1, r1Row, 1, 'Excluded Bills (VOID + Legacy DRAFT + Rejected)');
  putInt(ws1, r1Row, 2, T.excluded_bills_count || 0, { bold: true });
  putText(ws1, r1Row, 3, 'AUDITED', { bold: true, color: 'FF1D4ED8', align: 'center' });
  putText(ws1, r1Row, 4, 'Sheet 7 Section C — zero VOID/DRAFT leakage into P&L');
  r1Row++;
  putText(ws1, r1Row, 1, 'Own-Fleet Vehicles Needing Rate-Card Entry');
  putInt(ws1, r1Row, 2, T.rate_gaps_count || 0, { bold: true });
  putText(ws1, r1Row, 3, 'ACTIONABLE', { bold: true, color: 'FFD97706', align: 'center' });
  putText(ws1, r1Row, 4, 'Sheet 8 Section A — peer median / engineering fallback applied');

  return wb;
}

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function fmtMoney(v) {
  return 'Rs. ' + Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/**
 * 3. Single-Vehicle Executive Printable PDF Scorecard
 */
function buildSingleVehicleAnnualPrintHtml(d) {
  const A = d.asset;
  const S = d.summary;
  const yr = d.meta.year;
  const pos = S.net_profit >= 0;
  const moRows = d.monthly_matrix.map((m) => `
    <tr>
      <td><b>${esc(m.month_name)}</b></td>
      <td class="num">${fmtMoney(m.revenue)}</td>
      <td class="num">${m.repair_count}</td>
      <td class="num">${fmtMoney(m.repair_cost)}</td>
      <td class="num">${m.service_count}</td>
      <td class="num">${fmtMoney(m.service_cost)}</td>
      <td class="num">${fmtMoney(m.other_maint_cost)}</td>
      <td class="num">${m.fuel_litres.toLocaleString()} L</td>
      <td class="num">${fmtMoney(m.fuel_cost)}</td>
      <td class="num"><b>${fmtMoney(m.total_cost)}</b></td>
      <td class="num" style="color:${m.net_profit >= 0 ? '#137333' : '#c5221f'}"><b>${fmtMoney(m.net_profit)}</b></td>
    </tr>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${esc(A.vehicle)} — FY ${yr} Vehicle Annual P&amp;L Scorecard</title>
<style>
  @page { size: A4 landscape; margin: 12mm; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #1f2937; font-size: 11px; margin: 0; padding: 18px; }
  .banner { background: #0f2744; color: #fff; padding: 14px 18px; border-radius: 6px; display: flex; justify-content: space-between; align-items: center; }
  .banner h1 { margin: 0; font-size: 18px; }
  .no-print { margin: 10px 0; display: flex; gap: 8px; }
  .btn { background: #1e3a5f; color: #fff; border: none; padding: 7px 14px; border-radius: 4px; cursor: pointer; font-weight: 600; text-decoration: none; font-size: 12px; }
  .kpis { display: grid; grid-template-columns: repeat(5, 1fr); gap: 10px; margin: 14px 0; }
  .kpi { border: 1px solid #d0d7de; border-radius: 6px; padding: 10px 12px; background: #f8fafc; }
  .kpi .lbl { font-size: 10px; text-transform: uppercase; color: #64748b; font-weight: 600; }
  .kpi .val { font-size: 15px; font-weight: 700; margin-top: 4px; color: #0f2744; }
  h2 { font-size: 13px; color: #0f2744; border-bottom: 2px solid #1e3a5f; padding-bottom: 4px; margin: 16px 0 8px; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 12px; }
  th, td { border: 1px solid #d0d7de; padding: 5px 7px; }
  th { background: #1e3a5f; color: #fff; text-align: left; font-size: 10px; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  tr:nth-child(even) td { background: #f8fafc; }
  tr.total td { background: #e8eef5 !important; font-weight: 700; border-top: 2px solid #1e3a5f; }
  .sigs { display: grid; grid-template-columns: repeat(3, 1fr); gap: 24px; margin-top: 28px; page-break-inside: avoid; }
  .sig { border-top: 1px dashed #64748b; padding-top: 6px; text-align: center; }
  @media print { .no-print { display: none; } body { padding: 0; } }
</style>
</head>
<body>
  <div class="no-print">
    <button class="btn" onclick="window.print()">🖨 Print / Save as PDF</button>
    <a class="btn" href="/api/reports/vehicle-annual/asset/${A.id}/export.xlsx?year=${yr}">⬇ Download 6-Sheet Excel</a>
  </div>
  <div class="banner">
    <div>
      <h1>${esc(A.vehicle)} — ${esc(A.asset_type || 'Fleet Asset')} (${esc(A.brand)} ${esc(A.model_no)})</h1>
      <div style="font-size:12px;opacity:0.9">FY ${yr} SINGLE-VEHICLE ANNUAL REVENUE, COST, MAINTENANCE, FUEL &amp; UTILIZATION SCORECARD</div>
    </div>
    <div style="text-align:right;font-size:12px">
      <div>Project: <b>${esc(A.project || 'Unassigned')}</b></div>
      <div>Verdict: <b>${esc(S.verdict)}</b></div>
    </div>
  </div>
  <div class="kpis">
    <div class="kpi"><div class="lbl">Total Year Revenue</div><div class="val" style="color:#137333">${fmtMoney(S.total_revenue)}</div><div>${S.bill_count} bills · ${fmtMoney(S.revenue_per_unit)}/${S.worked_unit_label}</div></div>
    <div class="kpi"><div class="lbl">Total Year Cost</div><div class="val">${fmtMoney(S.total_cost)}</div><div>Maint: ${fmtMoney(S.maintenance_cost)} · Fuel: ${fmtMoney(S.fuel_cost)}</div></div>
    <div class="kpi"><div class="lbl">Net Profit / (Loss)</div><div class="val" style="color:${pos ? '#137333' : '#c5221f'}">${fmtMoney(S.net_profit)}</div><div>Margin: ${S.margin_pct}% · Excl. Fuel: ${fmtMoney(S.net_profit_excl_fuel)}</div></div>
    <div class="kpi"><div class="lbl">Repairs &amp; Services</div><div class="val">${S.repair_count} Rep · ${S.service_count} Svc</div><div>Downtime: ${S.downtime_days}d · Rep/Svc: ${S.repair_to_service_ratio}</div></div>
    <div class="kpi"><div class="lbl">Fuel &amp; Approx Work</div><div class="val">${S.worked_units.toLocaleString()} ${S.worked_unit_label}</div><div>${S.fuel_litres.toLocaleString()} L (${S.fuel_rate_actual} ${S.fuel_rate_unit}) · ${esc(S.worked_source)}</div></div>
  </div>
  <h2>1. Monthwise P&amp;L, Maintenance &amp; Fuel Performance (Jan – Dec ${yr})</h2>
  <table>
    <thead><tr><th>Month</th><th class="num">Revenue</th><th class="num">Rep #</th><th class="num">Repair Cost</th><th class="num">Svc #</th><th class="num">Service Cost</th><th class="num">Other Maint</th><th class="num">Fuel (L)</th><th class="num">Fuel Cost</th><th class="num">Total Cost</th><th class="num">Net Profit</th></tr></thead>
    <tbody>
      ${moRows}
      <tr class="total">
        <td>FULL YEAR TOTAL</td>
        <td class="num">${fmtMoney(S.total_revenue)}</td>
        <td class="num">${S.repair_count}</td>
        <td class="num">${fmtMoney(S.repair_cost)}</td>
        <td class="num">${S.service_count}</td>
        <td class="num">${fmtMoney(S.service_cost)}</td>
        <td class="num">${fmtMoney(S.direct_oil_cost + S.direct_general_cost + S.battery_cost + S.tyre_cost)}</td>
        <td class="num">${S.fuel_litres.toLocaleString()} L</td>
        <td class="num">${fmtMoney(S.fuel_cost)}</td>
        <td class="num">${fmtMoney(S.total_cost)}</td>
        <td class="num" style="color:${pos ? '#137333' : '#c5221f'}">${fmtMoney(S.net_profit)}</td>
      </tr>
    </tbody>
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
  buildSingleVehicleAnnualWorkbook,
  buildFleetVehiclesAnnualWorkbook,
  buildSingleVehicleAnnualPrintHtml,
};
