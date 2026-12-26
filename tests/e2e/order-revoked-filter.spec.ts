import { expect, test, type Response } from "@playwright/test";
import type { AuthPrincipal, CommandEnvelope, CommandType } from "@qintopia/contracts";
import { todayInTimeZone } from "@qintopia/domain";
import { createDatabase } from "../../packages/db/src/database.ts";
import { demo } from "../../packages/db/src/seed.ts";
import { createQuoteForTesting } from "../../packages/db/src/pricing-service.ts";
import { confirmCommandPreview, createCommandPreview } from "../../packages/db/src/commands/service.ts";
import { authScope } from "../helpers/auth-principals.ts";
import { resetE2eDatabase } from "./reset-database.ts";

const propertyId = demo.propertyId;
const status = "CHECK_IN_REVOKED";
const databaseUrl = process.env.E2E_DATABASE_URL ?? "postgres://qintopia:qintopia@127.0.0.1:55432/qintopia_e2e";

test.beforeAll(async () => {
  await resetE2eDatabase(databaseUrl);
  const db = createDatabase(databaseUrl);
  const principal: AuthPrincipal = {
    subjectId: demo.agentSubjectId, credentialId: "token_demo_write", credentialType: "TOKEN",
    displayName: "Order search fixture", ...authScope()
  };
  async function execute(commandType: CommandType, index: number, input: Record<string, unknown>) {
    const correlationId = `revoked-filter-${index}-${commandType}`;
    const { preview } = await createCommandPreview(db, principal, { commandType, input: { propertyId, ...input } } as CommandEnvelope,
      { correlationId, idempotencyKey: correlationId + "-preview" });
    const receipt = await confirmCommandPreview(db, principal, preview.previewId, {
      propertyId, commandType, confirmation: true, expectedEffectHash: preview.effectHash,
      reason: commandType === "CREATE_ORDER" ? { code: "CREATE_STANDARD_ORDER", note: "" } : { code: "TEST_FIXTURE", note: "订单筛选测试" }
    }, { correlationId, idempotencyKey: correlationId + "-confirm" });
    expect(receipt.businessCommitted, receipt.error?.message).toBe(true);
    return receipt.result;
  }
  try {
    const arrivalDate = todayInTimeZone("Asia/Shanghai");
    const departureDate = new Date(Date.parse(arrivalDate) + 86400000).toISOString().slice(0, 10);
    // Reuse the released room for 51 revocations, then leave three reservations.
    for (let i = 0; i < 54; i++) {
      const code = i === 53 ? "D05" : i === 52 ? "D04" : "E02";
      const unit = await db.selectFrom("inventory_units").select("id").where("property_id", "=", propertyId)
        .where("code", "=", code).executeTakeFirstOrThrow();
      const quote = await createQuoteForTesting(db, {
        propertyId, inventoryUnitId: unit.id, arrivalDate, departureDate,
        pricingPolicyVersionId: demo.publicPricingPolicyId, stayType: "TRANSIENT"
      });
      const nickname = i === 0 ? "同名样本已撤销" : i < 51 ? `分页样本${i}` : `同名样本预订${i}`;
      const created = await execute("CREATE_ORDER", i, {
        quoteId: quote.quoteId, bookingChannelCode: "WECOM", channelOrderReference: null,
        primaryGuest: { fullName: nickname, nickname, phone: "13800001210", documentNumber: `FILTER-${i}` }
      });
      if (i < 51) {
        const orderId = created?.orderId;
        await execute("CHECK_IN", i, { orderId });
        await execute("REVOKE_CHECK_IN", i, { orderId, unusedRoomConfirmed: true });
      }
    }
  } finally {
    await db.destroy();
  }
});

