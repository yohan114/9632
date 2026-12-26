'use strict';

// PostgreSQL 16+ operational & sign-in diagnostic CLI:
//   node scripts/doctor.js
//
// Read-only. Changes nothing and never prints password hashes or database credentials.

const fs = require('fs');
const path = require('path');
const config = require('../src/config');

const ok = (s) => `  OK    ${s}`;
const bad = (s) => `  ****  ${s}`;
const info = (s) => `        ${s}`;
let problems = 0;
const fail = (s) => { problems++; console.log(bad(s)); };

function redactDbUrl(raw) {
  if (!raw) return '(unset)';
  try {
    const u = new URL(raw);
    if (u.password) u.password = '****';
    return u.toString();
  } catch {
    return '(configured — masked)';
  }
}

async function runPostgresDoctor() {
  console.log('\nWorkshopOne — PostgreSQL operational & sign-in diagnosis\n' + '='.repeat(64));

  const envFile = path.join(config.root, '.env');
  console.log('\n1. PostgreSQL Database');
  console.log(info(`DB_CLIENT          : ${config.dbClient}`));
  console.log(info(`DATABASE_URL       : ${redactDbUrl(config.databaseUrl)}`));
  console.log(info(`.env read from     : ${envFile}${fs.existsSync(envFile) ? '' : '  (MISSING — environment vars only)'}`));

  try {
    config.assertPostgresConfig();
  } catch (err) {
    fail(err.message);
    console.log('\n' + '='.repeat(64));
    console.log(`${problems} problem(s) found — configure DATABASE_URL in .env first.\n`);
    process.exit(1);
  }

  const { coreDb, closeRuntimeDb } = require('../src/db/runtime');
  const authRepo = require('../src/db/repos/authRepo');
  const db = coreDb();

  try {
    const t0 = Date.now();
    const ver = await db.get('SELECT version() AS v, current_database() AS db');
    const latency = Date.now() - t0;
    console.log(ok(`Connected to "${ver.db}" in ${latency}ms`));
    console.log(info(`Server             : ${String(ver.v || '').split(',')[0]}`));

    const migs = await db.get('SELECT COUNT(*)::int AS c FROM public.schema_migrations').catch(() => null);
    if (!migs || !migs.c) {
      fail('public.schema_migrations has 0 rows — run `npm run migrate` before starting the server.');
    } else {
      console.log(ok(`${migs.c} schema migration(s) recorded in public.schema_migrations`));
    }

    const schemas = await db.all(
      `SELECT schema_name FROM information_schema.schemata WHERE schema_name IN ('core', 'cw', 'mtr', 'hydraulic', 'public') ORDER BY schema_name`
    );
    console.log(info(`Schemas present    : ${schemas.map((s) => s.schema_name).join(', ') || '(none)'}`));

    // ---- 2. Accounts ----
    console.log('\n2. Accounts (core.users)');
    const users = await db.all('SELECT id, username, active, must_change_password, mfa_enabled FROM core.users ORDER BY username');
    if (!users.length) {
      fail('NO ACCOUNTS AT ALL in core.users. Every password will be refused as incorrect.');
    } else {
      console.log(ok(`${users.length} account(s):`));
      for (const u of users) {
        const roles = (await authRepo.rolesForUser(Number(u.id))).join(',') || 'no roles';
        const active = u.active === true || Number(u.active) === 1;
        const mustChange = u.must_change_password === true || Number(u.must_change_password) === 1;
        console.log(info(
          `  ${active ? ' ' : 'INACTIVE '}${String(u.username).padEnd(14)}` +
          `${mustChange ? 'must change pw  ' : '                '}${roles}`
        ));
      }
      console.log(info('  Reset a password: node scripts/admin.js set-password <username> "<temp-password>"'));
    }

    // ---- 3. Serving & Keys ----
    console.log('\n3. Serving, Encryption Keys & Backups');
    console.log(info(`HOST / PORT        : ${config.host}:${config.port}`));
    if (config.isProduction && config.host === '0.0.0.0') {
      fail('Bound to 0.0.0.0 in production — set HOST=127.0.0.1 in .env behind nginx.');
    } else {
      console.log(ok(config.isProduction ? 'Bound to loopback interface.' : 'Development bind.'));
    }
    const keys = require('../src/lib/pg_backup').keyFilePresence();
    console.log(keys.mfa_key_present ? ok('MFA encryption key present') : info('MFA key not yet created (created on first 2FA enrolment)'));
    console.log(keys.hydraulic_labour_bill_key_present ? ok('Hydraulic labour bill seal key present') : info('Hydraulic labour bill seal key not present'));

    const bSum = require('../src/lib/security_audit_pg').buildPgBackupSummary();
    if (bSum.ok) {
      console.log(ok(`PostgreSQL backup healthy (${bSum.newest_snapshot}, ${bSum.snapshot_count} dump(s), ${bSum.total_mb} MB)`));
    } else {
      console.log(info(`PostgreSQL backup status: ${bSum.snapshot_count} dump(s) in ${bSum.backup_dir}; stale=${bSum.snapshot_stale}, verify_overdue=${bSum.verify_overdue}`));
    }

    // ---- 4. Sessions ----
    console.log('\n4. Recent sign-ins (core.sessions)');
    const liveRow = await db.get(
      `SELECT COUNT(*)::int AS c FROM core.sessions
        WHERE (CASE WHEN CAST(expires_at AS TEXT) ~ '(Z|[+-][0-9]{2}(:?[0-9]{2})?)$'
                    THEN CAST(expires_at AS TIMESTAMPTZ)
                    ELSE CAST(expires_at AS TIMESTAMP) AT TIME ZONE 'UTC' END) > CURRENT_TIMESTAMP`
    );
    console.log(info(`${liveRow ? liveRow.c : 0} session(s) currently valid`));
    const recent = await db.all(
      `SELECT s.ip, s.created_at, u.username
         FROM core.sessions s
         JOIN core.users u ON u.id = s.user_id
        ORDER BY s.id DESC LIMIT 5`
    );
    if (!recent.length) console.log(info('No sign-in has ever succeeded on this database.'));
    for (const r of recent) console.log(info(`  ${r.created_at}  ${String(r.username).padEnd(14)} from ${r.ip || '(no address recorded)'}`));
    const cf = recent.filter((r) => /^(104\.|172\.6[4-9]\.|172\.7[01]\.|162\.158\.|141\.101\.|108\.162\.)/.test(String(r.ip || '')));
    if (cf.length) {
      fail('Cloudflare edge IP recorded in sessions — verify nginx real-IP configuration.');
    }
  } catch (err) {
    fail(`PostgreSQL check failed: ${err && err.message ? err.message : err}`);
  } finally {
    try { await closeRuntimeDb(); } catch (_) {}
  }

  console.log('\n' + '='.repeat(64));
  console.log(problems ? `${problems} problem(s) found — see the **** lines above.\n` : 'Nothing obviously wrong.\n');
  process.exit(problems ? 1 : 0);
}

runPostgresDoctor().catch((err) => {
  console.error(err);
  process.exit(1);
});
