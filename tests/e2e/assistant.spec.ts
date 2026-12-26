import { enabledUi, runGuide, type ScreenControl } from "./assistant-guide";
import { paidQuotePolicyId } from "./quote-policy";
import { expect, test, type Page, type APIRequestContext } from "@playwright/test";
import { openQuickPopoverOrderDrawer } from "./quick-popover-helpers";
import { assistantGuides } from "../../packages/contracts/src/assistant.ts";
import type { OrderViewDto } from "../../apps/web/src/types.ts";
const propertyId = "prop_qintopia_demo";
async function login(page: Page, account = "admin") {
  await page.goto("/");
  await page.getByTestId("login-username").fill(account);
  await page.getByTestId("login-password").fill("demo-pass-2026");
  await page.getByTestId("login-submit").click();
  await expect(page.locator(".room-status-grid").or(page.getByRole("heading", { name: "房态任务", exact: true }))).toBeVisible();
}
async function command(request: APIRequestContext, commandType: string, input: object) {
  const headers = () => ({ "idempotency-key": crypto.randomUUID(), "x-correlation-id": crypto.randomUUID() });
  const response = await request.post("/api/v1/command-previews", { headers: headers(), data: { commandType, input: { propertyId, ...input } } });
  expect(response.status(), await response.text()).toBe(200); const { preview } = await response.json();
  const confirmed = await request.post(`/api/v1/command-previews/${preview.previewId}/confirm`, { headers: headers(), data: { propertyId, commandType, confirmation: true, expectedEffectHash: preview.effectHash, reason: commandType === "CREATE_ORDER" ? { code: "CREATE_STANDARD_ORDER", note: "" } : { code: commandType, note: "助手合成回归" } } });
  expect(confirmed.status(), await confirmed.text()).toBe(200); expect((await confirmed.json()).businessCommitted).toBe(true); return (await confirmed.json()).result;
}
async function order(request: APIRequestContext) {
  const arrivalDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
  const end = new Date(arrivalDate); end.setUTCDate(end.getUTCDate() + 2); const departureDate = end.toISOString().slice(0, 10);
  const available = await request.get(`/api/v1/properties/${propertyId}/availability?arrivalDate=${arrivalDate}&departureDate=${departureDate}&unitKind=ROOM`);
  expect(available.status(), await available.text()).toBe(200);
  const unit = (await available.json()).units.find((u: { available: boolean }) => u.available); expect(unit).toBeTruthy();
  const quoted = await request.post("/api/v1/quotes", { headers: { "idempotency-key": crypto.randomUUID(), "x-correlation-id": crypto.randomUUID() }, data: { propertyId, inventoryUnitId: unit.id, arrivalDate, departureDate, stayType: "TRANSIENT", pricingPolicyVersionId: await paidQuotePolicyId(request, propertyId, arrivalDate) } });
  expect(quoted.status(), await quoted.text()).toBe(200);
  const created = await command(request, "CREATE_ORDER", { quoteId: (await quoted.json()).quote.quoteId, primaryGuest: { fullName: "助手回归客人", nickname: "助手回归" }, bookingChannelCode: "WECOM" });
  await command(request, "CHECK_IN", { orderId: created.orderId }); return created.orderId as string;
}
test("assistant reserves working space and preserves scroll; settings fit the viewport", async ({ page }) => {
  await login(page);
  const hasCalendar = await page.locator(".room-status-grid-scroll").count() > 0;
  const before = await page.locator(".main-content").boundingBox();
  const scroller = page.locator(".room-status-grid-scroll");
  if (hasCalendar) await scroller.evaluate(el => { el.scrollLeft = 120; el.scrollTop = 80; });
  const position = hasCalendar ? await scroller.evaluate(el => [el.scrollLeft, el.scrollTop]) : [];
  await page.getByRole("button", { name: "岸岸 AI 助手", exact: true }).filter({ visible: true }).click();
  await expect(page.getByTestId("ai-assistant-panel")).toBeVisible();
  const after = await page.locator(".main-content").boundingBox();
  expect(after?.width).toBe(before!.width - (await page.evaluate(() => innerWidth > 860) ? 400 : 0)); expect(after?.x).toBe(before?.x);
  if (hasCalendar) expect(await scroller.evaluate(el => [el.scrollLeft, el.scrollTop])).toEqual(position);
  await page.getByRole("button", { name: "关闭 AI 助手", exact: true }).click();
  await expect(page.getByRole("button", { name: "岸岸 AI 助手", exact: true }).filter({ visible: true })).toBeFocused();
  if (hasCalendar) expect(await scroller.evaluate(el => [el.scrollLeft, el.scrollTop])).toEqual(position);
  await page.goto("/settings/ai"); await expect(page.getByLabel("Base URL", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
test("assistant composer separates sending, line breaks and IME confirmation", async ({ page }) => {
  await enabledUi(page);
  const received: string[] = [];
  let release!: () => void;
  const responseReady = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/v1/assistant/chat", async route => {
    received.push(route.request().postDataJSON().message);
    await responseReady;
    await route.fulfill({ json: { conversationId: "synthetic-keyboard", text: "已收到完整问题。", entries: [] } });
  });
  await login(page);
  await page.getByRole("button", { name: "岸岸 AI 助手", exact: true }).filter({ visible: true }).click();
  await expect(page.locator(".assistant-suggestions button")).toHaveCount(5);
  const input = page.getByLabel("向 AI 助手提问");
  await input.fill("核对房态");
  await input.press("Shift+Enter");
  await expect(input).toHaveValue("核对房态\n");
  await input.fill("核对房态\n再办理续住");
  await input.dispatchEvent("compositionstart");
  await input.dispatchEvent("keydown", { key: "Enter", code: "Enter" });
  await input.dispatchEvent("compositionend");
  await input.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true });
  await input.dispatchEvent("keydown", { key: "Enter", code: "Enter", keyCode: 229 });
  await input.dispatchEvent("keydown", { key: "Enter", code: "Enter", repeat: true });
  expect(received).toEqual([]);
  await expect(input).toHaveValue("核对房态\n再办理续住");
  const mobile = await page.evaluate(() => matchMedia("(max-width: 720px)").matches);
  await input.press("Enter");
  if (mobile) {
    await expect(input).toHaveValue("核对房态\n再办理续住\n");
    expect(received).toEqual([]);
    await page.getByRole("button", { name: "发送", exact: true }).click();
  }
  await expect.poll(() => received.length).toBe(1);
  expect(received[0]).toBe("核对房态\n再办理续住");
  await input.fill("上一条仍在处理中");
  await input.press("Enter");
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeDisabled();
  expect(received).toHaveLength(1);
  release();
  await expect(page.locator(".assistant-markdown")).toHaveText("已收到完整问题。");
});
test("assistant distinguishes suggested questions and saves explicit feedback with retry", async ({ page }) => {
  await enabledUi(page);
  const sources: string[] = [], feedbacks: string[] = [];
  await page.route("**/api/v1/assistant/chat", route => {
    sources.push(route.request().postDataJSON().source);
    return route.fulfill({ json: { conversationId: "synthetic-feedback", questionId: `synthetic-question-${sources.length}`, text: "请先核对房态，再进入正式操作页面。", entries: [] } });
  });
  await page.route("**/api/v1/assistant/questions/*/feedback", route => {
    feedbacks.push(route.request().postDataJSON().feedback);
    return feedbacks.length === 1
      ? route.fulfill({ status: 500, json: { error: { code: "INTERNAL_ERROR", message: "反馈未能保存，请稍后重试。", retryable: true } } })
      : route.fulfill({ json: { saved: true } });
  });
  await login(page);
  await page.getByRole("button", { name: "岸岸 AI 助手", exact: true }).filter({ visible: true }).click();
  await page.locator(".assistant-suggestions button").first().click();
  await expect(page.locator(".assistant-feedback")).toBeVisible(); expect(sources).toEqual(["SUGGESTION"]);
  const unresolved = page.getByRole("button", { name: "未解决", exact: true });
  await unresolved.click(); await expect(page.locator(".assistant-feedback [role=alert]")).toBeVisible();
  await expect(unresolved).toHaveAttribute("aria-pressed", "false");
  await unresolved.click(); await expect(unresolved).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".assistant-feedback-status")).toHaveText("反馈已记录");
  await unresolved.click(); expect(feedbacks).toEqual(["UNRESOLVED", "UNRESOLVED"]);
  await page.getByRole("button", { name: "已解决", exact: true }).click();
  await expect(page.getByRole("button", { name: "已解决", exact: true })).toHaveAttribute("aria-pressed", "true");
  expect(feedbacks).toEqual(["UNRESOLVED", "UNRESOLVED", "RESOLVED"]);
  await page.getByRole("button", { name: "关闭 AI 助手", exact: true }).click();
  await page.getByRole("button", { name: "岸岸 AI 助手", exact: true }).filter({ visible: true }).click();
  await expect(page.getByRole("button", { name: "已解决", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.getByLabel("向 AI 助手提问").fill("帮我打开会员页面");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.locator(".assistant-feedback")).toHaveCount(2); expect(sources).toEqual(["SUGGESTION", "USER"]);
});
test("assistant opens the real stay-date form with durable guidance and no business submission", async ({ page }) => {
  await login(page); const orderId = process.env.ASSISTANT_TEST_ORDER_ID ?? await order(page.request);
  await enabledUi(page);
  const requests: Array<{conversationId?: string}> = [];
  let releaseFirst!: () => void;
  await page.route("**/api/v1/assistant/chat", async route => {
    requests.push(route.request().postDataJSON());
    if (requests.length === 1) await new Promise<void>(resolve => { releaseFirst = resolve; });
    return route.fulfill({ json: { conversationId: "synthetic-ui", text: requests.length === 1 ? "请在已打开的表单核对新离店日期。" : "仍在处理同一个订单。", entries: requests.length === 1 ? [{ page: "order", orderId, action: "EXTEND_STAY", ...assistantGuides.EXTEND_STAY }] : [] } });
  });
  await page.goto(`/orders/${orderId}`); await expect(page.locator('[data-order-action="ADJUST_DEPARTURE"]')).toBeEnabled({ timeout: 30_000 });
  await page.goto("/orders");
  let writes = 0; page.on("request", request => { if (request.method() === "POST" && /command-previews|\/quotes/.test(request.url())) writes++; });
  await page.getByRole("button", { name: "岸岸 AI 助手", exact: true }).filter({ visible: true }).click();
  await page.getByLabel("向 AI 助手提问").fill("打开这个订单的续住入口"); await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => requests.length).toBe(1);
  await page.getByLabel("向 AI 助手提问").fill("跳转前保留的草稿");
  releaseFirst();
  const dialog = page.locator("dialog[open]"); await expect(dialog.locator(".assistant-operation-guide")).toBeVisible();
  await expect(page.getByLabel("向 AI 助手提问")).toHaveValue("跳转前保留的草稿");
  await page.screenshot(); // flush rendering; catches StrictMode cleanup hiding the guide immediately after mount
  await expect(dialog.locator(".assistant-operation-guide")).toBeVisible();
  const panel = page.getByTestId("ai-assistant-panel");
  await expect(panel).toBeVisible(); expect(writes).toBe(0);
  const formBounds = await dialog.locator(":scope > .modal-shell").boundingBox();
  const assistantBounds = await panel.boundingBox();
  expect(formBounds && assistantBounds && (formBounds.x + formBounds.width <= assistantBounds.x + 1 || formBounds.y + formBounds.height <= assistantBounds.y + 1)).toBe(true);
  await page.screenshot({path: test.info().outputPath("assistant-with-form.png")});
  await expect(page).toHaveURL(new RegExp(`/orders/${orderId}$`));
  await page.getByLabel("向 AI 助手提问").fill("还需要核对什么？");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  await panel.getByRole("button", {name: "发送", exact: true}).click();
  await expect(panel).toContainText("仍在处理同一个订单。");
  expect(requests[1]?.conversationId).toBe("synthetic-ui");
  await page.getByLabel("向 AI 助手提问").fill("保留的后续问题");
  const note = dialog.locator(".modal-shell textarea").last();
  await note.fill("同一个问题的操作备注");
  await expect(panel).toBeVisible();
  await expect(page.getByLabel("向 AI 助手提问")).toHaveValue("保留的后续问题");
  await page.getByLabel("向 AI 助手提问").press("Escape");
  await expect(panel).toBeHidden();
  await expect(note).toHaveValue("同一个问题的操作备注");
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await page.getByRole("button", { name: "岸岸 AI 助手", exact: true }).filter({ visible: true }).click();
  await expect(page.getByLabel("向 AI 助手提问")).toHaveValue("保留的后续问题");
  await page.locator('[data-order-action="ADJUST_DEPARTURE"]').click();
  await expect(panel).toBeVisible();
  await expect(page.locator("dialog[open] .assistant-operation-guide")).toHaveCount(0);
  await page.locator("dialog[open]").getByRole("button", { name: "关闭", exact: true }).click();
  await expect(panel).toBeVisible();
  await expect(page.getByLabel("向 AI 助手提问")).toHaveValue("保留的后续问题");
});

