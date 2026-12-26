'use strict';

/**
 * Workshop Cost & Next-Year Budget Plan Export Builders:
 *   1. buildWorkshopBudgetWorkbook(plan)  -> 6-sheet styled ExcelJS workbook with live formulas
 *   2. buildWorkshopBudgetPrintHtml(plan) -> Executive Budget Proposal printable HTML / PDF
 */

const ExcelJS = require('exceljs');

const MONEY = '#,##0.00';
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

async function buildWorkshopBudgetWorkbook(plan) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'WorkshopOne — CFO Budget Planner';
  wb.created = new Date();

  const ct = plan.meta.company_title;
  const bYr = plan.meta.base_year;
  const tYr = plan.meta.target_year;
  const S = plan.summary;
  const sub = `FY ${tYr} Cash Budget Plan (Based on FY ${bYr} Actuals)`;

  // =========================================================================
  // SHEET 1: Executive Budget Summary
  // =========================================================================
  {
    const ws = wb.addWorksheet('1. Executive Budget Summary');
    [36, 13, 17, 17, 10, 18, 16, 10, 34].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 9, `TOTAL WORKSHOP COST & FY ${tYr} BUDGET PROPOSAL`, sub, ct);

    let r = 4;
    r = subHeader(ws, r, 9, `A. WORKSHOP OPERATING CASH BUDGET BY CATEGORY (FY ${bYr} ACTUAL -> FY ${tYr} PLAN)`);
    r = addHeaders(ws, r, [
      'Cash Budget Category', 'Cost Type', `FY ${bYr} Actual`, `FY ${bYr} Annualized`,
      'Growth %', `FY ${tYr} Budget`, 'Monthly Avg', 'Share %', 'Basis & Notes',
    ]);

    const sRow = r;
    for (const c of plan.categories) {
      putText(ws, r, 1, c.label, { bold: true });
      putText(ws, r, 2, c.cost_type, { align: 'center' });
      putMoney(ws, r, 3, c.actual_base);
      putMoney(ws, r, 4, c.annualized_base);
      putText(ws, r, 5, `+${c.growth_pct}%`, { align: 'right' });
      putMoney(ws, r, 6, c.projected_annual, { bold: true });
      putMoney(ws, r, 7, c.projected_monthly);
      putText(ws, r, 8, `${c.share_pct}%`, { align: 'right' });
      putText(ws, r, 9, c.note, { wrap: true });
      r++;
    }
    const eRow = r - 1;
    putText(ws, r, 1, 'SUBTOTAL OPERATING WORKSHOP CASH', { bold: true, fill: 'FFF2F4F8' });
    putText(ws, r, 2, '', { fill: 'FFF2F4F8' });
    putFormulaMoney(ws, r, 3, `SUM(C${sRow}:C${eRow})`, S.base_cash_actual, { fill: 'FFF2F4F8' });
    putFormulaMoney(ws, r, 4, `SUM(D${sRow}:D${eRow})`, S.base_annualized, { fill: 'FFF2F4F8' });
    putText(ws, r, 5, '', { fill: 'FFF2F4F8' });
    putFormulaMoney(ws, r, 6, `SUM(F${sRow}:F${eRow})`, S.projected_subtotal, { fill: 'FFF2F4F8' });
    putFormulaMoney(ws, r, 7, `F${r}/12`, S.projected_subtotal / 12, { fill: 'FFF2F4F8' });
    putText(ws, r, 8, '100%', { align: 'right', bold: true, fill: 'FFF2F4F8' });
    putText(ws, r, 9, 'Before emergency contingency reserve', { fill: 'FFF2F4F8' });
    const subRow = r;
    r++;

    putText(ws, r, 1, `Emergency Breakdown Contingency (${plan.assumptions.contingency_pct}%)`, { bold: true });
    putText(ws, r, 2, 'Reserve', { align: 'center' });
    putMoney(ws, r, 3, 0);
    putMoney(ws, r, 4, 0);
    putText(ws, r, 5, `+${plan.assumptions.contingency_pct}%`, { align: 'right' });
    putMoney(ws, r, 6, S.contingency_amount, { bold: true });
    putMoney(ws, r, 7, S.contingency_amount / 12);
    putText(ws, r, 8, '—', { align: 'right' });
    putText(ws, r, 9, 'Buffer for unscheduled major overhauls');
    const contRow = r;
    r++;

    putText(ws, r, 1, `TOTAL FY ${tYr} WORKSHOP BUDGET (EXCL. FLEET FUEL)`, { bold: true, fill: 'FFE8EEF5' });
    putText(ws, r, 2, 'HEADLINE', { align: 'center', bold: true, fill: 'FFE8EEF5' });
    putMoney(ws, r, 3, S.base_cash_actual, { bold: true, fill: 'FFE8EEF5' });
    putMoney(ws, r, 4, S.base_annualized, { bold: true, fill: 'FFE8EEF5' });
    putText(ws, r, 5, '', { fill: 'FFE8EEF5' });
    putFormulaMoney(ws, r, 6, `F${subRow}+F${contRow}`, S.total_workshop_budget, { fill: 'FFE8EEF5' });
    putFormulaMoney(ws, r, 7, `F${r}/12`, S.monthly_avg_workshop_budget, { fill: 'FFE8EEF5' });
    putText(ws, r, 8, '100%', { align: 'right', bold: true, fill: 'FFE8EEF5' });
    putText(ws, r, 9, `Peak month (${S.peak_month_name}): Rs. ${S.peak_month_cash.toLocaleString()}`, { bold: true, fill: 'FFE8EEF5' });
    const wsTotRow = r;
    r += 2;

    // Separate Fleet Fuel Budget
    r = subHeader(ws, r, 9, 'B. SEPARATE FLEET FUEL BUDGET & COMBINED CASH REQUIREMENT');
    putText(ws, r, 1, 'Fleet Fuel Budget (core.fuel_issues)', { bold: true });
    putText(ws, r, 2, 'Variable', { align: 'center' });
    putMoney(ws, r, 3, S.fuel_actual);
    putMoney(ws, r, 4, S.fuel_annualized);
    putText(ws, r, 5, `+${plan.assumptions.fuel_inflation_pct}%`, { align: 'right' });
    putMoney(ws, r, 6, S.fuel_budget, { bold: true });
    putMoney(ws, r, 7, S.fuel_monthly_avg);
    putText(ws, r, 8, 'Separate', { align: 'right' });
    putText(ws, r, 9, 'Tracked separately from Workshop Operating Budget');
    const fuelRow = r;
    r++;
    putText(ws, r, 1, `COMBINED TOTAL CASH (WORKSHOP + FLEET FUEL)`, { bold: true, fill: 'FFF2F4F8' });
    putText(ws, r, 2, 'FULL FLEET', { align: 'center', bold: true, fill: 'FFF2F4F8' });
    putMoney(ws, r, 3, S.base_cash_actual + S.fuel_actual, { bold: true, fill: 'FFF2F4F8' });
    putMoney(ws, r, 4, S.base_annualized + S.fuel_annualized, { bold: true, fill: 'FFF2F4F8' });
    putText(ws, r, 5, '', { fill: 'FFF2F4F8' });
    putFormulaMoney(ws, r, 6, `F${wsTotRow}+F${fuelRow}`, S.combined_workshop_and_fuel, { fill: 'FFF2F4F8' });
    putFormulaMoney(ws, r, 7, `F${r}/12`, S.combined_monthly_avg, { fill: 'FFF2F4F8' });
    putText(ws, r, 8, '—', { align: 'right', fill: 'FFF2F4F8' });
    putText(ws, r, 9, 'Total cash to manage if Workshop + Fuel are pooled', { fill: 'FFF2F4F8' });
    r += 2;

    // Fixed vs Variable + Scenarios
    r = subHeader(ws, r, 9, `C. FY ${tYr} MANAGEMENT SCENARIOS (LEAN vs RECOMMENDED BASE vs HIGH-RISK PEAK)`);
    r = addHeaders(ws, r, ['Scenario', 'Tag', `FY ${tYr} Workshop Budget`, 'Monthly Cash Avg', 'Combined (incl. Fuel)', '', '', '', 'Assumptions']);
    for (const sc of plan.scenarios) {
      putText(ws, r, 1, sc.name, { bold: sc.tag === 'BASE' });
      putText(ws, r, 2, sc.tag, { align: 'center', bold: true });
      putMoney(ws, r, 3, sc.annual_workshop, { bold: sc.tag === 'BASE' });
      putMoney(ws, r, 4, sc.monthly_workshop);
      putMoney(ws, r, 5, sc.annual_with_fuel);
      ws.mergeCells(r, 6, r, 9);
      putText(ws, r, 6, sc.assumptions_summary, { wrap: true });
      r++;
    }

    // Signatures
    const sigR = r + 2;
    ['Prepared By (Cost Officer)', 'Reviewed By (Mechanical Engineer)', 'Approved By (Managing Director / CFO)'].forEach((lbl, idx) => {
      const col = 1 + idx * 3;
      ws.getCell(sigR, col).value = '...............................................';
      const c = ws.getCell(sigR + 1, col);
      c.value = lbl;
      c.font = { bold: true };
    });
  }

  // =========================================================================
  // SHEET 2: Monthly Cash Plan (Jan-Dec)
  // =========================================================================
  {
    const ws = wb.addWorksheet('2. Monthly Cash Plan');
    [13, 14, 15, 14, 12, 12, 14, 12, 13, 12, 16, 16, 16].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 13, `FY ${tYr} MONTHLY CASH-FLOW CALENDAR (JAN – DEC)`, sub, ct);
    let r = addHeaders(ws, 4, [
      'Month', 'Salaries', 'Materials', 'Lubricants', 'Filters', 'General',
      'Tyre & Bat', 'Transport', 'Overheads', 'Conting.', 'Workshop Total', 'Fleet Fuel', 'Combined Cash',
    ]);
    const sRow = r;
    for (const m of plan.monthly_cash_plan) {
      putText(ws, r, 1, m.month_name, { bold: true });
      putMoney(ws, r, 2, m.salaries);
      putMoney(ws, r, 3, m.materials + m.external);
      putMoney(ws, r, 4, m.lubricants);
      putMoney(ws, r, 5, m.filters);
      putMoney(ws, r, 6, m.general);
      putMoney(ws, r, 7, m.tyres_batteries);
      putMoney(ws, r, 8, m.transport);
      putMoney(ws, r, 9, m.overheads);
      putMoney(ws, r, 10, m.contingency);
      putMoney(ws, r, 11, m.workshop_total, { bold: true, fill: 'FFF7FAFC' });
      putMoney(ws, r, 12, m.fuel_budget);
      putMoney(ws, r, 13, m.combined_total, { bold: true });
      r++;
    }
    const eRow = r - 1;
    putText(ws, r, 1, 'FULL YEAR TOTAL', { bold: true, fill: 'FFE8EEF5' });
    for (let col = 2; col <= 13; col++) {
      const L = colL(col);
      putFormulaMoney(ws, r, col, `SUM(${L}${sRow}:${L}${eRow})`, 0, { fill: 'FFE8EEF5' });
    }
  }

  // =========================================================================
  // SHEET 3: Payroll & Fixed Survival Cash
  // =========================================================================
  {
    const ws = wb.addWorksheet('3. Payroll & Fixed Costs');
    [34, 16, 18, 18, 30].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 5, `FIXED MONTHLY SURVIVAL CASH & PAYROLL PLAN (FY ${tYr})`, sub, ct);
    let r = 4;
    r = subHeader(ws, r, 5, 'FIXED vs VARIABLE COST STRUCTURE');
    r = addHeaders(ws, r, ['Cost Structure Tier', 'Share %', `FY ${tYr} Annual (Rs.)`, 'Monthly Cash (Rs.)', 'Meaning for Cash Management']);
    const tot = S.projected_subtotal || 1;
    const rows = [
      ['Fixed Survival Costs (Salaries + Transport + Utilities)', r2((S.fixed_annual / tot) * 100), S.fixed_annual, S.fixed_monthly_survival, 'Minimum cash needed every month regardless of breakdown volume'],
      ['Semi-Variable Costs (Tyres & Batteries)', r2((S.semi_variable_annual / tot) * 100), S.semi_variable_annual, r2(S.semi_variable_annual / 12), 'Driven by fleet mileage & replacement cycles'],
      ['Variable Fleet Costs (Parts, Oils, Filters, General, Ext)', r2((S.variable_annual / tot) * 100), S.variable_annual, r2(S.variable_annual / 12), 'Directly proportional to repairs & preventive servicing'],
      ['Emergency Breakdown Contingency', plan.assumptions.contingency_pct, S.contingency_amount, r2(S.contingency_amount / 12), 'Protected cash buffer for major unscheduled overhauls'],
    ];
    for (const x of rows) {
      putText(ws, r, 1, x[0], { bold: true });
      putText(ws, r, 2, `${x[1]}%`, { align: 'right' });
      putMoney(ws, r, 3, x[2], { bold: true });
      putMoney(ws, r, 4, x[3]);
      putText(ws, r, 5, x[4], { wrap: true });
      r++;
    }
  }

  // =========================================================================
  // SHEET 4: Purchasing Split (Local vs Head Office)
  // =========================================================================
  {
    const ws = wb.addWorksheet('4. Purchasing & Funding');
    [32, 14, 18, 12, 20].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 5, `PURCHASING FUNDING SPLIT (LOCAL PURCHASE vs HEAD OFFICE)`, sub, ct);
    let r = addHeaders(ws, 4, ['Purchase Source (GRN)', 'GRN Lines', `FY ${bYr} Spend`, 'Share %', `Est. FY ${tYr} Funding`]);
    const totSrc = plan.purchasing_split.reduce((a, x) => a + num(x.total_cost), 0) || 1;
    const infl = 1 + (plan.assumptions.parts_inflation_pct / 100);
    for (const p of plan.purchasing_split) {
      const sh = r2((num(p.total_cost) / totSrc) * 100);
      putText(ws, r, 1, p.source, { bold: true });
      putText(ws, r, 2, String(p.grn_lines), { align: 'right' });
      putMoney(ws, r, 3, p.total_cost);
      putText(ws, r, 4, `${sh}%`, { align: 'right' });
      putMoney(ws, r, 5, num(p.total_cost) * infl, { bold: true });
      r++;
    }
  }

  // =========================================================================
  // SHEET 5: Peak Reserve & Risks
  // =========================================================================
  {
    const ws = wb.addWorksheet('5. Risks & Cash Buffer');
    [36, 20, 44].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 3, `CASH-FLOW RISKS, CARRYOVERS & PEAK RESERVE`, sub, ct);
    let r = addHeaders(ws, 4, ['Risk / Cash Exposure Factor', 'Amount / Count', 'CFO Action Recommendation']);
    const items = [
      ['Peak-Month Working Capital Buffer', `Rs. ${S.recommended_cash_buffer.toLocaleString()}`, `Keep extra liquidity above monthly average for peak month (${S.peak_month_name}: Rs. ${S.peak_month_cash.toLocaleString()})`],
      ['Open WIP Carryover from FY ' + bYr, `Rs. ${S.open_wip_carryover.toLocaleString()}`, 'Accrued cost on currently open jobs that will close/settle in early FY ' + tYr],
      ['Unpriced Store/Job Lines Watch', `${S.unpriced_lines_watch.toLocaleString()} lines`, 'Price these lines so budget baseline reflects 100% of true cash spend'],
      ['Tyre & Battery Partial-Year Ledger', `${S.tb_active_months_detected} active months`, plan.assumptions.annualize_partial ? 'Auto-annualized to 12 months in FY ' + tYr + ' budget' : 'WARNING: Not annualized — enable annualization toggle for full-year cover'],
    ];
    for (const it of items) {
      putText(ws, r, 1, it[0], { bold: true });
      putText(ws, r, 2, it[1], { align: 'right', bold: true });
      putText(ws, r, 3, it[2], { wrap: true });
      r++;
    }
  }

  // =========================================================================
  // SHEET 6: Budget vs Actual Tracker
  // =========================================================================
  {
    const ws = wb.addWorksheet('6. Budget vs Actuals');
    [14, 18, 18, 18, 12, 16].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    titleBand(ws, 6, `FY ${tYr} LIVE BUDGET vs ACTUAL TRACKER`, sub, ct);
    let r = addHeaders(ws, 4, ['Month', `FY ${tYr} Budget`, `FY ${tYr} Actual`, 'Variance (Under/Over)', 'Burn %', 'Status']);
    const actualMap = new Map(((plan.target_year_actuals && plan.target_year_actuals.monthly) || []).map((x) => [x.month, num(x.actual)]));
    const sRow = r;
    for (const m of plan.monthly_cash_plan) {
      const act = actualMap.get(m.month) || 0;
      const diff = r2(m.workshop_total - act);
      const burn = m.workshop_total > 0 ? r2((act / m.workshop_total) * 100) : 0;
      putText(ws, r, 1, m.month_name, { bold: true });
      putMoney(ws, r, 2, m.workshop_total);
      putMoney(ws, r, 3, act);
      putFormulaMoney(ws, r, 4, `B${r}-C${r}`, diff, { color: diff >= 0 ? 'FF137333' : 'FFC5221F' });
      putText(ws, r, 5, `${burn}%`, { align: 'right' });
      putText(ws, r, 6, act === 0 ? 'Upcoming' : (burn <= 100 ? 'ON TRACK' : 'OVER BUDGET'), { align: 'center', bold: true });
      r++;
    }
    const eRow = r - 1;
    putText(ws, r, 1, 'FULL YEAR', { bold: true, fill: 'FFE8EEF5' });
    putFormulaMoney(ws, r, 2, `SUM(B${sRow}:B${eRow})`, S.total_workshop_budget, { fill: 'FFE8EEF5' });
    putFormulaMoney(ws, r, 3, `SUM(C${sRow}:C${eRow})`, 0, { fill: 'FFE8EEF5' });
    putFormulaMoney(ws, r, 4, `B${r}-C${r}`, 0, { fill: 'FFE8EEF5' });
  }

  return wb;
}

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function fmtMoney(v) {
  return 'Rs. ' + Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function buildWorkshopBudgetPrintHtml(plan) {
  const S = plan.summary;
  const bYr = plan.meta.base_year;
  const tYr = plan.meta.target_year;
  const catRows = plan.categories.map((c) => `
    <tr>
      <td><b>${esc(c.label)}</b></td>
      <td>${esc(c.cost_type)}</td>
      <td class="num">${fmtMoney(c.actual_base)}</td>
      <td class="num">${fmtMoney(c.annualized_base)}</td>
      <td class="num">+${c.growth_pct}%</td>
      <td class="num"><b>${fmtMoney(c.projected_annual)}</b></td>
      <td class="num">${fmtMoney(c.projected_monthly)}</td>
      <td class="num">${c.share_pct}%</td>
    </tr>`).join('');
  const moRows = plan.monthly_cash_plan.map((m) => `
    <tr>
      <td><b>${esc(m.month_name)}</b></td>
      <td class="num">${fmtMoney(m.salaries)}</td>
      <td class="num">${fmtMoney(m.materials + m.external)}</td>
      <td class="num">${fmtMoney(m.lubricants)}</td>
      <td class="num">${fmtMoney(m.filters + m.general)}</td>
      <td class="num">${fmtMoney(m.tyres_batteries)}</td>
      <td class="num">${fmtMoney(m.transport + m.overheads)}</td>
      <td class="num"><b>${fmtMoney(m.workshop_total)}</b></td>
      <td class="num">${fmtMoney(m.fuel_budget)}</td>
    </tr>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>FY ${tYr} Workshop Cost &amp; Budget Proposal</title>
<style>
  @page { size: A4 landscape; margin: 12mm; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #1f2937; font-size: 11px; margin: 0; padding: 18px; }
  .banner { background: #0f2744; color: #fff; padding: 14px 18px; border-radius: 6px; display: flex; justify-content: space-between; align-items: center; }
  .banner h1 { margin: 0; font-size: 18px; }
  .no-print { margin: 10px 0; display: flex; gap: 8px; }
  .btn { background: #1e3a5f; color: #fff; border: none; padding: 7px 14px; border-radius: 4px; cursor: pointer; font-weight: 600; text-decoration: none; font-size: 12px; }
  .kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin: 14px 0; }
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
  <div class="no-print"><button class="btn" onclick="window.print()">🖨 Print / Save as PDF</button></div>
  <div class="banner">
    <div>
      <h1>${esc(plan.meta.company_title)}</h1>
      <div style="font-size:12px;opacity:0.9">TOTAL WORKSHOP COST &amp; FY ${tYr} CASH BUDGET PROPOSAL (Base: FY ${bYr})</div>
    </div>
    <div style="text-align:right;font-size:11px">Generated: ${esc(plan.meta.generated_at.slice(0, 16).replace('T', ' '))} UTC</div>
  </div>
  <div class="kpis">
    <div class="kpi"><div class="lbl">FY ${tYr} Workshop Cash Budget</div><div class="val">${fmtMoney(S.total_workshop_budget)}</div><div>Avg ${fmtMoney(S.monthly_avg_workshop_budget)} / mo</div></div>
    <div class="kpi"><div class="lbl">Fixed Monthly Survival Cash</div><div class="val">${fmtMoney(S.fixed_monthly_survival)} / mo</div><div>Salaries + Transport + Utilities (${fmtMoney(S.fixed_annual)}/yr)</div></div>
    <div class="kpi"><div class="lbl">Peak-Month Cash (${esc(S.peak_month_name)})</div><div class="val">${fmtMoney(S.peak_month_cash)}</div><div>Buffer above avg: ${fmtMoney(S.recommended_cash_buffer)}</div></div>
    <div class="kpi"><div class="lbl">Separate Fleet Fuel Budget</div><div class="val">${fmtMoney(S.fuel_budget)}</div><div>Combined Cash: ${fmtMoney(S.combined_workshop_and_fuel)}</div></div>
  </div>
  <h2>1. FY ${tYr} Workshop Operating Cash Budget by Category</h2>
  <table>
    <thead><tr><th>Category</th><th>Type</th><th class="num">FY ${bYr} Actual</th><th class="num">Annualized</th><th class="num">Growth</th><th class="num">FY ${tYr} Budget</th><th class="num">Monthly Avg</th><th class="num">Share</th></tr></thead>
    <tbody>
      ${catRows}
      <tr><td><b>Emergency Breakdown Contingency (${plan.assumptions.contingency_pct}%)</b></td><td>Reserve</td><td class="num">—</td><td class="num">—</td><td class="num">+${plan.assumptions.contingency_pct}%</td><td class="num"><b>${fmtMoney(S.contingency_amount)}</b></td><td class="num">${fmtMoney(S.contingency_amount / 12)}</td><td class="num">—</td></tr>
      <tr class="total"><td>TOTAL FY ${tYr} WORKSHOP BUDGET (EXCL. FUEL)</td><td>HEADLINE</td><td class="num">${fmtMoney(S.base_cash_actual)}</td><td class="num">${fmtMoney(S.base_annualized)}</td><td class="num">—</td><td class="num">${fmtMoney(S.total_workshop_budget)}</td><td class="num">${fmtMoney(S.monthly_avg_workshop_budget)}</td><td class="num">100%</td></tr>
    </tbody>
  </table>
  <h2>2. FY ${tYr} Monthly Cash-Flow Calendar (Jan – Dec)</h2>
  <table>
    <thead><tr><th>Month</th><th class="num">Salaries</th><th class="num">Materials</th><th class="num">Lubricants</th><th class="num">Filters+Gen</th><th class="num">Tyre+Bat</th><th class="num">Trans+OH</th><th class="num">Workshop Total</th><th class="num">Fleet Fuel</th></tr></thead>
    <tbody>${moRows}</tbody>
  </table>
  <div class="sigs">
    <div class="sig"><b>Prepared By</b><br/>(Cost Officer)</div>
    <div class="sig"><b>Checked By</b><br/>(Mechanical Engineer)</div>
    <div class="sig"><b>Approved By</b><br/>(Managing Director / CFO)</div>
  </div>
</body>
</html>`;
}

module.exports = {
  buildWorkshopBudgetWorkbook,
  buildWorkshopBudgetPrintHtml,
};
