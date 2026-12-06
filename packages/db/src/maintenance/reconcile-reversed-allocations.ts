import { allocationCorrectionPolicy, hasProspectiveReversals } from "./prospective-reconciliation.ts";
import { latestReview, lockReview } from "./reconciliation-review.ts";
import assert from "node:assert/strict";
import { sql, type Transaction } from "kysely";
import { newId, stableHash } from "@qintopia/domain";
import { createDatabase } from "../database.ts";
import type { Database } from "../schema.ts";
import { lockCommandResources, applyCommand } from "../commands/apply.ts";
import { buildCommandEffect } from "../commands/effects.ts";
import { bindExternalPayments, type ExternalPaymentBasis } from "../external-payments.ts";
import { assertNoUnassignedRefund, requirePaymentAllocationEnabled } from "../payment-allocation.ts";
import { validatePlan, type ReconciliationPlan } from "./reversed-allocation-plan.ts";

type MaintenanceMode = "preview" | "execute" | "verify";

type Tx = Transaction<Database>;
export async function reconcileReversedAllocations(
  plan: ReconciliationPlan,
  approvedDigest: string,
  mode: MaintenanceMode,
  web?: { subject: string; sessionId: string; sessionHash: string; expires?: number; expectedBaseline?: string },
) {
  assert(["preview", "execute", "verify"].includes(mode), "无效执行模式");
  validatePlan(plan, approvedDigest);
  const singleAdmin = plan.singleAdmin === true;
  assert(!singleAdmin || (web && !plan.review), "管理员单人纠错必须使用 PMS 会话");
  const operationId = plan.operation,
    planSha256 = stableHash(plan),
    credentialId = web ? web.sessionId : `postgres-login:${plan.login}`;
  const approvalEvidence = singleAdmin
    ? {
        approval: allocationCorrectionPolicy,
        before: { netMinor: plan.contractMinor - plan.billMinor, dueMinor: plan.billMinor },
        after: { netMinor: plan.contractMinor, dueMinor: 0 },
      }
    : {};
  const reason = { code: "SINGLE_BILL_REPAIR", note: plan.basis };
  const input = {
    propertyId: plan.property,
    orderId: plan.order,
    method: "WECOM",
    amountMinor: plan.billMinor,
    externalPaymentBillId: plan.bill,
    transactionReference: plan.reference,
    note: plan.basis,
  };
  const releaseId = (i: number) => `${operationId}:release:${i + 1}`;
  async function requireMaintenanceIdentity(trx: Tx, lock: boolean) {
    if (web && !singleAdmin) {
      assert(plan.review && plan.review.initiator !== plan.subject, "缺少独立复核申请");
      if (lock) await lockReview(trx, plan);
      const current = await latestReview(trx, plan);
      assert(
        current?.id === plan.review.id &&
          current.reviewer === plan.subject &&
          current.initiator === plan.review.initiator &&
          current.session === plan.review.session,
        "待复核申请已变更",
      );
      const issuer =
        await sql`SELECT 1 FROM subjects u JOIN subject_property_grants g ON g.subject_id=u.id AND g.property_id=${plan.property}
        JOIN staff_profile_assignments p ON p.subject_id=u.id AND p.property_id=g.property_id
        JOIN subject_command_grants c ON c.subject_id=u.id AND c.property_id=g.property_id AND c.command_type='RECORD_COLLECTION'
        WHERE u.id=${current.initiator} AND u.status='ACTIVE' AND g.access_level='WRITE' AND p.profile='ADMIN'
        ${lock ? sql`FOR SHARE OF u,g,p,c` : sql``}`.execute(trx);
      assert.equal(issuer.rows.length, 1, "发起人权限已撤销");
    }
    const result = await sql`SELECT 1 FROM pg_database d JOIN subjects s ON s.id=${plan.subject}
      JOIN subject_property_grants g ON g.subject_id=s.id AND g.property_id=${plan.property}
      JOIN staff_profile_assignments profile ON profile.subject_id=s.id AND profile.property_id=g.property_id AND ${web && !singleAdmin ? sql`profile.profile IN ('STAFF','ADMIN')` : sql`profile.profile='ADMIN'`}
      JOIN subject_command_grants c ON c.subject_id=s.id AND c.property_id=g.property_id AND c.command_type='RECORD_COLLECTION'
      WHERE d.datname=current_database() AND d.datname=${plan.database} AND session_user=current_user
        AND current_user=pg_get_userbyid(d.datdba) AND current_user=${plan.login} ${web ? sql`` : sql`AND s.username=current_user`}
        AND current_user NOT IN ('postgres','qintopia_runtime','qintopia_payment_worker','qintopia_allocation_delivery_worker')
        AND NOT pg_has_role(session_user,'qintopia_runtime','MEMBER')
        AND s.status='ACTIVE' AND g.access_level='WRITE' ${lock ? sql`FOR SHARE OF s,g,c,profile` : sql``}`.execute(
      trx,
    );
    if (web) {
      assert.equal(web.subject, plan.subject, "当前账号与授权办理账号不符");
      const session = await sql`SELECT id FROM web_sessions WHERE id=${web.sessionId} AND subject_id=${plan.subject}
        AND secret_hash=${web.sessionHash} AND revoked_at IS NULL AND expires_at>clock_timestamp()
        ${lock ? sql`FOR SHARE` : sql``}`.execute(trx);
      assert.equal(session.rows.length, 1, "办理会话已失效");
    }
    assert(result.rows.length === 1, "无匹配的具名维护登录、数据库所有者或物业登记权限");
  }
  async function readAndValidateLedger(trx: Tx, committed: boolean) {
    const orders =
      await sql`SELECT 1 FROM orders o JOIN pricing_revisions r ON r.id=o.current_revision_id AND r.order_id=o.id
      WHERE o.id=${plan.order} AND o.property_id=${plan.property} AND o.version=${plan.version}
        AND r.currency='CNY' AND r.current_contract_amount_minor=${plan.contractMinor}`.execute(trx);
    assert.equal(orders.rows.length, 1, "订单、版本或应收漂移");
    const bills = await sql`SELECT 1 FROM external_payment_bills b JOIN external_payment_sources s ON s.id=b.source_id
      WHERE b.id=${plan.bill} AND b.property_id=${plan.property} AND b.reference=${plan.reference} AND b.kind='COLLECTION'
        AND b.state='SUCCESS' AND NOT b.needs_review AND b.amount_minor=${plan.billMinor} AND s.enabled AND b.occurred_at>=s.matching_since
        AND NOT EXISTS(SELECT FROM external_payment_bills d WHERE d.property_id=b.property_id AND d.reference=b.reference AND d.kind=b.kind AND d.id<>b.id)
        AND NOT EXISTS(SELECT FROM external_payment_bills r WHERE r.property_id=b.property_id AND r.source_id=b.source_id AND r.merchant_id=b.merchant_id
          AND r.kind='REFUND' AND (r.transaction_id=b.reference OR r.original_trade_no=b.original_trade_no))
        AND NOT EXISTS(SELECT FROM retained_funds WHERE bill_id=b.id OR source_order_id=${plan.order})
        AND NOT EXISTS(SELECT FROM collection_facts f JOIN orders o ON o.id=f.order_id WHERE o.property_id=b.property_id
          AND (f.external_payment_bill_id=b.id OR f.transaction_reference=b.reference) AND (f.order_id<>${plan.order}
            OR NOT EXISTS(SELECT FROM external_payment_allocations a WHERE a.bill_id=b.id AND a.collection_fact_id=f.fact_id)))
        AND NOT EXISTS(SELECT FROM external_payment_matches WHERE bill_id=b.id)
        AND NOT EXISTS(SELECT FROM membership_payment_facts WHERE transaction_reference=b.reference OR source_collection_fact_id IN (SELECT collection_fact_id FROM external_payment_allocations WHERE bill_id=b.id))
        AND NOT EXISTS(SELECT FROM stay_collection_membership_transfers WHERE source_collection_fact_id IN (SELECT collection_fact_id FROM external_payment_allocations WHERE bill_id=b.id))
        AND NOT EXISTS(SELECT FROM collection_facts WHERE references_fact_id IN (SELECT collection_fact_id FROM external_payment_allocations WHERE bill_id=b.id))`.execute(
      trx,
    );
    assert.equal(bills.rows.length, 1, "流水非唯一、状态异常或存在退款/占用/会员转入");
    await assertNoUnassignedRefund(trx, plan.property, plan.bill);
    const old = await sql<{
      fact: string;
      allocation: string;
      reversal: string;
      reversal_command: string;
      amount: number;
      release: string | null;
      source_command: string;
    }>`
      SELECT f.fact_id fact,a.id allocation,r.fact_id reversal,r.command_id reversal_command,f.amount_minor amount,x.id release,f.command_id source_command
      FROM external_payment_allocations a JOIN collection_facts f ON f.fact_id=a.collection_fact_id
      JOIN collection_facts r ON r.reverses_fact_id=f.fact_id AND r.fact_type='REVERSAL' AND r.net_effect_minor=-f.amount_minor AND r.amount_minor=f.amount_minor
      LEFT JOIN external_payment_allocation_releases x ON x.allocation_id=a.id AND x.reversal_fact_id=r.fact_id AND x.command_id=r.command_id
      WHERE a.bill_id=${plan.bill} AND a.amount_minor=f.amount_minor AND f.order_id=${plan.order} AND r.order_id=f.order_id
        AND f.fact_type='COLLECTION' AND f.net_effect_minor=f.amount_minor AND f.transaction_reference=${plan.reference}
        AND f.method='WECOM' AND f.currency='CNY' AND r.currency='CNY' ORDER BY a.id`.execute(trx);
    assert.equal(old.rows.length, plan.shares.length, "原份额/冲销不唯一");
    const rowsByAllocation = new Map(old.rows.map((row) => [row.allocation, row]));
    plan.shares.forEach((s, i) => {
      const r = rowsByAllocation.get(s.allocation);
      assert(r, "原分配已变化");
      assert.deepEqual(
        [r.fact, r.allocation, r.reversal, r.reversal_command, r.amount, r.release],
        [s.fact, s.allocation, s.reversal, s.reversalCommand, s.amount, committed ? releaseId(i) : null],
        "固定原事实或释放状态漂移",
      );
    });
    const facts = await trx
      .selectFrom("collection_facts")
      .selectAll()
      .where("order_id", "=", plan.order)
      .orderBy("fact_id")
      .execute();
    const originalFacts = facts.filter((f) => f.command_id !== operationId);
    const other = originalFacts.filter(
      (f) => !plan.shares.some((s) => s.fact === f.fact_id || s.reversal === f.fact_id),
    );
    const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
    assert.deepEqual(
      other
        .map((f) => ({
          id: f.fact_id,
          type: f.fact_type,
          amount: f.amount_minor,
          net: f.net_effect_minor,
          currency: f.currency,
        }))
        .sort(byId),
      [...plan.otherFacts].sort(byId),
      "其他款项已变化",
    );
    const net = facts.reduce((n, f) => n + f.net_effect_minor, 0);
    assert.equal(net, committed ? plan.contractMinor : plan.contractMinor - plan.billMinor, "订单净实收漂移");
    const allocations = (
      await sql<{
        id: string;
        fact: string;
        order_id: string;
        amount_minor: number;
        command_id: string;
        released: boolean;
      }>`SELECT a.id,a.collection_fact_id fact,f.order_id,a.amount_minor,a.command_id,
      EXISTS(SELECT FROM external_payment_allocation_releases x WHERE x.allocation_id=a.id) released FROM external_payment_allocations a
      JOIN collection_facts f ON f.fact_id=a.collection_fact_id WHERE a.bill_id=${plan.bill}`.execute(trx)
    ).rows;
    const active = allocations.filter((a) => !a.released);
    assert(
      allocations.length === plan.shares.length + (committed ? 1 : 0) &&
        active.length === (committed ? 1 : plan.shares.length) &&
        active.every((a) => a.order_id === plan.order) &&
        active.reduce((n, a) => n + a.amount_minor, 0) === plan.billMinor,
      "流水有效归属或可用余额异常",
    );
    const ids = old.rows.flatMap((r) => [r.source_command, r.reversal_command]);
    const history = (
      await sql<{
        id: string;
        subject_id: string;
      }>`SELECT c.id,c.subject_id,c.credential_id,c.command_type,a.id audit,a.reason,a.metadata,r.id receipt FROM command_executions c
      JOIN audit_entries a ON a.command_id=c.id AND a.subject_id=c.subject_id AND a.credential_id=c.credential_id AND a.decision='ALLOWED'
      JOIN command_receipts r ON r.command_id=c.id AND r.business_committed WHERE c.id=ANY(${ids}::text[]) AND c.property_id=${plan.property}
        AND c.state='APPLIED' ORDER BY c.id,a.id`.execute(trx)
    ).rows;
    if (singleAdmin) assert(await hasProspectiveReversals(trx, plan), "原登记或冲销适用独立复核");
    assert(
      ids.every((id) => history.some((r) => r.id === id)) &&
        (singleAdmin || history.every((r) => r.subject_id !== plan.subject)),
      "原授权或冲销审计不可区分",
    );
    // 指纹不含新增记录；提交后用同一算法独立核查历史事实、其他款项及原授权。
    const baseline = stableHash(JSON.parse(JSON.stringify({ originalFacts, history })));
    const base = {
      operation: operationId,
      planSha256: planSha256,
      netMinor: net,
      dueMinor: plan.contractMinor - net,
      availableMinor: 0,
      baseline,
    };
    if (!committed) return { ...base, status: "ready" as const };
    const a = active[0]!,
      f = facts.find((f) => f.fact_id === a.fact);
    assert(
      a.command_id === operationId &&
        f?.command_id === operationId &&
        f.fact_type === "COLLECTION" &&
        f.net_effect_minor === plan.billMinor &&
        f.method === "WECOM" &&
        f.transaction_reference === plan.reference &&
        f.external_payment_bill_id === plan.bill,
      "新登记来源不匹配",
    );
    const links = plan.shares.map((s, i) => ({ ...s, release: releaseId(i) }));
    const evidence = {
      ...approvalEvidence,
      ...(plan.review ? { review: plan.review } : {}),
      planSha256: planSha256,
      login: plan.login,
      database: plan.database,
      recoveryEvidence: plan.recoveryEvidence,
      baseline,
      links,
      fact: a.fact,
      allocation: a.id,
    };
    const audit = (
      await sql<{
        at: Date;
      }>`SELECT a.created_at at FROM command_executions c JOIN command_receipts r ON r.command_id=c.id JOIN audit_entries a ON a.command_id=c.id
      WHERE c.id=${operationId} AND c.command_type='RECORD_COLLECTION' AND c.state='APPLIED' AND c.property_id=${plan.property} AND c.correlation_id=c.id AND c.idempotency_key=c.id
      AND c.subject_id=${plan.subject} AND c.credential_id=${credentialId} AND c.request_hash=${stableHash(input)} AND r.execution_status='EXECUTED' AND r.business_committed
      AND r.fact_refs=${JSON.stringify([a.fact])}::jsonb AND r.resource_refs=${JSON.stringify([plan.order])}::jsonb AND r.result->>'factId'=${a.fact}
      AND a.subject_id=c.subject_id AND a.credential_id=c.credential_id AND a.correlation_id=c.id AND a.action='SINGLE_BILL_REPAIR' AND a.decision='ALLOWED'
      AND a.reason=${JSON.stringify(reason)}::jsonb AND (a.metadata - 'webSessionId')=${JSON.stringify(evidence)}::jsonb`.execute(
        trx,
      )
    ).rows;
    assert.equal(audit.length, 1, "本次独立授权、回执或历史指纹不匹配");
    const events = (
      await sql<{
        event_type: string;
      }>`SELECT source_key,event_type FROM payment_allocation_events WHERE property_id=${plan.property} AND bill_id=${plan.bill}
      AND source_key=ANY(${[...links.map((s) => `external_payment_allocation_releases:${s.release}:ALLOCATION_RELEASED`), `external_payment_allocations:${a.id}:ALLOCATED`]}::text[])`.execute(
        trx,
      )
    ).rows;
    assert.deepEqual(
      events.map((e) => e.event_type).sort(),
      ["ALLOCATED", ...plan.shares.map(() => "ALLOCATION_RELEASED")],
      "缺失释放/分配事件",
    );
    return {
      ...base,
      status: "verified" as const,
      subject: plan.subject,
      login: plan.login,
      at: audit[0]!.at,
      links,
      fact: a.fact,
      allocation: a.id,
    };
  }
  async function operationExists(trx: Tx) {
    return (
      (
        await sql`SELECT id FROM command_executions WHERE id=${operationId} OR idempotency_key=${operationId} OR correlation_id=${operationId}
      UNION SELECT command_id FROM audit_entries WHERE correlation_id=${operationId}`.execute(trx)
      ).rows.length > 0
    );
  }
  async function runTransaction(mode: "preview" | "execute" | "verify") {
    requirePaymentAllocationEnabled();
    const url = process.env.SINGLE_BILL_MAINTENANCE_URL;
    assert(url, "必须显式提供专项维护连接，不回退到运行账号");
    const db = createDatabase(url);
    try {
      return await db
        .transaction()
        .setIsolationLevel(mode === "execute" ? "read committed" : "repeatable read")
        .execute(async (trx) => {
          if (mode !== "execute") await sql`SET TRANSACTION READ ONLY`.execute(trx);
          await sql`SET LOCAL search_path=pg_catalog,public,pg_temp`.execute(trx);
          await sql`SET LOCAL lock_timeout='2s'`.execute(trx);
          await sql`SET LOCAL statement_timeout='45s'`.execute(trx);
          await requireMaintenanceIdentity(trx, mode === "execute");
          if (mode === "verify") {
            assert(await operationExists(trx), "未发现固定操作，不推断已提交");
            return readAndValidateLedger(trx, true);
          }
          if (mode === "execute") {
            await lockCommandResources(trx, "RECORD_COLLECTION", input);
            // 同号新流水/退款可能由同步进程直接 INSERT；仅锁已有流水行不能防止幻读。
            await sql`LOCK TABLE external_payment_bills IN SHARE MODE`.execute(trx);
            await sql`SELECT b.id FROM external_payment_bills b JOIN external_payment_sources s ON s.id=b.source_id WHERE b.id=${plan.bill} FOR UPDATE OF b FOR SHARE OF s`.execute(
              trx,
            );
          }
          if (await operationExists(trx)) return readAndValidateLedger(trx, true);
          const before = await readAndValidateLedger(trx, false);
          if (mode === "preview") return before;
          if (web) {
            assert(web.expires && web.expires > Date.now(), "预览已过期");
            assert.equal(web.expectedBaseline, before.baseline, "预览依据已变化，请重新预览");
          }
          for (const [i, s] of plan.shares.entries()) {
            // 旧命令仅作外键来源；本次维护授权写在以下独立审计中，失败则同时回滚。
            await sql`INSERT INTO external_payment_allocation_releases(id,allocation_id,reversal_fact_id,command_id)
            VALUES(${releaseId(i)},${s.allocation},${s.reversal},${s.reversalCommand})`.execute(trx);
          }
          const built = await buildCommandEffect(trx, "RECORD_COLLECTION", input, true);
          await trx
            .insertInto("command_executions")
            .values({
              id: operationId,
              command_type: "RECORD_COLLECTION",
              subject_id: plan.subject,
              credential_id: credentialId,
              property_id: plan.property,
              idempotency_key: operationId,
              request_hash: stableHash(input),
              correlation_id: operationId,
              state: "EXECUTING",
              completed_at: null,
            })
            .execute();
          const applied = await applyCommand(trx, {
            commandId: operationId,
            commandType: "RECORD_COLLECTION",
            input,
            effect: built.effect,
            reason,
          });
          await bindExternalPayments(trx, operationId, built.basisVersions.externalPayments as ExternalPaymentBasis[]);
          await trx
            .updateTable("command_executions")
            .set({ state: "APPLIED", completed_at: new Date() })
            .where("id", "=", operationId)
            .execute();
          await trx
            .insertInto("command_receipts")
            .values({
              id: newId("receipt"),
              command_id: operationId,
              execution_status: "EXECUTED",
              business_committed: true,
              result: applied.persistedResult,
              error: null,
              resource_refs: JSON.stringify(applied.resourceRefs),
              fact_refs: JSON.stringify(applied.factRefs),
              committed_at: new Date(),
            })
            .execute();
          const fact = applied.factRefs[0];
          assert(fact && applied.factRefs.length === 1, "原单新登记不唯一");
          const allocation = (
            await sql<{
              id: string;
            }>`SELECT id FROM external_payment_allocations WHERE command_id=${operationId} AND collection_fact_id=${fact}`.execute(
              trx,
            )
          ).rows[0]?.id;
          assert(allocation, "缺少等额的新流水分配");
          await trx
            .insertInto("audit_entries")
            .values({
              id: newId("audit"),
              subject_id: plan.subject,
              credential_id: credentialId,
              action: "SINGLE_BILL_REPAIR",
              decision: "ALLOWED",
              command_id: operationId,
              correlation_id: operationId,
              reason,
              target_refs: JSON.stringify([plan.order, plan.bill]),
              metadata: {
                ...approvalEvidence,
                ...(plan.review ? { review: plan.review } : {}),
                planSha256: planSha256,
                login: plan.login,
                database: plan.database,
                recoveryEvidence: plan.recoveryEvidence,
                ...(web ? { webSessionId: web.sessionId } : {}),
                baseline: before.baseline,
                links: plan.shares.map((s, i) => ({
                  ...s,
                  release: releaseId(i),
                })),
                fact,
                allocation,
              },
            })
            .execute();
          await sql`SET CONSTRAINTS ALL IMMEDIATE`.execute(trx);
          return readAndValidateLedger(trx, true);
        });
    } finally {
      await db.destroy();
    }
  }

  if (mode !== "execute") return runTransaction(mode);
  const before = await runTransaction("preview");
  if (before.status !== "verified") await runTransaction("execute");
  return runTransaction("verify");
}
