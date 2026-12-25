import { latestReview } from "../../../packages/db/src/maintenance/reconciliation-review.ts";
import { Type } from "@sinclair/typebox";
import { DomainError } from "@qintopia/contracts";
import type { Database } from "@qintopia/db";
import type { FastifyInstance } from "fastify";
import { sql, type Kysely } from "kysely";
import { lstat } from "node:fs/promises";
import { dirname } from "node:path";
import { request as localRequest } from "node:http";
import { reconciliationSocket } from "../../../packages/db/src/maintenance/reconciliation-web.ts";
import { requirePrincipal, sessionCookieName } from "./auth.ts";
import { reconciliationActor } from "./account-management.ts";
import { ErrorResponse, Id } from "./schemas.ts";

const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
const ticket = Type.Object({ baseline: hash, expires: Type.Integer(), mac: hash }, { additionalProperties: false });
const resultSchema = Type.Object({
  status: Type.Union([Type.Literal("ready"), Type.Literal("verified")]),
  operation: Id,
  amountMinor: Type.Integer(),
  netMinor: Type.Integer(),
  dueMinor: Type.Integer(),
  shares: Type.Integer(),
  reason: Type.String(),
  fact: Type.Optional(Id),
  ticket: Type.Optional(ticket),
});
export async function forwardReconciliation(path: string, endpoint: "/action" | "/release-allocation" | "/release-token-allocation", payload: unknown): Promise<Record<string, unknown>> {
  // Verify the local endpoint before forwarding a live session cookie.
  try {
    const [directory, socket] = await Promise.all([lstat(dirname(path)), lstat(path)]);
    const trustedUid = path === reconciliationSocket ? 0 : process.getuid?.();
    if (
      !directory.isDirectory() ||
      directory.uid !== trustedUid ||
      directory.mode & 0o022 ||
      !socket.isSocket() ||
      socket.uid !== trustedUid ||
      (path === reconciliationSocket && socket.mode & 0o007)
    )
      throw new Error();
  } catch {
    throw new DomainError("INTERNAL_ERROR", "本物业的具名维护服务尚未就绪", 503);
  }
  return new Promise((resolve, reject) => {
    const unavailable = () =>
      reject(new DomainError("INTERNAL_ERROR", "维护执行服务未就绪或回执未返回，请重新读取原单", 503));
    const request = localRequest(
      { socketPath: path, method: "POST", path: endpoint, headers: { "content-type": "application/json" } },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("error", unavailable);
        response.on("data", (chunk) => {
          body += chunk;
          if (body.length > 32768) request.destroy(new Error("invalid response"));
        });
        response.on("end", () => {
          try {
            const result = JSON.parse(body);
            const code = response.statusCode ?? 503;
            if (code === 200) resolve(result);
            else reject(new DomainError(
              code === 403 ? "INSUFFICIENT_ACCESS" : code === 409 ? "AGGREGATE_VERSION_CONFLICT" : "INTERNAL_ERROR",
              typeof result.message === "string" ? result.message : "维护服务暂不可用",
              [403, 409, 503].includes(code) ? code : 503,
            ));
          } catch {
            unavailable();
          }
        });
      },
    );
    request.setTimeout(60000, () => request.destroy(new Error("timeout")));
    request.on("error", unavailable);
    request.end(JSON.stringify(payload));
  });
}

export function registerReconciliationAction(
  app: FastifyInstance,
  db: Kysely<Database>,
  socketPath = reconciliationSocket,
) {
  app.post(
    "/api/v2/orders/:orderId/unreleased-reversals/:billId/action",
    {
      schema: {
        tags: ["commands"],
        params: Type.Object({ orderId: Id, billId: Id }, { additionalProperties: false }),
        body: Type.Object(
          {
            propertyId: Id,
            mode: Type.Union([Type.Literal("preview"), Type.Literal("execute")]),
            confirmation: Type.Optional(Type.Literal(true)),
            ticket: Type.Optional(ticket),
          },
          { additionalProperties: false },
        ),
        response: {
          200: resultSchema,
          400: ErrorResponse,
          401: ErrorResponse,
          403: ErrorResponse,
          404: ErrorResponse,
          409: ErrorResponse,
          503: ErrorResponse,
        },
      },
    },
    async (request, reply) => {
      const principal = await requirePrincipal(db, request);
      const { propertyId, mode, ticket, confirmation } = request.body as {
        propertyId: string;
        mode: "preview" | "execute";
        ticket?: unknown;
        confirmation?: boolean;
      };
      if (mode === "execute" ? !ticket || confirmation !== true : ticket !== undefined || confirmation !== undefined)
        throw new DomainError("VALIDATION_ERROR", "请先预览，再确认本次核销", 400);
      const { orderId, billId } = request.params as { orderId: string; billId: string };
      const actor = await reconciliationActor(db, principal, propertyId);
      const scope = { property: propertyId, order: orderId, bill: billId };
      const singleAdmin = actor.profile === "ADMIN";
      const nomination = singleAdmin ? undefined : await latestReview(db, scope);
      if (!singleAdmin && (nomination?.reviewer !== actor.id || nomination.initiator === actor.id))
        throw new DomainError("INSUFFICIENT_ACCESS", "仅本单指定的独立复核人可预览、确认", 403);
      const eligibility = (
        await sql<{ authorised: boolean; prior: boolean }>`
      SELECT EXISTS(SELECT FROM subject_command_grants g WHERE g.property_id=o.property_id
        AND g.subject_id=${principal.subjectId} AND g.command_type='RECORD_COLLECTION') AS authorised,
        EXISTS(SELECT FROM external_payment_allocations a JOIN collection_facts f ON f.fact_id=a.collection_fact_id
          JOIN collection_facts r ON r.reverses_fact_id=f.fact_id JOIN command_executions c ON c.id IN (f.command_id,r.command_id)
          WHERE a.bill_id=b.id AND f.order_id=o.id AND c.subject_id=${principal.subjectId}) AS prior
      FROM orders o JOIN external_payment_bills b ON b.property_id=o.property_id AND b.id=${billId}
      WHERE o.property_id=${propertyId} AND o.id=${orderId}
        AND EXISTS(SELECT FROM external_payment_allocations a JOIN collection_facts f ON f.fact_id=a.collection_fact_id
          WHERE a.bill_id=b.id AND f.order_id=o.id)`.execute(db)
      ).rows[0];
      if (!eligibility) throw new DomainError("NOT_FOUND", "本物业未找到原单与流水", 404);
      if (!eligibility.authorised || (!singleAdmin && eligibility.prior))
        throw new DomainError("INSUFFICIENT_ACCESS", "当前账号缺少本物业收款权限或不符合本笔复核条件", 403);
      reply.header("Cache-Control", "no-store");
      return forwardReconciliation(socketPath, "/action", {
        target: { order: orderId, bill: billId, property: propertyId, subject: principal.subjectId },
        mode,
        ticket,
        sessionId: principal.credentialId,
        secret: principal.credentialType === "TOKEN" ? request.headers.authorization!.slice(7).trim() : request.cookies[sessionCookieName],
      });
    },
  );
}
