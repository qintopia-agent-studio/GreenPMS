import { MousePointer2 } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { extensionEligible, type ExtensionPlan } from "../../../../packages/contracts/src/copilot.ts";
import { api } from "../api";
import type { OrderViewDto } from "../types";

export interface ExtensionEditor {
  form: HTMLFormElement;
  view: OrderViewDto;
  blocked: boolean;
  date: string;
  reason: string;
  price: "waiting" | "ready" | "error";
  fill: (patch: { newDepartureDate?: string; reason?: string }) => void;
}

interface Task {
  plan: ExtensionPlan;
  form?: HTMLFormElement;
  touched: Set<string>;
}

const changed = "订单、权限或表单已变化，已停止。请重新核对。";
const pathFor = (plan: ExtensionPlan) => "/orders/" + encodeURIComponent(plan.orderId);

// Only the visible order button and the mounted date editor participate.
// A cancelled run cannot advance after a delayed read or animation.
export function useCopilot(propertyId: string, path: string, open: boolean) {
  const navigate = useNavigate();
  const editor = useRef<ExtensionEditor | null>(null);
  const current = useRef<Task | null>(null);
  const controller = useRef<AbortController | null>(null);
  const route = useRef(path);
  const [progress, setProgress] = useState("");
  const [running, setRunning] = useState(false);
  const [target, setTarget] = useState<HTMLElement | null>(null);

  function stop(message = "", keep = false) {
    controller.current?.abort();
    controller.current = null;
    if (!keep) current.current = null;
    setTarget(null);
    setRunning(false);
    setProgress(message);
  }
  function takeOver(field?: string) {
    if (field) current.current?.touched.add(field);
    if (controller.current) stop(current.current?.form ? "已保留填写内容，未提交。" : "未提交。", true);
    else if (field && !current.current) setProgress("");
  }
  useLayoutEffect(() => () => controller.current?.abort(), []);
  useLayoutEffect(() => {
    const task = current.current;
    if (task && path !== route.current && path !== pathFor(task.plan)) stop();
    else if (!open) takeOver();
    route.current = path;
  }, [open, path]);

  async function start(plan: ExtensionPlan, resume = false) {
    if (controller.current || plan.propertyId !== propertyId || !open) return;
    const task: Task = resume && current.current ? current.current : { plan, touched: new Set() };
    if (!task.form && document.querySelector("dialog[open]")) return stop("请先处理已打开的表单。");
    current.current = task;
    const cancel = new AbortController();
    controller.current = cancel;
    const signal = cancel.signal;
    setRunning(true);
    setProgress("正在重新核对订单与权限");
    const pause = async (ms: number) => {
      await new Promise(resolve => window.setTimeout(resolve, ms));
      signal.throwIfAborted();
    };
    async function locate<T>(read: () => T | null | undefined, timeout = 15000): Promise<T> {
      const until = Date.now() + timeout;
      while (Date.now() < until) {
        signal.throwIfAborted();
        const value = read();
        if (value) return value;
        await pause(60);
      }
      throw new Error("等待页面响应超时，请在当前页面核对。");
    }
    async function point(el: HTMLElement | null, label: string) {
      signal.throwIfAborted();
      if (!el || !el.getClientRects().length || el.matches(":disabled")) throw new Error(changed);
      setProgress(label);
      el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      setTarget(el);
      await pause(1500);
      if (!el.getClientRects().length || el.matches(":disabled")) throw new Error(changed);
    }
    function active() {
      const state = editor.current;
      if (!state || state.form !== task.form || !state.form.isConnected || state.blocked ||
        route.current !== pathFor(plan) || !extensionEligible(state.view, plan)) throw new Error(changed);
      return state;
    }
    try {
      const view = await api.order(plan.orderId, signal);
      signal.throwIfAborted();
      if (!extensionEligible(view, plan)) throw new Error(changed);
      if (!task.form) {
        if (document.querySelector("dialog[open]")) throw new Error(changed);
        if (route.current !== pathFor(plan)) navigate(pathFor(plan));
        const button = await locate(() => route.current === pathFor(plan)
          ? document.querySelector<HTMLButtonElement>('.order-detail-page [data-order-action="ADJUST_DEPARTURE"]') : null);
        await point(button, "打开「调整退房日期」");
        if (document.querySelector("dialog[open]") || route.current !== pathFor(plan)) throw new Error(changed);
        button.click();
        task.form = await locate(() => editor.current?.form, 2500);
      }
      if (!task.touched.has("date") && active().date === plan.from) {
        await point(task.form.querySelector('[data-testid="stay-date-departure"]'), "填写退房日期 · " + plan.to);
        if (active().date !== plan.from) throw new Error(changed);
        active().fill({ newDepartureDate: plan.to });
        await locate(() => active().date === plan.to, 2000);
      }
      if (active().date <= plan.from) throw new Error("请选晚于原退房日的新日期。");
      if (plan.reason && !task.touched.has("reason") && !active().reason) {
        await point(task.form.querySelector('[data-testid="stay-date-reason"]'), "填写住宿日期变更原因");
        if (!active().reason) active().fill({ reason: plan.reason });
      }
      await point(task.form.querySelector("#stay-date-price-result-heading"), "核对库存与费用");
      await locate(() => active().price !== "waiting", 30000);
      const state = active();
      if (state.price !== "ready") throw new Error("试算未通过，请查看表单提示。未提交。");
      stop(state.reason.trim() ? "已试算，请核对表单。订单未变更。" : "已试算，请补充变更原因。订单未变更。");
    } catch (error) {
      if (!signal.aborted) stop(error instanceof Error ? error.message : changed);
    }
  }
  const task = current.current;
  const resume = !running && task ? () => void start(task.plan, true) : undefined;
  return { editor, start, running, takeOver, stop, target, progress, resume };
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
