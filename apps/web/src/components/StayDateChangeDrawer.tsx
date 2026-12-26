import { useLayoutEffect } from "react";
import { useAssistant } from "../assistant/context";
import { supportsLateEarlyCheckout } from "@qintopia/contracts";
import { ordinaryWecomAmountError, parseChannelYuanToMinor, parsePositiveStayFinalYuanToMinor, supportsDecimalStayFinalAmount } from "../channel-amount";
import { CalendarMinus2, CalendarPlus2, CalendarRange, LoaderCircle, LogOut } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { api } from "../api";
import { channelPriceDifferenceReasonRequired, manualPriceAdjustmentNotNeeded } from "../uiBasic";
import type { CommandRequest, InventoryUnitDto, OrderViewDto } from "../types";
import {
  InlineError,
  Modal,
  StayTimelineDisplay,
  businessStatusLabel,
  formatDate,
  formatMoney,
  stayDateFundsAreOperatorFacing,
  stayDatePreviewPricingSummary,
  type RecoveryCoordinatedPreviewRunner,
  type StayDatePreviewPricingSummary
} from "../ui";

export type StayDateChangeAction = "RESCHEDULE_STAY" | "EXTEND_STAY" | "SHORTEN_STAY";
export type StayDateChangeMode = "DATE_CHANGE" | "EARLY_CHECK_OUT" | "ADJUST_DEPARTURE";

export interface StayDateChangeDraft {
  newArrivalDate: string;
  newDepartureDate: string;
  reason: string;
  targetContractYuan: string;
  channelPriceDifferenceReason: string;
  manuallyAdjustWecomPrice: boolean;
  manualPriceAdjustmentReason: string;
}

export interface StayDateChangeActionState {
  action: StayDateChangeAction;
  enabled: boolean;
  reason: string | null;
}

const externalChannels = new Set(["YOUMUDAO", "CTRIP", "MEITUAN"]);
const maxWholeYuan = 21_474_836;
const localDatePattern = /^\d{4}-\d{2}-\d{2}$/;

type PricePreviewState =
  | { status: "EMPTY" }
  | { status: "LOADING" }
  | { status: "READY"; summary: StayDatePreviewPricingSummary; expiresAt: string; signature: string; semanticSignature: string }
  | { status: "ERROR"; error: unknown };

function shiftDate(value: string, days: number): string {
  const epoch = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(epoch)) return value;
  return new Date(epoch + days * 86_400_000).toISOString().slice(0, 10);
}

function isLocalDate(value: string): boolean {
  if (!localDatePattern.test(value)) return false;
  const epoch = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(epoch) && new Date(epoch).toISOString().slice(0, 10) === value;
}

function draftString(input: Record<string, unknown> | undefined, key: string): string {
  const value = input?.[key];
  return typeof value === "string" ? value : "";
}

function draftAmountYuan(input: Record<string, unknown> | undefined, order: OrderViewDto["order"]): string {
  const value = input?.targetCurrentContractAmountMinor;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_600 && (supportsDecimalStayFinalAmount(order) || value % 100 === 0)
    ? String(value / 100)
    : "";
}

export function stayDateChangeInitialDraft(
  action: StayDateChangeAction,
  view: OrderViewDto,
  recovered?: CommandRequest,
  mode: StayDateChangeMode = "DATE_CHANGE"
): StayDateChangeDraft {
  const recoveredMatches = recovered?.commandType === action
    || (mode === "ADJUST_DEPARTURE" && (recovered?.commandType === "EXTEND_STAY" || recovered?.commandType === "SHORTEN_STAY"));
  const recoveredInput = recoveredMatches ? recovered?.input : undefined;
  const targetContractYuan = draftAmountYuan(recoveredInput, view.order);
  return {
    newArrivalDate: action === "RESCHEDULE_STAY"
      ? draftString(recoveredInput, "newArrivalDate") || view.effectiveArrangement.arrivalDate
      : view.effectiveArrangement.arrivalDate,
    newDepartureDate: draftString(recoveredInput, "newDepartureDate")
      || (mode === "ADJUST_DEPARTURE"
        ? view.effectiveArrangement.departureDate
        : action === "EXTEND_STAY"
          ? shiftDate(view.effectiveArrangement.departureDate, 1)
          : action === "SHORTEN_STAY"
            ? mode === "EARLY_CHECK_OUT"
              ? view.effectiveArrangement.businessDate
              : [shiftDate(view.effectiveArrangement.departureDate, -1), view.effectiveArrangement.businessDate].sort().at(-1)!
            : view.effectiveArrangement.departureDate),
    reason: recoveredMatches ? recovered?.initialReason?.note ?? "" : "",
    targetContractYuan,
    channelPriceDifferenceReason: draftString(recoveredInput, "channelPriceDifferenceReason"),
    manuallyAdjustWecomPrice: view.order.booking_channel_code === "WECOM" && targetContractYuan !== "",
    manualPriceAdjustmentReason: draftString(recoveredInput, "manualPriceAdjustmentReason")
  };
}

