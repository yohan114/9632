'use strict';

/**
 * Access Control and Permission Resolution for CCOM Outsourced Requests (PostgreSQL 16+)
 */

const auth = require('./auth');
const bcrypt = require('bcryptjs');

function hasCap(user, capKey) {
  if (!user) return false;
  return auth.hasCap(user, capKey);
}

function canApproveRequest(user, request) {
  if (!user) return { allowed: false, reason: 'Authentication required' };

  if (request.status !== 'pending_approval') {
    return { allowed: false, reason: `Request is not pending approval (currently '${request.status}')` };
  }

  if (Number(request.created_by) === Number(user.id)) {
    return { allowed: false, reason: 'Separation of duties: The requester cannot approve their own outsourcing request.' };
  }

  if (user.role === 'admin' || user.roles?.includes('admin')) {
    return { allowed: true };
  }

  if (!hasCap(user, 'outsourcing.approve')) {
    return { allowed: false, reason: "Missing capability 'outsourcing.approve'" };
  }

  if (request.assigned_engineer_id && Number(request.assigned_engineer_id) !== Number(user.id)) {
    return { allowed: false, reason: 'Only the assigned Mechanical Engineer may approve or return this request.' };
  }

  return { allowed: true };
}

async function verifyEngineerReauthAsync(user, password) {
  if (!user || !user.id || !password) return false;
  const { coreDb } = require('../db/runtime');
  const u = await coreDb().get('SELECT id, password_hash, signature, full_name, username FROM core.users WHERE id = ?', [Number(user.id)]);
  if (!u || !u.password_hash) return false;
  return bcrypt.compareSync(String(password), u.password_hash);
}

module.exports = {
  hasCap,
  canApproveRequest,
  verifyEngineerReauthAsync,
};
