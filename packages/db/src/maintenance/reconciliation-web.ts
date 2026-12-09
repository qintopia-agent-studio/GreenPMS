import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { sha256, stableJson } from "@qintopia/domain";
import { sql } from "kysely";
import { createDatabase } from "../database.ts";
import { requirePaymentAllocationEnabled } from "../payment-allocation.ts";
import { readRecoveryEvidence } from "./reconciliation-recovery.ts";

export const reconciliationSocket = "/run/greenpms-reconciliation/pms.sock";
const role = "qintopia_reconciliation_service";
const routine = "public.qintopia_reconcile_original_bill(text,text,text,text,text,text,text,jsonb,text)";
const releaseRoutine = "public.qintopia_release_reversed_lodging_allocation(text,text,text,text,text,text,text,jsonb,text,text)";
const tokenReleaseRoutine = "public.qintopia_release_lodging_allocation_with_token(text,text,text,text,text,text,text,jsonb,text)";
const authorizeRoutine = "public.qintopia_authorize_lodging_allocation_release(text,text,text,text,text,text,text,jsonb)";

// Reject drift even if the credential can still call the posting function.
export async function requireReconciliationConnection() {
  const url = process.env.SINGLE_BILL_MAINTENANCE_URL;
  assert(url, "缺少核销专用连接");
  const db = createDatabase(url, {max: 1, connectionTimeoutMillis: 5000});
  try {
    const check = await sql<{database: string}>`
      SELECT current_database() AS database FROM pg_catalog.pg_roles r
      WHERE r.rolname=session_user AND current_user=session_user AND r.rolname=${role}
        AND NOT(r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls)
        AND NOT EXISTS(SELECT FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid)
        AND NOT EXISTS(SELECT FROM pg_catalog.pg_database d WHERE d.datdba=r.oid)
        AND NOT has_database_privilege(r.oid,current_database(),'CREATE,TEMPORARY')
        AND NOT has_schema_privilege(r.oid,'public','CREATE')
        AND NOT EXISTS(SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f')
          AND (has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES') OR has_table_privilege(r.oid,c.oid,'DELETE,TRUNCATE,TRIGGER')))
        AND has_function_privilege(r.oid,to_regprocedure(${routine}),'EXECUTE')
        AND has_function_privilege(r.oid,to_regprocedure(${releaseRoutine}),'EXECUTE')
        AND has_function_privilege(r.oid,to_regprocedure(${tokenReleaseRoutine}),'EXECUTE')
        AND NOT has_function_privilege('qintopia_runtime',to_regprocedure(${tokenReleaseRoutine}),'EXECUTE')
        AND has_function_privilege('qintopia_runtime',to_regprocedure(${authorizeRoutine}),'EXECUTE')
        AND NOT has_function_privilege('qintopia_runtime',to_regprocedure(${releaseRoutine}),'EXECUTE')
        AND NOT has_schema_privilege(r.oid,to_regnamespace('pms_release_permissions'),'USAGE,CREATE')
        AND NOT has_schema_privilege('qintopia_runtime',to_regnamespace('pms_release_permissions'),'USAGE,CREATE')
        AND NOT EXISTS(SELECT FROM pg_class private_rel JOIN pg_namespace n ON n.oid=private_rel.relnamespace
          CROSS JOIN (VALUES (r.oid),('qintopia_runtime'::regrole::oid)) AS client(role_id)
          WHERE n.nspname='pms_release_permissions' AND private_rel.relkind IN ('r','p','v','m','f')
            AND (has_any_column_privilege(client.role_id,private_rel.oid,'SELECT,INSERT,UPDATE,REFERENCES')
              OR has_table_privilege(client.role_id,private_rel.oid,'DELETE,TRUNCATE,TRIGGER')))
        AND NOT EXISTS(SELECT FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname='public' AND p.prosecdef AND p.oid NOT IN (to_regprocedure(${routine}),to_regprocedure(${releaseRoutine}),to_regprocedure(${tokenReleaseRoutine}))
          AND has_function_privilege(r.oid,p.oid,'EXECUTE'))`.execute(db);
    assert(check.rows[0], "核销服务账号权限与配置不符");
    return {db, database: check.rows[0].database};
  } catch (error) {
    await db.destroy();
    throw error;
  }
}

