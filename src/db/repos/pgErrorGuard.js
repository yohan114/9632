'use strict';

// PostgreSQL SQLSTATE codes that indicate a broken SQL query or schema mismatch and MUST NEVER
// be silently swallowed into empty arrays, nulls, or zero counts.
//   42601 syntax_error, 42702 ambiguous_column, 42703 undefined_column,
//   42803 grouping_error, 42804 datatype_mismatch, 42883 undefined_function,
//   42P01 undefined_table, 42P02 undefined_parameter, 22P02 invalid_text_representation
const PG_SQL_ERROR_CODES = new Set([
  '08P01',
  '42601',
  '42702',
  '42703',
  '42803',
  '42804',
  '42883',
  '42P01',
  '42P02',
  '22P02',
]);

const PG_SQL_ERROR_MSG_RE = /column .* does not exist|relation .* does not exist|column reference .* is ambiguous|operator does not exist|function .* does not exist|syntax error at or near|must appear in the GROUP BY clause|bind message supplies/i;

function isPgSqlError(err) {
  if (!err) return false;
  const code = String(
    err.code
    || (err.original && err.original.code)
    || (err.cause && err.cause.code)
    || ''
  ).toUpperCase();
  if (PG_SQL_ERROR_CODES.has(code) || code.startsWith('42')) return true;
  const msg = String(err.message || '');
  return PG_SQL_ERROR_MSG_RE.test(msg);
}

function rethrowIfPgSqlError(err) {
  if (isPgSqlError(err)) throw err;
}

module.exports = {
  PG_SQL_ERROR_CODES,
  isPgSqlError,
  rethrowIfPgSqlError,
};
