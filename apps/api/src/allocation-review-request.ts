import { hasProspectiveReversals } from "../../../packages/db/src/maintenance/prospective-reconciliation.ts";
import { Type } from "@sinclair/typebox";
import type { FastifyInstance } from "fastify";
import type { Database } from "@qintopia/db";
import { DomainError } from "@qintopia/contracts";
import { sql, type Kysely } from "kysely";
import { requirePrincipal } from "./auth.ts";
import { staffSessionContext } from "./account-management.ts";
import { Id, ErrorResponse } from "./schemas.ts";
import {
  createReview,
  eligibleReviewers,
  latestReview,
} from "../../../packages/db/src/maintenance/reconciliation-review.ts";

export function registerAllocationReviewRequests(app: FastifyInstance, db: Kysely<Database>) {
  const path = "/api/v2/orders/:orderId/unreleased-reversals/:billId/review";
  const params = Type.Object({ orderId: Id, billId: Id }, { additionalProperties: false });
  const errors = { 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse };
  const status = Type.Object({
    reviewers: Type.Array(Type.Object({ id: Id, username: Type.String() })),
    nominated: Type.Union([Id, Type.Null()]),
    mayRequest: Type.Boolean(),
    mayReview: Type.Boolean(),
    singleAdmin: Type.Boolean(),
  });
  app.get(
    path,
    {
      schema: {
        params,
        querystring: Type.Object({ propertyId: Id }, { additionalProperties: false }),
        response: { 200: status, ...errors },
      },
    },
    async (req, reply) => {
      const principal = await requirePrincipal(db, req),
        { orderId, billId } = req.params as { orderId: string; billId: string };
      const { propertyId } = req.query as { propertyId: string };
      reply.header("Cache-Control", "no-store");
      return db
        .transaction()
        .setIsolationLevel("repeatable read")
        .execute(async (trx) => {
          await sql`SET TRANSACTION READ ONLY`.execute(trx);
          const actor = await staffSessionContext(trx, principal, propertyId);
          const target = await sql`
            SELECT b.id FROM orders o
            JOIN collection_facts f ON f.order_id=o.id
            JOIN external_payment_allocations a ON a.collection_fact_id=f.fact_id
            JOIN external_payment_bills b ON b.id=a.bill_id AND b.property_id=o.property_id
            WHERE o.property_id=${propertyId} AND o.id=${orderId} AND b.id=${billId}
            LIMIT 1`.execute(trx);
          if (!target.rows.length) throw new DomainError("NOT_FOUND", "本物业未找到原单与流水", 404);
          const scope = { property: propertyId, order: orderId, bill: billId };
          const current = await latestReview(trx, scope);
          const admin = actor.profile === "ADMIN";
          if (!admin && current?.reviewer !== actor.id)
            throw new DomainError("INSUFFICIENT_ACCESS", "当前账号未受指派", 403);
          const canCorrect =
            admin && principal.propertyCommandGrants.get(propertyId)?.has("RECORD_COLLECTION") === true;
          // Older cases also retain the option of requesting independent review.
          const mayNominate = canCorrect && !(await hasProspectiveReversals(trx, scope));
          const reviewers = mayNominate ? await eligibleReviewers(trx, scope, actor.id) : [];
          const mayReview =
            current?.reviewer === actor.id &&
            current.initiator !== actor.id &&
            (await eligibleReviewers(trx, scope, current.initiator)).some((user) => user.id === actor.id);
          return {
            reviewers,
            nominated: current?.reviewer ?? null,
            mayRequest: mayNominate,
            singleAdmin: canCorrect && !(mayNominate && mayReview),
            mayReview,
          };
        });
    },
  );
  app.post(
    path,
    {
      schema: {
        params,
        body: Type.Object({ propertyId: Id, reviewerId: Id }, { additionalProperties: false }),
        response: { 200: Type.Object({ id: Id }), ...errors },
      },
    },
    async (req, reply) => {
      const principal = await requirePrincipal(db, req),
        { orderId, billId } = req.params as { orderId: string; billId: string };
      const { propertyId, reviewerId } = req.body as { propertyId: string; reviewerId: string };
      reply.header("Cache-Control", "no-store");
      return db.transaction().execute(async (trx) => {
        const actor = await staffSessionContext(trx, principal, propertyId, true);
        const grant = await trx
          .selectFrom("subject_command_grants")
          .select("subject_id")
          .where("subject_id", "=", actor.id)
          .where("property_id", "=", propertyId)
          .where("command_type", "=", "RECORD_COLLECTION")
          .executeTakeFirst();
        if (actor.profile !== "ADMIN" || !grant)
          throw new DomainError("INSUFFICIENT_ACCESS", "仅有收款权限的本物业管理员可发起核销", 403);
        return {
          id: await createReview(
            trx,
            { property: propertyId, order: orderId, bill: billId },
            actor.id,
            principal.credentialId,
            reviewerId,
          ),
        };
      });
    },
  );
}