export function stayDateChangeActionForDeparture(
  view: OrderViewDto,
  newDepartureDate: string
): Extract<StayDateChangeAction, "EXTEND_STAY" | "SHORTEN_STAY"> | undefined {
  if (view.order.status !== "CHECKED_IN" || !isLocalDate(newDepartureDate)) return undefined;
  if (newDepartureDate > view.effectiveArrangement.departureDate) return "EXTEND_STAY";
  if (newDepartureDate < view.effectiveArrangement.departureDate) return "SHORTEN_STAY";
  return undefined;
}

export function stayDatePreviewSemanticSignature(view: OrderViewDto, inputSignature: string): string {
  return JSON.stringify({
    orderId: view.order.id,
    orderVersion: view.order.version,
    revisionId: view.order.current_revision_id,
    status: view.order.status,
    arrivalDate: view.effectiveArrangement.arrivalDate,
    departureDate: view.effectiveArrangement.departureDate,
    businessDate: view.effectiveArrangement.businessDate,
    input: inputSignature
  });
}

export function stayDatePreviewIdentityMatches(
  preview: { status: string; signature?: string; semanticSignature?: string },
  inputSignature: string,
  semanticSignature: string
): boolean {
  return preview.status === "READY"
    && preview.signature === inputSignature
    && preview.semanticSignature === semanticSignature;
}

function operatorFacingDisabledReason(reason: string): string {
  if (reason.includes("后续的撤销入住流程")) {
    return "入住当天暂不办理缩短或提前退房；当前版本尚未开放撤销入住，请在确认住客实际使用房间后再办理入住";
  }
  return reason;
}

export function stayDateChangeActionState(view: OrderViewDto, requestedAction?: StayDateChangeAction): StayDateChangeActionState | undefined {
  const action = requestedAction ?? (view.order.status === "RESERVED"
    ? "RESCHEDULE_STAY"
    : view.order.status === "CHECKED_IN"
      ? "EXTEND_STAY"
      : undefined);
  if (!action) return undefined;
  if ((view.order.status === "RESERVED" && action !== "RESCHEDULE_STAY")
    || (view.order.status === "CHECKED_IN" && action !== "EXTEND_STAY" && action !== "SHORTEN_STAY")
    || (view.order.status !== "RESERVED" && view.order.status !== "CHECKED_IN")) return undefined;
  const authoritative = view.allowedActions.find((candidate) => candidate.code === action);
  if (!authoritative) return undefined;
  if (!authoritative?.enabled) {
    return {
      action,
      enabled: false,
      reason: operatorFacingDisabledReason(authoritative?.disabledReason?.trim() || "当前订单状态暂不能办理日期调整")
    };
  }
  return { action, enabled: view.accessLevel === "WRITE", reason: view.accessLevel === "WRITE" ? null : "当前账号只有查看权限" };
}

