import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { sha256, stableHash } from "@qintopia/domain";
import { buildWebReconciliationPlan, type ReconciliationTarget } from "./web-reconciliation-plan.ts";
import type { ReconciliationPlan } from "./reversed-allocation-plan.ts";
import { reconcileReversedAllocations } from "./reconcile-reversed-allocations.ts";

export const reconciliationSocket = "/run/greenpms-reconciliation/pms.sock";
// This service runs separately from the web application. Only its own environment
// contains the named maintenance connection and the read-only approved case set.
export function createReconciliationService(buildPlan = buildWebReconciliationPlan) {
  const key = randomBytes(32);
  const pending = new Map<string, { plan: ReconciliationPlan; expires: number }>();
  function matches(plan: ReconciliationPlan, target: ReconciliationTarget) {
    return (
      plan.property === target.property &&
      plan.order === target.order &&
      plan.bill === target.bill &&
      plan.subject === target.subject
    );
  }
  async function serve(req: IncomingMessage, res: ServerResponse) {
    const send = (code: number, result: unknown) => {
      res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(result));
    };
    if (req.method !== "POST" || req.url !== "/action") return send(404, {});
    let body = "";
    for await (const chunk of req) {
      body += chunk.toString();
      if (body.length > 8192) return send(413, {});
    }
    const { target, mode, sessionId, secret, ticket } = JSON.parse(body);
    if (
      !target ||
      ![target.property, target.order, target.bill, target.subject, sessionId, secret].every(
        (v) => typeof v === "string" && v.length > 0 && v.length <= 300,
      ) ||
      !["preview", "execute"].includes(mode)
    )
      return send(400, {});
    for (const [id, value] of pending) if (value.expires <= Date.now()) pending.delete(id);
    let plan: ReconciliationPlan;
    if (mode === "execute") {
      const found = pending.get(ticket?.mac);
      if (!found || found.expires !== ticket.expires || !matches(found.plan, target))
        return send(409, { message: "预览已失效，请先查回执或重新预览" });
      plan = found.plan;
    } else {
      if (pending.size >= 1024) return send(503, { message: "当前预览较多，请稍后重试" });
      plan = await buildPlan(target, sessionId, secret);
      if (!matches(plan, target)) return send(403, {});
    }
    const operation = plan.operation,
      approvedDigest = stableHash(plan),
      sessionHash = sha256(secret);
    const signature = (baseline: string, expires: number) =>
      createHmac("sha256", key)
        .update(JSON.stringify([approvedDigest, sessionId, sessionHash, baseline, expires]))
        .digest("hex");
    if (
      mode === "execute" &&
      (typeof ticket.baseline !== "string" ||
        !/^[a-f0-9]{64}$/.test(ticket.baseline) ||
        !timingSafeEqual(
          Buffer.from(signature(ticket.baseline, ticket.expires), "hex"),
          Buffer.from(ticket.mac, "hex"),
        ))
    ) {
      return send(409, { message: "预览与当前会话不符，请重新预览" });
    }
    const result = await reconcileReversedAllocations(plan, approvedDigest, mode, {
      subject: target.subject,
      sessionId,
      sessionHash,
      ...(mode === "execute" ? { expectedBaseline: ticket.baseline, expires: ticket.expires } : {}),
    });
    const expires = Date.now() + 5 * 60_000;
    const mac = signature(result.baseline, expires);
    if (result.status === "ready") pending.set(mac, { plan, expires });
    send(200, {
      status: result.status,
      operation,
      amountMinor: plan.billMinor,
      dueMinor: result.dueMinor,
      netMinor: result.netMinor,
      shares: plan.shares.length,
      reason: plan.basis,
      ...(result.status === "verified"
        ? { fact: result.fact }
        : { ticket: { expires, baseline: result.baseline, mac } }),
    });
  }
  return createServer((req, res) => {
    void serve(req, res).catch((e: NodeJS.ErrnoException) => {
      // Database errors may contain rows, credentials or private plan metadata.
      const unavailable = e.code === "ENOENT" || /恢复核验|缺少具名维护连接/.test(e.message);
      const denied = /维护登录|原授权或冲销审计|办理会话|授权办理账号/.test(e.message);
      res.writeHead(unavailable ? 503 : denied ? 403 : 409, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      res.end(
        JSON.stringify({
          message: unavailable
            ? "维护连接或备份恢复核验尚未配置"
            : denied
              ? "办理账号或会话未通过核验，原登记及冲销经办人不能办理"
              : "流水依据或执行状态已变化，请核对原单和回执",
        }),
      );
    });
  });
}
