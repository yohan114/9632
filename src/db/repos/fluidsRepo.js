'use strict';

const { createHash } = require('node:crypto');
const { clientName } = require('../adapter');
const { workshopDb } = require('../runtime');
const { readOne, readAll } = require('./assetsRepo');
const { chainKey } = require('../../lib/idempotency');
const { asyncHandler } = require('../../lib/http');

const shared = new Set(`assets asset_aliases asset_moves users workshops projects sites audit_log
  products product_prices lubricant_aliases vehicle_lubricant_capacities store_locations user_permissions role_permissions
  store_location_access store_location_mappings settings filter_catalogue
  fuel_tanks fuel_issues fuel_requests fuel_prices fuel_tank_dips fuel_tank_transfers
  fuel_bulk_deliveries fuel_corrections fuel_issue_corrections fuel_daily_conditions
  fuel_meter_readings fuel_pm_tasks meter_readings site_fuel_budgets
  fleet_asset_assignments fleet_financial_events fleet_rental_rates fleet_bills
  fleet_identity_mappings fleet_vehicle_allocations fleet_breakdowns
  site_repair_imports site_repair_entries
  running_chart_entries running_chart_imports running_chart_monthly_summaries`.split(/\s+/));

function repository(db, module, inTransaction = false) {
  const pg = db.client === 'postgres';
  const schema = db.schema;
  const qualify = (sql) => pg ? sql.replace(
    /'(?:''|[^'])*'|\b(FROM|JOIN|INTO|UPDATE|REFERENCES)\s+([a-z_][a-z_\d]*)(?![.\w(])/gi,
    (match, clause, name) => !name || /^(set|of|select|lateral|excluded)$/i.test(name) ? match
      : `${clause} ${db.withSchema(name === 'idempotency_keys' ? 'public' : shared.has(name) ? 'core' : schema).table(name)}`,
  ) : sql;
  const repo = {
    client: db.client,
    now: () => db.now(),
    coreDb: () => db.withSchema('core'),
    get: (sql, ...params) => readOne(db, qualify(sql), params),
    all: (sql, ...params) => readAll(db, qualify(sql), params),
    run: (sql, ...params) => db.run(qualify(sql), params),
    async insert(sql, ...params) {
      return { lastInsertRowid: Number((await db.run(qualify(sql), params, { returning: 'id' })).lastInsertRowid) };
    },
    tx: (work) => inTransaction ? work(repo) : db.withTransaction((tx) => work(repository(tx, module, true))),
    audit: ({ userId, entity, entityId, action, before, after, reason }) => repo.run(`INSERT INTO audit_log
      (user_id, entity, entity_id, action, before_json, after_json, reason) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    userId ?? null, entity, entityId ?? null, action, before == null ? null : JSON.stringify(before),
    after == null ? null : JSON.stringify(after), reason ?? null),
  };
  return repo;
}

class FailedMutation extends Error {
  constructor(result) {
    super('Mutation returned an error response');
    this.result = result;
  }
}

function handlers(module, extend = (repo) => repo) {
  async function forUser(user) {
    if (clientName === 'sqlite') require('..');
    return repository(await workshopDb(user), module);
  }

  function read(work) {
    return asyncHandler(async (req, res) => work(req, res, extend(await forUser(req.user))));
  }

  function write(action, work) {
    return asyncHandler(async (req, res) => {
      const db = await forUser(req.user);
      let result;
      const afterCommit = [];
      try {
        result = await db.tx(async (tx) => {
          // Oil and Stores both append to the lubricant ledger. Use the same lock as Stores.
          const lock = module === 'oil' ? 'workshopone:stores' : 'workshopone:fuel';
          if (tx.client === 'postgres') await tx.get('SELECT pg_advisory_xact_lock(hashtext(?))', lock);
          const key = chainKey(req);
          const fingerprint = module + ':' + createHash('sha256').update(JSON.stringify([
            req.user.id, req.user.activeWorkshopId || req.user.workshop_id, action, req.params, req.body,
          ])).digest('hex');
          if (key) {
            const cutoff = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 19).replace('T', ' ');
            await tx.run('DELETE FROM idempotency_keys WHERE key = ? AND created_at < ?', key, cutoff);
            const claim = await tx.run(`INSERT INTO idempotency_keys (key, user_id, action, status)
              VALUES (?, ?, ?, 'pending') ON CONFLICT (key) DO NOTHING`, key, req.user.id, fingerprint);
            if (!claim.changes) {
              const row = await tx.get('SELECT * FROM idempotency_keys WHERE key = ?', key);
              if (row?.action === fingerprint && row.status === 'completed') {
                return { status: row.response_code, body: JSON.parse(row.response_body), replayed: true };
              }
              return { status: 409, body: { error: 'Idempotency key was already used for a different request or is pending' } };
            }
          }
          const reply = { status: 200, body: undefined };
          const response = {
            status(code) { reply.status = code; return this; },
            json(body) { reply.body = body; return this; },
          };
          tx.afterCommit = (notify) => afterCommit.push(notify);
          await work(req, response, extend(tx), tx.afterCommit);
          if (reply.status >= 400) throw new FailedMutation(reply);
          if (key) await tx.run(`UPDATE idempotency_keys SET status = 'completed', response_code = ?,
            response_body = ?, updated_at = datetime('now') WHERE key = ?`, reply.status, JSON.stringify(reply.body), key);
          return reply;
        });
      } catch (error) {
        if (!(error instanceof FailedMutation)) throw error;
        result = error.result;
      }
      if (result.replayed) res.set('Idempotent-Replayed', 'true');
      if (result.status < 400 && !result.replayed) for (const notify of afterCommit) notify();
      return res.status(result.status).json(result.body);
    });
  }

  return { forUser, read, write };
}

module.exports = { handlers };
