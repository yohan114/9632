'use strict';

/**
 * Historical SQLite -> PostgreSQL 16+ Data Migration & Full Financial Reconciliation Tool.
 *
 * Strictly opens SQLite files READ-ONLY (`readonly: true`) and refuses to overwrite any
 * non-empty PostgreSQL target table.
 *
 * Supported source topologies:
 *   1. Standard MULTIDB directory:
 *        <dir>/core.db
 *        <dir>/workshops/CW.db
 *        <dir>/workshops/MTR.db
 *        <dir>/workshops/<EXTRA>.db   (optional extra workshops, auto-provisioned as schemas)
 *        <dir>/hydraulic.db
 *   2. Monolithic SQLite file (`--monolithic` or `--auto-split` when only `workshopone.db` exists):
 *        Splits a read-only copy into an isolated temp staging directory via `scripts/split_database.js`
 *        without ever touching the source SQLite file.
 *
 * CLI modes:
 *   node scripts/migrate-sqlite-to-pg.js --source=./data --preflight [--uploads=./uploads] [--report=preflight.json]
 *   node scripts/migrate-sqlite-to-pg.js --source=./data --dry-run
 *   node scripts/migrate-sqlite-to-pg.js --source=./data [--timezone=UTC|Asia/Colombo] [--remediate-orphans] [--report=migration.json]
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const { Pool } = require('pg');
const { migratePostgres, seedWorkshopCatalogue, ensureWorkshopSchema } = require('../src/db/postgres_migrate');
const { translatePlaceholders, normalizeSchemaCode } = require('../src/db/adapter');

function isBooleanColumn(name, column) {
  if (!/^(INTEGER|INT|BOOLEAN)$/i.test(column.type || '')) return false;
  if (/_(by|at|reason|id|date|no|count|qty|amount|cents)$/i.test(name)) return false;
  return /^(active|enabled|disabled|deleted|voided|cancelled|is_|has_|can_|allow_|own_store$|auto_|posted_to_|field$|breakdown$|direct_|granted$|paid$|archived$|default$|primary$|verified$|reversed$|locked$|approved$|received$|completed$|external$|taxable$|billable$|is_current$)/i.test(name);
}

function schemaPgType(column) {
  const name = String(column.name).toLowerCase();
  const declared = String(column.type || '').toUpperCase();
  if (name === 'entity_id') return 'TEXT';
  if (isBooleanColumn(name, column)) return 'BOOLEAN';
  if (declared.includes('INT')) return 'BIGINT';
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

const BASE_SCHEMAS = ['core', 'cw', 'mtr', 'hydraulic', 'public'];
const IMPORTS = [
  { file: 'core.db', schema: 'core' },
  { file: path.join('workshops', 'CW.db'), schema: 'cw' },
  { file: path.join('workshops', 'MTR.db'), schema: 'mtr' },
  { file: 'hydraulic.db', schema: 'hydraulic' },
];
const GENESIS_PREV_HASH = '0'.repeat(64);
const BACKUP_FILE_RE = /\.pre-|backup|bak|tmp|corrupt/i;

function quoteIdent(value) { return `"${String(value).replace(/"/g, '""')}"`; }
function qualified(schema, table) { return `${quoteIdent(schema)}.${quoteIdent(table)}`; }
function tableNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => row.name);
}
function tableColumns(db, table) {
  return db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all().map((column) => ({
    ...column,
    pk: Number(column.pk),
    notnull: Number(column.notnull),
  }));
}
function openSqlite(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  db.defaultSafeIntegers(true);
  return db;
}

function decimalCents(value) { return decimalUnits(value, 2); }
function decimalUnits(value, scale = 6) {
  if (value == null || value === '') return 0n;
  const text = String(value).trim().toLowerCase();
  const match = text.match(/^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/);
  if (!match) throw new Error(`Invalid decimal value: ${value}`);
  const sign = match[1] === '-' ? -1n : 1n;
  let digits = `${match[2] || '0'}${match[3] || ''}`;
  let decimalPosition = (match[2] || '0').length + Number(match[4] || 0);
  if (decimalPosition < 0) { digits = `${'0'.repeat(-decimalPosition)}${digits}`; decimalPosition = 0; }
  if (decimalPosition > digits.length) digits = digits.padEnd(decimalPosition, '0');
  const whole = digits.slice(0, decimalPosition) || '0';
  const fraction = digits.slice(decimalPosition);
  const kept = fraction.slice(0, scale).padEnd(scale, '0');
  const rounded = BigInt(kept || '0') + (Number(fraction[scale] || '0') >= 5 ? 1n : 0n);
  return sign * (BigInt(whole) * (10n ** BigInt(scale)) + rounded);
}

function pgType(type) {
  const t = String(type || '').toUpperCase();
  if (t.includes('INT')) return 'BIGINT';
  if (t.includes('REAL') || t.includes('FLOA') || t.includes('DOUB')) return 'NUMERIC(18,6)';
  if (t.includes('BOOL')) return 'BOOLEAN';
  if (t.includes('BLOB')) return 'BYTEA';
  return 'TEXT';
}

function createTableSql(table, columns) {
  const primary = columns.filter((column) => column.pk).sort((a, b) => a.pk - b.pk);
  const defs = columns.map((column) => {
    let definition = `${quoteIdent(column.name)} ${schemaPgType(column)}`;
    if (primary.length === 1 && column.pk && /INT/i.test(column.type || '') && schemaPgType(column) === 'BIGINT') {
      definition += ' GENERATED BY DEFAULT AS IDENTITY';
    } else if (column.notnull && !column.pk) {
      definition += ' NOT NULL';
    }
    return definition;
  });
  if (primary.length) defs.push(`PRIMARY KEY (${primary.map((column) => quoteIdent(column.name)).join(', ')})`);
  return `CREATE TABLE IF NOT EXISTS ${table} (${defs.join(', ')})`;
}

async function ensureSourceShape(client, schema, table, columns) {
  const target = qualified(schema, table);
  const current = await targetColumns(client, schema, table);
  if (!current.size) await client.query(createTableSql(target, columns));
  else {
    for (const column of columns) {
      if (current.has(column.name)) continue;
      const definition = `${quoteIdent(column.name)} ${schemaPgType(column)}`;
      await client.query(`ALTER TABLE ${target} ADD COLUMN ${definition}`);
    }
  }
}

/**
 * Discover source SQLite databases from a file or directory.
 * Preserves canonical order (core, cw, mtr, [extra workshops], hydraulic) while also
 * supporting dynamic extra workshop DBs under `workshops/*.db`.
 */
function sourceFiles(inputPath, opts = {}) {
  const stat = fs.statSync(inputPath);
  if (stat.isFile()) return [{ file: inputPath, schema: 'public' }];
  const found = IMPORTS.map(({ file, schema }) => ({ file: path.join(inputPath, file), schema }))
    .filter((entry) => fs.existsSync(entry.file));

  // Discover any extra workshop DBs (e.g. workshops/GAL.db -> schema `gal`)
  const wsDir = path.join(inputPath, 'workshops');
  if (opts.includeExtraWorkshops !== false && fs.existsSync(wsDir) && fs.statSync(wsDir).isDirectory()) {
    const known = new Set(['cw', 'mtr']);
    for (const name of fs.readdirSync(wsDir).sort()) {
      if (!name.toLowerCase().endsWith('.db')) continue;
      if (BACKUP_FILE_RE.test(name)) continue;
      const base = name.slice(0, -3);
      const schema = normalizeSchemaCode(base);
      if (!schema || known.has(schema) || ['core', 'public', 'hydraulic'].includes(schema)) continue;
      known.add(schema);
      // Insert extra workshops before hydraulic so schema list stays clean
      const hydIdx = found.findIndex((e) => e.schema === 'hydraulic');
      const entry = { file: path.join(wsDir, name), schema, extraWorkshop: true };
      if (hydIdx >= 0) found.splice(hydIdx, 0, entry);
      else found.push(entry);
    }
  }
  return found;
}

