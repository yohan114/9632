'use strict';

/**
 * Pure date-interval & meter-coherence helpers shared by PostgreSQL 16+
 * site summary billing and breakdown/plan engines.
 */

const MAX_PER_DAY = { KM: 1500, HOURS: 24 };

function addIsoDays(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function mergeDateIntervals(intervals) {
  if (!intervals.length) return [];
  const sorted = [...intervals].sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
  const merged = [{ start: sorted[0].start, end: sorted[0].end }];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    const prev = merged[merged.length - 1];
    const nextDayAfterPrev = addIsoDays(prev.end, 1);
    if (cur.start <= nextDayAfterPrev) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else {
      merged.push({ start: cur.start, end: cur.end });
    }
  }
  return merged;
}

/**
 * Subtract merged `excludeIntervals` from merged `stayIntervals`.
 * Used so only the breakdown days get zeroed out while active days before/after remain intact.
 */
function subtractDateIntervals(stayIntervals, excludeIntervals) {
  if (!stayIntervals.length || !excludeIntervals.length) return [...stayIntervals];
  let current = stayIntervals.map((x) => ({ start: x.start, end: x.end }));
  for (const ex of excludeIntervals) {
    const next = [];
    for (const seg of current) {
      if (ex.end < seg.start || ex.start > seg.end) {
        next.push(seg);
        continue;
      }
      if (ex.start > seg.start) {
        const beforeEnd = addIsoDays(ex.start, -1);
        if (beforeEnd >= seg.start) next.push({ start: seg.start, end: beforeEnd });
      }
      if (ex.end < seg.end) {
        const afterStart = addIsoDays(ex.end, 1);
        if (afterStart <= seg.end) next.push({ start: afterStart, end: seg.end });
      }
    }
    current = next;
  }
  return current;
}

function coherentMeterDelta(readings, meterType) {
  if (!Array.isArray(readings) || readings.length < 2) return null;
  const perDay = MAX_PER_DAY[String(meterType || '').toUpperCase()] || MAX_PER_DAY.HOURS;

  const normalized = readings
    .map((r) => ({
      value: Number(r.value),
      ts: Date.parse(
        String(r.date).length === 10
          ? `${r.date}T12:00:00Z`
          : String(r.date).replace(' ', 'T') + (String(r.date).includes('Z') || String(r.date).includes('+') ? '' : 'Z')
      ),
    }))
    .filter((r) => Number.isFinite(r.value) && r.value > 0 && Number.isFinite(r.ts))
    .sort((a, b) => a.ts - b.ts);

  if (normalized.length < 2) return null;

  let total = 0;
  let accepted = 0;
  for (let i = 1; i < normalized.length; i++) {
    const step = normalized[i].value - normalized[i - 1].value;
    if (step < 0) continue;
    if (step === 0 && normalized[i].ts === normalized[i - 1].ts) continue;
    const spanDays = Math.max(1, (normalized[i].ts - normalized[i - 1].ts) / 86400000);
    if (step > perDay * spanDays) continue;
    total += step;
    accepted++;
  }

  return accepted > 0 ? Math.round(total * 100) / 100 : null;
}

module.exports = {
  MAX_PER_DAY,
  addIsoDays,
  mergeDateIntervals,
  subtractDateIntervals,
  coherentMeterDelta,
};
