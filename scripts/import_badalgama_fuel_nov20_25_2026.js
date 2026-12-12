'use strict';

/**
 * Idempotent Chronological Importer: Badalgama Site Missed Fuel Issues (Nov 19–25, 2026)
 *
 * Behavior (per approved plan):
 *   1. 2026-11-19 (23 rows = 1,194.24 L): Already recorded on Badalgama Tank (TANK-1).
 *      NEVER re-inserted and NEVER re-deducted. Only backfills missing driver_name
 *      (replacing 'Chamila Welarathne') and 3 missing meter readings (LO-9810: 168354,
 *      325-5120: 9229, LO-4822: 173686) on those existing rows.
 *   2. Registers LT-46 (Light Plant, HOURS, Badalgama Plant project_id=14) if not present.
 *   3. Processes all 87 missing rows (2026-11-20 through 2026-11-25, total 4,033.12 L)
 *      one by one in strict chronological order:
 *        - 86 vehicle fuel issues (3,233.12 L) through canonical transportRequests +
 *          fuelIssue.recordIssue (prices at Nov 2026 Auto Diesel tariff Rs 397/L,
 *          records meters/faulty flags, deducts Badalgama Tank TANK-1 stock, posts
 *          financial ledger events and monthly costing/timeline sync).
 *        - 1 bulk Tank-to-Tank Transfer (row 93: 23/11/2026 Wadabada CEB, 800 L, Pathum)
 *          from Badalgama Tank (id='1') to CEP-03 Wadakada Tank (id='14') via
 *          tankTransfers (create -> dispatch -> receive), deducting 800 L from TANK-1
 *          and crediting 800 L to TANK-14 with zero double-billed vehicle cost.
 *   4. Stamps [BDG-NOV20-25-BACKFILL row=N] so re-running is 100% idempotent.
 *
 * Usage:
 *   node scripts/import_badalgama_fuel_nov20_25_2026.js [--dry-run]
 */

const path = require('path');
const db = require(path.join(__dirname, '..', 'src', 'db'));
const identity = require(path.join(__dirname, '..', 'src', 'lib', 'fleet_identity'));
const fuelIssue = require(path.join(__dirname, '..', 'src', 'lib', 'fuel', 'issue'));
const fuelStock = require(path.join(__dirname, '..', 'src', 'lib', 'fuel', 'stock'));
const transportRequests = require(path.join(__dirname, '..', 'src', 'lib', 'fuel', 'transport_requests'));
const tankTransfers = require(path.join(__dirname, '..', 'src', 'lib', 'fuel', 'tank_transfers'));

const DRY_RUN = process.argv.includes('--dry-run');
const BADALGAMA_TANK_ID = '1';
const BADALGAMA_PROJECT_ID = 14;
const WADAKADA_DEST_TANK_ID = '14'; // Active CEP-03 Wadakada Tank (TANK-14, project_id=40)
const RUNNING_CHART_NO = 'BDG-LOG-2026-11';
const ADMIN_ACTOR = { id: 1, username: 'admin', roles: ['admin'], project_id: null };

