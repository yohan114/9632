// Currency, date, and math formatting utilities

export function round2(value: number | string | null | undefined): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  const snapped = Number(n.toPrecision(15));
  const base = Number.isFinite(snapped) ? snapped : n;
  const shifted = Number(`${base}e2`);
  if (!Number.isFinite(shifted)) return Math.round(base * 100) / 100;
  const rounded = Math.sign(shifted) * Math.round(Math.abs(shifted));
  const result = Number(`${rounded}e-2`);
  return Object.is(result, -0) ? 0 : result;
}

export function formatLKR(value: number | string | null | undefined): string {
  const n = round2(value);
  return 'Rs. ' + n.toLocaleString('en-LK', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export const COLOMBO_TIMEZONE = 'Asia/Colombo';

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function getColomboDateParts(date: Date = new Date()): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: COLOMBO_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const year = Number(parts.find((p) => p.type === 'year')?.value || date.getUTCFullYear());
  const month = Number(parts.find((p) => p.type === 'month')?.value || (date.getUTCMonth() + 1));
  const day = Number(parts.find((p) => p.type === 'day')?.value || date.getUTCDate());
  return { year, month, day };
}

export function getColomboToday(date: Date = new Date()): string {
  const { year, month, day } = getColomboDateParts(date);
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function getColomboMonthRange(date: Date = new Date()): { from: string; to: string } {
  const { year, month } = getColomboDateParts(date);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const ym = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
  return {
    from: `${ym}-01`,
    to: `${ym}-${String(lastDay).padStart(2, '0')}`,
  };
}

export function formatDate(dateStr: string | null | undefined): string {
  if (!dateStr) return '—';
  const raw = String(dateStr).trim();
  const dateOnly = DATE_ONLY_RE.exec(raw);
  if (dateOnly) {
    const [, y, m, d] = dateOnly;
    return new Date(Date.UTC(Number(y), Number(m) - 1, Number(d))).toLocaleDateString('en-GB', {
      timeZone: 'UTC',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
  }
  try {
    const d = new Date(raw);
    if (isNaN(d.getTime())) return raw.slice(0, 10);
    return d.toLocaleDateString('en-GB', {
      timeZone: COLOMBO_TIMEZONE,
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
  } catch {
    return raw.slice(0, 10);
  }
}

export function formatDateTime(dateStr: string | null | undefined): string {
  if (!dateStr) return '—';
  try {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return String(dateStr);
    return d.toLocaleString('en-GB', {
      timeZone: COLOMBO_TIMEZONE,
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return String(dateStr);
  }
}
