'use strict';

// PostgreSQL 16+ Security & Release Hardening service facade.
// Delegates directly to src/lib/security_audit_pg.js (zero SQLite runtime dependency).

module.exports = require('./security_audit_pg');