// All 110 rows from uploaded refer_this_documents_and_give_me_in_date_wise_tab_1.xlsx (verbatim)
const RAW_ROWS = [
  // --- 19/11/2026 (23 rows = 1,194.24 L — already in DB; metadata-only backfill) ---
  { row: 1,  date: '2026-11-19', vehicle: 'LN-8277',  litres: 150,   meter: '77777.1',           driver: 'Nalin' },
  { row: 2,  date: '2026-11-19', vehicle: '48-4849',  litres: 60,    meter: '50490',             driver: 'P.S. Nuwan' },
  { row: 3,  date: '2026-11-19', vehicle: 'LO-9810',  litres: 78.24, meter: '168354',            driver: 'Samantha' },
  { row: 4,  date: '2026-11-19', vehicle: 'HEX-47',   litres: 50,    meter: '19.5',              driver: 'Nishantha' },
  { row: 5,  date: '2026-11-19', vehicle: 'VR-10',    litres: 20,    meter: '4308.9',            driver: 'Lahiru' },
  { row: 6,  date: '2026-11-19', vehicle: 'PH-3945',  litres: 25,    meter: '-',                 driver: 'Lakshman' },
  { row: 7,  date: '2026-11-19', vehicle: 'LK-5041',  litres: 204,   meter: '32536',             driver: 'Nuwan' },
  { row: 8,  date: '2026-11-19', vehicle: 'LY-1614',  litres: 60,    meter: '111300',            driver: 'Sanath' },
  { row: 9,  date: '2026-11-19', vehicle: 'Hex-01',   litres: 60,    meter: '',                  driver: 'Herath' },
  { row: 10, date: '2026-11-19', vehicle: 'LO-5983',  litres: 30,    meter: '141828',            driver: 'Thilina' },
  { row: 11, date: '2026-11-19', vehicle: 'LO-7855',  litres: 40,    meter: '307939',            driver: 'Nuwan' },
  { row: 12, date: '2026-11-19', vehicle: '325-5120', litres: 20,    meter: '9229',              driver: 'Pushpa' },
  { row: 13, date: '2026-11-19', vehicle: '51-7158',  litres: 15,    meter: '425094',            driver: 'Wayan' },
  { row: 14, date: '2026-11-19', vehicle: 'HEX-48',   litres: 25,    meter: '16.41',             driver: 'Nishantha' },
  { row: 15, date: '2026-11-19', vehicle: 'LD-05',    litres: 50,    meter: '660',               driver: 'Sadaru' },
  { row: 16, date: '2026-11-19', vehicle: 'LO-7182',  litres: 30,    meter: '97167',             driver: 'Suresh' },
  { row: 17, date: '2026-11-19', vehicle: 'LO-5983',  litres: 30,    meter: '141935',            driver: 'Thilina' },
  { row: 18, date: '2026-11-19', vehicle: 'HEX-18',   litres: 10,    meter: '1524.5',            driver: 'Kasun' },
  { row: 19, date: '2026-11-19', vehicle: 'LP-1709',  litres: 30,    meter: '110150',            driver: 'Amila' },
  { row: 20, date: '2026-11-19', vehicle: 'LO-5984',  litres: 30,    meter: '138480',            driver: 'Wickrama' },
  { row: 21, date: '2026-11-19', vehicle: 'LO-4822',  litres: 30,    meter: '173686',            driver: 'Diyas' },
  { row: 22, date: '2026-11-19', vehicle: 'FL-02',    litres: 17,    meter: '-',                 driver: 'Niroshan (unclear)' },
  { row: 23, date: '2026-11-19', vehicle: 'LL-1782',  litres: 130,   meter: '0',                 driver: 'Lakmal' },

  // --- 20/11/2026 (26 rows = 998.69 L) ---
  { row: 24, date: '2026-11-20', vehicle: '48-4849',  litres: 60,    meter: '50803',             driver: 'P.S. Nuwan' },
  { row: 25, date: '2026-11-20', vehicle: 'DAH-2491', litres: 5,     meter: '206812',            driver: 'Janaka' },
  { row: 26, date: '2026-11-20', vehicle: 'SRS-03',   litres: 40,    meter: '1594',              driver: 'Ranil' },
  { row: 27, date: '2026-11-20', vehicle: 'DAI-9758', litres: 30.9,  meter: '6787',              driver: 'Wayan' },
  { row: 28, date: '2026-11-20', vehicle: 'ZA-6255',  litres: 25,    meter: '0',                 driver: 'Wasantha' },
  { row: 29, date: '2026-11-20', vehicle: '28-4314',  litres: 15,    meter: '12364',             driver: 'Wickrama' },
  { row: 30, date: '2026-11-20', vehicle: 'SL-03',    litres: 5,     meter: '8595',              driver: 'Roshan' },
  { row: 31, date: '2026-11-20', vehicle: 'RA-3051',  litres: 5,     meter: '-',                 driver: 'Dilan' },
  { row: 32, date: '2026-11-20', vehicle: 'LN-8277',  litres: 60,    meter: '478144',            driver: 'Nalin' },
  { row: 33, date: '2026-11-20', vehicle: 'SL-03',    litres: 10,    meter: '8596',              driver: 'Roshan' },
  { row: 34, date: '2026-11-20', vehicle: 'LP-1709',  litres: 30,    meter: '110271',            driver: 'Amila' },
  { row: 35, date: '2026-11-20', vehicle: 'LO-7182',  litres: 30,    meter: '97269',             driver: 'Suresh' },
  { row: 36, date: '2026-11-20', vehicle: 'PH-3945',  litres: 20,    meter: '-',                 driver: 'Lakshman' },
  { row: 37, date: '2026-11-20', vehicle: 'HEX-47',   litres: 50,    meter: '24.5',              driver: 'Kosala' },
  { row: 38, date: '2026-11-20', vehicle: 'LT-46',    litres: 5,     meter: '-',                 driver: 'Ruwan' },
  { row: 39, date: '2026-11-20', vehicle: 'LY-4524',  litres: 150,   meter: '897352',            driver: 'Kumara' },
  { row: 40, date: '2026-11-20', vehicle: 'LP-1569',  litres: 20,    meter: '85714',             driver: 'Sunanda' },
  { row: 41, date: '2026-11-20', vehicle: 'HEX-18',   litres: 10,    meter: '1525',              driver: 'Kasun' },
  { row: 42, date: '2026-11-20', vehicle: 'LO-5983',  litres: 30,    meter: '142035',            driver: 'Thilina' },
  { row: 43, date: '2026-11-20', vehicle: '51-7158',  litres: 32.79, meter: '425101',            driver: 'Janaka' },
  { row: 44, date: '2026-11-20', vehicle: 'LO-7182',  litres: 30,    meter: '97365',             driver: 'Suresh' },
  { row: 45, date: '2026-11-20', vehicle: 'LN-8277',  litres: 40,    meter: '478258',            driver: 'Nalin' },
  { row: 46, date: '2026-11-20', vehicle: 'LY-1614',  litres: 40,    meter: '11400',             driver: 'Chathura' },
  { row: 47, date: '2026-11-20', vehicle: 'LP-1709',  litres: 30,    meter: '110372',            driver: 'Amila' },
  { row: 48, date: '2026-11-20', vehicle: 'LK-5041',  litres: 195,   meter: 'NOT WORK',          driver: 'Nuwan' },
  { row: 49, date: '2026-11-20', vehicle: 'LO-4822',  litres: 30,    meter: '173880',            driver: 'Dias' },

  // --- 21/11/2026 (32 rows = 1,149.68 L) ---
  { row: 50, date: '2026-11-21', vehicle: '48-4849',  litres: 60.02, meter: '51019',             driver: 'Nuwan' },
  { row: 51, date: '2026-11-21', vehicle: 'PH-3945',  litres: 25,    meter: '-',                 driver: 'Lakshman' },
  { row: 52, date: '2026-11-21', vehicle: 'LP-1569',  litres: 10,    meter: '85736',             driver: 'Sunanda' },
  { row: 53, date: '2026-11-21', vehicle: 'LN-8278',  litres: 50,    meter: '957403',            driver: 'Shantha' },
  { row: 54, date: '2026-11-21', vehicle: 'ZA-6255',  litres: 20,    meter: '-',                 driver: 'Wasantha' },
  { row: 55, date: '2026-11-21', vehicle: 'LO-9810',  litres: 33,    meter: '168536',            driver: 'Samantha' },
  { row: 56, date: '2026-11-21', vehicle: 'LP-1709',  litres: 30,    meter: '110497',            driver: 'Amila (අමිල)' },
  { row: 57, date: '2026-11-21', vehicle: 'LO-5984',  litres: 30,    meter: '138650',            driver: 'Wickrama (වික්‍රම)' },
  { row: 58, date: '2026-11-21', vehicle: '51-7158',  litres: 7.02,  meter: '425160',            driver: 'Janaka' },
  { row: 59, date: '2026-11-21', vehicle: 'LO-7182',  litres: 30,    meter: '97470',             driver: 'Suresh' },
  { row: 60, date: '2026-11-21', vehicle: 'HU-5097',  litres: 20.43, meter: '540270',            driver: 'Amesh' },
  { row: 61, date: '2026-11-21', vehicle: 'LJ-5203',  litres: 30,    meter: '14414',             driver: 'Pradeep' },
  { row: 62, date: '2026-11-21', vehicle: 'PH-6742',  litres: 15,    meter: '303880',            driver: 'Sanatha' },
  { row: 63, date: '2026-11-21', vehicle: 'LM-5719',  litres: 30,    meter: '-',                 driver: 'Ranasingha' },
  { row: 64, date: '2026-11-21', vehicle: '48-4849',  litres: 80,    meter: '51220',             driver: 'Nuwan' },
  { row: 65, date: '2026-11-21', vehicle: '51-7158',  litres: 4.34,  meter: '425209',            driver: 'Sajun (unclear)' },
  { row: 66, date: '2026-11-21', vehicle: 'LP-1709',  litres: 30,    meter: '110596',            driver: 'Amila' },
  { row: 67, date: '2026-11-21', vehicle: 'LD-05',    litres: 50,    meter: '670 h',             driver: 'Sadaru' },
  { row: 68, date: '2026-11-21', vehicle: 'LO-5983',  litres: 30,    meter: '142227',            driver: 'Thilina' },
  { row: 69, date: '2026-11-21', vehicle: 'LO-7182',  litres: 30,    meter: '97572',             driver: 'Suresh' },
  { row: 70, date: '2026-11-21', vehicle: 'DAI-9758', litres: 19.2,  meter: '6987',              driver: 'Wayan' },
  { row: 71, date: '2026-11-21', vehicle: 'LY-4524',  litres: 250,   meter: '897564',            driver: 'Kumara' },
  { row: 72, date: '2026-11-21', vehicle: 'LO-4822',  litres: 30,    meter: '174015',            driver: 'Dias' },
  { row: 73, date: '2026-11-21', vehicle: 'LM-7948',  litres: 30,    meter: 'NOT WORK',          driver: 'Sameera' },
  { row: 74, date: '2026-11-21', vehicle: 'LO-7182',  litres: 30,    meter: '97673',             driver: 'Suresh' },
  { row: 75, date: '2026-11-21', vehicle: 'LP-1709',  litres: 30,    meter: '110719',            driver: 'Amila' },
  { row: 76, date: '2026-11-21', vehicle: 'SL-03',    litres: 10,    meter: '8600.8',            driver: 'Kasun' },
  { row: 77, date: '2026-11-21', vehicle: 'DAI-9758', litres: 15.67, meter: '7144',              driver: 'Wayan' },
  { row: 78, date: '2026-11-21', vehicle: 'LO-7182',  litres: 30,    meter: '97723',             driver: 'Suresh' },
  { row: 79, date: '2026-11-21', vehicle: 'LP-1709',  litres: 30,    meter: '110821',            driver: 'Amila' },
  { row: 80, date: '2026-11-21', vehicle: 'LO-4822',  litres: 30,    meter: '174101',            driver: 'Dias' },
  { row: 81, date: '2026-11-21', vehicle: 'LM-7948',  litres: 30,    meter: 'NOT WORK',          driver: 'Sameera' },

  // --- 23/11/2026 (12 rows = 1,081.02 L: 11 vehicle issues 281.02 L + 1 bulk transfer 800 L) ---
  { row: 82, date: '2026-11-23', vehicle: 'LO-9810',      litres: 40,    meter: '168752',        driver: 'Samantha' },
  { row: 83, date: '2026-11-23', vehicle: '51-7158',      litres: 9.52,  meter: '425327',        driver: 'Janaka' },
  { row: 84, date: '2026-11-23', vehicle: 'MG-06',        litres: 40,    meter: '5517.8',        driver: 'Kelum (unclear)' },
  { row: 85, date: '2026-11-23', vehicle: 'DAI-9758',     litres: 15.8,  meter: '7292',          driver: 'Wayan' },
  { row: 86, date: '2026-11-23', vehicle: 'SL-03',        litres: 10.7,  meter: '8602',          driver: 'Roshan' },
  { row: 87, date: '2026-11-23', vehicle: 'LO-7182',      litres: 30,    meter: '97872',         driver: 'Suresh' },
  { row: 88, date: '2026-11-23', vehicle: 'LO-4822',      litres: 30,    meter: '174271',        driver: 'Diyas' },
  { row: 89, date: '2026-11-23', vehicle: 'ZA-6255',      litres: 10,    meter: '-',             driver: 'Wasantha' },
  { row: 90, date: '2026-11-23', vehicle: 'ZA-6395',      litres: 35,    meter: '-',             driver: 'Wasantha' },
  { row: 91, date: '2026-11-23', vehicle: 'LO-7182',      litres: 30,    meter: '97971',         driver: 'Suresh' },
  { row: 92, date: '2026-11-23', vehicle: 'LO-4822',      litres: 30,    meter: '174371',        driver: 'Diyas' },
  { row: 93, date: '2026-11-23', vehicle: 'Wadabada CEB', litres: 800,   meter: '-',             driver: 'Pathum', isTankTransfer: true },

  // --- 24/11/2026 (7 rows = 545.00 L) ---
  { row: 94,  date: '2026-11-24', vehicle: 'LY-4524', litres: 250, meter: '897910',              driver: 'Kumara' },
  { row: 95,  date: '2026-11-24', vehicle: '48-4849', litres: 80,  meter: '51560 (or 51500)',    driver: 'P.S. Nuwan' },
  { row: 96,  date: '2026-11-24', vehicle: 'LD-05',   litres: 50,  meter: '680',                 driver: 'Sadaru' },
  { row: 97,  date: '2026-11-24', vehicle: 'LK-5041', litres: 75,  meter: '0',                   driver: 'Sangeeth' },
  { row: 98,  date: '2026-11-24', vehicle: 'LO-5983', litres: 30,  meter: '142720',              driver: 'Thilina' },
  { row: 99,  date: '2026-11-24', vehicle: 'LO-4822', litres: 30,  meter: '174471 (or 174421)',  driver: 'Diyas' },
  { row: 100, date: '2026-11-24', vehicle: 'LO-7182', litres: 30,  meter: '98071',               driver: 'Suresh' },

  // --- 25/11/2026 (10 rows = 258.73 L) ---
  { row: 101, date: '2026-11-25', vehicle: '48-4849',  litres: 20,    meter: '51627',            driver: 'P.S. Nuwan' },
  { row: 102, date: '2026-11-25', vehicle: 'DAI-9758', litres: 23.5,  meter: '7525',             driver: 'Wayan' },
  { row: 103, date: '2026-11-25', vehicle: 'PH-3945',  litres: 25,    meter: '-',                driver: 'Lakshman' },
  { row: 104, date: '2026-11-25', vehicle: 'LO-9810',  litres: 30.13, meter: '168917',           driver: 'Samantha' },
  { row: 105, date: '2026-11-25', vehicle: 'ZA-6255',  litres: 20,    meter: '-',                driver: 'Wasantha' },
  { row: 106, date: '2026-11-25', vehicle: 'LO-7855',  litres: 40,    meter: '308418',           driver: 'Nuwan' },
  { row: 107, date: '2026-11-25', vehicle: 'HU-5097',  litres: 14.32, meter: '540347',           driver: 'Chathuranga' },
  { row: 108, date: '2026-11-25', vehicle: '51-7158',  litres: 25.78, meter: '425531',           driver: 'Janaka' },
  { row: 109, date: '2026-11-25', vehicle: 'LO-5983',  litres: 30,    meter: '142821',           driver: 'Thilina' },
  { row: 110, date: '2026-11-25', vehicle: 'LO-7182',  litres: 30,    meter: '98172',            driver: 'Suresh' },
];

