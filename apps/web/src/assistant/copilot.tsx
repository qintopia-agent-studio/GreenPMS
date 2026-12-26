import { MousePointer2 } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { extensionEligible, type ExtensionPlan } from "../../../../packages/contracts/src/copilot.ts";
import { api, ApiError } from "../api";
import { calendarRange } from "./calendar";
import type { OrderViewDto, PrincipalDto } from "../types";
import { activeLayer, applyStep, changed, controlFor, current, pageBlocker, pageNextStep, pageSnapshot, parseBatch, unavailableActionHint, type Blocker, type Control, type ScreenOffset, type Step } from "./page-controls";

export interface ExtensionEditor {
  form: HTMLFormElement;
  view: OrderViewDto;
  blocked: boolean;
  date: string;
  reason: string;
  price: "waiting" | "ready" | "error";
}
interface Plan {
  conversationId: string;
  request?: string;
  extension?: ExtensionPlan;
  destination?: string;
}
interface Task {
  plan: Plan;
  form?: HTMLFormElement;
  touched: WeakSet<HTMLElement>;
  done: string[];
  expectedPath?: string;
  expectedHref?: string;
  changing?: boolean;
  openingPage?: boolean;
  lastPath: string;
  layer: HTMLElement | undefined;
  lastControl?: HTMLElement;
  waitingFor?: HTMLElement;
  waitingFields?: HTMLElement[];
}
export interface CopilotNotice {
  title: string;
  reason: string;
  next: string;
  fields?: string[];
  history: string[];
}
interface OperationResult { reason: string; pause?: boolean }
const accessChanged = "当前账号的门店权限或目标已变化，请核对登录账号及门店授权后重新发起操作。";

function failure(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 401) return "登录已过期，请重新登录后核对当前页面。";
    if (error.status === 403) return "当前账号没有操作权限，请联系门店管理员核对授权。";
    if (error.status === 404) return "没有找到目标记录，请返回列表重新选择。";
    if (error.status === 429) return "助手正忙，请等上一条消息处理完成后再试。";
    if (error.code === "VALIDATION_ERROR") return error.message;
    return "服务未能返回下一步，请检查连接和助手设置后重新描述任务。";
  }
  if (error instanceof DOMException && error.name === "TimeoutError") return "核对账号或订单超时，请检查网络并刷新当前页面后再试。";
  if (error instanceof TypeError || error instanceof DOMException) return "页面请求中断，请检查网络和当前页面后再试。";
  return error instanceof Error && error.message ? error.message : changed;
}
const pathFor = (plan: ExtensionPlan) => "/orders/" + encodeURIComponent(plan.orderId);
function grants(p: PrincipalDto, id: string) {
  return JSON.stringify([p.subjectId, p.credentialType, p.propertyAccess[id],
    [...p.allowedActions[id] ?? []].sort(), [...p.propertyCommandGrants[id] ?? []].sort()]);
}

