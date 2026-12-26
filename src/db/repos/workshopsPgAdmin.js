'use strict';

/**
 * PostgreSQL workshop schema administration, integrity verification,
 * and Main Store access grant lifecycle (PR 4 parity for /api/workshops/*).
 */

const { coreDb, runtimeDb, resolveWorkshopSchema, listProvisionedWorkshopSchemas } = require('../runtime');

const num = (v) => (v == null ? 0 : Number(v) || 0);

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

async function listWorkshopDatabasesPg() {
  const core = coreDb();
  const db = runtimeDb();
  const [workshops, registered, provisioned] = await Promise.all([
    core.all('SELECT id, code, name, place, active, is_default FROM core.workshops ORDER BY id ASC'),
    core.all('SELECT * FROM core.workshop_databases ORDER BY workshop_id ASC').catch(() => []),
    listProvisionedWorkshopSchemas(db, { forceRefresh: true }),
  ]);
  const regByWs = new Map(registered.map((r) => [num(r.workshop_id), r]));
  const tableCounts = await core.all(`
    SELECT table_schema, COUNT(*)::int AS table_count
      FROM information_schema.tables
     WHERE table_type = 'BASE TABLE'
       AND table_schema NOT IN ('pg_catalog', 'information_schema')
     GROUP BY table_schema
  `).catch(() => []);
  const countBySchema = new Map(tableCounts.map((r) => [String(r.table_schema).toLowerCase(), num(r.table_count)]));

  const databases = [];
  for (const w of workshops) {
    const reg = regByWs.get(num(w.id)) || null;
    let schemaName = null;
    let status = reg ? reg.state : (w.active ? 'live' : 'retired');
    try {
      schemaName = await resolveWorkshopSchema({ activeWorkshopId: num(w.id) }, db);
    } catch (_) {
      status = 'offline';
    }
    const dedicated = Boolean(schemaName && String(w.code || '').toLowerCase() === String(schemaName).toLowerCase());
    databases.push({
      id: reg ? num(reg.id) : num(w.id),
      workshop_id: num(w.id),
      code: w.code,
      name: w.name,
      place: w.place || null,
      active: Boolean(w.active),
      is_default: Boolean(w.is_default),
      db_file: reg ? reg.db_file : `pg_schema:${schemaName || 'unassigned'}`,
      schema_name: schemaName,
      dedicated_schema: dedicated,
      provisioned: Boolean(schemaName && provisioned.has(schemaName)),
      table_count: schemaName ? (countBySchema.get(schemaName) || 0) : 0,
      schema_ver: reg ? num(reg.schema_ver) : 1,
      state: status,
      created_at: reg ? reg.created_at : null,
      verified_at: reg ? reg.verified_at : null,
    });
  }

  return {
    multidb_enabled: true,
    engine: 'postgres',
    core_tables: countBySchema.get('core') || 0,
    provisioned_schemas: [...provisioned].sort(),
    databases,
  };
}

async function runIntegrityVerificationPg() {
  const core = coreDb();
  const db = runtimeDb();
  const results = {
    engine: 'postgres',
    core: { integrity: 'ok', table_count: 0 },
    workshops: {},
    vehicle_holds: { total: 0 },
    passed: true,
    checked_at: new Date().toISOString(),
  };

  try {
    await core.get('SELECT 1 AS ok');
    const cTbl = await core.get(
      "SELECT COUNT(*)::int AS c FROM information_schema.tables WHERE table_schema = 'core' AND table_type = 'BASE TABLE'"
    );
    results.core.table_count = num(cTbl && cTbl.c);
    if (results.core.table_count === 0) {
      results.core.integrity = 'missing_tables';
      results.passed = false;
    }
  } catch (err) {
    results.core.integrity = err.message;
    results.passed = false;
  }

  try {
    const holds = await core.get('SELECT COUNT(*)::int AS c FROM core.vehicle_holds');
    results.vehicle_holds.total = num(holds && holds.c);
  } catch (_) {
    results.vehicle_holds.total = 0;
  }

  const wsList = await core.all('SELECT id, code, name, active FROM core.workshops WHERE COALESCE(active, TRUE) = TRUE ORDER BY id ASC');
  for (const w of wsList) {
    try {
      const schema = await resolveWorkshopSchema({ activeWorkshopId: num(w.id) }, db);
      const tRow = await core.get(
        `SELECT COUNT(*)::int AS c FROM information_schema.tables WHERE table_schema = ? AND table_type = 'BASE TABLE'`,
        [schema]
      );
      const jcRow = await core.get(`SELECT COUNT(*)::int AS c FROM "${schema}".job_cards`).catch(() => ({ c: null }));
      const ok = num(tRow && tRow.c) > 0 && jcRow && jcRow.c !== null;
      results.workshops[w.code] = {
        workshop_id: num(w.id),
        schema,
        table_count: num(tRow && tRow.c),
        job_cards: jcRow ? jcRow.c : null,
        integrity: ok ? 'ok' : 'missing_job_cards',
      };
      if (!ok) results.passed = false;
      else {
        await core.run(
          'UPDATE core.workshop_databases SET verified_at = CURRENT_TIMESTAMP WHERE workshop_id = ?',
          [num(w.id)]
        ).catch(() => {});
      }
    } catch (err) {
      results.workshops[w.code] = { workshop_id: num(w.id), error: err.message, integrity: 'error' };
      results.passed = false;
    }
  }

  await core.run(
    'INSERT INTO core.integrity_runs (passed, report_json) VALUES (?, ?::jsonb)',
    [results.passed ? 1 : 0, JSON.stringify(results)]
  ).catch(() => {});

  return results;
}

