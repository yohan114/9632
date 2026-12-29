'use strict';

/**
 * Hydraulic Subsystem Data Layer — PostgreSQL 16+ (`hydraulic` schema).
 *
 * Translates Hydraulic PascalCase identifiers and helper expressions to PostgreSQL
 * while executing all queries and multi-statement ACID transactions on the shared
 * PostgreSQL pool (`src/db/runtime.js`).
 */

const { runtimeDb } = require('../db/runtime');

function translateHydraulicSql(sql, meta) {
  let out = String(sql || '')
    .replace(/\bNow\s*\(\s*\)/gi, 'NOW()')
    .replace(/\bdatetime\(\s*'now'\s*(?:,\s*'localtime'\s*)?\)/gi, 'NOW()')
    .replace(/\bdate\(\s*'now'\s*(?:,\s*'localtime'\s*)?\)/gi, 'CURRENT_DATE')
    .replace(/\bIFNULL\s*\(/gi, 'COALESCE(')
    .replace(/\bstrftime\s*\(\s*'%Y-%m'\s*,\s*([^)]+)\)/gi, "TO_CHAR(CAST($1 AS TIMESTAMP), 'YYYY-MM')")
    .replace(/\bstrftime\s*\(\s*'%Y-%m-%d'\s*,\s*([^)]+)\)/gi, "TO_CHAR(CAST($1 AS TIMESTAMP), 'YYYY-MM-DD')");

  const KEYWORDS = new Set([
    'select', 'from', 'where', 'join', 'left', 'right', 'inner', 'outer', 'cross', 'on', 'as', 'and', 'or', 'not',
    'in', 'is', 'null', 'true', 'false', 'order', 'by', 'group', 'having', 'limit', 'offset', 'asc', 'desc',
    'distinct', 'case', 'when', 'then', 'else', 'end', 'count', 'sum', 'avg', 'min', 'max', 'coalesce', 'round',
    'cast', 'like', 'ilike', 'between', 'exists', 'union', 'all', 'insert', 'into', 'values', 'update', 'set',
    'delete', 'create', 'table', 'if', 'returning', 'conflict', 'do', 'nothing', 'now', 'current_date',
    'current_timestamp', 'to_char', 'timestamp', 'numeric', 'decimal', 'text', 'varchar', 'integer', 'int', 'bigint', 'real', 'float', 'boolean', 'double', 'precision',
    'date', 'substr', 'substring', 'upper', 'lower', 'trim', 'length', 'abs', 'replace', 'nullif', 'with',
    'for', 'of', 'nowait', 'skip', 'locked', 'key',
  ]);

  // Track mixed-case SQL aliases declared with `AS Alias` so later ORDER BY / GROUP BY references preserve case in PostgreSQL.
  const mixedAliases = new Map();
  const aliasScan = out.replace(/'(?:''|[^'])*'/g, "''");
  for (const m of aliasScan.matchAll(/\bAS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi)) {
    const a = m[1];
    const al = a.toLowerCase();
    if (/[A-Z]/.test(a) && !KEYWORDS.has(al)) mixedAliases.set(al, a);
  }

  // Tokenize skipping single-quoted strings and double-quoted identifiers
  const tableCtx = new Set(['from', 'join', 'into', 'update']);
  let res = '';
  let i = 0;
  let prevWord = '';
  let inForClause = false;
  let afterDot = false;
  while (i < out.length) {
    const ch = out[i];
    if (ch === "'" || ch === '"') {
      const q = ch;
      let j = i + 1;
      while (j < out.length) {
        if (out[j] === q) {
          if (out[j + 1] === q) { j += 2; continue; }
          j++;
          break;
        }
        j++;
      }
      res += out.slice(i, j);
      afterDot = false;
      i = j;
      continue;
    }
    if (ch === '[') {
      const end = out.indexOf(']', i + 1);
      if (end > i + 1) {
        const inner = out.slice(i + 1, end).trim();
        const low = inner.toLowerCase();
        const resolved = meta.exactColumns.has(inner) ? inner : (meta.columns.get(low) || meta.tables.get(low) || inner);
        res += `"${resolved}"`;
        prevWord = low;
        afterDot = false;
        i = end + 1;
        continue;
      }
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < out.length && /[A-Za-z0-9_]/.test(out[j])) j++;
      const tok = out.slice(i, j);
      const low = tok.toLowerCase();
      const nextCh = out[j];
      if (!afterDot && low === 'for') inForClause = true;
      else if (!afterDot && (low === 'select' || low === 'from' || low === 'where')) inForClause = false;

      if (!afterDot && !inForClause && tableCtx.has(prevWord) && meta.tables.has(low)) {
        res += `"hydraulic"."${meta.tables.get(low)}"`;
      } else if (!afterDot && prevWord === 'as' && !KEYWORDS.has(low)) {
        res += /[A-Z]/.test(tok) ? `"${tok}"` : tok;
      } else if (!afterDot && nextCh === '.' && meta.tables.has(low)) {
        res += `"${meta.tables.get(low)}"`;
      } else if (afterDot && meta.columns.has(low)) {
        res += `"${meta.exactColumns.has(tok) ? tok : meta.columns.get(low)}"`;
      } else if (!afterDot && !KEYWORDS.has(low) && nextCh !== '(' && nextCh !== '.' && meta.columns.has(low) && !meta.tables.has(low)) {
        res += `"${meta.exactColumns.has(tok) ? tok : meta.columns.get(low)}"`;
      } else if (!afterDot && !KEYWORDS.has(low) && nextCh !== '(' && nextCh !== '.' && mixedAliases.has(low) && !meta.tables.has(low)) {
        res += `"${mixedAliases.get(low)}"`;
      } else {
        res += tok;
      }
      prevWord = low;
      afterDot = false;
      i = j;
      continue;
    }
    if (ch === '.') afterDot = true;
    else if (!/\s/.test(ch)) {
      afterDot = false;
      if (ch === ';') inForClause = false;
      if (ch !== '(') prevWord = '';
    }
    res += ch;
    i++;
  }
  return res;
}

