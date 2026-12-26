import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, test, type Page } from "@playwright/test";
import type { AuthPrincipal, CommandEnvelope, CommandType, ReceiptDto } from "@qintopia/contracts";
import { todayInTimeZone } from "@qintopia/domain";
import type { Kysely } from "kysely";
import { confirmCommandPreview, createCommandPreview } from "../../packages/db/src/commands/service.ts";
import { createDatabase } from "../../packages/db/src/database.ts";
import { withPropertyClockForTesting } from "../../packages/db/src/members.ts";
import { createQuoteForTesting } from "../../packages/db/src/pricing-service.ts";
import type { Database } from "../../packages/db/src/schema.ts";
import { authScope } from "../helpers/auth-principals.ts";
import { resetE2eDatabase } from "./reset-database.ts";

const e2eDatabaseUrl = process.env.E2E_DATABASE_URL
  ?? "postgres://qintopia:qintopia@127.0.0.1:55432/qintopia_e2e";
const propertyId = "prop_qintopia_demo";
const pricingPolicyVersionId = "policy_qintopia_public_2026_rev561_v1";

const setupPrincipal: AuthPrincipal = {
  subjectId: "subject_demo_agent",
  credentialId: "token_demo_write",
  credentialType: "TOKEN",
  displayName: "订单指引浏览器验收数据",
  ...authScope({ propertyId })
};

