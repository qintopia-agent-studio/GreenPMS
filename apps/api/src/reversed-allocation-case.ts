import { readReconciliationSnapshot } from "../../../packages/db/src/maintenance/reconciliation-snapshot.ts";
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
          return readReconciliationSnapshot(trx,propertyId,orderId,billId);
        });
    },
  );
}
