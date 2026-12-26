import { expect, test } from "@playwright/test";
import { prepareStage13Acceptance } from "./setup-stage13-acceptance";

test.beforeAll(async () => { await prepareStage13Acceptance(process.env.E2E_DATABASE_URL); });

for (const username of ["admin", "operator"]) {
  test(`order layout for ${username}`, async ({ page }, info) => {
    const login = await page.request.post("/api/v1/auth/login", { data: { username, password: "demo-pass-2026" } });
    expect(login.ok()).toBeTruthy();
    const response = await page.request.get("/api/v1/orders?propertyId=prop_qintopia_demo");
    expect(response.ok()).toBeTruthy();
    const result = await response.json();
    const order = result.orders[0];
    const nickname = "长昵称" + "Traveller".repeat(5);
    const reference = "CTRIP" + "1234567890".repeat(5);
    const rows = ["CANCELLED", "CHECK_IN_REVOKED"].map(status => ({
      ...order, status, id: status, member_id: null, member_contract_id: null,
      current_primary_guest: { ...order.current_primary_guest, nickname: status === "CANCELLED" ? "测试旅人" : nickname },
      booking_channel_code: "CTRIP", channel_order_reference: reference,
      current_contract_amount_minor: 123456789, currency: "CNY"
    }));
    // Extend only the list response. The last row still opens the real fixture detail.
    await page.route("**/api/v1/orders?**", route => route.fulfill({ json: { ...result, orders: [...rows, order] } }));
    await page.goto("/orders");
    const table = page.getByTestId("orders-table");
    await expect(table.getByText("入住已撤销")).toBeVisible();
    await expect(table.getByText("已取消")).toBeVisible();
    await expect(table.getByText("普通住宿").first()).toBeVisible();
    await expect(table.getByText(nickname)).toBeVisible();
    for (const width of info.project.use.isMobile ? [320, 360, 375, 390, 393, 412, 430] : [1440]) {
      await page.setViewportSize({ width, height: 900 });
      const dimensions = await table.evaluate(node => {
        const root = document.documentElement;
        const lines = [...node.querySelectorAll(".status-badge, tbody td:nth-child(3)")].map(cell => {
          const range = document.createRange();
          range.selectNodeContents(cell);
          return range.getClientRects().length;
        });
        return {
          client: root.clientWidth, scroll: root.scrollWidth,
          singleLine: lines.every(count => count === 1),
          contained: [...node.querySelectorAll("td, th, .primary-cell-link")].every(cell => cell.scrollWidth <= cell.clientWidth + 1)
        };
      });

      expect(dimensions, username + " at " + width).toEqual({ client: width, scroll: width, singleLine: true, contained: true });
      const actions = page.locator(".orders-page .page-heading-buttons");
      await expect(actions.getByRole("button", { name: "修改历史安排" })).toHaveCount(username === "admin" ? 1 : 0);
      for (const action of await actions.locator("a, button").all()) {
        await expect(action).toBeInViewport({ ratio: 1 });
        await action.click({ trial: true });
      }
      if (width === 1440 || width === (username === "admin" ? 320 : 390)) {
        await page.screenshot({ path: info.outputPath(`after-${username}-${width}.png`) });
      }
      if (info.project.use.isMobile) {
        const region = page.getByRole("region", { name: "订单列表" });
        await region.evaluate(el => { el.scrollLeft = el.scrollWidth; });
        await expect(table.locator("tbody .icon-button").first()).toBeInViewport();
        expect(await region.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
        await region.evaluate(el => { el.scrollLeft = 0; });
      }
    }
    await expect(table.getByText(reference)).toHaveCount(2);
    await expect(page.getByRole("link", { name: "新建住宿" })).toHaveAttribute("href", /createStay=1/);
    await page.unroute("**/api/v1/orders?**");
    await page.getByRole("button", { name: "刷新", exact: true }).click();
    await expect(table.locator("tbody tr")).toHaveCount(1);
    if (username === "admin") {
      await page.getByRole("button", { name: "修改历史安排" }).click();
      const dialog = page.getByRole("dialog", { name: "修改历史住宿安排" });
      await dialog.getByRole("button", { name: "取消", exact: true }).click();
    }
    const status = page.getByRole("combobox", { name: "按订单状态筛选" });
    await status.selectOption("CANCELLED");
    await expect(page.getByText("没有匹配订单")).toBeVisible();
    await status.selectOption("CHECKED_OUT");
    await table.locator("tbody .icon-button").click();
    await page.getByRole("link", { name: "返回订单" }).click();
    await page.getByRole("link", { name: "新建住宿", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "新建住宿或锁房" })).toBeVisible();
  });
}