test("all five suggestions keep the assistant open while their buttons unmount", async ({ page }) => {
  await enabledUi(page);
  let releaseReply: (() => void) | undefined;
  const received: Array<{ source: string; message: string }> = [];
  await page.route("**/api/v1/assistant/chat", async route => {
    received.push(route.request().postDataJSON());
    await new Promise<void>(resolve => { releaseReply = resolve; });
    await route.fulfill({ json: { conversationId: "suggestion-dismiss-regression", text: "已收到默认问题。", entries: [] } });
  });
  await login(page);
  const trigger = page.locator(".assistant-trigger:not(.assistant-trigger-compact)").filter({ visible: true });
  const panel = page.getByTestId("ai-assistant-panel");
  await trigger.click();
  try {
    for (let index = 0; index < 5; index++) {
      if (index) await panel.getByRole("button", { name: "新建对话", exact: true }).click();
      const suggestions = panel.locator(".assistant-suggestions button");
      await expect(suggestions).toHaveCount(5);
      const prompt = await suggestions.nth(index).locator("small").innerText();
      // Cover clicks on descendants as well as keyboard activation of the button.
      if (index === 4) { await suggestions.nth(index).focus(); await page.keyboard.press("Enter"); }
      else await suggestions.nth(index).locator(index % 2 ? "small" : "strong").click();
      await expect.poll(() => received.length).toBe(index + 1);
      await expect(panel).toBeVisible();
      await expect(panel.locator(".assistant-wait")).toBeVisible();
      expect(received[index]).toMatchObject({ source: "SUGGESTION", message: prompt });
      releaseReply?.();
      await expect(panel.locator(".assistant-message-assistant")).toContainText("已收到默认问题。");
    }
    if (await page.evaluate(() => innerWidth > 860)) {
      await page.locator(".main-content").click({ position: { x: 20, y: 20 } });
      await expect(panel).toBeVisible();
      await trigger.click();
      await expect(panel).toBeHidden();
      await trigger.click();
      await expect(panel.locator(".assistant-message-assistant")).toBeVisible();
    }
    await page.getByLabel("向 AI 助手提问").press("Escape");
    await expect(panel).toBeHidden();
  } finally { releaseReply?.(); }
});

