import { DomainError } from "@qintopia/contracts";
import { sha256, stableHash, stableJson } from "@qintopia/domain";
import type { Database } from "@qintopia/db";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { sql, type Kysely } from "kysely";
import { listPaymentAllocations, requirePaymentAllocationEnabled } from "../../../packages/db/src/payment-allocation.ts";
import { staffSessionContext } from "./account-management.ts";
import { requirePrincipal, sessionCookieName } from "./auth.ts";
import { reconciliationSocket } from "../../../packages/db/src/maintenance/reconciliation-web.ts";
import { forwardReconciliation } from "./reversed-allocation-action.ts";
import { ErrorResponse, Id, originalReleaseReceiptSchema, postedReleaseSchema } from "./schemas.ts";
import { originalReleaseReceipts } from "./original-allocation-release-receipt.ts";
import { releaseTokenContext, postTokenRelease } from "./lodging-release-token.ts";

const money = Type.Integer({ minimum: 0, maximum: 2147483647 });

interface Target { orderId: string; billId: string; allocationId: string }

export async function readImpact(trx: Kysely<Database>, propertyId: string, {orderId, billId, allocationId}: Target) {
  const bills = await listPaymentAllocations(trx, propertyId, { kind: "COLLECTION", status: "ALL", billId });
  const bill = bills.items[0];
  const part = bill?.allocations.find(a => a.id === allocationId && a.orderId === orderId);
  if (!bill || !part) throw new DomainError("NOT_FOUND", "本单未找到指定流水分配", 404);
  if (!bills.enabled || part.released || bill.membershipOrderId || bill.amountMinor == null ||
      !["MATCHED", "PARTIALLY_MATCHED"].includes(bill.status) || bill.relatedRefunds?.length) {
    throw new DomainError("AGGREGATE_VERSION_CONFLICT", "流水已释放或当前状态需要核对", 409);
  }
  const facts = await sql<{ reversal: string }>`
    SELECT r.fact_id AS reversal FROM orders o
    JOIN collection_facts f ON f.order_id=o.id AND f.fact_id=${part.factId}
    JOIN collection_facts r ON r.reverses_fact_id=f.fact_id AND r.order_id=o.id
    JOIN external_payment_bills b ON b.id=${billId} AND b.property_id=o.property_id
    JOIN external_payment_allocations a ON a.id=${allocationId} AND a.bill_id=b.id
      AND a.collection_fact_id=f.fact_id AND a.amount_minor=f.amount_minor
    JOIN external_payment_sources s ON s.id=b.source_id AND s.enabled AND b.occurred_at>=s.matching_since
    WHERE o.property_id=${propertyId} AND o.id=${orderId} AND b.state='SUCCESS' AND NOT b.needs_review
      AND f.fact_type='COLLECTION' AND f.method='WECOM' AND f.currency='CNY'
      AND f.transaction_reference=b.reference AND f.amount_minor=${part.amountMinor} AND f.net_effect_minor=f.amount_minor
      AND r.fact_type='REVERSAL' AND r.currency=f.currency AND r.amount_minor=f.amount_minor AND r.net_effect_minor=-f.net_effect_minor
      AND NOT EXISTS(SELECT FROM retained_funds h WHERE h.source_fact_id=f.fact_id)
      AND NOT EXISTS(SELECT FROM membership_payment_facts m WHERE m.source_collection_fact_id=f.fact_id)
      AND NOT EXISTS(SELECT FROM stay_collection_membership_transfers m WHERE m.source_collection_fact_id=f.fact_id)
      AND NOT EXISTS(SELECT FROM collection_facts x WHERE x.references_fact_id=f.fact_id)`.execute(trx);
  if (facts.rows.length !== 1 || bill.remainingMinor + bill.allocatedMinor !== bill.amountMinor ||
      bill.allocatedMinor < part.amountMinor) {
    throw new DomainError("AGGREGATE_VERSION_CONFLICT", "原登记、全额冲销或流水余额无法核对", 409);
  }
  return { reference: bill.reference, allocationId, originalFactId: part.factId,
    reversalFactId: facts.rows[0]!.reversal, amountMinor: part.amountMinor,
    currentRemainingMinor: bill.remainingMinor, projectedRemainingMinor: bill.remainingMinor + part.amountMinor };
}

type Impact = Awaited<ReturnType<typeof readImpact>>;

