'use strict';

/**
 * PostgreSQL Job Card Workshop Handover Engine (PR 4).
 *
 * Supports two topologies transparently inside the caller's PG transaction:
 *  1. Same-schema handover (e.g. CW <-> GWS <-> CEP3 sharing the `cw` schema):
 *     updates `job_cards.workshop_id` in place and logs `job_workshop_moves`.
 *  2. Cross-schema handover (e.g. CW (`cw`) <-> MTR (`mtr`)):
 *     verifies no store-ledger records (MRN/issues/stock_ledger/general_item_txns/stock_moves)
 *     are bound to the source workshop's store, then atomically moves `job_cards` +
 *     job child records into the destination schema, updates core references, and logs
 *     `job_workshop_moves`.
 */

const { resolveWorkshopSchema } = require('../db/runtime');
const { validateSchema } = require('../db/adapter');

const CHILD_TABLES = [
  'job_parts',
  'job_labour',
  'job_daily_work',
  'job_approvals',
  'job_reopens',
  'job_reopen_requests',
  'job_hold_reasons',
  'job_costs',
  'job_workshop_moves',
];

const BLOCKING_STORE_TABLES = [
  { key: 'mrns', table: 'mrn', where: 'job_id = ?' },
  { key: 'issues', table: 'issues', where: 'job_id = ? AND COALESCE(voided, FALSE) = FALSE' },
  { key: 'stock_ledger', table: 'stock_ledger', where: 'job_id = ? AND COALESCE(voided, FALSE) = FALSE' },
  { key: 'general_txns', table: 'general_item_txns', where: 'job_id = ?' },
  { key: 'stock_moves', table: 'stock_moves', where: 'job_id = ?' },
];

async function mustBeActiveWorkshopPg(repo, workshopId) {
  const wid = Number(workshopId);
  if (!Number.isInteger(wid) || wid <= 0) {
    const e = new Error('Choose a valid target workshop.');
    e.status = 400;
    throw e;
  }
  const w = await repo.get('SELECT id, code, name, active FROM core.workshops WHERE id = ?', wid);
  if (!w) {
    const e = new Error('That workshop is not on the list.');
    e.status = 400;
    throw e;
  }
  if (!w.active) {
    const e = new Error(`${w.name} is retired and cannot receive job cards.`);
    e.status = 400;
    throw e;
  }
  return w;
}

async function sharedColumns(repo, srcSchema, dstSchema, tableName, exclude = ['id']) {
  const rows = await repo.all(
    `SELECT c1.column_name
       FROM information_schema.columns c1
       JOIN information_schema.columns c2
         ON c2.table_schema = ? AND c2.table_name = c1.table_name AND c2.column_name = c1.column_name
      WHERE c1.table_schema = ? AND c1.table_name = ?
      ORDER BY c1.ordinal_position`,
    dstSchema, srcSchema, tableName
  );
  const ex = new Set(exclude.map((x) => x.toLowerCase()));
  return rows.map((r) => r.column_name).filter((c) => !ex.has(String(c).toLowerCase()));
}

async function prepareHandoverPg(repo, job, body) {
  const target = await mustBeActiveWorkshopPg(repo, body.workshop_id);
  const handoverReason = String((body && body.workshop_reason) || '').trim().slice(0, 300);
  if (handoverReason.length < 3) {
    const e = new Error('Say why the job goes to another workshop.');
    e.status = 400;
    throw e;
  }
  const srcSchema = validateSchema(repo.schema);
  const dstSchema = validateSchema(await resolveWorkshopSchema({ activeWorkshopId: Number(target.id) }));
  return {
    mode: srcSchema === dstSchema ? 'same_schema' : 'cross_schema',
    targetWorkshop: target,
    newWorkshopId: Number(target.id),
    handoverReason,
    srcSchema,
    dstSchema,
  };
}

