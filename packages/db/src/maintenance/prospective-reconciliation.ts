import { sql, type Kysely } from "kysely";
import type { Database } from "../schema.ts";
import type { ReviewScope } from "./reconciliation-review.ts";

// Written only by normal command confirmation, in the original immutable receipt.
export const allocationCorrectionPolicy = "PROPERTY_ADMIN_V1";

export async function hasProspectiveReversals(db: Kysely<Database>, scope: ReviewScope) {
  const result = await sql<{ eligible: boolean }>`
    SELECT coalesce(bool_and(
      coalesce(cr.business_committed AND cr.execution_status='EXECUTED'
        AND cr.fact_refs ? f.fact_id AND cr.result->>'allocationCorrectionPolicy'=${allocationCorrectionPolicy},false)
      AND coalesce(rr.business_committed AND rr.execution_status='EXECUTED'
        AND rr.fact_refs ? r.fact_id AND rr.result->>'allocationCorrectionPolicy'=${allocationCorrectionPolicy},false)
    ),false) AS eligible
    FROM external_payment_allocations a
    JOIN external_payment_bills b ON b.id=a.bill_id AND b.property_id=${scope.property}
    JOIN collection_facts f ON f.fact_id=a.collection_fact_id AND f.order_id=${scope.order} AND f.fact_type='COLLECTION'
    JOIN orders o ON o.id=f.order_id AND o.property_id=b.property_id
    JOIN collection_facts r ON r.reverses_fact_id=f.fact_id AND r.order_id=o.id AND r.fact_type='REVERSAL'
    LEFT JOIN command_receipts cr ON cr.command_id=f.command_id
    LEFT JOIN command_receipts rr ON rr.command_id=r.command_id
    WHERE b.id=${scope.bill}`.execute(db);
  return result.rows[0]?.eligible === true;
}