async function listStoreGrantsPg(workshopId = null) {
  const core = coreDb();
  const where = workshopId ? 'WHERE g.workshop_id = ?' : '';
  const params = workshopId ? [Number(workshopId)] : [];
  return core.all(
    `SELECT g.*, w.name AS workshop_name, w.code AS workshop_code,
            u1.username AS granted_by_name, u2.username AS approved_by_name
       FROM core.store_access_grants g
       JOIN core.workshops w ON w.id = g.workshop_id
       LEFT JOIN core.users u1 ON u1.id = g.granted_by
       LEFT JOIN core.users u2 ON u2.id = g.approved_by
       ${where}
      ORDER BY g.id DESC`,
    params
  );
}

async function createStoreGrantPg(actor, data = {}) {
  const core = coreDb();
  const wsId = Number(data.workshop_id);
  if (!wsId) throw httpError(400, 'workshop_id is required');
  const wsRow = await core.get('SELECT id FROM core.workshops WHERE id = ?', [wsId]);
  if (!wsRow) throw httpError(404, 'Workshop not found');

  const storeId = Number(data.store_id || 1);
  const validFrom = data.valid_from ? String(data.valid_from).slice(0, 10) : new Date().toISOString().slice(0, 10);
  const validTo = data.valid_to ? String(data.valid_to).slice(0, 10) : null;
  const itemKeys = data.item_keys
    ? (typeof data.item_keys === 'string' ? data.item_keys : JSON.stringify(data.item_keys))
    : null;

  const res = await core.run(
    `INSERT INTO core.store_access_grants (
       workshop_id, store_id, can_view, can_request, can_draw,
       covering, item_keys, line_limit, monthly_limit,
       valid_from, valid_to, granted_by, state, reason
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    [
      wsId,
      storeId,
      data.can_view !== undefined ? Boolean(data.can_view) : true,
      data.can_request !== undefined ? Boolean(data.can_request) : true,
      Boolean(data.can_draw),
      String(data.covering || 'all'),
      itemKeys,
      data.line_limit != null && data.line_limit !== '' ? Number(data.line_limit) : null,
      data.monthly_limit != null && data.monthly_limit !== '' ? Number(data.monthly_limit) : null,
      validFrom,
      validTo,
      Number(actor.id),
      data.reason ? String(data.reason).trim() : null,
    ],
    { returning: 'id' }
  );
  return core.get('SELECT * FROM core.store_access_grants WHERE id = ?', [Number(res.lastInsertRowid)]);
}

async function approveStoreGrantPg(actor, grantId) {
  const core = coreDb();
  const gid = Number(grantId);
  const grant = await core.get('SELECT * FROM core.store_access_grants WHERE id = ?', [gid]);
  if (!grant) throw httpError(404, 'Grant not found');
  if (Number(grant.granted_by) === Number(actor.id)) {
    throw httpError(403, 'Two-person rule: Grant cannot be approved by the same admin who granted it.');
  }
  await core.run(
    `UPDATE core.store_access_grants
        SET state = 'active', approved_by = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
    [Number(actor.id), gid]
  );
  return core.get('SELECT * FROM core.store_access_grants WHERE id = ?', [gid]);
}

async function updateStoreGrantStatePg(actor, grantId, state, reason) {
  const core = coreDb();
  const gid = Number(grantId);
  const existing = await core.get('SELECT id FROM core.store_access_grants WHERE id = ?', [gid]);
  if (!existing) throw httpError(404, 'Grant not found');
  await core.run(
    `UPDATE core.store_access_grants
        SET state = ?, reason = COALESCE(?, reason), updated_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
    [String(state), reason != null && String(reason).trim() !== '' ? String(reason).trim() : null, gid]
  );
  return core.get('SELECT * FROM core.store_access_grants WHERE id = ?', [gid]);
}

module.exports = {
  listWorkshopDatabasesPg,
  runIntegrityVerificationPg,
  listStoreGrantsPg,
  createStoreGrantPg,
  approveStoreGrantPg,
  updateStoreGrantStatePg,
};