// Approved Nov 19 missing meter backfills (only where existing DB row has NULL meter_reading)
const NOV19_METER_BACKFILL = new Map([
  ['LO-9810', 168354],
  ['325-5120', 9229],
  ['LO-4822', 173686],
]);

// 7 Excel rows (24/11 & 25/11) that were already entered directly on live production VPS on 2026-11-25 16:11-16:18.
// Checked dynamically by issue_no so this script skips them without double-deducting on VPS or VPS clones.
const PRE_EXISTING_VPS_ROWS = new Map([
  [96,  { issueNo: 'FI-2026-428671', note: 'Already entered on VPS (2026-11-25 16:18, LD-05, 50 L, meter 680)' }],
  [97,  { issueNo: 'FI-2026-584448', note: 'Already entered on VPS (2026-11-25 16:18, BM-05, 70 L in VPS vs 75 L in Excel — 5 L diff flagged)' }],
  [98,  { issueNo: 'FI-2026-749470', note: 'Already entered on VPS (2026-11-25 16:18, meter 142720 THILINA — entered under DT-49 instead of DT-47/LO-5983)' }],
  [99,  { issueNo: 'FI-2026-724894', note: 'Already entered on VPS (2026-11-25 16:18, DT-42, 30 L, meter 174421)' }],
  [100, { issueNo: 'FI-2026-376370', note: 'Already entered on VPS (2026-11-25 16:17, DT-55, 30 L, meter 98071)' }],
  [101, { issueNo: 'FI-2026-656618', note: 'Already entered on VPS (2026-11-25 16:17, BM-01, 20 L, meter 51627)' }],
  [102, { issueNo: 'FI-2026-487796', note: 'Already entered on VPS (2026-11-25 16:11, DAI-9758, 23.5 L, meter 7525)' }],
]);

