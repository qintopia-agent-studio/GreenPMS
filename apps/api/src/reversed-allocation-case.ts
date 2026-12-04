import { Type } from "@sinclair/typebox";
import { DomainError } from "@qintopia/contracts";
import type { Database } from "@qintopia/db";
import type { FastifyInstance } from "fastify";
import { sql, type Kysely } from "kysely";
import { requirePrincipal } from "./auth.ts";
import { staffSessionContext } from "./account-management.ts";
import { ErrorResponse, Id } from "./schemas.ts";

const amount = Type.Integer({ minimum: 0 });
const snapshot = Type.Object({
  property: Id,
  order: Id,
  version: Type.Integer(),
  contractMinor: amount,
  bill: Id,
  reference: Type.String(),
  billMinor: amount,
  shares: Type.Array(Type.Object({ fact: Id, reversal: Id, allocation: Id, reversalCommand: Id, amount })),
  otherFacts: Type.Array(
    Type.Object({ id: Id, amount, net: Type.Integer(), type: Type.String(), currency: Type.String() }),
  ),
});

export function registerReversedAllocationCase(app: FastifyInstance, db: Kysely<Database>) {
  app.get(
    "/api/v2/orders/:orderId/unreleased-reversals/:billId/case",
    {
      schema: {
        tags: ["queries"],
        params: Type.Object({ orderId: Id, billId: Id }, { additionalProperties: false }),
        querystring: Type.Object({ propertyId: Id }, { additionalProperties: false }),
        response: { 200: snapshot, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse },
      },
    },
    async (request, reply) => {
      const { propertyId } = request.query as { propertyId: string };
      const { orderId, billId } = request.params as { orderId: string; billId: string };
      const principal = await requirePrincipal(db, request);
      reply.header("Cache-Control", "no-store");
      return db
        .transaction()
        .setIsolationLevel("repeatable read")
        .execute(async (trx) => {
          await sql`SET TRANSACTION READ ONLY`.execute(trx);
          const actor = await staffSessionContext(trx, principal, propertyId);
          if (actor.profile !== "ADMIN")
            throw new DomainError("INSUFFICIENT_ACCESS", "仅本物业管理员可导出更正工单", 403);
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
        });
    },
  );
}
