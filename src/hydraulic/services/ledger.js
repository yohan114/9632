'use strict';

/**
 * Ledger persistence — the only path by which anything reaches the books (PostgreSQL 16+).
 *
 * Every posting goes through {@link postEntryAsync}, which enforces:
 *   1. the entry must balance (lib/ledger.js validateEntry),
 *   2. every account must exist in the chart and be active,
 *   3. the period must be open,
 *   4. the whole entry is written in ONE ACID transaction,
 *   5. a source event posts at most once (idempotent).
 *
 * Journals are never edited or deleted. Corrections post mirror reversals via
 * {@link reverseEntryAsync} and record an immutable row in `audit_reversal_log`.
 */

const connection = require('../db');
const money = require('../lib/money');
const ledger = require('../lib/ledger');

class LedgerError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'LedgerError';
    this.httpStatus = status;
  }
}

async function accountsAsync(tx = null) {
  const conn = tx || connection;
  const rows = await conn.query('SELECT AccountID, Code, Name, Type, Active FROM Accounts');
  return new Map(rows.map((r) => [String(r.Code), r]));
}

async function nextEntryNoAsync(tx, period) {
  if (tx && tx.supportsAdvisoryLock) {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext(?))', [`hydraulic:journal_entry_no:${String(period)}`]);
  }
  const rows = await tx.query('SELECT EntryNo FROM JournalEntries WHERE Period = ?', [period]);
  let maxSeq = 0;
  for (const r of rows) {
    const m = /(\d+)$/.exec(String(r.EntryNo || ''));
    if (m) {
      const n = Number(m[1]);
      if (n > maxSeq) maxSeq = n;
    }
  }
  return `JV/${period}/${String(maxSeq + 1).padStart(4, '0')}`;
}

async function periodStatusAsync(period, tx = null) {
  const conn = tx || connection;
  const rows = await conn.query('SELECT Status FROM Periods WHERE Period = ?', [String(period)]);
  return rows[0] ? rows[0].Status : 'open';
}

async function isPostedAsync(sourceType, sourceID, tx = null) {
  const conn = tx || connection;
  const rows = await conn.query(`
    SELECT JournalID FROM JournalEntries
    WHERE SourceType = ? AND SourceID = ? AND ReversalOf IS NULL
      AND JournalID NOT IN (SELECT ReversalOf FROM JournalEntries WHERE ReversalOf IS NOT NULL)
  `, [String(sourceType), String(sourceID)]);
  return rows[0] ? Number(rows[0].JournalID) : null;
}

