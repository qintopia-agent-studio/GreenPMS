import { DomainError, type ReceiptDto } from "@qintopia/contracts";
import { stableHash } from "@qintopia/domain";
import type { Database } from "@qintopia/db";
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { FastifyInstance } from "fastify";
import { sql, type Kysely } from "kysely";
import {
  confirmCommandPreview,
  createCommandPreview,
  getReceipt,
} from "../../../packages/db/src/commands/service.ts";
import { reconciliationSocket } from "../../../packages/db/src/maintenance/reconciliation-web.ts";
import { getOrderViewSnapshot } from "../../../packages/db/src/orders.ts";
import { listPaymentAllocations } from "../../../packages/db/src/payment-allocation.ts";
import { readImpact } from "./allocation-release-impact.ts";
import { requirePrincipal } from "./auth.ts";
import { releaseTokenContext, postTokenRelease, type ReleaseTokenContext } from "./lodging-release-token.ts";
import { ErrorResponse, Id, postedReleaseSchema } from "./schemas.ts";

const amount = Type.Integer({ minimum: 1, maximum: 2147483647 });
const inputFields = {
  reference: Type.String({ minLength: 1, maxLength: 200 }),
  amountMinor: amount,
  targetOrderId: Id,
};
const inputSchema = Type.Object(inputFields, { additionalProperties: false });
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
const confirmSchema = Type.Object(
  { ...inputFields, confirmed: Type.Literal(true), expectedPlanHash: hash },
  { additionalProperties: false },
);
const releaseReceipt = postedReleaseSchema;
const shareSchema = Type.Object({
  allocationId: Id,
  orderId: Id,
  amountMinor: amount,
  receipt: Type.Union([releaseReceipt, Type.Null()]),
});
const collectionSchema = Type.Object({
  receiptId: Id,
  commandId: Id,
  commandType: Type.Literal("RECORD_COLLECTION"),
  executionStatus: Type.Literal("EXECUTED"),
  businessCommitted: Type.Literal(true),
  factId: Id,
});
const resultSchema = Type.Object({
  ...inputFields,
  propertyId: Id,
  billId: Id,
  planHash: hash,
  status: Type.Union(
    ["READY", "IN_PROGRESS", "COMPLETED", "NEEDS_REVIEW"].map((value) => Type.Literal(value)),
  ),
  shares: Type.Array(shareSchema),
  collectionReceipt: Type.Union([collectionSchema, Type.Null()]),
  orderDueMinor: Type.Integer(),
  availableMinor: Type.Integer({ minimum: 0 }),
});
type Input = Static<typeof inputSchema>;
type Share = {
  allocationId: string;
  orderId: string;
  amountMinor: number;
  reversalFactId: string;
  receipt: Static<typeof releaseReceipt> | null;
  claim: string | null;
};
type RequestRow = { id: string; subject: string; hash: string };
type Db = Kysely<Database>;

function conflict(message: string): never {
  throw new DomainError("AGGREGATE_VERSION_CONFLICT", message, 409);
}

// Count distinct subsets, saturating at two. Never guess between equal-valued shares.
export function uniqueReleaseShares<T extends { amountMinor: number }>(candidates: T[], total: number): T[] {
  if (candidates.length && candidates.reduce((sum, share) => sum + share.amountMinor, 0) === total)
    return candidates;
  type Path = { share: T; previous: Path | undefined };
  const sums = new Map<number, { count: number; path?: Path }>([[0, { count: 1 }]]);
  for (const share of candidates) {
    if (share.amountMinor > total) continue;
    for (const [old, state] of [...sums.entries()]) {
      const next = old + share.amountMinor;
      if (next > total) continue;
      const prior = sums.get(next);
      sums.set(next, {
        count: Math.min(2, (prior?.count ?? 0) + state.count),
        path: { share, previous: state.path },
      });
    }
    if (sums.get(total)?.count === 2 || sums.size > 20000)
      conflict("无法唯一确定所指份额，请按原分配编号核对");
  }
  const match = sums.get(total);
  if (!match || match.count !== 1) conflict("已全额冲销的房费份额无法唯一合计到指定金额");
  const selected: T[] = [];
  for (let path = match.path; path; path = path.previous) selected.push(path.share);
  return selected.reverse();
}

