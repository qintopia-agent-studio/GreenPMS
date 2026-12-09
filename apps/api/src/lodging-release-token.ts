import { allocationReleaseCapability, DomainError, type AuthPrincipal } from "@qintopia/contracts";
import type { Database } from "@qintopia/db";
import type { FastifyRequest } from "fastify";
import type { Kysely } from "kysely";
import {
  authorizeCommandAccess,
  withCommandAuthorizationAudit,
} from "../../../packages/db/src/command-authorization.ts";
import { requirePaymentAllocationEnabled } from "../../../packages/db/src/payment-allocation.ts";
import { forwardReconciliation } from "./reversed-allocation-action.ts";

export type ReleaseTokenContext = { propertyId: string; principal: AuthPrincipal; secret: string };

export async function releaseTokenContext(
  db: Kysely<Database>,
  request: FastifyRequest,
  principal: AuthPrincipal,
  expectedProperty?: string,
): Promise<ReleaseTokenContext> {
  if (principal.credentialType !== "TOKEN")
    throw new DomainError("INSUFFICIENT_ACCESS", "此入口需要本物业的管理员 Token", 403);
  const [propertyId] = principal.propertyAccess.keys();
  if (!propertyId || (expectedProperty !== undefined && propertyId !== expectedProperty))
    throw new DomainError("INSUFFICIENT_ACCESS", "未授予物业权限", 403);
  await withCommandAuthorizationAudit(db, () =>
    db.transaction().execute(async (trx) => {
      for (const commandType of [allocationReleaseCapability, "RECORD_COLLECTION", "REVERSE_FACT"] as const) {
        await authorizeCommandAccess(db, trx, principal, {
          propertyId,
          commandType,
          stage: "PREVIEW",
          mode: "EXECUTE",
        });
      }
      const admin = await trx
        .selectFrom("staff_profile_assignments")
        .select("subject_id")
        .where("subject_id", "=", principal.subjectId)
        .where("property_id", "=", propertyId)
        .where("profile", "=", "ADMIN")
        .executeTakeFirst();
      if (!admin) throw new DomainError("INSUFFICIENT_ACCESS", "此 Token 的账号不是本物业管理员", 403);
    }),
  );
  requirePaymentAllocationEnabled();
  return { propertyId, principal, secret: request.headers.authorization!.slice(7).trim() };
}

export function postTokenRelease(
  socket: string,
  ctx: ReleaseTokenContext,
  target: { orderId: string; billId: string; allocationId: string },
  impact: unknown,
) {
  return forwardReconciliation(socket, "/release-token-allocation", {
    target: {
      property: ctx.propertyId,
      order: target.orderId,
      bill: target.billId,
      allocation: target.allocationId,
      subject: ctx.principal.subjectId,
    },
    tokenId: ctx.principal.credentialId,
    secret: ctx.secret,
    impact,
  });
}