for (const role of ["operator", "admin"]) {
  test(`${role} filters revoked check-ins and restores the list`, async ({ page }, info) => {
    await page.goto("/accounts");
    await page.getByTestId("login-username").fill(role);
    await page.getByTestId("login-password").fill("demo-pass-2026");
    await page.getByTestId("login-submit").click();
    await expect(page.getByRole("heading", { name: "我的账号" })).toBeVisible();

    const filter = page.getByRole("combobox", { name: "按订单状态筛选" });
    const rows = page.getByTestId("orders-table").locator("tbody tr");
    const url = () => new URL(page.url()).searchParams;
    const isList = (response: Response) => new URL(response.url()).pathname === "/api/v1/orders";

    async function checkList(action: () => Promise<unknown>, count: number, query = "", before = "", funds = "") {
      const [response] = await Promise.all([page.waitForResponse(isList), action()]);
      expect(response.ok()).toBe(true);
      const params = new URL(response.url()).searchParams;
      expect(params.get("propertyId")).toBe(propertyId);
      expect(params.get("status")).toBe(status);
      expect(params.get("query")).toBe(query || null);
      expect(params.get("beforeId")).toBe(before || null);
      expect(params.get("funds")).toBe(funds || null);
      const body = await response.json() as { orders: { status: string }[]; nextCursor: string | null };
      expect(body.orders.map(order => order.status)).toEqual(Array(count).fill(status));
      await expect(filter).toHaveValue(status);
      if (!count) await expect(page.getByText("没有匹配订单")).toBeVisible();
      await expect(rows).toHaveCount(count);
      expect(url().get("before")).toBe(before || null);
      expect(url().get("status")).toBe(status);
      await info.attach("orders", { body: JSON.stringify({ url: response.url(), count }), contentType: "application/json" });
      return body.nextCursor;
    }

    await checkList(() => page.goto(`/orders?status=${status}&q=同名样本`), 1, "同名样本");
    await expect(rows.first()).toContainText("同名样本已撤销");
    await page.screenshot({ path: info.outputPath("one.png") });
    await checkList(() => page.getByRole("searchbox", { name: "搜索订单" }).fill("样本预订"), 0, "样本预订");
    await page.screenshot({ path: info.outputPath("empty.png") });

    const cursor = await checkList(() => page.goto(`/orders?status=${status}`), 50);
    expect(cursor).toBeTruthy();
    await checkList(() => page.getByRole("button", { name: "下一页", exact: true }).click(), 1, "", cursor!);
    await rows.getByRole("link", { name: "同名样本已撤销", exact: true }).click();
    await expect(page.getByRole("heading", { name: "同名样本已撤销", exact: true })).toBeVisible();
    await checkList(() => page.getByRole("link", { name: "返回订单" }).click(), 1, "", cursor!);
    await checkList(() => page.reload(), 1, "", cursor!);
    await checkList(() => page.getByRole("button", { name: "上一页", exact: true }).click(), 50);
    await checkList(() => page.getByRole("button", { name: "下一页", exact: true }).click(), 1, "", cursor!);
    await filter.selectOption("RESERVED");
    await expect(rows).toHaveCount(3);
    expect(url().has("before")).toBe(false);
    await page.getByRole("searchbox", { name: "搜索订单" }).fill("同名样本");
    await expect.poll(() => url().get("q")).toBe("同名样本");
    await page.getByRole("combobox", { name: "按收退款核对筛选" }).selectOption("BALANCE_DUE");
    await expect(rows).toHaveCount(3);
    await checkList(() => filter.selectOption({ label: "入住已撤销" }), 0, "同名样本", "", "BALANCE_DUE");
    await checkList(() => page.reload(), 0, "同名样本", "", "BALANCE_DUE");
  });
}

test("agent order search requires read access to the selected property", async ({ request }) => {
  for (const token of [demo.readToken, demo.administratorWriteToken]) {
    const headers = { authorization: `Bearer ${token}` };
    const params = { propertyId, status, query: "同名样本" };
    const response = await request.get("/api/v1/orders", { headers, params });
    expect(response.status()).toBe(200);
    expect((await response.json()).orders).toMatchObject([{ status }]);
    const denied = await request.get("/api/v1/orders", { headers, params: { ...params, propertyId: "prop_other" } });
    expect(denied.status()).toBe(403);
  }
});
