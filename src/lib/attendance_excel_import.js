'use strict';

const xlsx = require('xlsx');
const mechanicsLib = require('./mechanics');

const MONTH_PATTERNS = [
  { re: /\bjan(?:uary)?\b/i, m: 1 },
  { re: /\bfeb(?:ruary)?\b/i, m: 2 },
  { re: /\bmar(?:ch)?\b/i, m: 3 },
  { re: /\bapr(?:il)?\b/i, m: 4 },
  { re: /\bmay\b/i, m: 5 },
  { re: /\bjun(?:e)?\b/i, m: 6 },
  { re: /\bjul(?:y)?\b/i, m: 7 },
  { re: /\baug(?:ust)?\b/i, m: 8 },
  { re: /\bsep(?:t(?:ember)?)?\b/i, m: 9 },
  { re: /\boct(?:ober)?\b/i, m: 10 },
  { re: /\bnov(?:ember)?\b/i, m: 11 },
  { re: /\bdec(?:ember)?\b/i, m: 12 },
];

const STAFF_DESIGNATIONS = new Set(['ME', 'PO', 'AME', 'SK', 'ASK', 'CO', 'F']);
const LABOUR_DESIGNATIONS = new Set(['M', 'AM', 'TM', 'E', 'AE', 'TE', 'L', 'LH', 'T', 'AT', 'S', 'SH', 'MH']);

// Canonical name mapping (normalized key -> canonical worker name in DB)
const RAW_CANONICAL_ALIASES = [
  ['Anura', ['Anura', 'A.S.Anura Kumara', 'Anura Kumara']],
  ['Ruwan', ['Ruwan', 'S.P.Ruwan Tharanga']],
  ['Saman', ['Saman', 'RPNR Samanpriya']],
  ['Dinesh', ['Dinesh', 'Dinesh Darshana', 'DD Withange']],
  ['Buddhika', ['Buddhika', 'Budhdhika', 'H.A.P.Budhdhika']],
  ['Krishna', ['Krishna', 'G.Krishna Kumar']],
  ['Nimesh', ['Nimesh', 'W.P.Nimesh Kavinda']],
  ['Theshan', ['Theshan', 'H.A.T.P. Hapuarachchi']],
  ['Theminda', ['Theminda', 'RWR Theminda']],
  ['Seethananda/seetha', ['Seethananda', 'M.Seethananda', 'Seetha', 'Seethananda/seetha']],
  ['Nawathilaka', ['Nawathilaka', 'Nawathilake', 'RM Nawathilake']],
  ['Jayaweera', ['Jayaweera', 'Jayasinghe']],
  ['Herath', ['Herath', 'AMBNK Herath']],
  ['Nimal', ['Nimal', 'N. Nimal Dharmasiri']],
  ['Kanishka', ['Kanishka', 'Kanishka Shrimal']],
  ['Roshan', ['Roshan', 'M Roshan']],
  ['Tharusha', ['Tharusha', 'H K Tharusha D Wijesinghe']],
  ['Janith', ['Janith', 'VA Janith Pumal']],
  ['Senarath', ['Senarath', 'senerath', 'AKMA Senarath']],
  ['Sulakshana', ['Sulakshana', 'W Ishen Sulakshana']],
  ['Sandaruwan', ['Sandaruwan', 'JASR Jayakodi(Sandaruwan)', 'TWSM Silva(Sandaruwan)']],
  ['Sasantha', ['Sasantha', 'TWSM Silva(Sasantha)', 'JASR Jayakodi(Sasantha)']],
  ['Kalana', ['Kalana', 'TAD Kalana Kaushalya']],
  ['Chaminda', ['Chaminda', 'HP Chaminda Herath']],
  ['Viboda', ['Viboda', 'D.R.Viboda Samitha']],
  ['Vinod', ['Vinod', 'Vinoth', 'A.Vinod', 'A.Vinoth', 'Vinod-Elec']],
  ['Vinod M', ['Vinod M', 'Vinod-M', 'Vinod vishwaka', 'C Vinod vishwaka']],
  ['Manula', ['Manula', 'T.K.M.Manula Nethvin']],
  ['Govinda', ['Govinda']],
  ['Nuwan', ['Nuwan', 'P. Shashi Nuwan']],
  ['Reshan', ['Reshan', 'A.Reshan Fernando']],
  ['Dilipa', ['Dilipa', 'Dileepa', 'I.Dilip']],
  ['Kumara', ['Kumara', 'RWK Sagala Kumara']],
  ['Upul', ['Upul']],
  ['Malinga', ['Malinga']],
  ['Mahesh', ['Mahesh']],
  ['Randika', ['Randika']],
  ['Yohan', ['Yohan']],
  ['Bandula', ['Bandula']],
  ['H Binara Piyumanga', ['H Binara Piyumanga']],
  ['IGC Priyankara Wijesuriya', ['IGC Priyankara Wijesuriya']],
];

