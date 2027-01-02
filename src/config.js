'use strict';

const fs = require('fs');
const path = require('path');

// Minimal .env loader (avoids an extra dependency). Only sets vars not already
// present in the real environment, so container/CI env always wins.
//
// Rules:
//   1. WITHIN THE FILE, THE LAST LINE WINS (matching dotenv and standard config files).
//      Duplicate keys emit a warning so misconfigurations are never silent.
//   2. AN UNQUOTED VALUE ENDS AT ` #` (inline comment). Quote values containing `#`.
function loadDotEnv(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return; // no .env file — rely on process environment variables
  }

  const parsed = new Map();
  const repeated = new Set();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    } else {
      const comment = val.match(/\s#/);
      if (comment) val = val.slice(0, comment.index).trim();
    }
    if (parsed.has(key)) repeated.add(key);
    parsed.set(key, val);
  }

  for (const key of repeated) {
    console.warn(`.env: "${key}" is set more than once — the last one wins ("${parsed.get(key)}")`);
  }
  for (const [key, val] of parsed) {
    if (!(key in process.env)) process.env[key] = val;
  }
}

const ROOT = path.resolve(__dirname, '..');
loadDotEnv(path.join(ROOT, '.env'));

function int(name, def) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) ? v : def;
}

function num(name, def) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) ? v : def;
}

let legacyEnvWarned = false;

/**
 * Enforce PostgreSQL 16+ only runtime configuration.
 * Fails fast with a clear, actionable error if DATABASE_URL is missing/invalid
 * or if an unsupported DB_CLIENT (such as "sqlite") is configured.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} Validated PostgreSQL connection URL
 */
function assertPostgresConfig(env = process.env) {
  const rawClient = env.DB_CLIENT != null ? String(env.DB_CLIENT).trim() : '';
  if (rawClient && rawClient.toLowerCase() !== 'postgres') {
    throw new Error(
      `WorkshopOne is PostgreSQL 16+ only. DB_CLIENT="${rawClient}" is no longer supported; ` +
      'remove DB_CLIENT or set DB_CLIENT=postgres and configure DATABASE_URL.'
    );
  }

  const url = env.DATABASE_URL != null ? String(env.DATABASE_URL).trim() : '';
  if (!url) {
    throw new Error(
      'DATABASE_URL is required (expected postgresql://user:pass@host:5432/dbname). ' +
      'WorkshopOne is PostgreSQL 16+ only and has no SQLite runtime fallback.'
    );
  }
  if (!/^postgres(?:ql)?:\/\/.+/i.test(url)) {
    throw new Error(
      'Invalid DATABASE_URL: must begin with "postgresql://" or "postgres://". ' +
      'WorkshopOne is PostgreSQL 16+ only.'
    );
  }

  if (!legacyEnvWarned && env === process.env) {
    legacyEnvWarned = true;
    const deprecated = ['DB_PATH', 'HYDRAULIC_DB', 'HYDRAULIC_DB_PATH', 'MULTIDB']
      .filter((k) => env[k] != null && String(env[k]).trim() !== '');
    if (deprecated.length) {
      console.warn(
        `[config] Ignoring deprecated SQLite environment variable(s): ${deprecated.join(', ')}. ` +
        'WorkshopOne runs exclusively on PostgreSQL via DATABASE_URL.'
      );
    }
  }

  return url;
}

const config = {
  root: ROOT,
  port: int('PORT', 3000),
  host: process.env.HOST || '0.0.0.0', // bind all interfaces on LAN; set HOST=127.0.0.1 behind nginx
  dbClient: 'postgres',
  databaseUrl: process.env.DATABASE_URL ? String(process.env.DATABASE_URL).trim() : null,
  pgVerifyDatabaseUrl: process.env.PG_VERIFY_DATABASE_URL ? String(process.env.PG_VERIFY_DATABASE_URL).trim() : null,
  assertPostgresConfig,

  // NOT USED, and deliberately left saying so. A session token is 32 random bytes from
  // crypto.randomBytes stored server-side in `core.sessions` — nothing is signed.
  sessionSecret: process.env.SESSION_SECRET || 'unused-session-tokens-are-random',
  sessionCookieName: (process.env.SESSION_COOKIE_NAME && process.env.SESSION_COOKIE_NAME.trim()) || 'wo_session',
  sessionTtlHours: int('SESSION_TTL_HOURS', 12),
  sessionIdleMinutes: int('SESSION_IDLE_MINUTES', 120),

  uploadDir: path.resolve(ROOT, process.env.UPLOAD_DIR || './uploads'),
  crashLog: path.resolve(ROOT, process.env.CRASH_LOG || './logs/workshopone-crash.log'),
  backupDir: path.resolve(ROOT, process.env.BACKUP_DIR || './backups'),
  backupMirrorDir: process.env.BACKUP_MIRROR_DIR ? path.resolve(ROOT, process.env.BACKUP_MIRROR_DIR) : null,
  backupIntervalMinutes: int('BACKUP_INTERVAL_MINUTES', 30),
  backupRetention: int('BACKUP_RETENTION', 10),
  backupVerifyMaxAgeHours: int('BACKUP_VERIFY_MAX_AGE_HOURS', 8 * 24),
  dailyReportsIntervalMinutes: int('DAILY_REPORTS_INTERVAL_MINUTES', 60),
  forecastWindowDays: int('FORECAST_WINDOW_DAYS', 90),
  lowStockDays: int('LOW_STOCK_DAYS', 14),
  anomalyConsumptionFactor: num('ANOMALY_CONSUMPTION_FACTOR', 2.5),
  anomalyPriceSpikeFactor: num('ANOMALY_PRICE_SPIKE_FACTOR', 1.5),
  isProduction: process.env.NODE_ENV === 'production',

  // Optional external Service Planner link
  servicePlannerUrl: process.env.SERVICE_PLANNER_URL || 'http://localhost:3300',
  servicePlannerToken: process.env.SERVICE_PLANNER_TOKEN || '',
  ceypetcoSyncEnabled: !['0', 'false', 'no', 'off'].includes(String(process.env.CEYPETCO_SYNC_ENABLED || 'true').trim().toLowerCase()),
  ceypetcoSyncIntervalMinutes: int('CEYPETCO_SYNC_INTERVAL_MINUTES', 30),

  // Integrated Hydraulic Hose Repair & Smart Billing subsystem (PostgreSQL `hydraulic` schema)
  hydraulicEnabled: !['0', 'false', 'no', 'off'].includes(String(process.env.HYDRAULIC_ENABLED || '1').trim().toLowerCase()),
  hydraulicLabourBillKeyPath: path.resolve(ROOT, process.env.HYDRAULIC_LABOUR_BILL_KEY_PATH || './data/hydraulic_labour_bill.key'),
};

module.exports = config;
