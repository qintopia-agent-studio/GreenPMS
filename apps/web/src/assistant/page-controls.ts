// Only page owners opt in to activation. Other actions (including native
// submits and settings that save on change) can be pointed at but not run.
export type Operation = "click" | "fill" | "point" | "hover";
export interface Step { id: number; op: Operation; value?: string }
export interface Batch { steps: Step[]; note?: string }
export const changed = "页面、权限或目标已变化，已停止。请重新核对。";

export function parseBatch(raw: string, controls: readonly { op: Operation }[]): Batch {
  const invalid = new Error("没有收到可核对的页面步骤，已停止。请换个说法或手动办理。");
  let data;
  try { data = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "")); }
  catch { throw invalid; }
  if (!data || !Array.isArray(data.steps) || data.steps.length > 8 ||
      (data.note !== undefined && (typeof data.note !== "string" || data.note.length > 200))) throw invalid;
  const seen = new Set<number>();
  for (const step of data.steps) {
    if (!step || !Number.isInteger(step.id) || !controls[step.id] || seen.has(step.id) ||
      !["point", "hover", controls[step.id]!.op].includes(step.op) ||
      (step.op === "fill" && (typeof step.value !== "string" || !step.value.trim() || step.value.length > 1000)) ||
      ((step.op === "click" || step.op === "point") && step !== data.steps.at(-1))) throw invalid;
    seen.add(step.id);
  }
  return data;
}

type Field = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
function field(el: HTMLElement): el is Field {
  return el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement;
}
function checkedField(el: HTMLElement): el is HTMLInputElement {
  return el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio");
}
function valueOf(el: HTMLElement) {
  if (checkedField(el)) return String(el.checked);
  if (field(el)) return el.value;
  return el instanceof HTMLAnchorElement ? el.href : el.dataset.memberId ?? el.dataset.orderAction ?? "";
}
function visible(el: HTMLElement) {
  return el.isConnected && el.getClientRects().length > 0 && el.getBoundingClientRect().width > 0
    && !el.matches(":disabled") && !el.closest("[inert],[hidden],[aria-hidden=true],[aria-disabled=true],.assistant-portal,.assistant-trigger")
    && getComputedStyle(el).visibility === "visible";
}
export function activeLayer() {
  return [...document.querySelectorAll<HTMLDialogElement>("dialog:modal")].at(-1)
    ?? [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].at(-1);
}

function clean(text: string) {
  return text.replace(/\s+/g, " ").trim().replace(/[\d -]{7,}[\dxX]/g, "•••").replace(/[\w-]{28,}/g, "•••").slice(0, 65);
}
function caption(el: HTMLElement) {
  // Payment references and member details are not page labels.
  if (el.matches(".external-payment-option")) return clean(el.querySelector(".external-payment-primary")?.textContent ?? "流水");
  if (el.matches(".external-payment-trigger")) return "选择收退款流水";
  if (el.matches(".member-list-item")) return clean("会员 " + el.querySelector("strong")?.innerText);
  const explicit = el.getAttribute("aria-label") || el.title;
  if (explicit) return clean(explicit);
  if (!field(el)) return clean(el.innerText);
  const label = el.labels?.[0]?.cloneNode(true) as HTMLElement | undefined;
  label?.querySelectorAll("input,textarea,select,small,button").forEach(node => node.remove());
  return clean(label?.textContent?.trim() || el.getAttribute("placeholder") || el.dataset.testid || "");
}
const secret = /密码|口令|密钥值|验证码|证件|身份证|API\s*Key|Base URL|密文|凭证原文/i;
function internal(el: HTMLElement) {
  return el instanceof HTMLAnchorElement && !el.target && !el.hasAttribute("download")
    && el.origin === location.origin && /^\/(?:orders(?:\/[^/]+)?|members(?:\/bookings)?|today|dashboard|settings(?:\/(?:rooms|memberships|accounts|tokens|ai|member-notifications))?)?$/.test(el.pathname);
}
function operation(el: HTMLElement, label: string): Operation {
  if (internal(el) || el.tagName === "SUMMARY") return "click";
  if (el instanceof HTMLButtonElement) {
    if (el.dataset.copilot === "search" && el.form?.matches(".dashboard-filters, :has(#member-search-query)")) return "click";
    if (el.dataset.copilot === "open" && !(el.type === "submit" && el.form)) return "click";
  }
  if (field(el) && el.dataset.copilot === "draft" && !secret.test(label)
    && !el.matches("[readonly],[type=password],[type=hidden],[type=file],[type=submit],[type=button]")) return "fill";
  return "point";
}

