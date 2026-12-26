import { useEffect, useMemo, useRef, useState } from "react";
import { CalendarDays, ChevronRight, DoorOpen, LogIn, LogOut, RefreshCw } from "lucide-react";
import { Link } from "react-router-dom";
import type { CommandType, WorkbenchExceptionGroup } from "@qintopia/contracts";
import { api } from "../api";
import { commandRecoveryAvailable, principalCan, useWorkspace } from "../session";
import type { CommandCapability, CommandRequest, OrderRowDto } from "../types";
import { localDateInTimeZone } from "../dates";
import { useWorkbenchExceptions, WorkbenchExceptionsQueue } from "../workbenchExceptions";
import { usePaymentReconciliation, PaymentReconciliationQueue } from "../paymentReconciliation";
import { workbenchExceptionCounts } from "../workbenchExceptionCounts";
import {
  CommandDialog,
  type CommandDialogCloseContext,
  CommandResultNotice,
  CommandRecoveryBar,
  DamagedCommandRecoveryNotice,
  businessStatusLabel,
  EmptyState,
  formatDate,
  guestName,
  InlineError,
  isTerminalCommandRecovery,
  LoadingBlock,
  QuoteRecoveryConflictNotice,
  recoveryCommandRequest,
  StatusBadge,
  usePersistentCommandRecovery
} from "../ui";

export type TodayTab = "ARRIVALS" | "IN_HOUSE" | "DEPARTURES" | "EXCEPTIONS";

const tabs: Array<{ id: TodayTab; label: string }> = [
  { id: "ARRIVALS", label: "今日到店" },
  { id: "IN_HOUSE", label: "在住" },
  { id: "DEPARTURES", label: "今日离店" },
  { id: "EXCEPTIONS", label: "异常" }
];

export function buildTodayBuckets(
  orders: readonly OrderRowDto[],
  browsingDate: string
): Record<Exclude<TodayTab, "EXCEPTIONS">, OrderRowDto[]> {
  return {
    ARRIVALS: orders.filter((order) => order.arrival_date === browsingDate && order.status === "RESERVED"),
    IN_HOUSE: orders.filter((order) => order.status === "CHECKED_IN" && order.stay_status === "IN_HOUSE"),
    DEPARTURES: orders.filter((order) => order.departure_date === browsingDate && order.status === "CHECKED_IN" && order.stay_status === "IN_HOUSE")
  };
}

export function todayQueueStatusLabel(
  tab: TodayTab,
  order: Pick<OrderRowDto, "status" | "departure_date">,
  currentBusinessDate: string
): string {
  if (tab !== "DEPARTURES" || order.status !== "CHECKED_IN") return businessStatusLabel(order.status);
  if (order.departure_date < currentBusinessDate) return "未退";
  if (order.departure_date === currentBusinessDate) return "待退房";
  return businessStatusLabel(order.status);
}

export function todayArrivalActionAllowed(
  order: Pick<OrderRowDto, "status" | "stay_status" | "arrival_date">,
  browsingDate: string,
  businessDate: string
): boolean {
  return order.status === "RESERVED"
    && order.stay_status === "PLANNED"
    && order.arrival_date === browsingDate
    && browsingDate === businessDate;
}

