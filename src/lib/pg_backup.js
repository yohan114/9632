'use strict';

/**
 * PostgreSQL 16+ Logical Backup, Verification, Tiered Retention, Mirroring & Restore Engine.
 *
 * Uses `pg_dump --format=custom` + SHA-256 checksums + JSON recovery manifest (recording
 * encryption key presence and attachment counts without ever storing secret values) +
 * `pg_restore --list` TOC verification + optional live scratch-DB restore rehearsal
 * (`PG_VERIFY_DATABASE_URL`).
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const config = require('../config');
const backupStatus = require('./backup_status');

const PG_PREFIX = 'workshopone-pg-';
const PG_DUMP_EXTS = ['.dump', '.backup', '.pgdump'];

function defaultExecFile(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: 10 * 60 * 1000, maxBuffer: 32 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Parse a PostgreSQL connection URL into child-process PG* environment variables so
 * credentials (PGPASSWORD) are never passed on pg_dump / pg_restore CLI argv.
 */
function buildPgExecEnv(databaseUrl, baseEnv = process.env) {
  let u;
  try {
    u = new URL(String(databaseUrl || ''));
  } catch {
    throw new Error('Invalid DATABASE_URL for PostgreSQL backup/restore');
  }
  if (!/^postgres(?:ql)?:$/i.test(u.protocol)) {
    throw new Error('Invalid DATABASE_URL protocol for PostgreSQL backup/restore');
  }
  const env = { ...baseEnv };
  for (const key of [
    'PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE',
    'PGSSLMODE', 'PGSSLROOTCERT', 'PGSSLCERT', 'PGSSLKEY',
    'PGAPPNAME', 'PGCONNECT_TIMEOUT',
  ]) {
    delete env[key];
  }

  const dbName = decodeURIComponent(u.pathname.replace(/^\/+/, ''));
  if (!dbName) throw new Error('DATABASE_URL must specify a database name');
  env.PGDATABASE = dbName;

  const hostParam = u.searchParams.get('host');
  if (hostParam) env.PGHOST = hostParam;
  else if (u.hostname) env.PGHOST = u.hostname.replace(/^\[|\]$/g, '');
  if (u.port) env.PGPORT = u.port;
  if (u.username) env.PGUSER = decodeURIComponent(u.username);
  if (u.password) env.PGPASSWORD = decodeURIComponent(u.password);

  const paramMap = [
    ['sslmode', 'PGSSLMODE'],
    ['sslrootcert', 'PGSSLROOTCERT'],
    ['sslcert', 'PGSSLCERT'],
    ['sslkey', 'PGSSLKEY'],
    ['application_name', 'PGAPPNAME'],
    ['connect_timeout', 'PGCONNECT_TIMEOUT'],
  ];
  for (const [param, envKey] of paramMap) {
    const val = u.searchParams.get(param);
    if (val) env[envKey] = val;
  }

  return { dbName, env };
}

function countFilesRecursive(dir) {
  if (!dir || !fs.existsSync(dir)) return 0;
  let count = 0;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) count += countFilesRecursive(full);
      else if (entry.isFile()) count++;
    }
  } catch (_) {}
  return count;
}

function listPgDumps(dir = config.backupDir) {
  if (!dir || !fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const lower = name.toLowerCase();
    if (!PG_DUMP_EXTS.some((ext) => lower.endsWith(ext))) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (!st.isFile() || st.size <= 0) continue;
      out.push({
        name,
        full,
        bytes: st.size,
        mb: +(st.size / (1024 * 1024)).toFixed(2),
        mtimeMs: st.mtimeMs,
        mtime: st.mtime.toISOString(),
        isAuto: name.startsWith(PG_PREFIX) || name.startsWith('workshopone-'),
      });
    } catch (_) {}
  }
  out.sort((a, b) => b.name.localeCompare(a.name) || b.mtimeMs - a.mtimeMs);
  return out;
}