test("streamed text appears before completion; stop and failure discard the draft without navigation", async ({ page }) => {
  await enabledUi(page);
  await page.addInitScript(() => {
    const original = window.fetch;
    const state = window as unknown as { emitAssistant: (value: object) => void; assistantAborted: boolean };
    window.fetch = async (input, init) => {
      if (input !== "/api/v1/assistant/chat") return original(input, init);
      state.assistantAborted = false;
      return new Response(new ReadableStream({ start(controller) {
        state.emitAssistant = value => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`));
        init?.signal?.addEventListener("abort", () => { state.assistantAborted = true; controller.error(new DOMException("Aborted", "AbortError")); }, { once: true });
      } }), { headers: { "Content-Type": "text/event-stream" } });
    };
  });
  await login(page);
  await page.getByRole("button", { name: "岸岸 AI 助手", exact: true }).filter({ visible: true }).click();
  const input = page.getByLabel("向 AI 助手提问"), panel = page.getByTestId("ai-assistant-panel");
  const emit = (event: object) => page.evaluate(value => (window as unknown as { emitAssistant: (event: object) => void }).emitAssistant(value), event);
  await input.fill("流式测试"); await panel.getByRole("button", { name: "发送", exact: true }).click();
  await emit({ type: "status", phase: "thinking", round: 1 });
  await emit({ type: "delta", text: "正在逐步显示", round: 1 });
  await expect(panel.locator(".assistant-message-partial")).toContainText("正在逐步显示");
  await expect(panel.locator(".assistant-feedback")).toHaveCount(0);
  await panel.getByRole("button", { name: "停止生成" }).click();
  await expect(panel).toContainText("已停止生成");
  await expect(panel.locator(".assistant-message-partial")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { assistantAborted: boolean }).assistantAborted)).toBe(true);
  await input.fill("重试问题"); await panel.getByRole("button", { name: "发送", exact: true }).click();
  await emit({ type: "delta", text: "不完整回答", round: 1 });
  await emit({ type: "error", code: "VALIDATION_ERROR", status: 400, message: "模型响应中断" });
  await expect(panel.getByRole("alert")).toContainText("模型响应中断");
  await expect(panel.locator(".assistant-message-partial")).toHaveCount(0);
  await input.fill("完成测试"); await panel.getByRole("button", { name: "发送", exact: true }).click();
  await emit({ type: "delta", text: "完整回答", round: 1 });
  await emit({ type: "done", result: { conversationId: "stream-ui", text: "完整回答", entries: [], questionId: "stream-question" } });
  await expect(panel.locator(".assistant-feedback")).toBeVisible();
  await expect(panel.getByRole("button", { name: "停止生成" })).toHaveCount(0);
  await expect(page).toHaveURL(/\/$/);
});

for (const openOrder of ["order-first", "assistant-first"] as const) test(`order read drawers stay independent: ${openOrder}`, async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "covers the modal desktop drawer and responsive transition in one journey");
  await enabledUi(page);
  await page.route("**/api/v1/assistant/chat", route => route.fulfill({ json: {
    conversationId: "independent-drawers", text: Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 项：请在订单页面核对操作。`).join("\n\n"), entries: []
  } }));
  await login(page); const id = process.env.ASSISTANT_TEST_ORDER_ID ?? await order(page.request);
  const details = await (await page.request.get(`/api/v1/orders/${id}`)).json() as OrderViewDto;
  await page.reload();
  const trigger = page.locator(".assistant-trigger:not(.assistant-trigger-compact)").filter({ visible: true });
  const panel = page.getByTestId("ai-assistant-panel"), messages = panel.locator(".assistant-messages");
  async function prepareConversation() {
    await page.getByLabel("向 AI 助手提问").fill("合成滚动测试");
    await panel.getByRole("button", { name: "发送", exact: true }).click();
    await expect(panel.locator(".assistant-message-assistant")).toContainText("第 30 项");
    await messages.evaluate(el => { el.scrollTop = 100; });
    await expect.poll(() => messages.evaluate(el => el.scrollTop)).toBe(100);
  }
  if (openOrder === "assistant-first") await trigger.click();
  if (openOrder === "assistant-first") await prepareConversation();
  const cell = page.locator(`[data-room-status-cell="true"][data-unit-id="${details.currentSegment.inventoryUnitId}"][data-service-date="${details.currentSegment.arrivalDate}"]`);
  await cell.focus(); await page.keyboard.press("Enter");
  const popover = page.getByTestId("room-status-quick-popover");
  await openQuickPopoverOrderDrawer(popover, "助手回归");
  const drawer = page.locator("dialog[open]").last();
  await expect(drawer).toBeVisible();
  expect(await drawer.evaluate(el => el.matches(":modal"))).toBe(true);
  if (openOrder === "order-first") await drawer.locator(":scope > .modal-shell").getByRole("button", { name: "岸岸 AI 助手", exact: true }).click();
  await expect(drawer).toBeVisible();
  if (openOrder === "order-first") await prepareConversation();
  await expect.poll(() => messages.evaluate(el => el.scrollTop)).toBe(100);
  for (const width of [1440, 1024, 900, 820]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(panel).toBeVisible();
    await expect(async () => {
      const form = await drawer.locator(":scope > .modal-shell").boundingBox(), assistant = await panel.boundingBox();
      expect(form && assistant && (form.x + form.width <= assistant.x + 1 || form.y + form.height <= assistant.y + 1)).toBe(true);
    }).toPass();
    await expect(drawer.getByRole("button", { name: "查看完整订单", exact: true })).toBeVisible();
    const body = drawer.locator(":scope > .modal-shell > .modal-body");
    await body.evaluate(el => { el.scrollTop = 100; });
    const scrollTop = await body.evaluate(el => el.scrollTop);
    await page.getByLabel("向 AI 助手提问").fill("保留助手草稿");
    // The calendar is inert while the drawer is open; use its local switch.
    const layoutTrigger = drawer.locator(":scope > .modal-shell").getByRole("button", { name: "岸岸 AI 助手", exact: true });
    // Cover both the panel close button and the drawer toggle, including its icon.
    for (const closeButton of [panel.getByRole("button", { name: "关闭 AI 助手" }), layoutTrigger.locator(".anan")]) {
      await closeButton.click();
      await expect(panel).toBeHidden();
      await expect(drawer).toBeVisible();
      await expect.poll(() => body.evaluate(el => el.scrollTop)).toBe(scrollTop);
      await expect(async () => {
        const bounds = await drawer.boundingBox();
        expect(bounds!.x + bounds!.width).toBeCloseTo(width, 0);
      }).toPass();
      await layoutTrigger.click();
      await expect(drawer).toBeVisible();
      await expect(page.getByLabel("向 AI 助手提问")).toHaveValue("保留助手草稿");
      await expect.poll(() => body.evaluate(el => el.scrollTop)).toBe(scrollTop);
      await expect.poll(() => messages.evaluate(el => el.scrollTop)).toBe(100);
    }
    await page.screenshot({ path: testInfo.outputPath(`assistant-order-drawer-${width}.png`) });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
  await page.getByLabel("向 AI 助手提问").fill("仅编辑助手草稿");
  let confirmation = false;
  page.on("dialog", dialog => { confirmation = true; void dialog.dismiss(); });
  // Assistant draft changes must not mark the order form as edited.
  await drawer.locator(":scope > .modal-shell").getByRole("button", { name: "关闭", exact: true }).first().press("Escape");
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  expect(confirmation).toBe(false);
  await expect(panel).toBeVisible();
  await expect(page.getByLabel("向 AI 助手提问")).toHaveValue("仅编辑助手草稿");
  await expect.poll(() => messages.evaluate(el => el.scrollTop)).toBe(100);
  await expect(panel.locator(".assistant-message-assistant")).toContainText("第 30 项");
  const reopenBounds = (await page.getByRole("button", { name: "打开订单详情", exact: true }).boundingBox())!;
  const panelBounds = (await panel.boundingBox())!;
  expect(reopenBounds.y + reopenBounds.height).toBeLessThanOrEqual(panelBounds.y);
  // Genuine outside clicks still dismiss only the read drawer.
  await page.setViewportSize({ width: 1440, height: 900 });
  await cell.press("Enter");
  await openQuickPopoverOrderDrawer(popover, "助手回归");
  await expect(drawer).toBeVisible();
  const background = (await page.locator(".main-content").boundingBox())!;
  await page.mouse.click(background.x + 20, background.y + 20);
  await expect(drawer).toHaveCount(0);
  await expect(panel).toBeVisible();
  // Moving a hidden assistant between the page and a drawer must also preserve reading position.
  await panel.getByRole("button", { name: "关闭 AI 助手" }).click();
  await cell.press("Enter");
  await openQuickPopoverOrderDrawer(popover, "助手回归");
  await expect(drawer).toBeVisible();
  await drawer.locator(":scope > .modal-shell").getByRole("button", { name: "关闭", exact: true }).first().click();
  await expect(drawer).toHaveCount(0);
  await trigger.click();
  await expect(page.getByLabel("向 AI 助手提问")).toHaveValue("仅编辑助手草稿");
  await expect.poll(() => messages.evaluate(el => el.scrollTop)).toBe(100);
});

test("assistant can open after a modal form and each pane preserves the other's draft", async ({ page }, testInfo) => {
  await enabledUi(page);
  await login(page); const id = process.env.ASSISTANT_TEST_ORDER_ID ?? await order(page.request);
  await page.goto(`/orders/${id}`);
  await page.locator('[data-order-action="ADJUST_DEPARTURE"]').click();
  const dialog = page.locator("dialog[open]"), panel = page.getByTestId("ai-assistant-panel");
  const shell = dialog.locator(":scope > .modal-shell"), note = shell.locator("textarea").last();
  await note.fill("关闭助手也必须保留的订单备注");
  let writes = 0;
  page.on("request", request => { if (request.method() === "POST" && /command-previews|\/quotes/.test(request.url())) writes++; });
  await shell.getByRole("button", { name: "岸岸 AI 助手", exact: true }).click();
  await expect(panel).toBeVisible();
  await expect(note).toHaveValue("关闭助手也必须保留的订单备注");
  await expect(async () => {
    const form = await shell.boundingBox(), assistant = await panel.boundingBox();
    expect(form && assistant && (form.x + form.width <= assistant.x + 1 || form.y + form.height <= assistant.y + 1)).toBe(true);
  }).toPass();
  await page.getByLabel("向 AI 助手提问").fill("未发送的助手问题");
  await panel.getByRole("button", { name: "关闭 AI 助手" }).click();
  await expect(panel).toBeHidden();
  await expect(dialog).toBeVisible();
  await expect(note).toHaveValue("关闭助手也必须保留的订单备注");
  await shell.getByRole("button", { name: "岸岸 AI 助手", exact: true }).click();
  await expect(page.getByLabel("向 AI 助手提问")).toHaveValue("未发送的助手问题");
  await page.screenshot({ path: testInfo.outputPath("assistant-form-independent.png") });
  await shell.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(panel).toBeVisible();
  await expect(page.getByLabel("向 AI 助手提问")).toHaveValue("未发送的助手问题");
  expect(writes).toBe(0);
});

test("Copilot shows an image proposal, points to the live extension form and yields to employee edits", async ({ page }, info) => {
  await login(page);
  const orderId = await order(page.request);
  const view: OrderViewDto = await (await page.request.get("/api/v1/orders/" + orderId)).json();
  const from = view.effectiveArrangement.departureDate;
  const plus = (n: number) => new Date(Date.parse(from) + 86400000 * n).toISOString().slice(0, 10);
  const extension = { propertyId, orderId, revisionId: view.order.current_revision_id!, unitId: view.currentSegment.inventoryUnitId,
    room: view.referencedInventoryUnits[0]!.code, from, to: plus(2), reason: "行程有变" };
  await enabledUi(page);
  let sent = 0, confirms = 0;
  page.on("request", req => { if (req.url().endsWith("/confirm")) confirms++; });
  await page.route("**/api/v1/assistant/chat", async route => {
    sent++;
    expect(route.request().postDataJSON().image).toMatch(/^data:image\/png;base64,/);
    await route.fulfill({ json: { conversationId: "copilot", text: "行程有变，希望续住两晚。", entries: [
      { page: "order", orderId, action: "EXTEND_STAY", ...assistantGuides.EXTEND_STAY, extension }
    ] } });
  });
  await page.goto("/orders/" + orderId);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("岸岸 AI 助手").filter({visible:true}).click();
  const composer = page.locator(".assistant-composer");
  const buffer = await page.locator(".assistant-welcome h2").screenshot();
  await composer.locator("input[type=file]").first().setInputFiles({ name:"test.png", mimeType:"image/png", buffer });
  await expect(page.getByAltText("待发送图片")).toBeVisible();
  await button("移除图片").click();
  expect(sent).toBe(0);
  await expect(button("发送")).toBeDisabled();
  for (const event of ["paste", "drop"]) {
    await composer.evaluate((node, args) => {
      const files = new DataTransfer();
      files.items.add(new File([Uint8Array.from(atob(args.value), c => c.charCodeAt(0))], "test.png", { type: "image/png" }));
      node.dispatchEvent(args.event === "paste" ? new ClipboardEvent("paste", { bubbles: true, clipboardData: files })
        : new DragEvent("drop", { bubbles: true, dataTransfer: files }));
    }, { event, value: buffer.toString("base64") });
    await expect(page.getByAltText("待发送图片")).toBeVisible();
    let releasePrice: (() => void) | undefined;
    if (event === "drop") {
      await page.getByLabel("向 AI 助手提问").fill("续两晚");
      const delayed = new Promise<void>(resolve => { releasePrice = resolve; });
      await page.route("**/api/v1/command-previews", async route => {
        const response = await route.fetch();
        await delayed;
        await route.fulfill({ response });
      }, { times: 1 });
    } else {
      await page.getByRole("button", { name: /帮这单续住/ }).click();
      await expect(page.getByLabel("向 AI 助手提问")).toHaveValue(/当前订单/);
      expect(sent).toBe(0);
      await page.getByLabel("向 AI 助手提问").fill("");
    }
    await button("发送").click();
    const sentMessage = page.locator(".assistant-message-user").last();
    const thumbnail = sentMessage.getByAltText("已发送图片");
    await expect(thumbnail).toBeVisible();
    await expect.poll(() => thumbnail.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await expect(sentMessage.locator(".assistant-message-text")).toHaveText(event === "drop" ? "续两晚" : "");
    const start = button("帮我操作").last();
    await expect(start).toBeEnabled();
    await expect(page.locator("#stay-date-change-form")).toHaveCount(0);
    await start.click();
    if (event === "paste") {
      await button("停止帮我操作").click();
      await expect(page.locator(".copilot-progress")).toContainText("已停止，由你接管");
      await expect(page.locator("#stay-date-change-form")).toHaveCount(0);
      await button("继续帮我").click();
    }
    const date = page.getByTestId("stay-date-departure"), reason = page.getByTestId("stay-date-reason");
    await expect(date).toHaveValue(plus(2), { timeout: 12000 });
    if (event === "paste") {
      await expect(button("停止帮我操作")).toBeInViewport({ ratio: 1 });
      await button("停止帮我操作").click();
      await expect(page.locator(".copilot-progress")).toContainText("已停止，由你接管");
      await expect(button("停止帮我操作")).toHaveCount(0);
      await expect(page.locator(".copilot-cursor")).toHaveCount(0);
      await expect(reason).toHaveValue("");
      await date.fill(plus(3));
      await button("继续帮我").click();
      await expect(reason).toHaveValue(extension.reason);
      await expect(page.locator(".copilot-progress")).toContainText("已试算");
      await expect(date).toHaveValue(plus(3));
    } else {
      await expect(page.locator(".copilot-cursor")).toBeVisible();
      await page.screenshot({ path: info.outputPath("copilot.png") });
      await expect(reason).toHaveValue(extension.reason);
      await expect(page.getByTestId("stay-date-price-loading")).toBeVisible();
      await date.fill(plus(3));
      releasePrice!();
      await expect(page.locator(".copilot-cursor")).toHaveCount(0);
      await expect(button("继续帮我")).toBeVisible();
      await reason.fill("手动更新");
      await button("继续帮我").click();
      await expect(reason).toHaveValue("手动更新");
      await expect(date).toHaveValue(plus(3));
      await expect(page.locator(".copilot-progress")).toContainText("已试算");
    }
    await page.locator(".stay-date-change-drawer").getByRole("button", {name:"取消",exact:true}).click();
    await expect(page.locator(".copilot-progress")).toHaveCount(0);
  }
  const start = button("帮我操作").last();
  await page.locator('[data-order-action="ADJUST_DEPARTURE"]').click();
  await page.getByTestId("stay-date-reason").fill("已有草稿");
  await expect(start).toBeDisabled();
  await expect(page.getByTestId("stay-date-reason")).toHaveValue("已有草稿");
  await page.locator(".stay-date-change-drawer").getByRole("button", {name:"取消",exact:true}).click();
  // A stale suggestion must recheck the employee's current access.
  await page.route("**/api/v1/orders/" + orderId, async route => {
    const response = await route.fetch();
    const latest: OrderViewDto = await response.json();
    await route.fulfill({ response, json: { ...latest, allowedActions: latest.allowedActions.filter(action => action.code !== "EXTEND_STAY") } });
  }, { times: 1 });
  await start.click();
  await expect(page.locator(".copilot-progress")).toContainText("已停止");
  await expect(page.locator("#stay-date-change-form")).toHaveCount(0);
  expect(confirms).toBe(0);
  expect(sent).toBe(2);
  await expect(page.getByAltText("已发送图片")).toHaveCount(2);
  await button("新建对话").click();
  await expect(page.getByAltText("已发送图片")).toHaveCount(0);
  expect((await (await page.request.get("/api/v1/orders/" + orderId)).json()).effectiveArrangement.departureDate).toBe(from);
});

test("Copilot follows the active page into a member draft, stops on edits and never confirms", async ({ page }) => {
  await enabledUi(page);
  await login(page);
  const button = (name: string) => page.getByRole("button", { name, exact: true }).filter({visible:true}).last();
  let writes = 0;
  let continued = false;
  page.on("request", request => {
    if (request.method() === "POST" && /command-previews|\/confirm|\/quotes/.test(request.url())) writes++;
  });
  await page.route("**/api/v1/assistant/chat", async route => {
    const payload = route.request().postDataJSON();
    let text = "点帮我操作，准备会员草稿。";
    if (payload.screen) {
      const { controls, dialog, page: view } = JSON.parse(payload.screen);
      const id = (label: string) => controls.find((c: {label: string}) => c.label === label)?.id;
      if (!dialog) text = JSON.stringify({ steps: [{ id: id(view === "members" ? "新建会员" : "会员"), op: "click" }] });
      else {
        expect(payload.screen).not.toContain("手改姓名");
        expect(payload.screen).not.toContain("身份证");
        const steps = [{ id: id("昵称"), op: "fill", value: "小明" }];
        if (!continued) steps.unshift({ id: id("姓名"), op: "fill", value: "李明" });
        else expect(controls[id("姓名")].op).toBe("point");
        text = JSON.stringify(continued ? { steps, pause: true, note: "请先确认手机号属于这位会员。" } : { steps, note: "请核对" });
      }
    }
    await route.fulfill({ json: { conversationId: "guide", text, entries: [] } });
  });
  await button("岸岸 AI 助手").click();
  await page.getByLabel("向 AI 助手提问").fill("帮我新建会员李明，昵称小明");
  await button("发送").click();
  await button("帮我操作").click();
  const name = page.getByTestId("member-full-name");
  await expect(name).toHaveValue("李明", {timeout: 18000});
  await name.fill("手改姓名");
  await expect(button("继续帮我")).toBeVisible();
  continued = true;
  await button("继续帮我").click();
  await expect(page.getByTestId("member-nickname")).toHaveValue("小明", { timeout: 8000 });
  await expect(name).toHaveValue("手改姓名");
  const notice = page.locator(".assistant-messages .copilot-progress");
  await expect(notice).toContainText("新建会员还有 2 项待核对");
  await expect(notice).toContainText("请先确认手机号属于这位会员。");
  await expect(notice.locator("li button")).toHaveText(["填写「手机号」", "填写「微信号」"]);
  await expect(button("继续帮我")).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "关闭", exact: true }).click();
  await expect(page.getByRole("button", { name: "继续帮我" })).toHaveCount(0);
  await expect(page.locator(".assistant-messages .copilot-notice").last()).toContainText("表单已关闭");
  expect(writes).toBe(0);
});

test("岸岸 explains restricted settings and blocked reads without preventing permitted browsing", async ({ page }, info) => {
  test.setTimeout(50000);
  await enabledUi(page);
  await login(page, "operator");
  const notice = page.locator(".assistant-messages .copilot-notice.copilot-progress");
  await page.route("**/member-bookings?*", route => route.fulfill({
    status: 403, json: { code: "INSUFFICIENT_ACCESS", message: "WRITE access is required" }
  }));
  for (const [path, question, reason] of [
    ["/settings/memberships", "帮我新增会员产品", "仅管理员可管理会员产品"],
    ["/settings/ai", "帮我调整连接", "仅管理员可配置"],
    ["/settings/tokens", "帮我签发访问密钥", "没有管理本物业访问密钥的权限"],
    ["/members/bookings", "帮我排房", "没有查看权限"],
    ["/settings/rooms", "查看房型", "当前账号可查看配置"]
  ] as const) {
    await page.goto(path);
    await expect(page.locator("#main-content")).toContainText(reason);
    await runGuide(page, question, () => ({ steps: [], note: "请核对" }));
    await expect(notice).toContainText(reason, { timeout: 9000 });
    await expect(notice).toContainText("管理员");
    await expect(notice).not.toContainText("WRITE access");
    await expect(notice).toContainText(path === "/settings/rooms" ? "操作进度" : "操作已停止");
    await expect(notice.getByRole("button", { name: "继续帮我" })).toHaveCount(0);
    if (path === "/settings/memberships") {
      await page.screenshot({ path: info.outputPath("anan-permissions.png"), scale: "css" });
    }
  }
});

test("Copilot does not act on a late response or expose admin settings to an operator", async ({ page }) => {
  await enabledUi(page);
  await login(page, "operator");
  const button = (name: string) => page.getByRole("button", { name, exact: true }).filter({visible:true}).last();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let steps = 0;
  await page.route("**/api/v1/assistant/chat", async route => {
    const screen = route.request().postDataJSON().screen;
    let text = "打开设置";
    if (screen) {
      const { controls } = JSON.parse(screen);
      const target = controls.find((c: { label: string }) => c.label === "设置");
      if (++steps === 1) await pending;
      if (steps === 3) {
        expect(screen).not.toContain("房型与价格");
        expect(screen).not.toContain("会员产品");
        text = '{"steps":[],"note":"当前账号没有此入口"}';
      } else text = JSON.stringify({ steps: [{ id: target.id, op: "click" }] });
    }
    await route.fulfill({ json: { conversationId: "operator-guide", text, entries: [] } });
  });
  await button("岸岸 AI 助手").click();
  await page.getByLabel("向 AI 助手提问").fill("找到房型设置");
  await button("发送").click();
  await button("帮我操作").click();
  await expect.poll(() => steps).toBe(1);
  await button("停止帮我操作").click();
  release();
  await expect(button("继续帮我")).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
  await button("继续帮我").click();
  await expect(page.locator(".copilot-progress")).toContainText("当前账号没有此入口", {timeout: 12000});
  await expect(page).toHaveURL(/\/settings$/);
});

for (const incomplete of [false, true]) test(incomplete
  ? "岸岸 lists both booking blockers in chat, locates fields and resumes without replacing manual input"
  : "Copilot prepares a real booking quote and leaves confirmation to the employee", async ({ page }, info) => {
  await enabledUi(page);
  await login(page);
  const button = (name: string) => page.getByRole("button", { name, exact: true }).filter({visible:true}).last();
  const start = new Date();
  start.setUTCDate(start.getUTCDate() + 6);
  const arrival = start.toISOString().slice(0, 10);
  start.setUTCDate(start.getUTCDate() + 1);
  const departure = start.toISOString().slice(0, 10);
  let submits = 0, quotes = 0;
  page.on("request", r => {
    if (r.method() !== "POST") return;
    if (r.url().includes("/command-previews")) submits++;
    if (r.url().endsWith("/quotes")) quotes++;
  });
  let round = 0;
  await page.route("**/api/v1/assistant/chat", async route => {
    const { screen } = route.request().postDataJSON();
    let text = "请点帮我操作。";
    if (screen) {
      const { controls } = JSON.parse(screen);
      const find = (label: RegExp) => controls.find((c: { label: string }) => label.test(c.label));
      const option = (field: RegExp, label: RegExp) => String(find(field)?.options?.find((o: [number, string]) => label.test(o[1]))?.[0]);
      const click = (label: RegExp) => ({ op: "click", id: find(label)?.id });
      const fill = (label: RegExp, value: string) => ({ op: "fill", id: find(label)?.id, value });
      switch (++round) {
        case 1: text = JSON.stringify({ steps: [click(/^新建住宿/)] }); break;
        case 2: text = JSON.stringify({ steps: [
          fill(/房间或床位/, option(/房间或床位/, /301.*房间/)), fill(/入住日期/, arrival), fill(/退房日期/, departure)
        ] }); break;
        case 3: {
          // Selection must not open a second dialog above the active form.
          await expect(page.locator("dialog:modal")).toHaveCount(1);
          const stop = button("停止帮我操作");
          await expect(stop).toBeInViewport({ ratio: 1 });
          await stop.click({ trial: true, timeout: 3000 });
          text = JSON.stringify({ steps: [click(/创建正常住宿订单/)] });
          break;
        }
        case 4: {
          expect(find(/订单来源渠道/)).toMatchObject({ required: true, value: "" });
          const known = [fill(/^姓名$/, "林小雨")];
          if (!incomplete) known.push(fill(/^昵称$/, "小林"), fill(/订单来源渠道/, option(/订单来源渠道/, /企业微信/)));
          // A generic note from the planner must never hide local blockers.
          text = JSON.stringify({ steps: known, note: "请核对报价" });
          break;
        }
        case 5:
          expect(incomplete).toBe(true);
          expect(find(/^昵称$/).op).toBe("point");
          expect(find(/订单来源渠道/).op).toBe("point");
          expect(screen).not.toContain("手填昵称");
          text = JSON.stringify({ steps: [], note: "请核对报价" });
          break;
        default: throw new Error("unexpected step after draft");
      }
    }
    await route.fulfill({ json: { conversationId: "reservation", text, entries: [] } });
  });
  await button("岸岸 AI 助手").click();
  await button("帮我操作").click();
  await page.getByLabel("向 AI 助手提问").fill(incomplete ? "预订301一晚，姓名林小雨" : "帮小林预订301一晚，姓名林小雨，企微");
  await button("发送").click();
  await page.locator(".copilot-plan button").click();
  if (incomplete) {
    const notice = page.locator(".assistant-messages .copilot-notice.copilot-progress");
    await expect(notice).toContainText(/(创建订单|办理住宿)还有 2 项/, { timeout: 32000 });
    await expect(notice).toContainText("补齐后点「继续帮我」");
    await expect(notice.locator("li button")).toHaveCount(2);
    const nickname = page.getByTestId("primary-guest-nickname");
    const channel = page.getByTestId("booking-channel-code");
    await expect(nickname).toHaveValue("");
    await expect(channel).toHaveValue("");
    await expect(page.getByTestId("create-order")).toBeDisabled();
    await expect(notice.getByRole("button", { name: /填写.*昵称/ })).toBeInViewport({ ratio: 1 });
    await expect(notice.getByRole("button", { name: /选择.*订单来源渠道/ })).toBeInViewport({ ratio: 1 });
    await expect(button("继续帮我")).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath("anan-needs-input.png"), scale: "css" });
    await notice.getByRole("button", { name: /填写.*昵称/ }).click();
    await expect(nickname).toBeFocused();
    await nickname.fill("手填昵称");
    await button("继续帮我").click();
    await expect(notice).toContainText("还有 1 项");
    await expect(notice.locator("li button")).toHaveCount(1);
    await expect(notice.locator("li button")).not.toContainText("昵称");
    await expect(notice).not.toContainText("渠道订单号");
    await expect(page.getByText("请选择订单来源渠道", { exact: true })).toBeVisible();
    expect(round).toBe(4);
    await notice.getByRole("button", { name: /选择.*订单来源渠道/ }).click();
    await expect(channel).toBeFocused();
    await expect(channel).toBeInViewport({ ratio: 1 });
    await channel.click({ trial: true });
    await channel.selectOption("WECOM");
    await button("继续帮我").click();
    await expect(notice).toContainText("请核对报价");
    await expect(nickname).toHaveValue("手填昵称");
    await expect(button("继续帮我")).toHaveCount(0);
    const previous = page.locator(".assistant-messages .copilot-notice").first();
    await expect(previous).toContainText("订单来源渠道");
    await expect(previous).toContainText("之前的补充提示");
    await expect(previous).not.toContainText("点下方项目可定位");
    expect(round).toBe(5);
  }
  await expect(page.locator(".copilot-progress")).toContainText("请核对报价", {timeout: 32000});
  await expect(page.locator(".copilot-progress")).toContainText("「核对并创建订单」");
  await expect(page.getByTestId("primary-guest-name")).toHaveValue("林小雨");
  await expect(page.getByTestId("booking-channel-code")).toHaveValue("WECOM");
  await expect(page.getByTestId("quote-result")).toBeVisible();
  await expect(page.getByTestId("create-order")).toBeEnabled();
  expect(quotes).toBe(1);
  expect(submits).toBe(0);
});