export function buildStayDateChangeRequest(
  action: StayDateChangeAction,
  view: OrderViewDto,
  draft: StayDateChangeDraft,
  mode: StayDateChangeMode = "DATE_CHANGE"
): CommandRequest {
  const resolvedAction = mode === "ADJUST_DEPARTURE"
    ? stayDateChangeActionForDeparture(view, draft.newDepartureDate)
    : action;
  if (!resolvedAction) throw new Error("请选择不同于当前计划退房日的新退房日期");
  const actionState = stayDateChangeActionState(view, resolvedAction);
  if (!actionState || actionState.action !== resolvedAction || !actionState.enabled) {
    throw new Error(actionState?.reason || "当前订单状态暂不能办理日期调整");
  }
  if (!isLocalDate(draft.newArrivalDate) || !isLocalDate(draft.newDepartureDate)) {
    throw new Error("请选择有效的入住日期和退房日期");
  }
  if (draft.newDepartureDate <= draft.newArrivalDate) {
    throw new Error("退房日期必须晚于入住日期");
  }
  if ((Date.parse(draft.newDepartureDate) - Date.parse(draft.newArrivalDate)) / 86_400_000 > 366) {
    throw new Error("单次住宿最多 366 夜，请调整入住或退房日期后重新核对。");
  }
  if (resolvedAction === "RESCHEDULE_STAY") {
    if (draft.newArrivalDate < view.effectiveArrangement.businessDate) {
      throw new Error("新入住日期不能早于当前营业日");
    }
    if (draft.newArrivalDate === view.effectiveArrangement.arrivalDate
      && draft.newDepartureDate === view.effectiveArrangement.departureDate) {
      throw new Error("入住日期和退房日期均未变化");
    }
  } else if (resolvedAction === "EXTEND_STAY") {
    if (draft.newArrivalDate !== view.effectiveArrangement.arrivalDate) {
      throw new Error("在住续住不能修改入住日期");
    }
    if (draft.newDepartureDate <= view.effectiveArrangement.departureDate) {
      throw new Error("续住后的退房日期必须晚于原退房日");
    }
    if (view.effectiveArrangement.businessDate > view.effectiveArrangement.departureDate
      && draft.newDepartureDate <= view.effectiveArrangement.businessDate) {
      throw new Error("逾期续住后的退房日期必须晚于当前营业日");
    }
  } else {
    if (draft.newArrivalDate !== view.effectiveArrangement.arrivalDate) {
      throw new Error("在住缩短不能修改入住日期");
    }
    if (draft.newDepartureDate >= view.effectiveArrangement.departureDate) {
      throw new Error("缩短后的退房日期必须早于原计划退房日");
    }
    if (draft.newDepartureDate < view.effectiveArrangement.businessDate && !supportsLateEarlyCheckout(view.order)) {
      throw new Error("新的退房日期不能早于当前营业日期");
    }
    if (view.effectiveArrangement.arrivalDate >= view.effectiveArrangement.businessDate) {
      throw new Error("入住当天暂不办理缩短或提前退房；当前版本尚未开放撤销入住，请在确认住客实际使用房间后再办理入住");
    }
  }
  const reason = draft.reason.trim();
  if (!reason) throw new Error("请填写本次住宿日期变更原因");

  const input: Record<string, unknown> = {
    propertyId: view.order.property_id,
    orderId: view.order.id,
    ...(resolvedAction === "RESCHEDULE_STAY" ? { newArrivalDate: draft.newArrivalDate } : {}),
    newDepartureDate: draft.newDepartureDate
  };
  const memberStay = Boolean(view.order.member_id || view.order.member_contract_id);
  const freeStay = view.order.stay_type === "FREE";
  const channel = view.order.booking_channel_code;
  const externalChannelStay = !memberStay && !freeStay && Boolean(channel && externalChannels.has(channel));
  if (externalChannelStay) {
    const target = parseChannelYuanToMinor(draft.targetContractYuan);
    if (target === undefined) throw new Error("请重新填写本单渠道应结金额，金额必须在支持范围内且最多两位小数");
    input.targetCurrentContractAmountMinor = target;
    if (draft.channelPriceDifferenceReason.trim()) {
      input.channelPriceDifferenceReason = draft.channelPriceDifferenceReason.trim();
    }
  } else if (!memberStay && !freeStay && channel === "WECOM" && draft.manuallyAdjustWecomPrice) {
    const target = parsePositiveStayFinalYuanToMinor(draft.targetContractYuan);
    if (target === undefined) throw new Error(ordinaryWecomAmountError);
    if (!draft.manualPriceAdjustmentReason.trim()) throw new Error("主动偏离政策重算金额时必须填写人工调价原因");
    input.targetCurrentContractAmountMinor = target;
    input.manualPriceAdjustmentReason = draft.manualPriceAdjustmentReason.trim();
  }
  const request: CommandRequest & { bookingChannelCode: string | null } = {
    commandType: resolvedAction,
    title: resolvedAction === "RESCHEDULE_STAY" ? "调整住宿日期" : resolvedAction === "EXTEND_STAY" ? "延长住宿" : draft.newDepartureDate <= view.effectiveArrangement.businessDate ? "提前退房" : "缩短住宿",
    description: externalChannelStay
      ? resolvedAction === "RESCHEDULE_STAY"
        ? "系统将按新日期核对完整库存、政策基础金额、本单渠道应结金额和渠道价格差异说明。"
        : resolvedAction === "EXTEND_STAY"
          ? "系统将按完整新住宿周期核对新增库存、政策基础金额、本单渠道应结金额和渠道价格差异说明。"
          : "系统将同时核对缩短后的住宿安排、库存释放、政策基础金额、本单渠道应结金额和渠道价格差异说明。"
      : resolvedAction === "RESCHEDULE_STAY"
        ? "系统将按新日期重新核对完整库存、原锁定价格政策、会员权益和已登记收款差额。"
        : resolvedAction === "EXTEND_STAY"
          ? "系统将按完整新住宿周期重新核对新增库存、原锁定价格政策、会员权益和已登记收款差额。"
          : "系统将同时核对缩短后的住宿安排、完整重价、库存释放、已登记收款差额和建议退款。",
    presentation: "STAY_DATES",
    bookingChannelCode: channel,
    initialReason: { code: resolvedAction, note: reason },
    input
  };
  return request;
}