/**
 * Resolve production topology from either a MULTIDB directory or a monolithic SQLite DB.
 * When `autoSplit: true` and only a monolithic `workshopone.db` is present, splits a read-only
 * copy into an isolated temporary directory via `scripts/split_database.js`.
 */
function resolveTopology(inputPath, { autoSplit = false, hydraulicFile = null } = {}) {
  const resolved = path.resolve(inputPath);
  const stat = fs.statSync(resolved);
  let tempDir = null;

  const isMonolithicFile = stat.isFile();
  const monolithicCandidate = isMonolithicFile
    ? resolved
    : (['workshopone.db', 'workshopone_merged.db'].map((n) => path.join(resolved, n)).find((p) => fs.existsSync(p)) || null);

  if (!isMonolithicFile) {
    const multiSources = sourceFiles(resolved);
    const hasCore = multiSources.some((s) => s.schema === 'core');
    if (hasCore) {
      return {
        topology: 'multidb',
        sourceDir: resolved,
        sources: multiSources,
        cleanup: () => {},
      };
    }
  }

  if (monolithicCandidate) {
    if (!autoSplit) {
      return {
        topology: 'monolithic',
        monolithicFile: monolithicCandidate,
        sourceDir: isMonolithicFile ? path.dirname(resolved) : resolved,
        sources: [],
        error: `Detected monolithic SQLite database (${monolithicCandidate}) without core.db/workshops split. Pass --auto-split to stage a read-only split into a temporary directory before import.`,
        cleanup: () => {},
      };
    }
    const { splitDatabase } = require('./split_database');
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-monolithic-split-'));
    splitDatabase(monolithicCandidate, tempDir, { dryRun: false });
    const hydCandidate = hydraulicFile
      ? path.resolve(hydraulicFile)
      : path.join(isMonolithicFile ? path.dirname(resolved) : resolved, 'hydraulic.db');
    if (fs.existsSync(hydCandidate)) {
      fs.copyFileSync(hydCandidate, path.join(tempDir, 'hydraulic.db'));
    }
    const stagedSources = sourceFiles(tempDir);
    return {
      topology: 'monolithic-staged',
      monolithicFile: monolithicCandidate,
      sourceDir: tempDir,
      sources: stagedSources,
      cleanup: () => { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {} },
    };
  }

  return {
    topology: 'unknown',
    sourceDir: resolved,
    sources: sourceFiles(resolved),
    cleanup: () => {},
  };
}

function schemasForSources(sources) {
  const set = new Set(BASE_SCHEMAS);
  for (const s of sources || []) {
    if (s && s.schema) set.add(s.schema);
  }
  return [...set];
}

function targetColumnsResult(rows) {
  return new Map(rows.map((row) => [row.column_name, row]));
}

async function targetColumns(client, schema, table) {
  const result = await client.query(
    `SELECT c.column_name, c.data_type, c.udt_name, c.is_generated, c.is_identity
       FROM information_schema.columns c
      WHERE c.table_schema = $1 AND c.table_name = $2
      ORDER BY c.ordinal_position`,
    [schema, table]
  );
  return targetColumnsResult(result.rows);
}

function convertValue(value, target) {
  if (value == null) return null;
  if (value === '' && (
    target.data_type === 'date' ||
    target.data_type.includes('timestamp') ||
    target.data_type === 'numeric' ||
    target.data_type === 'bigint' ||
    target.data_type === 'integer' ||
    target.udt_name === 'bool'
  )) {
    return null;
  }
  if (target.udt_name === 'bool') {
    const text = String(value).trim().toLowerCase();
    if (text === '1' || text === 'true') return true;
    if (text === '0' || text === 'false') return false;
    throw new Error(`Expected a SQLite boolean (0 or 1), got "${value}"`);
  }
  if (target.udt_name === 'jsonb' || target.data_type === 'json') {
    if (typeof value === 'object') return JSON.stringify(value);
    const text = String(value);
    try { JSON.parse(text); return text; } catch { return JSON.stringify(text); }
  }
  if (target.udt_name === 'bytea') return Buffer.isBuffer(value) ? value : Buffer.from(String(value));
  if (target.data_type === 'numeric') return String(value).trim();
  if (target.data_type === 'bigint' || target.data_type === 'integer') {
    const str = String(value).trim();
    if (/^-?\d+\.0+$/.test(str)) return str.replace(/\.0+$/, '');
    return str;
  }
  if (target.data_type === 'date') return String(value).slice(0, 10);
  if (target.data_type.includes('timestamp')) return String(value);
  return value;
}

function insertableColumns(source, targets) {
  return source.filter((column) => {
    const target = targets.get(column.name);
    return target && target.is_generated !== 'ALWAYS';
  }).map((column) => column.name);
}

function targetSchemaFor(schema, table) {
  return schema === 'core' && table === 'idempotency_keys' ? 'public' : schema;
}

async function targetTables(client, schemas = BASE_SCHEMAS) {
  return (await client.query(
    `SELECT schemaname AS schema, tablename AS table
       FROM pg_tables
      WHERE schemaname = ANY($1)
        AND NOT (schemaname = 'public' AND tablename = 'schema_migrations')
      ORDER BY schemaname, tablename`,
    [schemas]
  )).rows;
}

async function resetSequences(client, schemas = BASE_SCHEMAS) {
  const result = await client.query(
    `SELECT n.nspname AS schema, c.relname AS table_name, a.attname AS column_name
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE c.relkind = 'r' AND n.nspname = ANY($1) AND a.attnum > 0 AND NOT a.attisdropped
        AND (a.attidentity <> '' OR pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) IS NOT NULL)
      ORDER BY n.nspname, c.relname`,
    [schemas]
  );
  for (const row of result.rows) {
    const table = qualified(row.schema, row.table_name);
    const { rows: [sequence] } = await client.query(
      `SELECT seqrelid::regclass::text AS name, seqstart, seqmin
         FROM pg_sequence
        WHERE seqrelid = pg_get_serial_sequence($1, $2)::regclass`,
      [table, row.column_name]
    );
    if (!sequence) throw new Error(`No owned sequence for ${table}.${quoteIdent(row.column_name)}`);
    await client.query(
      `SELECT setval($1::regclass, CASE WHEN max_id >= $3::bigint THEN max_id ELSE $2::bigint END,
        COALESCE(max_id >= $3::bigint, false))
         FROM (SELECT MAX(${quoteIdent(row.column_name)}) AS max_id FROM ${table}) AS ids`,
      [sequence.name, sequence.seqstart, sequence.seqmin]
    );
  }
  return result.rows.length;
}

/**
 * Verify every identity/serial sequence cannot collide with any existing imported row.
 */
async function verifySequences(client, schemas = BASE_SCHEMAS) {
  const result = await client.query(
    `SELECT n.nspname AS schema, c.relname AS table_name, a.attname AS column_name
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE c.relkind = 'r' AND n.nspname = ANY($1) AND a.attnum > 0 AND NOT a.attisdropped
        AND (a.attidentity <> '' OR pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) IS NOT NULL)
      ORDER BY n.nspname, c.relname`,
    [schemas]
  );
  const collisions = [];
  for (const row of result.rows) {
    const table = qualified(row.schema, row.table_name);
    const { rows: [seqMeta] } = await client.query(
      `SELECT pg_get_serial_sequence($1, $2) AS seq_name`,
      [table, row.column_name]
    );
    if (!seqMeta || !seqMeta.seq_name) continue;
    const [{ rows: [maxRow] }, { rows: [seqState] }] = await Promise.all([
      client.query(`SELECT MAX(${quoteIdent(row.column_name)})::text AS max_id FROM ${table}`),
      client.query(`SELECT last_value::text AS last_value, is_called FROM ${seqMeta.seq_name}`),
    ]);
    if (maxRow.max_id == null) continue;
    const maxId = BigInt(maxRow.max_id);
    const lastVal = BigInt(seqState.last_value);
    const nextVal = seqState.is_called ? lastVal + 1n : lastVal;
    if (nextVal <= maxId) {
      collisions.push({
        schema: row.schema,
        table: row.table_name,
        column: row.column_name,
        sequence: seqMeta.seq_name,
        maxId: maxId.toString(),
        nextVal: nextVal.toString(),
      });
    }
  }
  return { checked: result.rows.length, collisions };
}

