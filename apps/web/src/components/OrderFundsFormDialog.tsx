import { ChannelRefundForm } from "./ChannelRefundForm";
import type { RetainedFundItem } from "@qintopia/contracts";
import { readOrderRetainedFunds, unreservedSourceMinor } from "../retainedFunds";
import { api } from "../api";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { CollectionFactDto, CommandRequest, OrderViewDto } from "../types";
import {
  buildOrderFundsRequest,
  collectionAmountMinorToYuanInput,
  collectionFactTransactionReferenceLabel,
  collectionMethodLabel,
  orderFundsTitles,
  orderFundsTransactionReferenceRequired,
  type OrderFundsAction
} from "../orderFunds";
import { InlineError, Modal, formatDateTime, formatMinor } from "../uiBasic";
import { ExternalPaymentPicker, type PaymentItem } from "./ExternalPaymentPicker";
import { WecomRefundReconciliationForm } from "./WecomRefundReconciliationForm";
import { isRefundReconciliationInput, type RefundReconciliationDraft } from "../wecomRefundReconciliation";

export type { OrderFundsAction } from "../orderFunds";

export interface OrderFundsEditingDraft {
  amountYuan: string; method: string; note: string; transactionReference: string;
  refundReference: string; factId: string; billId: string;
}

function NormalOrderFundsFormDialog({ action, view, initialFactId, draft, editingDraft, writeBlocked = false, writeBlockedReason = "当前订单、房态或权限已变化，暂不能继续。请关闭后重新打开并核对。", onClose, onSubmit, onReconcile }: {
  action: OrderFundsAction;
  view: OrderViewDto;
  initialFactId?: string;
  draft?: CommandRequest;
  editingDraft?: OrderFundsEditingDraft | undefined;
  writeBlocked?: boolean;
  writeBlockedReason?: string;
  onClose: () => void;
  onSubmit: (request: CommandRequest) => void;
  onReconcile?: ((item: PaymentItem | undefined, draft: OrderFundsEditingDraft, existingFactId?: string) => void) | undefined;
}) {
  const [retained, setRetained] = useState<RetainedFundItem[]>([]);
  const [retainedReady, setRetainedReady] = useState(false);
  const [retainedError, setRetainedError] = useState<unknown>();
  useEffect(() => {const c = new AbortController(); setRetainedReady(false); void readOrderRetainedFunds(api.retainedFunds, view.order.property_id, view.order.id, c.signal).then(data => {if (c.signal.aborted) return; if(data.hasMore) throw new Error("留存明细未加载完整，暂不能安全计算退款上限"); setRetained(data.items);setRetainedReady(true);setRetainedError(undefined);}).catch(e => {if(!c.signal.aborted)setRetainedError(e);}); return () => c.abort();},[view]);
  const availableRefund = (fact: CollectionFactDto) => unreservedSourceMinor(view.collectionFacts, fact, retained);
  const collections = view.collectionFacts.filter((fact) => ["COLLECTION", "REALLOCATION_IN"].includes(fact.fact_type));
  const refundableCollections = collections.filter((fact) => availableRefund(fact) > 0);
  const matchingDraft = draft?.commandType === action
    && draft.input.orderId === view.order.id
    && draft.input.propertyId === view.order.property_id ? draft : undefined;
  const draftFactId = typeof matchingDraft?.input.referencesFactId === "string" ? matchingDraft.input.referencesFactId : undefined;
  const initialSelectedFactId = editingDraft?.factId ?? initialFactId ?? draftFactId ?? refundableCollections[0]?.fact_id ?? "";
  const recordedExcessMinor = view.amounts.refundReferenceAmount.minorUnits;
  function selectedRefundCollectionFor(collectionFactId: string): CollectionFactDto | undefined {
    return collections.find((fact) => fact.fact_id === collectionFactId);
  }
  function suggestedRefundFor(collectionFactId: string): number {
    const collection = selectedRefundCollectionFor(collectionFactId);
    if (!collection) return 0;
    return Math.min(recordedExcessMinor, availableRefund(collection));
  }
  const initialSuggestedRefund = action === "RECORD_REFUND" ? suggestedRefundFor(initialSelectedFactId) : 0;
  const initialRefundMethod = action === "RECORD_REFUND" ? selectedRefundCollectionFor(initialSelectedFactId)?.method ?? "WECOM" : "WECOM";
  const [amountYuan, setAmountYuan] = useState(() => editingDraft?.amountYuan ?? (typeof matchingDraft?.input.amountMinor === "number"
    ? collectionAmountMinorToYuanInput(matchingDraft.input.amountMinor)
    : collectionAmountMinorToYuanInput(initialSuggestedRefund)));
  const [method, setMethod] = useState(editingDraft?.method ?? (typeof matchingDraft?.input.method === "string" ? matchingDraft.input.method : initialRefundMethod));
  const [note, setNote] = useState(editingDraft?.note ?? (typeof matchingDraft?.input.note === "string" ? matchingDraft.input.note : ""));
  const [transactionReference, setTransactionReference] = useState(editingDraft?.transactionReference ?? (typeof matchingDraft?.input.transactionReference === "string" ? matchingDraft.input.transactionReference : ""));
  const [refundReference, setRefundReference] = useState(editingDraft?.refundReference ?? (typeof matchingDraft?.input.refundReference === "string" ? matchingDraft.input.refundReference : ""));
  const [allocationEnabled, setAllocationEnabled] = useState(false);
  const [billRemaining, setBillRemaining] = useState<number>();
  const [billId, setBillId] = useState(editingDraft?.billId ?? (typeof matchingDraft?.input.externalPaymentBillId === "string" ? matchingDraft.input.externalPaymentBillId : ""));
  useEffect(() => { const controller = new AbortController(); void api.paymentAllocations({propertyId: view.order.property_id, kind: "COLLECTION", limit: "1"}, controller.signal).then(data => { if (!controller.signal.aborted) setAllocationEnabled(data.enabled); }).catch(() => {}); return () => controller.abort(); }, [view.order.property_id]);
  const [factId, setFactId] = useState(initialSelectedFactId);
  const transactionReferenceRequired = orderFundsTransactionReferenceRequired(action, method);
  const selectedRefundCollection = action === "RECORD_REFUND" ? selectedRefundCollectionFor(factId) : undefined;
  const [validationError, setValidationError] = useState<unknown>();
  const previousRefundSuggestion = useRef({ action, factId, recordedExcessMinor });

  useEffect(() => {
    const previous = previousRefundSuggestion.current;
    previousRefundSuggestion.current = { action, factId, recordedExcessMinor };
    if (action !== "RECORD_REFUND" || (previous.action === action && previous.factId === factId && previous.recordedExcessMinor === recordedExcessMinor)) return;
    setAmountYuan(collectionAmountMinorToYuanInput(suggestedRefundFor(factId)));
  }, [action, factId, recordedExcessMinor]);

  useEffect(() => {
    if (action !== "RECORD_REFUND" || !retainedReady) return;
    if (!refundableCollections.some(fact => fact.fact_id === factId)) {
      const next = refundableCollections[0]?.fact_id ?? "";
      setFactId(next); setRefundReference(""); setBillId("");
      setAmountYuan(collectionAmountMinorToYuanInput(suggestedRefundFor(next)));
    }
  }, [retainedReady, retained, action, allocationEnabled, factId]);

  function openReconciliation(item?: PaymentItem) {
    const existing = item && refundableCollections.find(fact => fact.fact_type === "COLLECTION"
      && (fact.external_payment_bill_id === item.id || fact.transaction_reference === item.reference));
    onReconcile?.(item, { amountYuan, method, note, transactionReference, refundReference, factId, billId }, existing?.fact_id);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (writeBlocked || ((allocationEnabled || action === "RECORD_REFUND") && !retainedReady)) return;
    setValidationError(undefined);
    try {
      if (allocationEnabled && method === "WECOM" && !billId) throw new Error("请选择已核实的收退款流水");
      if (allocationEnabled && method === "WECOM" && billRemaining !== undefined && Number(amountYuan) * 100 > billRemaining) throw new Error("本次分配金额超过所选流水剩余可分配金额");
      if (action === "RECORD_REFUND" && selectedRefundCollection && Number(amountYuan) * 100 > availableRefund(selectedRefundCollection)) throw new Error("退款金额超过扣除留存占用后的可退余额，请从留存款入口办理已留存款项退款");
      const request = buildOrderFundsRequest(view, action, { amountYuan, method, note, transactionReference, refundReference, factId, ...(allocationEnabled && billId ? { externalPaymentBillId: billId } : {}) });
      onSubmit(request);
    } catch (error) {
      setValidationError(error);
    }
  }

  return (
    <Modal title={orderFundsTitles[action]} onClose={onClose} footer={null}>
      <form data-copilot="review" className="modal-form" onSubmit={submit} noValidate>
        <InlineError error={validationError} title="无法继续" />
        {allocationEnabled || action === "RECORD_REFUND" ? <InlineError error={retainedError}/> : null}
        {writeBlocked ? <p className="form-field-note" role="status" data-copilot-blocker>{writeBlockedReason}</p> : null}
        <div className="form-grid form-grid-two">
          {action === "RECORD_REFUND" && refundableCollections.length === 0 ? (
            <div className="span-two form-field-note" role="status" data-copilot-blocker>
              <strong>该订单当前没有可退款的收款记录</strong>
              <span>{onReconcile ? "如果原收款和退款均已实际发生，可在这里一起补齐。" : "需要先有未被冲销、且仍有可退余额的原收款，才能登记退款。"}</span>
            </div>
          ) : null}
          {action === "RECORD_REFUND" && refundableCollections.length > 0 ? <label className="span-two">选择原收款<select data-copilot="draft" value={factId} onChange={(event) => {
            const nextFactId = event.target.value;
            const nextFact = selectedRefundCollectionFor(nextFactId);
            setFactId(nextFactId);
            if (nextFact?.method) setMethod(nextFact.method);
            setTransactionReference(""); setBillId("");
            setRefundReference("");
            setValidationError(undefined);
          }} required>{refundableCollections.map((fact) => <option key={fact.fact_id} value={fact.fact_id}>{formatDateTime(fact.created_at)} · {collectionFactTransactionReferenceLabel(view.collectionFacts, fact)} · 可退 {formatMinor(availableRefund(fact), fact.currency)} · {collectionMethodLabel(fact.method)}</option>)}</select></label> : null}
          <label>{allocationEnabled ? "本次分配金额（元）" : "金额（元）"}<input data-copilot="draft" type="text" value={amountYuan} onChange={(event) => { setAmountYuan(event.target.value); setValidationError(undefined); }} required inputMode="decimal" placeholder="例如 1280.50" data-testid="fact-amount-yuan" disabled={action === "RECORD_REFUND" && refundableCollections.length === 0} /></label>
          <label>{action === "RECORD_REFUND" ? "退款方式" : "收款方式"}<select data-copilot="draft" value={method} onChange={(event) => { setMethod(event.target.value); setTransactionReference(""); setBillId(""); setValidationError(undefined); }} disabled={(action === "RECORD_REFUND" && refundableCollections.length === 0) || selectedRefundCollection?.method === "WECOM"}><option value="WECOM">企业微信</option><option value="BANK_TRANSFER">银行转账</option><option value="CASH">现金</option><option value="OTHER">其他</option></select></label>
          {action === "RECORD_REFUND" && method === "WECOM" ? <div className="span-two form-field-note" role="status">
            <strong>企业微信原路退回</strong>
            <span>对应所选原收款；本次退款需记录独立退款单号。</span>
          </div> : null}
          {action === "RECORD_REFUND" && method === "WECOM" ? <ExternalPaymentPicker allocationMode={allocationEnabled} key={factId} propertyId={view.order.property_id} kind="REFUND" originalCollectionFactId={factId} value={refundReference} amountMinor={Math.round(Number(amountYuan) * 100)} testId="refund-reference" disabled={refundableCollections.length === 0} onChange={(reference, item) => { setRefundReference(reference); setBillId(item?.id ?? ""); setBillRemaining(item && "remainingMinor" in item ? item.remainingMinor : undefined); if (item?.amountMinor) { const available = "remainingMinor" in item ? item.remainingMinor : item.amountMinor; const suggested = action === "RECORD_REFUND" ? suggestedRefundFor(factId) : Math.max(0, view.amounts.collectionDifference.minorUnits); setAmountYuan(collectionAmountMinorToYuanInput(allocationEnabled ? Math.min(available, suggested || available) : item.amountMinor)); } setValidationError(undefined); }} /> : null}
          {transactionReferenceRequired ? method === "WECOM" ? <ExternalPaymentPicker allocationMode={allocationEnabled} propertyId={view.order.property_id} value={transactionReference} amountMinor={Math.round(Number(amountYuan) * 100) || Math.max(0, view.amounts.collectionDifference.minorUnits)} testId="transaction-reference" onReconcile={onReconcile && retainedReady ? openReconciliation : undefined} onChange={(reference, item) => { setTransactionReference(reference); setBillId(item?.id ?? ""); setBillRemaining(item && "remainingMinor" in item ? item.remainingMinor : undefined); if (item?.amountMinor) { const available = "remainingMinor" in item ? item.remainingMinor : item.amountMinor; const suggested = action === "RECORD_REFUND" ? suggestedRefundFor(factId) : Math.max(0, view.amounts.collectionDifference.minorUnits); setAmountYuan(collectionAmountMinorToYuanInput(allocationEnabled ? Math.min(available, suggested || available) : item.amountMinor)); } setValidationError(undefined); }} /> : <label className="span-two">交易单号 / 流水号<input data-copilot="draft" value={transactionReference} onChange={(event) => { setTransactionReference(event.target.value); setValidationError(undefined); }} required maxLength={200} data-testid="transaction-reference" disabled={action === "RECORD_REFUND" && refundableCollections.length === 0} /></label> : null}
          <label className="span-two">{action === "RECORD_REFUND" ? "退款原因" : method === "CASH" ? "收款人" : method === "OTHER" ? "其他收款说明" : "备注（选填）"}<textarea data-copilot="draft" rows={3} value={note} onChange={(event) => { setNote(event.target.value); setValidationError(undefined); }} required={action === "RECORD_REFUND" || method === "CASH" || method === "OTHER"} maxLength={1000} data-testid={action === "RECORD_REFUND" ? "refund-reason" : "collection-note"} /></label>
        </div>
        {action === "RECORD_REFUND" && onReconcile ? <button data-copilot="open" type="button" className="button button-secondary" disabled={writeBlocked} onClick={() => openReconciliation()}>{refundableCollections.length ? "还有漏记份额，一起补齐" : "原收款尚未登记，一起补齐"}</button> : null}
        <div className="form-actions"><button type="button" className="button button-secondary" onClick={onClose}>取消</button><button data-copilot="review" type="submit" className="button button-primary" disabled={writeBlocked || ((allocationEnabled || action === "RECORD_REFUND") && !retainedReady) || (action === "RECORD_REFUND" && refundableCollections.length === 0)}>下一步</button></div>
      </form>
    </Modal>
  );
}


