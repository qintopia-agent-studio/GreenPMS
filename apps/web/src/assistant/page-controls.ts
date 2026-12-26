import { calendarCells } from "./calendar";

// Only page owners opt in. Business confirmation and immediate mutations stay point-only.
export type Operation = "range" | "click" | "fill" | "point" | "hover";
export interface Step { id: number; op: Operation; value?: string }
export interface Batch { steps: Step[]; note?: string; next?: true; pause?: true }
export interface ScreenOffset { control: Control; option: number }
interface OfferedAction {
  op: Operation;
  label?: string;
  clearable?: boolean;
  optionWindow?: { start: number; end: number };
}
export const changed = "页面、权限或目标已变化，已停止。请重新核对。";

function validFill(c: OfferedAction, value: unknown): value is string {
  if (typeof value !== "string" || value.length > 1000) return false;
  if (c.optionWindow) return /^\d+$/.test(value) && Number(value) >= c.optionWindow.start && Number(value) < c.optionWindow.end;
  return Boolean(value.trim()) || (value === "" && c.clearable === true);
}

export function parseBatch(raw: string, controls: readonly OfferedAction[]): Batch {
  const invalid = new Error("没有收到可核对的页面步骤，已停止。请换个说法或手动办理。");
  let data;
  try { data = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "")); }
  catch { throw invalid; }
  if (!data || !Array.isArray(data.steps) || data.steps.length > 8 ||
      (data.pause !== undefined && (data.pause !== true || typeof data.note !== "string" || !data.note.trim())) ||
      (data.next !== undefined && (data.next !== true || data.steps.length || data.note !== undefined)) ||
      (data.note !== undefined && (typeof data.note !== "string" || data.note.length > 200))) throw invalid;
  const seen = new Set<number>();
  for (const step of data.steps) {
    if (!step || !Number.isInteger(step.id) || seen.has(step.id)) throw invalid;
    const offered = controls[step.id];
    if (offered?.op === "point" && offered.label && (step.op === "click" || step.op === "fill")) {
      throw new Error("「" + offered.label + "」需要你亲自操作，请在页面核对后处理。");
    }
    if (!offered || !["point", "hover", offered.op].includes(step.op) ||
      (step.op === "fill" && !validFill(offered, step.value)) ||
      (step.op === "range" && (typeof step.value !== "string" || !/^\d{4}-\d{2}-\d{2}\/\d{4}-\d{2}-\d{2}$/.test(step.value))) ||
      (["click", "range", "point"].includes(step.op) && step !== data.steps.at(-1))) throw invalid;
    seen.add(step.id);
  }
  if (data.pause && ["range", "click"].includes(data.steps.at(-1)?.op)) throw invalid;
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
  if (el.dataset.copilot === "range") return calendarCells(el).map(cell =>
    [cell.dataset.unitId, cell.dataset.serviceDate, cell.getAttribute("aria-label")].join(":")).join("|");
  if (el instanceof HTMLAnchorElement) return el.href;
  if (el.tagName === "SUMMARY") return String(el.parentElement?.hasAttribute("open"));
  return JSON.stringify([el.dataset.memberId, el.dataset.orderAction, el.getAttribute("aria-selected"),
    el.getAttribute("aria-pressed"), el.getAttribute("aria-expanded")]);
}
function displayed(el: HTMLElement) {
  return el.isConnected && el.getClientRects().length > 0 && el.getBoundingClientRect().width > 0
    && !el.closest("[inert],[hidden],[aria-hidden=true],[aria-disabled=true],.assistant-portal,.assistant-trigger")
    && getComputedStyle(el).visibility === "visible";
}
function visible(el: HTMLElement) {
  return !el.matches(":disabled") && displayed(el);
}
export function activeLayer() {
  return [...document.querySelectorAll<HTMLDialogElement>("dialog:modal")].at(-1)
    ?? [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].at(-1)
    ?? document.querySelector<HTMLElement>('.account-more-menu[role=menu], .room-status-quick-popover[data-trigger="explicit"]') ?? undefined;
}