function isoWeekKey(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function parseDumpDate(entry) {
  const m = entry.name.match(/(\d{4})-?(\d{2})-?(\d{2})T(\d{2})[-:]?(\d{2})[-:]?(\d{2})/);
  if (m) {
    const dt = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
    if (!Number.isNaN(dt.getTime())) return dt;
  }
  return new Date(entry.mtimeMs);
}

/**
 * Tiered retention pruning (recent + daily + weekly + monthly).
 * Never removes manually named non-prefix dump files.
 */
function prunePgTiered(dir = config.backupDir, opts = {}) {
  const envKeepRecent = process.env.PG_BACKUP_KEEP_RECENT !== undefined && String(process.env.PG_BACKUP_KEEP_RECENT).trim() !== ''
    ? process.env.PG_BACKUP_KEEP_RECENT
    : undefined;
  const maxRecent = Math.max(1, Number(opts.maxKeep ?? envKeepRecent ?? config.backupRetention ?? 10));
  const keepDaily = Math.max(0, Number(opts.keepDaily ?? process.env.PG_BACKUP_KEEP_DAILY ?? 7));
  const keepWeekly = Math.max(0, Number(opts.keepWeekly ?? process.env.PG_BACKUP_KEEP_WEEKLY ?? 4));
  const keepMonthly = Math.max(0, Number(opts.keepMonthly ?? process.env.PG_BACKUP_KEEP_MONTHLY ?? 6));

  const dumps = listPgDumps(dir).filter((d) => d.isAuto);
  const keepSet = new Set();

  // 1. Always keep newest N dumps
  for (const d of dumps.slice(0, maxRecent)) keepSet.add(d.name);

  // 2. Keep newest dump per day / ISO week / month up to tier limits
  const dailyBuckets = new Set();
  const weeklyBuckets = new Set();
  const monthlyBuckets = new Set();
  for (const d of dumps) {
    const dt = parseDumpDate(d);
    const dayKey = dt.toISOString().slice(0, 10);
    const weekKey = isoWeekKey(dt);
    const monthKey = dt.toISOString().slice(0, 7);

    if (dailyBuckets.size < keepDaily && !dailyBuckets.has(dayKey)) {
      dailyBuckets.add(dayKey);
      keepSet.add(d.name);
    }
    if (weeklyBuckets.size < keepWeekly && !weeklyBuckets.has(weekKey)) {
      weeklyBuckets.add(weekKey);
      keepSet.add(d.name);
    }
    if (monthlyBuckets.size < keepMonthly && !monthlyBuckets.has(monthKey)) {
      monthlyBuckets.add(monthKey);
      keepSet.add(d.name);
    }
  }

  const removedFiles = [];
  let freedBytes = 0;
  for (const d of dumps) {
    if (keepSet.has(d.name)) continue;
    try {
      fs.unlinkSync(d.full);
      freedBytes += d.bytes;
      removedFiles.push(d.name);
      for (const sidecar of [`${d.full}.sha256`, `${d.full}.manifest.json`]) {
        if (fs.existsSync(sidecar)) {
          try {
            freedBytes += fs.statSync(sidecar).size;
            fs.unlinkSync(sidecar);
          } catch (_) {}
        }
      }
    } catch (_) {}
  }

  return {
    dir,
    totalBefore: dumps.length,
    kept: keepSet.size,
    removed: removedFiles.length,
    removedFiles,
    freedBytes,
    freedMB: +(freedBytes / (1024 * 1024)).toFixed(2),
    policy: { maxRecent, keepDaily, keepWeekly, keepMonthly },
  };
}

function keyFilePresence() {
  const mfaPath = process.env.MFA_KEY_PATH || path.join(config.root, 'data', 'mfa.key');
  const lbPath = config.hydraulicLabourBillKeyPath || path.join(config.root, 'data', 'hydraulic_labour_bill.key');
  return {
    mfa_key_present: fs.existsSync(mfaPath),
    hydraulic_labour_bill_key_present: fs.existsSync(lbPath),
  };
}

/**
 * Create a checksummed, TOC-verified PostgreSQL custom-format logical dump,
 * optionally mirror it to secondary storage, apply tiered retention, and
 * update `backup-status.json`.
 */
async function snapshotPg(opts = {}) {
  const backupDir = opts.backupDir || config.backupDir;
  const mirrorDir = opts.mirrorDir !== undefined ? opts.mirrorDir : config.backupMirrorDir;
  const databaseUrl = opts.databaseUrl || config.databaseUrl || process.env.DATABASE_URL;
  const execFileImpl = opts.execFileImpl || defaultExecFile;

  if (!databaseUrl) {
    const err = new Error('DATABASE_URL is required for PostgreSQL backup');
    backupStatus.write('snapshot', { ok: false, client: 'postgres', error: err.message }, backupDir);
    throw err;
  }

  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `${PG_PREFIX}${stamp}.dump`;
  const dumpPath = path.join(backupDir, fileName);
  const shaPath = `${dumpPath}.sha256`;
  const manifestPath = `${dumpPath}.manifest.json`;

  try {
    const { env: pgEnv } = buildPgExecEnv(databaseUrl);
    await execFileImpl('pg_dump', [
      '--format=custom',
      '--compress=6',
      '--no-owner',
      '--no-privileges',
      `--file=${dumpPath}`,
    ], { env: pgEnv });

    if (!fs.existsSync(dumpPath) || fs.statSync(dumpPath).size === 0) {
      throw new Error('pg_dump completed without producing a non-empty dump file');
    }

    // Immediate TOC verification via pg_restore --list
    const { stdout: toc } = await execFileImpl('pg_restore', ['--list', dumpPath]);
    if (!toc || !/TABLE DATA|SCHEMA/i.test(toc)) {
      throw new Error('pg_restore --list returned an empty or invalid archive TOC');
    }

    const bytes = fs.statSync(dumpPath).size;
    const sha256 = await sha256File(dumpPath);
    fs.writeFileSync(shaPath, `${sha256}  ${fileName}\n`, 'utf8');

    const attachmentCount = countFilesRecursive(opts.uploadDir || config.uploadDir);
    const hasUsers = /\bcore\s+users\b|\bTABLE DATA\b.*\busers\b/i.test(toc);
    const manifest = {
      timestamp: new Date().toISOString(),
      stamp,
      client: 'postgres',
      format: 'custom',
      file: fileName,
      bytes,
      sha256,
      tocEntries: toc.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith(';')).length,
      has_users: hasUsers,
      attachment_count: attachmentCount,
      keys: keyFilePresence(),
      revision: process.env.RELEASE_ID || process.env.GIT_REV || 'dev',
      verified_toc: true,
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    // Mirror to secondary/offsite storage when configured
    let mirror = null;
    if (mirrorDir) {
      try {
        fs.mkdirSync(mirrorDir, { recursive: true });
        fs.copyFileSync(dumpPath, path.join(mirrorDir, fileName));
        fs.copyFileSync(shaPath, path.join(mirrorDir, `${fileName}.sha256`));
        fs.copyFileSync(manifestPath, path.join(mirrorDir, `${fileName}.manifest.json`));
        prunePgTiered(mirrorDir, opts.retention || {});
        mirror = { ok: true, dir: mirrorDir };
      } catch (mErr) {
        mirror = { ok: false, dir: mirrorDir, error: mErr.message };
      }
    }

    const pruned = prunePgTiered(backupDir, opts.retention || {});

    backupStatus.write('snapshot', {
      ok: true,
      client: 'postgres',
      file: fileName,
      snapshot: fileName,
      bytes,
      sha256,
      hasUsers,
      attachmentCount,
      mirror,
    }, backupDir);

    return {
      ok: true,
      dumpPath,
      fileName,
      bytes,
      sha256,
      manifest,
      mirror,
      pruned,
    };
  } catch (err) {
    try { if (fs.existsSync(dumpPath)) fs.unlinkSync(dumpPath); } catch (_) {}
    backupStatus.write('snapshot', { ok: false, client: 'postgres', error: err.message }, backupDir);
    throw err;
  }
}

/**
 * Verify a PostgreSQL dump file (non-destructive):
 *  1. Validates SHA-256 sidecar checksum if present.
 *  2. Validates `PGDMP` custom-archive header & `pg_restore --list` TOC (checks core/cw/mtr/hydraulic schemas).
 *  3. If `scratchDatabaseUrl` (or `PG_VERIFY_DATABASE_URL`) is provided, performs a live restore rehearsal
 *     into the scratch DB and queries `core.users` & schema table count.
 *  4. Records verdict to `backup-status.json`.
 */
async function verifyPgBackup(opts = {}) {
  const backupDir = opts.backupDir || config.backupDir;
  const execFileImpl = opts.execFileImpl || defaultExecFile;
  const scratchUrl = opts.scratchDatabaseUrl !== undefined
    ? (opts.scratchDatabaseUrl || null)
    : (process.env.PG_VERIFY_DATABASE_URL || null);

  let dumpPath = opts.dumpPath || null;
  if (!dumpPath) {
    const dumps = listPgDumps(backupDir);
    if (!dumps.length) {
      const err = new Error(`No PostgreSQL dump snapshots found in ${backupDir}`);
      backupStatus.write('verify', { ok: false, client: 'postgres', error: err.message }, backupDir);
      throw err;
    }
    dumpPath = dumps[0].full;
  }

  const fileName = path.basename(dumpPath);
  let verdict = { ok: false, client: 'postgres', snapshot: fileName, error: 'Verification did not complete' };

  try {
    if (!fs.existsSync(dumpPath)) throw new Error(`Backup file not found: ${dumpPath}`);
    const st = fs.statSync(dumpPath);
    if (!st.isFile() || st.size < 16) throw new Error(`Backup file is empty or truncated: ${dumpPath}`);

    // 1. Checksum check (when .sha256 sidecar exists)
    const shaPath = `${dumpPath}.sha256`;
    const actualSha = await sha256File(dumpPath);
    let checksumVerified = false;
    if (fs.existsSync(shaPath)) {
      const expected = fs.readFileSync(shaPath, 'utf8').trim().split(/\s+/)[0];
      if (!expected || expected.toLowerCase() !== actualSha.toLowerCase()) {
        throw new Error(`SHA-256 checksum mismatch for ${fileName}: expected ${expected}, got ${actualSha}`);
      }
      checksumVerified = true;
    }

    // 2. PGDMP header check
    const fd = fs.openSync(dumpPath, 'r');
    const head = Buffer.alloc(16);
    try { fs.readSync(fd, head, 0, 16, 0); } finally { fs.closeSync(fd); }
    if (head.subarray(0, 5).toString('ascii') !== 'PGDMP') {
      throw new Error(`File ${fileName} does not start with valid PostgreSQL custom archive header (PGDMP)`);
    }

    // 3. pg_restore --list TOC inspection
    const { stdout: toc } = await execFileImpl('pg_restore', ['--list', dumpPath]);
    const tocLines = String(toc || '').split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith(';'));
    if (!tocLines.length) {
      throw new Error(`pg_restore --list returned 0 archive entries for ${fileName}`);
    }
    const hasCoreSchema = /\bSCHEMA\b.*\bcore\b|\bTABLE DATA\s+core\b/i.test(toc);
    const hasUsersTable = /\bTABLE DATA\s+core\s+users\b|\bTABLE\s+core\s+users\b/i.test(toc);

    // 4. Optional real restore rehearsal into scratch database
    let scratchRehearsal = null;
    if (scratchUrl) {
      if (scratchUrl === (opts.databaseUrl || config.databaseUrl || process.env.DATABASE_URL)) {
        throw new Error('Refusing restore rehearsal: PG_VERIFY_DATABASE_URL must not equal live DATABASE_URL');
      }
      const { dbName: scratchDbName, env: scratchEnv } = buildPgExecEnv(scratchUrl);
      await execFileImpl('pg_restore', [
        '--clean',
        '--if-exists',
        '--no-owner',
        '--no-privileges',
        '--exit-on-error',
        `--dbname=${scratchDbName}`,
        dumpPath,
      ], { env: scratchEnv });
      const { Pool } = require('pg');
      const pool = new Pool({ connectionString: scratchUrl, max: 2 });
      try {
        const { rows: [uRow] } = await pool.query('SELECT COUNT(*)::int AS c FROM core.users');
        const { rows: [tRow] } = await pool.query(
          `SELECT COUNT(*)::int AS c FROM information_schema.tables
            WHERE table_schema IN ('core', 'cw', 'mtr', 'hydraulic', 'public') AND table_type = 'BASE TABLE'`
        );
        scratchRehearsal = {
          ok: true,
          usersCount: Number(uRow?.c || 0),
          tablesCount: Number(tRow?.c || 0),
        };
      } finally {
        await pool.end();
      }
    }

    verdict = {
      ok: true,
      client: 'postgres',
      snapshot: fileName,
      bytes: st.size,
      sha256: actualSha,
      checksumVerified,
      tocEntries: tocLines.length,
      hasCoreSchema,
      hasUsers: hasUsersTable,
      scratchRehearsal,
      method: scratchRehearsal ? 'pg_restore_scratch_verified' : 'pg_restore_toc_verified',
      verified_at: new Date().toISOString(),
    };
    backupStatus.write('verify', verdict, backupDir);
    return verdict;
  } catch (err) {
    verdict = { ok: false, client: 'postgres', snapshot: fileName, error: err.message };
    backupStatus.write('verify', verdict, backupDir);
    throw err;
  }
}

