'use strict';

// Retired SQLite MultiDB module.
// WorkshopOne is PostgreSQL 16+ only: workshop tenancy is handled by PostgreSQL schemas
// (`core`, `cw`, `mtr`, `hydraulic`, plus dynamically provisioned workshop schemas via
// `src/db/postgres_migrate.js#ensureWorkshopSchema` and `src/db/runtime.js#workshopDb`).

const retired = (fn) => () => {
  throw new Error(
    `Legacy SQLite multidb.${fn}() has been removed. WorkshopOne uses PostgreSQL schemas ` +
    '(see src/db/runtime.js and src/db/repos/workshopsPgAdmin.js).'
  );
};

module.exports = {
  isMultiDb: () => false,
  multidbMiddleware: (_req, _res, next) => next(),
  init: () => {},
  migrate: () => {},
  activeDb: () => null,
  activeWorkshopId: () => 1,
  getCoreDb: () => null,
  getWorkshopDb: retired('getWorkshopDb'),
  withWorkshop: retired('withWorkshop'),
  withCore: retired('withCore'),
  withReadOnlyWorkshop: retired('withReadOnlyWorkshop'),
  createWorkshopDatabase: retired('createWorkshopDatabase'),
  claimVehicleHold: retired('claimVehicleHold'),
  releaseVehicleHold: retired('releaseVehicleHold'),
  getVehicleHold: retired('getVehicleHold'),
  listStoreGrants: retired('listStoreGrants'),
  createStoreGrant: retired('createStoreGrant'),
  approveStoreGrant: retired('approveStoreGrant'),
  updateStoreGrantState: retired('updateStoreGrantState'),
  checkStoreAccess: retired('checkStoreAccess'),
  listWorkshopDatabases: () => [],
  runIntegrityVerification: retired('runIntegrityVerification'),
};