async function snapshot(db: Db, ctx: ReleaseTokenContext, input: Input) {
  const { propertyId, principal } = ctx;
  const { targetOrderId, reference, amountMinor } = input;
  return db
    .transaction()
    .setIsolationLevel("repeatable read")
    .execute(async (trx) => {
      const target = await trx
        .selectFrom("orders")
        .select("id")
        .where("property_id", "=", propertyId)
        .where("id", "=", targetOrderId)
        .executeTakeFirst();
      const bills = (
        await sql<{ id: string }>`SELECT id FROM external_payment_bills WHERE property_id=${propertyId}
      AND kind='COLLECTION' AND reference=${reference} LIMIT 2`.execute(trx)
      ).rows;
      if (!target || !bills.length)
        throw new DomainError("NOT_FOUND", "本物业未找到指定订单或完整流水号", 404);
      if (bills.length !== 1) conflict("本物业的完整流水号对应多笔到账记录");
      const billId = bills[0]!.id;
      const plan = (
        await sql<RequestRow>`SELECT id,subject_id AS subject,preview_hash AS hash
      FROM lodging_payment_match_requests WHERE property_id=${propertyId} AND bill_id=${billId}
        AND target_order_id=${targetOrderId} AND amount_minor=${amountMinor}`.execute(trx)
      ).rows[0];
      if (plan && plan.subject !== principal.subjectId)
        conflict("同一匹配已由其他账号发起，请按原办理账号查询");
      const order = await getOrderViewSnapshot(trx, targetOrderId, "WRITE", new Set(["RECORD_COLLECTION"]));
      const ledger = await listPaymentAllocations(trx, propertyId, {
        kind: "COLLECTION",
        status: "ALL",
        billId,
      });
      const bill = ledger.items[0];
      if (!bill) conflict("原流水不可核对");
      const rows = (
        await sql<Share>`SELECT a.id AS "allocationId", f.order_id AS "orderId", a.amount_minor AS "amountMinor",
      r.fact_id AS "reversalFactId", p.receipt, share.request_id::text AS claim
      FROM external_payment_allocations a JOIN collection_facts f ON f.fact_id=a.collection_fact_id
      JOIN orders o ON o.id=f.order_id AND o.property_id=${propertyId}
      JOIN collection_facts r ON r.reverses_fact_id=f.fact_id AND r.order_id=f.order_id AND r.fact_type='REVERSAL'
        AND r.amount_minor=a.amount_minor AND r.net_effect_minor=-a.amount_minor
      LEFT JOIN external_payment_allocation_releases l ON l.allocation_id=a.id
      LEFT JOIN standalone_allocation_release_postings p ON p.allocation_id=a.id
      LEFT JOIN lodging_payment_match_shares share ON share.allocation_id=a.id
      WHERE a.bill_id=${billId} AND (l.id IS NULL OR p.allocation_id IS NOT NULL)
      ORDER BY share.ordinal NULLS LAST,a.created_at,a.id`.execute(trx)
      ).rows;
      const selected = plan
        ? rows.filter((row) => row.claim === plan.id)
        : uniqueReleaseShares(
            rows.filter((row) => !row.claim),
            amountMinor,
          );
      if (!selected.length || selected.reduce((n, s) => n + s.amountMinor, 0) !== amountMinor)
        conflict("已记录的份额与流水不一致");
      const command =
        plan &&
        (await trx
          .selectFrom("command_executions")
          .select(["id", "state"])
          .where("subject_id", "=", principal.subjectId)
          .where("property_id", "=", propertyId)
          .where("command_type", "=", "RECORD_COLLECTION")
          .where("idempotency_key", "=", plan.id)
          .executeTakeFirst());
      const receipt =
        command &&
        (await trx
          .selectFrom("command_receipts")
          .select(["id", "execution_status", "business_committed"])
          .where("command_id", "=", command.id)
          .executeTakeFirst());
      const fact =
        command &&
        order.collectionFacts.find(
          (f) =>
            f.command_id === command.id &&
            f.fact_type === "COLLECTION" &&
            f.amount_minor === amountMinor &&
            f.transaction_reference === reference &&
            f.external_payment_bill_id === billId,
        );
      const collectionReceipt =
        command?.state === "APPLIED" &&
        receipt?.execution_status === "EXECUTED" &&
        receipt.business_committed &&
        fact
          ? {
              receiptId: receipt.id,
              commandId: command.id,
              commandType: "RECORD_COLLECTION" as const,
              executionStatus: "EXECUTED" as const,
              businessCommitted: true as const,
              factId: fact.fact_id,
            }
          : null;
      const due = order.amounts.collectionDifference.minorUnits;
      const matched =
        collectionReceipt &&
        bill.allocations.some(
          (a) =>
            !a.released &&
            a.orderId === targetOrderId &&
            a.factId === collectionReceipt.factId &&
            a.amountMinor === amountMinor,
        ) &&
        !order.collectionFacts.some((f) => f.reverses_fact_id === collectionReceipt.factId);
      const status = command
        ? matched && selected.every((s) => s.receipt)
          ? "COMPLETED"
          : "NEEDS_REVIEW"
        : plan
          ? "IN_PROGRESS"
          : "READY";
      const canCollect =
        order.allowedActions.some((action) => action.code === "RECORD_COLLECTION" && action.enabled) &&
        !order.order.member_contract_id &&
        order.order.stay_type !== "FREE" &&
        (!order.order.booking_channel_code || order.order.booking_channel_code === "WECOM") &&
        order.amounts.collectionDifference.currency === "CNY" &&
        due >= amountMinor;
      const canFund =
        ledger.enabled &&
        ["MATCHED", "PARTIALLY_MATCHED", "AVAILABLE"].includes(bill.status) &&
        !bill.relatedRefunds?.length &&
        bill.remainingMinor + selected.reduce((sum, s) => sum + (s.receipt ? 0 : s.amountMinor), 0) >=
          amountMinor;
      if (!plan && (!canCollect || !canFund)) conflict("请核对目标单的可收款状态、欠款及原流水的可用房费");
      const planHash =
        plan?.hash ??
        stableHash([
          principal.subjectId,
          principal.credentialId,
          propertyId,
          billId,
          targetOrderId,
          amountMinor,
          order.order.version,
          due,
          bill.remainingMinor,
          selected.map((s) => [
            s.allocationId,
            s.orderId,
            s.reversalFactId,
            s.amountMinor,
            s.receipt?.receiptId ?? null,
          ]),
        ]);
      return {
        plan,
        canCollect,
        canFund,
        orderVersion: order.order.version,
        result: {
          ...input,
          propertyId,
          billId,
          planHash,
          status,
          shares: selected.map(({ allocationId, orderId, amountMinor, receipt }) => ({
            allocationId,
            orderId,
            amountMinor,
            receipt,
          })),
          collectionReceipt,
          orderDueMinor: due,
          availableMinor: bill.remainingMinor,
        },
      };
    });
}

