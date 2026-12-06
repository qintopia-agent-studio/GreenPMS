import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { sha256 } from "@qintopia/domain";
import { sql } from "kysely";
import { createDatabase } from "../database.ts";
import { requirePaymentAllocationEnabled } from "../payment-allocation.ts";
import { readRecoveryEvidence } from "./reconciliation-recovery.ts";

export const reconciliationSocket = "/run/greenpms-reconciliation/pms.sock";
const role = "qintopia_reconciliation_service";
const routine = "public.qintopia_reconcile_original_bill(text,text,text,text,text,text,text,jsonb,text)";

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
        AND has_function_privilege(r.oid,${routine},'EXECUTE')
        AND NOT EXISTS(SELECT FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname='public' AND p.prosecdef AND p.oid<>to_regprocedure(${routine})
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
        return send(200, {ready: true});
      } finally {
        await db.destroy();
      }
    }
    if (req.method !== "POST" || req.url !== "/action") return send(404, {});
    let body = "";
    for await (const chunk of req) {
      body += chunk.toString();
      if (Buffer.byteLength(body) > 8192) return send(413, {});
    }
    const { target, mode, sessionId, secret, ticket } = JSON.parse(body);
    if (!target || ![target.property,target.order,target.bill,target.subject,sessionId,secret].every(
      value => typeof value === "string" && value.length > 0 && value.length <= 300)
      || !["preview","execute"].includes(mode)) return send(400, {});
    requirePaymentAllocationEnabled();
    const {db,database} = await requireReconciliationConnection();
    try {
      const evidence = await recovery(database);
      // Bind the verifier to this target and preview. The browser cookie itself
      // never becomes a database query parameter.
      const sessionProof = sha256(JSON.stringify([target.property, target.order, target.bill,
        target.subject, sessionId, mode, ticket?.mac ?? null]) + sha256(secret));
      const result = await db.transaction().execute(async trx => {
        await sql`SET LOCAL lock_timeout='2s'`.execute(trx);
        await sql`SET LOCAL statement_timeout='45s'`.execute(trx);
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
        denied ? "当前办理会话、物业权限或复核资格未通过核验" : "流水依据或执行状态已变化，请核对原单和回执"}));
    });
  });
}
