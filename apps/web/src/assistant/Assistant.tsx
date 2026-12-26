import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useLocation, useNavigate } from "react-router-dom";
import { CopilotCursor, useCopilot } from "./copilot";
import { useImageDraft } from "./useImageDraft";
import { Camera, ImagePlus, ChevronRight, MessageSquare, Plus, Send, Settings, Sparkles, Square, X } from "lucide-react";
import { api, ApiError } from "../api";
import { useWorkspace } from "../session";
import { errorMessage } from "../uiBasic";
import { assistantOrderActions, type AssistantChatReply, type AssistantEntry, type AssistantSettings, type AssistantQuestionFeedback, type AssistantChatRequest } from "../../../../packages/contracts/src/assistant.ts";
import { AssistantContext } from "./context";
import { AssistantMessageContent } from "./AssistantMessageContent";
import { AssistantFeedback } from "./AssistantFeedback";
import "./assistant.css";
export { AssistantTrigger } from "./AssistantTrigger";

export function entryPath(entry: AssistantEntry): string | undefined {
  const paths = { inventory: "/", orders: "/orders", members: "/members", today: "/today", settings: "/settings/ai", order: "/orders" };
  if (!Object.hasOwn(paths, entry.page)) return undefined;
  if (entry.action && (entry.page !== "order" || !assistantOrderActions.includes(entry.action))) return undefined;
  if (entry.page === "order") return entry.orderId ? `/orders/${encodeURIComponent(entry.orderId)}` : undefined;
  if (entry.page === "members" && entry.memberId) return `/members?memberId=${encodeURIComponent(entry.memberId)}`;
  return paths[entry.page];
}
interface FailedQuestion { request: AssistantChatRequest; path: string; generation: number }
interface Message { role: "user" | "assistant"; text: string; thumbnail?: string; path?: string; entries?: AssistantEntry[]; questionId?: string; feedback?: AssistantQuestionFeedback }
export function AssistantProvider({ children }: { children: ReactNode }) {
  const { propertyId, principal } = useWorkspace(), location = useLocation(), navigate = useNavigate();
  const [open, setOpen] = useState(false), [settings, setSettings] = useState<AssistantSettings>();
  const copilot = useCopilot(principal, propertyId, location.pathname, open);
  const [messages, setMessages] = useState<Message[]>([]), [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false), [error, setError] = useState<string>();
  const attachment = useImageDraft(setError);
  const picker = useRef<HTMLInputElement>(null), camera = useRef<HTMLInputElement>(null);
  const [backupRetry, setBackupRetry] = useState<FailedQuestion>();
  const [partial, setPartial] = useState(""), [progress, setProgress] = useState("正在思考…"), [stopped, setStopped] = useState(false);
  const [conversationId, setConversationId] = useState<string>();
  const [guide, setGuide] = useState<AssistantEntry>(), [pending, setPending] = useState<AssistantEntry>();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogHost, setDialogHost] = useState<HTMLDialogElement | null>(null);
  // Keep the portal target stable: switching dialogs must not recreate the
  // conversation, feedback controls or scroll container.
  const [panelHost] = useState(() => typeof document === "undefined" ? null : document.createElement("div"));
  const [mobile, setMobile] = useState(() => typeof window !== "undefined" && window.matchMedia("(max-width: 720px)").matches);
  const generation = useRef(0), controller = useRef<AbortController | undefined>(undefined), inputRef = useRef<HTMLTextAreaElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null), returnFocus = useRef<HTMLElement | null>(null);
  const readingPosition = useRef(0);
  const composing = useRef(false), sending = useRef(false);
  const currentPath = useRef(location.pathname); currentPath.current = location.pathname;
  const orderId = /^\/orders\/([^/]+)$/.exec(location.pathname)?.[1];
  const pageName = location.pathname === "/dashboard" ? "经营概览" : orderId ? "订单详情" : location.pathname === "/" ? "房态" : location.pathname.startsWith("/members") ? "会员" : location.pathname.startsWith("/settings") ? "设置" : location.pathname.startsWith("/today") ? "工作台" : "订单";
  const suggestions = attachment.image ? [
    { title: "读预订截图", prompt: "请提取截图中的入住、离店、房型和住客信息，告诉我还缺什么。" },
    ...(orderId ? [{ title: "帮这单续住", prompt: "根据截图为当前订单准备续住建议，日期不清楚请问我。" }] : [])
  ] : [
    orderId ? { title: "帮这单续住", prompt: "这个订单想续住两晚，帮我核对房态，给出预填和试算建议。" }
      : { title: "新建预订", prompt: "帮我准备一笔新预订，先问我房间、日期和住客信息。" },
    { title: "安排在住客人换房", prompt: "客人入住后想换房，要先核对哪些房态和费用信息？帮我找到办理入口。" },
    { title: "核对会员入住权益", prompt: "办理会员入住前，怎样查找会员档案、核对合同与可用权益，并查看关联订单？" },
    { title: "核对订单与收款", prompt: "客人说已经付款，但订单还有待收款，我该核对哪些记录，再如何打开收款入口？" },
    { title: "处理取消预订", prompt: "客人要取消预订，库存、会员权益和已收款分别要核对什么？帮我找到取消入口。" }
  ];
  const refreshSettings = () => {
    const ticket = generation.current;
    // The settings CAS version also changes for a priority-only swap. Refresh
    // capabilities without clearing context, drafts or the in-flight response.
    void api.assistantSettings(propertyId).then(value => { if (generation.current === ticket) setSettings(value); }).catch(e => { if (generation.current === ticket) setError(errorMessage(e)); });
  };
  useEffect(() => { refreshSettings(); return () => { generation.current++; controller.current?.abort(); }; }, [propertyId]);
  useEffect(() => {
    let previouslyOpen = false;
    const inspect = () => {
      const next = Boolean(document.querySelector("dialog[open]"));
      if (previouslyOpen && !next) { setGuide(undefined); copilot.dialogClosed(); }
      previouslyOpen = next; setDialogOpen(next);
      setDialogHost([...document.querySelectorAll<HTMLDialogElement>("dialog:modal")].at(-1)
        ?? [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].at(-1) ?? null);
    };
    const observer = new MutationObserver(inspect); observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["open"] }); inspect();
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 720px)");
    const change = () => setMobile(query.matches); query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  useLayoutEffect(() => {
    if (!open) return;
    // Apply the pane layout before the next effect reads/restores scroll offsets.
    document.body.classList.add("assistant-is-open");
    if (dialogHost) dialogHost.dataset.assistantOpen = "true";
    return () => { document.body.classList.remove("assistant-is-open"); if (dialogHost) delete dialogHost.dataset.assistantOpen; };
  }, [open, dialogHost]);
  useLayoutEffect(() => {
    if (!panelHost) return;
    panelHost.className = "assistant-portal";
    const focused = panelHost.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    const scroller = messagesRef.current;
    const visible = scroller?.isConnected && scroller.getClientRects().length;
    const scrollTop = visible ? scroller.scrollTop : readingPosition.current;
    (dialogHost ?? document.body).appendChild(panelHost);
    // Browsers can reset scroll offsets when a node moves or its old dialog is
    // removed, even though React keeps the same portal subtree.
    if (scroller?.getClientRects().length) scroller.scrollTop = scrollTop;
    readingPosition.current = scrollTop;
    focused?.focus({ preventScroll: true });
  }, [dialogHost, panelHost]);
  useLayoutEffect(() => {
    // A hidden scroller reports zero and cannot restore an offset until shown.
    if (open && messagesRef.current) messagesRef.current.scrollTop = readingPosition.current;
  }, [open]);
  useLayoutEffect(() => () => { panelHost?.remove(); }, [panelHost]);
  useEffect(() => {
    if (open) inputRef.current?.focus({ preventScroll: true });
    else {
      const activeDialog = document.querySelector<HTMLDialogElement>("dialog:modal");
      const target = activeDialog?.querySelector<HTMLElement>("button:not(:disabled), input:not(:disabled), textarea:not(:disabled)") ?? returnFocus.current;
      target?.focus({ preventScroll: true });
    }
  }, [open]);
  const followResponse = useRef(true);
  useEffect(() => { const el = messagesRef.current; if (el && open && followResponse.current) el.scrollTop = el.scrollHeight; }, [messages, partial, busy, error, open]);
  useEffect(() => {
    if (!open) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (event.target instanceof Element && event.target.closest("dialog") && !event.target.closest("#ai-assistant-panel")) return;
      event.preventDefault();
      setOpen(false);
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [open]);
  const previousPath = useRef(location.pathname);
  useEffect(() => {
    const changed = previousPath.current !== location.pathname;
    previousPath.current = location.pathname;
    if (changed && guide?.orderId && location.pathname !== `/orders/${encodeURIComponent(guide.orderId)}`) { setGuide(undefined); setPending(undefined); }
  }, [location.pathname, guide]);
  const close = () => { setOpen(false); };
  const toggle = () => { if (open) close(); else { returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; setOpen(true); } };
  const openEntry = (entry: AssistantEntry) => {
    const path = entryPath(entry);
    if (!path) { setError("助手返回的入口不可用。"); return; }
    if (document.querySelector("dialog[open]")) { setError("请先完成或取消当前表单，再打开新的入口。"); return; }
    copilot.stop();
    setGuide(entry); setPending(entry.action ? entry : undefined); setError(undefined);
    navigate(path);
  };
  const finishEntry = (failure?: string) => {
    setPending(undefined);
    if (failure) { setGuide(undefined); setError(failure); }
  };
  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(() => finishEntry("操作页面未能及时载入，请检查连接后重新打开。"), 15_000);
    return () => window.clearTimeout(timer);
  }, [pending]);
  const stop = () => { setBackupRetry(undefined); controller.current?.abort(); };
  const newConversation = () => { copilot.stop(); attachment.clear(); generation.current++; controller.current?.abort(); sending.current = false; setBusy(false); setPartial(""); setStopped(false); setConversationId(undefined); setMessages([]); setError(undefined); setBackupRetry(undefined); setGuide(undefined); setPending(undefined); refreshSettings(); };
  function questionKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (mobile || event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    // IME confirmation is not a send command; keyCode 229 covers Safari's composition boundary.
    if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat) void send();
  }
  async function send(event?: FormEvent, prompt?: string, retry?: FailedQuestion) {
    event?.preventDefault();
    if (retry && (retry.generation !== generation.current || retry.request.propertyId !== propertyId)) return;
    const image = retry ? retry.request.image : prompt === undefined ? attachment.image : undefined;
    const message = (retry?.request.message ?? prompt ?? draft).trim() || (image ? "请读图说明内容。若是当前在住订单的明确续住需求，给出续住建议。不确定就追问，不提交。" : "");
    if (copilot.running || attachment.reading || !message || busy || sending.current || !settings?.enabled) return;
    copilot.stop();
    sending.current = true;
    const ticket = generation.current, path = retry?.path ?? location.pathname;
    const request: AssistantChatRequest = retry ? { ...retry.request, useBackup: true } : { propertyId, message, ...(image ? { image } : {}), source: prompt === undefined ? "USER" : "SUGGESTION", page: pageName, ...(orderId ? { orderId: decodeURIComponent(orderId) } : {}), ...(conversationId ? { conversationId } : {}) };
    const active = new AbortController(); controller.current = active;
    followResponse.current = true;
    setBusy(true); setError(undefined); setBackupRetry(undefined);
    if (image && !retry) attachment.clear();
    setDraft(current => retry && current.trim() !== message ? current : "");
    setPartial(""); setStopped(false); setProgress("正在思考…");
    let streamedText = "";
    if (!retry) {
      const sent: Message = image
        ? { role: "user", text: draft.trim(), ...(attachment.thumbnail ? { thumbnail: attachment.thumbnail } : {}) }
        : { role: "user", text: message };
      setMessages(current => [...current, sent]);
    }
    try {
      const result: AssistantChatReply = await api.assistantChat(request, active.signal, event => {
        if (ticket !== generation.current || active.signal.aborted) return;
        if (event.type === "status") {
          streamedText = ""; setPartial("");
          setProgress(event.phase === "tool" ? "正在查询资料…" : "正在思考…");
        } else if (event.type === "delta") {
          streamedText += event.text;
          if (streamedText.length > 12000) throw new Error("回答过长，请缩小问题范围后重试。");
          setPartial(streamedText); setProgress("正在回答…");
        }
      });
      if (ticket !== generation.current) return;
      setConversationId(result.conversationId);
      setMessages(current => [...current, { role: "assistant", path, text: result.text, entries: result.entries, ...(result.questionId ? { questionId: result.questionId } : {}) }]);
      const entry = result.entries[0];
      const requestsNavigation = /打开|跳转|带我去/.test(message)
        && !/(?:怎么|如何|怎样|哪里|不要|别|不用|无需|先不|禁止)[^，。！？\n]*(?:打开|跳转|带我去)/.test(message);
      if (entry && (image || entry.extension || !requestsNavigation)) return;
      if (entry && currentPath.current === path) openEntry(entry);
      else if (entry) setError("你已切换页面，助手没有自动跳转。可点击回答中的入口继续。");
    } catch (e) { if (ticket === generation.current) {
      if (active.signal.aborted) setStopped(true); else {
        setError(errorMessage(e));
        if (!request.useBackup && e instanceof ApiError && e.status !== 401 && e.status !== 403 && e.details && typeof e.details === "object" && "backupRetryAvailable" in e.details && e.details.backupRetryAvailable === true) {
          setBackupRetry({ request, path, generation: ticket });
        }
      }
      setDraft(current => current || message);
    } }
    finally { if (ticket === generation.current) { sending.current = false; setBusy(false); setPartial(""); } }
  }
  const panel = <aside id="ai-assistant-panel" className="assistant-panel" hidden={!open} role="complementary" aria-label="AI 助手" data-testid="ai-assistant-panel" onKeyDown={event => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); close(); }
      if (event.key === "Tab" && dialogHost?.matches(":modal")) {
        const controls = [...dialogHost.querySelectorAll<HTMLElement>("button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex='-1'])")].filter(el => el.getClientRects().length > 0);
        if (!event.shiftKey && document.activeElement === controls.at(-1)) { event.preventDefault(); controls[0]?.focus(); }
        if (event.shiftKey && document.activeElement === controls[0]) { event.preventDefault(); controls.at(-1)?.focus(); }
      }
    }}>
      <header className="assistant-header"><div><Sparkles size={18} aria-hidden="true" /><strong>PMS Copilot</strong></div><div><button type="button" className="icon-button" aria-label="新建对话" title="新建对话" onClick={newConversation}><Plus size={18} /></button>{settings?.canManage ? <button type="button" className="icon-button" aria-label="模型设置" title="模型设置" onClick={() => { if (dialogOpen) { setError("请先完成或取消当前表单，再打开模型设置。"); return; } navigate("/settings/ai"); }}><Settings size={18} /></button> : null}<button type="button" className="icon-button" aria-label="关闭 AI 助手" onClick={close}><X size={19} /></button></div></header>
      {copilot.progress ? <div className="copilot-progress">
        <div role="status">
          {copilot.running ? <strong>正在帮你操作</strong> : copilot.resume ? <strong>已停止，由你接管</strong> : copilot.history.length ? <strong>请核对页面 · 未代提交</strong> : null}
          <span>{copilot.progress}</span>
          {copilot.history.length ? <details className="copilot-trail"><summary>已执行 {copilot.history.length} 步 · {copilot.history.at(-1)}</summary>
            <ol>{copilot.history.map((step, index) => <li key={index}>{step}</li>)}</ol></details> : null}
        </div>
        {copilot.running ? <button key="stop" type="button" className="button button-danger" onClick={() => copilot.takeOver()}>
          <Square size={14} fill="currentColor" aria-hidden="true" />停止帮我操作
        </button> : copilot.resume ? <button key="resume" type="button" className="button button-primary" onClick={copilot.resume}>继续帮我</button>
          : <button key="dismiss" type="button" className="icon-button" aria-label="关闭进度" onClick={() => copilot.stop()}><X size={16}/></button>}
      </div> : null}
      <div className="assistant-messages" ref={messagesRef} aria-live="polite" aria-busy={busy} onScroll={event => {
        const el = event.currentTarget;
        if (!el.isConnected || !el.getClientRects().length) return;
        readingPosition.current = el.scrollTop;
        followResponse.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
      }}>
        {!messages.length ? <div className="assistant-welcome"><MessageSquare size={27} aria-hidden="true" /><h2>需要帮你做什么？</h2>
          <button type="button" className="button button-primary copilot-invite" disabled={!settings?.enabled || busy}
            onClick={() => { setDraft(value => value || "帮我操作，"); inputRef.current?.focus(); }}>
            <Sparkles size={16} />帮我操作</button><p>说出目标或粘贴截图，点「帮我操作」看光标定位、填写。随时可以停下接管，提交由你确认。</p>{settings && !settings.enabled ? <p className="assistant-notice">助手尚未启用，请管理员在设置中配置模型连接。</p> : null}<div className="assistant-suggestions">{suggestions.map(({ title, prompt }) => <button type="button" key={title} onClick={() => {
          if (!attachment.image) return void send(undefined, prompt);
          setDraft(prompt);
          inputRef.current?.focus();
        }} disabled={busy || attachment.reading || !settings?.enabled || (!!attachment.image && !!draft.trim())}><span><strong>{title}</strong><small>{prompt}</small></span><ChevronRight size={16} aria-hidden="true" /></button>)}</div></div> : messages.map((m, i) => <article className={`assistant-message assistant-message-${m.role}`} key={i}><span className="assistant-message-author">{m.role === "user" ? "你" : "AI 助手"}</span>{m.role === "assistant" ? <AssistantMessageContent text={m.text} /> : <div className="assistant-message-text">
          {m.thumbnail ? <img className="copilot-thumbnail" src={m.thumbnail} alt="已发送图片" /> : null}
          {m.text ? <span>{m.text}</span> : null}
        </div>}{m.entries?.map((entry, index) => entry.extension ? <section className="copilot-plan" key={index}>
          <strong>{entry.extension.room} · 续住</strong>
          <div>退房日期　{entry.extension.from} → {entry.extension.to}</div>
          <div>原因　{entry.extension.reason || "待你补充"}</div>
          <small>打开表单，预填并试算。不会提交。</small>
          {!copilot.running && !copilot.resume ? <button type="button" className="button button-primary" disabled={busy || !!pending || dialogOpen || i !== messages.length - 1 || m.path !== location.pathname}
            onClick={() => conversationId && void copilot.start({ conversationId, extension: entry.extension! })}><Sparkles size={16}/>帮我操作</button> : null}
        </section> : <div className="assistant-entry" key={index}><button type="button" className="button button-secondary" onClick={() => openEntry(entry)}>打开{entry.label}</button><ol>{entry.steps.map(step => <li key={step}>{step}</li>)}</ol></div>)}
        {m.role === "assistant" && i === messages.length - 1 && !m.entries?.some(e => e.extension) &&
          conversationId && !busy && !copilot.running && !copilot.resume ? <section className="copilot-plan">
            <strong>按上面的需求操作</strong>
            <small>会将可用控件和选项交给模型逐步定位、预填。可随时接管，提交由你确认。</small>
            <button type="button" className="button button-primary" disabled={!!pending || !settings?.enabled}
              onClick={() => {
                if (m.path !== location.pathname && !m.entries?.some(e => entryPath(e)?.split("?")[0] === location.pathname)) {
                  setError("页面已切换，请在当前页面重新描述任务。");
                  return;
                }
                const entry = m.entries?.[0];
                const destination = !dialogOpen && entry && (entry.orderId || entry.memberId) ? entryPath(entry) : undefined;
                void copilot.start({ conversationId, ...(destination ? { destination } : {}) });
              }}><Sparkles size={16}/>帮我操作</button>
          </section> : null}
        {m.questionId ? <AssistantFeedback questionId={m.questionId} propertyId={propertyId} selected={m.feedback} onSaved={feedback => setMessages(current => current.map(message => message.questionId === m.questionId ? { ...message, feedback } : message))} /> : null}</article>)}
        {busy && partial ? <article className="assistant-message assistant-message-assistant assistant-message-partial"><span className="assistant-message-author">AI 助手 · 回答中</span><AssistantMessageContent text={partial} /></article> : null}
        {busy ? <p className="assistant-wait" role="status">{progress}</p> : null}
        {stopped ? <p className="assistant-wait" role="status">已停止生成，可以修改问题后重新发送。</p> : null}
        {error ? <div className="assistant-error" role="alert">{error}{backupRetry && !busy ? <div className="assistant-backup-retry"><button type="button" className="button button-secondary" onClick={() => void send(undefined, undefined, backupRetry)} disabled={!settings?.enabled}>用备用重新回答</button><p className="assistant-setting-hint">重新回答上一条失败的问题，保留其原有上下文；会产生新的模型调用。</p></div> : null}</div> : null}
      </div>
      <form hidden={copilot.running} className="assistant-composer" onSubmit={event => void send(event)}
        onPaste={event => { if (event.clipboardData.files.length) { event.preventDefault(); if (!busy) void attachment.select(event.clipboardData.files); } }}
        onDragOver={event => event.preventDefault()}
        onDrop={event => { event.preventDefault(); if (!busy) void attachment.select(event.dataTransfer.files); }}>
        {[picker, camera].map((ref, i) => <input key={i} ref={ref} hidden type="file" accept="image/jpeg,image/png,image/webp" capture={i ? "environment" : undefined}
          onChange={event => { if (event.target.files) void attachment.select(event.target.files); event.target.value = ""; }} />)}
        {attachment.image || attachment.reading ? <div className="copilot-attachment">
          {attachment.image ? <img src={attachment.image} alt="待发送图片" /> : null}
          <small>{attachment.reading ? "正在读取…" : "发送后原图将交给模型识别"}</small>
          <button type="button" className="icon-button" aria-label="移除图片" onClick={attachment.clear}><X size={16}/></button>
        </div> : null}
        <label className="sr-only" htmlFor="assistant-question">向 AI 助手提问</label>
        <textarea id="assistant-question" ref={inputRef} value={draft} onChange={e => setDraft(e.target.value)} onKeyDown={questionKeyDown}
          onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
          aria-describedby="assistant-input-hint" maxLength={4000} placeholder="描述你想完成的事情…" rows={3} />
        <div className="copilot-actions">
          <button type="button" className="icon-button" title="上传图片" aria-label="上传图片" disabled={busy || attachment.reading} onClick={() => picker.current?.click()}><ImagePlus size={19}/></button>
          {mobile && !busy ? <button type="button" className="icon-button" aria-label="拍照" onClick={() => camera.current?.click()}><Camera size={19}/></button> : null}
          <div className="assistant-composer-help"><small>业务操作由你确认</small><small id="assistant-input-hint">{mobile ? "回车换行，点击发送" : "回车发送 · Shift + 回车换行"}</small></div>
          {busy ? <button className="button button-secondary" type="button" onClick={stop}><Square size={14} aria-hidden="true" />停止生成</button> : null}
          <button className="button button-primary" type="submit" disabled={busy || attachment.reading || (!draft.trim() && !attachment.image) || !settings?.enabled}><Send size={16} aria-hidden="true" />发送</button>
        </div>
      </form>
    </aside>;
  return <AssistantContext.Provider value={{ copilot, open, toggle, settings, refreshSettings, guide, pending, finishEntry }}>
    {children}
    {panelHost ? createPortal(panel, panelHost) : null}
    {panelHost && open && copilot.target ? createPortal(<CopilotCursor target={copilot.target}/>, panelHost) : null}
    {!open && guide && !dialogOpen ? <button type="button" className="assistant-resume button button-secondary" onClick={() => setOpen(true)}><MessageSquare size={16} />返回 AI 对话</button> : null}
  </AssistantContext.Provider>;
}