export function OrderFundsFormDialog(props: Parameters<typeof NormalOrderFundsFormDialog>[0]) {
  const matchingDraft = props.draft?.commandType === "RECORD_REFUND" && props.draft.input.orderId === props.view.order.id
    && props.draft.input.propertyId === props.view.order.property_id ? props.draft : undefined;
  const [reconciling, setReconciling] = useState(() => Boolean(matchingDraft && isRefundReconciliationInput(matchingDraft.input)));
  const [initialSource, setInitialSource] = useState<PaymentItem>();
  const [existingRefundFactId, setExistingRefundFactId] = useState<string>();
  const [normalAction, setNormalAction] = useState(props.action);
  const mayReconcile = props.view.refundReconciliationAvailable === true;
  const [normalDrafts, setNormalDrafts] = useState<Partial<Record<OrderFundsAction, OrderFundsEditingDraft>>>({});
  const [groupDraft, setGroupDraft] = useState<RefundReconciliationDraft>();
  function reconcile(item: PaymentItem | undefined, draft: OrderFundsEditingDraft, existingFactId?: string) {
    if (!mayReconcile) return;
    setNormalDrafts(current => {
      const next = { ...current, [normalAction]: draft };
      if (existingFactId && next.RECORD_REFUND?.factId !== existingFactId) delete next.RECORD_REFUND;
      return next;
    });
    setNormalAction("RECORD_REFUND");
    if (item) {
      setExistingRefundFactId(existingFactId);
      setInitialSource(item);
      if (groupDraft?.sourceBillId !== item.id) setGroupDraft(undefined);
    }
    // An existing refundable share is the natural path; only explicit backfill adds new collection facts.
    setReconciling(!existingFactId);
  }
  if (props.action === "RECORD_REFUND" && props.view.channelOperating) return <ChannelRefundForm {...props} />;
  if (reconciling) return <WecomRefundReconciliationForm view={props.view} draft={matchingDraft} editingDraft={groupDraft} initialSource={initialSource}
    writeBlocked={props.writeBlocked || !mayReconcile} writeBlockedReason={props.writeBlockedReason}
    onBack={saved => { setGroupDraft(saved); setReconciling(false); }} onClose={props.onClose} onSubmit={props.onSubmit} />;
  return <NormalOrderFundsFormDialog key={`${normalAction}:${existingRefundFactId ?? ""}`} {...props} action={normalAction} {...(existingRefundFactId ? { initialFactId: existingRefundFactId } : {})}
    editingDraft={normalDrafts[normalAction]} onReconcile={mayReconcile ? reconcile : undefined} />;
}
