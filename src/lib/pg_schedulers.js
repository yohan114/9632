'use strict';

/**
 * PostgreSQL Advisory-Locked Background Schedulers & Startup Tasks (PR 7).
 *
 * Restores every scheduler previously skipped in PostgreSQL mode (`src/server.js` and
 * `src/hydraulic/index.js`) with PostgreSQL-native async implementations coordinated via
 * `pg_try_advisory_lock(hashtext($1))` so multiple application replicas never execute
 * duplicate jobs concurrently:
 *
 *   1. `pg:backup`                  — Scheduled `pg_dump` backup + TOC verify + tiered retention
 *   2. `pg:daily_reports`           — Hourly workshop `daily_report_snapshots` refresh
 *   3. `pg:vehicle_documents`       — Hourly statutory document future-version promotion & reminders
 *   4. `pg:ceypetco_sync`           — Periodic official Ceypetco retail fuel tariff sync
 *   5. `pg:reconcile_aliases`       — Startup + periodic unresolved `core.asset_aliases` linker
 *   6. `pg:hydraulic_labour_bills`  — Startup + hourly Hydraulic Labour Bill trigger evaluator
 *   7. `pg:hydraulic_asset_links`   — Startup Hydraulic Machine <-> WorkshopOne Asset auto-linker
 */

const config = require('../config');
const { formatDateOnly, normalizeSchemaCode } = require('../db/adapter');
const { coreDb, workshopDb } = require('../db/runtime');
const access = require('./access_async');
const emitter = require('./emitter');
const pgBackup = require('./pg_backup');
const ceypetcoSync = require('./fuel/ceypetco_sync');

const schedulerState = new Map();

function recordJobState(name, patch) {
  const prev = schedulerState.get(name) || { name, runs: 0, skippedLocked: 0, errors: 0 };
  schedulerState.set(name, { ...prev, ...patch });
}

/**
 * Execute `fn` only if this process acquires the PostgreSQL advisory lock for `lockName`.
 * Uses a dedicated client checked out from `adapter.pool` when available so the lock
 * acquire and release are guaranteed to execute on the exact same backend connection.
 */
async function withPgAdvisoryLock(lockName, fn, adapter = coreDb()) {
  if (adapter && adapter.pool && typeof adapter.pool.connect === 'function') {
    const client = await adapter.pool.connect();
    let acquired = false;
    try {
      const res = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [String(lockName)]);
      acquired = Boolean(res && res.rows && res.rows[0] && res.rows[0].locked);
      if (!acquired) {
        recordJobState(lockName, {
          skippedLocked: ((schedulerState.get(lockName) || {}).skippedLocked || 0) + 1,
          lastSkippedAt: new Date().toISOString(),
        });
        return { skipped: true, reason: 'advisory_lock_held' };
      }
      const value = await fn();
      return { skipped: false, value };
    } finally {
      if (acquired) {
        try { await client.query('SELECT pg_advisory_unlock(hashtext($1))', [String(lockName)]); } catch (_) {}
      }
      client.release();
    }
  }

  // Fallback for mocked or transaction-only adapters in unit tests
  if (adapter && typeof adapter.withTransaction === 'function') {
    return adapter.withTransaction(async (tx) => {
      const row = await tx.get('SELECT pg_try_advisory_xact_lock(hashtext(?)) AS locked', [String(lockName)]);
      if (!row || !row.locked) {
        recordJobState(lockName, {
          skippedLocked: ((schedulerState.get(lockName) || {}).skippedLocked || 0) + 1,
          lastSkippedAt: new Date().toISOString(),
        });
        return { skipped: true, reason: 'advisory_lock_held' };
      }
      const value = await fn(tx);
      return { skipped: false, value };
    });
  }

  const value = await fn();
  return { skipped: false, value };
}

// ---------------------------------------------------------------------------
// 1. Async PG Pending Asset Aliases Reconciliation
// ---------------------------------------------------------------------------

