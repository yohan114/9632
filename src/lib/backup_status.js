'use strict';

// The last result of each backup job, kept beside the backups themselves.
//
// A backup that fails quietly is worse than none, because everyone believes it is there. Until now
// the only record of a failed snapshot or a failed mirror copy was one line in the server log, and
// the restore check printed its verdict to a terminal nobody was watching. This file is where each
// job writes how it went, so /api/health can tell an admin at a glance.
//
// Tracks the last result of each PostgreSQL backup / verify job in backup-status.json
// so /api/health can report backup freshness and restore verification status.

const fs = require('fs');
const path = require('path');
const config = require('../config');

const FILE = (dir = config.backupDir) => path.join(dir, 'backup-status.json');

function read(dir = config.backupDir) {
  try { return JSON.parse(fs.readFileSync(FILE(dir), 'utf8')); } catch { return {}; }
}

/** Merge one job's result into the status file. Never throws — a status write must not fail a backup. */
function write(key, value, dir = config.backupDir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const next = { ...read(dir), [key]: { ...value, at: new Date().toISOString() } };
    const tmp = FILE(dir) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
    fs.renameSync(tmp, FILE(dir)); // whole file or nothing: a crash mid-write cannot leave half a JSON
  } catch (e) {
    console.error('Could not record backup status:', e.message);
  }
}

const PG_DUMP_EXTS = ['.dump', '.backup', '.pgdump'];

/** Newest snapshot on disk, by name (names are ISO timestamps). */
function newestSnapshot(prefix = 'workshopone-', dir = config.backupDir) {
  try {
    if (!fs.existsSync(dir)) return null;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const allCandidates = entries
      .filter((e) => (
        e.name.startsWith(prefix) &&
        !e.name.endsWith('.manifest.json') &&
        !e.name.endsWith('.sha256') &&
        !e.name.endsWith('.tmp') &&
        e.name !== 'backup-status.json'
      ))
      .map((e) => e.name)
      .sort();

    if (!allCandidates.length) return null;
    const pgDumpCandidates = allCandidates.filter((n) => PG_DUMP_EXTS.some((ext) => n.toLowerCase().endsWith(ext)));
    const candidates = pgDumpCandidates.length ? pgDumpCandidates : allCandidates;
    const name = candidates[candidates.length - 1];
    const fullPath = path.join(dir, name);
    const st = fs.statSync(fullPath);

    let isMulti = false;
    let hasUsers = false;
    let bytes = st.size;
    let manifestData = null;

    if (st.isDirectory()) {
      isMulti = true;
      const manifestPath = path.join(fullPath, 'manifest.json');
      if (fs.existsSync(manifestPath)) {
        try {
          manifestData = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
          hasUsers = !!manifestData.has_users;
          bytes = manifestData.total_bytes || bytes;
        } catch (_) {}
      }
    } else {
      const sidecarManifest = path.join(dir, `${name}.manifest.json`);
      const legacyManifest = name.endsWith('.db') ? path.join(dir, name.replace(/\.db$/, '.manifest.json')) : null;
      const manifestPath = fs.existsSync(sidecarManifest)
        ? sidecarManifest
        : (legacyManifest && fs.existsSync(legacyManifest) ? legacyManifest : null);
      if (manifestPath) {
        try {
          manifestData = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
          hasUsers = !!manifestData.has_users;
        } catch (_) {}
      }
    }

    return {
      name,
      bytes,
      isMulti,
      hasUsers,
      ageMinutes: Math.round((Date.now() - st.mtimeMs) / 60000),
      manifest: manifestData
    };
  } catch { return null; }
}

/** The summary /api/health shows an admin. */
function summary(dir = config.backupDir) {
  const s = read(dir);
  const newest = newestSnapshot('workshopone-', dir);
  const intervalMin = config.backupIntervalMinutes || 0;
  // "Stale" = more than two missed intervals. With snapshots every 30 minutes, an hour and a half
  // without one means the scheduler, the disk or the database is in trouble.
  const stale = intervalMin > 0 && (!newest || newest.ageMinutes > intervalMin * 3);
  const verifyAgeDays = s.verify && s.verify.at ? (Date.now() - Date.parse(s.verify.at)) / 86400000 : null;
  const verifyOverdue = verifyAgeDays == null || verifyAgeDays > 8;

  const hasUsers = Boolean((newest && newest.hasUsers) || (s.snapshot && s.snapshot.hasUsers));

  return {
    newest_snapshot: newest,
    snapshot_stale: stale,
    has_users: hasUsers,
    last_snapshot: s.snapshot || null,
    last_verify: s.verify || null,
    // The restore check runs weekly. Older than 8 days means the timer is not running.
    verify_overdue: verifyAgeDays == null || verifyAgeDays > 8,
    // A backup nobody has restored is a hope, not a backup: "ok" also needs a passing restore check
    // inside the last 8 days, as it did before (security stage 0). A failed check makes it not ok.
    ok: !stale && !!(s.snapshot && s.snapshot.ok) && hasUsers && !(s.snapshot && s.snapshot.mirror && s.snapshot.mirror.ok === false)
      && !!(s.verify && s.verify.ok) && verifyAgeDays != null && verifyAgeDays <= 8,
  };
}

module.exports = { read, write, summary, newestSnapshot, FILE };