async function readSourceReceipts(db: Kysely<Database>, propertyId: string, target: Target, impact: Impact) {
  const {rows} = await sql<{originalReceiptId: string; reversalReceiptId: string}>`
    SELECT original_receipt.id AS "originalReceiptId", reversal_receipt.id AS "reversalReceiptId"
    FROM orders o
    JOIN external_payment_bills b ON b.id=${target.billId} AND b.property_id=o.property_id
    JOIN external_payment_allocations a ON a.id=${target.allocationId} AND a.bill_id=b.id
    JOIN collection_facts f ON f.fact_id=a.collection_fact_id AND f.order_id=o.id
    JOIN collection_facts r ON r.reverses_fact_id=f.fact_id AND r.order_id=o.id
    JOIN command_executions original ON original.id=f.command_id AND original.property_id=o.property_id
      AND original.state='APPLIED'
    JOIN command_receipts original_receipt ON original_receipt.command_id=original.id
      AND original_receipt.business_committed AND original_receipt.execution_status='EXECUTED'
      AND original_receipt.committed_at IS NOT NULL
      AND original_receipt.fact_refs ? f.fact_id AND original_receipt.resource_refs ? o.id
    JOIN command_executions reversal ON reversal.id=r.command_id AND reversal.property_id=o.property_id
      AND reversal.command_type='REVERSE_FACT' AND reversal.state='APPLIED'
    JOIN command_receipts reversal_receipt ON reversal_receipt.command_id=reversal.id
      AND reversal_receipt.business_committed AND reversal_receipt.execution_status='EXECUTED'
      AND reversal_receipt.committed_at IS NOT NULL
      AND reversal_receipt.fact_refs ? r.fact_id AND reversal_receipt.resource_refs ? o.id
    WHERE o.property_id=${propertyId} AND o.id=${target.orderId}
      AND f.fact_id=${impact.originalFactId} AND r.fact_id=${impact.reversalFactId}
      AND a.amount_minor=${impact.amountMinor}
      AND EXISTS (
        SELECT FROM audit_entries e JOIN command_previews p ON p.id=e.metadata->>'previewId'
          AND p.effect_hash=e.metadata->>'effectHash' AND p.status='USED' AND p.used_at IS NOT NULL
          AND p.property_id=o.property_id AND p.subject_id=reversal.subject_id AND p.command_type=reversal.command_type
        WHERE e.command_id=reversal.id AND e.subject_id=reversal.subject_id AND e.credential_id=reversal.credential_id
          AND e.action=reversal.command_type AND e.decision='ALLOWED'
          AND p.normalized_input @> jsonb_build_object('orderId',o.id,'reversesFactId',f.fact_id)
          AND p.effect @> jsonb_build_object('orderId',o.id,'reversesFactId',f.fact_id,'amountMinor',r.amount_minor)
          AND coalesce(p.normalized_input->'releaseExternalPaymentAllocation','false'::jsonb)='false'::jsonb
          AND coalesce(p.effect->'releaseExternalPaymentAllocation','false'::jsonb)='false'::jsonb
          AND NOT (p.effect ? 'releaseAllocationId')
      )`.execute(db);
  if (rows.length !== 1) {
    throw new DomainError("AGGREGATE_VERSION_CONFLICT", "无法从原登记回执、冲销回执和已确认的冲销预览核实本笔占用", 409);
  }
  return rows[0]!;
}

const path = "/api/v2/orders/:orderId/unreleased-reversals/:billId/allocations/:allocationId";
const params = Type.Object({ orderId: Id, billId: Id, allocationId: Id }, { additionalProperties: false });
const impactSchema = Type.Object({
  reference: Type.String(), allocationId: Id, originalFactId: Id, reversalFactId: Id,
  amountMinor: money, currentRemainingMinor: money, projectedRemainingMinor: money,
}, { additionalProperties: false });
const releaseRequestBody = Type.Object({
  propertyId: Id, confirmed: Type.Literal(true), impact: impactSchema,
}, { additionalProperties: false });
const noQuery = Type.Object({}, { additionalProperties: false });
const failures = {401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse};
// Check the pristine intent before Fastify coerces booleans or removes fields.
async function validateConfirmation(request: FastifyRequest) {
  if (!Value.Check(noQuery, request.query) || !Value.Check(releaseRequestBody, request.body)) {
    throw new DomainError("VALIDATION_ERROR", "请确认原流水的这一份占用。仅接受物业、确认标记和原始预览。", 400);
  }
}

