'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const xlsx = require('xlsx');

const {
  parseSheetMonth,
  canonicalizeName,
  parseAttendanceWorkbook,
} = require('../src/lib/attendance_excel_import');

test('parseSheetMonth handles all Excel tab name variations and skips Sheet1/Sheet2', () => {
  assert.deepEqual(parseSheetMonth('Aug24', 2024), { year: 2024, month: 8, ym: '2024-08' });
  assert.deepEqual(parseSheetMonth('SEP 24', 2024), { year: 2024, month: 9, ym: '2024-09' });
  assert.deepEqual(parseSheetMonth('oct', 2024), { year: 2024, month: 10, ym: '2024-10' });
  assert.deepEqual(parseSheetMonth('NOv', 2024), { year: 2024, month: 11, ym: '2024-11' });
  assert.deepEqual(parseSheetMonth('DEC', 2024), { year: 2024, month: 12, ym: '2024-12' });
  assert.deepEqual(parseSheetMonth('Jan25', 2024), { year: 2025, month: 1, ym: '2025-01' });
  assert.deepEqual(parseSheetMonth('march 26', 2026), { year: 2026, month: 3, ym: '2026-03' });
  assert.deepEqual(parseSheetMonth('April 26', 2026), { year: 2026, month: 4, ym: '2026-04' });
  assert.deepEqual(parseSheetMonth('DEC26', 2026), { year: 2026, month: 12, ym: '2026-12' });
  assert.equal(parseSheetMonth('Sheet1', 2026), null);
  assert.equal(parseSheetMonth('Sheet2', 2026), null);
  assert.equal(parseSheetMonth('', 2026), null);
});

test('canonicalizeName maps short and full Excel spellings to canonical DB names', () => {
  assert.equal(canonicalizeName('A.S.Anura Kumara'), 'Anura');
  assert.equal(canonicalizeName('I.Dilip'), 'Dilipa');
  assert.equal(canonicalizeName('Dileepa'), 'Dilipa');
  assert.equal(canonicalizeName('M.Seethananda'), 'Seethananda/seetha');
  assert.equal(canonicalizeName('H.A.T.P. Hapuarachchi'), 'Theshan');
  assert.equal(canonicalizeName('RWK Sagala Kumara'), 'Kumara');
  assert.equal(canonicalizeName('DD Withange'), 'Dinesh');
  assert.equal(canonicalizeName('Unknown New Person'), 'Unknown New Person');
});

test('parseAttendanceWorkbook splits Staff vs Labour, skips invalid dates/text, and tracks active status', () => {
  const wb = xlsx.utils.book_new();

  // Sheet 1: Feb25 (28 days — day 29/30/31 columns must be ignored!)
  const daysHeader = ['No', 'Name', 'Desig'];
  for (let d = 1; d <= 31; d++) daysHeader.push(d);

  const febRowStaff1 = [1, 'Malinga', 'ME', 1, 1, 0, ''];
  const febRowStaff2 = [2, 'I.Dilip', 'F', 1, 0.5, 1, ''];
  const febRowLab1 = [1, 'A.S.Anura Kumara', 'M', 1, 1, 1];
  // Pad to day 30 with invalid day 30 value '1' which must be skipped for Feb 2025
  while (febRowLab1.length < 3 + 30) febRowLab1.push('');
  febRowLab1[3 + 29] = 1; // day 30 of Feb 2025 -> invalid date, must skip
  const febRowLab2 = [2, 'Old Worker', 'AM', 1, 'Resign', ''];

  const wsFeb = xlsx.utils.aoa_to_sheet([
    ['ATTENDANCE SHEET - FEBRUARY 2025'],
    daysHeader,
    febRowStaff1,
    febRowStaff2,
    [],
    febRowLab1,
    febRowLab2,
    ['', 'TOTAL', '', 4, 2.5, 2],
  ]);
  xlsx.utils.book_append_sheet(wb, wsFeb, 'Feb25');

  // Sheet 2: Mar25 (latest month — Old Worker not present, Dilipa spelled 'Dileepa')
  const wsMar = xlsx.utils.aoa_to_sheet([
    ['ATTENDANCE SHEET - MARCH 2025'],
    daysHeader,
    [1, 'Malinga', 'ME', 1, 1],
    [2, 'Dileepa', 'F', 1, 0],
    [],
    [1, 'Anura', 'M', 0.5, 1],
    ['', 'TOTAL', '', 2.5, 2],
  ]);
  xlsx.utils.book_append_sheet(wb, wsMar, 'Mar25');

  // Sheet 3: Blank Sheet1 (must be skipped)
  xlsx.utils.book_append_sheet(wb, xlsx.utils.aoa_to_sheet([['Scratch']]), 'Sheet1');

  const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const parsed = parseAttendanceWorkbook(buf);

  assert.equal(parsed.latestYm, '2025-03');
  assert.equal(parsed.stats.sheets_parsed, 2);
  assert.equal(parsed.stats.sheets_skipped, 1);
  assert.equal(parsed.months.length, 2);

  // Workers deduplicated across spellings
  const byCanon = new Map(parsed.workers.map((w) => [w.canonical, w]));
  assert.equal(byCanon.get('Malinga').worker_type, 'staff');
  assert.equal(byCanon.get('Malinga').isActiveInLatest, true);
  assert.equal(byCanon.get('Dilipa').worker_type, 'staff');
  assert.equal(byCanon.get('Dilipa').isActiveInLatest, true);
  assert.ok(byCanon.get('Dilipa').rawNames.includes('I.Dilip'));
  assert.ok(byCanon.get('Dilipa').rawNames.includes('Dileepa'));

  assert.equal(byCanon.get('Anura').worker_type, 'labour');
  assert.equal(byCanon.get('Anura').isActiveInLatest, true);
  assert.equal(byCanon.get('Old Worker').worker_type, 'labour');
  assert.equal(byCanon.get('Old Worker').isActiveInLatest, false);

  // Invalid Feb 30 date must NOT be emitted
  assert.equal(parsed.records.some((r) => r.work_date === '2025-02-30'), false);
  // Statuses converted accurately:
  // Feb: Malinga(1,1,0)=3, Dilipa(1,0.5,1)=3, Anura(1,1,1)=3, Old Worker(1)=1 -> 10
  // Mar: Malinga(1,1)=2, Dilipa(1,0)=2, Anura(0.5,1)=2 -> 6
  assert.equal(parsed.stats.total_records, 16);
  assert.equal(parsed.stats.present, 12);
  assert.equal(parsed.stats.half_day, 2);
  assert.equal(parsed.stats.absent, 2);
});
