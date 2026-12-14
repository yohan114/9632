'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');

const schemaDir = path.join(__dirname, '..', 'src', 'db');
const output = path.join(schemaDir, 'postgres_schema.sql');
const schemas = ['core', 'cw', 'mtr', 'hydraulic', 'public'];
const quote = (name) => `"${name.replace(/"/g, '""')}"`;
const literal = (value) => `'${value.replace(/'/g, "''")}'`;
const qualify = (schema, table) => `${quote(schema)}.${quote(table)}`;
const readSchema = (file) => fs.readFileSync(path.join(schemaDir, file), 'utf8');

async function bootstrap(dir) {
  const workshops = path.join(dir, 'workshops');
  fs.mkdirSync(workshops);
  const files = [path.join(dir, 'core.db'), path.join(workshops, 'CW.db'), path.join(workshops, 'MTR.db')];
  // The older fuel extension predates the tracked migrations. Let 055/059/064
  // own their overlapping tables; apply the legacy-only tables before migrating.
  const superseded = new Set(['fuel_prices', 'fuel_requests', 'fuel_issues', 'meter_readings',
    'vehicle_hiring_revenue', 'vehicle_driver_other_costs']);
  files.forEach((file, i) => {
    const db = new Database(file);
    try {
      db.pragma('foreign_keys = OFF');
      db.exec(readSchema(i === 0 ? 'core_schema.sql' : 'ws_schema.sql'));
    } finally { db.close(); }
  });
  const fuel = new Database(':memory:');
  try {
    fuel.pragma('foreign_keys = OFF');
    fuel.exec(readSchema('fuel_schema.sql'));
    const legacy = catalog(fuel).filter((table) => !superseded.has(table.name));
    for (const file of files) {
      const db = new Database(file);
      try {
        db.pragma('foreign_keys = OFF');
        for (const table of legacy) {
          db.exec(table.sql);
          for (const index of table.indexes) if (index.sql) db.exec(index.sql.replace('CREATE INDEX', 'CREATE INDEX IF NOT EXISTS'));
        }
      } finally { db.close(); }
    }
  } finally { fuel.close(); }

  // Initialize the legacy handle first: a few tracked migrations import it.
  const { db: base } = require('../src/db');
  const multidb = require('../src/db/multidb');
  if (!multidb.isMultiDb()) throw new Error('Expected an isolated MULTIDB fixture');
  try {
    const core = multidb.getCoreDb();
    core.prepare("INSERT OR IGNORE INTO workshops(id, code, name, is_default) VALUES (1, 'CW', 'CW', 1)").run();
    core.prepare("INSERT OR IGNORE INTO workshops(id, code, name, is_default) VALUES (2, 'MTR', 'MTR', 0)").run();
    multidb.migrate({ repairForeignKeys: false });
  } finally { base.close(); multidb.getCoreDb().close(); }

  const hydraulic = require('../src/hydraulic/db');
  try {
    const { baseline } = await require('../src/hydraulic/migrate').migrateToLatest(hydraulic, { backup: false });
    if (baseline.failed.length) throw new Error(JSON.stringify(baseline.failed));
  } finally { hydraulic.close(); }
}

function catalog(db) {
  const indexSql = db.prepare('SELECT sql FROM sqlite_schema WHERE type = ? AND name = ?');
  return db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name COLLATE BINARY").all()
    .map((table) => ({
      ...table,
      columns: db.pragma(`table_xinfo(${quote(table.name)})`),
      indexes: db.pragma(`index_list(${quote(table.name)})`).map((index) => ({
        ...index,
        sql: indexSql.get('index', index.name).sql,
        keys: db.pragma(`index_xinfo(${quote(index.name)})`).filter((key) => key.key),
      })).sort((a, b) => (a.name > b.name) - (a.name < b.name)),
      foreignKeys: db.pragma(`foreign_key_list(${quote(table.name)})`),
    }));
}