async function reconcilePendingAliasesPg(db = coreDb()) {
  const pending = await db.all(
    `SELECT id, raw_norm
       FROM core.asset_aliases
      WHERE COALESCE(resolved, 0) = 0
        AND raw_norm IS NOT NULL
        AND TRIM(raw_norm) <> ''
      ORDER BY id ASC
      LIMIT 500`
  );
  let linked = 0;
  for (const row of pending) {
    const norm = String(row.raw_norm || '').trim();
    if (!norm) continue;
    const hit = await db.get(
      `SELECT id
         FROM core.assets
        WHERE (code_norm = ?
            OR UPPER(REPLACE(REPLACE(COALESCE(ec_code, ''), '-', ''), ' ', '')) = ?
            OR UPPER(REPLACE(REPLACE(COALESCE(registration, ''), '-', ''), ' ', '')) = ?)
          AND LOWER(COALESCE(status, 'active')) NOT IN ('scrapped', 'decommissioned', 'sold', 'disposed')
        ORDER BY in_register DESC, id ASC
        LIMIT 1`,
      [norm, norm, norm]
    );
    if (hit && hit.id) {
      await db.run(
        `UPDATE core.asset_aliases
            SET asset_id = ?, resolved = 1, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND COALESCE(resolved, 0) = 0`,
        [Number(hit.id), Number(row.id)]
      );
      linked++;
    }
  }
  return { checked: pending.length, linked };
}

// ---------------------------------------------------------------------------
// 2. Async PG Ceypetco Official Fuel Price Sync
// ---------------------------------------------------------------------------

