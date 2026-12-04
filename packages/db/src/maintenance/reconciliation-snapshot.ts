import { DomainError } from "@qintopia/contracts";
import { sql, type Transaction } from "kysely";
import type { Database } from "../schema.ts";

export async function readReconciliationSnapshot(
  trx: Transaction<Database>,
  propertyId: string,
  orderId: string,
  billId: string,
) {
  const header = (
    await sql<{ version: number; contractMinor: number; reference: string; billMinor: number | null }>`
        SELECT o.version, r.current_contract_amount_minor AS "contractMinor", b.reference, b.amount_minor AS "billMinor"
        FROM orders o JOIN pricing_revisions r ON r.order_id=o.id AND r.id=o.current_revision_id
        JOIN external_payment_bills b ON b.property_id=o.property_id AND b.id=${billId} AND b.kind='COLLECTION'
        WHERE o.id=${orderId} AND o.property_id=${propertyId} AND r.currency='CNY' AND b.state='SUCCESS' AND NOT b.needs_review
          AND EXISTS (SELECT FROM external_payment_allocations a JOIN collection_facts f ON f.fact_id=a.collection_fact_id
                      WHERE a.bill_id=b.id AND f.order_id=o.id)
      `.execute(trx)
  ).rows[0];
  if (!header) throw new DomainError("NOT_FOUND", "当前物业未找到本单的成功到账流水", 404);
  const shares = (
    await sql<{ fact: string; allocation: string; reversal: string; reversalCommand: string; amount: number }>`
        SELECT f.fact_id AS fact, a.id AS allocation, r.fact_id AS reversal, r.command_id AS "reversalCommand", a.amount_minor AS amount
        FROM external_payment_allocations a JOIN collection_facts f ON f.fact_id=a.collection_fact_id
        JOIN collection_facts r ON r.reverses_fact_id=f.fact_id AND r.order_id=f.order_id AND r.fact_type='REVERSAL'
        WHERE a.bill_id=${billId} AND f.order_id=${orderId} AND f.method='WECOM' AND f.fact_type='COLLECTION'
          AND f.transaction_reference=${header.reference} AND f.currency='CNY' AND r.currency='CNY'
          AND a.amount_minor=f.amount_minor AND f.net_effect_minor=f.amount_minor AND r.net_effect_minor=-f.amount_minor
          AND r.amount_minor=f.amount_minor AND NOT EXISTS (SELECT FROM external_payment_allocation_releases x WHERE x.allocation_id=a.id)
        ORDER BY a.id`.execute(trx)
  ).rows;
  const excluded = shares.flatMap((share) => [share.fact, share.reversal]);
  const otherFacts = (
    await sql<{ id: string; type: string; amount: number; net: number; currency: string }>`
        SELECT fact_id AS id, fact_type AS type, amount_minor AS amount, net_effect_minor AS net, currency
        FROM collection_facts WHERE order_id=${orderId} AND NOT (fact_id=ANY(${excluded}::text[])) ORDER BY fact_id`.execute(
      trx,
    )
  ).rows;
  const { billMinor } = header;
  if (
    !billMinor ||
    !shares.length ||
    shares.reduce((sum, s) => sum + s.amount, 0) !== billMinor ||
    otherFacts.reduce((sum, f) => sum + f.net, 0) + billMinor !== header.contractMinor
  ) {
    throw new DomainError("AGGREGATE_VERSION_CONFLICT", "本单已冲销占用、原流水总额与当前欠款不相符", 409);
  }
  return { property: propertyId, order: orderId, bill: billId, ...header, billMinor, shares, otherFacts };
}