function addDays(value: string, days: number): string {
  const date = new Date(`${value}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

async function execute(
  db: Kysely<Database>,
  commandType: CommandType,
  input: Record<string, unknown>,
  key: string
): Promise<ReceiptDto> {
  const prepared = await createCommandPreview(db, setupPrincipal, { commandType, input } as CommandEnvelope, {
    idempotencyKey: `${key}-preview`,
    correlationId: key
  });
  const receipt = await confirmCommandPreview(db, setupPrincipal, prepared.preview.previewId, {
    propertyId,
    commandType,
    confirmation: true,
    expectedEffectHash: prepared.preview.effectHash,
    reason: commandType === "CREATE_ORDER"
      ? { code: "CREATE_STANDARD_ORDER", note: "" }
      : { code: "E2E_SETUP", note: "准备订单指引浏览器验收" }
  }, {
    idempotencyKey: `${key}-confirm`,
    correlationId: key
  });
  if (!receipt.businessCommitted) {
    throw new Error(`${key} did not commit: ${receipt.error?.code ?? receipt.executionStatus}`);
  }
  return receipt;
}

async function prepareOrders() {
  await resetE2eDatabase(e2eDatabaseUrl);
  const db = createDatabase(e2eDatabaseUrl);
  try {
    const today = todayInTimeZone("Asia/Shanghai");
    const unit = await db.selectFrom("inventory_units").select("id")
      .where("room_type_code", "=", "private_bath_standard").where("active", "=", true).executeTakeFirstOrThrow();
    const run = (command: CommandType, input: Record<string, unknown>) =>
      execute(db, command, { propertyId, ...input }, crypto.randomUUID());
    async function create(offset = 0, channel = false) {
      const arrivalDate = addDays(today, offset);
      const quote = await createQuoteForTesting(db, {
        propertyId, inventoryUnitId: unit.id, arrivalDate, departureDate: addDays(arrivalDate, 2),
        pricingPolicyVersionId, stayType: "TRANSIENT"
      });
      const receipt = await run("CREATE_ORDER", {
        quoteId: quote.quoteId, primaryGuest: { fullName: "合成住客", nickname: "指引验收" },
        ...(channel ? { bookingChannelCode: "CTRIP", channelOrderReference: "TEST-GUIDANCE",
          targetCurrentContractAmountMinor: quote.currentContractAmount.minorUnits } : { bookingChannelCode: "WECOM" })
      });
      const orderId = receipt.result?.orderId;
      if (typeof orderId !== "string") throw new Error("Missing order");
      return orderId;
    }
    const cancelled = await create();
    await run("CANCEL_ORDER", { orderId: cancelled });
    const noShow = await withPropertyClockForTesting(new Date(addDays(today, -1) + "T10:00:00+08:00"), () => create(-1));
    await run("MARK_NO_SHOW", { orderId: noShow });
    const revoked = await create();
    await run("CHECK_IN", { orderId: revoked });
    await run("REVOKE_CHECK_IN", { orderId: revoked, unusedRoomConfirmed: true });
    const active = await create();
    await run("CHECK_IN", { orderId: active });
    const paid = await create(4);
    await run("RECORD_COLLECTION", { orderId: paid, amountMinor: 10000, method: "CASH", note: "合成验收员" });
    return { cancelled, noShow, revoked, active, paid, channel: await create(8, true) };
  } finally { await db.destroy(); }
}

async function login(page: Page, username: string) {
  const response = await page.request.post("/api/v1/auth/login", { data: { username, password: "demo-pass-2026" } });
  expect(response.ok()).toBe(true);
}

for (const role of ["operator", "admin"]) test(role + " 订单资金与升级指引", async ({ page }, info) => {
  const orders = await prepareOrders();
  await login(page, role);
  const funds = page.locator("#order-funds");
  const shot = (name: string) => page.screenshot({ path: info.outputPath(name + ".png"), fullPage: true });
  for (const [id, status] of [[orders.cancelled, "已取消"], [orders.noShow, "未到"], [orders.revoked, "入住已撤销"]] as const) {
    await page.goto("/orders/" + id);
    await expect(page.getByTestId("record-collection")).toBeDisabled({ timeout: 30000 });
    if (id === orders.cancelled) await shot("cancel");
    await expect(funds).toContainText(status);
    await expect(funds).not.toContainText(/第一笔|一起补齐/);
  }
  await page.goto("/orders/" + orders.channel);
  await expect(funds).toContainText("渠道成交与退款");
  await page.goto("/orders/" + orders.paid);
  await expect(funds.getByRole("table")).toContainText("现金");
  await page.goto("/orders/" + orders.active);
  await expect(page.getByTestId("record-collection")).toBeEnabled();
  await expect(funds).toContainText("第一笔收款");
  const upgrade = page.getByTestId("convert-stay-collections-to-membership");
  const notice = page.getByTestId("command-result-notice");
  await upgrade.click();
  if (role === "operator") {
    await expect(page.locator('[data-order-action="CORRECT_ORDER_OCCUPANT"]')).toHaveCount(0);
    await expect(notice).toHaveAttribute("role", "alert");
    await expect(notice).toHaveText("请管理员在本单补齐主住客手机号，再继续升级会员。");
    await shot("phone");
  } else {
    await expect(page.getByTestId("occupant-correction-phone-required")).toBeVisible();
    await expect(notice).toHaveCount(0);
    await shot("phone");
    await page.getByTestId("occupant-correction-phone").fill("19900006182");
    await page.getByTestId("occupant-correction-reason").fill("合成验收补齐手机号");
    await page.getByRole("button", { name: "继续核对更正" }).click();
    await expect(page.getByTestId("confirm-command")).toBeEnabled();
    await page.getByTestId("confirm-command").click();
    await expect(page).toHaveURL(/members.*STAY_MEMBERSHIP_UPGRADE/);
  }
  await page.route("**/api/v1/meta", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), membershipProducts: [] } });
  });
  await page.goto("/orders/" + orders.active);
  await upgrade.click();
  await expect(notice).toHaveAttribute("role", "alert");
  await expect(notice).toContainText("没有匹配的正式会员产品");
});

for (const role of ["operator", "admin"]) test(role + " 真实收退漏记仅从退款补齐", async ({ page }, info) => {
  test.skip(process.env.REFUND_RECONCILIATION_E2E !== "true", "Requires synthetic WeCom bills and payment allocation");
  const { stdout } = await promisify(execFile)(process.execPath,
    ["--import", "tsx", "tests/e2e/setup-refund-reconciliation-fixture.ts", info.project.name]);
  const { orderId } = JSON.parse(stdout);
  await login(page, role);
  await page.goto("/orders/" + orderId);
  const funds = page.locator("#order-funds");
  await expect(funds).toContainText("原收款尚未登记，一起补齐", { timeout: 30000 });
  await expect(funds).not.toContainText("第一笔");
  await page.screenshot({ path: info.outputPath("reconcile.png"), fullPage: true });
  await page.locator('[data-order-action="RECORD_REFUND"]').first().click();
  await page.getByRole("button", { name: "原收款尚未登记，一起补齐" }).click();
  await expect(page.getByTestId("reconciliation-source-picker")).toBeVisible();
});
