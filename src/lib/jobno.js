'use strict';

// The job card number: YYYY/M/(R|S|F)/seq (PostgreSQL 16+ advisory-locked sequence per year/letter).

const letterFor = (type) => (type === 'service' ? 'S' : (type === 'fabrication' ? 'F' : 'R'));

function firstSequence(rows, year, letter) {
  let max = 0;
  for (const r of rows) {
    const parts = String(r.job_no).split('/');
    if (parts.length !== 4 || parts[0] !== String(year) || parts[2] !== letter) continue;
    const seq = parseInt(parts[3], 10);
    if (Number.isFinite(seq) && seq > max) max = seq;
  }
  return max + 1;
}

async function nextJobNoAsync(repo, type, when = new Date()) {
  const year = when.getFullYear();
  const month = when.getMonth() + 1;
  const letter = letterFor(type);
  await repo.get('SELECT pg_advisory_xact_lock(hashtext(?))', `job-number:${repo.schema}:${year}:${letter}`);
  const rows = await repo.all('SELECT job_no FROM job_cards WHERE job_no LIKE ?', `${year}/%/${letter}/%`);
  let seq = firstSequence(rows, year, letter);
  let no = `${year}/${month}/${letter}/${seq}`;
  while (await repo.get('SELECT 1 AS x FROM job_cards WHERE job_no = ?', no)) {
    no = `${year}/${month}/${letter}/${++seq}`;
  }
  return no;
}

module.exports = { nextJobNoAsync, letterFor, firstSequence };