async function savePlan(db: Db, ctx: ReleaseTokenContext, view: Awaited<ReturnType<typeof snapshot>>) {
  const { billId, targetOrderId, amountMinor, planHash, shares } = view.result;
  try {
    await db.transaction().execute(async (trx) => {
      const created = (
        await sql<{ id: string }>`INSERT INTO lodging_payment_match_requests
        (property_id,bill_id,target_order_id,amount_minor,subject_id,token_id,preview_hash)
        VALUES (${ctx.propertyId},${billId},${targetOrderId},${amountMinor},${ctx.principal.subjectId},${ctx.principal.credentialId},${planHash})
        ON CONFLICT (property_id,bill_id,target_order_id,amount_minor) DO NOTHING RETURNING id`.execute(trx)
      ).rows[0];
      if (created)
        await sql`INSERT INTO lodging_payment_match_shares(allocation_id,request_id,ordinal)
        SELECT value,${created.id}::uuid,(position-1)::integer
        FROM jsonb_array_elements_text(${JSON.stringify(shares.map((s) => s.allocationId))}::jsonb) WITH ORDINALITY AS source(value,position)`.execute(
          trx,
        );
    });
  } catch (error) {
    if ((error as { code?: string }).code === "23505") conflict("有份额已被其他匹配选定，请刷新核对");
    throw error;
  }
}