function clean(text: string) {
  return text.replace(/\s+/g, " ").trim().replace(/[\d -]{7,}[\dxX]/g, match =>
    /^\d{4}-\d{2}-\d{2}$/.test(match.trim()) ? match : "•••").replace(/[\w-]{28,}/g, "•••").slice(0, 65);
}
function caption(el: HTMLElement) {
  // Payment references and member details are not page labels.
  if (el.matches(".external-payment-option")) return clean(el.querySelector(".external-payment-primary")?.textContent ?? "流水");
  if (el.matches(".external-payment-trigger")) return "选择收退款流水";
  if (el.matches(".member-list-item")) return clean("会员 " + el.querySelector("strong")?.innerText);
  const explicit = el.dataset.copilotLabel || el.getAttribute("aria-label") || el.title;
  if (explicit) return clean(explicit);
  if (!field(el)) return clean(el.innerText);
  const label = el.labels?.[0]?.cloneNode(true) as HTMLElement | undefined;
  label?.querySelectorAll("input,textarea,select,small,button").forEach(node => node.remove());
  return clean(label?.textContent?.trim() || el.getAttribute("placeholder") || el.dataset.testid || "");
}
const secret = /密码|口令|密钥值|验证码(?!模板)|证件|身份证|API\s*Key|Base URL|密文|凭证原文/i;
function internal(el: HTMLElement) {
  return el instanceof HTMLAnchorElement && !el.target && !el.hasAttribute("download")
    && el.origin === location.origin && /^\/(?:orders(?:\/[^/]+)?|members(?:\/bookings)?|today|dashboard|settings(?:\/(?:rooms|memberships|accounts|tokens|ai|member-notifications))?)?$/.test(el.pathname);
}
function operation(el: HTMLElement, label: string): Operation {
  if (el.hasAttribute("data-copilot-human")) return "point";
  if (el.dataset.copilot === "range" && el.matches(".room-status-day-track")) return "range";
  if (internal(el) || el.tagName === "SUMMARY") return "click";
  if (el instanceof HTMLButtonElement) {
    // A plain submit or a mark on only one side never grants access.
    if (el.type === "submit" && el.dataset.copilot === "review" && el.form?.dataset.copilot === "review"
      && el.form.closest("dialog[open], .quote-workbench, #main-content .channel-refund-reversal") && !el.hasAttribute("formaction")) return "click";
    if (el.dataset.copilot === "search" && !el.hasAttribute("formaction") && el.form?.matches(".dashboard-filters, :has(#member-search-query)")) return "click";
    if (el.dataset.copilot === "open" && !(el.type === "submit" && el.form)) return "click";
  }
  if (field(el) && el.dataset.copilot === "draft" && !secret.test(label)
    && !el.matches("[readonly],[type=password],[type=hidden],[type=file],[type=submit],[type=button]")) return "fill";
  return "point";
}

export interface Control extends OfferedAction {
  el: HTMLElement;
  label: string;
  original: string;
  options: { label: string; value: string }[];
  layer: HTMLElement | undefined;
  url: string;
  group: string;
}
function groupOf(el: HTMLElement) {
  // Use only the caption next to the help button, not the metric or its tooltip.
  const metric = el.closest(".dashboard-hint")?.parentElement;
  if (metric) return [...metric.childNodes].filter(node => node.nodeType === Node.TEXT_NODE)
    .map(node => node.textContent).join(" ").trim();
  return el.closest<HTMLElement>("[data-copilot-group]")?.dataset.copilotGroup
    ?? el.closest(".historical-correction-item")?.getAttribute("aria-label")
    ?? el.closest("fieldset")?.querySelector("legend")?.textContent?.trim()
    ?? el.closest("tr")?.querySelector("th")?.innerText
    ?? el.closest("[data-room-status-row]")?.querySelector("strong")?.innerText ?? "";
}
function optionsOf(el: HTMLElement) {
  return el instanceof HTMLSelectElement
    ? [...el.options].filter(o => o.value && !o.matches(":disabled")).map(o => ({ label: clean(o.text), value: o.value })) : [];
}

interface FieldIssue { el: HTMLElement; label: string; action: string; detail?: string }
export interface Blocker {
  scope: HTMLElement;
  reason: string;
  fields?: FieldIssue[];
  handoff?: boolean;
}

function requiredField(el: Field) {
  return el.required || el.getAttribute("aria-required") === "true";
}

