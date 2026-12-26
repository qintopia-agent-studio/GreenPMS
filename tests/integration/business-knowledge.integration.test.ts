import { adminCookie, insertAdminSession } from "../helpers/admin-session.ts";
import { expect, it } from "vitest";
import { createDatabase } from "@qintopia/db";
import { demo } from "../../packages/db/src/seed.ts";
import { assistantKnowledgeRevision, assistantKnowledgeTopics } from "../../packages/contracts/src/assistant-knowledge.ts";
import { buildAssistantSystemPrompt } from "../../apps/api/src/assistant-prompt.ts";
import { buildServer } from "../../apps/api/src/server.ts";
import { resetDatabase, testDatabaseUrl } from "../helpers/database.ts";
import { runtimeDatabaseUrlForTesting } from "../helpers/runtime-database.ts";

it("scopes live business knowledge to the token without treating guidance as permission", async () => {
  const owner = await resetDatabase(testDatabaseUrl);
  const db = createDatabase(runtimeDatabaseUrlForTesting(testDatabaseUrl));
  const app = await buildServer(db);
  const get = (token: string, topic = "", propertyId: string = demo.propertyId) => app.inject({
    method: "GET", url: "/api/v1/business-knowledge",
    query: { propertyId, ...(topic ? { topic } : {}) },
    headers: token ? { authorization: `Bearer ${token}` } : {}
  });
  try {
    await insertAdminSession(owner);
    const session = await app.inject({ method: "GET", url: "/api/v1/business-knowledge",
      query: { propertyId: demo.propertyId }, cookies: { qintopia_session: adminCookie } });
    expect(session.statusCode).toBe(403);
    expect((await get("")).statusCode).toBe(401);
    expect((await get(demo.administratorWriteToken, "", "property_other")).statusCode).toBe(403);
    const read = await get(demo.readToken);
    expect(read.statusCode).toBe(200);
    expect(read.headers["cache-control"]).toContain("no-store");
    expect(read.json()).toMatchObject({ revision: assistantKnowledgeRevision, allowedActions: [] });
    expect(read.body).not.toMatch(/rules|catalog|accounts-tokens|assistant-help/);
    expect((await get(demo.readToken, "order-search")).json().topics[0].rules).toContain("CHECK_IN_REVOKED");
    expect((await get(demo.writeToken, "catalog")).statusCode).toBe(404);
    const admin = await get(demo.administratorWriteToken, "catalog");
    expect(admin.statusCode).toBe(200);
    expect(admin.json().allowedActions).toContain("MANAGE_ROOM_CATALOG");
    expect((await get(demo.administratorWriteToken, "accounts-tokens")).statusCode).toBe(404);
    const prompt = buildAssistantSystemPrompt({ today: "2026-12-26", page: "订单", paymentAllocationEnabled: true });
    for (const [id, facts] of Object.entries({
      "order-search": ["入住已撤销", "CHECK_IN_REVOKED", "非已取消"],
      "membership-conversion": ["无权请管理员在本单补齐再升级", "勿称已通知", "补齐不代表升级成功"],
      "refund-reconciliation": ["收款和退款两项权限", "一起补齐真实收退款", "不恢复订单"],
      "historical-corrections": ["补进真实漏记业务", "已完成免办入住退房", "跨今天记在住"]
    })) {
      const response = await get(demo.writeToken, id);
      const topic = assistantKnowledgeTopics.find(t => t.id === id)!;
      expect(response.json().topics).toEqual([{ id, title: topic.title, rules: topic.business!.rules }]);
      expect(response.body).not.toMatch(/sources|docs\/|apps\/|助手最多|token_demo|qtp_demo|系统提示/);
      for (const fact of facts) {
        expect(response.json().topics[0].rules).toContain(fact);
        expect(prompt).toContain(fact);
      }
    }
    await owner.deleteFrom("token_command_ceilings").where("token_id", "=", "token_demo_admin_write")
      .where("command_type", "=", "MANAGE_ROOM_CATALOG").execute();
    expect((await get(demo.administratorWriteToken, "catalog")).statusCode).toBe(404);
    await owner.deleteFrom("token_command_ceilings").where("token_id", "=", "token_demo_write")
      .where("command_type", "=", "RECORD_COLLECTION").execute();
    const partial = (await get(demo.writeToken, "refund-reconciliation")).json();
    expect(partial.allowedActions).toContain("RECORD_REFUND");
    expect(partial.allowedActions).not.toContain("RECORD_COLLECTION");
  } finally {
    await app.close();
    await db.destroy();
    await owner.destroy();
  }
}, 60_000);
