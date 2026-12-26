import { MousePointer2 } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { extensionEligible, type ExtensionPlan } from "../../../../packages/contracts/src/copilot.ts";
import { api } from "../api";
import { calendarRange } from "./calendar";
import type { OrderViewDto, PrincipalDto } from "../types";
import { activeLayer, applyStep, changed, controlFor, current, pageSnapshot, parseBatch, type Control, type ScreenOffset, type Step } from "./page-controls";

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
  extension?: ExtensionPlan;
  destination?: string;
}
interface Task {
  plan: Plan;
  form?: HTMLFormElement;
  touched: Set<HTMLElement>;
  done: string[];
  expectedPath?: string;
  expectedHref?: string;
  changing?: boolean;
  openingPage?: boolean;
  lastPath: string;
  layer: HTMLElement | undefined;
}
const pathFor = (plan: ExtensionPlan) => "/orders/" + encodeURIComponent(plan.orderId);
function grants(p: PrincipalDto, id: string) {
  return JSON.stringify([p.subjectId, p.credentialType, p.propertyAccess[id],
    [...p.allowedActions[id] ?? []].sort(), [...p.propertyCommandGrants[id] ?? []].sort()]);
}

export function useCopilot(principal: PrincipalDto, propertyId: string, path: string, open: boolean) {
  const navigate = useNavigate();
  const editor = useRef<ExtensionEditor | null>(null);
  const taskRef = useRef<Task | null>(null);
  const controller = useRef<AbortController | null>(null);
  const issuing = useRef(false);
  const route = useRef(path);
  const [progress, setProgress] = useState("");
  const [running, setRunning] = useState(false);
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const [history, setHistory] = useState<string[]>([]);

  function stop(message = "", keep = false) {
    controller.current?.abort();
    controller.current = null;
    if (!keep) taskRef.current = null;
    setTarget(null);
    setRunning(false);
    setProgress(message);
    if (!message) setHistory([]);
  }
  function dialogClosed() {
    // The room selection dialog hands off to the quote editor on activation.
    if (!taskRef.current?.changing) stop();
  }
  function takeOver() {
    if (controller.current) stop("已暂停后续步骤，保留当前内容。未提交。", true);
  }
  useLayoutEffect(() => {
    function interrupt(e: Event) {
      const task = taskRef.current;
      if (!task || issuing.current || !(e.target instanceof Element) || e.target.closest(".assistant-portal")) return;
      if ((e.type === "input" || e.type === "change") && e.target instanceof HTMLElement) task.touched.add(e.target);
      takeOver();
    }
    const leave = () => {
      // The order page's in-page anchors also emit popstate.
      if (controller.current && taskRef.current?.expectedHref === location.href) return;
      stop();
    };
    const visibility = () => { if (document.hidden) takeOver(); };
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
    if (task && path !== route.current && path !== task.expectedPath && !handoff) stop(changed);
    else if (!open) takeOver();
    route.current = path;
  }, [open, path]);

  async function start(plan: Plan, prior?: Task) {
    if (controller.current || !open) return;
    const task: Task = prior ?? { plan, touched: new Set(), done: [], lastPath: path, layer: activeLayer() };
    if (prior && (task.lastPath !== path || task.layer !== activeLayer())) return stop(changed);
    taskRef.current = task;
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
    async function authorize() {
      const fresh = await api.me();
      signal.throwIfAborted();
      if (grants(fresh, propertyId) !== grants(principal, propertyId) || !fresh.propertyAccess[propertyId]) throw new Error(changed);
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
      if (task.done.length >= 32 || !current(c) || task.touched.has(c.el) && step.op === "fill") throw new Error(changed);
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
      const view = await api.order(p.orderId, signal);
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
    async function pageSteps() {
      if (!prior && plan.destination && !activeLayer()) await go(plan.destination);
      let last = "";
      let offset: ScreenOffset | undefined;
      rounds: for (let round = 0; round < 12; round++) {
        setTarget(null);
        setProgress(task.done.length ? "正在核对页面变化，准备下一步" : "正在识别可用入口和表单");
        await pause(550);
        await locate(() => {
          const scope = activeLayer() ?? document.querySelector("#main-content");
          return scope && ![...scope.querySelectorAll(
            '.loading-block, .room-status-pricing-progress:not(.is-idle), [aria-busy="true"]'
          )].some(el => !el.closest(".assistant-portal") && el.getClientRects().length);
        }, 30000);
        const { controls, screen, next } = pageSnapshot(el => task.touched.has(el), task.done, offset);
        if (!controls.length) throw new Error("没有找到可用控件，请核对页面和权限。");
        const reply = await api.assistantChat({ propertyId, conversationId: plan.conversationId, screen,
          message: "界面操作", page: "界面操作" }, signal, () => {});
        signal.throwIfAborted();
        if (reply.conversationId !== plan.conversationId) throw new Error(changed);
        const batch = parseBatch(reply.text, controls);
        if (batch.next) {
          if (!next) throw new Error(changed);
          offset = next;
          continue;
        }
        offset = undefined;
        if (!batch.steps.length) return batch.note || "请在当前页面核对。未提交。";
        const key = JSON.stringify([location.href, batch.steps.map(s => [controls[s.id]!.group, controls[s.id]!.label, s.op, s.value])]);
        if (last === key) throw new Error("页面没有按预期变化，已停止重复操作。请核对当前页面。");
        last = key;
        for (const step of batch.steps) {
          const c = controls[step.id]!;
          await execute(c, step);
          if (step.op === "point") return "请你核对并操作「" + c.label + "」。未提交。";
          if (step.op === "fill" && c.el.dataset.copilotView) continue rounds;
        }
        if (batch.note && !["range", "click"].includes(batch.steps.at(-1)!.op)) return batch.note;
      }
      throw new Error("本次步骤较多，已停下。请核对后继续描述剩余任务。");
    }
    try {
      await authorize();
      const result = plan.extension ? await extensionSteps(plan.extension) : await pageSteps();
      signal.throwIfAborted();
      stop(result);
    } catch (error) {
      if (!signal.aborted) stop(error instanceof Error ? error.message : changed);
    }
  }
  const task = taskRef.current;
  const resume = !running && task ? () => void start(task.plan, task) : undefined;
  return { editor, start, running, takeOver, stop, target, progress, resume, history, dialogClosed };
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
