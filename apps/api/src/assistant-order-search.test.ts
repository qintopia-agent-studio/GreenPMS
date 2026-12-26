import { type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { expect, it } from "vitest";
import { assistantKnowledgeTopics } from "../../../packages/contracts/src/assistant-knowledge.ts";
import { buildAssistantSystemPrompt } from "./assistant-prompt.ts";
import { assistantTools } from "./assistant.ts";

it.each([
  ["撤销入住后去哪找原订单？", ["订单页", "入住已撤销", "CHECK_IN_REVOKED", "非已取消"]],
  ["没有搜到就是没有这张单吗？", ["核对门店、关键词和收退款筛选", "最多返回20条", "可能还有下一页"]]
] as const)("订单查找问答依据：%s", (_, facts) => {
  const topic = assistantKnowledgeTopics.find(item => item.id === "order-search");
  const prompt = buildAssistantSystemPrompt({ today: "2026-12-26", page: "订单", paymentAllocationEnabled: true });
  for (const fact of facts) {
    expect(topic?.content).toContain(fact);
    expect(prompt).toContain(fact);
  }
});

it("restricts assistant searches to recognized order statuses including revoked check-ins", () => {
  const schema = assistantTools.find(tool => tool.function.name === "search_orders")!.function.parameters as TSchema;
  expect(Value.Check(schema, { query: "E02", status: "CHECK_IN_REVOKED" })).toBe(true);
  expect(Value.Check(schema, { query: "E02", status: "UNKNOWN" })).toBe(false);
});
