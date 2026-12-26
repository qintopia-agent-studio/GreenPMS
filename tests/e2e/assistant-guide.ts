import { expect, type Page } from "@playwright/test";

export async function enabledUi(page: Page) {
  // Only the model-facing UI response is simulated. Business data and form gates stay real.
  await page.route("**/api/v1/assistant/settings?*", async route => { const response = await route.fetch(); await route.fulfill({ response, json: { ...await response.json(), enabled: true } }); });
}

export interface ScreenControl {
  id: number;
  label: string;
  op: string;
  group?: string;
  review?: boolean;
  firstNight?: string;
  lastNight?: string;
  options?: [number, string][];
}
export async function runGuide(page: Page, message: string,
  plan: (controls: ScreenControl[], round: number, more: boolean) => {
    steps: { id: number; op: string; value?: string }[]; note?: string; next?: boolean; pause?: true
  }) {
  let round = 0;
  await page.route("**/api/v1/assistant/chat", async route => {
    const screen = route.request().postDataJSON().screen;
    const data = screen && JSON.parse(screen);
    const text = data ? JSON.stringify(plan(data.controls, ++round, !!data.more)) : "请核对操作";
    await route.fulfill({ json: { conversationId: "coverage", text, entries: [] } });
  });
  const button = (name: string) => page.getByRole("button", { name, exact: true }).filter({ visible: true }).last();
  await button("岸岸 AI 助手").click();
  await page.getByLabel("向 AI 助手提问").fill(message);
  await expect(button("发送")).toBeEnabled();
  await button("发送").click();
  await button("帮我操作").click();
}
