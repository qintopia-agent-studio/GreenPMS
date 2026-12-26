import { useRef, type PointerEvent } from "react";
import { Anan } from "./Anan";
import { useAssistant } from "./context";

function movePortrait(button: HTMLButtonElement, top: number) {
  const bounded = Math.max(10, Math.min(top, window.innerHeight - button.offsetHeight - 10));
  button.style.setProperty("--anan-top", `${100 * bounded / window.innerHeight}dvh`);
}

export function AssistantTrigger({ mobile = false, compact = false }: { mobile?: boolean; compact?: boolean }) {
  const assistant = useAssistant();
  const drag = useRef<{ id: number; x: number; y: number; top: number } | null>(null);
  const skipClick = useRef(false);
  if (!assistant) return null;
  const { open, copilot } = assistant;
  const waiting = !!copilot.resume && !open;
  const count = copilot.notice?.fields?.length;
  const greeting = waiting ? (count ? "待补充 " + count + " 项" : "等你继续") : open ? "对话中" : "需要帮忙吗？";

  function startDrag(event: PointerEvent<HTMLButtonElement>) {
    if (!event.isPrimary || event.button !== 0) return;
    skipClick.current = false;
    const button = event.currentTarget;
    if (getComputedStyle(button).position !== "fixed") return;
    button.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, top: button.getBoundingClientRect().top };
  }

  function moveDrag(event: PointerEvent<HTMLButtonElement>) {
    const start = drag.current;
    if (start?.id !== event.pointerId) return;
    const dy = event.clientY - start.y;
    if (!skipClick.current && Math.hypot(event.clientX - start.x, dy) < 5) return;
    skipClick.current = true;
    movePortrait(event.currentTarget, start.top + dy);
  }

  return <button type="button"
    className={`assistant-trigger${mobile ? " assistant-trigger-mobile" : ""}${compact ? " assistant-trigger-compact" : ""}`}
    onPointerDown={startDrag}
    onPointerMove={moveDrag}
    onLostPointerCapture={event => {
      if (drag.current?.id === event.pointerId) drag.current = null;
    }}
    onKeyDown={event => {
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      const button = event.currentTarget;
      if (getComputedStyle(button).position !== "fixed") return;
      event.preventDefault();
      movePortrait(button, button.getBoundingClientRect().top + (event.key === "ArrowUp" ? -40 : 40));
    }}
    onClick={event => {
      if (!skipClick.current || event.detail === 0) assistant.toggle();
      skipClick.current = false;
    }}
    aria-expanded={open} aria-controls="ai-assistant-panel"
    aria-label="岸岸 AI 助手" aria-description={greeting} data-waiting={waiting}>
    <Anan />
    {!compact && <span className="anan-greeting">
      <strong>岸岸</strong>
      {!mobile && <small>{greeting}</small>}
      {!mobile && <small className="anan-drag-hint">可上下拖动或按 ↑ ↓</small>}
    </span>}
  </button>;
}