function cleanDriverName(raw) {
  const s = String(raw || '').trim();
  const cleaned = s.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  return {
    clean: cleaned || s || null,
    hadAnnotation: cleaned !== s,
    raw: s,
  };
}

function parseMeter(raw, vehicle) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s || s === '-' || s === '0' || /^not\s*work$/i.test(s)) {
    return {
      meterReading: null,
      meterFaulty: true,
      meterFaultReason: 'Meter faulty / blank on Badalgama log',
      extraNote: s ? `Raw meter: "${s}"` : 'Raw meter: blank',
    };
  }
  // Specific approved cleanups
  if (/^670\s*h$/i.test(s)) {
    return { meterReading: 670, meterFaulty: false, meterFaultReason: null, extraNote: 'Raw meter: "670 h"' };
  }
  if (/^51560\s*\(or\s*51500\)$/i.test(s)) {
    return { meterReading: 51560, meterFaulty: false, meterFaultReason: null, extraNote: 'Raw meter: "51560 (or 51500)"' };
  }
  if (/^174471\s*\(or\s*174421\)$/i.test(s)) {
    return { meterReading: 174471, meterFaulty: false, meterFaultReason: null, extraNote: 'Raw meter: "174471 (or 174421)"' };
  }
  const num = Number(s);
  if (!Number.isFinite(num) || num <= 0) {
    return {
      meterReading: null,
      meterFaulty: true,
      meterFaultReason: 'Meter unreadable on Badalgama log',
      extraNote: `Raw meter: "${s}"`,
    };
  }
  let extraNote = null;
  if (String(vehicle).toUpperCase() === 'MG-06' && num === 5517.8) {
    extraNote = 'Meter recorded as written (5517.8); prior 2026-10-08 DB reading was 5628.5';
  }
  return { meterReading: num, meterFaulty: false, meterFaultReason: null, extraNote };
}

