import { Anan } from "./Anan";
import { useAssistant } from "./context";

export function AssistantTrigger({ mobile = false, compact = false }: { mobile?: boolean; compact?: boolean }) {
  const assistant = useAssistant();
  if (!assistant) return null;
  const { open, copilot } = assistant;
  const waiting = !!copilot.resume && !open;
  const greeting = waiting ? "等你继续" : open ? "对话中" : "需要帮忙吗？";
  return <button type="button"
    className={`assistant-trigger${mobile ? " assistant-trigger-mobile" : ""}${compact ? " assistant-trigger-compact" : ""}`}
    onClick={assistant.toggle} aria-expanded={open} aria-controls="ai-assistant-panel"
    aria-label="岸岸 AI 助手" title={open ? "收起岸岸" : "和岸岸聊聊"} data-waiting={waiting}>
    <Anan />
    {!compact && <span className="anan-greeting">
      <strong>岸岸</strong>
      {!mobile && <small>{greeting}</small>}
    </span>}
  </button>;
}