export function useCopilot(principal: PrincipalDto, propertyId: string, path: string, open: boolean,
  onNotice: (notice: CopilotNotice, replace: boolean) => void) {
  const navigate = useNavigate();
  const editor = useRef<ExtensionEditor | null>(null);
  const taskRef = useRef<Task | null>(null);
  // A clarification in chat can start a new plan on the same live draft.
  const manualEdits = useRef(new WeakSet<HTMLElement>());
  const controller = useRef<AbortController | null>(null);
  const issuing = useRef(false);
  const route = useRef(path);
  const [progress, setProgress] = useState("");
  const [running, setRunning] = useState(false);
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const [history, setHistory] = useState<string[]>([]);
  const [notice, setNotice] = useState<CopilotNotice>();

  function stop() {
    controller.current?.abort();
    controller.current = null;
    taskRef.current = null;
    setTarget(null);
    setRunning(false);
    setProgress("");
    setHistory([]);
    setNotice(undefined);
  }
  function reset() {
    stop();
    manualEdits.current = new WeakSet();
  }
  function report(title: string, reason: string, next: string, keep = false, fields?: string[], replace = false) {
    const task = taskRef.current;
    const entry = { title, reason, next, history: [...task?.done ?? []], ...(fields ? { fields } : {}) };
    stop();
    if (keep) taskRef.current = task;
    setNotice(entry);
    onNotice(entry, replace);
  }
  function halted(reason: string) {
    report("操作已停止", reason, "岸岸未代你提交。处理后可重新发起，或在页面手动办理。");
  }
  function blocked(task: Task, blocker: Blocker, replace = false) {
    if (blocker.handoff) return report("请你核对", blocker.reason, "岸岸停在这里，未提交。");
    if (!blocker.fields) return halted(blocker.reason);
    task.waitingFor = blocker.scope;
    task.waitingFields = blocker.fields.map(field => field.el);
    task.layer = activeLayer();
    task.lastPath = route.current;
    report("等你补充", blocker.reason, "补齐后点「继续帮我」。未提交。", true,
      blocker.fields.map(item => item.action + "「" + item.label + "」"), replace);
  }
  function locateField(index: number) {
    const task = taskRef.current;
    if (!task?.waitingFor || !task.waitingFor.isConnected || task.layer !== activeLayer()) return halted(changed);
    const issue = pageBlocker(task.lastControl);
    if (!issue) return report("已补齐", "页面已没有待补充的项目。", "点「继续帮我」核对下一步。", true, undefined, true);
    if (issue.scope !== task.waitingFor) return halted(changed);
    if (!issue.fields) return blocked(task, issue, true);
    // Two guests can have identical labels. Only focus the original field.
    const item = issue.fields.find(field => field.el === task.waitingFields?.[index]);
    if (!item || issue.fields.length !== notice?.fields?.length) blocked(task, issue, true);
    if (!item) return;
    item.el.scrollIntoView({ block: "center", inline: "nearest" });
    item.el.focus({ preventScroll: true });
  }
  function dialogClosed() {
    // The room selection dialog hands off to the quote editor on activation.
    if (taskRef.current?.changing) return;
    if (taskRef.current) halted("表单已关闭。请重新打开目标页面，核对内容后再发起操作。");
    else stop();
  }
  function takeOver(reason = "你已暂停后续步骤，当前内容已保留。") {
    if (controller.current) report("已停止，由你接管", reason, "未提交。可以手动办理，或点「继续帮我」。", true);
  }
  useLayoutEffect(() => {
    function interrupt(e: Event) {
      const task = taskRef.current;
      if (!task || issuing.current || !(e.target instanceof Element) || e.target.closest(".assistant-portal")) return;
      if ((e.type === "input" || e.type === "change") && e.target instanceof HTMLElement) task.touched.add(e.target);
      takeOver("检测到你在操作页面，已暂停以保留你的修改。");
    }
    const leave = () => {
      // The order page's in-page anchors also emit popstate.
      if (controller.current && taskRef.current?.expectedHref === location.href) return;
      if (taskRef.current) halted("浏览位置已变化。请核对当前页面，重新描述任务。");
      else stop();
    };
    const visibility = () => { if (document.hidden) takeOver("页面切到了后台，岸岸已暂停。"); };
    document.addEventListener("visibilitychange", visibility);
    const events = ["pointerdown", "keydown", "input", "change", "click"];
    for (const name of events) document.addEventListener(name, interrupt, true);
    window.addEventListener("popstate", leave);
    return () => {
      controller.current?.abort();
      for (const name of events) document.removeEventListener(name, interrupt, true);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("popstate", leave);
    };
  }, []);
  useLayoutEffect(() => {
    const task = taskRef.current;
    // Only registered navigation buttons can hand off to another business page.
    const handoff = controller.current && task?.openingPage && /^\/(?:members|orders\/[^/]+)?$/.test(path);
    if (task && path !== route.current && path !== task.expectedPath && !handoff) halted(changed);
    else if (!open) takeOver("你关闭了对话，岸岸已暂停。");
    route.current = path;
  }, [open, path]);

  async function start(plan: Plan, prior?: Task) {
    if (controller.current || !open) return;
    const task: Task = prior ?? { plan, touched: manualEdits.current, done: [], lastPath: path, layer: activeLayer() };
    if (prior && (task.lastPath !== path || task.layer !== activeLayer() ||
      task.waitingFor && !task.waitingFor.isConnected)) return halted(changed);
    taskRef.current = task;
    setNotice(undefined);
    setHistory([...task.done]);
    const cancel = new AbortController();
    controller.current = cancel;
    const signal = cancel.signal;
    setRunning(true);
    setProgress("正在核对页面和权限");
    async function pause(ms: number) {
      await new Promise(resolve => window.setTimeout(resolve, ms));
      signal.throwIfAborted();
    }
    async function locate<T>(read: () => T | null | undefined, timeout = 15000): Promise<T> {
      const until = Date.now() + timeout;
      while (Date.now() < until) {
        signal.throwIfAborted();
        const value = read();
        if (value) return value;
        await pause(80);
      }
      throw new Error("等待页面响应超时，请在当前页面核对。");
    }
    async function waitForPage() {
      // A pricing request or late picker can change which fields are required.
      await locate(() => {
        const scope = activeLayer() ?? document.querySelector("#main-content");
        return scope && ![...scope.querySelectorAll(
          '.loading-block, .room-status-pricing-progress:not(.is-idle), [aria-busy="true"]'
        )].some(el => !el.closest(".assistant-portal") && el.getClientRects().length);
      }, 30000);
    }
    const readSignal = () => AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    async function authorize() {
      const fresh = await api.me(readSignal());
      signal.throwIfAborted();
      if (grants(fresh, propertyId) !== grants(principal, propertyId) || !fresh.propertyAccess[propertyId]) {
        throw new Error(accessChanged);
      }
    }
    function remember(label: string) {
      task.done.push(label);
      task.lastPath = route.current;
      task.layer = activeLayer();
      setHistory([...task.done]);
    }
    async function highlight(el: HTMLElement, duration: number) {
      el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      setTarget(el);
      await pause(duration);
      if (document.visibilityState !== "visible") throw new Error("页面已切至后台，已停止。");
    }
    async function execute(c: Control, step: Step, check?: () => unknown) {
      signal.throwIfAborted();
      if (task.done.length >= 32) throw new Error("本次操作已达 32 步，请核对已执行的步骤，再描述剩余任务。");
      if (step.op === "click" && c.el.dataset.copilot === "review") await waitForPage();
      if (!current(c) || task.touched.has(c.el) && step.op === "fill") throw new Error(changed);
      task.lastControl = c.el;
      if (step.op === "click" && c.el.dataset.copilot === "review") {
        const issue = pageBlocker(c.el);
        if (issue) { blocked(task, issue); signal.throwIfAborted(); }
      }
      const range = step.op === "range" && c.op === "range" ? calendarRange(c.el, step.value!) : undefined;
      const label = ({ fill: "填写", click: "点击", point: "定位", hover: "指向", range: "选择" })[step.op]
        + "「" + c.label.slice(0, 32) + "」" + (range ? " " + step.value : "");
      setProgress(label);
      await highlight(range?.first ?? c.el, 1100);
      if (range && range.last !== range.first) await highlight(range.last, 750);
      await authorize();
      if (!current(c)) throw new Error(changed);
      check?.();
      if (step.op === "click" && c.el instanceof HTMLAnchorElement) {
        task.expectedPath = c.el.pathname;
        if (c.el.hash && c.el.pathname === location.pathname && c.el.search === location.search) task.expectedHref = c.el.href;
      }
      task.changing = step.op === "range" || step.op === "click";
      task.openingPage = step.op === "click" && c.el.dataset.copilot === "open";
      try {
        issuing.current = true;
        try {
          if (range) range.select();
          else applyStep(c, step);
        } finally { issuing.current = false; }
        if (step.op === "hover") {
          try { await pause(700); }
          finally {
            c.el.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" }));
            c.el.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
          }
        } else await pause(160);
      }
      finally {
        task.changing = false;
        task.openingPage = false;
        delete task.expectedPath;
        delete task.expectedHref;
      }
      if (step.op === "fill") {
        const el = c.el;
        const expected = el instanceof HTMLSelectElement ? c.options[Number(step.value)]?.value : step.value;
        const value = el instanceof HTMLInputElement && ["radio", "checkbox"].includes(el.type) ? String(el.checked)
          : (el as HTMLInputElement).value;
        // A view switch can move a select into a different toolbar. Verify the
        // new selection without ever replaying a step on the replacement.
        if (!el.isConnected && el instanceof HTMLSelectElement && el.dataset.copilotView && expected) {
          const matches = [...document.querySelectorAll<HTMLSelectElement>("select[data-copilot-view]")]
            .filter(other => other.dataset.copilotView === el.dataset.copilotView);
          if (matches.length !== 1 || !current({ ...c, el: matches[0]!, original: expected })) throw new Error(changed);
        } else if (!el.isConnected || value !== expected) throw new Error("页面未保留「" + c.label + "」的值，请核对。");
      }
      remember(label);
    }
    async function go(pathname: string) {
      if (location.pathname + location.search === pathname) return;
      if (activeLayer()) throw new Error("请先处理打开的表单。");
      await authorize();
      task.expectedPath = pathname.split("?")[0]!;
      setProgress("正在打开核对过的业务页面");
      navigate(pathname);
      await locate(() => route.current === task.expectedPath);
      delete task.expectedPath;
      remember("打开目标页面");
    }
    // A verified extension supplies exact controls and values to the shared
    // executor. The mounted editor remains the authority for dates and pricing.
    async function extensionSteps(p: ExtensionPlan) {
      if (p.propertyId !== propertyId) throw new Error(changed);
      const view = await api.order(p.orderId, readSignal());
      signal.throwIfAborted();
      if (!extensionEligible(view, p)) throw new Error(changed);
      if (!task.form) {
        if (activeLayer()) throw new Error(changed);
        if (route.current !== pathFor(p)) await go(pathFor(p));
        const button = await locate(() => document.querySelector<HTMLElement>('.order-detail-page [data-order-action="ADJUST_DEPARTURE"]'));
        await execute(controlFor(button), { id: 0, op: "click" });
        task.form = await locate(() => editor.current?.form, 2500);
      }
      function active() {
        const state = editor.current;
        if (!state || state.form !== task.form || !state.form.isConnected || state.blocked ||
          route.current !== pathFor(p) || !extensionEligible(state.view, p)) throw new Error(changed);
        return state;
      }
      const date = task.form.querySelector<HTMLElement>('[data-testid="stay-date-departure"]');
      const reason = task.form.querySelector<HTMLElement>('[data-testid="stay-date-reason"]');
      if (!date || !reason) throw new Error(changed);
      if (!task.touched.has(date) && active().date === p.from) {
        await execute(controlFor(date), { id: 0, op: "fill", value: p.to }, active);
      }
      if (active().date <= p.from) throw new Error("请选晚于原退房日的新日期。");
      if (p.reason && !task.touched.has(reason) && !active().reason) {
        await execute(controlFor(reason), { id: 0, op: "fill", value: p.reason }, active);
      }
      const result = task.form.querySelector<HTMLElement>("#stay-date-price-result-heading");
      if (!result) throw new Error(changed);
      await execute(controlFor(result), { id: 0, op: "point" }, active);
      await locate(() => active().price !== "waiting", 30000);
      if (active().price !== "ready") throw new Error("试算未通过，请查看表单提示。未提交。");
      return active().reason.trim() ? "已试算，请核对表单。订单未变更。" : "已试算，请补充变更原因。订单未变更。";
    }
    async function pageSteps(): Promise<OperationResult> {
      if (!prior && plan.destination && !activeLayer()) await go(plan.destination);
      let last = "";
      let offset: ScreenOffset | undefined;
      rounds: for (let round = 0; round < 12; round++) {
        setTarget(null);
        setProgress(task.done.length ? "正在核对页面变化，准备下一步" : "正在识别可用入口和表单");
        await pause(550);
        await waitForPage();
        const { controls, screen, next } = pageSnapshot(el => task.touched.has(el), task.done, offset);
        if (!controls.length) throw new Error("没有找到可用控件，请核对页面和权限。");
        const initialLayer = activeLayer(), initialUrl = location.href;
        const reply = await api.assistantChat({ propertyId, conversationId: plan.conversationId, screen,
          message: "界面操作", page: "界面操作" }, signal, () => {});
        signal.throwIfAborted();
        if (reply.conversationId !== plan.conversationId || initialLayer !== activeLayer() || initialUrl !== location.href) throw new Error(changed);
        const batch = parseBatch(reply.text, controls);
        if (batch.next) {
          if (!next) throw new Error(changed);
          offset = next;
          continue;
        }
        offset = undefined;
        const note = batch.note?.trim();
        if (!batch.steps.length) {
          if (!note && !pageBlocker(task.lastControl)) throw new Error("没有收到可执行的下一步，请补充目标或在当前页面手动办理。");
          return { reason: note || "", pause: !!batch.pause };
        }
        const key = JSON.stringify([location.href, batch.steps.map(s => [controls[s.id]!.group, controls[s.id]!.label, s.op, s.value])]);
        if (last === key) throw new Error("页面没有按预期变化，已停止重复操作。请核对当前页面。");
        last = key;
        for (const step of batch.steps) {
          const c = controls[step.id]!;
          await execute(c, step);
          if (step.op === "point") {
            const reason = "已定位到「" + c.label + "」，请在页面核对。";
            return { reason: note && !note.includes(c.label) ? reason + " " + note : note || reason, pause: !!batch.pause };
          }
          if (step.op === "fill" && c.el.dataset.copilotView) continue rounds;
        }
        if (note && !["range", "click"].includes(batch.steps.at(-1)!.op)) return { reason: note, pause: !!batch.pause };
      }
      throw new Error("本次步骤较多，已停下。请核对后继续描述剩余任务。");
    }
    try {
      await authorize();
      if (prior && task.waitingFor) {
        await waitForPage();
        signal.throwIfAborted();
        if (task.layer !== activeLayer() || !task.waitingFor.isConnected) return halted(changed);
        const issue = pageBlocker(task.lastControl);
        if (issue) return issue.scope === task.waitingFor ? blocked(task, issue, true) : halted(changed);
        delete task.waitingFor;
        delete task.waitingFields;
      }
      const result: OperationResult = plan.extension ? { reason: await extensionSteps(plan.extension) } : await pageSteps();
      await waitForPage();
      signal.throwIfAborted();
      const issue = pageBlocker(task.lastControl);
      // A clarification (e.g. two matching people) can coexist with empty
      // fields. Keep it alongside them, never in place of the page's checks.
      if (issue) return blocked(task, issue.fields && result.pause
        ? { ...issue, reason: issue.reason + " " + result.reason } : issue);
      const hint = unavailableActionHint(task.lastControl, plan.request || result.reason);
      const reason = hint ? result.reason.replace(/([^。！？.!?])$/, "$1。") + hint : result.reason;
      if (result.pause) return report("等你处理", reason, "在页面处理后点「继续帮我」，也可以在对话里补充要求。", true);
      if (hint) return report("入口暂不可用", reason, "岸岸未提交。核对操作对象和办理条件后可重新发起。");
      const next = pageNextStep(task.lastControl) ?? (principal.propertyAccess[propertyId] === "READ"
        ? "当前账号只有本店业务查看权限。修改请联系有权限的同事。" : "请由你核对。");
      report("操作进度", reason, "岸岸未提交。" + next);
    } catch (error) {
      if (signal.aborted) return;
      const issue = pageBlocker(task.lastControl);
      const reason = failure(error);
      if (issue && !(error instanceof ApiError) && reason !== changed && reason !== accessChanged) {
        if (issue.handoff) return blocked(task, issue);
        return blocked(task, { ...issue, reason: reason + " " + issue.reason });
      }
      halted(reason);
    }
  }
  const task = taskRef.current;
  const resume = !running && task ? () => void start(task.plan, task) : undefined;
  return { editor, start, running, takeOver, reset, stop, target, progress, resume, history, notice, locateField, dialogClosed };
}

export function CopilotCursor({ target }: { target: HTMLElement }) {
  const frame = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const position = () => {
      const box = target.getBoundingClientRect();
      if (frame.current) Object.assign(frame.current.style, {
        left: box.left - 3 + "px", top: box.top - 3 + "px", width: box.width + 6 + "px", height: box.height + 6 + "px"
      });
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(target);
    window.addEventListener("scroll", position, true);
    window.addEventListener("resize", position);
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", position, true);
      window.removeEventListener("resize", position);
    };
  }, [target]);
  return <div ref={frame} className="copilot-cursor" aria-hidden="true"><MousePointer2 size={32} /></div>;
}