function ensureLT46() {
  const existing = db.get("SELECT id, code, ec_code, type, category, meter_type, current_project_id FROM assets WHERE UPPER(code) = 'LT-46' OR code_norm = 'LT46'");
  if (existing) {
    console.log(`[STEP B] Asset LT-46 already exists (id=${existing.id}, code=${existing.code}).`);
    return existing;
  }
  if (DRY_RUN) {
    console.log('[DRY-RUN][STEP B] Would register new asset LT-46 (Light Plant, HOURS, project_id=14).');
    return { id: null, code: 'LT-46' };
  }
  const res = db.run(`
    INSERT INTO assets (
      code, code_norm, registration, ec_code, type, category, asset_class,
      meter_type, home_project_id, current_project_id, status, in_register,
      ownership, notes, created_at, updated_at
    ) VALUES (
      'LT-46', 'LT46', 'LT-46', 'LT-46', 'Light Plant', 'Light Plant', 'plant',
      'HOURS', ?, ?, 'active', 1,
      'OWNED', 'Registered during Badalgama Nov 2026 fuel log backfill', datetime('now'), datetime('now')
    )
  `, BADALGAMA_PROJECT_ID, BADALGAMA_PROJECT_ID);
  const created = db.get('SELECT id, code, ec_code, type, category, meter_type, current_project_id FROM assets WHERE id = ?', res.lastInsertRowid);
  console.log(`[STEP B] Registered new asset LT-46 (id=${created.id}, project_id=${created.current_project_id}, meter_type=${created.meter_type}).`);
  return created;
}

function backfillNov19Metadata() {
  const nov19Csv = RAW_ROWS.filter((r) => r.date === '2026-11-19');
  const existingRows = db.all(`
    SELECT id, asset_id, asset_code, vehicle_ref, litres, meter_reading, meter_type,
           driver_name, recipient_name, issue_date, notes
      FROM fuel_issues
     WHERE COALESCE(is_voided, 0) = 0
       AND COALESCE(voided, 0) = 0
       AND (source_tank_id = ? OR bulk_tank_id = ?)
       AND substr(issue_date, 1, 10) = '2026-11-19'
       AND UPPER(COALESCE(asset_code, '')) != 'SITE-WCP'
     ORDER BY issue_date ASC, rowid ASC
  `, BADALGAMA_TANK_ID, BADALGAMA_TANK_ID);

  const usedIds = new Set();
  let driversUpdated = 0;
  let metersUpdated = 0;
  let matched = 0;

  for (const r of nov19Csv) {
    const asset = identity.resolveAsset(r.vehicle);
    const targetAssetId = asset ? asset.id : null;
    const csvMeterNum = Number(r.meter);
    // Prefer exact asset_id + litres (+ exact meter match if duplicated on same day like LO-5983)
    let match = existingRows.find((e) =>
      !usedIds.has(e.id)
      && ((targetAssetId && e.asset_id === targetAssetId) || String(e.vehicle_ref || '').toUpperCase() === r.vehicle.toUpperCase())
      && Math.abs(Number(e.litres) - r.litres) < 0.01
      && Number.isFinite(csvMeterNum) && csvMeterNum > 0 && e.meter_reading != null && Math.abs(Number(e.meter_reading) - csvMeterNum) < 0.1
    );
    if (!match) {
      match = existingRows.find((e) =>
        !usedIds.has(e.id)
        && ((targetAssetId && e.asset_id === targetAssetId) || String(e.vehicle_ref || '').toUpperCase() === r.vehicle.toUpperCase())
        && Math.abs(Number(e.litres) - r.litres) < 0.01
      );
    }
    if (!match) {
      console.warn(`[STEP A][WARN] No existing 2026-11-19 row matched for row ${r.row} (${r.vehicle} ${r.litres}L)`);
      continue;
    }
    usedIds.add(match.id);
    matched++;

    const drv = cleanDriverName(r.driver);
    const shouldUpdateDriver = !match.driver_name || match.driver_name === 'Chamila Welarathne';
    const approvedMeter = NOV19_METER_BACKFILL.get(r.vehicle.toUpperCase());
    const shouldUpdateMeter = approvedMeter != null && (match.meter_reading == null || Number(match.meter_reading) <= 0);

    if (!shouldUpdateDriver && !shouldUpdateMeter) continue;

    const noteParts = [match.notes || ''];
    if (drv.hadAnnotation && !String(match.notes || '').includes(drv.raw)) {
      noteParts.push(`CSV driver: "${drv.raw}"`);
    }
    if (!String(match.notes || '').includes('[BDG-NOV19-META-SYNC]')) {
      noteParts.push('[BDG-NOV19-META-SYNC]');
    }
    const newNotes = noteParts.filter(Boolean).join(' | ');

    if (DRY_RUN) {
      console.log(`[DRY-RUN][STEP A] Would update 2026-11-19 id=${match.id} (${r.vehicle} ${r.litres}L): driver=${shouldUpdateDriver ? drv.clean : '(keep)'}, meter=${shouldUpdateMeter ? approvedMeter : '(keep)'}`);
      if (shouldUpdateDriver) driversUpdated++;
      if (shouldUpdateMeter) metersUpdated++;
      continue;
    }

    db.tx(() => {
      if (shouldUpdateDriver && shouldUpdateMeter) {
        db.run(
          'UPDATE fuel_issues SET driver_name = ?, recipient_name = ?, meter_reading = ?, notes = ? WHERE id = ?',
          drv.clean, drv.clean, approvedMeter, newNotes, match.id
        );
      } else if (shouldUpdateDriver) {
        db.run(
          'UPDATE fuel_issues SET driver_name = ?, recipient_name = ?, notes = ? WHERE id = ?',
          drv.clean, drv.clean, newNotes, match.id
        );
      } else if (shouldUpdateMeter) {
        db.run(
          'UPDATE fuel_issues SET meter_reading = ?, notes = ? WHERE id = ?',
          approvedMeter, newNotes, match.id
        );
      }

      if (shouldUpdateMeter && match.asset_id) {
        const hasFmr = db.get(
          "SELECT id FROM fuel_meter_readings WHERE asset_id = ? AND substr(reading_date,1,10) = '2026-11-19' AND ABS(meter_reading - ?) < 0.01 LIMIT 1",
          match.asset_id, approvedMeter
        );
        if (!hasFmr) {
          db.run(`
            INSERT INTO fuel_meter_readings (id, asset_id, asset_code, meter_reading, meter_type, reading_date, source, recorded_by)
            VALUES (?, ?, ?, ?, ?, ?, 'FUEL_ISSUE', 1)
          `, `mr-bdg19-${match.asset_id}-${approvedMeter}`, match.asset_id, match.asset_code, approvedMeter, match.meter_type || 'KM', match.issue_date);
        }
        db.run(
          'UPDATE assets SET current_hours = CASE WHEN current_hours IS NULL OR current_hours < ? THEN ? ELSE current_hours END WHERE id = ?',
          approvedMeter, approvedMeter, match.asset_id
        );
      }
    });

    if (shouldUpdateDriver) driversUpdated++;
    if (shouldUpdateMeter) metersUpdated++;
  }

  console.log(`[STEP A] 2026-11-19 existing rows matched=${matched}/23 (0 re-inserted, 0 L re-deducted) | driversUpdated=${driversUpdated} | metersBackfilled=${metersUpdated}`);
}