export function TodayPage() {
  const { meta, principal, propertyId } = useWorkspace();
  const commandRecovery = usePersistentCommandRecovery({ subjectId: principal.subjectId, scopeId: `property:${propertyId}` });
  const recoveryPendingAllowed = commandRecoveryAvailable(principal, propertyId, commandRecovery.pending?.commandType);
  const canCheckIn = principalCan(principal, propertyId, "CHECK_IN");
  const canCheckOut = principalCan(principal, propertyId, "CHECK_OUT");
  const propertyTimezone = meta.properties.find((property) => property.id === propertyId)?.timezone ?? "UTC";
  const [orders, setOrders] = useState<OrderRowDto[]>([]);
  const [browsingDate, setBrowsingDate] = useState(() => localDateInTimeZone(propertyTimezone));
  const [currentBusinessDate, setCurrentBusinessDate] = useState(() => localDateInTimeZone(propertyTimezone));
  const dateEdited = useRef(false);
  const previousPropertyId = useRef(propertyId);
  const [tab, setTab] = useState<TodayTab>("ARRIVALS");
  const [exceptionGroup, setExceptionGroup] = useState<WorkbenchExceptionGroup>("BUSINESS");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>();
  const [recoveryError, setRecoveryError] = useState<unknown>();
  const [refreshToken, setRefreshToken] = useState(0);
  const exceptions = useWorkbenchExceptions(propertyId, refreshToken, exceptionGroup);
  const paymentReconciliation = usePaymentReconciliation(propertyId, refreshToken, tab === "EXCEPTIONS" && exceptionGroup === "FINANCIAL");
  const exceptionCounts = workbenchExceptionCounts(propertyId, exceptions.state, paymentReconciliation.state);
  const [command, setCommand] = useState<CommandRequest>();
  const [recoveryDialogOpen, setRecoveryDialogOpen] = useState(false);
  const [commandNotice, setCommandNotice] = useState<string>();
  const commandsBlocked = commandRecovery.blocked && recoveryPendingAllowed;

  useEffect(() => {
    if (previousPropertyId.current === propertyId) return;
    previousPropertyId.current = propertyId;
    setExceptionGroup("BUSINESS");
    setCommand(undefined);
    setRecoveryDialogOpen(false);
    setRecoveryError(undefined);
    setCommandNotice(undefined);
    const localDate = localDateInTimeZone(propertyTimezone);
    setCurrentBusinessDate(localDate);
    if (!dateEdited.current) setBrowsingDate(localDate);
  }, [propertyId, propertyTimezone]);

  useEffect(() => {
    const interval = window.setInterval(() => {
      if (localDateInTimeZone(propertyTimezone) !== currentBusinessDate) {
        setRefreshToken((value) => value + 1);
      }
    }, 30_000);
    return () => window.clearInterval(interval);
  }, [currentBusinessDate, propertyTimezone]);

  useEffect(() => {
    let current = true;
    setLoading(true);
    setOrders([]);
    setError(undefined);
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(new Error("今日工作读取超时，请重试")), 12_000);
    api.orders(propertyId, undefined, { workDate: browsingDate, signal: controller.signal })
      .then((response) => {
        if (!current) return;
        setOrders(response.orders);
        setCurrentBusinessDate(response.businessDate);
        if (!dateEdited.current) setBrowsingDate(response.businessDate);
      })
      .catch((nextError) => current && setError(controller.signal.aborted ? controller.signal.reason : nextError))
      .finally(() => { window.clearTimeout(timeout); if (current) setLoading(false); });
    return () => { current = false; controller.abort(); window.clearTimeout(timeout); };
  }, [propertyId, browsingDate, refreshToken]);

  const buckets = useMemo(() => buildTodayBuckets(orders, browsingDate), [browsingDate, orders]);

  function directCommand(order: OrderRowDto, commandType: CommandType, title: string) {
    if (!principalCan(principal, propertyId, commandType as CommandCapability)) return;
    if (commandsBlocked) return;
    setRecoveryDialogOpen(false);
    setCommand({
      commandType,
      title,
      presentation: "FULFILLMENT",
      description: commandType === "CHECK_IN"
        ? "核对后将住宿状态更新为在住；会员住宿会同时核销本次仍冻结的权益。"
        : "核对后将住宿状态更新为已退房并释放后续住宿库存；退房不会重复核销会员权益。",
      input: { propertyId, orderId: order.id }
    });
  }

  function openRecoveryDialog() {
    if (!commandRecovery.pending || !recoveryPendingAllowed) return;
    setRecoveryDialogOpen(true);
    setCommand(recoveryCommandRequest(commandRecovery.pending));
  }

  async function closeCommandDialog(context?: CommandDialogCloseContext) {
    let refreshAfterClose = context?.receipt.businessCommitted === true;
    if (context || (commandRecovery.pending && isTerminalCommandRecovery(commandRecovery.pending.state))) {
      refreshAfterClose ||= commandRecovery.pending?.state === "EXECUTED";
      if (await commandRecovery.clearResolved()) setRecoveryError(undefined);
      else setRecoveryError(new Error("无法清除已收口的本地恢复记录；为避免重复履约，写命令继续保持暂停"));
    }
    setCommand(undefined);
    setRecoveryDialogOpen(false);
    if (refreshAfterClose) setRefreshToken((value) => value + 1);
  }

  const visible = tab === "EXCEPTIONS" ? [] : buckets[tab];

  return (
    <div className="today-page">
      <header className="page-heading page-heading-actions">
        <div><p className="eyebrow">前台日常</p><h1>工作台</h1></div>
        <div className="today-date"><CalendarDays aria-hidden="true" size={17} /><label><span className="sr-only">营业日期</span><input data-copilot="draft" type="date" value={browsingDate} onChange={(event) => { if (event.target.value) { dateEdited.current = true; setBrowsingDate(event.target.value); } }} /></label><button data-copilot="open" className="button button-secondary button-small" type="button" onClick={() => { dateEdited.current = false; setBrowsingDate(currentBusinessDate); }}>今天</button><button data-copilot="open" className="icon-button" type="button" onClick={() => setRefreshToken((value) => value + 1)} aria-label="刷新工作台" title="刷新"><RefreshCw className={loading || exceptions.state.loading || paymentReconciliation.state.loading ? "spin" : ""} aria-hidden="true" size={18} /></button></div>
      </header>
      <InlineError error={recoveryError} title="恢复记录未收口" />
      {commandRecovery.canDiscardCorrupt
        ? <DamagedCommandRecoveryNotice error={commandRecovery.error} onDiscard={commandRecovery.discardCorruptAfterReview} testId="today-damaged-command-recovery" />
        : <InlineError error={commandRecovery.error} title="本地命令恢复记录不可用" />}
      <QuoteRecoveryConflictNotice conflict={commandRecovery.conflict} testId="today-quote-recovery-conflict" />
      <CommandResultNotice message={commandNotice} onDismiss={() => setCommandNotice(undefined)} />
      {commandRecovery.pending && recoveryPendingAllowed ? <CommandRecoveryBar recovery={commandRecovery.pending} onOpen={openRecoveryDialog} testId="today-command-recovery" /> : null}
      {commandRecovery.pending && !recoveryPendingAllowed ? <section className="recovery-bar" role="status" data-testid="today-command-recovery-forbidden"><div><strong>原操作当前无权继续</strong><p>当前账号已没有该命令授权，恢复入口已隐藏；只读查看不受影响。</p></div></section> : null}
      <div className="today-tabs" role="tablist" aria-label="工作台分类">
          {tabs.map((item) => <button data-copilot="open" key={item.id} type="button" role="tab" aria-selected={tab === item.id} aria-controls="today-tabpanel" id={`tab-${item.id}`} onClick={() => setTab(item.id)}><span>{item.label}</span><strong title={item.id === "EXCEPTIONS" ? "待处理事项数" : undefined}>{item.id === "EXCEPTIONS" ? exceptionCounts.total ?? "—" : loading || error ? "—" : buckets[item.id].length}</strong></button>)}
      </div>
      {tab !== "EXCEPTIONS" ? <InlineError context="read" error={error} title="无法载入工作台" /> : null}
      {tab !== "EXCEPTIONS" && error ? <button data-copilot="open" className="button button-secondary" type="button" onClick={() => setRefreshToken((value) => value + 1)}>重新载入工作台</button> : null}
      <section id="today-tabpanel" className="today-queue" role="tabpanel" aria-labelledby={`tab-${tab}`} tabIndex={0}>
        {tab === "EXCEPTIONS" ? <>
          <div className="exception-group-switch" role="group" aria-label="异常分类">
            <button data-copilot="open" type="button" aria-pressed={exceptionGroup === "BUSINESS"} onClick={() => setExceptionGroup("BUSINESS")}><span>业务异常</span><strong title="待处理事项数">{exceptionCounts.business ?? "—"}</strong></button>
            <button data-copilot="open" type="button" aria-pressed={exceptionGroup === "FINANCIAL"} onClick={() => setExceptionGroup("FINANCIAL")}><span>财务异常</span><strong title="待处理事项数">{exceptionCounts.financial ?? "—"}</strong></button>
          </div>
          <WorkbenchExceptionsQueue {...exceptions} group={exceptionGroup} />
          {exceptionGroup === "FINANCIAL" ? <PaymentReconciliationQueue {...paymentReconciliation} /> : null}
        </> : loading ? <LoadingBlock label="正在载入待办事项" /> : error ? null : visible.length === 0 ? <EmptyState title="当前队列为空" detail="该营业日期没有匹配的订单。" /> : visible.map((order) => (
          <article className="queue-row" key={order.id}
            data-copilot-group={`${guestName(order.current_primary_guest ?? order.primary_guest_snapshot)} · ${order.current_unit_code ?? ""} · ${order.arrival_date} 至 ${order.departure_date}`}>
            <div className="queue-icon" aria-hidden="true">{tab === "DEPARTURES" ? <LogOut size={19} /> : tab === "ARRIVALS" ? <LogIn size={19} /> : <DoorOpen size={19} />}</div>
            <div className="queue-primary">
              <strong>{guestName((order.current_primary_guest ?? order.primary_guest_snapshot))}</strong>
              <span>{formatDate(order.arrival_date)} 至 {formatDate(order.departure_date)}</span>
            </div>
            <StatusBadge value={order.status} label={todayQueueStatusLabel(tab, order, currentBusinessDate)} />
            <div className="queue-actions">
              {tab === "ARRIVALS" && canCheckIn && todayArrivalActionAllowed(order, browsingDate, currentBusinessDate) ? <button data-copilot="open" className="button button-primary" type="button" onClick={() => directCommand(order, "CHECK_IN", "办理入住")} disabled={commandsBlocked}><LogIn aria-hidden="true" size={17} />入住</button> : null}
              {tab === "ARRIVALS" && canCheckIn && !todayArrivalActionAllowed(order, browsingDate, currentBusinessDate) ? <span className="queue-action-hint">营业日当天可办理入住</span> : null}
              {tab === "DEPARTURES" && canCheckOut ? <button data-copilot="open" className="button button-primary" type="button" onClick={() => directCommand(order, "CHECK_OUT", "办理退房")} disabled={commandsBlocked}><LogOut aria-hidden="true" size={17} />退房</button> : null}
              {tab === "IN_HOUSE" && canCheckOut ? <Link className="button button-primary" to={`/orders/${encodeURIComponent(order.id)}?action=CHECK_OUT`}><LogOut aria-hidden="true" size={17} />退房</Link> : null}
              <Link className="icon-button" to={`/orders/${encodeURIComponent(order.id)}`} aria-label={`查看${guestName((order.current_primary_guest ?? order.primary_guest_snapshot))}的订单`} title="查看订单"><ChevronRight aria-hidden="true" size={19} /></Link>
            </div>
          </article>
        ))}
      </section>
      {command ? <CommandDialog
        key={recoveryDialogOpen ? `recovery-${commandRecovery.pending?.confirmationKey ?? "missing"}` : "new-today-command"}
        request={command}
        onClose={closeCommandDialog}
        {...(recoveryDialogOpen && commandRecovery.pending ? {
          initialConfirmationKey: commandRecovery.pending.confirmationKey
        } : {})}
        onProgress={(progress) => commandRecovery.track(command, progress)}
        onCommitted={() => setRefreshToken((value) => value + 1)}
        onBusinessSuccess={(message) => setCommandNotice(message)}
        onBusinessNotExecuted={(message) => setCommandNotice(message)}
      /> : null}
    </div>
  );
}