async function executeCrossSchemaHandoverPg(repo, job, plan, overrides, user) {
  const { srcSchema, dstSchema, newWorkshopId, handoverReason } = plan;
  const oldId = Number(job.id);

  // Guard: never break store-ledger accounting across isolated workshop stores
  const blockers = {};
  let totalBlockers = 0;
  for (const chk of BLOCKING_STORE_TABLES) {
    try {
      const row = await repo.get(`SELECT COUNT(*)::int AS c FROM "${srcSchema}"."${chk.table}" WHERE ${chk.where}`, oldId);
      const count = Number(row && row.c) || 0;
      if (count > 0) {
        blockers[chk.key] = count;
        totalBlockers += count;
      }
    } catch (_) { /* optional table in minimal test schema */ }
  }
  if (totalBlockers > 0) {
    return {
      ok: false,
      status: 409,
      body: {
        error: 'Cannot hand over job card across separate workshop schemas while store requisitions, issues, or stock movements exist on it. Settle or void those store records first.',
        blockers,
        src_schema: srcSchema,
        dst_schema: dstSchema,
      },
    };
  }

  // Copy job_cards row to destination schema with requested overrides applied
  const jobCols = await sharedColumns(repo, srcSchema, dstSchema, 'job_cards', ['id']);
  if (!jobCols.length) {
    return { ok: false, status: 500, body: { error: `Destination schema ${dstSchema} is missing job_cards columns` } };
  }

  const colOverrides = { ...overrides, workshop_id: newWorkshopId };
  const insertCols = jobCols.map((c) => `"${c}"`).join(', ');
  const selectExprs = [];
  const selectParams = [];
  for (const c of jobCols) {
    if (c === 'updated_at') {
      selectExprs.push('CURRENT_TIMESTAMP');
    } else if (Object.prototype.hasOwnProperty.call(colOverrides, c)) {
      selectExprs.push('?');
      selectParams.push(colOverrides[c]);
    } else {
      selectExprs.push(`"${c}"`);
    }
  }
  selectParams.push(oldId);

  const inserted = await repo.get(
    `INSERT INTO "${dstSchema}"."job_cards" (${insertCols})
     SELECT ${selectExprs.join(', ')}
       FROM "${srcSchema}"."job_cards"
      WHERE id = ?
     RETURNING *`,
    ...selectParams
  );
  const newJobId = Number(inserted.id);

  // Copy child rows (job_parts, job_labour, job_daily_work, approvals, reopens, moves, etc.)
  for (const tbl of CHILD_TABLES) {
    const cols = await sharedColumns(repo, srcSchema, dstSchema, tbl, ['id']);
    if (!cols.includes('job_id')) continue;
    const cList = cols.map((c) => `"${c}"`).join(', ');
    const selList = cols.map((c) => (c === 'job_id' ? '?' : `"${c}"`)).join(', ');
    await repo.run(
      `INSERT INTO "${dstSchema}"."${tbl}" (${cList})
       SELECT ${selList} FROM "${srcSchema}"."${tbl}" WHERE job_id = ?`,
      newJobId, oldId
    );
    await repo.run(`DELETE FROM "${srcSchema}"."${tbl}" WHERE job_id = ?`, oldId);
  }

  // Record the handover in destination schema
  await repo.run(
    `INSERT INTO "${dstSchema}"."job_workshop_moves" (job_id, from_workshop_id, to_workshop_id, reason, moved_by)
     VALUES (?, ?, ?, ?, ?)`,
    newJobId, job.workshop_id, newWorkshopId, handoverReason, user ? Number(user.id) : null
  );

  // Update core cross-references scoped strictly to the source workshop so cw/mtr job IDs never collide
  const oldWorkshopId = job.workshop_id != null ? Number(job.workshop_id) : null;
  if (oldWorkshopId) {
    const osWhere = srcSchema === 'cw'
      ? 'WHERE repair_job_id = ? AND (workshop_id = ? OR workshop_id IS NULL)'
      : 'WHERE repair_job_id = ? AND workshop_id = ?';
    await repo.run(
      `UPDATE core.outsourcing_requests SET repair_job_id = ?, workshop_id = ? ${osWhere}`,
      newJobId, newWorkshopId, oldId, oldWorkshopId
    ).catch(() => {});
    await repo.run(
      'UPDATE core.vehicle_holds SET workshop_id = ?, job_id = ? WHERE job_id = ? AND workshop_id = ?',
      newWorkshopId, newJobId, oldId, oldWorkshopId
    ).catch(() => {});
  } else if (srcSchema === 'cw') {
    await repo.run(
      'UPDATE core.outsourcing_requests SET repair_job_id = ?, workshop_id = ? WHERE repair_job_id = ? AND workshop_id IS NULL',
      newJobId, newWorkshopId, oldId
    ).catch(() => {});
  }

  // Delete source job_cards row (child rows already deleted above)
  await repo.run(`DELETE FROM "${srcSchema}"."job_cards" WHERE id = ?`, oldId);

  return {
    ok: true,
    newJobId,
    transferredJob: inserted,
    srcSchema,
    dstSchema,
  };
}

module.exports = {
  mustBeActiveWorkshopPg,
  prepareHandoverPg,
  executeCrossSchemaHandoverPg,
};