function fieldIssue(el: HTMLElement): FieldIssue | undefined {
  if (!visible(el) || el.matches("[readonly],[type=hidden]")) return;
  const choice = el.dataset.copilotMissing;
  if (choice) return { el, label: clean(choice), action: el instanceof HTMLButtonElement && caption(el) === choice ? "点击" : "选择" };
  const native = field(el);
  const required = native && requiredField(el);
  const missing = native && (el.validity.valueMissing || required && (checkedField(el)
    ? el.type !== "radio" && !el.checked : !el.value.trim()));
  if (!missing && !(native && el.willValidate && !el.validity.valid) && !el.matches('[aria-invalid="true"]')) return;
  const label = caption(el) || "必填项";
  const group = clean(groupOf(el));
  const manual = operation(el, label) === "point";
  if (missing && el instanceof HTMLSelectElement && !optionsOf(el).length) {
    return { el, label, action: "检查", detail: "「" + label + "」暂无可选项，请先核对筛选条件或上一步的选择。" };
  }
  const errorId = el.getAttribute("aria-errormessage");
  const error = errorId && el.matches('[aria-invalid="true"]') ? document.getElementById(errorId) : null;
  const action = !missing ? "检查" : checkedField(el) && manual ? "请本人勾选"
    : el instanceof HTMLSelectElement || checkedField(el) ? "选择" : manual ? "请你填写" : "填写";
  return { el, label: group && group !== label ? group + " · " + label : label, action,
    ...(error && visible(error) ? { detail: clean(error.innerText) } : {}) };
}

// Local feedback only. Never read unrelated forms, submit to discover an error,
// or send field values, validation text or recovery details to the planner.
function operationScope(target?: HTMLElement) {
  const layer = activeLayer();
  const quote = document.querySelector<HTMLElement>("#main-content .quote-workbench");
  // An inline editor can replace its opener. Only use an explicitly active,
  // unique editor when the previous control no longer identifies the section.
  const active = [...document.querySelectorAll<HTMLElement>('#main-content [data-copilot-scope="active"]')].filter(visible);
  const controls = target?.isConnected && target.getAttribute("aria-controls");
  const linked = controls && document.getElementById(controls);
  const section = linked && linked.matches("#main-content [data-copilot-scope]") && visible(linked)
    ? linked : target?.isConnected ? target.closest<HTMLElement>("[data-copilot-scope]") : active.length === 1 ? active[0] : undefined;
  const context = layer ?? (quote && visible(quote) ? quote : section);
  const form = target?.isConnected && (!context || context.contains(target))
    ? (target instanceof HTMLButtonElement ? target.form : target.closest("form")) : null;
  return { context, form, scope: form ?? context };
}

// A named, disabled entry can explain why we never reached a form. This is
// local advice only. Never offer it to the planner or infer a target row.
export function unavailableActionHint(target: HTMLElement | undefined, request: string) {
  const area = operationScope(target).scope ?? document.querySelector<HTMLElement>("#main-content");
  if (!area || !request) return;
  const matches = [...area.querySelectorAll<HTMLButtonElement>('button[data-copilot="open"]')].filter(button => {
    const name = button.innerText.trim();
    return name && request.includes(name) && displayed(button);
  });
  const [button] = matches;
  if (matches.length !== 1 || !button?.matches(":disabled")) return;
  const name = clean(button.innerText);
  const id = button.getAttribute("aria-describedby");
  const description = id && document.getElementById(id);
  const detail = description && area.contains(description) && visible(description) ? description.innerText : button.title;
  const reason = clean(detail);
  if (reason && reason !== name) return "当前「" + name + "」不可用。" + reason;
}

// A ready review action is a possible next step, never a blocker or authority
// to click it. Only name an unambiguous action in the current editor.
export function pageNextStep(target?: HTMLElement) {
  const { context, form, scope } = operationScope(target);
  if (!scope) {
    const hint = [...document.querySelectorAll<HTMLElement>("#main-content [data-copilot-advice]")].find(visible);
    return hint && clean(hint.innerText);
  }
  const ready = [...(context ?? scope).querySelectorAll<HTMLButtonElement>('button[data-copilot="review"]')]
    .filter(el => visible(el) && (!form || el.form === form) && operation(el, caption(el)) === "click");
  if (ready.length === 1) return "请检查草稿，需要继续时点「" + caption(ready[0]!) + "」。";
}