async function postEntryAsync(entry, tx = null) {
  const date = String((entry && entry.date) || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new LedgerError(`Invalid posting date: ${entry && entry.date}`);
  const period = ledger.periodOf(date);

  const check = ledger.validateEntry(entry.lines);
  if (!check.ok) throw new LedgerError(check.error);

  const runWork = async (c) => {
    const chart = await accountsAsync(c);
    for (const line of check.lines) {
      const acct = chart.get(String(line.accountCode));
      if (!acct) throw new LedgerError(`Account ${line.accountCode} is not in the chart of accounts`);
      if (acct.Active === false || acct.Active === 0) throw new LedgerError(`Account ${line.accountCode} (${acct.Name}) is inactive`);
    }

    if (!entry.allowClosedPeriod && (await periodStatusAsync(period, c)) === 'closed') {
      throw new LedgerError(`Period ${period} is closed — post the correction to an open period instead`);
    }

    if (entry.sourceType && entry.sourceID != null && !entry.reversalOf) {
      if (c && c.supportsAdvisoryLock) {
        await c.query(
          'SELECT pg_advisory_xact_lock(hashtext(?))',
          [`hydraulic:journal_source:${String(entry.sourceType)}:${String(entry.sourceID)}`]
        );
      }
      const dupRows = await c.query(`
        SELECT JournalID, EntryNo FROM JournalEntries
        WHERE SourceType = ? AND SourceID = ? AND ReversalOf IS NULL
          AND JournalID NOT IN (SELECT ReversalOf FROM JournalEntries WHERE ReversalOf IS NOT NULL)
      `, [String(entry.sourceType), String(entry.sourceID)]);
      if (dupRows[0]) {
        return {
          journalId: Number(dupRows[0].JournalID),
          entryNo: dupRows[0].EntryNo,
          period,
          debit: check.debit,
          credit: check.credit,
          alreadyPosted: true,
        };
      }
    }

    const entryNo = await nextEntryNoAsync(c, period);
    const info = await c.execute(
      `INSERT INTO JournalEntries (EntryNo, EntryDate, Period, Memo, SourceType, SourceID, PostedAt, PostedBy, ReversalOf)
       VALUES (?, ?, ?, ?, ?, ?, NOW(), ?, ?)`,
      [
        entryNo,
        date,
        period,
        entry.memo || null,
        entry.sourceType || null,
        entry.sourceID != null ? String(entry.sourceID) : null,
        entry.postedBy || null,
        entry.reversalOf ? Number(entry.reversalOf) : null,
      ]
    );
    const journalId = Number(info.lastInsertRowid);
    for (const l of check.lines) {
      await c.execute(
        `INSERT INTO JournalLines (JournalID, AccountID, Debit, Credit, Memo, CustomerID, SupplierID)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          journalId,
          Number(chart.get(String(l.accountCode)).AccountID),
          l.debit,
          l.credit,
          l.memo || null,
          l.customerId ? Number(l.customerId) : null,
          l.supplierId ? Number(l.supplierId) : null,
        ]
      );
    }
    return { journalId, entryNo, period, debit: check.debit, credit: check.credit, alreadyPosted: false };
  };

  if (tx) return runWork(tx);
  return connection.withTransaction(runWork);
}

async function logAuditReversalAsync(params = {}, tx = null) {
  const conn = tx || connection;
  const originalJournalId = Number(params.originalJournalId || 0);
  const reversalJournalId = params.reversalJournalId != null ? Number(params.reversalJournalId) : null;
  const originalEntryDate = String(params.originalEntryDate || '').slice(0, 10);
  const reversalDate = new Date().toISOString().slice(0, 10);
  const user = String(params.user || params.postedBy || 'system').trim();
  const reason = String(params.reason || params.memo || 'T31 reversal').trim();
  const sourceType = params.sourceType ? String(params.sourceType) : null;
  const sourceId = params.sourceId != null ? String(params.sourceId) : null;
  const metadata = params.metadata
    ? (typeof params.metadata === 'string' ? params.metadata : JSON.stringify(params.metadata))
    : null;

  try {
    const info = await conn.execute(
      `INSERT INTO audit_reversal_log
         (OriginalJournalID, ReversalJournalID, OriginalEntryDate, ReversalDate, ReversalUser, Reason, SourceType, SourceID, Metadata, CreatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [originalJournalId, reversalJournalId, originalEntryDate, reversalDate, user, reason, sourceType, sourceId, metadata]
    );
    return { logId: Number(info.lastInsertRowid), originalJournalId, reversalJournalId, originalEntryDate, user, reason, sourceType, sourceId };
  } catch (err) {
    console.error('Failed to write to audit_reversal_log (PG):', err.message);
    return null;
  }
}

async function reverseEntryAsync(journalId, opts = {}, tx = null) {
  const jid = Number(journalId);
  const runWork = async (c) => {
    const origRows = await c.query('SELECT * FROM JournalEntries WHERE JournalID = ? FOR UPDATE', [jid]);
    const original = origRows[0];
    if (!original) throw new LedgerError(`Journal ${jid} not found`, 404);

    const already = await c.query('SELECT JournalID FROM JournalEntries WHERE ReversalOf = ?', [jid]);
    if (already[0]) {
      const err = new LedgerError(`Journal ${original.EntryNo} has already been reversed`, 409);
      err.code = 'ALREADY_REVERSED';
      throw err;
    }

    const lines = await c.query(`
      SELECT a.Code AS accountCode, l.Debit, l.Credit, l.Memo, l.CustomerID, l.SupplierID
        FROM JournalLines l
        JOIN Accounts a ON a.AccountID = l.AccountID
       WHERE l.JournalID = ?
    `, [jid]);

    const rev = await postEntryAsync({
      date: opts.date || String(original.EntryDate || '').slice(0, 10),
      memo: opts.memo || `Reversal of ${original.EntryNo}${original.Memo ? ` — ${original.Memo}` : ''}`,
      sourceType: original.SourceType ? `${original.SourceType}:reversal` : null,
      sourceID: original.SourceID,
      postedBy: opts.postedBy,
      reversalOf: jid,
      allowClosedPeriod: opts.allowClosedPeriod,
      lines: lines.map((l) => ({
        accountCode: l.accountCode || l.accountcode,
        debit: money.round2(l.Credit),
        credit: money.round2(l.Debit),
        memo: l.Memo,
        customerId: l.CustomerID,
        supplierId: l.SupplierID,
      })),
    }, c);

    await logAuditReversalAsync({
      originalJournalId: jid,
      reversalJournalId: rev.journalId,
      originalEntryDate: original.EntryDate,
      user: opts.postedBy || 'system',
      reason: opts.reason || opts.memo || `T31 Reversal of journal ${original.EntryNo}`,
      sourceType: original.SourceType,
      sourceId: original.SourceID,
      metadata: {
        originalEntryNo: original.EntryNo,
        reversalEntryNo: rev.entryNo,
        debit: rev.debit,
        credit: rev.credit,
        period: rev.period,
        reversalOf: jid,
      },
    }, c);

    return rev;
  };

  if (tx) return runWork(tx);
  return connection.withTransaction(runWork);
}

async function accountTotalsAsync(range = {}) {
  const where = ['1=1'];
  const params = [];
  if (range.from) { where.push('j.EntryDate >= ?'); params.push(String(range.from).slice(0, 10)); }
  if (range.to) { where.push('j.EntryDate <= ?'); params.push(`${String(range.to).slice(0, 10)} 23:59:59`); }

  const rows = await connection.query(`
    SELECT a.Code AS code, a.Name AS name,
           ROUND(COALESCE(SUM(CASE WHEN j.JournalID IS NOT NULL THEN l.Debit ELSE 0 END), 0), 2) AS debit,
           ROUND(COALESCE(SUM(CASE WHEN j.JournalID IS NOT NULL THEN l.Credit ELSE 0 END), 0), 2) AS credit
      FROM Accounts a
      LEFT JOIN JournalLines l ON l.AccountID = a.AccountID
      LEFT JOIN JournalEntries j ON j.JournalID = l.JournalID AND ${where.join(' AND ')}
     GROUP BY a.AccountID, a.Code, a.Name
    HAVING COALESCE(SUM(CASE WHEN j.JournalID IS NOT NULL THEN l.Debit ELSE 0 END), 0) <> 0
        OR COALESCE(SUM(CASE WHEN j.JournalID IS NOT NULL THEN l.Credit ELSE 0 END), 0) <> 0
     ORDER BY a.Code
  `, params);
  return rows.map((r) => ({
    code: r.code,
    name: r.name,
    debit: money.round2(r.debit),
    credit: money.round2(r.credit),
  }));
}

async function accountLedgerAsync(code, range = {}) {
  const chart = await accountsAsync();
  const acct = chart.get(String(code));
  if (!acct) throw new LedgerError(`Account ${code} is not in the chart of accounts`, 404);

  const where = ['l.AccountID = ?'];
  const params = [Number(acct.AccountID)];
  if (range.from) { where.push('j.EntryDate >= ?'); params.push(String(range.from).slice(0, 10)); }
  if (range.to) { where.push('j.EntryDate <= ?'); params.push(`${String(range.to).slice(0, 10)} 23:59:59`); }

  const rows = await connection.query(`
    SELECT j.EntryNo, j.EntryDate, j.Memo AS entryMemo, j.SourceType, j.SourceID,
           l.Debit, l.Credit, l.Memo AS lineMemo
      FROM JournalLines l
      JOIN JournalEntries j ON j.JournalID = l.JournalID
     WHERE ${where.join(' AND ')}
     ORDER BY j.EntryDate, j.JournalID, l.LineID
  `, params);

  let running = 0;
  const lines = rows.map((r) => {
    running = money.round2(running + ledger.signedBalance(acct.Type, r.Debit, r.Credit));
    const em = r.entryMemo || r.entrymemo || null;
    const lm = r.lineMemo || r.linememo || null;
    const combinedMemo = em && lm && em !== lm ? `${em} (${lm})` : (em || lm || '—');
    return {
      entryNo: r.EntryNo,
      date: r.EntryDate,
      memo: combinedMemo,
      entryMemo: em,
      lineMemo: lm,
      sourceType: r.SourceType,
      sourceId: r.SourceID,
      debit: money.round2(r.Debit),
      credit: money.round2(r.Credit),
      balance: running,
    };
  });
  return { account: { code: acct.Code, name: acct.Name, type: acct.Type }, lines, entries: lines, closing: running, closingBalance: running };
}

async function monthlyProfitAndLossAsync(range = {}) {
  const where = ['1=1'];
  const params = [];
  if (range.from) { where.push('j.EntryDate >= ?'); params.push(String(range.from).slice(0, 10)); }
  if (range.to) { where.push('j.EntryDate <= ?'); params.push(`${String(range.to).slice(0, 10)} 23:59:59`); }

  const rows = await connection.query(`
    SELECT j.Period AS period, a.Type AS type, a.Code AS code,
           ROUND(SUM(l.Debit), 2) AS debit, ROUND(SUM(l.Credit), 2) AS credit
      FROM JournalLines l
      JOIN JournalEntries j ON j.JournalID = l.JournalID
      JOIN Accounts a ON a.AccountID = l.AccountID
     WHERE ${where.join(' AND ')}
     GROUP BY j.Period, a.AccountID, a.Type, a.Code
     ORDER BY j.Period
  `, params);

  const CASH = new Set(['1110', '1120']);
  const byPeriod = new Map();
  for (const r of rows) {
    const pKey = r.period || 'unknown';
    if (!byPeriod.has(pKey)) {
      byPeriod.set(pKey, { period: pKey, revenue: 0, cogs: 0, expenses: 0, cashIn: 0, cashOut: 0 });
    }
    const p = byPeriod.get(pKey);
    const signed = ledger.signedBalance(r.type, r.debit, r.credit);
    if (r.type === ledger.TYPE.INCOME) p.revenue = money.round2(p.revenue + signed);
    else if (r.type === ledger.TYPE.COST_OF_SALES) p.cogs = money.round2(p.cogs + signed);
    else if (r.type === ledger.TYPE.EXPENSE) p.expenses = money.round2(p.expenses + signed);

    if (CASH.has(String(r.code))) {
      p.cashIn = money.round2(p.cashIn + money.num(r.debit));
      p.cashOut = money.round2(p.cashOut + money.num(r.credit));
    }
  }

  return [...byPeriod.values()]
    .map((p) => {
      const grossProfit = money.round2(p.revenue - p.cogs);
      const netProfit = money.round2(grossProfit - p.expenses);
      return {
        ...p,
        grossProfit,
        netProfit,
        marginPct: ledger.pctOf(netProfit, p.revenue),
        cashNet: money.round2(p.cashIn - p.cashOut),
      };
    })
    .sort((a, b) => b.period.localeCompare(a.period));
}

async function reversalLogsAsync({ sourceId = null, limit = 50 } = {}) {
  const max = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
  try {
    if (sourceId) {
      return await connection.query(
        'SELECT * FROM audit_reversal_log WHERE SourceID = ? ORDER BY LogID DESC LIMIT ?',
        [String(sourceId), max]
      );
    }
    return await connection.query('SELECT * FROM audit_reversal_log ORDER BY LogID DESC LIMIT ?', [max]);
  } catch (_) {
    return connection.query('SELECT * FROM JournalEntries WHERE ReversalOf IS NOT NULL ORDER BY JournalID DESC LIMIT ?', [max]);
  }
}

module.exports = {
  LedgerError,
  nextEntryNoAsync,
  postEntryAsync, reverseEntryAsync, logAuditReversalAsync,
  accountTotalsAsync, accountLedgerAsync, monthlyProfitAndLossAsync,
  isPostedAsync, periodStatusAsync, reversalLogsAsync,
};