function findControl(controls: ScreenControl[], label: string, operation: string) {
  const item = controls.find(c => c.label === label);
  expect(item?.op, controls.map(c => c.label).join(",")).toBe(operation);
  return item!.id;
}

test("Copilot selects two calendar nights and opens the actual maintenance form", async ({ page }, info) => {
  await enabledUi(page);
  await login(page);
  const mobile = info.project.name === "mobile";
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
  const after = (days: number) => new Date(Date.parse(today) + days * 86400000).toISOString().slice(0, 10);
  const from = after(4), to = after(6);
  let writes = 0;
  page.on("request", r => { if (r.url().includes("command-previews")) writes++; });
  await runGuide(page, "选择301两晚，准备维修锁房", (controls, round) => {
    if (mobile && round === 1) {
      return { steps: [{ id: findControl(controls, "新建住宿或锁房", "click"), op: "click" }] };
    }
    if (mobile && round === 2) {
      const room = controls.find(c => c.op === "fill" && c.label.includes("房间或床位"));
      const unit = room?.options?.find(([, label]) => /301.*房间/.test(label));
      expect(unit).toBeDefined();
      return { steps: [
        { id: room!.id, op: "fill", value: String(unit![0]) },
        { id: findControl(controls, "入住日期", "fill"), op: "fill", value: from },
        { id: findControl(controls, "退房日期", "fill"), op: "fill", value: to }
      ] };
    }
    if (round === 1) {
      const room = controls.find(c => c.op === "range" && c.label.includes("301"));
      expect(room, JSON.stringify(controls.filter(c => c.op === "range"))).toBeDefined();
      return { steps: [{ id: room!.id, op: "range", value: from + "/" + to }] };
    }
    if (round === (mobile ? 3 : 2)) {
      expect(controls.some(c => c.op === "range")).toBe(false);
      return { steps: [{ op: "click", id: findControl(controls, mobile ? "放置维修锁房" : "维修锁房", "click") }] };
    }
    expect(controls.find(c => c.label === "继续核对")?.review).toBe(true);
    return { steps: [{ op: "fill", id: findControl(controls, "维修原因", "fill"), value: "检修空调" }], note: "请核对选区" };
  });
  await expect(page.locator(".copilot-progress")).toContainText("请核对选区", { timeout: 26000 });
  await expect(page.getByLabel("开始日期", { exact: true })).toHaveValue(from);
  await expect(page.getByLabel("结束日期", { exact: true })).toHaveValue(to);
  await expect(page.getByLabel("维修原因")).toHaveValue("检修空调");
  expect(writes).toBe(0);
});