function normKey(name) {
  return String(name || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

const CANONICAL_BY_NORM = new Map();
for (const [canonical, variants] of RAW_CANONICAL_ALIASES) {
  CANONICAL_BY_NORM.set(normKey(canonical), canonical);
  for (const v of variants) CANONICAL_BY_NORM.set(normKey(v), canonical);
}

function canonicalizeName(rawName) {
  const cleaned = String(rawName || '').trim().replace(/\s+/g, ' ');
  if (!cleaned) return '';
  return CANONICAL_BY_NORM.get(normKey(cleaned)) || cleaned;
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Parse a sheet tab name like "Aug24", "SEP 24", "oct", "NOv", "DEC",
 * "Jan25", "march 26", "April 26", "DEC26" into { year, month, ym }.
 */
function parseSheetMonth(sheetName, prevYear = null) {
  const s = String(sheetName || '').trim();
  if (!s || /^sheet\d*$/i.test(s)) return null;

  // ISO YYYY-MM
  const iso = /^(\d{4})[-_/](\d{1,2})$/.exec(s);
  if (iso) {
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    if (month >= 1 && month <= 12) return { year, month, ym: `${year}-${String(month).padStart(2, '0')}` };
  }

  // Strip trailing digits to match month token even when glued (e.g. "Aug24", "DEC26")
  const alphaOnly = s.replace(/\d+/g, ' ').trim();
  let month = null;
  for (const p of MONTH_PATTERNS) {
    if (p.re.test(alphaOnly)) { month = p.m; break; }
  }
  if (!month) return null;

  const yMatch = /(\d{2,4})/.exec(s);
  let year = prevYear || new Date().getFullYear();
  if (yMatch) {
    const rawY = Number(yMatch[1]);
    year = rawY < 100 ? 2000 + rawY : rawY;
  }
  return { year, month, ym: `${year}-${String(month).padStart(2, '0')}` };
}

function parseCellStatus(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') {
    if (val === 1) return 'present';
    if (val === 0.5) return 'half_day';
    if (val === 0) return 'absent';
    return null;
  }
  const s = String(val).trim();
  if (!s || s === '-') return null;
  if (s === '1' || s === '1.0') return 'present';
  if (s === '0.5' || s === '.5') return 'half_day';
  if (s === '0' || s === '0.0') return 'absent';
  return null;
}

/**
 * Parse an attendance Excel workbook buffer into structured months, workers, and daily attendance records.
 */
function parseAttendanceWorkbook(buffer) {
  const wb = xlsx.read(buffer, { type: 'buffer', cellDates: false });
  const months = [];
  const skippedSheets = [];
  const workersByKey = new Map(); // normKey(canonical) -> { canonical, rawNames: Set, worker_type, designation, lastYm, presentDays }
  const recordMap = new Map(); // `${workerKey}|${work_date}` -> { workerKey, work_date, status }
  const stats = {
    sheets_parsed: 0,
    sheets_skipped: 0,
    present: 0,
    half_day: 0,
    absent: 0,
    total_records: 0,
  };

  let prevYear = 2024;
  let latestYm = '';

  for (const sheetName of wb.SheetNames) {
    const parsedM = parseSheetMonth(sheetName, prevYear);
    if (!parsedM) {
      skippedSheets.push({ sheet: sheetName, reason: 'Not a monthly attendance tab' });
      stats.sheets_skipped++;
      continue;
    }
    prevYear = parsedM.year;
    const { year, month, ym } = parsedM;
    const maxDay = daysInMonth(year, month);
    const ws = wb.Sheets[sheetName];
    const grid = xlsx.utils.sheet_to_json(ws, { header: 1, defval: null, raw: true });

    // Locate header row containing day numbers 1..28
    let headerIdx = -1;
    let dayCols = []; // [{ colIdx, day }]
    for (let r = 0; r < Math.min(grid.length, 6); r++) {
      const row = grid[r] || [];
      const found = [];
      for (let c = 2; c < row.length; c++) {
        const v = row[c];
        if (v === null || v === undefined || v === '') continue;
        const s = String(v).trim();
        if (/^\d{1,2}$/.test(s)) {
          const d = Number(s);
          if (d >= 1 && d <= 31) found.push({ colIdx: c, day: d });
        }
      }
      if (found.length >= 20) {
        headerIdx = r;
        dayCols = found;
        break;
      }
    }

    if (headerIdx < 0) {
      skippedSheets.push({ sheet: sheetName, reason: 'Could not find day columns (1..31)' });
      stats.sheets_skipped++;
      continue;
    }

    if (ym > latestYm) latestYm = ym;
    let block = 'staff'; // First numbered block is Staff; resets to 1 for Labour Mechanics
    let seenNoInBlock = 0;
    let sheetRecords = 0;
    let sheetWorkers = 0;

    for (let r = headerIdx + 1; r < grid.length; r++) {
      const row = grid[r] || [];
      const noRaw = row[0];
      const nameRaw = row[1];
      const desigRaw = row[2];

      const nameStr = String(nameRaw == null ? '' : nameRaw).trim();
      if (!nameStr) continue;
      if (/^(total|day\s*off|avg|sub\s*total|difference)$/i.test(nameStr)) break;
      if (/^\d+(\.\d+)?$/.test(nameStr)) continue;

      const noNum = noRaw != null && /^\d+$/.test(String(noRaw).trim()) ? Number(String(noRaw).trim()) : null;
      if (block === 'staff' && seenNoInBlock >= 2 && noNum === 1) {
        block = 'labour';
      }
      if (noNum != null) seenNoInBlock = noNum;

      const desig = String(desigRaw == null ? '' : desigRaw).trim().toUpperCase();
      let workerType = block;
      if (STAFF_DESIGNATIONS.has(desig)) workerType = 'staff';
      else if (LABOUR_DESIGNATIONS.has(desig)) workerType = 'labour';

      const canonical = canonicalizeName(nameStr);
      const wKey = normKey(canonical);
      let wInfo = workersByKey.get(wKey);
      if (!wInfo) {
        wInfo = {
          key: wKey,
          canonical,
          rawNames: new Set(),
          worker_type: workerType,
          designation: desig || null,
          lastYm: ym,
          presentDays: 0,
        };
        workersByKey.set(wKey, wInfo);
      }
      wInfo.rawNames.add(nameStr);
      if (ym >= wInfo.lastYm) {
        wInfo.lastYm = ym;
        wInfo.worker_type = workerType;
        if (desig) wInfo.designation = desig;
      }

      sheetWorkers++;
      for (const { colIdx, day } of dayCols) {
        if (day > maxDay) continue;
        const st = parseCellStatus(row[colIdx]);
        if (!st) continue;
        const workDate = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        recordMap.set(`${wKey}|${workDate}`, { workerKey: wKey, work_date: workDate, status: st });
        sheetRecords++;
        if (st === 'present') wInfo.presentDays += 1;
        else if (st === 'half_day') wInfo.presentDays += 0.5;
      }
    }

    months.push({ sheet: sheetName, ym, workers: sheetWorkers, records: sheetRecords });
    stats.sheets_parsed++;
  }

  const records = [...recordMap.values()];
  for (const rec of records) {
    if (rec.status === 'present') stats.present++;
    else if (rec.status === 'half_day') stats.half_day++;
    else if (rec.status === 'absent') stats.absent++;
  }
  stats.total_records = records.length;

  const workers = [...workersByKey.values()].map((w) => ({
    key: w.key,
    canonical: w.canonical,
    rawNames: [...w.rawNames],
    worker_type: w.worker_type,
    designation: w.designation,
    lastYm: w.lastYm,
    isActiveInLatest: Boolean(latestYm && w.lastYm === latestYm),
    presentDays: Math.round(w.presentDays * 100) / 100,
  })).sort((a, b) => (a.worker_type === b.worker_type ? a.canonical.localeCompare(b.canonical) : (a.worker_type === 'staff' ? -1 : 1)));

  return { months, skippedSheets, latestYm, workers, records, stats };
}

/**
 * Import parsed attendance workbook into PostgreSQL (workshop schema).
 */
async function importAttendanceWorkbookPg(user, buffer, { dryRun = false } = {}) {
  const { workshopDb } = require('../db/runtime');
  const parsed = parseAttendanceWorkbook(buffer);
  const ws = await workshopDb(user);
  const s = ws.schema;

  const [existingMechs, existingAliases] = await Promise.all([
    ws.all(`SELECT id, name, name_norm, active, status, COALESCE(worker_type, 'labour') AS worker_type, designation FROM ${s}.mechanics`),
    ws.all(`SELECT raw_norm, mechanic_id FROM ${s}.mechanic_aliases WHERE mechanic_id IS NOT NULL`),
  ]);

  const mechByNorm = new Map();
  for (const m of existingMechs) {
    mechByNorm.set(normKey(m.name), m);
    if (m.name_norm) mechByNorm.set(normKey(m.name_norm), m);
  }
  const aliasByNorm = new Map();
  for (const al of existingAliases) {
    if (al.raw_norm && al.mechanic_id != null) aliasByNorm.set(normKey(al.raw_norm), Number(al.mechanic_id));
  }
  const mechById = new Map(existingMechs.map((m) => [Number(m.id), m]));

  const matchedWorkers = [];
  const newWorkers = [];
  const keyToMechId = new Map();

  for (const w of parsed.workers) {
    let found = mechByNorm.get(w.key) || null;
    if (!found) {
      for (const rn of w.rawNames) {
        const k = normKey(rn);
        if (mechByNorm.has(k)) { found = mechByNorm.get(k); break; }
        if (aliasByNorm.has(k)) { found = mechById.get(aliasByNorm.get(k)) || null; if (found) break; }
      }
    }
    if (found) {
      keyToMechId.set(w.key, Number(found.id));
      matchedWorkers.push({
        id: Number(found.id),
        existing_name: found.name,
        canonical: w.canonical,
        rawNames: w.rawNames,
        worker_type: w.worker_type,
        designation: w.designation,
        presentDays: w.presentDays,
      });
    } else {
      newWorkers.push({
        canonical: w.canonical,
        rawNames: w.rawNames,
        worker_type: w.worker_type,
        designation: w.designation,
        active: w.isActiveInLatest,
        lastYm: w.lastYm,
        presentDays: w.presentDays,
      });
    }
  }

  if (dryRun) {
    return {
      dry_run: true,
      latest_month: parsed.latestYm,
      months: parsed.months,
      skipped_sheets: parsed.skippedSheets,
      stats: parsed.stats,
      matched_workers: matchedWorkers,
      new_workers: newWorkers,
    };
  }

  let createdWorkers = 0;
  let upsertedRecords = 0;
  const userId = user ? user.id : null;

  await ws.withTransaction(async (tx) => {
    // 1. Update worker_type & designation on matched workers (preserving rates & active status)
    for (const mw of matchedWorkers) {
      await tx.run(
        `UPDATE ${s}.mechanics
            SET worker_type = ?,
                designation = COALESCE(NULLIF(?, ''), designation)
          WHERE id = ?`,
        [mw.worker_type, mw.designation || '', mw.id]
      );
    }

    // 2. Insert new workers
    for (const nw of newWorkers) {
      const nameNorm = mechanicsLib.normalizeMechanic(nw.canonical);
      const res = await tx.run(
        `INSERT INTO ${s}.mechanics (name, name_norm, active, status, worker_type, designation, salary_basis)
         VALUES (?, ?, ?, ?, ?, ?, 'daily')`,
        [nw.canonical, nameNorm, Boolean(nw.active), nw.active ? 'active' : 'resigned', nw.worker_type, nw.designation || null],
        { returning: 'id' }
      );
      const newId = Number(res.lastInsertRowid);
      keyToMechId.set(normKey(nw.canonical), newId);
      createdWorkers++;
    }

    // 3. Record aliases for alternate Excel spellings
    for (const w of parsed.workers) {
      const mid = keyToMechId.get(w.key);
      if (!mid) continue;
      for (const rn of w.rawNames) {
        const rnNorm = mechanicsLib.normalizeMechanic(rn);
        if (!rnNorm) continue;
        const exists = await tx.get(`SELECT id FROM ${s}.mechanic_aliases WHERE raw_norm = ? LIMIT 1`, [rnNorm]);
        if (!exists) {
          await tx.run(
            `INSERT INTO ${s}.mechanic_aliases (raw_text, raw_norm, mechanic_id, resolved, hit_count, source)
             VALUES (?, ?, ?, 1, 1, 'excel_import')`,
            [rn, rnNorm, mid]
          );
        }
      }
    }

    // 4. Upsert attendance records in chunks (preserving any existing time_in/time_out/break_minutes/ot_hours)
    const CHUNK = 200;
    const resolvedRecs = [];
    for (const rec of parsed.records) {
      const mid = keyToMechId.get(rec.workerKey);
      if (!mid) continue;
      resolvedRecs.push([mid, rec.work_date, rec.status, userId]);
    }
    for (let i = 0; i < resolvedRecs.length; i += CHUNK) {
      const slice = resolvedRecs.slice(i, i + CHUNK);
      const placeholders = slice.map(() => '(?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)').join(', ');
      const flatParams = [];
      for (const row of slice) flatParams.push(...row);
      await tx.run(
        `INSERT INTO ${s}.mechanic_attendance (mechanic_id, work_date, status, recorded_by, created_at, updated_at)
         VALUES ${placeholders}
         ON CONFLICT (mechanic_id, work_date) DO UPDATE SET
           status = EXCLUDED.status,
           recorded_by = COALESCE(${s}.mechanic_attendance.recorded_by, EXCLUDED.recorded_by),
           updated_at = CURRENT_TIMESTAMP`,
        flatParams
      );
      upsertedRecords += slice.length;
    }
  });

  return {
    dry_run: false,
    ok: true,
    latest_month: parsed.latestYm,
    months: parsed.months,
    skipped_sheets: parsed.skippedSheets,
    stats: parsed.stats,
    created_workers: createdWorkers,
    matched_workers_count: matchedWorkers.length,
    upserted_records: upsertedRecords,
  };
}

/**
 * SQLite fallback importer for local dev/test mode.
 */
function importAttendanceWorkbookSqlite(user, buffer, { dryRun = false } = {}) {
  const { get, all, run, tx } = require('../db');
  const parsed = parseAttendanceWorkbook(buffer);
  const existingMechs = all('SELECT id, name, name_norm, active, status, worker_type, designation FROM mechanics');
  const mechByNorm = new Map();
  for (const m of existingMechs) {
    mechByNorm.set(normKey(m.name), m);
    if (m.name_norm) mechByNorm.set(normKey(m.name_norm), m);
  }

  const matchedWorkers = [];
  const newWorkers = [];
  const keyToMechId = new Map();
  for (const w of parsed.workers) {
    let found = mechByNorm.get(w.key) || null;
    if (!found) {
      for (const rn of w.rawNames) {
        if (mechByNorm.has(normKey(rn))) { found = mechByNorm.get(normKey(rn)); break; }
      }
    }
    if (found) {
      keyToMechId.set(w.key, Number(found.id));
      matchedWorkers.push({ id: Number(found.id), existing_name: found.name, canonical: w.canonical, rawNames: w.rawNames, worker_type: w.worker_type, designation: w.designation, presentDays: w.presentDays });
    } else {
      newWorkers.push({ canonical: w.canonical, rawNames: w.rawNames, worker_type: w.worker_type, designation: w.designation, active: w.isActiveInLatest, lastYm: w.lastYm, presentDays: w.presentDays });
    }
  }

  if (dryRun) {
    return { dry_run: true, latest_month: parsed.latestYm, months: parsed.months, skipped_sheets: parsed.skippedSheets, stats: parsed.stats, matched_workers: matchedWorkers, new_workers: newWorkers };
  }

  let createdWorkers = 0;
  let upsertedRecords = 0;
  const userId = user ? user.id : null;

  tx(() => {
    for (const mw of matchedWorkers) {
      run("UPDATE mechanics SET worker_type = ?, designation = COALESCE(NULLIF(?, ''), designation) WHERE id = ?", mw.worker_type, mw.designation || '', mw.id);
    }
    for (const nw of newWorkers) {
      const nameNorm = mechanicsLib.normalizeMechanic(nw.canonical);
      const info = run(
        "INSERT INTO mechanics (name, name_norm, active, status, worker_type, designation, salary_basis) VALUES (?, ?, ?, ?, ?, ?, 'daily')",
        nw.canonical, nameNorm, nw.active ? 1 : 0, nw.active ? 'active' : 'resigned', nw.worker_type, nw.designation || null
      );
      keyToMechId.set(normKey(nw.canonical), Number(info.lastInsertRowid));
      createdWorkers++;
    }
    for (const rec of parsed.records) {
      const mid = keyToMechId.get(rec.workerKey);
      if (!mid) continue;
      const existing = get('SELECT id FROM mechanic_attendance WHERE mechanic_id = ? AND work_date = ?', mid, rec.work_date);
      if (existing) {
        run("UPDATE mechanic_attendance SET status = ?, updated_at = datetime('now') WHERE id = ?", rec.status, existing.id);
      } else {
        run('INSERT INTO mechanic_attendance (mechanic_id, work_date, status, recorded_by) VALUES (?, ?, ?, ?)', mid, rec.work_date, rec.status, userId);
      }
      upsertedRecords++;
    }
  });

  return {
    dry_run: false,
    ok: true,
    latest_month: parsed.latestYm,
    months: parsed.months,
    skipped_sheets: parsed.skippedSheets,
    stats: parsed.stats,
    created_workers: createdWorkers,
    matched_workers_count: matchedWorkers.length,
    upserted_records: upsertedRecords,
  };
}

module.exports = {
  parseSheetMonth,
  canonicalizeName,
  parseAttendanceWorkbook,
  importAttendanceWorkbookPg,
  importAttendanceWorkbookSqlite,
};
