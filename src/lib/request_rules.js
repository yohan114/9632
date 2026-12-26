'use strict';

// ===========================================================================
// Request approval separation-of-duties helpers (PostgreSQL 16+ pure helpers).
// ===========================================================================

const { isAdmin } = require('./access_rules');

const raiserOf = (kind, row) => (row ? (kind === 'mrn' ? row.raised_by_user : row.requested_by_user) : null) || null;
const sameId = (a, b) => a != null && b != null && Number(a) === Number(b);

/** May this person certify or approve (act) a request they raised? null when they may, else the 403 body. */
function selfRefusal(user, kind, row, act, actingFor = null) {
  const raiser = raiserOf(kind, row);
  if (raiser == null || !user || isAdmin(user)) return null;
  if (sameId(raiser, user.id)) {
    return { error: `You raised this request. Someone else must ${act} it.`, own_request: true };
  }
  if (actingFor && sameId(raiser, actingFor.id)) {
    return { error: `You are acting for the person who raised this request. Someone else must ${act} it.`, own_request: true };
  }
  return null;
}

const raisedBy = (user, kind, row) => !!user && !isAdmin(user) && sameId(raiserOf(kind, row), user.id);

const CHANGED = 'This request was changed after it was certified. It must be certified again.';

module.exports = { raiserOf, selfRefusal, raisedBy, CHANGED };
