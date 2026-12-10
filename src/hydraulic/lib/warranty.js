'use strict';

/**
 * Shared Warranty Repair & Rework domain constants and helpers.
 *
 * Single source of truth across billing routes, General Ledger posting,
 * Labour Bills workflow, Job Profit analysis, and PDF templates.
 */

const WARRANTY_FAULT_TYPES = Object.freeze({
  MATERIAL_FAULT: {
    code: 'MATERIAL_FAULT',
    label: 'Material Fault',
    shortLabel: 'MATERIAL FAULT',
    category: 'material',
    defaultPayLabour: true,
    description: 'Defective hose, ferrule, or fitting — supplier claimable; technician labour is paid.',
  },
  CRIMPING_FAULT: {
    code: 'CRIMPING_FAULT',
    label: 'Crimping Fault',
    shortLabel: 'CRIMPING FAULT',
    category: 'workmanship',
    defaultPayLabour: false,
    description: 'Crimping or assembly workmanship rework — unpaid technician labour by default.',
  },
  WELDING_LATHE_FAULT: {
    code: 'WELDING_LATHE_FAULT',
    label: 'Welding / Lathe Fault',
    shortLabel: 'WELD/LATHE FAULT',
    category: 'workmanship',
    defaultPayLabour: false,
    description: 'Welding, brazing, or lathe machining rework — unpaid technician labour by default.',
  },
  GOODWILL_OTHER: {
    code: 'GOODWILL_OTHER',
    label: 'Goodwill / Other Warranty',
    shortLabel: 'GOODWILL',
    category: 'goodwill',
    defaultPayLabour: true,
    description: 'Management-approved goodwill or operational warranty — technician labour paid by default.',
  },
});

const VALID_FAULT_CODES = new Set(Object.keys(WARRANTY_FAULT_TYPES));

// Same workshop labour detection rule used across labourBills.js & jobProfit.js
const LABOUR_RE = /technical|crimp|weld|lathe/i;
const WELD_PART_RE = /weld(ed|ing)?\s*fitting/i;
const NON_LABOUR_RE = /fitting|rod|sundr/i;

function isWorkshopLabourLine(description) {
  const d = String(description || '');
  return LABOUR_RE.test(d) && !WELD_PART_RE.test(d) && !NON_LABOUR_RE.test(d);
}

function getFaultMeta(code) {
  const key = String(code || '').trim().toUpperCase();
  return WARRANTY_FAULT_TYPES[key] || null;
}

function faultLabel(code) {
  const m = getFaultMeta(code);
  return m ? m.label : (code ? String(code) : 'Warranty Repair');
}

function faultShortLabel(code) {
  const m = getFaultMeta(code);
  return m ? m.shortLabel : 'WARRANTY';
}

function isWorkmanshipFault(code) {
  const m = getFaultMeta(code);
  return Boolean(m && m.category === 'workmanship');
}

function isMaterialFault(code) {
  const m = getFaultMeta(code);
  return Boolean(m && m.category === 'material');
}

function defaultPayLabourForFault(code) {
  const m = getFaultMeta(code);
  return m ? m.defaultPayLabour : true;
}

/**
 * Parse and validate warranty fields from a draft/finalize request body.
 * Returns `{ ok, error, warranty }`.
 */
function parseWarrantyInput(body = {}) {
  const isWarranty = Boolean(body && (body.isWarranty === true || body.isWarranty === 1 || body.isWarranty === '1' || body.isWarranty === 'true'));
  if (!isWarranty) {
    return {
      ok: true,
      warranty: {
        isWarranty: 0,
        faultType: null,
        payTechnicianLabour: 1,
        originalInvoiceId: null,
        originalInvoiceNo: null,
        warrantyNotes: null,
      },
    };
  }

  const rawFault = String(body.warrantyFaultType || '').trim().toUpperCase();
  if (!VALID_FAULT_CODES.has(rawFault)) {
    return {
      ok: false,
      error: `A valid warranty fault cause is required (${[...VALID_FAULT_CODES].join(', ')}).`,
    };
  }

  const payLabour = body.payTechnicianLabour !== undefined && body.payTechnicianLabour !== null
    ? (body.payTechnicianLabour === true || body.payTechnicianLabour === 1 || body.payTechnicianLabour === '1' || body.payTechnicianLabour === 'true' ? 1 : 0)
    : (defaultPayLabourForFault(rawFault) ? 1 : 0);

  const origIdRaw = body.originalInvoiceId !== undefined && body.originalInvoiceId !== null && body.originalInvoiceId !== ''
    ? parseInt(body.originalInvoiceId, 10)
    : null;
  const originalInvoiceId = Number.isFinite(origIdRaw) && origIdRaw > 0 ? origIdRaw : null;
  const originalInvoiceNo = body.originalInvoiceNo ? String(body.originalInvoiceNo).trim().slice(0, 60) : null;
  const warrantyNotes = body.warrantyNotes ? String(body.warrantyNotes).trim().slice(0, 500) : null;

  return {
    ok: true,
    warranty: {
      isWarranty: 1,
      faultType: rawFault,
      payTechnicianLabour: payLabour,
      originalInvoiceId,
      originalInvoiceNo,
      warrantyNotes,
    },
  };
}

module.exports = {
  WARRANTY_FAULT_TYPES,
  VALID_FAULT_CODES,
  isWorkshopLabourLine,
  getFaultMeta,
  faultLabel,
  faultShortLabel,
  isWorkmanshipFault,
  isMaterialFault,
  defaultPayLabourForFault,
  parseWarrantyInput,
};