export function createReconciliationService(recovery = readRecoveryEvidence) {
  async function serve(req: IncomingMessage, res: ServerResponse) {
    const send = (code: number, result: unknown) => {
      res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(result));
    };
    if (req.method === "GET" && req.url === "/ready") {
      requirePaymentAllocationEnabled();
      const {db, database} = await requireReconciliationConnection();
      try {
        await recovery(database);
        return send(200, {ready: true, tokenLodgingRelease: true});
      } finally {
        await db.destroy();
      }
    }
    const tokenRelease = req.url === "/release-token-allocation";
    const release = tokenRelease || req.url === "/release-allocation";
    if (req.method !== "POST" || (!release && req.url !== "/action")) return send(404, {});
    let body = "";
    for await (const chunk of req) {
      body += chunk.toString();
      if (Buffer.byteLength(body) > 8192) return send(413, {});
    }
    const { target, mode, sessionId, tokenId, secret, ticket, impact, confirmationId } = JSON.parse(body);
    const credentialId = tokenRelease ? tokenId : sessionId;
    if (!target || ![target.property,target.order,target.bill,target.subject,credentialId,secret,...(release ? [target.allocation] : []),...(release && !tokenRelease ? [confirmationId] : [])].every(
      value => typeof value === "string" && value.length > 0 && value.length <= 300)
      || (release ? !impact || typeof impact !== "object" || Array.isArray(impact) : !["preview","execute"].includes(mode))) return send(400, {});
    requirePaymentAllocationEnabled();
    const {db,database} = await requireReconciliationConnection();
    try {
      const evidence = await recovery(database);
      // Bind the verifier to this target and preview. The browser cookie itself
      // never becomes a database query parameter.
      const intent = release ? ["RELEASE_REVERSED_LODGING_ALLOCATION", target.property, target.order, target.bill,
        target.allocation, target.subject, sessionId, impact, confirmationId] : [target.property, target.order, target.bill,
        target.subject, sessionId, mode, ticket?.mac ?? null];
      const sessionProof = tokenRelease ? sha256(secret) : sha256(stableJson(intent) + sha256(secret));
      const result = await db.transaction().execute(async trx => {
        await sql`SET LOCAL lock_timeout='2s'`.execute(trx);
        await sql`SET LOCAL statement_timeout='45s'`.execute(trx);
        if (tokenRelease) return (await sql<{result: unknown}>`SELECT public.qintopia_release_lodging_allocation_with_token(
          ${target.property},${target.order},${target.bill},${target.allocation},${target.subject},${tokenId},${sessionProof},
          ${JSON.stringify(impact)}::jsonb,${evidence}) AS result`.execute(trx)).rows[0]!.result;
        if (release) return (await sql<{result: unknown}>`SELECT public.qintopia_release_reversed_lodging_allocation(
          ${target.property},${target.order},${target.bill},${target.allocation},${target.subject},${sessionId},${sessionProof},
          ${JSON.stringify(impact)}::jsonb,${evidence},${confirmationId}) AS result`.execute(trx)).rows[0]!.result;
        return (await sql<{result: unknown}>`SELECT public.qintopia_reconcile_original_bill(
          ${target.property},${target.order},${target.bill},${target.subject},${sessionId},${sessionProof},
          ${mode},${JSON.stringify(ticket ?? null)}::jsonb,${evidence}) AS result`.execute(trx)).rows[0]!.result;
      });
      send(200,result);
    } finally {
      await db.destroy();
    }
  }
  return createServer((req,res) => {
    void serve(req,res).catch((err: NodeJS.ErrnoException) => {
      const unavailable = err.code === "ENOENT" || /恢复核验|核销专用连接|服务账号权限/.test(err.message);
      const denied = err.code === "42501";
      res.writeHead(unavailable ? 503 : denied ? 403 : 409, {"content-type":"application/json","cache-control":"no-store"});
      res.end(JSON.stringify({message: unavailable ? "维护连接或备份恢复核验尚未配置" :
        denied ? (req.url === "/release-allocation" || req.url === "/release-token-allocation" ? "当前身份、物业权限或本笔分配的释放授权未通过核验" :
          "当前办理会话、物业权限或复核资格未通过核验") : "流水依据或执行状态已变化，请核对原单和回执"}));
    });
  });
}
