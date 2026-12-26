'use strict';

// ===========================================================================
// Advisory intelligence (PostgreSQL 16+ async facade over src/db/repos/reportsRepo.js).
// ===========================================================================

const reportsRepo = require('../db/repos/reportsRepo');

const serviceDueAsync = () => reportsRepo.serviceDue();
const unusualConsumptionAsync = (user, factor, opts) => reportsRepo.unusualConsumption(user, factor, opts);
const duplicateMrnAsync = (user, opts) => reportsRepo.duplicateMrn(user, opts);
const grnPriceSpikesAsync = (user, factor, opts) => reportsRepo.grnPriceSpikes(user, factor, opts);
const integrityCheckAsync = (user, opts) => reportsRepo.integrityCheck(user, opts);
const hydraulicAttentionDetailsAsync = () => reportsRepo.hydraulicAttentionDetails();
const needsAttentionSummaryAsync = (user, opts) => reportsRepo.needsAttentionSummary(user, opts);
const warrantyRadarAsync = (user, daysAhead, opts) => reportsRepo.warrantyRadar(user, daysAhead, opts);

module.exports = {
  serviceDueAsync,
  unusualConsumptionAsync,
  duplicateMrnAsync,
  grnPriceSpikesAsync,
  integrityCheckAsync,
  hydraulicAttentionDetailsAsync,
  needsAttentionSummaryAsync,
  warrantyRadarAsync,
};
