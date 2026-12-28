'use strict';

/**
 * ===========================================================================
 * Segregation of Duties (SoD) & Toxic Combination Rules (Plan Phase 4)
 *
 * Implements SAP GRC / SOX style conflict prevention rules.
 * Flags toxic capability combinations that violate four-eyes principles
 * and internal control separation.
 * ===========================================================================
 */

const SOD_RULES = [
  {
    code: 'SOD-MRN-01',
    title: 'Requisition Creation & Requisition Approval',
    caps: ['stores.mrn.create', 'stores.mrn.approve'],
    severity: 'CRITICAL',
    description: 'A user cannot both initiate a material request (MRN) and approve it for procurement/issuance without an authorized governance exception.'
  },
  {
    code: 'SOD-MRN-02',
    title: 'Requisition Certification & Requisition Approval',
    caps: ['stores.mrn.certify', 'stores.mrn.approve'],
    severity: 'CRITICAL',
    description: 'A workshop certifier cannot also hold final operational approval authority on the same requisition flow without an authorized governance exception.'
  },
  {
    code: 'SOD-GRN-01',
    title: 'Goods Receipt & Master Item Pricing',
    caps: ['stores.grn.receive', 'stores.items.price'],
    severity: 'CRITICAL',
    description: 'A physical storekeeper receiving items cannot determine, overwrite, or assign unit prices on stock items.'
  },
  {
    code: 'SOD-GRN-02',
    title: 'Goods Receipt & GRN Posting Approval',
    caps: ['stores.grn.receive', 'stores.grn.approve'],
    severity: 'CRITICAL',
    description: 'A storekeeper receiving goods cannot unilaterally approve their own GRN posting without an authorized governance exception.'
  },
  {
    code: 'SOD-MIN-01',
    title: 'Material Issue & MIN Approval',
    caps: ['stores.issue', 'stores.min.approve'],
    severity: 'CRITICAL',
    description: 'A storekeeper issuing materials cannot unilaterally approve Material Issue Notes without an authorized governance exception.'
  },
  {
    code: 'SOD-MTN-01',
    title: 'Transfer Creation & Transfer Approval',
    caps: ['stores.mtn.edit', 'stores.mtn.approve'],
    severity: 'CRITICAL',
    description: 'A storekeeper creating Material Transfer Notes cannot unilaterally approve stock transfers without an authorized governance exception.'
  },
  {
    code: 'SOD-COUNT-01',
    title: 'Physical Stock Count & Variance Write-Off Approval',
    caps: ['stores.stock.count', 'stores.count.approve'],
    severity: 'CRITICAL',
    description: 'A storekeeper who counts physical inventory cannot unilaterally approve discrepancy write-offs or stock adjustments.'
  },
  {
    code: 'SOD-PURCH-01',
    title: 'Purchase Order Generation & Commercial Approval',
    caps: ['purchasing.po.create', 'purchasing.po.approve'],
    severity: 'HIGH',
    description: 'The buyer generating a purchase order cannot authorize commercial spend without independent approval.'
  },
  {
    code: 'SOD-JOB-01',
    title: 'Job Card Execution & Final Financial Closure',
    caps: ['jobs.create', 'jobs.close'],
    severity: 'HIGH',
    description: 'A technician opening work cards cannot unilaterally close and seal financial postings without an authorized governance exception.'
  },
  {
    code: 'SOD-DISP-01',
    title: 'Disposal Recommendation & Final Scrap Authorization',
    caps: ['stores.disposal.edit', 'stores.disposal.approve'],
    severity: 'CRITICAL',
    description: 'A person proposing asset scrapping or disposal cannot approve write-off disposals.'
  },
  {
    code: 'SOD-FAB-01',
    title: 'Fabrication Costing Preparation & Cost Approval',
    caps: ['fabrication.cost.edit', 'fabrication.cost.approve'],
    severity: 'CRITICAL',
    description: 'The officer preparing the fabrication costing sheet cannot approve it for financial posting.'
  },
  {
    code: 'SOD-FUEL-01',
    title: 'Fuel Request Creation & Pump Fuel Dispensing',
    caps: ['fuel.transport.request', 'fuel.issue'],
    severity: 'CRITICAL',
    description: 'The person raising a vehicle fuel request cannot also dispense fuel at the pump without an authorized governance exception.'
  },
  {
    code: 'SOD-FUEL-02',
    title: 'Fuel Dispensing & Issue Change/Adjustment Approval',
    caps: ['fuel.issue', 'fuel.approve_correction'],
    severity: 'CRITICAL',
    description: 'A pump operator dispensing fuel cannot approve edits, corrections, or voids to fuel issues; changes must be approved by an Administrator.'
  }
];

const SENSITIVE_CAPABILITIES = [
  'access.manage',
  'users.manage',
  'stores.mrn.approve',
  'stores.count.approve',
  'stores.disposal.approve',
  'purchasing.po.approve',
  'fuel.approve_correction',
  'fuel.void',
  'fuel.prices.manage',
  'audit.logs.view',
  'audit.logs.export'
];

/**
 * Check a set of capabilities for SoD conflicts.
 *
 * @param {string[]|Set<string>} capabilities
 * @returns {Array<{ rule: Object, conflicts: string[] }>}
 */
function findSodConflicts(capabilities) {
  const capSet = new Set(capabilities || []);
  const violations = [];

  for (const rule of SOD_RULES) {
    const matched = rule.caps.filter((c) => capSet.has(c));
    if (matched.length === rule.caps.length) {
      violations.push({
        rule: {
          code: rule.code,
          title: rule.title,
          severity: rule.severity,
          description: rule.description
        },
        conflicts: matched
      });
    }
  }

  return violations;
}

/**
 * Validate capabilities against SoD rules.
 * Throws 409 Conflict if violations exist and no approved exception reason is provided.
 */
function assertNoSodConflicts(capabilities, exceptionReason = null) {
  const conflicts = findSodConflicts(capabilities);
  if (!conflicts.length) return true;

  const reason = String(exceptionReason || '').trim();
  if (reason && reason.length >= 10) {
    // Approved exception recorded
    return {
      allowedWithException: true,
      conflicts,
      reason
    };
  }

  const first = conflicts[0];
  const err = new Error(
    `Segregation of Duties (SoD) Conflict: [${first.rule.code}] ${first.rule.title}. ${first.rule.description} To authorize emergency dual clearance, provide an approved justification reason (min 10 characters).`
  );
  err.status = 409;
  err.code = 'SOD_CONFLICT';
  err.conflicts = conflicts;
  err.data = { code: 'SOD_CONFLICT', conflicts };
  throw err;
}

/**
 * Check if a list of capabilities contains high-risk sensitive capabilities.
 */
function findSensitiveCapabilities(capabilities) {
  const capSet = new Set(capabilities || []);
  return SENSITIVE_CAPABILITIES.filter((c) => capSet.has(c));
}

module.exports = {
  SOD_RULES,
  SENSITIVE_CAPABILITIES,
  findSodConflicts,
  assertNoSodConflicts,
  findSensitiveCapabilities
};