function getTankLitres(tankId) {
  const row = db.get('SELECT current_litres FROM fuel_tanks WHERE id = ?', String(tankId));
  return row ? Number(row.current_litres) : null;
}

function runImport() {
  const startT1 = getTankLitres(BADALGAMA_TANK_ID);
  const startT14 = getTankLitres(WADAKADA_DEST_TANK_ID);
  console.log('===================================================================');
  console.log(`Badalgama Fuel Backfill (Nov 19-25, 2026) | Mode: ${DRY_RUN ? 'DRY-RUN' : 'LIVE LOCAL DB'}`);
  console.log(`Opening Stock -> Badalgama Tank (TANK-1): ${startT1} L | CEP-03 Wadakada Tank (TANK-14): ${startT14} L`);
  console.log('===================================================================');

  // Step A: Metadata-only backfill on existing 2026-11-19 rows
  backfillNov19Metadata();

  // Step B: Ensure LT-46 exists in assets
  ensureLT46();

  // Step C: Process all 87 missing rows (2026-11-20 through 2026-11-25) chronologically
  //         + 2026-11-23 Ceypetco bulk delivery (+6,600 L) right before 2026-11-24
  const targetRows = RAW_ROWS.filter((r) => r.date >= '2026-11-20');
  const daySeq = {};
  let insertedIssues = 0;
  let insertedLitres = 0;
  let insertedTransfers = 0;
  let transferLitres = 0;
  let insertedDeliveries = 0;
  let deliveryLitres = 0;
  let skippedExisting = 0;
  let totalCostCents = 0;
  let runningRawBalance = startT1;
  let nov23DeliveryHandled = false;

  for (const r of targetRows) {
    if (!nov23DeliveryHandled && r.date >= '2026-11-24') {
      nov23DeliveryHandled = true;
      const nov23Tag = '[BDG-NOV23-REFILL-6600]';
      const existingDeliv = db.get(`
        SELECT id, delivery_date, litres, note
          FROM fuel_bulk_deliveries
         WHERE tank_id = ?
           AND status = 'DELIVERED'
           AND (note LIKE ? OR (delivery_date IN ('2026-11-23', '2026-11-24') AND ABS(litres - 6600) < 0.01))
         LIMIT 1
      `, BADALGAMA_TANK_ID, `%${nov23Tag}%`);

      if (existingDeliv) {
        console.log(`[SKIP][DELIVERY] 2026-11-23 +6,600 L -> already exists (${existingDeliv.id}, date=${existingDeliv.delivery_date}, litres=${existingDeliv.litres})`);
      } else {
        runningRawBalance = Math.round((runningRawBalance + 6600) * 1000) / 1000;
        if (DRY_RUN) {
          console.log(`[DRY-RUN][DELIVERY] 2026-11-23 | TANK-1 | +6,600 L Ceypetco | theoretical_T1=${runningRawBalance} L`);
          insertedDeliveries++;
          deliveryLitres += 6600;
        } else {
          const deliv = fuelStock.recordBulkDelivery({
            tankId: BADALGAMA_TANK_ID,
            litres: 6600,
            fuelType: 'AUTO_DIESEL',
            supplier: 'Ceylon Petroleum Corporation',
            deliveryDate: '2026-11-23',
            receivedBy: ADMIN_ACTOR.id,
            note: `Ceypetco 6,600 L bulk delivery (2026-11-23); Badalgama backfill ${nov23Tag}`,
          });
          insertedDeliveries++;
          deliveryLitres += 6600;
          console.log(`[DELIVERY] 2026-11-23 | ${deliv.id} | TANK-1 | +6,600 L (Rs ${(deliv.cost_cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}) | T1=${getTankLitres(BADALGAMA_TANK_ID).toFixed(2)} L`);
        }
      }
    }
    daySeq[r.date] = (daySeq[r.date] || 0) + 1;
    const seq = daySeq[r.date];
    const tag = `[BDG-NOV20-25-BACKFILL row=${r.row}]`;
    const drv = cleanDriverName(r.driver);

    if (r.isTankTransfer) {
      const existingTr = db.get(
        "SELECT id, transfer_no, status, received_litres FROM fuel_tank_transfers WHERE reason LIKE ? AND status != 'CANCELLED' LIMIT 1",
        `%${tag}%`
      );
      if (existingTr) {
        skippedExisting++;
        console.log(`[SKIP] row=${r.row} ${r.date} ${r.vehicle} ${r.litres}L -> already recorded as transfer ${existingTr.transfer_no} (${existingTr.status})`);
        continue;
      }

      runningRawBalance = Math.round((runningRawBalance - r.litres) * 1000) / 1000;
      if (DRY_RUN) {
        console.log(`[DRY-RUN][TRANSFER] row=${r.row} ${r.date} 12:00 | TANK-1 -> TANK-14 | ${r.litres} L | driver=${drv.clean} | theoretical_T1=${runningRawBalance} L`);
        insertedTransfers++;
        transferLitres += r.litres;
        continue;
      }

      const reason = `Badalgama Tank to CEP-03 Wadakada Tank bulk transfer (23/11/2026 paper log: "Wadabada CEB") ${tag}`;
      const created = tankTransfers.createTransferRequest({
        sourceTankId: BADALGAMA_TANK_ID,
        destTankId: WADAKADA_DEST_TANK_ID,
        requestedLitres: r.litres,
        fuelType: 'AUTO_DIESEL',
        driverName: drv.clean,
        requireApproval: false,
        reason,
      }, ADMIN_ACTOR);

      tankTransfers.dispatchTransfer(created.id, {
        dispatchedLitres: r.litres,
        driverName: drv.clean,
        dispatchDate: `${r.date} 12:00:00`,
        dispatchNote: `Dispatched from Badalgama Tank per paper log (${r.date})`,
      }, ADMIN_ACTOR);

      const received = tankTransfers.receiveTransfer(created.id, {
        receivedLitres: r.litres,
        receivedDate: r.date,
        receivedAt: `${r.date} 15:00:00`,
        receiveNote: `Received at CEP-03 Wadakada Tank (TANK-14) per Badalgama log (${r.date})`,
      }, ADMIN_ACTOR);

      // Align request/approval timestamps chronologically
      db.run(
        "UPDATE fuel_tank_transfers SET requested_at = ?, approved_at = ? WHERE id = ?",
        `${r.date} 11:30:00`, `${r.date} 11:30:00`, created.id
      );

      insertedTransfers++;
      transferLitres = Math.round((transferLitres + r.litres) * 100) / 100;
      console.log(`[TRANSFER] row=${r.row} ${r.date} 12:00 | ${received.transfer_no} | TANK-1 -> TANK-14 | ${r.litres} L | driver=${drv.clean} | T1=${getTankLitres(BADALGAMA_TANK_ID)} L | T14=${getTankLitres(WADAKADA_DEST_TANK_ID)} L`);
      continue;
    }

    // Vehicle fuel issue row
    const existingIssue = db.get(
      'SELECT id, issue_no, asset_code, litres FROM fuel_issues WHERE COALESCE(is_voided, 0) = 0 AND notes LIKE ? LIMIT 1',
      `%${tag}%`
    );
    if (existingIssue) {
      skippedExisting++;
      continue;
    }

    // Deduplicate against pre-existing live VPS entries (2026-11-25 16:11-16:18)
    const vpsMatchDef = PRE_EXISTING_VPS_ROWS.get(r.row);
    if (vpsMatchDef) {
      const existingVps = db.get(
        'SELECT id, issue_no, asset_code, litres, meter_reading, issue_date FROM fuel_issues WHERE COALESCE(is_voided, 0) = 0 AND COALESCE(voided, 0) = 0 AND issue_no = ? LIMIT 1',
        vpsMatchDef.issueNo
      );
      if (existingVps) {
        skippedExisting++;
        console.log(`[SKIP][VPS-EXISTING] row=${r.row} ${r.date} ${r.vehicle} ${r.litres}L -> matched ${existingVps.issue_no} (${existingVps.asset_code}, ${existingVps.litres}L, ${existingVps.issue_date}) | ${vpsMatchDef.note}`);
        continue;
      }
    }

    const asset = identity.resolveAsset(r.vehicle) || (DRY_RUN && r.vehicle.toUpperCase() === 'LT-46' ? { id: -1, code: 'LT-46' } : null);
    if (!asset) {
      throw new Error(`Unresolved vehicle on row ${r.row}: ${r.vehicle}`);
    }

    const hh = 8 + Math.floor(seq / 60);
    const mm = seq % 60;
    const issueTimestamp = `${r.date} ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00`;
    const m = parseMeter(r.meter, r.vehicle);

    const noteParts = [`Badalgama paper log backfill (${r.date})`];
    if (drv.hadAnnotation) noteParts.push(`Raw driver: "${drv.raw}"`);
    if (m.extraNote) noteParts.push(m.extraNote);
    noteParts.push(tag);
    const fullNotes = noteParts.join(' | ');

    runningRawBalance = Math.round((runningRawBalance - r.litres) * 1000) / 1000;

    if (DRY_RUN) {
      console.log(`[DRY-RUN][ISSUE] row=${r.row} ${issueTimestamp} | ${asset.code} (${r.vehicle}) | ${r.litres} L | meter=${m.meterFaulty ? 'FAULTY' : m.meterReading} | driver=${drv.clean} | theoretical_T1=${runningRawBalance} L`);
      insertedIssues++;
      insertedLitres = Math.round((insertedLitres + r.litres) * 100) / 100;
      continue;
    }

    // 1. Create canonical Transport Fuel Request (using exact resolved assetId)
    let req = transportRequests.createTransportRequest({
      assetId: asset.id,
      assetCode: asset.code || r.vehicle,
      targetTankId: BADALGAMA_TANK_ID,
      projectId: BADALGAMA_PROJECT_ID,
      sourceMode: 'TANK',
      fuelType: 'AUTO_DIESEL',
      requestedLitres: r.litres,
      tripTotalFuel: r.litres,
      meterReading: m.meterReading,
      meterFaulty: m.meterFaulty,
      meterFaultReason: m.meterFaultReason,
      ignoreMeterWarning: true,
      runningChartNo: RUNNING_CHART_NO,
      driverName: drv.clean,
      tripPurpose: `Badalgama Site Fuel Log (${r.date})`,
      issueDate: issueTimestamp,
      notes: fullNotes,
    }, ADMIN_ACTOR);

    if (req.status === 'PENDING') {
      req = transportRequests.reviewTransportRequest(req.id, {
        action: 'APPROVE',
        approvedLitres: r.litres,
        reviewNote: 'Approved — Badalgama paper log backfill',
      }, ADMIN_ACTOR);
    }

    // 2. Fulfill via canonical fuelIssue.recordIssue (deducts TANK-1, prices @ Rs 397/L, logs meters & finance)
    const issued = fuelIssue.recordIssue({
      assetCode: asset.code || r.vehicle,
      vehicleRef: r.vehicle,
      litres: r.litres,
      fuelType: 'AUTO_DIESEL',
      meterReading: m.meterReading,
      meterFaulty: m.meterFaulty,
      meterFaultReason: m.meterFaultReason,
      issueDate: issueTimestamp,
      sourceTankId: BADALGAMA_TANK_ID,
      sourceProjectId: BADALGAMA_PROJECT_ID,
      targetProjectId: BADALGAMA_PROJECT_ID,
      driverName: drv.clean,
      fuelRequestId: req.id,
      runningChartNo: RUNNING_CHART_NO,
      tripPurpose: `Badalgama Site Fuel Log (${r.date})`,
      notes: fullNotes,
    }, ADMIN_ACTOR.id);

    // 3. Backdate request timestamps to match historical paper log timestamp
    db.run(
      'UPDATE fuel_requests SET requested_at = ?, approved_at = ?, fulfilled_at = ? WHERE id = ?',
      issueTimestamp, issueTimestamp, issueTimestamp, req.id
    );

    insertedIssues++;
    insertedLitres = Math.round((insertedLitres + r.litres) * 100) / 100;
    totalCostCents += Number(issued.total_cost_cents || 0);

    const t1Now = getTankLitres(BADALGAMA_TANK_ID);
    console.log(
      `[ISSUE] row=${String(r.row).padStart(3, ' ')} ${issueTimestamp} | ${issued.issue_no} | `
      + `${String(issued.asset_code).padEnd(8, ' ')} (${String(r.vehicle).padEnd(8, ' ')}) | `
      + `${String(r.litres).padStart(6, ' ')} L | meter=${String(m.meterFaulty ? 'FAULTY' : m.meterReading).padStart(8, ' ')} | `
      + `${drv.clean.padEnd(11, ' ')} | T1=${t1Now.toFixed(2)} L`
    );
  }

  const endT1 = getTankLitres(BADALGAMA_TANK_ID);
  const endT14 = getTankLitres(WADAKADA_DEST_TANK_ID);

  console.log('\n===================================================================');
  console.log('SUMMARY');
  console.log('===================================================================');
  console.log(`Vehicle Issues Inserted : ${insertedIssues} (${insertedLitres.toFixed(2)} L, Rs ${(totalCostCents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})`);
  console.log(`Tank Transfers Inserted : ${insertedTransfers} (${transferLitres.toFixed(2)} L, TANK-1 -> TANK-14)`);
  console.log(`Bulk Deliveries Added   : ${insertedDeliveries} (+${deliveryLitres.toFixed(2)} L into TANK-1)`);
  console.log(`Total Deducted Volume   : ${(insertedLitres + transferLitres).toFixed(2)} L`);
  console.log(`Skipped (Already Exists): ${skippedExisting}`);
  console.log(`Badalgama Tank (TANK-1) : ${startT1} L -> ${endT1} L (theoretical unclamped: ${runningRawBalance.toFixed(3)} L)`);
  console.log(`Wadakada Tank (TANK-14) : ${startT14} L -> ${endT14} L`);
  if (runningRawBalance < 0) {
    console.log(`Stock Shortfall Clipped : ${Math.abs(runningRawBalance).toFixed(3)} L (add missing Nov 20-25 Ceypetco delivery to reconcile)`);
  }
}

runImport();