const NUMERIC_ALIAS_RE = /(?:id|qty|quantity|rate|price|cost|amount|total|paid|balance|debit|credit|count|cnt|hours|length|margin|profit|gap|discount|tax|subtotal|vat|sscl|warranty|internal|labour|active|enabled|level|days|jobs|no_count|roundoff)$/i;

function coerceNumericRows(rows, meta) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    for (const [k, v] of Object.entries(row)) {
      if (typeof v !== 'string' || v === '') continue;
      const kl = k.toLowerCase();
      if (meta.numericColumns.has(kl) || (NUMERIC_ALIAS_RE.test(k) && /^-?\d+(?:\.\d+)?$/.test(v))) {
        const n = Number(v);
        if (Number.isFinite(n)) row[k] = n;
      }
    }
  }
  return rows;
}

function prepareHydraulicExecuteSql(sql, meta) {
  let translated = translateHydraulicSql(sql, meta);
  if (/^\s*INSERT\s+INTO\s+"hydraulic"\."([^"]+)"/i.test(translated) && !/\bRETURNING\b/i.test(translated)) {
    const m = /^\s*INSERT\s+INTO\s+"hydraulic"\."([^"]+)"/i.exec(translated);
    const pk = m && meta.pks.get(m[1].toLowerCase());
    if (pk) {
      translated = `${translated.replace(/;\s*$/, '')} RETURNING "${pk}" AS id`;
    }
  }
  return translated;
}

function normalizeExecResult(res) {
  if (res && typeof res.lastInsertRowid === 'string' && /^\d+$/.test(res.lastInsertRowid)) {
    const n = Number(res.lastInsertRowid);
    if (Number.isSafeInteger(n)) return { ...res, lastInsertRowid: n };
  }
  return res;
}

let metaPromise = null;
async function loadHydraulicMeta() {
  if (!metaPromise) {
    metaPromise = (async () => {
      const db = runtimeDb();
      const [rows, pkRows] = await Promise.all([
        db.all(`SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'hydraulic'`),
        db.all(`
          SELECT kcu.table_name, kcu.column_name
            FROM information_schema.table_constraints tc
            JOIN information_schema.key_column_usage kcu
              ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
           WHERE tc.table_schema = 'hydraulic' AND tc.constraint_type = 'PRIMARY KEY' AND kcu.ordinal_position = 1
        `),
      ]);
      const tables = new Map();
      const columns = new Map();
      const exactColumns = new Set();
      const numericColumns = new Set();
      const pks = new Map();
      const NUM_TYPES = new Set(['bigint', 'integer', 'smallint', 'numeric', 'real', 'double precision']);
      for (const r of rows) {
        tables.set(String(r.table_name).toLowerCase(), String(r.table_name));
        columns.set(String(r.column_name).toLowerCase(), String(r.column_name));
        exactColumns.add(String(r.column_name));
        if (NUM_TYPES.has(String(r.data_type || '').toLowerCase())) {
          numericColumns.add(String(r.column_name).toLowerCase());
        }
      }
      for (const p of pkRows) {
        pks.set(String(p.table_name).toLowerCase(), String(p.column_name));
      }
      return { tables, columns, exactColumns, numericColumns, pks };
    })().catch((err) => {
      metaPromise = null;
      throw err;
    });
  }
  return metaPromise;
}

const pgConn = {
  client: 'postgres',
  supportsAdvisoryLock: true,
  dbPath: 'postgres://hydraulic',
  translateHydraulicSql,
  resetMetaCache() { metaPromise = null; },
  async query(sql, params = []) {
    const meta = await loadHydraulicMeta();
    const translated = translateHydraulicSql(sql, meta);
    const rows = await runtimeDb().withSchema('hydraulic').all(translated, params);
    return coerceNumericRows(rows, meta);
  },
  async execute(sql, params = []) {
    const meta = await loadHydraulicMeta();
    const translated = prepareHydraulicExecuteSql(sql, meta);
    return normalizeExecResult(await runtimeDb().withSchema('hydraulic').run(translated, params));
  },
  async withTransaction(fn) {
    const meta = await loadHydraulicMeta();
    return runtimeDb().withSchema('hydraulic').withTransaction(async (tx) => {
      const txConn = {
        client: 'postgres',
        supportsAdvisoryLock: true,
        async query(sql, params = []) {
          const translated = translateHydraulicSql(sql, meta);
          const rows = await tx.all(translated, params);
          return coerceNumericRows(rows, meta);
        },
        async execute(sql, params = []) {
          const translated = prepareHydraulicExecuteSql(sql, meta);
          return normalizeExecResult(await tx.run(translated, params));
        },
      };
      return fn(txConn);
    });
  },
  close: () => {},
};

module.exports = pgConn;