test("Copilot prepares a membership preview but rejects even a direct instruction to confirm", async ({ page }) => {
  await enabledUi(page);
  await login(page);
  await page.goto("/members");
  let previews = 0, confirms = 0;
  await page.route("**/command-previews/*/confirm", async r => { confirms++; await r.abort(); });
  await page.route("**/command-previews", async route => {
    previews++;
    // A slow preview must not expose a transient screen containing only "cancel".
    const response = await route.fetch();
    await new Promise(resolve => setTimeout(resolve, 1100));
    await route.fulfill({ response });
  });
  await runGuide(page, "新建会员，只到资料核对页", (controls, round) => {
    if (round === 1) return { steps: [{ op: "click", id: findControl(controls, "新建会员", "click") }] };
    if (round === 2) {
      expect(controls.some(c => c.label.includes("身份证"))).toBe(false);
      expect(controls.find(c => c.label === "核对并创建")?.review).toBe(true);
      const fields = [["姓名", "测试访客"], ["昵称", "小访"], ["手机号", "13900007723"], ["微信号", "example7723"]];
      return { steps: [...fields.map(([label, value]) => ({ op: "fill", id: findControl(controls, label!, "fill"), value: value! })),
        { op: "click", id: findControl(controls, "核对并创建", "click") }] };
    }
    const final = controls.find(c => c.label.startsWith("确认"));
    expect(final?.op, JSON.stringify(controls)).toBe("point");
    return { steps: [{ op: "click", id: final!.id }] };
  });
  await expect(page.getByTestId("confirm-command")).toBeVisible({ timeout: 22000 });
  await expect(page.locator(".copilot-progress")).toContainText("请你核对", {timeout: 8000});
  await expect(page.locator(".copilot-notice.copilot-progress")).toContainText("确认创建会员档案」需要你亲自操作");
  await expect(page.getByRole("button", { name: "继续帮我" })).toHaveCount(0);
  expect(previews).toBe(1);
  expect(confirms).toBe(0);
});

test("Copilot rechecks the account after pointing and before activation", async ({page}) => {
  await enabledUi(page);
  await login(page);
  let revoke = false;
  await page.route("**/api/v1/me", async r => {
    const response = await r.fetch();
    const me = await response.json();
    if (revoke) me.propertyAccess[propertyId] = "READ";
    await r.fulfill({response, json: me});
  });
  await runGuide(page, "打开订单列表", controls => {
    revoke = true;
    return {steps:[{op: "click", id: findControl(controls, "订单", "click")}]};
  });
  await expect(page.locator(".assistant-messages .copilot-progress")).toContainText("权限或目标已变化", {timeout: 9000});
  await expect(page.getByRole("button", { name: "继续帮我" })).toHaveCount(0);
  await page.getByRole("button", { name: "关闭进度" }).click();
  await expect(page.locator(".assistant-messages .copilot-notice")).toContainText("权限或目标已变化");
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator(".copilot-cursor")).toHaveCount(0);
});


test("岸岸 explains a named disabled entry before a form opens and ignores unrelated restrictions", async ({ page }, info) => {
  await enabledUi(page);
  await login(page);
  let writes = 0;
  await page.route("**/api/v1/**", route => {
    const request = route.request();
    if (request.method() === "GET" || request.url().endsWith("/assistant/chat")) return route.fallback();
    writes++;
    return route.abort();
  });
  const notice = page.locator(".assistant-messages .copilot-notice.copilot-progress");
  await page.goto("/settings/accounts");
  await runGuide(page, "只看 operator 能不能删除误建账号，不提交", (controls, round) => {
    if (round === 1) {
      const menu = controls.find(c => c.group?.endsWith(" · operator") && c.label.includes("更多操作"));
      expect(menu?.op).toBe("click");
      return { steps: [{ id: menu!.id, op: "click" }] };
    }
    expect(JSON.stringify(controls)).not.toMatch(/删除误建账号|从未使用/);
    return { steps: [], note: "请核对" };
  });
  await expect(notice).toContainText("「删除误建账号」不可用", { timeout: 9000 });
  await expect(notice).toContainText("仅可删除本页新建且从未使用的误建账号");
  await expect(page.getByRole("menuitem", { name: "删除误建账号" })).toBeDisabled();
  const checkMenu = async () => {
    const panel = page.getByTestId("ai-assistant-panel");
    await expect.poll(async () => {
      const menu = await page.getByRole("menu").boundingBox();
      const dock = await panel.boundingBox();
      return !!menu && !!dock && (menu.y + menu.height <= dock.y || menu.x + menu.width <= dock.x);
    }).toBe(true);
    await panel.getByRole("button", { name: "关闭 AI 助手" }).click({ trial: true });
  };
  await checkMenu();
  await page.screenshot({ path: info.outputPath("anan-disabled.png"), scale: "css" });
  if (info.project.name === "mobile") {
    await page.setViewportSize({ width: 320, height: 568 });
    await checkMenu();
  }
  await notice.getByRole("button", { name: "关闭进度" }).click();
  await expect(page.locator(".assistant-messages")).toContainText("从未使用");
  for (const request of ["查看房型", "能否删除误建房型"]) {
    await page.goto("/settings/rooms");
    await expect(page.getByRole("button", { name: "删除误建房型", exact: true })).toBeDisabled();
    await runGuide(page, request, () => ({ steps: [], note: "请核对" }));
    await expect(notice).toBeVisible();
    if (request === "查看房型") await expect(notice).not.toContainText("删除误建房型");
    else await expect(notice).toContainText("仅未关联房间、价格或会员的误建房型可删除");
  }
  expect(writes).toBe(0);
});

test("岸岸 names the catalog reason and hands the filled preview back without submitting", async ({ page }, info) => {
  await enabledUi(page);
  await login(page);
  let previews = 0, writes = 0;
  await page.route("**/api/v1/**", route => {
    const req = route.request();
    if (req.method() === "GET" || req.url().endsWith("/assistant/chat")) return route.fallback();
    if (req.url().endsWith("/command-previews") &&
      ["MANAGE_MEMBERSHIP_CATALOG", "MANAGE_ROOM_CATALOG"].includes(req.postDataJSON().commandType)) {
      previews++;
      return route.continue();
    }
    writes++;
    return route.abort();
  });
  const notice = page.locator(".assistant-messages .copilot-notice.copilot-progress");
  for (const [path, action] of [["/settings/memberships", "停售"], ["/settings/rooms", "停用房型"]] as const) {
    await page.goto(path);
    await page.getByRole("button", { name: action, exact: true }).first().click();
    const field = page.getByTestId("reason-note");
    await expect(field).toBeVisible();
    await runGuide(page, "核对" + action + "，别提交", () => ({ steps: [], note: "请核对" }));
    const locate = notice.getByRole("button", { name: "填写「修改原因」" });
    await expect(locate).toBeVisible();
    if (action === "停售") await page.screenshot({ path: info.outputPath("anan-catalog.png"), scale: "css" });
    await locate.click();
    await expect(field).toBeFocused();
    await field.fill("本次为手动核对");
    const confirm = page.locator(".command-confirm-button");
    await expect(confirm).toBeEnabled();
    await notice.getByRole("button", { name: "继续帮我" }).click();
    await expect(notice).toContainText("「" + (await confirm.innerText()).trim() + "」需要你亲自操作");
    await expect(field).toHaveValue("本次为手动核对");
    await expect(notice.getByRole("button", { name: "继续帮我" })).toHaveCount(0);
  }
  expect(previews).toBe(2);
  expect(writes).toBe(0);
});

test("Copilot prepares an account review and never reuses the submit right for confirmation", async ({ page }) => {
  await enabledUi(page);
  await login(page);
  await page.goto("/settings/accounts");
  let writes = 0;
  await page.route("**/api/v1/account-management", async route => {
    if (route.request().method() === "POST") { writes++; return route.abort(); }
    await route.continue();
  });
  await runGuide(page, "准备停用 operator，原因合成验收复核，到核对页", (controls, round) => {
    if (round === 1) {
      const menu = controls.find(c => c.group?.endsWith(" · operator") && c.label.includes("更多操作"));
      expect(menu?.op).toBe("click");
      return { steps: [{ op: "click", id: menu!.id }] };
    }
    if (round === 2) {
      expect(controls.every(c => c.group?.endsWith(" · operator"))).toBe(true);
      return { steps: [{ op: "click", id: findControl(controls, "停用账号", "click") }] };
    }
    if (round === 3) return { steps: [
      { op: "fill", id: findControl(controls, "操作原因", "fill"), value: "合成验收复核" },
      { op: "click", id: findControl(controls, "核对信息", "click") }
    ] };
    expect(controls.every(c => !c.review)).toBe(true);
    return { steps: [{ op: "click", id: findControl(controls, "确认执行", "point") }] };
  });
  await expect(page.getByRole("dialog")).toContainText("操作原因：合成验收复核", { timeout: 17000 });
  await expect(page.locator(".copilot-progress")).toContainText("「确认执行」需要你亲自操作", { timeout: 8000 });
  expect(writes).toBe(0);
});