/**
 * Destructive restore into target PostgreSQL database.
 * Strictly requires `confirmYes: true` and passes pre-restore verification first.
 */
async function restorePgBackup(opts = {}) {
  const { dumpPath, confirmYes = false, execFileImpl = defaultExecFile } = opts;
  const databaseUrl = opts.databaseUrl || config.databaseUrl || process.env.DATABASE_URL;
  if (!confirmYes) {
    throw new Error('Refusing destructive PostgreSQL restore without explicit --yes confirmation');
  }
  if (!databaseUrl) throw new Error('DATABASE_URL is required for PostgreSQL restore');
  if (!dumpPath || !fs.existsSync(dumpPath)) throw new Error(`Backup dump not found: ${dumpPath}`);

  // Pre-verify archive integrity, checksum & TOC BEFORE touching the target database
  const preCheck = await verifyPgBackup({
    dumpPath,
    backupDir: opts.backupDir || path.dirname(dumpPath),
    scratchDatabaseUrl: null,
    execFileImpl,
  });

  const { dbName, env: pgEnv } = buildPgExecEnv(databaseUrl);
  await execFileImpl('pg_restore', [
    '--clean',
    '--if-exists',
    '--no-owner',
    '--no-privileges',
    '--single-transaction',
    '--exit-on-error',
    `--dbname=${dbName}`,
    dumpPath,
  ], { env: pgEnv });

  return {
    ok: true,
    restored: path.basename(dumpPath),
    preCheck,
    restoredAt: new Date().toISOString(),
  };
}

module.exports = {
  PG_PREFIX,
  listPgDumps,
  prunePgTiered,
  snapshotPg,
  verifyPgBackup,
  restorePgBackup,
  sha256File,
  buildPgExecEnv,
  keyFilePresence,
};
