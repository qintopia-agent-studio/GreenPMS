import { Type, type Static } from "@sinclair/typebox";
import type { Database } from "@qintopia/db";
import { sql, type Kysely } from "kysely";
import { Id } from "./schemas.ts";

export const originalReleaseReceiptSchema = Type.Object({
  receiptId: Id, eventId: Id, allocationId: Id, originalFactId: Id, reversalFactId: Id,
  reference: Type.String(), amountMinor: Type.Integer({minimum: 1}),
  actorId: Id, actor: Type.String(), committedAt: Type.String({format: "date-time"}),
});

type OriginalReleaseReceipt = Static<typeof originalReleaseReceiptSchema>;

// A later whole-bill correction also links its release row to the old reversal
// command. That link alone cannot identify the person who released the funds.
export async function originalReleaseReceipts(
  db: Kysely<Database>, propertyId: string, orderId: string,
  share?: {billId: string; allocationId: string},
): Promise<OriginalReleaseReceipt[]> {
  const result = await sql<Omit<OriginalReleaseReceipt, "committedAt"> & {committedAt: Date}>`
    SELECT rc.id AS "receiptId", ev.event_id AS "eventId", a.id AS "allocationId",
      f.fact_id AS "originalFactId", r.fact_id AS "reversalFactId", b.reference,
      a.amount_minor AS "amountMinor", u.id AS "actorId", u.username AS actor, rc.committed_at AS "committedAt"
    FROM orders o
    JOIN collection_facts f ON f.order_id=o.id AND f.fact_type='COLLECTION' AND f.currency='CNY' AND f.method='WECOM'
    JOIN external_payment_allocations a ON a.collection_fact_id=f.fact_id AND a.amount_minor=f.amount_minor
    JOIN external_payment_bills b ON b.id=a.bill_id AND b.property_id=o.property_id AND b.kind='COLLECTION'
    JOIN external_payment_allocation_releases l ON l.allocation_id=a.id
    JOIN collection_facts r ON r.fact_id=l.reversal_fact_id AND r.reverses_fact_id=f.fact_id AND r.order_id=o.id
      AND r.fact_type='REVERSAL' AND r.amount_minor=f.amount_minor AND r.currency=f.currency
      AND r.net_effect_minor=-a.amount_minor AND f.net_effect_minor=a.amount_minor
    JOIN command_executions c ON c.id=l.command_id AND c.id=r.command_id AND c.property_id=o.property_id
      AND c.state='APPLIED' AND c.command_type='REVERSE_FACT'
    JOIN command_receipts rc ON rc.command_id=c.id AND rc.execution_status='EXECUTED' AND rc.business_committed
      AND rc.fact_refs ? r.fact_id AND rc.resource_refs ? o.id AND rc.committed_at IS NOT NULL
    JOIN subjects u ON u.id=c.subject_id
    JOIN audit_entries e ON e.command_id=c.id AND e.action=c.command_type AND e.decision='ALLOWED'
      AND e.subject_id=c.subject_id AND e.credential_id=c.credential_id
    JOIN command_previews p ON p.id=e.metadata->>'previewId' AND p.effect_hash=e.metadata->>'effectHash'
      AND p.subject_id=c.subject_id AND p.property_id=o.property_id AND p.command_type=c.command_type
      AND p.status='USED' AND p.used_at IS NOT NULL
      AND p.normalized_input @> jsonb_build_object('releaseExternalPaymentAllocation',true,'reversesFactId',f.fact_id,'orderId',o.id)
      AND p.effect @> jsonb_build_object('releaseExternalPaymentAllocation',true,'releaseAllocationId',a.id,
        'reversesFactId',f.fact_id,'orderId',o.id,'amountMinor',a.amount_minor)
    JOIN payment_allocation_events ev ON ev.bill_id=b.id AND ev.property_id=o.property_id
      AND ev.event_type='ALLOCATION_RELEASED'
      AND ev.source_key='external_payment_allocation_releases:'||l.id||':ALLOCATION_RELEASED'
    WHERE o.id=${orderId} AND o.property_id=${propertyId}
      ${share ? sql`AND a.id=${share.allocationId} AND b.id=${share.billId}` : sql``}
    ORDER BY ev.sequence DESC`.execute(db);
  return result.rows.map(row => ({...row, committedAt: row.committedAt.toISOString()}));
}
