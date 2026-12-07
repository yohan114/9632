'use strict';

const crypto = require('crypto');
const ExcelJS = require('exceljs');

const TEMPLATE_SLOT_RE = /^A\d{2}$/i;

function round2(n) {
  if (n === null || n === undefined || n === '') return null;
  const num = Number(n);
  if (!Number.isFinite(num)) return null;
  const rounded = Math.round((num + Number.EPSILON) * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function round4(n) {
  if (n === null || n === undefined || n === '') return null;
  const num = Number(n);
  if (!Number.isFinite(num)) return null;
  const rounded = Math.round((num + Number.EPSILON) * 10000) / 10000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function canonLabel(label) {
  return String(label || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '');
}

function formatUtcDate(d) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return null;
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Unwrap raw ExcelJS cell values (primitives, Dates, formulas, rich text, hyperlinks).
 */
function unwrapCellValue(val) {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return formatUtcDate(val);
  if (typeof val === 'object') {
    if (Object.prototype.hasOwnProperty.call(val, 'result')) {
      const res = val.result;
      if (res && typeof res === 'object' && Object.prototype.hasOwnProperty.call(res, 'error')) {
        return null;
      }
      return unwrapCellValue(res);
    }
    if (Array.isArray(val.richText)) {
      return val.richText.map((t) => t.text || '').join('').trim() || null;
    }
    if (Object.prototype.hasOwnProperty.call(val, 'text')) {
      return unwrapCellValue(val.text);
    }
    if (Object.prototype.hasOwnProperty.call(val, 'formula') || Object.prototype.hasOwnProperty.call(val, 'sharedFormula')) {
      return null;
    }
    return String(val).trim() || null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) return trimmed.slice(0, 10);
    return trimmed;
  }
  return val;
}

function toNumOrNull(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  const cleaned = String(val).replace(/,/g, '').trim();
  if (!cleaned) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

function toIntOrNull(val) {
  const num = toNumOrNull(val);
  return num === null ? null : Math.trunc(num);
}

function toStrOrNull(val) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  return s || null;
}

/**
 * Parse HH.MM clerk shorthand (e.g., 7.3 -> 7:30, 18.45 -> 18:45) into minutes from midnight.
 */
function parseHhMmToMinutes(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d{1,2}:\d{2}$/.test(s)) {
    const [h, m] = s.split(':').map(Number);
    if (m >= 60) return null;
    return h * 60 + m;
  }
  const num = Number(s);
  if (!Number.isFinite(num)) return null;
  if (!s.includes('.')) return num * 60;
  const [hStr, decRaw] = s.split('.');
  const hrs = Number(hStr);
  const decPadded = decRaw.length === 1 ? `${decRaw}0` : decRaw.slice(0, 2);
  const mins = Number(decPadded);
  if (!Number.isFinite(hrs) || !Number.isFinite(mins)) return null;
  if (mins >= 60) return null;
  return hrs * 60 + mins;
}

function computeNormalizedClockHours(startRaw, endRaw, fallbackSheetClock) {
  const sMins = parseHhMmToMinutes(startRaw);
  const eMins = parseHhMmToMinutes(endRaw);
  if (sMins !== null && eMins !== null) {
    return round2((eMins - sMins) / 60);
  }
  const sNum = toNumOrNull(startRaw);
  const eNum = toNumOrNull(endRaw);
  if (sNum !== null && eNum !== null) {
    return round2(eNum - sNum);
  }
  return round2(fallbackSheetClock);
}

/**
 * RFC-4180 compliant CSV parser returning 0-based 2D array of scalar strings/nulls.
 */
function parseCsvText(csvText) {
  const text = String(csvText || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim() || null);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(field.trim() || null);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim() || null);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field.trim() || null);
    rows.push(row);
  }
  return rows;
}

function worksheetToGrid(ws) {
  const rows = [];
  const maxRows = ws.rowCount || ws.actualRowCount || 0;
  for (let r = 1; r <= maxRows; r++) {
    const excelRow = ws.getRow(r);
    const out = [];
    const maxCol = Math.max(excelRow.cellCount || 0, 38);
    let hasValue = false;
    for (let c = 1; c <= maxCol; c++) {
      const val = unwrapCellValue(excelRow.getCell(c).value);
      out.push(val);
      if (val !== null && val !== '') hasValue = true;
    }
    rows.push(hasValue ? out : []);
  }
  return rows;
}

