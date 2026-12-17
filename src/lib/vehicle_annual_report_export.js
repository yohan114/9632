'use strict';

/**
 * Single-Vehicle & Fleet Annual P&L, Fuel & Utilization Export Builders:
 *   1. buildSingleVehicleAnnualWorkbook(dossier) -> 6-sheet Single-Vehicle Excel Dossier
 *   2. buildFleetVehiclesAnnualWorkbook(fleet)   -> All-Vehicles Master Annual Ranking Excel
 *   3. buildSingleVehicleAnnualPrintHtml(dossier)-> Printable Executive PDF Scorecard
 */

const ExcelJS = require('exceljs');

const MONEY = '#,##0.00';
const INT_FMT = '#,##0';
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
function putFormulaMoney(ws, row, col, formula, result, opts = {}) {
  const c = ws.getCell(row, col);
  c.value = { formula, result: r2(result) };
  c.numFmt = MONEY;
  c.alignment = { horizontal: 'right', vertical: 'middle' };
  c.font = { bold: true, color: opts.color ? { argb: opts.color } : undefined };
  if (opts.fill) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: opts.fill } };
  c.border = { top: THIN, left: THIN, bottom: MED_NAVY, right: THIN };
  return c;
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
    putText(ws, r, 1, 'FULL YEAR TOTAL', { bold: true, fill: 'FFE8EEF5' });
    [2, 4, 6, 7, 8, 9, 10, 11].forEach((col) => {
      const L = colL(col);
      putFormulaMoney(ws, r, col, `SUM(${L}${sRow}:${L}${eRow})`, 0, { fill: 'FFE8EEF5' });
    });
    putInt(ws, r, 3, S.repair_count, { bold: true, fill: 'FFE8EEF5' });
    putInt(ws, r, 5, S.service_count, { bold: true, fill: 'FFE8EEF5' });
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
 * 2. Fleet-Wide All-Vehicles Master Annual Ranking Excel
 */
async function buildFleetVehiclesAnnualWorkbook(fleet) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'WorkshopOne — Fleet Annual P&L Ranking';
  wb.created = new Date();
  const yr = fleet.meta.year;

  const ws = wb.addWorksheet('1. Fleet Vehicle P&L Ranking');
  [6, 18, 16, 20, 16, 8, 14, 8, 13, 15, 13, 15, 16, 16, 10, 14, 16, 14, 18].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  titleBand(ws, 19, `ALL-VEHICLES ANNUAL REVENUE, COST, FUEL & UTILIZATION RANKING`, `FY ${yr} (${fleet.totals.active_vehicles} Active Vehicles)`, fleet.meta.company_title);
  let r = addHeaders(ws, 4, [
    '#', 'Vehicle', 'Asset Type', 'Project / Site', 'Total Revenue', 'Rep #', 'Repair Cost',
    'Svc #', 'Service Cost', 'Total Maint.', 'Fuel (L)', 'Fuel Cost', 'Total Cost', 'Net Profit',
    'Margin %', 'Worked Hrs/KM', 'Work Source', 'Cost / Unit', 'Verdict',
  ]);
  const sRow = r;
  fleet.vehicles.forEach((v, idx) => {
    putInt(ws, r, 1, idx + 1);
    putText(ws, r, 2, v.vehicle, { bold: true });
    putText(ws, r, 3, v.asset_type);
    putText(ws, r, 4, v.project);
    putMoney(ws, r, 5, v.revenue, { bold: v.revenue > 0 });
    putInt(ws, r, 6, v.repair_count);
    putMoney(ws, r, 7, v.repair_cost);
    putInt(ws, r, 8, v.service_count);
    putMoney(ws, r, 9, v.service_cost);
    putMoney(ws, r, 10, v.maintenance_cost);
    putMoney(ws, r, 11, v.fuel_litres);
    putMoney(ws, r, 12, v.fuel_cost);
    putMoney(ws, r, 13, v.total_cost, { bold: true });
    putMoney(ws, r, 14, v.net_profit, { bold: true, color: v.net_profit >= 0 ? 'FF137333' : 'FFC5221F' });
    putText(ws, r, 15, `${v.margin_pct}%`, { align: 'right' });
    putText(ws, r, 16, `${v.worked_units.toLocaleString()} ${v.worked_unit_label}`, { align: 'right' });
    putText(ws, r, 17, v.worked_source);
    putMoney(ws, r, 18, v.total_cost_per_unit);
    putText(ws, r, 19, v.verdict, { bold: true, align: 'center' });
    r++;
  });
  const eRow = r - 1;
  putText(ws, r, 1, '', { fill: 'FFE8EEF5' });
  putText(ws, r, 2, 'FLEET TOTAL', { bold: true, fill: 'FFE8EEF5' });
  [5, 7, 9, 10, 11, 12, 13, 14].forEach((col) => {
    const L = colL(col);
    putFormulaMoney(ws, r, col, `SUM(${L}${sRow}:${L}${eRow})`, 0, { fill: 'FFE8EEF5' });
  });
  putInt(ws, r, 6, fleet.totals.total_repairs, { bold: true, fill: 'FFE8EEF5' });
  putInt(ws, r, 8, fleet.totals.total_services, { bold: true, fill: 'FFE8EEF5' });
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