export function pageBlocker(target?: HTMLElement): Blocker | undefined {
  const { context, form, scope } = operationScope(target);
  const area = context ?? scope ?? document.querySelector<HTMLElement>("#main-content");
  const recovery = area && [...area.querySelectorAll<HTMLElement>(".recovery-bar")].find(visible);
  if (recovery) return { scope: recovery, reason: "上一笔操作的结果尚未核清。请先在页面查询原结果，避免重复办理。" };
  // Page owners identify business rules which have no native form validity
  // (e.g. a failed prerequisite read). Never simulate a submit to find them.
  const reasonIn = (owner: HTMLElement, selector: string) => {
    const node = [...owner.querySelectorAll<HTMLElement>(selector)].find(visible);
    return node && clean(node.querySelector("p")?.innerText || node.innerText);
  };
  if (!scope) {
    if (!area) return;
    // Only a whole-page restriction can block here. An unavailable action in
    // another row, optional panel or background form does not block this task.
    const restriction = [...area.querySelectorAll<HTMLElement>("[data-copilot-restriction]")].find(visible);
    if (restriction) return { scope: area, reason: clean(restriction.innerText) };
    const error = reasonIn(area, '[role="alert"]:not(form *, dialog *)');
    if (error) return { scope: area, reason: error };
    return;
  }
  const prerequisite = reasonIn(scope, "[data-copilot-blocker]");
  if (prerequisite) return { scope, reason: prerequisite };
  const fields: FieldIssue[] = [];
  const radios = new Set<string>();
  for (const el of scope.querySelectorAll<HTMLElement>("input,textarea,select,[aria-invalid=true],[data-copilot-missing]")) {
    const issue = fieldIssue(el);
    if (!issue) continue;
    if (el instanceof HTMLInputElement && el.type === "radio" && el.name) {
      if (radios.has(el.name)) continue;
      radios.add(el.name);
    }
    fields.push(issue);
  }
  const message = reasonIn(context ?? scope, '[role="alert"]');
  if (fields.length) {
    const title = clean(context?.querySelector<HTMLElement>(".modal-header h2, .quote-workbench .eyebrow")?.innerText ?? "");
    const reason = title + "还有 " + fields.length + " 项待核对。";
    // A generic submit hint can mention fields that only apply after a choice.
    const details = new Set(fields.map(item => item.detail).filter(Boolean));
    if (message && fields.some(item => item.el.matches('[aria-invalid="true"]'))) details.add(message);
    // A failed inventory/price check can coexist with unfinished fields.
    const remote = reasonIn(context ?? scope, "[data-copilot-error]");
    if (remote) details.add(remote);
    return { scope, fields, reason: [reason, ...details].join(" ") };
  }
  if (message) return { scope, reason: message };
  const handoffs = [...(context ?? scope).querySelectorAll<HTMLButtonElement>(
    "button.command-confirm-button, button[data-copilot-human]"
  )].filter(el => el.getClientRects().length && !el.closest("[hidden],[inert],.assistant-portal") && (!form || el.form === form || !el.form));
  if (handoffs.length) {
    const ready = handoffs.filter(visible);
    if (!ready.length) return { scope, reason: "「" + caption(handoffs[0]!) + "」暂不可用，请核对页面条件和提示。" };
    const action = ready.map(button => "「" + caption(button) + "」").join("、");
    return { scope, handoff: true, reason: action + (ready.length > 1
      ? "均需本人操作。请先核对影响，按需要选择，岸岸不会代选。"
      : "需要你亲自操作。请先核对当前页面的内容和影响。") };
  }
  const disabled = [...(context ?? scope).querySelectorAll<HTMLButtonElement>('button[data-copilot="review"]:disabled')]
    .find(el => el.getClientRects().length && (!form || el.form === form));
  if (disabled) return { scope, reason: "页面上的「" + caption(disabled) + "」暂不可用，请检查表单提示和当前权限。" };
}
export function controlFor(el: HTMLElement, locked = false, layer: HTMLElement | null = activeLayer() ?? null): Control {
  const label = caption(el);
  return { el, label, op: locked ? "point" : operation(el, label), original: valueOf(el),
    clearable: el instanceof HTMLInputElement && el.type === "search" && !el.required,
    options: optionsOf(el), layer: layer ?? undefined, url: location.href, group: groupOf(el) };
}
export function current(c: Control) {
  return c.url === location.href && c.layer === activeLayer() && visible(c.el)
    && c.group === groupOf(c.el)
    && (!c.layer || c.layer.contains(c.el)) && caption(c.el) === c.label && valueOf(c.el) === c.original
    && (c.op === "point" || operation(c.el, c.label) === c.op)
    && JSON.stringify(optionsOf(c.el)) === JSON.stringify(c.options);
}
export function pageSnapshot(locked: (el: HTMLElement) => boolean, done: string[], offset?: ScreenOffset) {
  const layer = activeLayer();
  const scope = layer ?? document.querySelector<HTMLElement>("#main-content");
  if (!scope) throw new Error(changed);
  const nav = layer ? [] : [...document.querySelectorAll<HTMLElement>(".primary-navigation a,.mobile-navigation a")];
  const quote = scope.querySelector<HTMLElement>(".quote-workbench");
  const body = quote && visible(quote) ? quote : scope;
  const elements = [...(body === scope ? nav : []), ...body.querySelectorAll<HTMLElement>(
    'a[href], button, input, textarea, select, summary, [data-copilot="range"]')];
  const controls: Control[] = [];
  const descriptions = [];
  let remaining = 24200;
  let next: ScreenOffset | undefined;
  const start = offset ? elements.indexOf(offset.control.el) : 0;
  if (start < 0 || offset && !current(offset.control)) throw new Error(changed);
  for (const el of elements.slice(start)) {
    if (!visible(el) || el.matches("[type=password],[type=hidden],[type=file]") ||
      el.closest(".room-status-grid-body") && !el.dataset.copilot) continue;
    const c = controlFor(el, locked(el), layer ?? null);
    if (!c.label || field(el) && secret.test(c.label)) continue;
    const group = c.group && clean(c.group) !== c.label ? clean(c.group) : undefined;
    const cells = c.op === "range" ? calendarCells(el) : [];
    // A long list can span multiple descriptions. The model never chooses a
    // selector or an offset and may only fill options in this description.
    const from = el === offset?.control.el ? offset.option : 0;
    const options = c.op === "fill" ? c.options.slice(from, from + 150).map((o, i) => [from + i, o.label]) : [];
    if (from && !options.length) throw new Error(changed);
    const desc = { id: controls.length, op: c.op, label: c.label, group,
      ...(cells.length ? { firstNight: cells[0]!.dataset.serviceDate, lastNight: cells.at(-1)!.dataset.serviceDate } : {}),
      ...(el.dataset.copilot === "review" ? { review: true } : {}),
      ...(el.hasAttribute("aria-selected") || el.hasAttribute("aria-pressed")
        ? { selected: el.matches('[aria-selected="true"],[aria-pressed="true"]') } : {}),
      ...(el.hasAttribute("aria-expanded") ? { expanded: el.getAttribute("aria-expanded") === "true" } : {}),
      ...(el.tagName === "SUMMARY" ? { expanded: el.parentElement?.hasAttribute("open") } : {}),
      ...(field(el) && c.op === "fill" ? { kind: el.type, required: requiredField(el),
        value: el instanceof HTMLSelectElement ? (el.value ? clean(el.selectedOptions[0]?.text ?? "") : "")
          : checkedField(el) || el.type === "date" ? c.original : c.original.trim() ? "已有内容" : "",
        options: options.length ? options : undefined } : {}) };
    const size = JSON.stringify(desc).length + 1;
    if (size > remaining) {
      next = { control: c, option: from };
      break;
    }
    remaining -= size;
    descriptions.push(desc);
    controls.push(c);
    if (options.length) {
      const end = from + options.length;
      c.optionWindow = { start: from, end };
      if (end < c.options.length) {
        next = { control: c, option: end };
        break;
      }
    }
  }
  const screen = JSON.stringify({ page: location.pathname.startsWith("/orders/") ? "订单详情" : location.pathname.slice(1) || "房态",
    heading: clean(body.getAttribute("aria-label") || body.querySelector<HTMLElement>("h1,h2,h3")?.innerText || ""),
    dialog: Boolean(layer), more: next ? true : undefined, done: done.slice(-20), controls: descriptions });
  if (screen.length > 28000) throw new Error("请先缩小当前列表的筛选范围。");
  return { screen, controls, next };
}

