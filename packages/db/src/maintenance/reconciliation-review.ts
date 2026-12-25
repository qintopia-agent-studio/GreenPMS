import { sql, type Kysely, type Transaction } from "kysely";
import { newId, stableHash } from "@qintopia/domain";
import { DomainError } from "@qintopia/contracts";
import type { Database } from "../schema.ts";
import { readReconciliationSnapshot } from "./reconciliation-snapshot.ts";

type Db = Kysely<Database>;
export interface ReviewScope {
  property: string;
  order: string;
  bill: string;
}
export interface ReviewRequest {
  id: string;
  initiator: string;
  reviewer: string;
  snapshot: string;
  session: string;
}
const action = "REQUEST_ALLOCATION_RECONCILIATION";
const correlation = (s: ReviewScope) => "allocation-review-" + stableHash([s.property, s.order, s.bill]);

export async function lockReview(trx: Transaction<Database>, scope: ReviewScope) {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${correlation(scope)},0))`.execute(trx);
}
export async function latestReview(db: Db, s: ReviewScope) {
  return (
    await sql<ReviewRequest>`SELECT id,subject_id AS initiator,credential_id AS session,
    metadata->>'reviewer' AS reviewer, metadata->>'snapshot' AS snapshot FROM (
      SELECT * FROM audit_entries
      WHERE action=${action} AND decision='ALLOWED' AND correlation_id=${correlation(s)}
    AND target_refs=${JSON.stringify([s.property, s.order, s.bill])}::jsonb
      ORDER BY created_at DESC,id DESC LIMIT 1
    ) req
    WHERE EXISTS (SELECT FROM web_sessions w WHERE w.id=req.credential_id AND w.subject_id=req.subject_id
      AND w.created_at <= req.created_at AND w.expires_at > req.created_at
      AND (w.revoked_at IS NULL OR w.revoked_at > req.created_at))
    OR EXISTS (SELECT FROM api_tokens t JOIN token_command_ceilings c ON c.token_id=t.id
      JOIN token_command_ceilings r ON r.token_id=t.id
      WHERE t.id=req.credential_id AND t.subject_id=req.subject_id AND t.property_scope=${s.property}
      AND t.access_ceiling='WRITE' AND c.command_type='RECORD_COLLECTION' AND r.command_type='RECONCILE_ORIGINAL_BILL'
      AND t.created_at<=req.created_at AND t.expires_at>req.created_at AND (t.revoked_at IS NULL OR t.revoked_at>req.created_at))`.execute(db)
  ).rows[0];
}
export async function eligibleReviewers(db: Db, s: ReviewScope, initiator: string) {
  return (
    await sql<{ id: string; username: string }>`
    WITH history AS (
      SELECT v.id FROM external_payment_allocations a JOIN collection_facts f ON f.fact_id=a.collection_fact_id
      JOIN orders o ON o.id=f.order_id AND o.property_id=${s.property}
      JOIN external_payment_bills b ON b.id=a.bill_id AND b.property_id=o.property_id
      LEFT JOIN collection_facts r ON r.reverses_fact_id=f.fact_id AND r.order_id=o.id AND r.fact_type='REVERSAL'
      CROSS JOIN LATERAL (VALUES(f.command_id),(r.command_id)) v(id)
      WHERE b.id=${s.bill} AND o.id=${s.order}
    ), actors AS (
      SELECT h.id,c.subject_id, EXISTS(SELECT FROM audit_entries ae WHERE ae.command_id=c.id AND ae.subject_id=c.subject_id
        AND ae.credential_id=c.credential_id AND ae.decision='ALLOWED') AS audited
      FROM history h LEFT JOIN command_executions c ON c.id=h.id AND c.property_id=${s.property} AND c.state='APPLIED'
        AND EXISTS(SELECT FROM command_receipts rc WHERE rc.command_id=c.id AND rc.business_committed)
    )
    SELECT u.id,u.username FROM subjects u JOIN subject_property_grants g ON g.subject_id=u.id AND g.property_id=${s.property}
    JOIN staff_profile_assignments p ON p.subject_id=u.id AND p.property_id=g.property_id AND p.profile IN ('ADMIN','STAFF')
    JOIN subject_command_grants c ON c.subject_id=u.id AND c.property_id=g.property_id AND c.command_type='RECORD_COLLECTION'
    WHERE u.status='ACTIVE' AND g.access_level='WRITE' AND u.id<>${initiator}
      AND EXISTS(SELECT FROM actors) AND NOT EXISTS(SELECT FROM actors WHERE NOT audited OR subject_id=u.id OR subject_id IS NULL)
    ORDER BY u.username`.execute(db)
  ).rows;
}
export async function createReview(
  trx: Transaction<Database>,
  s: ReviewScope,
  initiator: string,
  session: string,
  reviewer: string,
) {
  await lockReview(trx, s);
  const snapshot = stableHash(await readReconciliationSnapshot(trx, s.property, s.order, s.bill));
  if (!(await eligibleReviewers(trx, s, initiator)).some((a) => a.id === reviewer))
    throw new DomainError("INSUFFICIENT_ACCESS", "所选复核人无本物业收款权限、参与过原操作或历史证据不全", 403);
  const current = await latestReview(trx, s);
  if (current?.reviewer === reviewer && current.initiator === initiator && current.snapshot === snapshot)
    return current.id;
  const id = newId("audit");
  await trx
    .insertInto("audit_entries")
    .values({
      id,
      subject_id: initiator,
      credential_id: session,
      action,
      decision: "ALLOWED",
      command_id: null,
      correlation_id: correlation(s),
      reason: { code: "REQUEST_RECONCILIATION", note: "申请原企微流水核销回原单" },
      target_refs: JSON.stringify([s.property, s.order, s.bill]),
      metadata: { reviewer, snapshot },
      created_at: sql`clock_timestamp()`,
    })
    .execute();
  return id;
}