async function verifyForeignKeys(client, schemas = BASE_SCHEMAS) {
  const constraints = await client.query(
    `SELECT fk.oid, child_ns.nspname AS child_schema, child.relname AS child_table,
            parent_ns.nspname AS parent_schema, parent.relname AS parent_table,
            array_agg(child_col.attname::text ORDER BY key.ord) AS child_columns,
            array_agg(parent_col.attname::text ORDER BY key.ord) AS parent_columns
       FROM pg_constraint fk
       JOIN pg_class child ON child.oid = fk.conrelid
       JOIN pg_namespace child_ns ON child_ns.oid = child.relnamespace
       JOIN pg_class parent ON parent.oid = fk.confrelid
       JOIN pg_namespace parent_ns ON parent_ns.oid = parent.relnamespace
       JOIN unnest(fk.conkey, fk.confkey) WITH ORDINALITY AS key(child_attnum, parent_attnum, ord) ON TRUE
       JOIN pg_attribute child_col ON child_col.attrelid = child.oid AND child_col.attnum = key.child_attnum
       JOIN pg_attribute parent_col ON parent_col.attrelid = parent.oid AND parent_col.attnum = key.parent_attnum
      WHERE fk.contype = 'f' AND child_ns.nspname = ANY($1)
      GROUP BY fk.oid, child_ns.nspname, child.relname, parent_ns.nspname, parent.relname`,
    [schemas]
  );
  const violations = [];
  for (const fk of constraints.rows) {
    const notNull = fk.child_columns.map((column) => `child.${quoteIdent(column)} IS NOT NULL`).join(' AND ');
    const match = fk.child_columns.map((column, index) => `parent.${quoteIdent(fk.parent_columns[index])} = child.${quoteIdent(column)}`).join(' AND ');
    const result = await client.query(
      `SELECT COUNT(*)::text AS n
         FROM ${qualified(fk.child_schema, fk.child_table)} child
        WHERE (${notNull})
          AND NOT EXISTS (SELECT 1 FROM ${qualified(fk.parent_schema, fk.parent_table)} parent WHERE ${match})`
    );
    if (Number(result.rows[0].n) > 0) {
      violations.push({
        schema: fk.child_schema,
        table: fk.child_table,
        parentSchema: fk.parent_schema,
        parentTable: fk.parent_table,
        columns: fk.child_columns,
        rows: Number(result.rows[0].n),
      });
    }
  }
  if (violations.length) throw new Error(`Foreign-key verification failed: ${JSON.stringify(violations)}`);
  return { constraints: constraints.rows.length, violations: 0 };
}

/**
 * Optional, explicitly opted-in remediation for known legacy deleted-user orphan rows
 * (e.g. historical audit_log entries whose user was hard-deleted years ago).
 * Logs EVERY single mutation in `remediationLog` — never silent.
 */
async function remediateKnownOrphans(client) {
  const remediationLog = [];

  // 1. core.audit_log.user_id referencing non-existent core.users(id) -> set user_id = NULL (preserves username & audit record)
  const auditCheck = await client.query(
    `SELECT COUNT(*)::text AS n
       FROM core.audit_log a
      WHERE a.user_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM core.users u WHERE u.id = a.user_id)`
  );
  const orphanAuditCount = Number((auditCheck.rows[0] && auditCheck.rows[0].n) || 0);
  if (orphanAuditCount > 0) {
    await client.query(
      `UPDATE core.audit_log a
          SET user_id = NULL
        WHERE a.user_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM core.users u WHERE u.id = a.user_id)`
    );
    remediationLog.push({
      schema: 'core',
      table: 'audit_log',
      action: 'SET user_id = NULL (preserved audit history for deleted users)',
      affectedRows: orphanAuditCount,
    });
  }

  // 2. core.store_location_access rows referencing non-existent core.users(id) -> remove dead grants
  const grantCheck = await client.query(
    `SELECT COUNT(*)::text AS n
       FROM core.store_location_access s
      WHERE NOT EXISTS (SELECT 1 FROM core.users u WHERE u.id = s.user_id)`
  );
  const orphanGrantCount = Number((grantCheck.rows[0] && grantCheck.rows[0].n) || 0);
  if (orphanGrantCount > 0) {
    await client.query(
      `DELETE FROM core.store_location_access s
        WHERE NOT EXISTS (SELECT 1 FROM core.users u WHERE u.id = s.user_id)`
    );
    remediationLog.push({
      schema: 'core',
      table: 'store_location_access',
      action: 'DELETE dead store grant rows for deleted users',
      affectedRows: orphanGrantCount,
    });
  }

  return remediationLog;
}

// ---------------------------------------------------------------------------
// Pre-flight Read-Only Integrity, Foreign-Key, Key & Attachment Audit
// ---------------------------------------------------------------------------