export function StayDateChangeDrawer({
  action,
  mode = "DATE_CHANGE",
  view,
  inventoryUnitLabel,
  inventoryUnits = [],
  draft: recovered,
  writeBlocked = false,
  writeBlockedReason,
  runPreview,
  onClose,
  onSubmit
}: {
  action: StayDateChangeAction;
  mode?: StayDateChangeMode;
  view: OrderViewDto;
  inventoryUnitLabel: string;
  inventoryUnits?: Array<Pick<InventoryUnitDto, "id" | "code" | "name">>;
  draft?: CommandRequest;
  writeBlocked?: boolean;
  writeBlockedReason?: string;
  runPreview: RecoveryCoordinatedPreviewRunner;
  onClose: () => void;
  onSubmit: (request: CommandRequest) => void;
}) {
  const initial = stayDateChangeInitialDraft(action, view, recovered, mode);
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState<unknown>();
  const channelReasonRef = useRef<HTMLTextAreaElement>(null);
  const memberStay = Boolean(view.order.member_id || view.order.member_contract_id);
  const freeStay = view.order.stay_type === "FREE";
  const externalChannel = Boolean(view.order.booking_channel_code && externalChannels.has(view.order.booking_channel_code));
  const wecom = view.order.booking_channel_code === "WECOM";
  const resolvedAction = mode === "ADJUST_DEPARTURE"
    ? stayDateChangeActionForDeparture(view, draft.newDepartureDate)
    : action;
  const departureActionStates = mode === "ADJUST_DEPARTURE"
    ? [stayDateChangeActionState(view, "EXTEND_STAY"), stayDateChangeActionState(view, "SHORTEN_STAY")].filter((state): state is StayDateChangeActionState => Boolean(state))
    : [];
  const actionState = resolvedAction
    ? stayDateChangeActionState(view, resolvedAction)
    : mode === "ADJUST_DEPARTURE"
      ? departureActionStates.find((state) => state.enabled) ?? departureActionStates[0]
      : stayDateChangeActionState(view, action);
  const guestNickname = typeof view.order.primary_guest_snapshot.nickname === "string"
    && view.order.primary_guest_snapshot.nickname.trim()
    ? view.order.primary_guest_snapshot.nickname.trim()
    : "未命名住客";
  const [pricePreview, setPricePreview] = useState<PricePreviewState>({ status: "EMPTY" });
  const [previewRefresh, setPreviewRefresh] = useState(0);
  const previewGeneration = useRef(0);
  const runPreviewRef = useRef(runPreview);
  runPreviewRef.current = runPreview;
  const inventoryUnitLabels = useMemo(() => Object.fromEntries(
    inventoryUnits.map((unit) => [unit.id, `${unit.code} · ${unit.name}`])
  ), [inventoryUnits]);

  const previewDraft = useMemo(() => {
    try {
      return { request: buildStayDateChangeRequest(action, view, {
        ...draft,
        reason: draft.reason.trim() || "住宿日期调整金额核对"
      }, mode), error: undefined };
    } catch (error) {
      return { request: undefined, error };
    }
  }, [
    action,
    mode,
    view,
    draft.newArrivalDate,
    draft.newDepartureDate,
    draft.targetContractYuan,
    draft.channelPriceDifferenceReason,
    draft.manuallyAdjustWecomPrice,
    draft.manualPriceAdjustmentReason
  ]);
  const previewRequest = previewDraft.request;
  const previewSignature = previewRequest
    ? JSON.stringify({ commandType: previewRequest.commandType, input: previewRequest.input })
    : "";
  const previewSemanticSignature = stayDatePreviewSemanticSignature(view, previewSignature);

  useEffect(() => {
    const generation = previewGeneration.current + 1;
    previewGeneration.current = generation;
    if (!previewRequest || !previewSignature || !resolvedAction || writeBlocked || !actionState?.enabled) {
      setPricePreview({ status: "EMPTY" });
      return;
    }
    setPricePreview({ status: "LOADING" });
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void runPreviewRef.current(() => api.preview(
        { commandType: resolvedAction, input: previewRequest.input },
        api.commandMetadata(`stay-date-price-${resolvedAction.toLowerCase()}`),
        controller.signal
      )).then((response) => {
        if (controller.signal.aborted || previewGeneration.current !== generation) return;
        const summary = stayDatePreviewPricingSummary(resolvedAction, response.preview, previewRequest.input);
        if (!summary) {
          setPricePreview({ status: "ERROR", error: new Error("服务端返回的日期与金额核对信息不完整，请重新选择日期") });
          return;
        }
        const expiresAt = response.preview.expiresAt;
        if (!Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now()) {
          setPricePreview({ status: "ERROR", error: new Error("金额核对结果已经失效，请重新计算") });
          return;
        }
        setPricePreview({
          status: "READY",
          summary,
          expiresAt,
          signature: previewSignature,
          semanticSignature: previewSemanticSignature
        });
      }).catch((nextError: unknown) => {
        if (controller.signal.aborted || previewGeneration.current !== generation
          || (nextError instanceof DOMException && nextError.name === "AbortError")) return;
        setPricePreview({ status: "ERROR", error: nextError });
      });
    }, 350);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [actionState?.enabled, previewRefresh, previewSemanticSignature, previewSignature, resolvedAction, writeBlocked]);

  useEffect(() => {
    if (pricePreview.status !== "READY"
      || !stayDatePreviewIdentityMatches(pricePreview, previewSignature, previewSemanticSignature)) return;
    const expiry = Date.parse(pricePreview.expiresAt);
    const timer = window.setTimeout(() => {
      setPricePreview((current) => stayDatePreviewIdentityMatches(current, previewSignature, previewSemanticSignature)
        ? { status: "EMPTY" }
        : current);
      setPreviewRefresh((value) => value + 1);
    }, Math.max(0, expiry - Date.now() + 20));
    return () => window.clearTimeout(timer);
  }, [pricePreview, previewSemanticSignature, previewSignature]);

  function update(patch: Partial<StayDateChangeDraft>) {
    setDraft((current) => ({ ...current, ...patch }));
    setError(undefined);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(undefined);
    try {
      if (!stayDatePreviewIdentityMatches(pricePreview, previewSignature, previewSemanticSignature)) {
        throw new Error("请等待调整后订单金额计算完成，再继续核对");
      }
      onSubmit({
        ...buildStayDateChangeRequest(action, view, draft, mode),
        inventoryUnitLabels
      });
    } catch (nextError) {
      setError(nextError);
    }
  }

  const canBackdate = supportsLateEarlyCheckout(view.order);
  const earlyCheckout = resolvedAction === "SHORTEN_STAY" && draft.newDepartureDate <= view.effectiveArrangement.businessDate;
  const lateCheckout = earlyCheckout && draft.newDepartureDate < view.effectiveArrangement.businessDate && canBackdate;
  const dateConstraintError = (action === "SHORTEN_STAY" || mode === "ADJUST_DEPARTURE")
    && isLocalDate(draft.newDepartureDate)
    && !canBackdate && draft.newDepartureDate < view.effectiveArrangement.businessDate
    ? new Error("新的退房日期不能早于当前营业日期")
    : undefined;
  const currentPricePreviewReady = stayDatePreviewIdentityMatches(pricePreview, previewSignature, previewSemanticSignature);
  const formRef = useRef<HTMLFormElement>(null);
  const copilot = useAssistant()?.copilot;
  useLayoutEffect(() => {
    if (!copilot || !formRef.current || mode !== "ADJUST_DEPARTURE") return;
    const form = formRef.current;
    copilot.editor.current = {
      form, view, blocked: writeBlocked || !!recovered || draft.manuallyAdjustWecomPrice,
      date: draft.newDepartureDate, reason: draft.reason,
      price: currentPricePreviewReady ? "ready" : pricePreview.status === "ERROR" || previewDraft.error ? "error" : "waiting"
    };
    return () => { if (copilot.editor.current?.form === form) copilot.editor.current = null; };
  });
  const staleReadyPreview = pricePreview.status === "READY" && !currentPricePreviewReady;
  const missingChannelReason = externalChannel && !memberStay && !freeStay
    && !draft.channelPriceDifferenceReason.trim()
    && pricePreview.status === "ERROR" && channelPriceDifferenceReasonRequired(pricePreview.error);
  const title = mode === "ADJUST_DEPARTURE" ? "调整退房日期" : action === "RESCHEDULE_STAY" ? "调整住宿日期" : action === "EXTEND_STAY" ? "延长住宿" : earlyCheckout ? "提前退房" : "缩短住宿";
  return <Modal
    title={title}
    size="drawer"
    className="stay-date-change-drawer room-status-write-drawer"
    onClose={onClose}
    footer={<>
      <button type="button" className="button button-secondary" onClick={onClose}>取消</button>
      <button data-copilot="review" type="submit" form="stay-date-change-form" className="button button-primary" disabled={writeBlocked || !actionState?.enabled || !draft.reason.trim() || !currentPricePreviewReady}>继续核对</button>
    </>}
  >
    <div className="stay-date-change-heading">
      {action === "RESCHEDULE_STAY" ? <CalendarRange aria-hidden="true" size={20} /> : mode === "ADJUST_DEPARTURE" ? <CalendarRange aria-hidden="true" size={20} /> : action === "EXTEND_STAY" ? <CalendarPlus2 aria-hidden="true" size={20} /> : earlyCheckout ? <LogOut aria-hidden="true" size={20} /> : <CalendarMinus2 aria-hidden="true" size={20} />}
      <div data-testid="stay-date-order-context">
        <span>{action === "RESCHEDULE_STAY" ? "当前预订日期" : "当前住宿日期"} · {businessStatusLabel(view.order.status)}</span>
        <strong>{guestNickname}</strong>
        <small>{inventoryUnitLabel}</small>
        <small>{formatDate(view.effectiveArrangement.arrivalDate)} 至 {formatDate(view.effectiveArrangement.departureDate)}</small>
      </div>
    </div>
    <InlineError error={error} title="无法继续核对" />
    <InlineError error={dateConstraintError} title="日期不符合办理条件" hideTechnicalDetails />
    <InlineError error={!actionState?.enabled ? new Error(actionState?.reason || "当前订单状态暂不能办理日期调整") : undefined} title="暂不能办理" hideTechnicalDetails />
    <InlineError error={writeBlocked ? new Error(writeBlockedReason ?? "当前页面正在恢复未完成操作或订单事实已经变化，请收口后重新打开") : undefined} title="写入已暂停" hideTechnicalDetails />
    <form data-copilot="review" ref={formRef} id="stay-date-change-form" className="modal-form" onSubmit={submit}>
      <div className="form-grid form-grid-two">
        <label>入住日期<input data-copilot="draft" type="date" value={draft.newArrivalDate} min={view.effectiveArrangement.businessDate} disabled={action !== "RESCHEDULE_STAY"} onChange={(event) => update({ newArrivalDate: event.target.value })} required data-testid="stay-date-arrival" /></label>
        <label>退房日期<input data-copilot="draft" type="date" value={draft.newDepartureDate} min={(action === "SHORTEN_STAY" || mode === "ADJUST_DEPARTURE") && !canBackdate ? view.effectiveArrangement.businessDate : shiftDate(draft.newArrivalDate, 1)} {...(action === "SHORTEN_STAY" && mode !== "ADJUST_DEPARTURE" ? { max: shiftDate(view.effectiveArrangement.departureDate, -1) } : {})} onChange={(event) => { update({ newDepartureDate: event.target.value }); }} required data-testid="stay-date-departure" /></label>
        {lateCheckout ? <p className="span-two" role="status">补办提前退房，实际离店日为{formatDate(draft.newDepartureDate)}，办理营业日为{formatDate(view.effectiveArrangement.businessDate)}。房费按实际住宿重算，原人工优惠不自动沿用。</p> : null}
        <label className="span-two">{earlyCheckout ? "提前离店原因" : "住宿日期变更原因"}<textarea data-copilot="draft" value={draft.reason} onChange={(event) => { update({ reason: event.target.value }); }} required maxLength={1000} rows={3} data-testid="stay-date-reason" /></label>
      </div>

      {externalChannel && !memberStay && !freeStay ? <section className="stay-date-pricing-section" aria-labelledby="channel-repricing-heading">
        <h3 id="channel-repricing-heading">渠道订单金额</h3>
        <p>旧金额不会自动继承。请按本次渠道合同重新填写，系统将在核对时与政策基础金额比较。</p>
        <div className="form-grid">
          <label>本单渠道应结金额（元）<input data-copilot="draft" type="number" min="0" max={maxWholeYuan} step="0.01" inputMode="decimal" value={draft.targetContractYuan} onChange={(event) => update({ targetContractYuan: event.target.value })} required data-testid="stay-date-channel-amount" /></label>
          <label>渠道价格差异说明<textarea data-copilot="draft" ref={channelReasonRef} value={draft.channelPriceDifferenceReason} onChange={(event) => update({ channelPriceDifferenceReason: event.target.value })} maxLength={1000} rows={2} aria-required={missingChannelReason} aria-invalid={missingChannelReason || undefined} aria-describedby={missingChannelReason ? "channel-difference-hint channel-difference-error" : "channel-difference-hint"} data-testid="stay-date-channel-reason" /></label>
          {missingChannelReason ? <small id="channel-difference-error" className="stay-date-channel-error">本次金额差异超过 15%，请补填渠道价格差异说明。</small> : null}
          <small id="channel-difference-hint">与政策基础金额差异超过 15% 时必须填写；核对页会显示比较结果。</small>
        </div>
      </section> : null}

      {wecom && !memberStay && !freeStay ? <section className="stay-date-pricing-section" aria-labelledby="wecom-repricing-heading">
        <h3 id="wecom-repricing-heading">订单金额</h3>
        <p>系统会根据新的入住和退房日期重新计算订单金额。</p>
        <label className="stay-date-price-toggle"><input data-copilot="draft" type="checkbox" role="switch" checked={draft.manuallyAdjustWecomPrice} onChange={(event) => update({ manuallyAdjustWecomPrice: event.target.checked, ...(!event.target.checked ? { targetContractYuan: "", manualPriceAdjustmentReason: "" } : {}) })} data-testid="stay-date-wecom-adjust-toggle" /><span><strong>另行调整金额</strong><small>只有本次需要使用其他金额时才打开，并填写原因。</small></span></label>
        {draft.manuallyAdjustWecomPrice ? <div className="form-grid">
          <label>调整后订单金额（元）<input data-copilot="draft" type="number" min="0.01" max={maxWholeYuan} step="0.01" inputMode="decimal" value={draft.targetContractYuan} onChange={(event) => update({ targetContractYuan: event.target.value })} required data-testid="stay-date-wecom-amount" /></label>
          <label>人工调价原因<textarea data-copilot="draft" value={draft.manualPriceAdjustmentReason} onChange={(event) => update({ manualPriceAdjustmentReason: event.target.value })} required maxLength={1000} rows={2} data-testid="stay-date-wecom-reason" /></label>
        </div> : null}
      </section> : null}

      <section className="stay-date-pricing-section" aria-labelledby="stay-date-price-result-heading" aria-live="polite">
        <h3 id="stay-date-price-result-heading">金额核对</h3>
        <InlineError error={!dateConstraintError && actionState?.enabled ? previewDraft.error : undefined} title="请检查填写内容" />
        {pricePreview.status === "EMPTY" && !previewDraft.error ? <p data-testid="stay-date-price-empty">填写有效的新日期和所需金额后，系统会在这里显示调整结果。</p> : null}
        {pricePreview.status === "LOADING" || staleReadyPreview ? <div className="stay-date-price-loading" role="status" aria-busy="true" data-testid="stay-date-price-loading"><LoaderCircle className="spin" aria-hidden="true" size={17} /><span>正在计算调整后订单金额</span></div> : null}
        {pricePreview.status === "ERROR" ? <>
          <InlineError error={pricePreview.error} title={missingChannelReason ? "缺少渠道价格差异说明" : "暂时无法核对新金额"} hideTechnicalDetails />
          {missingChannelReason ? <button data-copilot="open" type="button" className="button button-secondary" onClick={() => channelReasonRef.current?.focus()}>去填写差异说明</button> : null}
          {manualPriceAdjustmentNotNeeded(pricePreview.error) ? <button data-copilot="open" type="button" className="button button-secondary" onClick={() => update({ manuallyAdjustWecomPrice: false, targetContractYuan: "", manualPriceAdjustmentReason: "" })}>使用系统计算金额</button> : null}
        </> : null}
        {pricePreview.status === "READY" && currentPricePreviewReady ? (() => {
          const { summary } = pricePreview;
          const showPerOrderFunds = stayDateFundsAreOperatorFacing(view.order.booking_channel_code, summary.pricingBasis);
          const change = {
            currency: summary.targetAmount.currency,
            minorUnits: summary.targetAmount.minorUnits - summary.beforeAmount.minorUnits
          };
          return <>
            <div className="stay-date-price-preview" data-testid="stay-date-price-preview">
              <span>原住宿日期</span>
              <strong>{formatDate(summary.beforeArrivalDate)} 至 {formatDate(summary.beforeDepartureDate)}</strong>
              <span>新住宿日期</span>
              <strong>{formatDate(summary.afterArrivalDate)} 至 {formatDate(summary.afterDepartureDate)}</strong>
              <span>{resolvedAction === "SHORTEN_STAY" ? "减少晚数" : "晚数变化"}</span>
              <strong>{resolvedAction === "SHORTEN_STAY" ? summary.beforeNights - summary.afterNights : summary.afterNights - summary.beforeNights} 晚</strong>
              <span>完整新晚数</span>
              <strong>{summary.afterNights} 晚</strong>
              {showPerOrderFunds ? <><span>原订单金额</span><strong data-testid="stay-date-original-amount">{formatMoney(summary.beforeAmount)}</strong></> : null}
              {!showPerOrderFunds ? <><span>政策基础金额</span><strong>{formatMoney(summary.policyBaseAmount)}</strong></> : null}
              <span>{showPerOrderFunds ? "调整后订单金额" : "本单渠道应结金额"}</span>
              <strong data-testid="stay-date-new-amount">{formatMoney(summary.targetAmount)}</strong>
              {!showPerOrderFunds ? <><span>与政策基础金额差额</span><strong>{formatMoney(summary.differenceFromPolicy)}</strong><span>渠道价格差异说明</span><strong>{draft.channelPriceDifferenceReason.trim() || "无"}</strong></> : <><span>金额变化</span><strong>{formatMoney(change)}</strong></>}
              {showPerOrderFunds ? <><span>已登记净收款</span><strong>{formatMoney(summary.netRecordedCollection)}</strong><span>{summary.collectionDifference.minorUnits > 0 ? "待补收参考" : summary.collectionDifference.minorUnits < 0 ? "多收差额" : "当前记录无差额"}</span><strong>{formatMoney({ ...summary.collectionDifference, minorUnits: Math.abs(summary.collectionDifference.minorUnits) })}</strong>{summary.refundReferenceAmount.minorUnits > 0 ? <><span>建议退款</span><strong data-testid="stay-date-refund-reference">{formatMoney(summary.refundReferenceAmount)}</strong></> : null}</> : null}
            </div>
            <div className="stay-date-timeline-review">
              <h4>调整后完整住宿安排</h4>
              <StayTimelineDisplay
                timeline={summary.afterTimeline}
                labels={inventoryUnitLabels}
                testId="stay-date-preview-timeline"
              />
            </div>
            {showPerOrderFunds && summary.refundReferenceAmount.minorUnits > 0 ? <p data-testid="stay-date-refund-note">该金额仅供工作人员办理退款参考，目前尚未登记退款。</p> : null}
            <p>系统已按新的住宿日期重新计算。正式确认时还会再次核对库存和订单事实。</p>
          </>;
        })() : null}
      </section>

      {memberStay ? <p className="stay-date-pricing-note">核对页将显示会员权益覆盖晚数、未覆盖晚数和未覆盖金额。</p> : null}
      {freeStay ? <p className="stay-date-pricing-note">免费住宿保持 0 元，不产生会员权益或收付款事实。</p> : null}
    </form>
  </Modal>;
}