function loadCatalog() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-pg-schema-'));
  try {
    execFileSync(process.execPath, ['-e', 'require(process.argv[1]).bootstrap(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1; });', __filename, dir], {
      env: { ...process.env, DB_CLIENT: 'sqlite', DATABASE_URL: '', MULTIDB: '1',
        DB_PATH: path.join(dir, 'base.db'), HYDRAULIC_DB: path.join(dir, 'hydraulic.db'),
        BACKUP_DIR: path.join(dir, 'backups'), BACKUP_INTERVAL_MINUTES: '0', NODE_OPTIONS: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const files = ['core.db', 'workshops/CW.db', 'workshops/MTR.db', 'hydraulic.db'];
    const data = Object.fromEntries(files.map((file, i) => {
      const db = new Database(path.join(dir, file), { readonly: true, fileMustExist: true });
      try { return [schemas[i], catalog(db)]; } finally { db.close(); }
    }));
    // Keep the SQLite core ledger for split-db parity and expose the original
    // PostgreSQL Phase 1 ledger in public as well.
    data.public = data.core.filter((table) => table.name === 'idempotency_keys');
    data.core = data.core.filter((table) => table.name !== 'idempotency_keys');
    if (data.public.length !== 1) throw new Error('Missing Phase 1 idempotency table');
    return data;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function generatedExpression(sql, column) {
  const start = new RegExp(`(?:^|[,\\n])\\s*[\\"']?${column.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}[\\"']?\\s+[^,]*?GENERATED\\s+ALWAYS\\s+AS\\s*\\(`, 'i').exec(sql || '');
  if (!start) return null;
  const open = start.index + start[0].lastIndexOf('(');
  let depth = 0;
  for (let i = open; i < sql.length; i++) {
    if (sql[i] === '(') depth++;
    else if (sql[i] === ')' && --depth === 0) return sql.slice(open + 1, i).trim();
  }
  return null;
}

function quoteColumnReferences(sql, columns) {
  const names = new Map(columns.map((column) => [String(column.name).toLowerCase(), column]));
  const keywords = new Set(['and', 'or', 'not', 'null', 'is', 'in', 'like', 'between', 'true', 'false', 'case', 'when', 'then', 'else', 'end', 'as', 'cast', 'coalesce', 'collate']);
  let out = ''; let quoteChar = null;
  for (let i = 0; i < String(sql || '').length;) {
    const ch = sql[i];
    if (quoteChar) {
      out += ch;
      if (ch === quoteChar && sql[i - 1] !== '\\') quoteChar = null;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quoteChar = ch; out += ch; i++; continue; }
    const match = sql.slice(i).match(/^[A-Za-z_][A-Za-z0-9_]*/);
    if (match) {
      const token = match[0];
      const column = names.get(token.toLowerCase());
      out += column && !keywords.has(token.toLowerCase()) ? quote(column.name) : token;
      i += token.length;
      continue;
    }
    out += ch; i++;
  }
  for (const column of columns.filter((c) => isBoolean(String(c.name), c))) {
    const name = quote(column.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`COALESCE\\(\\s*${name}\\s*,\\s*0\\s*\\)`, 'gi'), `COALESCE(${quote(column.name)}, FALSE)`);
    out = out.replace(new RegExp(`COALESCE\\(\\s*${name}\\s*,\\s*1\\s*\\)`, 'gi'), `COALESCE(${quote(column.name)}, TRUE)`);
    out = out.replace(new RegExp(`${name}\\s*=\\s*0\\b`, 'gi'), `${quote(column.name)} = FALSE`);
    out = out.replace(new RegExp(`${name}\\s*=\\s*1\\b`, 'gi'), `${quote(column.name)} = TRUE`);
    out = out.replace(new RegExp(`(COALESCE\\(\\s*${name}\\s*,\\s*(?:FALSE|TRUE)\\s*\\)|${name})\\s*=\\s*0\\b`, 'gi'), '$1 = FALSE');
    out = out.replace(new RegExp(`(COALESCE\\(\\s*${name}\\s*,\\s*(?:FALSE|TRUE)\\s*\\)|${name})\\s*=\\s*1\\b`, 'gi'), '$1 = TRUE');
  }
  return out;
}

function checks(sql, columns = []) {
  const found = [];
  for (const match of String(sql || '').matchAll(/CHECK\s*\(/gi)) {
    const open = match.index + match[0].lastIndexOf('(');
    let depth = 0;
    for (let i = open; i < sql.length; i++) {
      if (sql[i] === '(') depth++;
      else if (sql[i] === ')' && --depth === 0) { found.push(quoteColumnReferences(sql.slice(open + 1, i).trim(), columns)); break; }
    }
  }
  return [...new Set(found)];
}

function isBoolean(name, column) {
  if (!/^(INTEGER|INT|BOOLEAN)$/i.test(column.type || '')) return false;
  if (/_(by|at|reason|id|date|no|count|qty|amount|cents)$/i.test(name)) return false;
  return /^(active|enabled|disabled|deleted|voided|cancelled|is_|has_|can_|allow_|own_store$|auto_|posted_to_|field$|breakdown$|direct_|granted$|paid$|archived$|default$|primary$|verified$|reversed$|locked$|approved$|received$|completed$|external$|taxable$|billable$|is_current$)/i.test(name);
}

function pgType(column) {
  const name = String(column.name).toLowerCase();
  const declared = String(column.type || '').toUpperCase();
  if (name === 'entity_id') return 'TEXT';
  if (isBoolean(name, column)) return 'BOOLEAN';
  if (declared.includes('INT')) return name.endsWith('_cents') || /(^|_)(cents|cent)$/i.test(name) ? 'BIGINT' : 'BIGINT';
  if (declared.includes('REAL') || declared.includes('FLOA') || declared.includes('DOUB') || declared.includes('NUM')) {
    return /(^|_)(amount|cost|price|rate|total|value|revenue|payment|profit|margin)(_|$)/i.test(name)
      ? 'NUMERIC(14,2)' : 'NUMERIC(18,6)';
  }
  if (declared.includes('BLOB')) return 'BYTEA';
  if (/(snapshot|payload|details|changes|report|asset)_?json$|snapshot_json|payload_snapshot/i.test(name)) return 'JSONB';
  if (/(^|_)(created|updated|deleted|approved|requested|reviewed|uploaded|issued|received|completed|cancelled|voided|verified|effective|closed|opened|signed|applied|reported|arrived|working|paid)_at$/i.test(name) || /^(timestamp|at|RequestedAt|CreatedAt|UpdatedAt|LastSeenAt)$/i.test(column.name)) return 'TIMESTAMPTZ';
  if (/(^|_)(date|day)$/i.test(name) || /_date$/i.test(name)) return 'DATE';
  return 'TEXT';
}

function pgDefault(value, type) {
  if (value == null) return '';
  let out = String(value).trim();
  out = out.replace(/^datetime\(\s*'now'(?:\s*,\s*'localtime')?\s*\)$/i, 'CURRENT_TIMESTAMP');
  out = out.replace(/^date\(\s*'now'\s*\)$/i, 'CURRENT_DATE');
  out = out.replace(/^\"([^\"]*)\"$/, "'$1'");
  if (type === 'BOOLEAN' && /^(0|1)$/.test(out)) return out === '1' ? ' DEFAULT TRUE' : ' DEFAULT FALSE';
  if (/^CURRENT_(TIMESTAMP|DATE)$/i.test(out) || /^-?\d+(?:\.\d+)?$/.test(out) || /^NULL$/i.test(out) || /^'.*'$/.test(out)) return ` DEFAULT ${out}`;
  return '';
}

function qualifiedTarget(owner, target, data) {
  if (data[owner].some((t) => t.name === target)) return owner;
  if (data.core.some((t) => t.name === target)) return 'core';
  if (data.cw.some((t) => t.name === target)) return 'cw';
  if (data.mtr.some((t) => t.name === target)) return 'mtr';
  return null;
}

function columnType(schema, table, column, data) {
  const fk = table.foreignKeys.find((item) => item.from === column.name);
  if (!fk) return pgType(column);
  const targetSchema = qualifiedTarget(schema, fk.table, data);
  const target = targetSchema && data[targetSchema].find((item) => item.name === fk.table);
  const targetColumn = target && target.columns.find((item) => item.name === fk.to);
  return targetColumn ? pgType(targetColumn) : pgType(column);
}

function indexSql(index, schema, table, columns = []) {
  if (!index.sql || /^sqlite_autoindex/i.test(index.name)) return null;
  let sql = index.sql.replace(/\s+ON\s+[`\"']?[^`\"'\s(]+[`\"']?\s*\(/i, ` ON ${qualify(schema, table)} (`);
  sql = sql.replace(/^CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?[^\s(]+/i, (_, unique) => `CREATE ${unique || ''}INDEX IF NOT EXISTS ${quote(index.name)}`);
  return `${quoteColumnReferences(sql, columns)};`;
}

function emit(data) {
  const lines = [
    '-- Generated by scripts/generate-pg-schema.js. Do not hand-edit.',
    '-- Source: isolated SQLite bootstrap from canonical schemas and tracked migrations through 091.',
    'CREATE SCHEMA IF NOT EXISTS "core";', 'CREATE SCHEMA IF NOT EXISTS "cw";',
    'CREATE SCHEMA IF NOT EXISTS "mtr";', 'CREATE SCHEMA IF NOT EXISTS "hydraulic";',
    'CREATE SCHEMA IF NOT EXISTS "public";', '',
  ];
  for (const schema of schemas) {
    for (const table of data[schema]) {
      const pk = table.columns.filter((c) => c.pk).sort((a, b) => a.pk - b.pk);
      const defs = table.columns.filter((c) => c.hidden !== 1).map((column) => {
        const type = columnType(schema, table, column, data);
        let def = `${quote(column.name)} ${type}`;
        const generated = generatedExpression(table.sql, column.name);
        if (generated) def += ` GENERATED ALWAYS AS (${generated}) STORED`;
        else if (pk.length === 1 && column.pk && type === 'BIGINT') def += ' GENERATED BY DEFAULT AS IDENTITY';
        if (column.notnull && !column.pk) def += ' NOT NULL';
        def += pgDefault(column.dflt_value, type);
        return def;
      });
      if (pk.length) defs.push(`CONSTRAINT ${quote(`pk_${table.name}`)} PRIMARY KEY (${pk.map((c) => quote(c.name)).join(', ')})`);
      for (const check of checks(table.sql, table.columns)) defs.push(`CONSTRAINT ${quote(`ck_${schema}_${table.name}_${defs.length}`)} CHECK (${check})`);
      lines.push(`CREATE TABLE IF NOT EXISTS ${qualify(schema, table.name)} (\n  ${defs.join(',\n  ')}\n);`, '');
    }
  }
  lines.push('-- Phase 2: idempotent column reconciliation.');
  for (const schema of schemas) for (const table of data[schema]) for (const column of table.columns.filter((c) => c.hidden !== 1)) {
    const type = pgType(column);
    const generated = generatedExpression(table.sql, column.name);
    const definition = `${quote(column.name)} ${type}${generated ? ` GENERATED ALWAYS AS (${generated}) STORED` : ''}${column.notnull ? ' NOT NULL' : ''}${pgDefault(column.dflt_value, type)}`;
    lines.push(`ALTER TABLE ${qualify(schema, table.name)} ADD COLUMN IF NOT EXISTS ${definition};`);
  }
  lines.push('', '-- Phase 2: unique constraints and indexes.');
  for (const schema of schemas) for (const table of data[schema]) for (const index of table.indexes) {
    if (!index.unique || index.origin !== 'u' || !index.keys.length || index.keys.some((k) => !k.name)) continue;
    const name = `uq_${table.name}_${index.name.replace(/^sqlite_autoindex_${table.name}_?/i, '') || index.name}`;
    const columns = index.keys.sort((a, b) => a.seqno - b.seqno).map((k) => quote(k.name)).join(', ');
    lines.push(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = ${literal(name)}) THEN ALTER TABLE ${qualify(schema, table.name)} ADD CONSTRAINT ${quote(name)} UNIQUE (${columns}); END IF; END $$;`);
  }
  for (const schema of schemas) for (const table of data[schema]) for (const index of table.indexes) {
    if (index.origin === 'u' || index.origin === 'pk') continue;
    const sql = indexSql(index, schema, table.name, table.columns);
    if (sql) lines.push(sql);
  }
  lines.push('', '-- Phase 2: cross-schema foreign keys.');
  for (const schema of schemas) for (const table of data[schema]) for (const fk of table.foreignKeys) {
    const targetSchema = qualifiedTarget(schema, fk.table, data);
    if (!targetSchema || !fk.from || !fk.to) continue;
    const name = `fk_${table.name}_${fk.from}_${fk.table}_${fk.to}`;
    const action = fk.on_delete && fk.on_delete !== 'NO ACTION' ? ` ON DELETE ${fk.on_delete}` : '';
    lines.push(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = ${literal(name)}) THEN ALTER TABLE ${qualify(schema, table.name)} ADD CONSTRAINT ${quote(name)} FOREIGN KEY (${quote(fk.from)}) REFERENCES ${qualify(targetSchema, fk.table)} (${quote(fk.to)})${action}; END IF; END $$;`);
  }
  return lines.join('\n');
}

function main() {
  const ddl = emit(loadCatalog());
  fs.writeFileSync(output, ddl, 'utf8');
  console.log(`Generated ${output} (${ddl.split(';').filter((x) => x.trim()).length} statements).`);
}

if (require.main === module) main();
module.exports = { bootstrap, loadCatalog, catalog, emit, pgType, checks, generatedExpression };