function auditKeysAndAttachments(sources, { sourceDir, uploadsDir, keysDir } = {}) {
  const dataDir = sourceDir || path.resolve('data');
  const keySearchDirs = [keysDir, dataDir, path.join(dataDir, 'keys'), path.resolve('data')].filter(Boolean);
  const resolveFirst = (names) => {
    for (const d of keySearchDirs) {
      for (const n of names) {
        const p = path.join(d, n);
        if (fs.existsSync(p)) return p;
      }
    }
    return null;
  };

  const inspectHexKey = (label, filePath, expectedHexLen = 64) => {
    if (!filePath) return { label, present: false, valid: false, path: null };
    try {
      const raw = fs.readFileSync(filePath, 'utf8').trim();
      const valid = raw.length === expectedHexLen && /^[0-9a-f]+$/i.test(raw);
      return { label, present: true, valid, path: filePath, length: raw.length };
    } catch (err) {
      return { label, present: true, valid: false, path: filePath, error: err.message };
    }
  };

  const keys = [
    inspectHexKey('mfa.key', process.env.MFA_KEY_PATH || resolveFirst(['mfa.key']), 64),
    inspectHexKey('hydraulic_labour_bill.key', process.env.HYDRAULIC_LABOUR_BILL_KEY_PATH || resolveFirst(['hydraulic_labour_bill.key']), 64),
  ];

  // Scan attachment file references across source SQLite DBs
  const uploadRoot = path.resolve(uploadsDir || process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads'));
  const attachmentSummary = {
    uploadsDir: uploadRoot,
    uploadsDirExists: fs.existsSync(uploadRoot),
    referencedFiles: 0,
    presentOnDisk: 0,
    missingOnDisk: 0,
    inlineBlobs: 0,
    missingSamples: [],
  };

  const checkDiskPath = (rawPath, tableRef) => {
    if (!rawPath) return;
    const str = String(rawPath).trim();
    if (!str || str.startsWith('data:') || str.startsWith('http://') || str.startsWith('https://')) {
      if (str.startsWith('data:')) attachmentSummary.inlineBlobs++;
      return;
    }
    attachmentSummary.referencedFiles++;
    const rel = str.replace(/^\/+/, '');
    const candidates = [
      path.isAbsolute(str) ? str : null,
      path.join(uploadRoot, rel.replace(/^uploads[\\/]/i, '')),
      path.join(process.cwd(), rel),
      path.join(dataDir, rel),
    ].filter(Boolean);
    if (candidates.some((c) => fs.existsSync(c))) {
      attachmentSummary.presentOnDisk++;
    } else {
      attachmentSummary.missingOnDisk++;
      if (attachmentSummary.missingSamples.length < 25) {
        attachmentSummary.missingSamples.push({ table: tableRef, ref: str });
      }
    }
  };

  for (const entry of sources) {
    const db = openSqlite(entry.file);
    try {
      const avail = new Set(tableNames(db));
      if (entry.schema === 'core') {
        if (avail.has('vehicle_doc_attachments')) {
          for (const r of db.prepare('SELECT file_path FROM vehicle_doc_attachments WHERE file_path IS NOT NULL').iterate()) {
            checkDiskPath(r.file_path, 'core.vehicle_doc_attachments');
          }
        }
        if (avail.has('asset_images')) {
          for (const r of db.prepare('SELECT url FROM asset_images WHERE url IS NOT NULL').iterate()) {
            checkDiskPath(r.url, 'core.asset_images');
          }
        }
      } else if (entry.schema !== 'hydraulic') {
        if (avail.has('line_evidence_photos')) {
          for (const r of db.prepare('SELECT file_path FROM line_evidence_photos WHERE file_path IS NOT NULL').iterate()) {
            checkDiskPath(r.file_path, `${entry.schema}.line_evidence_photos`);
          }
        }
        if (avail.has('service_attachments')) {
          const c = Number(db.prepare('SELECT COUNT(*) AS c FROM service_attachments').get().c);
          attachmentSummary.inlineBlobs += c;
        }
        for (const t of ['battery_photos', 'tyre_photos']) {
          if (!avail.has(t)) continue;
          for (const r of db.prepare(`SELECT photo FROM ${quoteIdent(t)} WHERE photo IS NOT NULL`).iterate()) {
            checkDiskPath(r.photo, `${entry.schema}.${t}`);
          }
        }
      }
    } finally {
      db.close();
    }
  }

  return { keys, attachments: attachmentSummary };
}

/**
 * Strictly READ-ONLY pre-flight audit of source SQLite databases before migration:
 *  - SQLite `PRAGMA integrity_check`
 *  - SQLite `PRAGMA foreign_key_check` (separating legacy `__fk_old_*` artifacts from real orphans)
 *  - Hydraulic GL double-entry balance check
 *  - Encryption key & upload attachment reference check
 */
function preflightAudit(inputPath, opts = {}) {
  const topo = resolveTopology(inputPath, { autoSplit: Boolean(opts.autoSplit), hydraulicFile: opts.hydraulicFile });
  try {
    if (topo.error) {
      return { ok: false, topology: topo.topology, error: topo.error, databases: [] };
    }
    const databases = [];
    let ok = topo.sources.length > 0;

    for (const entry of topo.sources) {
      const db = openSqlite(entry.file);
      try {
        const icRows = db.pragma('integrity_check');
        const integrityOk = icRows.length === 1 && String(icRows[0].integrity_check || '').toLowerCase() === 'ok';
        const fkRows = db.pragma('foreign_key_check');

        const realFkGroups = new Map();
        const legacyRenameFkGroups = new Map();
        for (const r of fkRows) {
          const isLegacyRename = String(r.parent || '').startsWith('__fk_old_');
          const key = `${r.table} -> ${r.parent}`;
          const targetMap = isLegacyRename ? legacyRenameFkGroups : realFkGroups;
          targetMap.set(key, (targetMap.get(key) || 0) + 1);
        }

        const tables = tableNames(db);
        let totalRows = 0;
        for (const t of tables) {
          totalRows += Number(db.prepare(`SELECT COUNT(*) AS c FROM ${quoteIdent(t)}`).get().c);
        }

        let hydraulicGl = null;
        if (entry.schema === 'hydraulic' && tables.includes('JournalLines')) {
          const gl = db.prepare(
            'SELECT ROUND(COALESCE(SUM(Debit), 0), 2) AS debit, ROUND(COALESCE(SUM(Credit), 0), 2) AS credit, COUNT(*) AS lines FROM JournalLines'
          ).get();
          const unbal = db.prepare(
            'SELECT JournalID, ROUND(SUM(Debit), 2) AS debit, ROUND(SUM(Credit), 2) AS credit FROM JournalLines GROUP BY JournalID HAVING ABS(SUM(Debit) - SUM(Credit)) >= 0.01'
          ).all();
          hydraulicGl = {
            lines: Number(gl.lines || 0),
            debit: Number(gl.debit || 0),
            credit: Number(gl.credit || 0),
            unbalancedJournals: unbal.length,
          };
          if (unbal.length > 0) ok = false;
        }

        const realOrphanCount = [...realFkGroups.values()].reduce((s, v) => s + v, 0);
        if (!integrityOk) ok = false;

        databases.push({
          schema: entry.schema,
          file: entry.file,
          tables: tables.length,
          rows: totalRows,
          integrityOk,
          integrityDetail: integrityOk ? 'ok' : icRows,
          realForeignKeyViolations: Object.fromEntries(realFkGroups),
          realForeignKeyViolationCount: realOrphanCount,
          legacyRenameForeignKeyArtifacts: Object.fromEntries(legacyRenameFkGroups),
          hydraulicGl,
        });
      } finally {
        db.close();
      }
    }

    const assetsAndKeys = auditKeysAndAttachments(topo.sources, {
      sourceDir: topo.sourceDir,
      uploadsDir: opts.uploadsDir,
      keysDir: opts.keysDir,
    });

    const totalRealFkViolations = databases.reduce((s, d) => s + d.realForeignKeyViolationCount, 0);
    return {
      ok: ok && totalRealFkViolations === 0,
      hasIntegrityFailures: databases.some((d) => !d.integrityOk),
      totalRealFkViolations,
      topology: topo.topology,
      checkedAt: new Date().toISOString(),
      databases,
      keys: assetsAndKeys.keys,
      attachments: assetsAndKeys.attachments,
    };
  } finally {
    topo.cleanup();
  }
}

// ---------------------------------------------------------------------------
// Post-Import Deep Invariants: Hydraulic GL Balance & Labour Bill Hash-Chain/Seal
// ---------------------------------------------------------------------------

function r2(n) { return Math.round((Number(n) || 0) * 100) / 100; }

function computeLabourBillContentHash(items, totals) {
  const sorted = [...(items || [])].sort((a, b) => Number(a.InvoiceID) - Number(b.InvoiceID));
  const canon = JSON.stringify({
    items: sorted.map((i) => ({
      invId: Number(i.InvoiceID),
      invNo: i.InvoiceNo,
      crimp: r2(i.Crimping || 0),
      weld: r2(i.Welding || 0),
      lathe: r2(i.Lathe || 0),
      tech: r2(i.Technical || 0),
      tot: r2(i.LineTotal || 0),
    })),
    total: r2(totals.totalAmount),
    count: Number(totals.jobCount),
  });
  return crypto.createHash('sha256').update(canon, 'utf8').digest('hex');
}

function computeApprovalRecordHash(prevHash, seq, stage, action, actorId, actorRole, statusFrom, statusTo, at, signedHash, note) {
  const payload = `${prevHash}:${seq}:${stage}:${action}:${actorId}:${actorRole || ''}:${statusFrom || ''}:${statusTo || ''}:${at}:${signedHash}:${note || ''}`;
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

function atCandidatesForHash(atVal) {
  if (atVal instanceof Date && !Number.isNaN(atVal.getTime())) {
    const iso = atVal.toISOString();
    return [iso, iso.slice(0, 19).replace('T', ' ')];
  }
  const str = String(atVal || '');
  const out = [str];
  if (str.includes('T') && str.length >= 19) out.push(str.slice(0, 19).replace('T', ' '));
  return out;
}

/**
 * Verify deep PostgreSQL post-import invariants:
 *   1. Hydraulic General Ledger double-entry balance (per JournalID and overall).
 *   2. Every Hydraulic Labour Bill's SHA-256 ContentHash, LabourBillApprovals hash-chain,
 *      and (for CLOSED bills) AES-256-GCM SealedBlob decryption + SealHash.
 */
async function verifyHydraulicIntegrityInPg(client, { decryptSealed = null } = {}) {
  const errors = [];

  // 1. Double-entry GL balance check
  let glCheck = { totalJournals: 0, totalLines: 0, totalDebitCents: '0', totalCreditCents: '0', unbalancedJournals: [] };
  try {
    const { rows: [tot] } = await client.query(`
      SELECT COUNT(DISTINCT "JournalID")::text AS journals,
             COUNT(*)::text AS lines,
             COALESCE(SUM(ROUND("Debit" * 100)), 0)::text AS debit_cents,
             COALESCE(SUM(ROUND("Credit" * 100)), 0)::text AS credit_cents
        FROM "hydraulic"."JournalLines"
    `);
    const { rows: unbal } = await client.query(`
      SELECT "JournalID"::text AS journal_id,
             COALESCE(SUM(ROUND("Debit" * 100)), 0)::text AS debit_cents,
             COALESCE(SUM(ROUND("Credit" * 100)), 0)::text AS credit_cents
        FROM "hydraulic"."JournalLines"
       GROUP BY "JournalID"
      HAVING COALESCE(SUM(ROUND("Debit" * 100)), 0) <> COALESCE(SUM(ROUND("Credit" * 100)), 0)
    `);
    glCheck = {
      totalJournals: Number((tot && tot.journals) || 0),
      totalLines: Number((tot && tot.lines) || 0),
      totalDebitCents: (tot && tot.debit_cents) || '0',
      totalCreditCents: (tot && tot.credit_cents) || '0',
      unbalancedJournals: unbal,
    };
    if (glCheck.totalDebitCents !== glCheck.totalCreditCents || unbal.length > 0) {
      errors.push({ kind: 'hydraulic_gl_unbalanced', ...glCheck });
    }
  } catch (err) {
    errors.push({ kind: 'hydraulic_gl_check_error', message: err.message });
  }

  // 2. Labour Bills cryptographic hash-chain & AES-256-GCM seal verification
  let labourBillsChecked = 0;
  let sealedVerified = 0;
  try {
    const { rows: bills } = await client.query('SELECT * FROM "hydraulic"."LabourBills" ORDER BY "BillID" ASC');
    let decryptFn = decryptSealed;
    if (!decryptFn && bills.some((b) => b.Status === 'CLOSED' && b.SealedBlob)) {
      decryptFn = require('../src/hydraulic/services/labourBills').decryptSealedPayload;
    }
    for (const bill of bills) {
      labourBillsChecked++;
      const bid = Number(bill.BillID);
      const { rows: items } = await client.query(
        'SELECT * FROM "hydraulic"."LabourBillItems" WHERE "BillID" = $1 ORDER BY "InvoiceDate" ASC, "InvoiceID" ASC',
        [bid]
      );
      const { rows: approvals } = await client.query(
        'SELECT * FROM "hydraulic"."LabourBillApprovals" WHERE "BillID" = $1 ORDER BY "Seq" ASC, "ApprovalID" ASC',
        [bid]
      );

      const expectedContentHash = computeLabourBillContentHash(items, {
        totalAmount: Number(bill.TotalAmount || 0),
        jobCount: Number(bill.JobCount || 0),
      });
      if (expectedContentHash !== bill.ContentHash) {
        errors.push({ kind: 'labour_bill_content_hash', billId: bid, billNo: bill.BillNo });
        continue;
      }

      let prev = GENESIS_PREV_HASH;
      let chainOk = true;
      for (let i = 0; i < approvals.length; i++) {
        const a = approvals[i];
        const seq = Number(a.Seq);
        if (seq !== i + 1 || a.PrevHash !== prev) {
          errors.push({ kind: 'labour_bill_chain_break', billId: bid, billNo: bill.BillNo, seq });
          chainOk = false;
          break;
        }
        const matched = atCandidatesForHash(a.At).some((atStr) =>
          a.RecordHash === computeApprovalRecordHash(
            a.PrevHash, seq, a.Stage, a.Action, a.ActorID, a.ActorRole,
            a.StatusFrom, a.StatusTo, atStr, a.SignedHash, a.Note
          )
        );
        if (!matched) {
          errors.push({ kind: 'labour_bill_record_hash_mismatch', billId: bid, billNo: bill.BillNo, seq });
          chainOk = false;
          break;
        }
        prev = a.RecordHash;
      }
      if (!chainOk) continue;

      if (bill.Status === 'CLOSED' && bill.SealedBlob) {
        try {
          const payload = decryptFn(bill.SealedBlob, bill.SealIV, bill.SealTag);
          const actualSealHash = crypto.createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
          if (actualSealHash !== bill.SealHash) {
            errors.push({ kind: 'labour_bill_seal_hash_mismatch', billId: bid, billNo: bill.BillNo });
          } else {
            sealedVerified++;
          }
        } catch (err) {
          errors.push({ kind: 'labour_bill_seal_decrypt_failed', billId: bid, billNo: bill.BillNo, message: err.message });
        }
      }
    }
  } catch (err) {
    errors.push({ kind: 'labour_bill_check_error', message: err.message });
  }

  return {
    ok: errors.length === 0,
    gl: glCheck,
    labourBillsChecked,
    sealedVerified,
    errors,
  };
}

// ---------------------------------------------------------------------------
// Core + Extended Financial, Stock, Operational & GL Reconciliation Metrics
// ---------------------------------------------------------------------------

// Core required metrics (preserved verbatim for full compatibility with existing tests)
const METRICS = [
  {
    table: 'stock_moves', column: 'qty', name: 'stock_qty_by_item_store',
    keys: ['section', 'item_key', 'store_id', 'physical_store_id'],
    expression: `CASE WHEN "counts" <> 1 THEN 0 WHEN "kind" IN ('in','opening','adjust') THEN "qty" ELSE -"qty" END`,
  },
  {
    table: 'stock_ledger', column: 'balance_after', name: 'oil_balance_litres',
    keys: ['product_id', 'store_id', 'physical_store_id'], latest: true,
  },
  { table: 'fuel_tanks', column: 'current_litres', name: 'fuel_tank_balance_litres', keys: ['id'] },
  { table: 'bulk_tanks', column: 'current_litres', name: 'bulk_tank_balance_litres', keys: ['id'] },
  { table: 'job_cards', column: 'total_cost', name: 'job_card_cost_cents', scale: 2 },
  { table: 'Invoices', column: 'GrandTotal', name: 'hydraulic_invoice_total_cents', scale: 2 },
];

// Full Phase 5 financial, stock, fuel, fleet, MRN/GRN/MTN, labour, and Hydraulic GL metrics.
// Applied automatically whenever the table and required columns exist in the source SQLite DB.
function exactDecimalProduct(a, scaleA, b, scaleB, outScale) {
  const scaled = decimalUnits(a, scaleA) * decimalUnits(b, scaleB);
  const drop = scaleA + scaleB - outScale;
  if (drop <= 0) return scaled * (10n ** BigInt(-drop));
  const divisor = 10n ** BigInt(drop);
  const half = divisor / 2n;
  return scaled < 0n ? -((-scaled + half) / divisor) : (scaled + half) / divisor;
}

const EXTENDED_METRICS = [
  // Core Fuel & Fleet
  { table: 'fuel_issues', column: 'litres', name: 'fuel_issues_total_litres', scale: 6, schemas: ['core'], optional: true },
  { table: 'fuel_issues', column: 'total_cost_cents', name: 'fuel_issues_total_cost_cents', scale: 0, schemas: ['core'], optional: true },
  { table: 'fleet_bills', column: 'grand_total_cents', name: 'fleet_bills_grand_total_cents', scale: 0, schemas: ['core'], optional: true },
  { table: 'fleet_bills', column: 'paid_amount_cents', name: 'fleet_bills_paid_amount_cents', scale: 0, schemas: ['core'], optional: true },
  { table: 'fleet_bills', column: 'breakdown_deduct_cents', name: 'fleet_bills_deductions_cents', scale: 0, schemas: ['core'], optional: true },
  { table: 'fleet_bill_payments', column: 'amount_cents', name: 'fleet_bill_payments_cents', scale: 0, schemas: ['core'], optional: true },

  // Workshop Job Cards, Labour, Parts, Stores, MRN/GRN/MTN, Tyres & Batteries
  { table: 'job_labour', column: 'hours', name: 'job_labour_total_hours', scale: 2, schemas: ['cw', 'mtr'], optional: true },
  { table: 'job_labour', column: 'amount', name: 'job_labour_total_cost_cents', scale: 2, schemas: ['cw', 'mtr'], optional: true },
  { table: 'job_parts', column: 'qty', name: 'job_parts_total_qty', scale: 6, schemas: ['cw', 'mtr'], optional: true },
  {
    table: 'job_parts', column: 'unit_price', name: 'job_parts_total_value_cents',
    requiredColumns: ['qty', 'unit_price'],
    productColumns: [{ col: 'qty', scale: 6 }, { col: 'unit_price', scale: 2 }],
    expression: `COALESCE("qty", 0) * COALESCE("unit_price", 0)`,
    scale: 2, schemas: ['cw', 'mtr'], optional: true,
  },
  { table: 'job_costs', column: 'total_cost', name: 'job_costs_snapshot_total_cents', scale: 2, schemas: ['cw', 'mtr'], optional: true },
  { table: 'job_other_costs', column: 'amount', name: 'job_other_costs_total_cents', scale: 2, schemas: ['cw', 'mtr'], optional: true },
  { table: 'grn', column: 'qty', name: 'grn_total_qty', scale: 6, schemas: ['cw', 'mtr'], optional: true },
  {
    table: 'grn', column: 'unit_price', name: 'grn_total_value_cents',
    requiredColumns: ['qty', 'unit_price'],
    productColumns: [{ col: 'qty', scale: 6 }, { col: 'unit_price', scale: 2 }],
    expression: `COALESCE("qty", 0) * COALESCE("unit_price", 0)`,
    scale: 2, schemas: ['cw', 'mtr'], optional: true,
  },
  { table: 'issues', column: 'qty', name: 'issues_total_qty', scale: 6, schemas: ['cw', 'mtr'], optional: true },
  {
    table: 'issues', column: 'unit_price', name: 'issues_total_value_cents',
    requiredColumns: ['qty', 'unit_price'],
    productColumns: [{ col: 'qty', scale: 6 }, { col: 'unit_price', scale: 2 }],
    expression: `COALESCE("qty", 0) * COALESCE("unit_price", 0)`,
    scale: 2, schemas: ['cw', 'mtr'], optional: true,
  },
  { table: 'issue_returns', column: 'qty', name: 'issue_returns_total_qty', scale: 6, schemas: ['cw', 'mtr'], optional: true },
  { table: 'mrn_lines', column: 'qty', name: 'mrn_lines_total_qty', scale: 6, schemas: ['cw', 'mtr'], optional: true },
  { table: 'mtn_lines', column: 'qty', name: 'mtn_lines_total_qty', scale: 6, schemas: ['cw', 'mtr'], optional: true },
  { table: 'tyre_battery_issues', column: 'qty', name: 'tyre_battery_issues_qty', scale: 6, schemas: ['cw', 'mtr'], optional: true },

  // Hydraulic Invoices, Lines, Payments, Credits, Stock Valuation, Labour & Double-Entry GL
  { table: 'Invoices', column: 'AmountPaid', name: 'hydraulic_invoice_paid_cents', scale: 2, schemas: ['hydraulic'], optional: true },
  { table: 'InvoiceItems', column: 'Amount', name: 'hydraulic_invoice_items_cents', scale: 2, schemas: ['hydraulic'], optional: true },
  { table: 'Payments', column: 'Amount', name: 'hydraulic_payments_total_cents', scale: 2, schemas: ['hydraulic'], optional: true },
  { table: 'ReceiptAllocations', column: 'Amount', name: 'hydraulic_receipt_allocations_cents', scale: 2, schemas: ['hydraulic'], optional: true },
  { table: 'CustomerCredits', column: 'RemainingAmount', name: 'hydraulic_customer_credits_remaining_cents', scale: 2, schemas: ['hydraulic'], optional: true },
  { table: 'Refunds', column: 'Amount', name: 'hydraulic_refunds_total_cents', scale: 2, schemas: ['hydraulic'], optional: true },
  { table: 'Inventory', column: 'Qty', name: 'hydraulic_inventory_total_qty', scale: 6, schemas: ['hydraulic'], optional: true },
  {
    table: 'Inventory', column: 'Cost', name: 'hydraulic_inventory_valuation_cents',
    requiredColumns: ['Qty', 'Cost'],
    productColumns: [{ col: 'Qty', scale: 6 }, { col: 'Cost', scale: 2 }],
    expression: `COALESCE("Qty", 0) * COALESCE("Cost", 0)`,
    scale: 2, schemas: ['hydraulic'], optional: true,
  },
  { table: 'JobLabour', column: 'Amount', name: 'hydraulic_job_labour_cents', scale: 2, schemas: ['hydraulic'], optional: true },
  { table: 'LabourPayments', column: 'Amount', name: 'hydraulic_labour_payments_cents', scale: 2, schemas: ['hydraulic'], optional: true },
  { table: 'LabourBills', column: 'TotalAmount', name: 'hydraulic_labour_bills_cents', scale: 2, schemas: ['hydraulic'], optional: true },
  { table: 'JournalLines', column: 'Debit', name: 'hydraulic_gl_total_debit_cents', scale: 2, schemas: ['hydraulic'], optional: true },
  { table: 'JournalLines', column: 'Credit', name: 'hydraulic_gl_total_credit_cents', scale: 2, schemas: ['hydraulic'], optional: true },
];

async function reconcileMetric(client, sqlite, schema, { table, column, name, keys = [], latest, expression = quoteIdent(column), productColumns = null, scale = 6 }) {
  const columns = keys.map(quoteIdent);
  const prefix = columns.length ? `${columns.join(', ')}, ` : '';
  const from = (relation, postgres) => latest
    ? `(SELECT ${prefix}${expression} AS value, ROW_NUMBER() OVER (PARTITION BY ${columns.join(', ')} ORDER BY "txn_date" DESC, "id" DESC) AS rank
        FROM ${relation} WHERE ${postgres ? '"voided" IS NOT TRUE' : 'COALESCE("voided", 0) = 0'}) AS balances WHERE rank = 1`
    : `(SELECT ${prefix}${expression} AS value FROM ${relation}) AS balances`;
  const key = (row) => JSON.stringify(keys.map((part) => row[part] == null ? null : String(row[part])));
  const source = new Map();
  if (Array.isArray(productColumns) && productColumns.length === 2 && !latest) {
    // Compute exact fixed-point product via BigInt so IEEE-754 float noise in SQLite
    // (e.g. 7.5 * 202.67 = 1520.0249999999999) matches PostgreSQL NUMERIC exact rounding (1520.03).
    const [pA, pB] = productColumns;
    const sql = `SELECT ${prefix}${quoteIdent(pA.col)} AS _a, ${quoteIdent(pB.col)} AS _b FROM ${quoteIdent(table)}`;
    for (const row of sqlite.prepare(sql).iterate()) {
      const group = key(row);
      const val = exactDecimalProduct(row._a ?? 0, pA.scale, row._b ?? 0, pB.scale, scale);
      source.set(group, (source.get(group) ?? 0n) + val);
    }
  } else {
    for (const row of sqlite.prepare(`SELECT ${prefix}value FROM ${from(quoteIdent(table), false)}`).iterate()) {
      const group = key(row);
      source.set(group, (source.get(group) ?? 0n) + decimalUnits(row.value, scale));
    }
  }
  if (!keys.length && !source.size) source.set('[]', 0n);
  const groupBy = columns.length ? ` GROUP BY ${columns.join(', ')}` : '';
  const multiplier = scale === 0 ? '1' : String(10 ** scale);
  const { rows } = await client.query(
    `SELECT ${prefix}COALESCE(SUM(ROUND(value * ${multiplier})), 0)::text AS total
       FROM ${from(qualified(schema, table), true)}${groupBy}`
  );
  const target = new Map(rows.map((row) => [key(row), BigInt(row.total)]));
  const groups = new Set([...source.keys(), ...target.keys()]);
  const mismatches = [];
  for (const group of groups) {
    if (source.get(group) !== target.get(group)) {
      mismatches.push({
        kind: 'aggregate',
        schema,
        metric: name,
        group: JSON.parse(group),
        sqlite: source.get(group)?.toString() ?? null,
        postgres: target.get(group)?.toString() ?? null,
        scale,
      });
    }
  }
  const sum = (totals) => [...totals.values()].reduce((a, b) => a + b, 0n).toString();
  return {
    mismatches,
    aggregate: {
      schema,
      metric: name,
      sqlite: sum(source),
      postgres: sum(target),
      scale,
      groups: groups.size,
      matched: groups.size - mismatches.length,
    },
  };
}

async function reconcile(pool, sources, tables = []) {
  const mismatches = [];
  const rowCounts = [];
  const aggregates = [];
  const activeSchemas = schemasForSources(sources);

  for (const entry of sources) {
    const sqlite = openSqlite(entry.file);
    try {
      const srcTables = tableNames(sqlite);
      const available = new Set(srcTables);
      const colCache = new Map();
      const has = (table, column) => {
        if (!available.has(table)) return false;
        if (!colCache.has(table)) colCache.set(table, new Set(tableColumns(sqlite, table).map((c) => c.name)));
        return colCache.get(table).has(column);
      };

      for (const table of srcTables) {
        const sqliteRows = Number(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(table)}`).get().n);
        const targetSchema = targetSchemaFor(entry.schema, table);
        const result = await pool.query(`SELECT COUNT(*)::text AS n FROM ${qualified(targetSchema, table)}`);
        const postgresRows = Number(result.rows[0].n);
        rowCounts.push({ schema: targetSchema, table, sqlite: sqliteRows, postgres: postgresRows });
        if (sqliteRows !== postgresRows) {
          mismatches.push({ kind: 'row_count', schema: targetSchema, table, sqlite: sqliteRows, postgres: postgresRows });
        }
      }

      // 1. Core required metrics
      for (const metric of METRICS) {
        if (!available.has(metric.table)) {
          if (metric.table === 'bulk_tanks') continue;
          const expected = metric.table === 'Invoices'
            ? ['hydraulic']
            : ['stock_moves', 'stock_ledger', 'job_cards'].includes(metric.table)
              ? activeSchemas.filter((s) => !['core', 'hydraulic', 'public'].includes(s))
              : activeSchemas.filter((s) => !['hydraulic', 'public'].includes(s));
          if (expected.includes(entry.schema)) {
            mismatches.push({ kind: 'missing_metric_table', schema: entry.schema, table: metric.table });
          }
          continue;
        }
        const required = [
          metric.column,
          ...(metric.keys ?? []),
          ...(metric.latest ? ['txn_date', 'id', 'voided'] : []),
          ...(metric.table === 'stock_moves' ? ['counts', 'kind'] : []),
        ];
        const missing = required.filter((column) => !has(metric.table, column));
        if (missing.length) {
          mismatches.push({ kind: 'missing_metric_columns', schema: entry.schema, table: metric.table, columns: missing });
          continue;
        }
        const result = await reconcileMetric(pool, sqlite, entry.schema, metric);
        aggregates.push(result.aggregate);
        mismatches.push(...result.mismatches);
      }

      // 2. Full Phase 5 extended financial / operational / GL metrics (when table & columns exist)
      for (const metric of EXTENDED_METRICS) {
        if (metric.schemas && !metric.schemas.includes(entry.schema)) {
          // Also apply workshop metrics to any extra dynamic workshop schemas
          const isWorkshopMetric = metric.schemas.includes('cw') && !['core', 'hydraulic', 'public'].includes(entry.schema);
          if (!isWorkshopMetric) continue;
        }
        if (!available.has(metric.table)) continue;
        const required = metric.requiredColumns || [metric.column, ...(metric.keys ?? [])];
        if (required.some((column) => !has(metric.table, column))) continue;
        const result = await reconcileMetric(pool, sqlite, entry.schema, metric);
        aggregates.push(result.aggregate);
        mismatches.push(...result.mismatches);
      }
    } finally {
      sqlite.close();
    }
  }

  const mapped = new Set(rowCounts.map(({ schema, table }) => qualified(schema, table)));
  for (const { schema, table } of tables) {
    const target = qualified(schema, table);
    if (mapped.has(target)) continue;
    const { rows } = await pool.query(`SELECT COUNT(*)::text AS n FROM ${target}`);
    const postgres = Number(rows[0].n);
    rowCounts.push({ schema, table, sqlite: 0, postgres, targetOnly: true });
    if (postgres !== 0) mismatches.push({ kind: 'row_count', schema, table, sqlite: 0, postgres });
  }

  const schemas = activeSchemas.map((schema) => {
    const counts = rowCounts.filter((row) => row.schema === schema);
    return {
      schema,
      tables: counts.length,
      sqlite: counts.reduce((sum, row) => sum + row.sqlite, 0),
      postgres: counts.reduce((sum, row) => sum + row.postgres, 0),
    };
  });
  return { mismatches, schemas, rowCounts, aggregates };
}

async function migrateSources(pool, sources, reconcileFn = reconcile, opts = {}) {
  const sourceTimezone = opts.sourceTimezone || 'UTC';
  if (!/^[A-Za-z0-9_\/+-]+$/.test(sourceTimezone)) {
    throw new Error(`Invalid sourceTimezone: ${sourceTimezone}`);
  }
  const activeSchemas = schemasForSources(sources);
  const extraWorkshopSchemas = sources.filter((s) => s.extraWorkshop).map((s) => s.schema);

  const migrationClient = await pool.connect();
  const migrationAdapter = {
    client: 'postgres',
    async query(sql, params = []) { return migrationClient.query(translatePlaceholders(sql), params); },
    async all(sql, params = []) { return (await this.query(sql, params)).rows; },
    async get(sql, params = []) { return (await this.query(sql, params)).rows[0]; },
    async withTransaction(fn) {
      await migrationClient.query('BEGIN');
      try { const result = await fn(this); await migrationClient.query('COMMIT'); return result; }
      catch (error) { await migrationClient.query('ROLLBACK'); throw error; }
    },
  };
  try {
    await migratePostgres(migrationAdapter);
    for (const extraSchema of extraWorkshopSchemas) {
      await ensureWorkshopSchema(migrationAdapter, extraSchema);
      await migrationAdapter.query('SELECT public.wo_ensure_workshop_pr6_parity($1)', [extraSchema]);
    }
  } finally {
    migrationClient.release();
  }

  const client = await pool.connect();
  const reports = [];
  let replicationRoleDisabled = false;
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL TIME ZONE '${sourceTimezone}'`);
    const tables = await targetTables(client, activeSchemas);
    const importedRelations = new Set(tables.map(({ schema, table }) => qualified(schema, table)));
    if (importedRelations.size) await client.query(`LOCK TABLE ${[...importedRelations].join(', ')} IN SHARE ROW EXCLUSIVE MODE`);
    for (const relation of importedRelations) {
      const count = await client.query(`SELECT EXISTS (SELECT 1 FROM ${relation}) AS has_rows`);
      if (count.rows[0].has_rows) {
        throw new Error(`Refusing to overwrite nonempty PostgreSQL table ${relation}; use a fresh scratch database`);
      }
    }

    // Attempt session_replication_role = replica (graceful fallback on managed non-superuser PG)
    await client.query('SAVEPOINT sp_repl_role');
    try {
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query('RELEASE SAVEPOINT sp_repl_role');
      replicationRoleDisabled = true;
    } catch (replErr) {
      await client.query('ROLLBACK TO SAVEPOINT sp_repl_role');
      await client.query('RELEASE SAVEPOINT sp_repl_role');
      if (replErr.code !== '42501') throw replErr;
      await client.query('SET CONSTRAINTS ALL DEFERRED');
    }

    for (const entry of sources) {
      const sqlite = openSqlite(entry.file);
      try {
        for (const sourceTable of tableNames(sqlite)) {
          const targetSchema = targetSchemaFor(entry.schema, sourceTable);
          const target = qualified(targetSchema, sourceTable);
          const sourceColumns = tableColumns(sqlite, sourceTable);
          await ensureSourceShape(client, targetSchema, sourceTable, sourceColumns);
          importedRelations.add(target);
        }
      } finally { sqlite.close(); }
    }

    if (importedRelations.size) await client.query(`TRUNCATE TABLE ${[...importedRelations].join(', ')} RESTART IDENTITY`);

    for (const entry of sources) {
      const sqlite = openSqlite(entry.file);
      try {
        const srcTables = tableNames(sqlite);
        const report = { file: entry.file, schema: entry.schema, tables: srcTables.length, rows: 0 };
        for (const sourceTable of srcTables) {
          const targetSchema = targetSchemaFor(entry.schema, sourceTable);
          const target = qualified(targetSchema, sourceTable);
          const sourceColumns = tableColumns(sqlite, sourceTable);
          const targets = await targetColumns(client, targetSchema, sourceTable);
          for (const column of sourceColumns) {
            if (!targets.has(column.name)) throw new Error(`Unmapped column ${target}.${quoteIdent(column.name)}`);
          }
          const names = insertableColumns(sourceColumns, targets);
          if (!names.length) throw new Error(`No insertable columns for ${target}`);
          const columns = names.map(quoteIdent).join(', ');
          const batchSize = Math.min(250, Math.floor(65535 / names.length));
          let params = [];
          let tuples = [];
          const flush = async () => {
            if (!tuples.length) return;
            try {
              await client.query(`INSERT INTO ${target} (${columns}) OVERRIDING SYSTEM VALUE VALUES ${tuples.join(', ')}`, params);
            } catch (error) {
              throw new Error(`Import into ${target} failed: ${error.message}`, { cause: error });
            }
            report.rows += tuples.length;
            params = [];
            tuples = [];
          };
          for (const row of sqlite.prepare(`SELECT ${columns} FROM ${quoteIdent(sourceTable)}`).iterate()) {
            const placeholders = names.map((name) => {
              try { params.push(convertValue(row[name], targets.get(name))); }
              catch (error) { throw new Error(`${target}.${quoteIdent(name)}: ${error.message}`, { cause: error }); }
              return `$${params.length}`;
            });
            tuples.push(`(${placeholders.join(', ')})`);
            if (tuples.length === batchSize) await flush();
          }
          await flush();
        }
        reports.push(report);
      } finally { sqlite.close(); }
    }

    if (replicationRoleDisabled) {
      await client.query('SET LOCAL session_replication_role = origin');
    }

    const reconciliation = await reconcileFn(client, sources, await targetTables(client, activeSchemas));
    if (reconciliation.mismatches.length) {
      const err = new Error(`Post-import reconciliation failed: ${JSON.stringify(reconciliation.mismatches)}`);
      err.reconciliation = reconciliation;
      throw err;
    }

    // Opt-in remediation of documented legacy deleted-user orphans (off by default)
    let remediationLog = [];
    if (opts.remediateOrphans) {
      remediationLog = await remediateKnownOrphans(client);
    }

    await seedWorkshopCatalogue(client, activeSchemas.filter((s) => !['core', 'hydraulic', 'public'].includes(s)));

    let foreignKeys;
    try { foreignKeys = await verifyForeignKeys(client, activeSchemas); }
    catch (error) { error.reconciliation = reconciliation; throw error; }

    // Deep Hydraulic double-entry GL & Labour Bill cryptographic hash-chain/seal verification
    let hydraulicIntegrity = { ok: true, skipped: true };
    if (sources.some((s) => s.schema === 'hydraulic') && opts.verifyHydraulicIntegrity !== false) {
      hydraulicIntegrity = await verifyHydraulicIntegrityInPg(client);
      if (!hydraulicIntegrity.ok) {
        const err = new Error(`Hydraulic cryptographic/GL integrity check failed: ${JSON.stringify(hydraulicIntegrity.errors)}`);
        err.reconciliation = reconciliation;
        throw err;
      }
    }

    const sequencesReset = await resetSequences(client, activeSchemas);
    const sequenceVerification = await verifySequences(client, activeSchemas);
    if (sequenceVerification.collisions.length > 0) {
      throw new Error(`Identity sequence verification failed: ${JSON.stringify(sequenceVerification.collisions)}`);
    }

    await client.query('COMMIT');
    return {
      sourceTimezone,
      imported: reports,
      foreignKeys,
      sequencesReset,
      sequenceVerification,
      hydraulicIntegrity,
      remediationLog,
      reconciliation,
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function main(argv = process.argv.slice(2)) {
  const argVal = (prefix) => argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
  const sourceArg = argVal('--source=') || process.env.SQLITE_SOURCE;
  const dryRun = argv.includes('--dry-run');
  const preflightOnly = argv.includes('--preflight') || argv.includes('--audit-only');
  const autoSplit = argv.includes('--auto-split') || argv.includes('--monolithic');
  const remediateOrphans = argv.includes('--remediate-orphans');
  const sourceTimezone = argVal('--timezone=') || 'UTC';
  const uploadsDir = argVal('--uploads=');
  const reportPath = argVal('--report=');
  const hydraulicFile = argVal('--hydraulic=');

  if (!sourceArg) {
    throw new Error('Set SQLITE_SOURCE or pass --source=<directory containing core.db, workshops/CW.db, workshops/MTR.db and hydraulic.db>');
  }

  const writeReport = (obj) => {
    if (reportPath) {
      fs.mkdirSync(path.dirname(path.resolve(reportPath)), { recursive: true });
      fs.writeFileSync(path.resolve(reportPath), JSON.stringify(obj, null, 2));
    }
  };

  if (preflightOnly) {
    const audit = preflightAudit(sourceArg, { autoSplit, uploadsDir, hydraulicFile });
    writeReport(audit);
    console.log(JSON.stringify(audit, null, 2));
    return audit.hasIntegrityFailures ? 1 : 0;
  }

  const topo = resolveTopology(sourceArg, { autoSplit, hydraulicFile });
  try {
    if (topo.error) throw new Error(topo.error);
    const sources = topo.sources;
    const requiredPresent = IMPORTS.every((req) => sources.some((s) => s.schema === req.schema));
    if (!requiredPresent) {
      throw new Error(`Expected core, cw, mtr, and hydraulic SQLite databases; found ${sources.length}: ${sources.map((s) => `${s.schema}:${s.file}`).join(', ')}`);
    }

    if (dryRun) {
      const summary = [];
      for (const entry of sources) {
        const db = openSqlite(entry.file);
        try {
          const item = {
            file: entry.file,
            schema: entry.schema,
            tables: tableNames(db).length,
            rows: tableNames(db).reduce((sum, table) => sum + Number(db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(table)}`).get().n), 0),
          };
          summary.push(item);
          console.log(JSON.stringify(item));
        } finally { db.close(); }
      }
      writeReport({ dryRun: true, topology: topo.topology, sources: summary });
      return 0;
    }

    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const report = await migrateSources(pool, sources, reconcile, { sourceTimezone, remediateOrphans });
      const out = { reconciled: true, topology: topo.topology, ...report };
      writeReport(out);
      console.log(JSON.stringify(out, null, 2));
      return 0;
    } finally { await pool.end(); }
  } finally {
    topo.cleanup();
  }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(error.stack || error);
    if (error.reconciliation) {
      const { schemas, aggregates } = error.reconciliation;
      console.error(JSON.stringify({ rolledBack: true, schemas, aggregates }, null, 2));
    }
    process.exitCode = 1;
  });
}

module.exports = {
  main,
  sourceFiles,
  resolveTopology,
  preflightAudit,
  auditKeysAndAttachments,
  pgType,
  isBooleanColumn,
  createTableSql,
  convertValue,
  reconcile,
  migrateSources,
  resetSequences,
  verifySequences,
  verifyForeignKeys,
  verifyHydraulicIntegrityInPg,
  remediateKnownOrphans,
  decimalCents,
  decimalUnits,
  exactDecimalProduct,
  qualified,
  METRICS,
  EXTENDED_METRICS,
};