function parseMonthString(val) {
  const s = toStrOrNull(val);
  if (!s) return null;
  const iso = s.match(/^(\d{4})-(\d{2})(?:-\d{2})?/);
  if (iso) return `${iso[1]}-${iso[2]}`;
  const dmy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, '0')}`;
  return null;
}

function parseDateCell(val, fallbackYearMonth) {
  if (val === null || val === undefined || val === '') return null;
  if (val instanceof Date) return formatUtcDate(val);
  const s = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) return s.slice(0, 10);
  if (/^\d{1,2}$/.test(s) && fallbackYearMonth) {
    return `${fallbackYearMonth}-${s.padStart(2, '0')}`;
  }
  const d = new Date(s);
  if (!Number.isNaN(d.getTime()) && /\d{4}/.test(s)) {
    return formatUtcDate(d);
  }
  return null;
}

function normRunStatus(raw, hasActivity) {
  const s = String(raw || '').trim().toUpperCase();
  if (!s) return hasActivity ? 'RUNNING' : 'IDLE';
  if (/^STANDBY/.test(s)) return 'STANDBY';
  if (/^IDLE|^OFF|^BREAKDOWN/.test(s)) return 'IDLE';
  if (/^RUNN*ING/.test(s) || s === 'RUN') return 'RUNNING';
  return s;
}

function extractServiceMeterHint(remarks) {
  if (!remarks) return null;
  const m = String(remarks).match(/service[^\d]*(\d+(?:\.\d+)?)/i);
  return m ? round2(m[1]) : null;
}

function rowTextJoin(row) {
  return (row || []).filter((v) => v !== null && v !== '').map(String).join(' ');
}

function isSectionBoundaryRow(row) {
  const c0 = toStrOrNull(row && row[0]);
  const c1 = toStrOrNull(row && row[1]);
  const joined = rowTextJoin(row);
  if (/^Totals?$/i.test(c0 || '') || /^Totals?$/i.test(c1 || '')) return true;
  if (/Monthly Payment Certificate|Central Expressway|Owner\s*:/i.test(joined)) return true;
  if (/^Veh?ical ID|^Vehicle ID/i.test(c0 || '')) return true;
  if (/^Ref\.?$/i.test(c0 || '') && /^Date$/i.test(c1 || '')) return true;
  if (/^Sr\.?\s*No$/i.test(c0 || '')) return true;
  if (/^(COMPANY MACHINE|HIRE VEHICLE|COMPANY VEHICLE|STANDARD FUEL CONSUMPTION)/i.test(joined)) return true;
  return false;
}

function findYearMonthInRows(rows) {
  for (let r = 0; r < Math.min(rows.length, 40); r++) {
    for (let c = 0; c < (rows[r] || []).length; c++) {
      const ym = parseMonthString(rows[r][c]);
      if (ym) return ym;
    }
  }
  return null;
}

function detectSheetKindFromGrid(rows, sheetName = '') {
  const nameUpper = String(sheetName || '').toUpperCase();
  const sample = rows.slice(0, 35).map(rowTextJoin).join('\n').toUpperCase();
  if (nameUpper.includes('MACHINE') || nameUpper.includes('HOUR') || sample.includes('COMPANY MACHINE') || (sample.includes('MACHINE TYPE') && sample.includes('RATE FOR HOUR'))) {
    return 'COMPANY_MACHINE';
  }
  if (sample.includes('RATE FOR HOUR') || sample.includes('RATE PER HOUR')) {
    return 'COMPANY_MACHINE';
  }
  if (nameUpper.includes('VEHICLE') || nameUpper.includes('DAY') || sample.includes('HIRE VEHICLE') || sample.includes('COMPANY VEHICLE') || sample.includes('RATE FOR DAY') || sample.includes('RATE PER KM')) {
    return 'HIRE_VEHICLE';
  }
  return null;
}

function parseStandardRatesFromRows(rows) {
  const rates = [];
  let currentKind = null;
  let preparedBy = null;
  let decidedBy = null;

  for (let r = 0; r < rows.length; r++) {
    const row = rows[r] || [];
    const col1 = toStrOrNull(row[1]);
    const col2 = toStrOrNull(row[2]);
    const col3 = toStrOrNull(row[3]);
    const joined = rowTextJoin(row);

    if (/Prepared by/i.test(joined) && !preparedBy) {
      preparedBy = col1 || joined;
    }
    if (/Rates decided by/i.test(joined) && !decidedBy) {
      decidedBy = col2 || col3 || joined;
    }

    if (col1 && /^VEHICLE\s+TYPE$/i.test(col1)) {
      currentKind = 'VEHICLE';
      continue;
    }
    if (col1 && /^MACHINE\s+TYPE$/i.test(col1)) {
      currentKind = 'MACHINE';
      continue;
    }

    if (currentKind) {
      if (!col1 && !col2 && !col3) continue;
      if (col1 && (/^Prepared by/i.test(col1) || /^Designat/i.test(col1) || /^Sr\.?\s*No/i.test(col1))) {
        currentKind = null;
        continue;
      }
      if (!col1) continue;
      const unitRaw = (col3 || (currentKind === 'VEHICLE' ? 'KM/L' : 'L/Hr')).replace(/\\/g, '/');
      const threshold = toNumOrNull(col2);
      let ruleOperator = currentKind === 'VEHICLE' ? 'MIN_KM_PER_L' : 'MAX_L_PER_HR';
      if (/L\s*\/\s*DAY/i.test(unitRaw)) ruleOperator = 'MAX_L_PER_DAY';
      rates.push({
        fleet_kind: currentKind,
        type_name: col1,
        rule_operator: ruleOperator,
        threshold_value: threshold,
        unit: unitRaw,
        prepared_by: preparedBy,
        decided_by: decidedBy,
      });
    }
  }

  for (const r of rates) {
    if (!r.prepared_by && preparedBy) r.prepared_by = preparedBy;
    if (!r.decided_by && decidedBy) r.decided_by = decidedBy;
  }
  return rates;
}

function parseRosterFromRows(rows) {
  const roster = new Map();
  let headerIdx = -1;
  const colMap = {};

  for (let r = 0; r < rows.length; r++) {
    const row = rows[r] || [];
    const srCol = row.findIndex((v) => v && /^Sr\.?\s*No$/i.test(String(v)));
    const vehCol = row.findIndex((v) => v && /^Vh?icle\s*No$/i.test(String(v)));
    const codeCol = row.findIndex((v) => v && /Company Code/i.test(String(v)));
    if (srCol >= 0 && vehCol >= 0 && codeCol >= 0) {
      headerIdx = r;
      row.forEach((v, idx) => {
        if (!v) return;
        const k = String(v).trim().toLowerCase();
        if (/^sr\.?\s*no/.test(k)) colMap.sr = idx;
        else if (/machine type|vh?icle type/.test(k)) colMap.type = idx;
        else if (/company code/.test(k)) colMap.companyCode = idx;
        else if (/vh?icle no/.test(k)) colMap.vehicleNo = idx;
        else if (/comsuption|consumption/.test(k)) colMap.stdRate = idx;
        else if (/driver/.test(k)) colMap.driver = idx;
        else if (/day rate/.test(k)) colMap.dayRate = idx;
        else if (/hour rate|hover rate/.test(k)) colMap.hourRate = idx;
        else if (/fuel rate/.test(k)) colMap.fuelRate = idx;
        else if (/15w\s*40/.test(k)) colMap.oil15w40Rate = idx;
        else if (/ds\s*40/.test(k)) colMap.oilDs40Rate = idx;
        else if (/hydro/.test(k)) colMap.oilHydraulicRate = idx;
        else if (/gire|gear/.test(k)) colMap.oilGearRate = idx;
        else if (/adbl/.test(k)) colMap.adblueRate = idx;
        else if (/differen/.test(k)) colMap.oilDiffRate = idx;
        else if (/grees|grease/.test(k)) colMap.greaseRate = idx;
        else if (/remark/.test(k)) colMap.remarks = idx;
      });
      break;
    }
  }

  if (headerIdx < 0) return { roster, sheetKind: null, yearMonth: findYearMonthInRows(rows) };

  const sheetKind = detectSheetKindFromGrid(rows.slice(0, headerIdx + 2));
  const yearMonth = findYearMonthInRows(rows.slice(0, headerIdx + 2));

  let blankStreak = 0;
  for (let r = headerIdx + 1; r < rows.length; r++) {
    const row = rows[r] || [];
    if (isSectionBoundaryRow(row)) break;
    const srVal = row[colMap.sr];
    const vehVal = toStrOrNull(row[colMap.vehicleNo]);
    if (!vehVal && (srVal === null || srVal === '')) {
      blankStreak++;
      if (blankStreak >= 2) break;
      continue;
    }
    blankStreak = 0;
    if (!vehVal) continue;
    const srNum = toIntOrNull(srVal);
    if (srVal !== null && srVal !== '' && srNum === null) break;
    const labelCanon = canonLabel(vehVal);
    roster.set(labelCanon, {
      sr_no: toIntOrNull(srVal),
      raw_vehicle_label: vehVal,
      sheet_vehicle_type: toStrOrNull(row[colMap.type]),
      company_code: toStrOrNull(row[colMap.companyCode]),
      std_consumption_rate: toNumOrNull(row[colMap.stdRate]),
      driver_name: toStrOrNull(row[colMap.driver]),
      hire_rate_day: toNumOrNull(row[colMap.dayRate]),
      hire_rate_hour: toNumOrNull(row[colMap.hourRate]),
      fuel_rate: toNumOrNull(row[colMap.fuelRate]),
      remarks: toStrOrNull(row[colMap.remarks]),
    });
  }

  return { roster, sheetKind, yearMonth };
}

function parseMonthlySummaryFromRows(rows, sheetName = '') {
  let headerIdx = -1;
  const colMap = {};

  for (let r = 0; r < rows.length; r++) {
    const row = rows[r] || [];
    const srCol = row.findIndex((v) => v && /^Sr\.?\s*No$/i.test(String(v)));
    const wdCol = row.findIndex((v) => v && /Working Days/i.test(String(v)));
    if (srCol >= 0 && wdCol >= 0) {
      headerIdx = r;
      row.forEach((v, idx) => {
        if (!v) return;
        const k = String(v).trim().toLowerCase();
        if (/^sr\.?\s*no/.test(k)) colMap.sr = idx;
        else if (/vh?icle type|machine type/.test(k)) colMap.type = idx;
        else if (/vh?icle no/.test(k)) colMap.vehicleNo = idx;
        else if (/working days/.test(k)) colMap.workingDays = idx;
        else if (/distance/.test(k)) colMap.workedUnits = idx;
        else if (/time run/.test(k)) colMap.timeRun = idx;
        else if (/fuel\s*\(ltrs?\)/.test(k)) colMap.fuelLitres = idx;
        else if (/consumption\s*\(b\/c\)/.test(k)) colMap.consumption = idx;
        else if (/rate for (hour|day)/.test(k)) colMap.hireRate = idx;
        else if (/total amount\s*\(a\*d\)/.test(k)) colMap.hireAmount = idx;
        else if (/fuel rate/.test(k)) colMap.fuelRate = idx;
        else if (/fuel cost/.test(k)) colMap.fuelCost = idx;
        else if (/total amount\s*\(e\+g\)/.test(k)) colMap.totalAmount = idx;
        else if (/rate per/.test(k)) colMap.ratePerUnit = idx;
        else if (/15w\s*40\s*\(?ltr/.test(k)) colMap.oil15w40 = idx;
        else if (/ds\s*40\s*ltr/.test(k)) colMap.oilDs40 = idx;
        else if (/hydro\w*\s*ltr/.test(k)) colMap.oilHydraulic = idx;
        else if (/(gire|gear)\s*oil\s*ltr/.test(k)) colMap.oilGear = idx;
        else if (/adbl\w*\s*ltr/.test(k)) colMap.adblue = idx;
        else if (/differen\w*\s*oil\s*ltr/.test(k)) colMap.oilDiff = idx;
        else if (/(grees|grease)\s*kg/.test(k)) colMap.grease = idx;
        else if (/go to sheet/.test(k)) colMap.goToSheet = idx;
      });
      break;
    }
  }

  if (headerIdx < 0) return null;

  const sheetKind = detectSheetKindFromGrid(rows.slice(0, headerIdx + 2), sheetName) || 'COMPANY_MACHINE';
  const yearMonth = findYearMonthInRows(rows.slice(0, headerIdx + 2));
  const summaries = [];
  let totalsRow = null;

  let blankStreak = 0;
  for (let r = headerIdx + 1; r < rows.length; r++) {
    const row = rows[r] || [];
    const srVal = toStrOrNull(row[colMap.sr]);
    const typeVal = toStrOrNull(row[colMap.type]);
    if ((srVal && /^Total/i.test(srVal)) || (typeVal && /^Total/i.test(typeVal))) {
      totalsRow = {
        working_days: round2(toNumOrNull(row[colMap.workingDays])),
        sheet_worked_units: round2(toNumOrNull(row[colMap.workedUnits])),
        sheet_clock_hours: round2(toNumOrNull(row[colMap.timeRun])),
        sheet_fuel_litres: round2(toNumOrNull(row[colMap.fuelLitres])),
        hire_amount: round2(toNumOrNull(row[colMap.hireAmount])),
        fuel_cost: round2(toNumOrNull(row[colMap.fuelCost])),
        total_amount: round2(toNumOrNull(row[colMap.totalAmount])),
        oil_15w40_l: round2(toNumOrNull(row[colMap.oil15w40])) || 0,
        oil_ds40_l: round2(toNumOrNull(row[colMap.oilDs40])) || 0,
        oil_hydraulic_l: round2(toNumOrNull(row[colMap.oilHydraulic])) || 0,
        oil_gear_l: round2(toNumOrNull(row[colMap.oilGear])) || 0,
        adblue_l: round2(toNumOrNull(row[colMap.adblue])) || 0,
        oil_diff_l: round2(toNumOrNull(row[colMap.oilDiff])) || 0,
        grease_kg: round2(toNumOrNull(row[colMap.grease])) || 0,
      };
      break;
    }
    if (isSectionBoundaryRow(row)) break;

    const vehVal = toStrOrNull(row[colMap.vehicleNo]);
    if (!vehVal && !srVal && !typeVal) {
      blankStreak++;
      if (blankStreak >= 2) break;
      continue;
    }
    blankStreak = 0;
    if (!vehVal) continue;
    if (srVal !== null && toIntOrNull(srVal) === null) break;

    const workingDays = round2(toNumOrNull(row[colMap.workingDays]));
    const workedUnits = round2(toNumOrNull(row[colMap.workedUnits]));
    const timeRun = round2(toNumOrNull(row[colMap.timeRun]));
    const fuelLitres = round2(toNumOrNull(row[colMap.fuelLitres]));
    const oilSum =
      (toNumOrNull(row[colMap.oil15w40]) || 0) +
      (toNumOrNull(row[colMap.oilDs40]) || 0) +
      (toNumOrNull(row[colMap.oilHydraulic]) || 0) +
      (toNumOrNull(row[colMap.oilGear]) || 0) +
      (toNumOrNull(row[colMap.adblue]) || 0) +
      (toNumOrNull(row[colMap.oilDiff]) || 0) +
      (toNumOrNull(row[colMap.grease]) || 0);

    const isTemplate = TEMPLATE_SLOT_RE.test(vehVal) && !typeVal;
    if (isTemplate && !workingDays && !workedUnits && !timeRun && !fuelLitres && !oilSum) {
      continue;
    }

    const rateVal = round2(toNumOrNull(row[colMap.hireRate]));
    summaries.push({
      sr_no: toIntOrNull(srVal),
      raw_vehicle_label: vehVal,
      canon_label: canonLabel(vehVal),
      sheet_vehicle_type: typeVal,
      sheet_kind: sheetKind,
      working_days: workingDays,
      sheet_worked_units: workedUnits,
      sheet_clock_hours: timeRun,
      sheet_fuel_litres: fuelLitres,
      sheet_consumption: round4(toNumOrNull(row[colMap.consumption])),
      hire_rate_hour: sheetKind === 'COMPANY_MACHINE' ? rateVal : null,
      hire_rate_day: sheetKind === 'HIRE_VEHICLE' ? rateVal : null,
      hire_amount: round2(toNumOrNull(row[colMap.hireAmount])),
      fuel_rate: round2(toNumOrNull(row[colMap.fuelRate])),
      fuel_cost: round2(toNumOrNull(row[colMap.fuelCost])),
      total_amount: round2(toNumOrNull(row[colMap.totalAmount])),
      oil_15w40_l: round2(toNumOrNull(row[colMap.oil15w40])) || 0,
      oil_ds40_l: round2(toNumOrNull(row[colMap.oilDs40])) || 0,
      oil_hydraulic_l: round2(toNumOrNull(row[colMap.oilHydraulic])) || 0,
      oil_gear_l: round2(toNumOrNull(row[colMap.oilGear])) || 0,
      adblue_l: round2(toNumOrNull(row[colMap.adblue])) || 0,
      oil_diff_l: round2(toNumOrNull(row[colMap.oilDiff])) || 0,
      grease_kg: round2(toNumOrNull(row[colMap.grease])) || 0,
      go_to_sheet_label: toStrOrNull(row[colMap.goToSheet]),
      is_stray_template: isTemplate,
    });
  }

  return { summaries, sheetKind, yearMonth, totalsRow };
}

function parseDailyBlocksFromRows(rows, fallbackSheetKind = null, sheetName = '') {
  const blocks = [];

  for (let r = 0; r < rows.length; r++) {
    const row = rows[r] || [];
    const c0 = toStrOrNull(row[0]);
    const c1 = toStrOrNull(row[1]);
    if (!c0 || !/^Ref\.?$/i.test(c0) || !c1 || !/^Date$/i.test(c1)) continue;

    let vehicleLabel = null;
    let blockMonth = null;
    let projectLabel = null;
    let ownerLabel = null;
    let blockTitle = null;

    for (let k = r - 1; k >= Math.max(0, r - 10); k--) {
      const mRow = rows[k] || [];
      const firstCell = toStrOrNull(mRow[0]);
      const secondCell = toStrOrNull(mRow[1]);
      if (k < r - 1 && ((firstCell && (/^Totals?$/i.test(firstCell) || /^Ref\.?$/i.test(firstCell))) || (secondCell && /^Totals?$/i.test(secondCell)))) {
        break;
      }
      if (!vehicleLabel && firstCell && /^Veh?ical ID|^Vehicle ID/i.test(firstCell)) {
        for (let c = 2; c < mRow.length; c++) {
          const val = toStrOrNull(mRow[c]);
          if (val) {
            vehicleLabel = val;
            break;
          }
        }
      }
      if (!blockMonth && firstCell && /^Month\s*:/i.test(firstCell)) {
        for (let c = 1; c < mRow.length; c++) {
          const ym = parseMonthString(mRow[c]);
          if (ym) {
            blockMonth = ym;
            break;
          }
        }
      }
      if (!ownerLabel && firstCell && /^Owner\s*:/i.test(firstCell)) {
        ownerLabel = firstCell.replace(/^Owner\s*:\s*/i, '').trim();
      }
      if (!projectLabel && firstCell && /Central Expressway|Project/i.test(firstCell)) {
        projectLabel = firstCell;
      }
      const titleCandidate = rowTextJoin(mRow);
      if (!blockTitle && /Monthly Payment Certificate/i.test(titleCandidate)) {
        blockTitle = titleCandidate;
      }
    }

    if (!vehicleLabel && sheetName && !/^(Comsuption|Consumption|Machine List|Vehicle List|E & C)/i.test(sheetName)) {
      vehicleLabel = TEMPLATE_SLOT_RE.test(`A${sheetName}`) && /^\d+$/.test(sheetName)
        ? `A${sheetName}`
        : sheetName;
    }

    const blockEntries = [];
    let blockSheetTotals = null;
    let endRowIdx = r;

    for (let dr = r + 1; dr < rows.length; dr++) {
      endRowIdx = dr;
      const dRow = rows[dr] || [];
      const col0 = toStrOrNull(dRow[0]);
      const col1 = toStrOrNull(dRow[1]);
      const col2 = toStrOrNull(dRow[2]);

      if ((col1 && /^Totals?$/i.test(col1)) || (col0 && /^Totals?$/i.test(col0))) {
        blockSheetTotals = {
          worked_units: round2(toNumOrNull(dRow[4])),
          clock_hours: round2(toNumOrNull(dRow[7])),
          fuel_litres: round2(toNumOrNull(dRow[9])),
          oil_15w40_l: round2(toNumOrNull(dRow[10])) || 0,
          oil_ds40_l: round2(toNumOrNull(dRow[11])) || 0,
          oil_hydraulic_l: round2(toNumOrNull(dRow[12])) || 0,
          oil_gear_l: round2(toNumOrNull(dRow[13])) || 0,
          adblue_l: round2(toNumOrNull(dRow[14])) || 0,
          oil_diff_l: round2(toNumOrNull(dRow[15])) || 0,
          grease_kg: round2(toNumOrNull(dRow[16])) || 0,
          working_days: toNumOrNull(dRow[18]),
        };
        break;
      }
      if (col0 && /^Ref\.?$/i.test(col0)) {
        endRowIdx = dr - 1;
        break;
      }

      const entryDate = parseDateCell(dRow[1], blockMonth);
      const refNo = toIntOrNull(dRow[0]);
      if (!entryDate && refNo === null) {
        if (col0 === null && col1 === null && col2 === null) continue;
        continue;
      }
      if (!entryDate) continue;

      const startMeter = round2(toNumOrNull(dRow[2]));
      const endMeter = round2(toNumOrNull(dRow[3]));
      let workedUnits = round2(toNumOrNull(dRow[4]));
      if (workedUnits === null && startMeter !== null && endMeter !== null) {
        workedUnits = round2(endMeter - startMeter);
      }

      const startTimeRaw = toStrOrNull(dRow[5]);
      const endTimeRaw = toStrOrNull(dRow[6]);
      let clockHours = round2(toNumOrNull(dRow[7]));
      if (clockHours === null) {
        const stNum = toNumOrNull(startTimeRaw);
        const etNum = toNumOrNull(endTimeRaw);
        if (stNum !== null && etNum !== null) {
          clockHours = round2(etNum - stNum);
        }
      }
      const normalizedClockHours = computeNormalizedClockHours(startTimeRaw, endTimeRaw, clockHours);

      const fuelIssueMeter = round2(toNumOrNull(dRow[8]));
      const fuelLitres = round2(toNumOrNull(dRow[9])) || 0;
      const oil15w40 = round2(toNumOrNull(dRow[10])) || 0;
      const oilDs40 = round2(toNumOrNull(dRow[11])) || 0;
      const oilHydraulic = round2(toNumOrNull(dRow[12])) || 0;
      const oilGear = round2(toNumOrNull(dRow[13])) || 0;
      const adblue = round2(toNumOrNull(dRow[14])) || 0;
      const oilDiff = round2(toNumOrNull(dRow[15])) || 0;
      const grease = round2(toNumOrNull(dRow[16])) || 0;
      const rChartNo = toStrOrNull(dRow[17]);
      const remarks = toStrOrNull(dRow[19]);

      const hasWorkActivity =
        startMeter !== null ||
        endMeter !== null ||
        (workedUnits !== null && workedUnits !== 0) ||
        startTimeRaw !== null ||
        endTimeRaw !== null ||
        (clockHours !== null && clockHours !== 0) ||
        fuelLitres > 0;

      const hasActivity =
        hasWorkActivity ||
        fuelIssueMeter !== null ||
        oil15w40 > 0 ||
        oilDs40 > 0 ||
        oilHydraulic > 0 ||
        oilGear > 0 ||
        adblue > 0 ||
        oilDiff > 0 ||
        grease > 0 ||
        rChartNo !== null ||
        remarks !== null ||
        Boolean(toStrOrNull(dRow[18]));

      const runStatus = normRunStatus(dRow[18], hasWorkActivity);

      blockEntries.push({
        ref_no: refNo,
        entry_date: entryDate,
        start_meter: startMeter,
        end_meter: endMeter,
        worked_units: workedUnits,
        start_time_raw: startTimeRaw,
        end_time_raw: endTimeRaw,
        clock_hours: clockHours,
        normalized_clock_hours: normalizedClockHours,
        fuel_issue_meter: fuelIssueMeter,
        fuel_litres: fuelLitres,
        oil_15w40_l: oil15w40,
        oil_ds40_l: oilDs40,
        oil_hydraulic_l: oilHydraulic,
        oil_gear_l: oilGear,
        adblue_l: adblue,
        oil_diff_l: oilDiff,
        grease_kg: grease,
        r_chart_no: rChartNo,
        run_status: runStatus,
        remarks,
        service_meter_hint: extractServiceMeterHint(remarks),
        has_activity: hasActivity,
      });
    }

    const activeEntries = blockEntries.filter((e) => e.has_activity);
    const isTemplate = TEMPLATE_SLOT_RE.test(vehicleLabel || '');
    if (isTemplate && activeEntries.length === 0) {
      r = endRowIdx;
      continue;
    }

    blocks.push({
      raw_vehicle_label: vehicleLabel || 'UNKNOWN',
      canon_label: canonLabel(vehicleLabel || 'UNKNOWN'),
      year_month: blockMonth,
      owner_label: ownerLabel,
      project_label: projectLabel,
      sheet_name: sheetName || null,
      is_stray_template: isTemplate && activeEntries.length > 0,
      sheet_totals: blockSheetTotals,
      entries: activeEntries,
      total_rows: blockEntries.length,
    });

    r = endRowIdx;
  }

  return blocks;
}

/**
 * Parse a Running Chart upload (.xlsx Buffer or .csv UTF-8 Buffer/string) into a normalized
 * structure covering standard rates, roster metadata, monthly summaries, and daily chart blocks.
 */
async function parseRunningChartFile({ buffer, filename = 'running_chart.xlsx', sheetKindHint = null }) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '', 'utf8');
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const lowerName = String(filename || '').toLowerCase();

  let grids = [];
  if (lowerName.endsWith('.csv')) {
    grids.push({ name: 'CSV', rows: parseCsvText(buf.toString('utf8')) });
  } else {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    grids = wb.worksheets.map((ws) => ({ name: ws.name, rows: worksheetToGrid(ws) }));
  }

  let standardRates = [];
  const roster = new Map();
  let monthlySummaries = [];
  let summarySheetTotals = null;
  let detectedSheetKind = sheetKindHint || null;
  let detectedYearMonth = null;
  const dailyBlocks = [];

  for (const sheet of grids) {
    if (!sheet.rows || sheet.rows.length === 0) continue;

    const ratesFound = parseStandardRatesFromRows(sheet.rows);
    if (ratesFound.length > standardRates.length) {
      standardRates = ratesFound;
    }

    const rosterParsed = parseRosterFromRows(sheet.rows);
    for (const [k, v] of rosterParsed.roster.entries()) {
      roster.set(k, v);
    }
    if (!detectedSheetKind && rosterParsed.sheetKind) detectedSheetKind = rosterParsed.sheetKind;
    if (!detectedYearMonth && rosterParsed.yearMonth) detectedYearMonth = rosterParsed.yearMonth;

    const summaryParsed = parseMonthlySummaryFromRows(sheet.rows, sheet.name);
    if (summaryParsed) {
      monthlySummaries = monthlySummaries.concat(summaryParsed.summaries);
      if (summaryParsed.totalsRow) summarySheetTotals = summaryParsed.totalsRow;
      if (!detectedSheetKind && summaryParsed.sheetKind) detectedSheetKind = summaryParsed.sheetKind;
      if (!detectedYearMonth && summaryParsed.yearMonth) detectedYearMonth = summaryParsed.yearMonth;
    }

    const blocks = parseDailyBlocksFromRows(sheet.rows, detectedSheetKind, sheet.name);
    for (const b of blocks) {
      if (!detectedYearMonth && b.year_month) detectedYearMonth = b.year_month;
      dailyBlocks.push(b);
    }
  }

  const finalSheetKind = detectedSheetKind || 'COMPANY_MACHINE';
  const unitType = finalSheetKind === 'HIRE_VEHICLE' ? 'KM' : 'HOURS';
  const defaultOwnership = finalSheetKind === 'HIRE_VEHICLE' ? 'HIRE' : 'COMPANY';

  const summaryByCanon = new Map();
  for (const s of monthlySummaries) {
    summaryByCanon.set(s.canon_label, s);
  }

  for (const b of dailyBlocks) {
    const rMeta = roster.get(b.canon_label) || null;
    const sMeta = summaryByCanon.get(b.canon_label) || null;
    b.unit_type = unitType;
    b.sheet_kind = finalSheetKind;
    b.sheet_vehicle_type = (sMeta && sMeta.sheet_vehicle_type) || (rMeta && rMeta.sheet_vehicle_type) || null;
    b.fuel_rate = (sMeta && sMeta.fuel_rate) || (rMeta && rMeta.fuel_rate) || 382;
    b.driver_name = (rMeta && rMeta.driver_name) || null;
    b.ownership_tag = defaultOwnership;
    for (const entry of b.entries) {
      entry.unit_type = unitType;
      entry.sheet_vehicle_type = b.sheet_vehicle_type;
      entry.fuel_rate = b.fuel_rate;
      entry.ownership_tag = b.ownership_tag;
      entry.year_month = b.year_month || detectedYearMonth;
    }
    if (!sMeta && b.entries.length > 0) {
      summaryByCanon.set(b.canon_label, {
        sr_no: rMeta ? rMeta.sr_no : null,
        raw_vehicle_label: b.raw_vehicle_label,
        canon_label: b.canon_label,
        sheet_vehicle_type: b.sheet_vehicle_type,
        sheet_kind: finalSheetKind,
        working_days: b.sheet_totals ? b.sheet_totals.working_days : b.entries.filter((e) => e.run_status === 'RUNNING').length,
        sheet_worked_units: b.sheet_totals ? b.sheet_totals.worked_units : null,
        sheet_clock_hours: b.sheet_totals ? b.sheet_totals.clock_hours : null,
        sheet_fuel_litres: b.sheet_totals ? b.sheet_totals.fuel_litres : null,
        sheet_consumption: null,
        hire_rate_hour: rMeta ? rMeta.hire_rate_hour : null,
        hire_rate_day: rMeta ? rMeta.hire_rate_day : null,
        hire_amount: null,
        fuel_rate: b.fuel_rate,
        fuel_cost: null,
        total_amount: null,
        oil_15w40_l: b.sheet_totals ? b.sheet_totals.oil_15w40_l : 0,
        oil_ds40_l: b.sheet_totals ? b.sheet_totals.oil_ds40_l : 0,
        oil_hydraulic_l: b.sheet_totals ? b.sheet_totals.oil_hydraulic_l : 0,
        oil_gear_l: b.sheet_totals ? b.sheet_totals.oil_gear_l : 0,
        adblue_l: b.sheet_totals ? b.sheet_totals.adblue_l : 0,
        oil_diff_l: b.sheet_totals ? b.sheet_totals.oil_diff_l : 0,
        grease_kg: b.sheet_totals ? b.sheet_totals.grease_kg : 0,
        driver_name: b.driver_name,
        is_stray_template: b.is_stray_template,
      });
    } else if (sMeta && !sMeta.driver_name && rMeta && rMeta.driver_name) {
      sMeta.driver_name = rMeta.driver_name;
    }
  }

  return {
    filename,
    file_sha256: sha256,
    year_month: detectedYearMonth,
    sheet_kind: finalSheetKind,
    unit_type: unitType,
    standard_rates: standardRates,
    roster: Array.from(roster.values()),
    monthly_summaries: Array.from(summaryByCanon.values()),
    summary_sheet_totals: summarySheetTotals,
    blocks: dailyBlocks,
  };
}

module.exports = {
  round2,
  round4,
  canonLabel,
  parseCsvText,
  parseHhMmToMinutes,
  computeNormalizedClockHours,
  extractServiceMeterHint,
  parseRunningChartFile,
};