export interface Control {
  el: HTMLElement;
  label: string;
  op: Operation;
  original: string;
  options: { label: string; value: string }[];
  layer: HTMLDialogElement | undefined;
  url: string;
  group: string;
}
function optionsOf(el: HTMLElement) {
  return el instanceof HTMLSelectElement
    ? [...el.options].filter(o => o.value && !o.matches(":disabled")).map(o => ({ label: clean(o.text), value: o.value })) : [];
}
export function controlFor(el: HTMLElement, locked = false): Control {
  const label = caption(el);
  return { el, label, op: locked ? "point" : operation(el, label), original: valueOf(el),
    options: optionsOf(el), layer: activeLayer(), url: location.href, group: el.closest("tr")?.querySelector("th")?.innerText ?? "" };
}
export function current(c: Control) {
  return c.url === location.href && c.layer === activeLayer() && visible(c.el)
    && c.group === (c.el.closest("tr")?.querySelector("th")?.innerText ?? "")
    && (!c.layer || c.layer.contains(c.el)) && caption(c.el) === c.label && valueOf(c.el) === c.original
    && (c.op === "point" || operation(c.el, c.label) === c.op)
    && JSON.stringify(optionsOf(c.el)) === JSON.stringify(c.options);
}
export function pageSnapshot(locked: (el: HTMLElement) => boolean, done: string[]) {
  const layer = activeLayer();
  const scope = layer ?? document.querySelector<HTMLElement>(".account-more-menu[role=menu]")
    ?? document.querySelector<HTMLElement>("#main-content");
  if (!scope) throw new Error(changed);
  const nav = layer || scope.matches("[role=menu]") ? [] : [...document.querySelectorAll<HTMLElement>(".primary-navigation a,.mobile-navigation a")];
  const quote = scope.querySelector<HTMLElement>(".quote-workbench");
  const body = quote && visible(quote) ? quote : scope;
  const elements = [...(body === scope ? nav : []), ...body.querySelectorAll<HTMLElement>(
    "a[href], button, input, textarea, select, summary")];
  const controls: Control[] = [];
  const descriptions = [];
  let remaining = 24200;
  for (const el of elements) {
    if (!visible(el) || el.matches("[type=password],[type=hidden],[type=file]") ||
      el.closest(".room-status-grid-body") && !el.dataset.copilot) continue;
    const c = controlFor(el, locked(el));
    if (!c.label || field(el) && secret.test(c.label)) continue;
    const group = c.group && clean(c.group) !== c.label ? clean(c.group) : undefined;
    const desc = { id: controls.length, op: c.op, label: c.label, group,
      ...(field(el) && c.op === "fill" ? { kind: el.type, required: el.required,
        value: el instanceof HTMLSelectElement ? clean(el.selectedOptions[0]?.text ?? "")
          : checkedField(el) || el.type === "date" ? c.original : c.original ? "已有内容" : "",
        options: c.options.length ? c.options.slice(0, 250).map((o, i) => [i, o.label]) : undefined } : {}) };
    const size = JSON.stringify(desc).length + 1;
    if (size > remaining) continue;
    remaining -= size;
    descriptions.push(desc);
    controls.push(c);
  }
  const screen = JSON.stringify({ page: location.pathname.startsWith("/orders/") ? "订单详情" : location.pathname.split("/")[1] || "房态",
    heading: clean(body.getAttribute("aria-label") || body.querySelector<HTMLElement>("h1,h2,h3")?.innerText || ""),
    dialog: Boolean(layer), done: done.slice(-20), controls: descriptions });
  if (screen.length > 28000) throw new Error("请先缩小当前列表的筛选范围。");
  return { screen, controls };
}

export function applyStep(c: Control, step: Step) {
  if (!current(c)) throw new Error(changed);
  const el = c.el;
  if (step.op === "point") return;
  if (step.op === "hover") {
    el.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    return;
  }
  if (step.op !== c.op) throw new Error(changed);
  if (step.op === "click") { el.click(); return; }
  if (!field(el) || !step.value) throw new Error(changed);
  const value = step.value;
  if (checkedField(el)) {
    if (!/^(true|false)$/.test(value) || (el.type === "radio" && value === "false")) throw new Error(changed);
    if (el.checked !== (value === "true")) el.click();
    return;
  }
  if (el instanceof HTMLSelectElement) {
    const option = /^\d+$/.test(value) ? c.options[Number(value)] : undefined;
    if (!option || c.options.filter(o => o.label === option.label).length !== 1) throw new Error("选项不唯一或已变化，请手动选择。");
    el.value = option.value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return;
  }
  const probe = el.cloneNode() as HTMLInputElement | HTMLTextAreaElement;
  probe.value = value;
  if (probe.value !== value || el.maxLength >= 0 && value.length > el.maxLength ||
    probe.validity.rangeOverflow || probe.validity.rangeUnderflow || probe.validity.patternMismatch) throw new Error("请核对「" + c.label + "」的格式或范围。");
  // Use the platform setter so React observes a normal controlled input change.
  const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}
