'use strict';

/**
 * Audit & reconcile Hydraulic customer payments against Invoices.AmountPaid,
 * Invoices.PaymentStatus, and ReceiptAllocations in PostgreSQL.
 *
 * Defaults to DRY-RUN (read-only). Pass `--apply` to apply safe repairs:
 *   - Updates Invoices.AmountPaid / PaymentStatus ONLY for clean invoices where
 *     SUM(live Payments) <= GrandTotal + 0.005.
 *   - Inserts missing ReceiptAllocations rows for non-voided Payments.
 *   - NEVER auto-deletes or auto-voids duplicate/overpaid payments; those are
 *     printed for manual review and voiding via POST /api/hydraulic/payments/:id/void.
 *
 * Usage:
 *   node scripts/reconcile_hydraulic_payments_pg.js
 *   node scripts/reconcile_hydraulic_payments_pg.js --apply
 */

const { runtimeDb } = require('../src/db/runtime');
const billing = require('../src/hydraulic/services/billing');
const money = require('../src/hydraulic/lib/money');

const APPLY = process.argv.includes('--apply');

async function main() {
  const db = runtimeDb();
  if (db.client !== 'postgres') {
    console.error(`Expected DB_CLIENT=postgres (DATABASE_URL set), got '${db.client}'.`);
    process.exitCode = 1;
    return;
  }

  console.log(`=== Hydraulic Payments Reconciliation (${APPLY ? 'APPLY' : 'DRY-RUN'}) ===`);

  const invoiceRows = await db.all(`
    SELECT
      i."InvoiceID" AS invoice_id,
      i."InvoiceNo" AS invoice_no,
      i."GrandTotal" AS grand_total,
      COALESCE(i."AmountPaid", 0) AS stored_paid,
      i."PaymentStatus" AS stored_status,
      COUNT(p."PaymentID") FILTER (WHERE p."VoidedAt" IS NULL) AS live_pay_count,
      COALESCE(SUM(p."Amount") FILTER (WHERE p."VoidedAt" IS NULL), 0) AS actual_paid
    FROM "hydraulic"."Invoices" i
    LEFT JOIN "hydraulic"."Payments" p ON p."InvoiceID" = i."InvoiceID"
    WHERE i."Status" = 'Finalized'
      AND COALESCE(i."IsInternal", 0) = 0
      AND COALESCE(i."IsWarranty", 0) = 0
    GROUP BY i."InvoiceID", i."InvoiceNo", i."GrandTotal", i."AmountPaid", i."PaymentStatus"
    HAVING COUNT(p."PaymentID") > 0 OR COALESCE(i."AmountPaid", 0) > 0
    ORDER BY i."InvoiceID" ASC
  `);

  const overpaid = [];
  const stale = [];

  for (const r of invoiceRows) {
    const grand = money.round2(r.grand_total);
    const storedPaid = money.round2(r.stored_paid);
    const actualPaid = money.round2(r.actual_paid);
    const expected = billing.paymentStatus(grand, actualPaid);

    if (actualPaid > grand + 0.005) {
      overpaid.push({
        invoiceId: Number(r.invoice_id),
        invoiceNo: r.invoice_no,
        grandTotal: grand,
        storedPaid,
        actualPaid,
        livePayCount: Number(r.live_pay_count),
      });
    } else if (Math.abs(storedPaid - actualPaid) > 0.005 || r.stored_status !== expected.status) {
      stale.push({
        invoiceId: Number(r.invoice_id),
        invoiceNo: r.invoice_no,
        grandTotal: grand,
        storedPaid,
        storedStatus: r.stored_status,
        actualPaid: expected.amountPaid,
        expectedStatus: expected.status,
        livePayCount: Number(r.live_pay_count),
      });
    }
  }

  const missingAllocs = await db.all(`
    SELECT
      p."PaymentID" AS payment_id,
      p."InvoiceID" AS invoice_id,
      p."Amount" AS amount,
      p."PaymentDate" AS payment_date
    FROM "hydraulic"."Payments" p
    LEFT JOIN "hydraulic"."ReceiptAllocations" ra ON ra."PaymentID" = p."PaymentID"
    WHERE p."VoidedAt" IS NULL
      AND p."InvoiceID" IS NOT NULL
      AND p."Amount" > 0
      AND ra."AllocationID" IS NULL
    ORDER BY p."PaymentID" ASC
  `);

  console.log(`\nScanned finalized commercial invoices with payments: ${invoiceRows.length}`);
  console.log(`- Overpaid / possible duplicates (manual review required): ${overpaid.length}`);
  for (const row of overpaid) {
    console.log(`  [DUPLICATE CHECK] #${row.invoiceId} ${row.invoiceNo}: grand=${row.grandTotal}, storedPaid=${row.storedPaid}, actualPaid=${row.actualPaid} (${row.livePayCount} live payments)`);
  }

  console.log(`- Stale Invoices.AmountPaid/PaymentStatus (safe to sync): ${stale.length}`);
  for (const row of stale) {
    console.log(`  [STALE] #${row.invoiceId} ${row.invoiceNo}: ${row.storedPaid} (${row.storedStatus}) -> ${row.actualPaid} (${row.expectedStatus})`);
  }

  console.log(`- Live payments missing ReceiptAllocations: ${missingAllocs.length}`);

  if (!APPLY) {
    console.log('\nDry-run complete. No changes written. Re-run with --apply to repair clean stale invoices and missing allocations.');
    return;
  }

  await db.withTransaction(async (tx) => {
    for (const row of stale) {
      await tx.run(
        `UPDATE "hydraulic"."Invoices" SET "AmountPaid" = ?, "PaymentStatus" = ? WHERE "InvoiceID" = ?`,
        [row.actualPaid, row.expectedStatus, row.invoiceId]
      );
    }

    for (const p of missingAllocs) {
      const allocDate = String(p.payment_date || '').slice(0, 10) || new Date().toISOString().slice(0, 10);
      await tx.run(
        `INSERT INTO "hydraulic"."ReceiptAllocations" ("PaymentID", "InvoiceID", "Amount", "AllocatedAt", "AllocatedBy")
         VALUES (?, ?, ?, ?, ?)`,
        [Number(p.payment_id), Number(p.invoice_id), money.round2(p.amount), allocDate, 'reconcile-payments-script']
      );
    }
  });

  console.log(`\nApplied: updated ${stale.length} invoice(s), inserted ${missingAllocs.length} missing ReceiptAllocations row(s).`);
  if (overpaid.length) {
    console.log(`Skipped ${overpaid.length} overpaid invoice(s) — void duplicate payment rows manually, then re-run.`);
  }
}

main()
  .catch((err) => {
    console.error('Reconciliation failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try { await runtimeDb().close(); } catch (_) {}
  });
