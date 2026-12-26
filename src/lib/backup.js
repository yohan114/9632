'use strict';

// PostgreSQL 16+ backup facade.
// Delegates all snapshot, listing, and tiered retention operations to src/lib/pg_backup.js
// (pg_dump --format=custom + SHA-256 + TOC verification + secondary mirror).

const config = require('../config');
const pgBackup = require('./pg_backup');

const PREFIX = pgBackup.PREFIX;

async function snapshot(opts = {}) {
  const res = await pgBackup.snapshotPg(opts);
  return res.dumpPath;
}

function listBackups(dir = config.backupDir) {
  const dumps = pgBackup.listPgDumps(dir);
  const totalBytes = dumps.reduce((sum, d) => sum + Number(d.bytes || 0), 0);
  const autoCount = dumps.filter((d) => d.kind === 'auto').length;
  const manualCount = dumps.filter((d) => d.kind !== 'auto').length;
  return {
    dir,
    client: 'postgres',
    retention: config.backupRetention || 10,
    intervalMinutes: config.backupIntervalMinutes || 0,
    totalBytes,
    totalMB: +(totalBytes / (1024 * 1024)).toFixed(2),
    autoCount,
    manualCount,
    sidecarCount: 0,
    files: dumps.slice(0, 50).map((d) => ({
      name: d.name,
      kind: d.kind,
      bytes: d.bytes,
      mb: +(d.bytes / (1024 * 1024)).toFixed(2),
      mtime: d.mtime,
    })),
  };
}

function prune(dir = config.backupDir, maxKeepOverride = null) {
  const opts = Number.isInteger(maxKeepOverride) && maxKeepOverride >= 1
    ? { recentCount: maxKeepOverride }
    : {};
  const res = pgBackup.prunePgTiered(dir, opts);
  return {
    deletedCount: res.removed,
    snapshotsDeleted: res.removed,
    sidecarsRemoved: 0,
    freedBytes: res.freedBytes,
    freedMB: +(res.freedBytes / (1024 * 1024)).toFixed(2),
    remainingAutoCount: res.kept,
    keep: Number.isInteger(maxKeepOverride) ? maxKeepOverride : (config.backupRetention || 10),
  };
}

function startScheduler() {
  if (!config.backupIntervalMinutes) return null;
  const ms = config.backupIntervalMinutes * 60 * 1000;
  const timer = setInterval(() => {
    pgBackup.snapshotPg().catch((err) => console.error('Scheduled PostgreSQL backup error:', err.message));
  }, ms);
  timer.unref();
  return timer;
}

module.exports = { snapshot, startScheduler, prune, listBackups, PREFIX };