// The employee must be able to identify the same record from the visible
// description. Check the whole list again after pointing, including other chunks.
function ambiguousRecord(c: Control) {
  const el = c.el;
  const scope = c.layer ?? document.querySelector("#main-content");
  if (!scope?.contains(el) || !(el instanceof HTMLAnchorElement || el.matches(".member-list-item, .external-payment-option") ||
    el.closest("[data-copilot-group]"))) return false;
  const group = clean(c.group);
  return [...scope.querySelectorAll<HTMLElement>(el.tagName)].some(other =>
    other !== el && !(el instanceof HTMLAnchorElement && other instanceof HTMLAnchorElement && el.href === other.href)
    && visible(other) && caption(other) === c.label && clean(groupOf(other)) === group && operation(other, c.label) === "click");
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
  if (step.op === "click") {
    if (ambiguousRecord(c)) throw new Error("有多个相同的「" + c.label + "」，请手动选择目标。");
    el.click();
    return;
  }
  if (!field(el) || !validFill(c, step.value)) throw new Error(changed);
  const value = step.value;
  if (checkedField(el)) {
    if (!/^(true|false)$/.test(value) || (el.type === "radio" && value === "false")) throw new Error(changed);
    if (el.checked !== (value === "true")) el.click();
    return;
  }
  if (el instanceof HTMLSelectElement) {
    const option = c.optionWindow && c.options[Number(value)];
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
