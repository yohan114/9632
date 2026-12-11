'use strict';

// The job card number: YYYY/M/(R|S)/seq
//
// THE SEQUENCE RUNS THROUGH THE YEAR, NOT THE MONTH. August ending at 583 means September starts
// at 584, and the month in the number says when the card was raised, not where the counter is.
//
// It used to reset. The generator asked for the highest number matching "2026/9/R/%", found none on
// the first of the month, and started again at 1 — so the workshop got a second card numbered 1
// every month. The evidence is in the book: 2026/7/R/1 was created by the app on 19 July while
// June had already reached 434, and it sits in the same month as 2026/7/R/493.
//
// The paperwork has always worked the other way. Through 2025 each month began exactly where the
// last ended — 106 in February, unbroken to 920 in November — and the count restarts with the year.
// That is the rule implemented here: continue within the year, begin again at 1 in January.
//
// One generator, used by both the job-card route and the job-request route. They had a copy each,
// identical and separately maintained, so a card raised from a job request numbered itself by
// whichever copy had been updated last.

const get = (...args) => require('../db').get(...args);
const all = (...args) => require('../db').all(...args);

const letterFor = (type) => (type === 'service' ? 'S' : (type === 'fabrication' ? 'F' : 'R'));

/**
 * The next number for this kind of card.
 * @param {string} type  'repair' | 'service'
 * @param {Date} [when]  the day it is being raised (injectable so the year rollover is testable)
 */
function nextJobNo(type, when = new Date()) {
  const year = when.getFullYear();
  const month = when.getMonth() + 1;
  const letter = letterFor(type);

  const rows = all('SELECT job_no FROM job_cards WHERE job_no LIKE ?', `${year}/%/${letter}/%`);
  let seq = firstSequence(rows, year, letter);
  let no = `${year}/${month}/${letter}/${seq}`;
  while (get('SELECT 1 AS x FROM job_cards WHERE job_no = ?', no)) {
    no = `${year}/${month}/${letter}/${++seq}`;
  }
  return no;
}

function firstSequence(rows, year, letter) {
  let max = 0;
  for (const r of rows) {
    const parts = String(r.job_no).split('/');
    // LIKE is a blunt filter — "%" would happily match 2026/9/RX/4. Check the shape properly.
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
  // Call inside the insert transaction so concurrent creates and continuations share the counter.
  if (repo.client === 'postgres') {
    await repo.get('SELECT pg_advisory_xact_lock(hashtext(?))', `job-number:${repo.schema}:${year}:${letter}`);
  }
  const rows = await repo.all('SELECT job_no FROM job_cards WHERE job_no LIKE ?', `${year}/%/${letter}/%`);
  let seq = firstSequence(rows, year, letter);
  let no = `${year}/${month}/${letter}/${seq}`;
  while (await repo.get('SELECT 1 AS x FROM job_cards WHERE job_no = ?', no)) {
    no = `${year}/${month}/${letter}/${++seq}`;
  }
  return no;
}

module.exports = { nextJobNo, nextJobNoAsync, letterFor };