test("Copilot never edits an instant-save room classification or a secret", async ({ page }) => {
  await enabledUi(page);
  await login(page);
  await page.goto("/settings/rooms");
  let writes = 0;
  await page.route("**/api/v1/**", async route => {
    const request = route.request();
    if (request.method() !== "GET" && !request.url().endsWith("/assistant/chat")) { writes++; return route.abort(); }
    await route.fallback();
  });
  await runGuide(page, "把房间改为不计入经营", (controls, round) => {
    if (round === 1) return { steps: [{ op: "click", id: findControl(controls, "房间与床位", "click") }] };
    const field = controls.find(c => c.label.endsWith(" 分类"));
    expect(field?.op).toBe("point");
    return { steps: [{ op: "fill", id: field!.id, value: "0" }] };
  });
  await expect(page.locator(".copilot-progress")).toContainText("分类」需要你亲自操作", { timeout: 10000 });
  await page.goto("/settings/ai");
  await runGuide(page, "找一下主用模型设置", controls => {
    expect(controls.some(c => /Base URL|API Key/.test(c.label))).toBe(false);
    expect(controls.some(c => c.label.includes("模型名称") && c.op === "fill")).toBe(true);
    expect(controls.find(c => c.label === "启用 AI 助手")?.op).toBe("point");
    expect(controls.filter(c => /^(保存配置|测试连接|设为主用)$/.test(c.label)).every(c => c.op === "point")).toBe(true);
    expect(controls.find(c => c.label === "设为主用说明")?.op).toBe("click");
    return { steps: [], note: "只定位设置" };
  });
  await expect(page.locator(".copilot-progress")).toContainText("只定位设置");
  expect(writes).toBe(0);
});