export function registerAllocationReleaseImpact(app: FastifyInstance, db: Kysely<Database>, socketPath = reconciliationSocket) {
  app.get(path + "/impact", {
    schema: {tags: ["queries"], params, querystring: Type.Object({propertyId: Id}, {additionalProperties: false}),
      response: {200: impactSchema, ...failures}},
  }, async (request, reply) => {
    const principal = await requirePrincipal(db, request);
    const {propertyId} = request.query as {propertyId: string};
    reply.header("Cache-Control", "no-store");
    if (principal.credentialType === "TOKEN") {
      await releaseTokenContext(db,request,principal,propertyId);
      return db.transaction().setIsolationLevel("repeatable read").execute(trx => readImpact(trx,propertyId,request.params as Target));
    }
    return db.transaction().setIsolationLevel("repeatable read").execute(async trx => {
      await sql`SET TRANSACTION READ ONLY`.execute(trx);
      const actor = await staffSessionContext(trx, principal, propertyId);
      if (actor.profile !== "ADMIN" || !principal.propertyCommandGrants.get(propertyId)?.has("RECORD_COLLECTION")) {
        throw new DomainError("INSUFFICIENT_ACCESS", "仅本物业有收款权限的管理员可核对释放影响", 403);
      }
      return readImpact(trx, propertyId, request.params as Target);
    });
  });

  app.post(path + "/release-requests", {
    preValidation: validateConfirmation,
    schema: {tags: ["payments"], params, querystring: noQuery, body: releaseRequestBody,
      response: {200: Type.Union([
        Type.Object({requestId: Id, actor: Type.String(), status: Type.Literal("REQUEST_RECORDED")}),
        Type.Object({status: Type.Literal("RELEASED_AT_REVERSAL"), receipt: originalReleaseReceiptSchema}),
      ]), 400: ErrorResponse, ...failures}},
  }, async (request, reply) => {
    const principal = await requirePrincipal(db, request);
    const target = request.params as Target;
    const {propertyId, impact} = request.body as {propertyId: string; impact: Impact};
    reply.header("Cache-Control", "no-store");
    return db.transaction().execute(async trx => {
      const actor = await staffSessionContext(trx, principal, propertyId, true);
      const grant = await sql`SELECT FROM staff_profile_assignments a JOIN subject_command_grants c
        ON c.subject_id=a.subject_id AND c.property_id=a.property_id
        WHERE a.subject_id=${actor.id} AND a.property_id=${propertyId} AND a.profile='ADMIN'
          AND c.command_type='RECORD_COLLECTION'`.execute(trx);
      if (!grant.rows.length) throw new DomainError("INSUFFICIENT_ACCESS", "仅本物业有收款权限的管理员可提交", 403);
      const scope = [propertyId, target.orderId, target.billId, target.allocationId];
      const requestId = "release_request_" + stableHash([scope, actor.id, principal.credentialId, impact]);
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${"payment-allocation:" + propertyId},0))`.execute(trx);
      const result = {requestId, actor: actor.username, status: "REQUEST_RECORDED" as const};
      const [receipt] = await originalReleaseReceipts(trx, propertyId, target.orderId, target);
      if (receipt) {
        if (receipt.reference !== impact.reference || receipt.allocationId !== impact.allocationId ||
            receipt.originalFactId !== impact.originalFactId || receipt.reversalFactId !== impact.reversalFactId ||
            receipt.amountMinor !== impact.amountMinor) {
          throw new DomainError("AGGREGATE_VERSION_CONFLICT", "本次分配依据与原释放回执不符", 409);
        }
        return {status: "RELEASED_AT_REVERSAL" as const, receipt};
      }
      const previous = await trx.selectFrom("audit_entries").select("id").where("id","=",requestId).executeTakeFirst();
      if (previous) return result;
      const current = await readImpact(trx, propertyId, target);
      if (stableHash(current) !== stableHash(impact)) {
        throw new DomainError("AGGREGATE_VERSION_CONFLICT", "分配依据已变化，请重新查看释放影响", 409);
      }
      const sourceReceipts = await readSourceReceipts(trx, propertyId, target, current);
      const requestedDestination = {kind: "ORIGINAL_BILL_AVAILABLE_BALANCE", propertyId, billId: target.billId};
      const written = await sql`INSERT INTO audit_entries
        (id, action, decision, subject_id, credential_id, correlation_id, reason, target_refs, metadata)
        SELECT ${requestId},'REQUEST_STANDALONE_ALLOCATION_RELEASE','ALLOWED',u.id,w.id,${requestId},
          ${JSON.stringify({code: "RELEASE_REQUEST", note: "申请释放原流水的本笔占用"})}::jsonb,
          ${JSON.stringify(scope)}::jsonb, ${JSON.stringify({impact: current, username: actor.username, sourceReceipts, requestedDestination})}::jsonb
        FROM subjects u JOIN web_sessions w ON w.subject_id=u.id
        JOIN subject_property_grants g ON g.subject_id=u.id AND g.property_id=${propertyId} AND g.access_level='WRITE'
        JOIN staff_profile_assignments a ON a.subject_id=u.id AND a.property_id=g.property_id AND a.profile='ADMIN'
        JOIN subject_command_grants c ON c.subject_id=u.id AND c.property_id=g.property_id AND c.command_type='RECORD_COLLECTION'
        WHERE u.id=${actor.id} AND u.status='ACTIVE' AND w.id=${principal.credentialId}
          AND w.revoked_at IS NULL AND w.expires_at>clock_timestamp() RETURNING id`.execute(trx);
      if (!written.rows.length) throw new DomainError("INSUFFICIENT_ACCESS", "当前会话或物业权限已变化", 403);
      return result;
    });
  });

  app.post(path + "/releases", {
    preValidation: validateConfirmation,
    schema: {tags: ["payments"], params, querystring: noQuery, body: releaseRequestBody,
      response: {200: Type.Object({status: Type.Literal("RELEASED"), receipt: postedReleaseSchema}),
        400: ErrorResponse, ...failures, 503: ErrorResponse}},
  }, async (request, reply) => {
    const principal = await requirePrincipal(db, request);
    const {propertyId, impact} = request.body as {propertyId: string; impact: Impact};
    const {orderId, billId, allocationId} = request.params as Target;
    reply.header("Cache-Control", "no-store");
    if (principal.credentialType === "TOKEN") {
      const ctx = await releaseTokenContext(db,request,principal,propertyId);
      const receipt = await postTokenRelease(socketPath,ctx,{orderId,billId,allocationId},impact);
      return {status:"RELEASED", receipt};
    }
    const actor = await staffSessionContext(db, principal, propertyId);
    const commands = principal.propertyCommandGrants.get(propertyId);
    if (actor.profile !== "ADMIN" || !commands?.has("RECORD_COLLECTION") || !commands.has("REVERSE_FACT"))
      throw new DomainError("INSUFFICIENT_ACCESS", "仅本物业有收款和冲销权限的管理员可授权释放", 403);
    requirePaymentAllocationEnabled();
    const sessionId = principal.credentialId;
    const secret = request.cookies[sessionCookieName]!;
    const proof = sha256(stableJson(["AUTHORIZE_LODGING_ALLOCATION_RELEASE", propertyId, orderId, billId,
      allocationId, actor.id, sessionId, impact]) + sha256(secret));
    let confirmationId: string;
    try {
      const {rows} = await sql<{id: string}>`SELECT public.qintopia_authorize_lodging_allocation_release(
        ${propertyId},${orderId},${billId},${allocationId},${actor.id},${sessionId},${proof},${JSON.stringify(impact)}::jsonb
      ) AS id`.execute(db);
      confirmationId = rows[0]!.id;
    } catch (error) {
      const code = (error as {code?: string}).code;
      if (code === "42501") throw new DomainError("INSUFFICIENT_ACCESS", "无法核实本次办理权限或原物业房费分配依据", 403);
      if (["P0001","P0002","P0003","23514","55P03","40001","40P01"].includes(code ?? ""))
        throw new DomainError("AGGREGATE_VERSION_CONFLICT", "流水依据或余额已变化，请刷新原单核对", 409);
      throw error;
    }
    const receipt = await forwardReconciliation(socketPath, "/release-allocation", {
      target: {property: propertyId, order: orderId, bill: billId, allocation: allocationId, subject: actor.id},
      sessionId, secret, impact, confirmationId,
    });
    return {status: "RELEASED", receipt};
  });
}