async function writeSettingPg(db, key, value) {
  try {
    await db.run(
      `INSERT INTO core.settings (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [key, value == null ? '' : String(value)]
    );
  } catch (_) {}
}

async function syncCeypetcoPricesPg({ actorId = null, trigger = 'auto', fetchImpl, timeoutMs, db = coreDb() } = {}) {
  const nowIso = new Date().toISOString();
  const isAutoSource = (s) => /^(CEYPETCO_AUTO|Auto-fetched|Historical price from ceypetco)/i.test(String(s || '').trim());

  try {
    const fetched = await ceypetcoSync.fetchCeypetcoPrices({ fetchImpl, timeoutMs });
    const stored = [];
    const updated = [];
    const unchanged = [];
    const skippedManual = [];
    const fallbackToday = ceypetcoSync.todayColomboStr();

    await db.withTransaction(async (tx) => {
      for (const item of fetched.items) {
        const effDate = item.effectiveDate || fallbackToday;
        const exact = await tx.get(
          `SELECT id, price_per_litre_cents, source
             FROM core.fuel_prices
            WHERE fuel_type = ? AND CAST(effective_date AS TEXT) = ?
            LIMIT 1`,
          [item.code, effDate]
        );
        const latest = await tx.get(
          `SELECT id, price_per_litre_cents, CAST(effective_date AS TEXT) AS effective_date, source
             FROM core.fuel_prices
            WHERE UPPER(COALESCE(fuel_type, fuel_kind)) = ?
            ORDER BY effective_date DESC, id DESC
            LIMIT 1`,
          [item.code]
        );
        const latestEffDate = latest ? formatDateOnly(latest.effective_date) : null;

        if (exact) {
          const prevCents = Number(exact.price_per_litre_cents);
          if (prevCents === Number(item.priceCents)) {
            unchanged.push({ code: item.code, label: item.label, priceCents: item.priceCents, effectiveDate: effDate });
          } else if (isAutoSource(exact.source)) {
            await tx.run(
              `UPDATE core.fuel_prices
                  SET fuel_kind = ?,
                      price_per_litre_cents = ?,
                      price_per_litre = ?,
                      source = 'CEYPETCO_AUTO',
                      notes = 'Auto-fetched from ceypetco.gov.lk'
                WHERE id = ?`,
              [item.code, item.priceCents, item.priceCents / 100, Number(exact.id)]
            );
            updated.push({ code: item.code, label: item.label, priceCents: item.priceCents, previousCents: prevCents, effectiveDate: effDate });
          } else {
            skippedManual.push({ code: item.code, label: item.label, priceCents: item.priceCents, existingCents: prevCents, source: exact.source, effectiveDate: effDate });
          }
        } else if (
          latest &&
          latestEffDate &&
          latestEffDate > effDate &&
          Number(latest.price_per_litre_cents) === Number(item.priceCents)
        ) {
          unchanged.push({ code: item.code, label: item.label, priceCents: item.priceCents, effectiveDate: latestEffDate });
        } else {
          await tx.run(
            `INSERT INTO core.fuel_prices (
               fuel_type, fuel_kind, price_per_litre_cents, price_per_litre,
               effective_date, notes, source, created_by, entered_by
             ) VALUES (?, ?, ?, ?, ?, 'Auto-fetched from ceypetco.gov.lk', 'CEYPETCO_AUTO', ?, ?)`,
            [item.code, item.code, item.priceCents, item.priceCents / 100, effDate, actorId || null, actorId ? String(actorId) : 'CEYPETCO_AUTO']
          );
          stored.push({ code: item.code, label: item.label, priceCents: item.priceCents, effectiveDate: effDate });
        }
      }

      await writeSettingPg(tx, 'ceypetco_last_sync_at', nowIso);
      await writeSettingPg(tx, 'ceypetco_last_sync_status', 'ok');
      await writeSettingPg(tx, 'ceypetco_last_sync_error', '');
      await writeSettingPg(tx, 'ceypetco_last_sync_source', fetched.source);
      if (stored.length > 0 || updated.length > 0) {
        await writeSettingPg(tx, 'ceypetco_last_change_at', nowIso);
      }
    });

    const changed = stored.length > 0 || updated.length > 0;
    if (changed) {
      await access.recordAudit({
        userId: actorId || null,
        entity: 'fuel_price',
        entityId: null,
        action: 'fuel.price.synced',
        after: { trigger, source: fetched.source, stored, updated },
        reason: `Ceypetco PG tariff sync (${fetched.source})`,
      }, db).catch(() => {});
    }

    return { source: fetched.source, fetchedCount: fetched.items.length, stored, updated, unchanged, skippedManual, changed };
  } catch (err) {
    const errMsg = String(err && err.message ? err.message : err).slice(0, 300);
    await writeSettingPg(db, 'ceypetco_last_sync_at', nowIso);
    await writeSettingPg(db, 'ceypetco_last_sync_status', 'error');
    await writeSettingPg(db, 'ceypetco_last_sync_error', errMsg);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// 3. Async PG Vehicle Documents Future-Version Promotion & Reminder Engine
// ---------------------------------------------------------------------------

function getColomboToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Colombo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function daysBetween(fromDate, validUntil) {
  const d1 = Date.parse(`${String(fromDate).slice(0, 10)}T00:00:00Z`);
  const d2 = Date.parse(`${String(validUntil).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d1) || Number.isNaN(d2)) return null;
  return Math.round((d2 - d1) / 86400000);
}

function oneMonthBefore(dateStr) {
  const s = String(dateStr || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const [y, m, d] = s.split('-').map(Number);
  const py = m === 1 ? y - 1 : y;
  const pm = m === 1 ? 12 : m - 1;
  const maxD = new Date(py, pm, 0).getDate();
  return `${py}-${String(pm).padStart(2, '0')}-${String(Math.min(d, maxD)).padStart(2, '0')}`;
}

async function runVehicleDocReminderCheckPg(db = coreDb(), { today = getColomboToday() } = {}) {
  const promoted = [];

  // 3a. Promote verified future-dated versions whose valid_from <= today
  const futureRows = await db.all(
    `SELECT v.id, v.document_id, v.valid_from, d.current_version_id
       FROM core.vehicle_doc_versions v
       JOIN core.vehicle_documents d ON d.id = v.document_id
      WHERE v.status = 'verified'
        AND v.valid_from IS NOT NULL
        AND CAST(v.valid_from AS TEXT) <= ?
        AND (d.current_version_id IS NULL OR d.current_version_id <> v.id)
      ORDER BY v.valid_from DESC, v.id DESC`,
    [today]
  );

  const seenDocs = new Set();
  for (const row of futureRows) {
    const docId = Number(row.document_id);
    if (seenDocs.has(docId)) continue;
    seenDocs.add(docId);

    // Ensure we don't downgrade a newer current version
    if (row.current_version_id) {
      const cur = await db.get('SELECT valid_from FROM core.vehicle_doc_versions WHERE id = ?', [Number(row.current_version_id)]);
      const curFrom = cur ? formatDateOnly(cur.valid_from) : null;
      const rowFrom = formatDateOnly(row.valid_from);
      if (curFrom && rowFrom && curFrom > rowFrom) {
        continue;
      }
    }
    await db.run(
      `UPDATE core.vehicle_documents
          SET current_version_id = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`,
      [Number(row.id), docId]
    );
    promoted.push(Number(row.id));
  }

  // 3b. Determine default recipients (active admins / ops / transport officers)
  const recipients = await db.all(
    `SELECT DISTINCT u.id
       FROM core.users u
       JOIN core.user_roles ur ON ur.user_id = u.id
       JOIN core.roles r ON r.id = ur.role_id
      WHERE u.active IS TRUE
        AND r.name IN ('admin', 'operational_manager', 'transport_officer', 'manager')`
  );
  const defaultRecipientIds = recipients.map((r) => Number(r.id));

  // 3c. Evaluate active verified non-exempt documents for due reminder stages
  const docs = await db.all(
    `SELECT d.id AS document_id, d.asset_id, v.id AS version_id, v.valid_until, v.responsible_user_id
       FROM core.vehicle_documents d
       JOIN core.vehicle_doc_versions v ON v.id = d.current_version_id
       JOIN core.assets a ON a.id = d.asset_id
      WHERE d.is_exempt IS NOT TRUE
        AND v.status = 'verified'
        AND v.valid_until IS NOT NULL
        AND CAST(v.valid_until AS TEXT) <> '9999-12-31'
        AND LOWER(COALESCE(a.status, 'active')) NOT IN ('scrapped', 'sold', 'decommissioned')`
  );

  let remindersLogged = 0;
  let reminderErrors = 0;
  const remindersByStage = {};

  for (const d of docs) {
    const validUntil = formatDateOnly(d.valid_until) || '';
    const days = daysBetween(today, validUntil);
    if (days === null) continue;
    const stages = [];
    if (days === 30 || today === oneMonthBefore(validUntil)) stages.push('1_month');
    if (days <= 14 && days > 7) stages.push('14_days');
    if (days <= 7 && days > 3) stages.push('7_days');
    if (days <= 3 && days > 1) stages.push('3_days');
    if (days === 1) stages.push('1_day');
    if (days === 0) stages.push('expires_today');
    if (days < 0) stages.push('overdue');
    if (!stages.length) continue;

    const targets = new Set(defaultRecipientIds);
    if (d.responsible_user_id) targets.add(Number(d.responsible_user_id));

    for (const stg of stages) {
      for (const uid of targets) {
        let res = null;
        try {
          res = await db.run(
            `INSERT INTO core.vehicle_doc_reminders
               (version_id, stage, recipient_id, channel, sent_at)
             VALUES (?, ?, ?, 'in_app', CURRENT_TIMESTAMP)
             ON CONFLICT (version_id, stage, recipient_id) DO NOTHING`,
            [Number(d.version_id), stg, uid]
          );
        } catch (err) {
          reminderErrors++;
          console.error(
            `[pg-scheduler:vehicle_documents] failed to log reminder (version=${d.version_id}, stage=${stg}, recipient=${uid}):`,
            err && err.message ? err.message : err
          );
          continue;
        }
        if (res && Number(res.changes) > 0) {
          remindersLogged++;
          remindersByStage[stg] = (remindersByStage[stg] || 0) + 1;
          emitter.emit('data_changed', {
            entity: 'vehicle_document',
            action: 'reminder_triggered',
            stage: stg,
            version_id: Number(d.version_id),
            document_id: Number(d.document_id),
            asset_id: Number(d.asset_id),
            recipient_id: uid,
          });
        }
      }
    }
  }

  return {
    today,
    promoted_count: promoted.length,
    promoted_ids: promoted,
    reminders_logged: remindersLogged,
    reminder_errors: reminderErrors,
    reminders_by_stage: remindersByStage,
  };
}

// ---------------------------------------------------------------------------
// 4. Async PG Daily Report Snapshots Generator
// ---------------------------------------------------------------------------

async function runDailyReportSnapshotsPg({ asOf = getColomboToday(), core = coreDb(), workshopDbFn = workshopDb } = {}) {
  const workshops = await core.all('SELECT id, code, name, is_default FROM core.workshops WHERE active IS TRUE ORDER BY id ASC');
  const saved = [];

  for (const ws of workshops) {
    const wsId = Number(ws.id);
    let wdb;
    try {
      wdb = await workshopDbFn({ activeWorkshopId: wsId, workshop_id: wsId });
    } catch (_) {
      continue;
    }
    const s = wdb.schema;
    const wsCode = normalizeSchemaCode(ws.code);
    const ownsSchema = (wsCode && wsCode === s) || Boolean(ws.is_default) || workshops.length === 1;
    const mrnWsClause = ownsSchema ? 'AND (m.workshop_id = ? OR m.workshop_id IS NULL)' : 'AND m.workshop_id = ?';
    const jobWsClause = ownsSchema ? 'AND (j.workshop_id = ? OR j.workshop_id IS NULL)' : 'AND j.workshop_id = ?';

    // 4a. Pending parts summary snapshot
    const pendingPartsRows = await wdb.all(
      `SELECT ml.id AS line_id, m.mrn_no, CAST(m.req_date AS TEXT) AS req_date,
              ml.description, COALESCE(ml.unit, 'nos') AS unit,
              ROUND((COALESCE(ml.qty, 0) - COALESCE(ml.qty_received, 0))::numeric, 2)::double precision AS qty_pending,
              COALESCE(ml.purchase_source, m.purchase_source, 'unassigned') AS source,
              COALESCE(a.registration, a.code, '') AS vehicle
         FROM ${s}.mrn_lines ml
         JOIN ${s}.mrn m ON m.id = ml.mrn_id
         LEFT JOIN core.assets a ON a.id = m.asset_id
        WHERE COALESCE(ml.qty_received, 0) < COALESCE(ml.qty, 0)
          AND COALESCE(ml.is_cancelled, FALSE) IS NOT TRUE
          AND CAST(m.req_date AS TEXT) <= ?
          ${mrnWsClause}
        ORDER BY m.req_date ASC, ml.id ASC
        LIMIT 500`,
      [asOf, wsId]
    ).catch((err) => {
      console.error(`[pg-scheduler:daily_reports] pending_parts query failed (schema=${s}, workshop=${wsId}):`, err && err.message ? err.message : err);
      return [];
    });

    // 4b. Open / active job summary snapshot
    const openJobsRows = await wdb.all(
      `SELECT j.id, j.job_no, j.status, j.type, CAST(j.requested_at AS TEXT) AS start_date,
              COALESCE(a.registration, a.code, '') AS vehicle,
              COALESCE(j.total_cost, 0) AS total_cost
         FROM ${s}.job_cards j
         LEFT JOIN core.assets a ON a.id = j.asset_id
        WHERE LOWER(COALESCE(j.status, '')) NOT IN ('closed', 'completed', 'cancelled')
          ${jobWsClause}
        ORDER BY j.id DESC
        LIMIT 500`,
      [wsId]
    ).catch((err) => {
      console.error(`[pg-scheduler:daily_reports] job_summary query failed (schema=${s}, workshop=${wsId}):`, err && err.message ? err.message : err);
      return [];
    });

    const payloads = [
      { kind: 'pending_parts', data: { as_of: asOf, workshop_id: wsId, workshop_name: ws.name, count: pendingPartsRows.length, rows: pendingPartsRows } },
      { kind: 'job_summary', data: { as_of: asOf, workshop_id: wsId, workshop_name: ws.name, count: openJobsRows.length, rows: openJobsRows } },
    ];

    for (const p of payloads) {
      const json = JSON.stringify(p.data);
      const rowCount = Number(p.data.count || 0);
      const generatedAt = new Date().toISOString();
      const updated = await wdb.run(
        `UPDATE ${s}.daily_report_snapshots
            SET payload = ?, row_count = ?, generated_at = ?
          WHERE report_date = ? AND kind = ? AND COALESCE(workshop_id, 0) = ?`,
        [json, rowCount, generatedAt, asOf, p.kind, wsId]
      );
      if (!updated || !updated.changes) {
        await wdb.run(
          `INSERT INTO ${s}.daily_report_snapshots (kind, report_date, workshop_id, generated_at, generated_by, row_count, payload)
           VALUES (?, ?, ?, ?, NULL, ?, ?)`,
          [p.kind, asOf, wsId, generatedAt, rowCount, json]
        );
      }
      saved.push({ schema: s, workshopId: wsId, kind: p.kind, count: rowCount });
    }
  }

  return { asOf, savedCount: saved.length, saved };
}

// ---------------------------------------------------------------------------
// 5. Master PostgreSQL Scheduler Coordinator
// ---------------------------------------------------------------------------

function startPgSchedulers(opts = {}) {
  const timers = [];
  const runJob = async (name, fn) => {
    const start = Date.now();
    try {
      const res = await withPgAdvisoryLock(name, fn, opts.adapter || coreDb());
      if (!res.skipped) {
        recordJobState(name, {
          runs: ((schedulerState.get(name) || {}).runs || 0) + 1,
          lastRunAt: new Date().toISOString(),
          lastDurationMs: Date.now() - start,
          lastOk: true,
          lastError: null,
        });
      }
      return res;
    } catch (err) {
      recordJobState(name, {
        errors: ((schedulerState.get(name) || {}).errors || 0) + 1,
        lastRunAt: new Date().toISOString(),
        lastDurationMs: Date.now() - start,
        lastOk: false,
        lastError: err && err.message ? err.message : String(err),
      });
      console.error(`[pg-scheduler:${name}] failed:`, err && err.message ? err.message : err);
      return { skipped: false, error: err.message };
    }
  };

  const scheduleEvery = (name, intervalMs, fn, { runOnStart = false, initialDelayMs = 5000 } = {}) => {
    if (!(intervalMs > 0)) return;
    recordJobState(name, { enabled: true, intervalMs });
    if (runOnStart) {
      const t0 = setTimeout(() => { void runJob(name, fn); }, Math.max(0, initialDelayMs));
      if (t0.unref) t0.unref();
      timers.push(t0);
    }
    const t = setInterval(() => { void runJob(name, fn); }, intervalMs);
    if (t.unref) t.unref();
    timers.push(t);
  };

  // 1. PostgreSQL Logical Backup Scheduler (off when BACKUP_INTERVAL_MINUTES=0)
  const backupIntervalMinutes = opts.backupIntervalMinutes !== undefined
    ? Number(opts.backupIntervalMinutes)
    : config.backupIntervalMinutes;
  if (backupIntervalMinutes > 0) {
    scheduleEvery('pg:backup', backupIntervalMinutes * 60 * 1000, () => pgBackup.snapshotPg(), {
      runOnStart: false,
    });
  } else {
    recordJobState('pg:backup', { enabled: false, intervalMs: 0 });
  }

  // 2. Daily Report Snapshots — decoupled from BACKUP_INTERVAL_MINUTES (own DAILY_REPORTS_INTERVAL_MINUTES schedule)
  const dailyReportsIntervalMinutes = opts.dailyReportsIntervalMinutes !== undefined
    ? Number(opts.dailyReportsIntervalMinutes)
    : (process.env.DAILY_REPORTS_INTERVAL_MINUTES !== undefined && String(process.env.DAILY_REPORTS_INTERVAL_MINUTES).trim() !== ''
      ? Number(process.env.DAILY_REPORTS_INTERVAL_MINUTES)
      : config.dailyReportsIntervalMinutes);
  if (dailyReportsIntervalMinutes > 0 && (opts.allowInTest || process.env.NODE_ENV !== 'test')) {
    scheduleEvery('pg:daily_reports', dailyReportsIntervalMinutes * 60 * 1000, () => runDailyReportSnapshotsPg(), {
      runOnStart: opts.runDailyReportsOnStart !== undefined ? Boolean(opts.runDailyReportsOnStart) : true,
      initialDelayMs: opts.dailyReportsInitialDelayMs !== undefined ? Number(opts.dailyReportsInitialDelayMs) : 15000,
    });
  } else {
    recordJobState('pg:daily_reports', { enabled: false, intervalMs: 0 });
  }

  // 3. Vehicle Documents Compliance & Reminder Check (hourly)
  if (process.env.NODE_ENV !== 'test') {
    scheduleEvery('pg:vehicle_documents', 60 * 60 * 1000, () => runVehicleDocReminderCheckPg(), {
      runOnStart: true,
      initialDelayMs: 10000,
    });
  }

  // 4. Ceypetco Official Fuel Tariff Sync
  if (config.ceypetcoSyncEnabled && config.ceypetcoSyncIntervalMinutes > 0 && process.env.NODE_ENV !== 'test') {
    scheduleEvery(
      'pg:ceypetco_sync',
      Math.max(5, Number(config.ceypetcoSyncIntervalMinutes)) * 60 * 1000,
      () => syncCeypetcoPricesPg({ trigger: 'auto' }),
      { runOnStart: true, initialDelayMs: 8000 }
    );
  }

  // 5. Pending Asset Aliases Reconciliation (startup + every 6 hours)
  if (process.env.NODE_ENV !== 'test') {
    scheduleEvery('pg:reconcile_aliases', 6 * 60 * 60 * 1000, () => reconcilePendingAliasesPg(), {
      runOnStart: true,
      initialDelayMs: 6000,
    });
  }

  // 6 & 7. Hydraulic Automated Labour Bill Evaluator & Machine-Asset Auto-Sync
  if (config.hydraulicEnabled && process.env.NODE_ENV !== 'test') {
    scheduleEvery(
      'pg:hydraulic_labour_bills',
      60 * 60 * 1000,
      () => require('../db/repos/hydraulicExtraPostgres').evaluateLabourBillTriggersPg({ actor: 'system-scheduler' }),
      { runOnStart: true, initialDelayMs: 12000 }
    );
    const tBridge = setTimeout(() => {
      void runJob('pg:hydraulic_asset_links', () => require('../hydraulic/assetBridge').autoSyncMachineLinksPg({ actor: 'system-auto' }));
    }, 7000);
    if (tBridge.unref) tBridge.unref();
    timers.push(tBridge);
  }

  return {
    stop() {
      for (const t of timers) {
        clearTimeout(t);
        clearInterval(t);
      }
      timers.length = 0;
    },
    status: getSchedulerStatus,
    runJob,
  };
}

function getSchedulerStatus() {
  return Object.fromEntries([...schedulerState.entries()]);
}

module.exports = {
  withPgAdvisoryLock,
  reconcilePendingAliasesPg,
  syncCeypetcoPricesPg,
  runVehicleDocReminderCheckPg,
  runDailyReportSnapshotsPg,
  startPgSchedulers,
  getSchedulerStatus,
};