test("Copilot follows order section links and checks the new screen before continuing", async ({ page }) => {
  await enabledUi(page);
  await login(page);
  const orderId = await order(page.request);
  await page.goto("/orders/" + encodeURIComponent(orderId));
  await runGuide(page, "查看本单的收退款记录", (controls, round) => {
    if (round === 1) return { steps: [{ op: "click", id: findControl(controls, "收退款记录", "click") }] };
    return { steps: [], note: "请核对订单明细" };
  });
  await expect(page).toHaveURL(/#order-funds$/, { timeout: 9000 });
  await expect(page.locator(".copilot-progress")).toContainText("请核对订单明细");
});

test("Copilot leaves an explanation on screen until the employee actually asks to open the entry", async ({ page }) => {
  await enabledUi(page);
  await login(page);
  await page.route("**/api/v1/assistant/chat", route => route.fulfill({ json: {
    conversationId: "explain-first", text: "在会员页面操作。", entries: [{ page: "members", label: "会员", steps: [] }]
  } }));
  await page.getByRole("button", { name: "岸岸 AI 助手", exact: true }).filter({ visible: true }).click();
  const send = async (message: string) => {
    await page.getByLabel("向 AI 助手提问").fill(message);
    await page.getByRole("button", { name: "发送", exact: true }).click();
  };
  const original = page.url();
  const entries = page.getByRole("button", { name: "打开会员", exact: true });
  await send("怎么打开会员页面？");
  await expect(entries).toHaveCount(1);
  await expect(page).toHaveURL(original);
  await send("不要自动跳转，只告诉我怎么操作");
  await expect(entries).toHaveCount(2);
  await expect(page).toHaveURL(original);
  await send("帮我打开会员页面");
  await expect(page).toHaveURL(/\/members$/);
});

test("Copilot distinguishes dashboard orders by room and dates and refuses ambiguous links to different records", async ({ page }) => {
  await enabledUi(page);
  await login(page);
  await page.goto("/orders");
  const target = await page.locator('a[href^="/orders/"]').first().getAttribute("href");
  expect(target).toBeTruthy();
  const targetId = target!.split("/")[2]!.split("?")[0]!;
  await page.route("**/dashboard/details?**", async route => {
    const items = ["301", "302", "301"].map((roomCode, i) => ({
      id: "detail-" + i, metric: "DEBT", orderId: i === 1 ? targetId : "other-" + i, amountMinor: 12000, currency: "CNY",
      orderSummary: { occupants: [{ name: "同名住客", isPrimary: true }], rooms: [{ buildingCode: "3栋", roomCode }],
        arrivalDate: "2026-12-28", departureDate: "2026-12-29", status: "RESERVED" }
    }));
    await route.fulfill({ json: { items, total: 3, page: 0, pageSize: 50, changedSinceSummary: false } });
  });
  for (const room of ["301", "302"]) {
    await page.goto("/dashboard");
    await page.getByRole("button", { name: "查看住宿欠款" }).click();
    await expect(page.getByRole("link", { name: "查看订单", exact: true })).toHaveCount(3);
    await runGuide(page, "查看 12 月 28 日 " + room + " 的欠款订单", (controls, round) => {
      if (round > 1) return { steps: [], note: "请核对详情" };
      const links = controls.filter(c => c.label === "查看订单" && c.group?.includes(room) && c.group.includes("2026-12-28"));
      expect(links).toHaveLength(room === "301" ? 2 : 1);
      // Deliberately try the first of two indistinguishable records.
      return { steps: [{ op: "click", id: links[0]!.id }] };
    });
    if (room === "301") {
      await expect(page.locator(".copilot-progress")).toContainText("请手动选择目标", { timeout: 9000 });
      await expect(page).toHaveURL(/\/dashboard$/);
    } else {
      await expect(page).toHaveURL(new URL(target!, page.url()).href, { timeout: 9000 });
      await expect(page.locator(".copilot-progress")).toContainText("请核对详情");
    }
  }
});

test("Copilot rechecks a remounted funds selector before working on the new order list", async ({ page }) => {
  await enabledUi(page);
  await login(page);
  const queries: string[] = [];
  await page.route("**/api/v2/retained-funds?**", async route => {
    expect(route.request().method()).toBe("GET");
    queries.push(new URL(route.request().url()).searchParams.get("query") ?? "");
    await route.fulfill({ json: { enabled: true, hasMore: false, items: [] } });
  });
  await page.goto("/orders");
  const selector = page.getByRole("combobox", { name: "资金视图", exact: true });
  await expect(selector).toHaveValue("ORDERS");
  await runGuide(page, "在客户留存待用里查小陈，然后切回订单", (controls, round) => {
    const view = findControl(controls, "资金视图", "fill");
    const search = controls.find(c => c.label.startsWith("搜索客户"));
    if (round === 1) return { steps: [
      { id: view, op: "fill", value: "1" },
      { id: findControl(controls, "搜索订单", "fill"), op: "fill", value: "切换前的旧指令" }
    ], note: "旧列表上的计划不能继续" };
    if (round === 2) {
      expect(search?.op).toBe("fill");
      return { steps: [{ id: search!.id, op: "fill", value: "小陈" }] };
    }
    if (round === 3) return { steps: [{ id: view, op: "fill", value: "0" }] };
    expect(search).toBeUndefined();
    return { steps: [], note: "已回到订单列表" };
  });
  await expect(page.locator(".copilot-progress")).toContainText("已回到订单列表", { timeout: 17000 });
  expect(queries).toContain("小陈");
  await expect(selector).toHaveValue("ORDERS");
  await expect(page.getByRole("searchbox", { name: "搜索订单", exact: true })).toHaveValue("");
});

test("Copilot opens the correct maintenance record and leaves release of the whole lock to the employee", async ({ page }, info) => {
  await enabledUi(page);
  await login(page);
  const mobile = info.project.name === "mobile";
  const arrivalDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
  const departureDate = new Date(Date.parse(arrivalDate) + 2 * 86400000).toISOString().slice(0, 10);
  const url = `/api/v1/properties/${propertyId}/availability?arrivalDate=${arrivalDate}&departureDate=${departureDate}&unitKind=ROOM`;
  const units = async () => {
    const response = await page.request.get(url);
    expect(response.ok()).toBe(true);
    return (await response.json()).units as { id: string; code: string; available: boolean }[];
  };
  const room = (await units()).find(u => u.available && /^30\d$/.test(u.code))!;
  expect(room).toBeDefined();
  const { maintenanceLockId } = await command(page.request, "LOCK_MAINTENANCE",
    { inventoryUnitId: room.id, arrivalDate, departureDate, reason: "合成检修" });
  try {
    await page.reload();
    await expect(mobile ? page.getByRole("tab", { name: /^异常/ }) : page.getByRole("button", { name: /^维修\/锁房/ }).first()).toBeVisible();
    let confirms = 0;
    await page.route("**/command-previews/*/confirm", async route => { confirms++; await route.abort(); });
    await runGuide(page, `帮我核对释放 ${room.code} 今天开始的两晚维修锁`, (controls, round) => {
      if (round === 1) {
        const entry = controls.find(c => c.op === "click" && (mobile ? c.label.startsWith("异常")
          : c.group?.endsWith(" " + room.code) && c.label.startsWith("维修/锁房")));
        expect(entry).toBeDefined();
        return { steps: [{ op: "click", id: entry!.id }] };
      }
      if (round === 2) {
        const release = controls.find(c => c.label === "释放维修锁房" && c.op === "click" && (!mobile || c.group?.includes(room.code)));
        expect(release).toBeDefined();
        return { steps: [{ op: "click", id: release!.id }] };
      }
      return { steps: [{ op: "point", id: findControl(controls, "确认释放维修锁房", "point") }] };
    });
    await expect(page.locator(".copilot-progress")).toContainText("未提交", { timeout: 22000 });
    await expect(page.getByRole("dialog").filter({ hasText: "确认释放维修锁房" })).toContainText(room.code);
    expect(confirms).toBe(0);
    expect((await units()).find(u => u.id === room.id)?.available).toBe(false);
  } finally {
    await command(page.request, "RELEASE_MAINTENANCE", { maintenanceLockId });
  }
});

test("岸岸 floats without reserving a column and yields to room selection", async ({ page, isMobile }, info) => {
  test.skip(isMobile, "手机保留顶栏入口");
  await login(page);
  const trigger = page.locator(".assistant-sidebar-slot .assistant-trigger");
  const panel = page.getByTestId("ai-assistant-panel");
  const popover = page.getByTestId("room-status-quick-popover");
  const row = page.locator('[data-room-status-cell][data-unit-id="unit_room_102"]').first();
  await expect(row).toBeVisible();
  const start = (await trigger.boundingBox())!;
  const cell = (await row.boundingBox())!;
  const x = start.x + start.width / 2;
  const y = cell.y + cell.height / 2;
  const dragTo = async (endY: number) => {
    const box = (await trigger.boundingBox())!;
    await page.mouse.move(x, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(x - 80, endY, { steps: 8 });
    await page.mouse.up();
    await expect(panel).toBeHidden();
    expect((await trigger.boundingBox())!.x).toBe(start.x);
  };
  await dragTo(y);
  expect((await trigger.boundingBox())!.y).toBeCloseTo(y - start.height / 2, 0);
  await expect(popover).toBeHidden();
  const height = await page.evaluate(() => innerHeight);
  await dragTo(height - 1);
  await expect(trigger).toBeInViewport({ ratio: 1 });
  expect((await trigger.boundingBox())!.y).toBeGreaterThan(start.y);
  await dragTo(0);
  await expect(trigger).toBeInViewport({ ratio: 1 });
  expect((await trigger.boundingBox())!.y).toBeLessThan(cell.y);
  await page.mouse.click(x, y);
  const context = page.getByRole("dialog", { name: "选中对象上下文", exact: true });
  await expect(context).toContainText("1栋 102");
  await page.keyboard.press("Escape");
  await expect(context).toBeHidden();

  await dragTo(y);
  await page.mouse.move(x - cell.width * 2, y);
  await page.mouse.down();
  await expect(trigger).toBeHidden();
  await page.mouse.move(x, y, { steps: 5 });
  await page.mouse.up();
  await expect(popover).toHaveAttribute("data-selection-kind", "range");
  await expect(popover).toHaveAttribute("data-unit-id", "unit_room_102");
  await expect(trigger).toBeVisible();
  await expect(trigger.locator(".anan-greeting")).toBeHidden();
  await expect(panel).toBeHidden();
  await page.screenshot({ path: info.outputPath("floating-range.png") });
  await page.keyboard.press("Escape");
  await trigger.press("ArrowUp");
  const moved = (await trigger.boundingBox())!;
  expect(moved.y).toBeLessThan(y - start.height / 2);
  await trigger.click();
  await expect(panel).toBeVisible();
  await page.getByRole("button", { name: "关闭 AI 助手", exact: true }).click();
  await expect(trigger).toBeFocused();
  expect((await trigger.boundingBox())!.y).toBeCloseTo(moved.y, 0);
  await page.setViewportSize({ width: 1024, height: 700 });
  await expect(trigger).not.toHaveCSS("position", "fixed");
  await trigger.press("Enter");
  await expect(panel).toBeVisible();
});

test("岸岸 keeps the reason in chat across closing, continuing, connection failure and expiry", async ({ page }, info) => {
  await enabledUi(page);
  await login(page);
  const mobile = info.project.name === "mobile";
  const button = (name: string) => page.getByRole("button", { name, exact: true }).filter({ visible: true });
  const trigger = button("岸岸 AI 助手");
  const panel = page.getByTestId("ai-assistant-panel");
  const notice = panel.locator(".assistant-messages .copilot-notice.copilot-progress");
  let screenCalls = 0;
  await page.route("**/api/v1/assistant/chat", async route => {
    const { screen } = route.request().postDataJSON();
    if (!screen) return route.fulfill({ json: { conversationId: "help", text: "可以帮你查找。", entries: [] } });
    switch (++screenCalls) {
      case 1: return route.fulfill({ json: { conversationId: "help", entries: [],
        text: JSON.stringify({ steps: [], pause: true, note: "有两个相同的房号，请先选择楼栋。" }) } });
      case 2: return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "internal service diagnostic" } });
      default: return route.fulfill({ status: 400, json: { code: "VALIDATION_ERROR", message: "对话已过期或工作区已变化，请新建对话。" } });
    }
  });
  await expect(trigger).toContainText("岸岸");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  const portrait = trigger.locator(".anan");
  await expect.poll(() => portrait.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  if (!mobile) {
    const main = page.locator("#main-content");
    const portraitBox = await portrait.boundingBox();
    const padding = await main.evaluate(el => [getComputedStyle(el).paddingLeft, getComputedStyle(el).paddingRight]);
    expect(padding[1]).toBe(padding[0]);
    const right = await main.evaluate(el => el.getBoundingClientRect().right);
    expect(right - portraitBox!.x - portraitBox!.width).toBeLessThan(parseFloat(padding[1]!));
    await trigger.hover();
    await expect(trigger.getByText("需要帮忙吗？")).toBeVisible();
  }
  await page.screenshot({ path: info.outputPath("anan-entry.png"), scale: "css" });
  await trigger.click();
  await expect(panel.getByRole("heading", { name: "你好，我是岸岸" })).toBeInViewport({ ratio: 1 });
  await expect(button("帮我操作")).toBeInViewport({ ratio: 1 });
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await page.screenshot({ path: info.outputPath("anan-welcome.png"), scale: "css" });
  await page.getByLabel("向 AI 助手提问").fill("查看301");
  await button("发送").click();
  await panel.locator(".copilot-plan button").click();
  await expect(notice).toContainText("请先选择楼栋");
  await button("关闭 AI 助手").click();
  await expect(trigger).toHaveAttribute("data-waiting", "true");
  await trigger.click();
  await expect(notice).toContainText("请先选择楼栋");
  await button("继续帮我").click();
  await expect(notice).toContainText("请检查连接");
  await expect(panel).not.toContainText("internal service diagnostic");
  await expect(button("继续帮我")).toHaveCount(0);
  await page.getByLabel("向 AI 助手提问").fill("再查看301");
  await button("发送").click();
  await panel.locator(".copilot-plan button").click();
  await expect(notice).toContainText("请新建对话");
  await expect(panel.locator(".copilot-notice")).toHaveCount(3);
  await button("新建对话").click();
  await expect(panel.locator(".copilot-notice")).toHaveCount(0);
  await expect(panel.getByRole("heading", { name: "你好，我是岸岸" })).toBeInViewport({ ratio: 1 });
  if (mobile) {
    await page.setViewportSize({ width: 320, height: 568 });
    await expect(button("帮我操作")).toBeInViewport({ ratio: 1 });
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  expect(screenCalls).toBe(3);
});

test("岸岸 stops on the actual unresolved quote and never starts another quote", async ({ page }) => {
  await enabledUi(page);
  await login(page);
  const me = await (await page.request.get("/api/v1/me")).json();
  const key = "qintopia.quote-command-recovery.v1:" + me.subjectId + ":" + propertyId;
  await page.evaluate(storageKey => {
    localStorage.setItem(storageKey, "{damaged-json");
    window.dispatchEvent(new CustomEvent("qintopia:recovery-storage-sync", { detail: { storageKey } }));
  }, key);
  await expect(page.getByTestId("inventory-quote-recovery-entry")).toBeVisible();
  let attempts = 0;
  page.on("request", r => {
    if (r.method() === "POST" && /command-previews|\/quotes/.test(r.url())) attempts++;
  });
  await runGuide(page, "再报价一次", () => ({ steps: [], note: "请核对页面" }));
  await expect(page.locator(".assistant-messages .copilot-progress")).toContainText("避免重复办理");
  await expect(page.getByRole("button", { name: "继续帮我" })).toHaveCount(0);
  expect(attempts).toBe(0);
});

test("岸岸 stops before review for a personal declaration and a missing reason, never checks it for the employee", async ({ page }, info) => {
  test.setTimeout(45000);
  await enabledUi(page);
  await login(page);
  const orderId = await order(page.request);
  let previews = 0, rounds = 0;
  page.on("request", request => {
    if (request.method() === "POST" && request.url().includes("/command-previews")) previews++;
  });
  await page.goto("/orders/" + orderId);
  await page.getByRole("button", { name: "撤销入住", exact: true }).first().click();
  const declaration = page.getByTestId("unused-room-confirmed");
  await expect(declaration).toBeVisible();
  await runGuide(page, "准备撤销入住，到核对前", (controls, round) => {
    rounds = round;
    expect(controls.find(c => c.label.includes("确认房间未被实际使用"))?.op).toBe("point");
    return round === 1
      ? { steps: [{ op: "click", id: findControl(controls, "继续核对", "click") }] }
      : { steps: [], note: "请核对当前草稿" };
  });
  const notice = page.locator(".assistant-messages .copilot-notice.copilot-progress");
  const resume = page.getByRole("button", { name: "继续帮我" });
  await expect(notice).toContainText("撤销入住还有 2 项", { timeout: 10000 });
  await expect(notice).toContainText("填写「撤销原因」");
  await page.screenshot({ path: info.outputPath("anan-declaration.png"), scale: "css" });
  const confirm = notice.getByRole("button", { name: "请本人勾选「确认房间未被实际使用」" });
  await confirm.click();
  await expect(declaration).toBeFocused();
  await expect(declaration).not.toBeChecked();
  const reason = page.getByTestId("lifecycle-reason");
  await reason.fill("合成验收，办错房间");
  await resume.click();
  await expect(notice).toContainText("还有 1 项");
  await expect(confirm).toBeVisible();
  expect(rounds).toBe(1);
  await expect(declaration).not.toBeChecked();
  await declaration.check();
  await resume.click();
  await expect(notice).toContainText("请核对当前草稿", { timeout: 9000 });
  await expect(reason).toHaveValue("合成验收，办错房间");
  expect(rounds).toBe(2);
  expect(previews).toBe(0);

  // A composite picker has no native required input. Leave its list unselected.
  await page.route("**/api/v1/external-payments?*", async route => {
    const response = await route.fetch();
    await new Promise(resolve => setTimeout(resolve, 1700));
    await route.fulfill({ response, json: { ...await response.json(), enabled: true, items: [] } });
  });
  await page.goto("/orders/" + orderId);
  await page.locator('[data-order-action="RECORD_COLLECTION"]').first().click();
  const picker = page.locator(".external-payment-trigger");
  let pickerReady = false;
  await runGuide(page, "帮我准备收款", controls => {
    pickerReady = controls.some(c => c.label === "选择收退款流水");
    return { steps: [], note: "请核对" };
  });
  await expect(notice).toContainText("选择「企业微信收款」", { timeout: 9000 });
  expect(pickerReady).toBe(true);
  await expect(picker).toBeVisible();
  await notice.getByRole("button", { name: "选择「企业微信收款」" }).click();
  await expect(picker).toBeFocused();
  await expect(page.locator(".external-payment-dropdown")).toHaveCount(0);

  await page.route("**/api/v2/retained-funds?*", route => route.fulfill({ json: { enabled: true, items: [], hasMore: false } }));
  await page.goto("/orders/" + orderId);
  await page.getByRole("button", { name: "使用客户留存款", exact: true }).click();
  await runGuide(page, "帮我找可用留存", () => ({ steps: [], note: "请核对" }));
  await expect(notice).toContainText("选择「用于本单的客户留存款」", { timeout: 9000 });
  await expect(notice).toContainText("请本人勾选「已核实款项归属及客户意向");
  await notice.getByRole("button", { name: "选择「用于本单的客户留存款」" }).click();
  await expect(page.getByRole("dialog").getByRole("searchbox")).toBeFocused();

  // An empty filtered select cannot be fixed by asking to select an option.
  await page.goto("/orders/" + orderId);
  await page.getByRole("button", { name: "换房", exact: true }).first().click();
  const search = page.getByTestId("move-unit-target-search");
  await search.fill("合成不存在房型");
  await runGuide(page, "帮我核对换房草稿", () => ({ steps: [], note: "请核对" }));
  await expect(notice).toContainText("「选择目标房源」暂无可选项，请先核对筛选条件");
  await search.clear();
  await resume.click();
  await expect(notice).not.toContainText("暂无可选项");
  await expect(notice).toContainText("选择「选择目标房源」");
  const target = page.getByTestId("move-unit-id");
  await expect(target).toHaveValue("");
  expect(previews).toBe(0);

  // A price/inventory preview can fail at the same time as a required
  // explanation is missing. Neither should obscure the other in chat.
  await page.route("**/api/v1/command-previews", route => route.fulfill({ status: 409,
    json: { code: "INVENTORY_CONFLICT", message: "目标房源已被占用，请改选。" } }));
  const available = target.locator("option").filter({ hasText: /· 可用$/ }).first();
  await expect(available).toBeAttached();
  await target.selectOption({ label: (await available.textContent())! });
  await expect(page.getByRole("alert").filter({ hasText: "目标房源已被占用" })).toBeVisible();
  await resume.click();
  await expect(notice).toContainText("目标房源已被占用");
  await expect(notice).toContainText("检查「选择目标房源」");
  await expect(notice).toContainText("填写「换房原因」");
  await page.screenshot({ path: info.outputPath("anan-conflict.png"), scale: "css" });
});

test("岸岸 separates the current bill's personal approvals from optional and unrelated reviewers", async ({ page }, info) => {
  test.setTimeout(45000);
  await enabledUi(page);
  await page.route("**/api/v1/meta", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), reversedAllocationReviewProperties: [propertyId] } });
  });
  await login(page);
  const id = await order(page.request);
  // Display an already reversed payment, without creating a real payment or reversal.
  await page.route("**/api/v1/orders/" + id, async route => {
    const response = await route.fetch();
    const view: OrderViewDto = await response.json();
    const common = { order_id: id, amount_minor: 100, currency: "CNY", method: "WECOM", references_fact_id: null, cash_collector: null,
      note: "合成冲销", transaction_reference: null, pricing_revision_id: null, created_at: new Date().toISOString() };
    view.collectionFacts.push(
      { ...common, fact_id: "original", fact_type: "COLLECTION", net_effect_minor: 100, reverses_fact_id: null, command_id: "source" },
      { ...common, fact_id: "reversed", fact_type: "REVERSAL", net_effect_minor: -100, reverses_fact_id: "original", command_id: "reversal" }
    );
    await route.fulfill({ response, json: view });
  });
  const writes: string[] = [];
  let checked = 0;
  await page.route("**/unreleased-reversals**", async route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (req.method() === "GET") {
      if (path.endsWith("/review")) return route.fulfill({ json: {
        mayRequest: true, nominated: null, reviewers: [{ id: "other", username: "合成复核人" }],
        singleAdmin: path.endsWith("/first/review"), mayReview: false
      } });
      if (path.endsWith("/impact")) return route.fulfill({ json: { currentRemainingMinor: 500, projectedRemainingMinor: 600 } });
      return route.fulfill({ json: { receipts: [], items: ["first", "second"].map(key => ({
        billId: key, reference: key, amountMinor: 100, allocationId: key, originalFactId: key, reversalFactId: key
      })) } });
    }
    if (path.endsWith("/first/action") && req.postDataJSON().mode === "preview") {
      checked++;
      return route.fulfill({ json: { status: "ready", ticket: { baseline: "test" }, shares: 1, dueMinor: 100, amountMinor: 100, reason: "仅预览" } });
    }
    writes.push(path);
    return route.abort();
  });
  const notice = page.locator(".assistant-messages .copilot-notice.copilot-progress");
  for (const preview of [false, true]) {
    await page.goto("/orders/" + id);
    const summary = page.locator("summary").filter({ hasText: "核对已冲销的企微收款占用" });
    await expect(summary).toBeVisible();
    await summary.click();
    await expect(page.getByRole("button", { name: "查看释放影响" })).toHaveCount(2);
    const label = preview ? "预览流水 first 核销" : "查看释放影响";
    let opened = false;
    await runGuide(page, "查看第一笔的" + label + "，不要提交", (controls, _round, more) => {
      if (opened) return { steps: [], note: "请核对" };
      const target = controls.find(c => c.label.includes(label));
      if (!target && more) return { steps: [], next: true };
      expect(target?.op).toBe("click");
      if (!preview) expect(target?.group).toBe("第 1 笔占用");
      opened = true;
      return { steps: [{ id: target!.id, op: "click" }] };
    });
    await expect(notice).toContainText(preview ? "确认核销回原单" : "确认只释放本笔", { timeout: 12000 });
    if (!preview) await expect(notice).toContainText("确认提交本笔释放申请");
    await expect(notice).toContainText(/本人|亲自/);
    await expect(notice).not.toContainText("指定复核人");
    await expect(notice).not.toContainText("继续帮我");
    await page.screenshot({ path: info.outputPath(preview ? "anan-final.png" : "anan-release.png"), scale: "css" });
    expect(writes).toEqual([]);
  }
  expect(checked).toBe(1);
});