async function execute(db: Db, ctx: ReleaseTokenContext, input: Input, expectedHash: string, socket: string) {
  let view = await snapshot(db, ctx, input);
  if (view.result.planHash !== expectedHash) conflict("流水或目标订单的预览已变化，请重新核对");
  if (!view.plan) {
    await savePlan(db, ctx, view);
    view = await snapshot(db, ctx, input);
    if (view.result.planHash !== expectedHash) conflict("已有另一份预览先行确认，请查现有办理结果");
  }
  if (view.result.status === "COMPLETED" || view.result.status === "NEEDS_REVIEW") return view.result;
  if (!view.canCollect || !view.canFund) conflict("流水或欠款已变化，请查现有回执及剩余份额");
  const { propertyId, principal } = ctx;
  const { billId } = view.result;
  for (const share of view.result.shares) {
    if (share.receipt) continue;
    const target = { orderId: share.orderId, billId, allocationId: share.allocationId };
    try {
      const impact = await db
        .transaction()
        .setIsolationLevel("repeatable read")
        .execute((trx) => readImpact(trx, propertyId, target));
      await postTokenRelease(socket, ctx, target, impact);
    } catch (error) {
      const current = await snapshot(db, ctx, input);
      if (!current.result.shares.find((s) => s.allocationId === share.allocationId)?.receipt) throw error;
    }
  }
  view = await snapshot(db, ctx, input);
  if (view.result.status !== "IN_PROGRESS") return view.result;
  if (
    !view.canCollect ||
    !view.canFund ||
    view.result.availableMinor < input.amountMinor ||
    view.result.shares.some((s) => !s.receipt)
  )
    conflict("请先核对已释放回执、当前欠款和可分配余额");
  const id = view.plan!.id;
  const note = "将已冲销后逐笔释放的住宿房费匹配到指定订单";
  let formal: ReceiptDto;
  try {
    const { preview } = await createCommandPreview(
      db,
      principal,
      {
        commandType: "RECORD_COLLECTION",
        input: {
          propertyId,
          orderId: input.targetOrderId,
          amountMinor: input.amountMinor,
          method: "WECOM",
          transactionReference: input.reference,
          externalPaymentBillId: billId,
          lodgingPaymentMatchId: id,
          note,
        },
      },
      {
        correlationId: id,
        idempotencyKey: stableHash([
          id,
          view.orderVersion,
          view.result.availableMinor,
          Math.floor(Date.now() / 60000),
        ]),
      },
    );
    formal = await confirmCommandPreview(
      db,
      principal,
      preview.previewId,
      {
        propertyId,
        commandType: "RECORD_COLLECTION",
        expectedEffectHash: preview.effectHash,
        confirmation: true,
        reason: { code: "RECORD_COLLECTION", note },
      },
      { correlationId: id, idempotencyKey: id },
    );
  } catch (error) {
    const current = await snapshot(db, ctx, input);
    if (
      current.result.collectionReceipt ||
      (error instanceof DomainError && error.code === "COMMAND_STATUS_UNKNOWN")
    )
      return current.result;
    throw error;
  }
  const recovered: ReceiptDto = await getReceipt(db, principal, formal.receiptId);
  if (
    recovered.commandType !== "RECORD_COLLECTION" ||
    recovered.executionStatus !== "EXECUTED" ||
    !recovered.businessCommitted
  )
    conflict("未取得正式收款回执，请查现有办理结果");
  return (await snapshot(db, ctx, input)).result;
}

export function registerLodgingPaymentMatch(app: FastifyInstance, db: Db, socket = reconciliationSocket) {
  for (const action of ["preview", "confirm", "status"] as const) {
    const body = action === "confirm" ? confirmSchema : inputSchema;
    app.post(
      "/api/v2/lodging-payment-matches/" + action,
      {
        schema: {
          tags: ["payments"],
          summary: {
            preview: "核对可释放房费及目标订单",
            confirm: "逐笔释放并匹配住宿房费",
            status: "回读房费释放、收款回执及当前余额",
          }[action],
          body,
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
        preValidation: async (req) => {
          if (!Value.Check(body, req.body) || Object.keys(req.query as object).length)
            throw new DomainError("VALIDATION_ERROR", "房费匹配参数无效", 400);
        },
      },
      async (request, reply) => {
        reply.header("Cache-Control", "no-store");
        const ctx = await releaseTokenContext(db, request, await requirePrincipal(db, request));
        const { reference, amountMinor, targetOrderId } = request.body as Input;
        const input = { reference, amountMinor, targetOrderId };
        if (action === "confirm")
          return execute(
            db,
            ctx,
            input,
            (request.body as Static<typeof confirmSchema>).expectedPlanHash,
            socket,
          );
        return (await snapshot(db, ctx, input)).result;
      },
    );
  }
}
