'use strict';

// ===========================================================================
// Asset alias normalization & missing-allocation query builders (pure helpers).
// Persistence executes through src/db/repos/assetsRepo.js (PostgreSQL 16+).
// ===========================================================================

function normalize(text) {
  if (text === null || text === undefined) return '';
  return String(text).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function extractCode(text) {
  if (!text) return null;
  const m = String(text).match(/\b\d{1,3}[- ]?\d{2,5}\b|\b[A-Z]{1,3}[- ]?\d{2,6}\b/i);
  return m ? m[0] : null;
}

function missingAllocationQueries(user = null, table = (name) => name, core = table) {
  const queries = {};
  const wsFilter = (user && !user.isAllSitesMode && user.activeWorkshopId) ? ` AND workshop_id = ${Number(user.activeWorkshopId)}` : '';
  const storeFilter = (user && !user.isAllSitesMode && user.activeStoreId) ? ` AND store_id = ${Number(user.activeStoreId)}` : '';

  queries.missingJobs = `
    SELECT j.id, j.job_no, j.type, j.description, j.status, j.site, j.requested_at, j.workshop_id,
           COALESCE(w.name, 'Default Workshop') AS workshop_name
      FROM ${table('job_cards')} j
      LEFT JOIN ${core('workshops')} w ON w.id = j.workshop_id
     WHERE j.asset_id IS NULL AND (j.type <> 'fabrication' OR j.work_target <> 'general')${wsFilter.replace('workshop_id', 'j.workshop_id')}
     ORDER BY j.id DESC
     LIMIT 200
  `;

  queries.missingJobRequests = `
    SELECT r.id, r.jr_no, r.req_date, r.type, r.description, r.approval_status, r.requested_by, r.workshop_id,
           COALESCE(w.name, 'Central Workshop') AS workshop_name
      FROM ${table('job_requests')} r
      LEFT JOIN ${core('workshops')} w ON w.id = r.workshop_id
     WHERE r.asset_id IS NULL AND (r.type <> 'fabrication' OR r.work_target <> 'general')${wsFilter.replace('workshop_id', 'r.workshop_id')}
     ORDER BY r.id DESC
     LIMIT 200
  `;

  queries.missingServices = `
    SELECT s.id, s.service_date, s.vehicle_label, s.service_type, s.site_location, s.repair_details,
           s.parts_subtotal, s.labour_charge, s.grand_total, s.workshop_id,
           COALESCE(w.name, 'Central Workshop') AS workshop_name
      FROM ${table('service_jobs')} s
      LEFT JOIN ${core('workshops')} w ON w.id = s.workshop_id
     WHERE s.asset_id IS NULL${wsFilter.replace('workshop_id', 's.workshop_id')}
     ORDER BY s.id DESC
     LIMIT 200
  `;

  queries.missingIssues = `
    SELECT i.id, i.issue_date, i.description, i.qty, i.unit, i.purpose, i.min_no, i.chain_no,
           i.store_id, COALESCE(w.name, 'Central Stores') AS store_name
      FROM ${table('issues')} i
      LEFT JOIN ${core('workshops')} w ON w.id = i.store_id
     WHERE i.asset_id IS NULL${storeFilter.replace('store_id', 'i.store_id')}
     ORDER BY i.id DESC
     LIMIT 200
  `;

  queries.missingMrn = `
    SELECT m.id, m.mrn_no, m.req_date, m.purpose, m.requested_by, m.status, m.workshop_id,
           COALESCE(w.name, 'Central Workshop') AS workshop_name
      FROM ${table('mrn')} m
      LEFT JOIN ${core('workshops')} w ON w.id = m.workshop_id
     WHERE m.asset_id IS NULL${wsFilter.replace('workshop_id', 'm.workshop_id')}
     ORDER BY m.id DESC
     LIMIT 200
  `;

  queries.aliasSections = `
    SELECT COALESCE(source, 'general') AS section, COUNT(*)::int AS count
      FROM ${core('asset_aliases')}
     WHERE resolved = 0
     GROUP BY source
     ORDER BY count DESC
  `;
  return queries;
}

function missingAllocationResult({ missingJobs, missingJobRequests, missingServices, missingIssues, missingMrn, aliasSections }) {
  return {
    missingJobs,
    missingJobRequests,
    missingServices,
    missingIssues,
    missingMrn,
    aliasSections,
    counts: {
      jobs: missingJobs.length,
      jobRequests: missingJobRequests.length,
      services: missingServices.length,
      issues: missingIssues.length,
      mrn: missingMrn.length,
      totalMissing: missingJobs.length + missingJobRequests.length + missingServices.length + missingIssues.length + missingMrn.length,
    },
  };
}

module.exports = {
  normalize,
  extractCode,
  missingAllocationQueries,
  missingAllocationResult,
};