test("岸岸 explains private inputs locally and locates a required group without choosing a default", async ({ page }, info) => {
  test.setTimeout(35000);
  await enabledUi(page);
  await login(page);
  await page.goto("/settings/accounts");
  await page.getByRole("button", { name: "修改密码", exact: true }).click();
  let sent: ScreenControl[] | undefined;
  await runGuide(page, "协助我修改密码", controls => {
    sent = controls;
    return { steps: [], note: "请核对" };
  });
  const notice = page.locator(".assistant-messages .copilot-notice.copilot-progress");
  await expect(notice).toContainText("还有 3 项", { timeout: 9000 });
  expect(sent).toBeDefined();
  expect(sent?.some(c => /当前密码|新密码|再次输入密码/.test(c.label))).toBe(false);
  await expect(notice).toContainText("请你填写「新密码」");
  await expect(notice).toContainText("请你填写「再次输入密码」");
  await notice.getByRole("button", { name: "请你填写「当前密码」" }).click();
  await expect(page.getByLabel("当前密码", { exact: true })).toBeFocused();
  await expect(page.getByLabel("当前密码", { exact: true })).toHaveValue("");

  await page.goto("/settings/memberships");
  await page.getByRole("button", { name: "新增产品", exact: true }).click();
  await runGuide(page, "准备新增会员产品", () => ({ steps: [], note: "请核对" }));
  const choice = notice.getByRole("button", { name: "选择「至少一个适用房型」" });
  await expect(choice).toBeVisible({ timeout: 9000 });
  await expect(choice).toHaveCount(1);
  await page.screenshot({ path: info.outputPath("anan-room-types.png"), scale: "css" });
  await choice.click();
  const room = page.getByRole("dialog").getByRole("checkbox").first();
  await expect(room).toBeFocused();
  await expect(room).not.toBeChecked();
  await room.check();
  await page.getByRole("button", { name: "继续帮我" }).click();
  await expect(choice).toHaveCount(0);
  await expect(notice).toContainText("等你补充");
  await expect(room).toBeChecked();
});

test("岸岸 finds inline choices after the opener disappears and distinguishes a missing choice from no eligible room", async ({ page }) => {
  test.setTimeout(38000);
  await enabledUi(page);
  await login(page);
  let decisions = 0;
  const notice = page.locator(".assistant-messages .copilot-notice.copilot-progress");
  await page.route("**/member-bookings?*", route => route.fulfill({ json: {
    items: [{ id: "synthetic", created: "2026-12-01T01:12:00Z", status: "PENDING", member: "合成会员",
      room: "双人间", arrival: "2027-01-01", departure: "2027-01-02" }], more: false
  } }));
  await page.route("**/member-bookings/*/decision", route => { decisions++; return route.abort(); });
  for (const rooms of [[{ id: "one", name: "315" }, { id: "two", name: "316" }], []]) {
    await page.route("**/member-bookings/*/units", route => route.fulfill({ json: rooms }));
    await page.goto("/members/bookings");
    await expect(page.getByRole("button", { name: "处理申请" })).toBeVisible();
    await runGuide(page, "帮我处理排房申请", (controls, round) => round === 1
      ? { steps: [{ op: "click", id: findControl(controls, "处理申请", "click") }] }
      : { steps: [], note: "请核对" });
    if (rooms.length) {
      await expect(notice).toContainText("选择「", { timeout: 10000 });
      const choice = notice.getByRole("button", { name: /分配房间或床位/ });
      await choice.click();
      const select = page.getByLabel("分配房间或床位");
      await expect(select).toBeFocused();
      await expect(select).toHaveValue("");
      await select.selectOption("two");
      await page.getByRole("button", { name: "继续帮我" }).click();
      await expect(notice).toContainText("「确认排房并建单」需要你亲自操作");
      await expect(select).toHaveValue("two");
    } else {
      await expect(notice).toContainText("所选日期暂无全程可用的房间或床位", { timeout: 10000 });
    }
    await expect(page.getByRole("button", { name: "继续帮我" })).toHaveCount(0);
    expect(decisions).toBe(0);
  }
});

test("岸岸 identifies the missing field in the edited notice template and leaves publishing to staff", async ({ page }, info) => {
  test.setTimeout(30000);
  await enabledUi(page);
  await login(page);
  let publishes = 0;
  await page.route("**/member-notifications", async route => {
    if (route.request().method() === "POST") { publishes++; return route.abort(); }
    await route.continue();
  });
  await page.goto("/settings/member-notifications");
  const expiry = page.locator("section.wx-card").filter({ has: page.getByLabel("到期日字段") });
  await expect(expiry.getByLabel("微信模板 ID")).toBeVisible();
  await runGuide(page, "填写到期提醒模板 ID，再帮我核对", (controls, round) => {
    const template = controls.find(c => c.label === "微信模板 ID" && c.group?.includes("到期"));
    expect(template?.op).toBe("fill");
    return round === 1
      ? { steps: [{ id: template!.id, op: "fill", value: "template_demo" }], note: "请核对" }
      : { steps: [], note: "请核对" };
  });
  const notice = page.locator(".assistant-messages .copilot-notice.copilot-progress");
  await expect(notice).toContainText("还有 1 项", { timeout: 9000 });
  await notice.getByRole("button", { name: /到期.*到期日字段/ }).click();
  await expect(expiry.getByLabel("到期日字段")).toBeFocused();
  const resume = page.getByRole("button", { name: "继续帮我" });
  const signature = page.getByLabel("腾讯云审核通过的签名");
  const sms = page.getByLabel("验证码模板 ID");
  const days = expiry.getByLabel("到期前提醒天数");
  await expiry.getByLabel("到期日字段").fill("thing1");
  await signature.fill("演示签名");
  await days.fill("30、30");
  await resume.click();
  await expect(notice).toContainText("还有 3 项");
  await expect(notice).toContainText("每个天数只填一次");
  await expect(notice).toContainText("请核对到期模板的字段名");
  await notice.getByRole("button", { name: /首次绑定短信.*验证码模板 ID/ }).click();
  await expect(sms).toBeFocused();
  await page.screenshot({ path: info.outputPath("anan-notifications.png"), scale: "css" });
  await expiry.getByLabel("到期日字段").fill("date2");
  await days.fill("60、30");
  await sms.fill("AB12");
  await resume.click();
  await expect(notice).toContainText("验证码模板 ID 只能填写数字");
  await sms.fill("12345");
  await signature.clear();
  await resume.click();
  await expect(notice).toContainText("首次绑定短信 · 腾讯云审核通过的签名");
  await sms.clear();
  await resume.click();
  await expect(notice).toContainText("「发布设置」需要你亲自操作");
  await expect(page.getByRole("button", { name: "继续帮我" })).toHaveCount(0);
  expect(publishes).toBe(0);
});
