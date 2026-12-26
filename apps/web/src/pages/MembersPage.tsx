import { WechatMemberBinding } from "../components/WechatMemberBinding";
import { membershipPeriodLabel } from "./MembershipCatalogPage";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { BadgeCheck, CalendarClock, CircleDollarSign, CreditCard, FilePenLine, PencilLine, RefreshCw, Search, UserPlus } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { api } from "../api";
import { ExternalPaymentPicker } from "../components/ExternalPaymentPicker";
import { memberStayHref } from "../memberStayIntent";
import { commandRecoveryAvailable, principalCan, useWorkspace } from "../session";
import { MemberDeletionButton } from "../components/MemberDeletionButton";
import {
  continueStayUpgradeAfterMemberCreated,
  normalizeStayUpgradePhone,
  parseStayUpgradeMemberCreationIntent,
  stayUpgradeMemberCreationState,
  stayUpgradeOccupantCorrectionHref,
  stayUpgradeOrderHref,
  type StayUpgradeMemberCreationState
} from "../stayMembershipUpgrade";
import type { CommandCapability, CommandRequest, MemberContractDto, MemberSummaryDto, MemberViewDto, MembershipOrderSummaryDto, MembershipPaymentFactDto, MembershipRefundCandidate, MembershipProductDto, OrderRowDto, OrderViewDto, PrincipalDto } from "../types";
import {
  CommandDialog,
  type CommandDialogCloseContext,
  CommandResultNotice,
  CommandRecoveryBar,
  DamagedCommandRecoveryNotice,
  EmptyState,
  formatDate,
  formatDateTime,
  formatMinor,
  guestName,
  InfoHint,
  InlineError,
  isTerminalCommandRecovery,
  LoadingBlock,
  membershipPaymentDateHelp,
  membershipStartDateHelp,
  Modal,
  QuoteRecoveryConflictNotice,
  recoveryCommandRequest,
  usePersistentCommandRecovery
} from "../ui";

export {
  continueStayUpgradeAfterMemberCreated,
  parseStayUpgradeMemberCreationIntent,
  stayUpgradeOrderHref,
  stayUpgradeMemberCreationState
} from "../stayMembershipUpgrade";

export interface MemberDeepLink {
  memberId?: string;
  contractId?: string;
  membershipOrderId?: string;
}

export function parseMemberDeepLink(search: string): MemberDeepLink {
  const params = new URLSearchParams(search);
  const memberId = params.get("memberId")?.trim();
  const contractId = params.get("contractId")?.trim();
  const membershipOrderId = params.get("membershipOrderId")?.trim();
  return {
    ...(memberId ? { memberId } : {}),
    ...(contractId ? { contractId } : {}),
    ...(membershipOrderId ? { membershipOrderId } : {})
  };
}

export function memberDeepLinkSelection(members: MemberSummaryDto[], requestedMemberId: string | undefined): string | undefined {
  return requestedMemberId && members.some(({ member }) => member.id === requestedMemberId)
    ? requestedMemberId
    : undefined;
}

export function effectiveMemberId(members: MemberSummaryDto[], requestedMemberId: string): string {
  return members.some((summary) => summary.member.id === requestedMemberId)
    ? requestedMemberId
    : members[0]?.member.id ?? "";
}

export function normalizeMemberQuery(query: string): string {
  return query.trim();
}

export function shouldClearMemberSearchAfterCommit(commandType: CommandRequest["commandType"]): boolean {
  return commandType === "CREATE_MEMBER";
}

export const memberCorrectionCommandTypes = [
  "CORRECT_MEMBER_PROFILE",
  "CORRECT_MEMBERSHIP_EFFECTIVE_DATE",
  "BACKFILL_HISTORICAL_MEMBERSHIP",
  "VOID_ERRONEOUS_MEMBERSHIP_AND_RECONVERT_STAY"
] as const satisfies readonly CommandCapability[];

export type MemberCorrectionCommandType = (typeof memberCorrectionCommandTypes)[number];

export function availableMemberCorrectionCommandTypes(
  canRun: (commandType: MemberCorrectionCommandType) => boolean
): MemberCorrectionCommandType[] {
  return memberCorrectionCommandTypes.filter(canRun);
}

export interface MembershipReconversionStayCandidate {
  order: OrderRowDto;
  primaryOccupant: Pick<OrderViewDto["occupants"][number], "fullName" | "nickname" | "phone" | "documentNumber">;
}

function isMembershipReconversionStayRow(order: OrderRowDto): boolean {
  return order.status === "CHECKED_OUT"
    && order.stay_status === "COMPLETED"
    && order.booking_channel_code === "WECOM"
    && !order.member_id
    && !order.member_contract_id;
}

export function reconversionCandidatesFromRows(orders: OrderRowDto[]): MembershipReconversionStayCandidate[] {
  return orders.map((order) => {
    const guest = order.current_primary_guest;
    if (!isMembershipReconversionStayRow(order) || !guest || !(guest.fullName === null || typeof guest.fullName === "string")
      || !(guest.nickname === null || typeof guest.nickname === "string") || typeof guest.phone !== "string"
      || !(guest.documentNumber === null || typeof guest.documentNumber === "string")) {
      throw new Error("历史住宿候选资料不完整，请重试或联系管理员核对");
    }
    return { order, primaryOccupant: { fullName: guest.fullName, nickname: guest.nickname, phone: guest.phone, documentNumber: guest.documentNumber } };
  });
}

export function eligibleMembershipReconversionStays(
  candidates: MembershipReconversionStayCandidate[],
  memberPhone: string,
  memberIdentityCardNumber: string | null
): MembershipReconversionStayCandidate[] {
  const normalizedMemberPhone = normalizeStayUpgradePhone(memberPhone);
  const normalizedMemberIdentity = memberIdentityCardNumber?.trim().toUpperCase() ?? "";
  if (!normalizedMemberPhone) return [];
  return candidates.filter(({ order, primaryOccupant }) => {
    if (!isMembershipReconversionStayRow(order)) return false;
    const sourcePhone = normalizeStayUpgradePhone(primaryOccupant.phone);
    const sourceIdentity = primaryOccupant.documentNumber?.trim().toUpperCase() ?? "";
    if (sourcePhone !== normalizedMemberPhone) return false;
    if (sourceIdentity && normalizedMemberIdentity && sourceIdentity !== normalizedMemberIdentity) return false;
    return true;
  });
}

export function currentOrFirstCandidateId(currentId: string, candidateIds: readonly string[]): string {
  return candidateIds.includes(currentId) ? currentId : candidateIds[0] ?? "";
}

export function formalEntitlementLotIds(membershipOrders: MembershipOrderSummaryDto[]): Set<string> {
  return new Set(membershipOrders.flatMap(({ order }) => order.entitlement_lot_id ? [order.entitlement_lot_id] : []));
}

export function targetEntitlementContractId(view: MemberViewDto, requestedContractId: string | undefined): string | undefined {
  if (!requestedContractId || !view.contracts.some((contract) => contract.id === requestedContractId)) return undefined;
  const formalLotIds = formalEntitlementLotIds(view.membershipOrders);
  return view.lots.some((lot) => lot.contract_id === requestedContractId && formalLotIds.has(lot.id))
    ? requestedContractId
    : undefined;
}

export function targetMembershipOrderDeepLinkId(
  view: MemberViewDto,
  requestedMembershipOrderId: string | undefined
): string | undefined {
  return requestedMembershipOrderId
    && view.membershipOrders.some((summary) => summary.order.id === requestedMembershipOrderId)
    ? requestedMembershipOrderId
    : undefined;
}

export function stayUpgradeMemberCreationAutoOpenBlockedNotice(
  initialState: StayUpgradeMemberCreationState | undefined,
  commandsBlocked: boolean
): string | undefined {
  if (!initialState || !commandsBlocked) return undefined;
  return "当前有未完成的命令恢复记录，自动打开建档/升级流程未执行；请先处理页面顶部的恢复提示。";
}

export function stayUpgradeMemberCreationShouldOpen(
  initialState: StayUpgradeMemberCreationState | undefined,
  commandsBlocked: boolean
): boolean {
  return Boolean(initialState) && !commandsBlocked;
}

export function ledgerOrderHref(entry: Pick<MemberViewDto["ledger"][number], "order_id">): string | undefined {
  return entry.order_id ? `/orders/${encodeURIComponent(entry.order_id)}` : undefined;
}

function nextLedgerDate(value: string): string {
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return value;
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

export type MemberLedgerDisplayItem =
  | { kind: "entry"; key: string; entry: MemberViewDto["ledger"][number]; sortAt: string }
  | {
    kind: "conversion";
    key: string;
    entry: MemberViewDto["ledger"][number];
    entries: MemberViewDto["ledger"][number][];
    quantity: number;
    serviceStart: string;
    serviceEnd: string;
    sortAt: string;
  };

export function memberLedgerDisplayItems(entries: MemberViewDto["ledger"]): MemberLedgerDisplayItem[] {
  const groups = new Map<string, MemberViewDto["ledger"][number][]>();
  const items: MemberLedgerDisplayItem[] = [];
  for (const entry of entries) {
    const canGroup = entry.entry_type === "CONVERSION_CONSUME"
      && Boolean(entry.command_id)
      && Boolean(entry.order_id)
      && Boolean(entry.service_date);
    if (!canGroup) {
      items.push({ kind: "entry", key: entry.fact_id, entry, sortAt: entry.created_at });
      continue;
    }
    const key = `conversion:${entry.command_id}:${entry.order_id}:${entry.lot_id}`;
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  for (const [key, group] of groups) {
    const sortedDates = group.map((entry) => entry.service_date).filter((value): value is string => Boolean(value)).sort();
    const firstDate = sortedDates[0]!;
    const lastDate = sortedDates[sortedDates.length - 1]!;
    const sortAt = group.reduce((latest, entry) => entry.created_at > latest ? entry.created_at : latest, group[0]!.created_at);
    items.push({
      kind: "conversion",
      key,
      entry: group[0]!,
      entries: group,
      quantity: Math.abs(group.reduce((sum, entry) => sum + entry.quantity_delta, 0)),
      serviceStart: firstDate,
      serviceEnd: nextLedgerDate(lastDate),
      sortAt
    });
  }
  return items.sort((left, right) => right.sortAt.localeCompare(left.sortAt) || right.key.localeCompare(left.key));
}

export function yuanInputToMinor(value: string, wholeYuan = false): number | undefined {
  const normalized = value.trim();
  const pattern = wholeYuan ? /^\d+$/ : /^\d+(?:\.\d{1,2})?$/;
  if (!pattern.test(normalized)) return undefined;
  const [yuan, fraction = ""] = normalized.split(".");
  const minor = Number(yuan) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(minor) && minor <= 2_147_483_647 ? minor : undefined;
}

export function parseEntitlementBalance(value: string): number | undefined {
  const normalized = value.trim();
  if (!/^\d+$/.test(normalized)) return undefined;
  const parsed = Number(normalized);
  return Number.isSafeInteger(parsed) && parsed <= 2_147_483_647 ? parsed : undefined;
}

export function isEntitlementLotActive(
  contract: Pick<MemberContractDto, "status" | "valid_from" | "valid_until"> | undefined,
  lotExpiresOn: string,
  asOfDate: string,
  lotStatus: "ACTIVE" | "EXHAUSTED" | "VOIDED" = "ACTIVE"
): boolean {
  return lotStatus === "ACTIVE"
    && contract?.status === "ACTIVE"
    && contract.valid_from <= asOfDate
    && contract.valid_until >= asOfDate
    && lotExpiresOn >= asOfDate;
}

function entitlementLabel(unitKind: "ROOM_NIGHT" | "BED_NIGHT", units: number): string {
  return `${units} ${unitKind === "ROOM_NIGHT" ? "间夜" : "床夜"}`;
}

function productScopeLabel(product: MembershipProductDto): string {
  return (product.allowed_room_type_names ?? product.allowed_room_type_codes ?? [product.allowed_room_type_code]).join("／") + (product.allowed_inventory_kind === "BED" ? "单床" : "");
}

function CreateMemberDialog({ propertyId, draft, prefill, onCorrectSource, onClose, onSubmit }: {
  propertyId: string;
  draft?: CommandRequest;
  prefill?: Pick<StayUpgradeMemberCreationState, "fullName" | "nickname" | "phone">;
  onCorrectSource?: () => void;
  onClose: () => void;
  onSubmit: (request: CommandRequest) => void;
}) {
  const [fullName, setFullName] = useState(() => typeof draft?.input.fullName === "string" ? draft.input.fullName : prefill?.fullName ?? "");
  const [nickname, setNickname] = useState(() => typeof draft?.input.nickname === "string" ? draft.input.nickname : prefill?.nickname ?? "");
  const [identityCardNumber, setIdentityCardNumber] = useState(() => typeof draft?.input.identityCardNumber === "string" ? draft.input.identityCardNumber : "");
  const [phone, setPhone] = useState(() => typeof draft?.input.phone === "string" ? draft.input.phone : prefill?.phone ?? "");
  const [wechat, setWechat] = useState(() => typeof draft?.input.wechat === "string" ? draft.input.wechat : "");

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onSubmit({
      commandType: "CREATE_MEMBER",
      title: "新建会员档案",
      description: "请核对会员资料。确认后将创建档案，并加入当前门店的会员列表。",
      input: {
        propertyId,
        fullName: fullName.trim(),
        nickname: nickname.trim(),
        identityCardNumber: identityCardNumber.trim() === "" ? null : identityCardNumber.trim().toUpperCase(),
        phone: phone.trim(),
        wechat: wechat.trim()
      }
    });
  }

  return <Modal title="新建会员" onClose={onClose} footer={null}>
    <form data-copilot="review" className="modal-form" onSubmit={submit}>
      <div className="form-grid">
        <label htmlFor="member-full-name">姓名<input data-copilot="draft" id="member-full-name" value={fullName} onChange={(event) => setFullName(event.target.value)} required maxLength={200} autoFocus data-testid="member-full-name" autoComplete="name" /></label>
        <label htmlFor="member-nickname">昵称<input data-copilot="draft" id="member-nickname" value={nickname} onChange={(event) => setNickname(event.target.value)} required maxLength={200} data-testid="member-nickname" autoComplete="off" /></label>
        <label htmlFor="member-identity-card">身份证号（选填）<input id="member-identity-card" value={identityCardNumber} onChange={(event) => setIdentityCardNumber(event.target.value)} maxLength={200} data-testid="member-identity-card" autoComplete="off" /></label>
        <label htmlFor="member-phone">手机号<input data-copilot="draft" id="member-phone" value={phone} onChange={(event) => setPhone(event.target.value)} required maxLength={200} inputMode="tel" autoComplete="tel" data-testid="member-phone" readOnly={Boolean(prefill)} /></label>
        <label htmlFor="member-wechat">微信号<input data-copilot="draft" id="member-wechat" value={wechat} onChange={(event) => setWechat(event.target.value)} required maxLength={200} autoComplete="off" data-testid="member-wechat" /></label>
      </div>
      <div className="form-actions">
        <button type="button" className="button button-secondary" onClick={onClose}>取消</button>
        {onCorrectSource ? <button data-copilot="open" type="button" className="button button-secondary" onClick={onCorrectSource}><PencilLine aria-hidden="true" size={16} />更正住宿人资料</button> : null}
        <button type="submit" data-copilot="review" className="button button-primary">核对并创建</button>
      </div>
    </form>
  </Modal>;
}

export function CancelMembershipOrderDialog({ propertyId, summary, draft, onClose, onSubmit }: {
  propertyId: string; summary: MembershipOrderSummaryDto; draft?: CommandRequest;
  onClose: () => void; onSubmit: (request: CommandRequest) => void;
}) {
  const [reason, setReason] = useState(typeof draft?.input.reason === "string" ? draft.input.reason : "");
  return <Modal title="取消会员订单" onClose={onClose}>
    <form data-copilot="review" onSubmit={(event) => {
      event.preventDefault();
      if (!reason.trim()) return;
      onSubmit({ commandType: "CANCEL_MEMBERSHIP_ORDER", title: "取消会员订单",
        description: "取消这笔未收款、未生效的订单，保留订单和操作记录。",
        input: { propertyId, membershipOrderId: summary.order.id, reason: reason.trim() },
        initialReason: { code: "CANCEL_MEMBERSHIP_ORDER", note: reason.trim() } });
    }}>
      <p>{summary.order.product_name} · {formatMinor(summary.order.agreed_price_minor, summary.order.currency)}</p>
      <p className="muted">订单 {summary.order.id}。取消此单不会改变其他会员订单、收款和已使用权益。</p>
      <label>取消原因<textarea data-copilot="draft" value={reason} onChange={(event) => setReason(event.target.value)} required maxLength={1000} rows={3} placeholder="例如：重复办理" data-testid="membership-cancel-reason" /></label>
      <div className="form-actions"><button type="button" className="button button-secondary" onClick={onClose}>返回</button><button type="submit" data-copilot="review" className="button button-primary" disabled={!reason.trim()}>核对取消订单</button></div>
    </form>
  </Modal>;
}

function CreateMembershipOrderDialog({ propertyId, member, products, draft, onClose, onSubmit }: {
  propertyId: string;
  member: MemberViewDto["member"];
  products: MembershipProductDto[];
  draft?: CommandRequest;
  onClose: () => void;
  onSubmit: (request: CommandRequest) => void;
}) {
  const [productId, setProductId] = useState(() => typeof draft?.input.membershipProductId === "string" ? draft.input.membershipProductId : products[0]?.id ?? "");
  const selectedProduct = products.find((product) => product.id === productId) ?? products[0];
  const [agreedPriceYuan, setAgreedPriceYuan] = useState(() => typeof draft?.input.agreedPriceMinor === "number" ? String(draft.input.agreedPriceMinor / 100) : selectedProduct ? String(selectedProduct.list_price_minor / 100) : "");
  const [adjustmentReason, setAdjustmentReason] = useState(() => typeof draft?.input.priceAdjustmentReason === "string" ? draft.input.priceAdjustmentReason : "");
  const [validationError, setValidationError] = useState<string>();

  function selectProduct(nextId: string) {
    setProductId(nextId);
    const product = products.find((candidate) => candidate.id === nextId);
    setAgreedPriceYuan(product ? String(product.list_price_minor / 100) : "");
    setAdjustmentReason("");
    setValidationError(undefined);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedProduct) return;
    const agreedPriceMinor = yuanInputToMinor(agreedPriceYuan, true);
    if (agreedPriceMinor === undefined) {
      setValidationError("成交价必须是非负人民币整数元");
      return;
    }
    if (agreedPriceMinor !== selectedProduct.list_price_minor && !adjustmentReason.trim()) {
      setValidationError("修改成交价时必须填写调价原因");
      return;
    }
    onSubmit({
      commandType: "CREATE_MEMBERSHIP_ORDER",
      title: "创建会员订单",
      description: `为 ${member.full_name} 创建 ${selectedProduct.name}，确认后订单保持待生效。`,
      input: {
        propertyId,
        memberId: member.id,
        membershipProductId: selectedProduct.id,
        agreedPriceMinor,
        ...(agreedPriceMinor !== selectedProduct.list_price_minor ? { priceAdjustmentReason: adjustmentReason.trim() } : {})
      }
    });
  }

  return <Modal title="办理会员" onClose={onClose} footer={null}>
    <form data-copilot="review" className="modal-form" onSubmit={submit}>
      <div className="form-grid">
        <label className="span-two">会员产品<select data-copilot="draft" value={productId} onChange={(event) => selectProduct(event.target.value)} required data-testid="membership-product">
          {products.map((product) => <option key={product.id} value={product.id}>{product.name} · {formatMinor(product.list_price_minor, product.currency)}</option>)}
        </select></label>
        {selectedProduct ? <div className="membership-product-summary span-two" aria-label="会员产品信息">
          <div><span>默认价</span><strong>{formatMinor(selectedProduct.list_price_minor, selectedProduct.currency)}</strong></div>
          <div><span>发放权益</span><strong>{entitlementLabel(selectedProduct.entitlement_unit_kind, selectedProduct.entitlement_units)}</strong></div>
          <div><span>适用范围</span><strong>{productScopeLabel(selectedProduct)}</strong></div>
          <div><span>有效期</span><strong>生效日起 {membershipPeriodLabel(selectedProduct.validity_period)}</strong></div>
        </div> : null}
        <label>实际成交价（人民币元）<input data-copilot="draft" type="number" min="0" step="1" inputMode="numeric" value={agreedPriceYuan} onChange={(event) => { setAgreedPriceYuan(event.target.value); setValidationError(undefined); }} required data-testid="membership-agreed-price-yuan" /></label>
        {selectedProduct && yuanInputToMinor(agreedPriceYuan, true) !== selectedProduct.list_price_minor ? <label>调价原因<textarea data-copilot="draft" rows={3} value={adjustmentReason} onChange={(event) => { setAdjustmentReason(event.target.value); setValidationError(undefined); }} required maxLength={1000} data-testid="membership-price-adjustment-reason" /></label> : null}
      </div>
      {validationError ? <InlineError error={new Error(validationError)} /> : null}
      <div className="form-actions"><button type="button" className="button button-secondary" onClick={onClose}>取消</button><button type="submit" data-copilot="review" className="button button-primary">核对会员订单</button></div>
    </form>
  </Modal>;
}

function MembershipPaymentDialog({ propertyId, summary, correction, draft, onClose, onSubmit }: {
  propertyId: string;
  summary: MembershipOrderSummaryDto;
  correction?: MembershipPaymentFactDto;
  draft?: CommandRequest;
  onClose: () => void;
  onSubmit: (request: CommandRequest) => void;
}) {
  const draftAmount = draft?.commandType === "CORRECT_MEMBERSHIP_PAYMENT" ? draft.input.correctedAmountMinor : draft?.input.amountMinor;
  const draftReference = draft?.commandType === "CORRECT_MEMBERSHIP_PAYMENT" ? draft.input.correctedTransactionReference : draft?.input.transactionReference;
  const [amountYuan, setAmountYuan] = useState(() => typeof draftAmount === "number"
    ? String(draftAmount / 100)
    : correction
      ? String(correction.amount_minor / 100)
      : String(Math.max(0, -summary.paymentDifferenceMinor) / 100));
  const [transactionReference, setTransactionReference] = useState(() => typeof draftReference === "string" ? draftReference : correction?.transaction_reference ?? "");
  const [note, setNote] = useState(() => typeof draft?.input.note === "string" ? draft.input.note : "");
  const [validationError, setValidationError] = useState<string>();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const amountMinor = yuanInputToMinor(amountYuan);
    if (!amountMinor) {
      setValidationError("收款金额必须大于 0，最多保留两位小数");
      return;
    }
    if (!transactionReference.trim()) {
      setValidationError("必须填写企微交易单号");
      return;
    }
    onSubmit(correction ? {
      commandType: "CORRECT_MEMBERSHIP_PAYMENT",
      title: "更正企微收款",
      description: "确认后将冲销原收款并追加更正后的企微收款，原记录不会被删除。",
      input: { propertyId, membershipOrderId: summary.order.id, originalPaymentFactId: correction.fact_id, correctedAmountMinor: amountMinor, correctedTransactionReference: transactionReference.trim(), ...(note.trim() ? { note: note.trim() } : {}) }
    } : {
      commandType: "RECORD_MEMBERSHIP_PAYMENT",
      title: "收款",
      description: "请核对本次企业微信实际收款的金额和交易单号。",
      input: { propertyId, membershipOrderId: summary.order.id, amountMinor, transactionReference: transactionReference.trim(), ...(note.trim() ? { note: note.trim() } : {}) }
    });
  }
  return <Modal title={correction ? "更正企微收款" : "收款"} onClose={onClose} footer={null}>
    <form data-copilot="review" className="modal-form" onSubmit={submit}>
      <div className="form-grid">
        <label>收款金额（人民币元）<input data-copilot="draft" type="number" min="0.01" step="0.01" inputMode="decimal" value={amountYuan} onChange={(event) => { setAmountYuan(event.target.value); setValidationError(undefined); }} required data-testid="membership-payment-yuan" /></label>
        <ExternalPaymentPicker propertyId={propertyId} value={transactionReference} amountMinor={yuanInputToMinor(amountYuan)} testId="membership-payment-reference" onChange={(reference, item) => { setTransactionReference(reference); if (item?.amountMinor) setAmountYuan(String(item.amountMinor / 100)); setValidationError(undefined); }} />
        <label className="span-two">备注（可选）<textarea data-copilot="draft" rows={3} value={note} onChange={(event) => setNote(event.target.value)} maxLength={1000} /></label>
      </div>
      {validationError ? <InlineError error={new Error(validationError)} /> : null}
      <div className="form-actions"><button type="button" className="button button-secondary" onClick={onClose}>取消</button><button type="submit" data-copilot="review" className="button button-primary">{correction ? "核对更正内容" : "核对收款信息"}</button></div>
    </form>
  </Modal>;
}

function MemberList({ members, selectedMemberId, onSelect }: {
  members: MemberSummaryDto[];
  selectedMemberId: string;
  onSelect: (memberId: string) => void;
}) {
  const labels = { ACTIVE: "有效", EXPIRED: "已到期", PENDING: "待生效", EXHAUSTED: "权益已用完", VOIDED: "已作废", CANCELLED: "已取消" };
  return <section className="member-list-panel" aria-labelledby="member-list-heading">
    <div className="section-title-row">
      <h2 id="member-list-heading">会员列表</h2>
      <span className="member-list-sort">最近加入本店 · {members.length} 位</span>
    </div>
    <ul className="member-list">
      {members.map(({ member, directory }) => <li key={member.id}>
        <button data-copilot="open"
          type="button"
          className="member-list-item"
          aria-pressed={member.id === selectedMemberId}
          onClick={() => onSelect(member.id)}
          data-testid="member-list-item"
          data-member-id={member.id}
        >
          <strong>{member.nickname}</strong>
          <span>{member.phone}</span>
          <small>姓名：{member.full_name}</small>
          {directory?.entitlements.length ? directory.entitlements.map((entitlement) => <small className="member-list-benefit" key={entitlement.orderId}>
            <span>{entitlement.productName} · {labels[entitlement.status]}</span>
            <span>{entitlement.availableUnits === null ? "剩余 —" : `剩余 ${entitlement.availableUnits} ${entitlement.unitKind === "ROOM_NIGHT" ? "间夜" : "床夜"}`}</span>
            {entitlement.expiresOn ? <span>到期 {formatDate(entitlement.expiresOn)}</span> : null}
          </small>) : <small>{directory ? "未购买权益" : "权益暂未载入"}</small>}
        </button>
      </li>)}
    </ul>
  </section>;
}

export function MemberProfile({ member, canCorrect, disabled, onCorrect, deletionControl }: {
  member: MemberViewDto;
  canCorrect: boolean;
  disabled: boolean;
  onCorrect: () => void;
  deletionControl?: React.ReactNode;
}) {
  return <section className="member-profile-panel" aria-labelledby="member-profile-heading">
    <div className="section-title-row">
      <div>
        <span className="section-kicker">会员档案</span>
        <h2 id="member-profile-heading" tabIndex={-1}>{member.member.full_name}</h2>
      </div>
      <div className="account-actions">{canCorrect ? <button data-copilot="open" type="button" className="button button-secondary" disabled={disabled} onClick={onCorrect} data-testid="open-member-corrections"><FilePenLine aria-hidden="true" size={17} />修改会员记录</button> : null}{deletionControl}</div>
    </div>
    <dl className="member-profile-fields">
      <div><dt>姓名</dt><dd>{member.member.full_name}</dd></div>
      <div><dt>昵称</dt><dd>{member.member.nickname}</dd></div>
      <div><dt>身份证号</dt><dd>{member.member.identity_card_number ?? "-"}</dd></div>
      <div><dt>手机号</dt><dd>{member.member.phone}</dd></div>
      <div><dt>微信号</dt><dd>{member.member.wechat}</dd></div>
    </dl>
  </section>;
}

const memberProfileAuditFieldLabels = {
  fullName: "姓名",
  nickname: "昵称",
  identityCardNumber: "身份证号",
  phone: "手机号",
  wechat: "微信号"
} as const;

function maskedMemberAuditValue(field: keyof typeof memberProfileAuditFieldLabels, value: string | null): string {
  if (!value) return "未填写";
  if (field === "phone") return value.length > 7 ? `${value.slice(0, 3)}****${value.slice(-4)}` : "****";
  if (field === "identityCardNumber") return `${"*".repeat(Math.max(4, value.length - 4))}${value.slice(-4)}`;
  if (field === "wechat") return value.length > 3 ? `${value.slice(0, 1)}***${value.slice(-2)}` : "***";
  return value;
}

function memberProfileAuditValues(
  correction: MemberViewDto["profileCorrections"][number],
  field: keyof typeof memberProfileAuditFieldLabels
): { before: string; after: string } {
  const keys = {
    fullName: ["prior_full_name", "corrected_full_name"],
    nickname: ["prior_nickname", "corrected_nickname"],
    identityCardNumber: ["prior_identity_card_number", "corrected_identity_card_number"],
    phone: ["prior_phone", "corrected_phone"],
    wechat: ["prior_wechat", "corrected_wechat"]
  } as const;
  const [beforeKey, afterKey] = keys[field];
  return {
    before: maskedMemberAuditValue(field, correction[beforeKey]),
    after: maskedMemberAuditValue(field, correction[afterKey])
  };
}

function memberCorrectionAuditMeta(row: { actor: { displayName: string }; created_at: string; evidence_note: string; command_id: string }) {
  return <>
    <p>{row.evidence_note}</p>
    <small>{row.actor.displayName} · 系统记录 {formatDateTime(row.created_at)}</small>
  </>;
}

export function MemberCorrectionHistoryPanel({ view }: { view: MemberViewDto }) {
  const entries = [
    ...view.profileCorrections.map((row) => ({ kind: "PROFILE" as const, row })),
    ...view.effectiveDateCorrections.map((row) => ({ kind: "EFFECTIVE_DATE" as const, row })),
    ...view.historicalMembershipBackfills.map((row) => ({ kind: "BACKFILL" as const, row })),
    ...view.paymentReclassifications.map((row) => ({ kind: "RECLASSIFICATION" as const, row })),
    ...view.voidReconversions.map((row) => ({ kind: "VOID_RECONVERSION" as const, row }))
  ].sort((left, right) => right.row.created_at.localeCompare(left.row.created_at));

  if (entries.length === 0) return null;
  return <section className="member-correction-history" aria-labelledby="member-correction-history-heading" data-testid="member-correction-history">
    <div className="section-title-row">
      <div><span className="section-kicker">审计记录</span><h2 id="member-correction-history-heading">修改与补录记录</h2></div>
      <span>{entries.length} 条</span>
    </div>
    <ol>
      {entries.map((entry) => {
        if (entry.kind === "PROFILE") return <li key={entry.row.id}>
          <strong>会员资料修改</strong>
          <dl>{entry.row.changed_fields.map((field) => {
            const values = memberProfileAuditValues(entry.row, field);
            return <div key={field}><dt>{memberProfileAuditFieldLabels[field]}</dt><dd>{values.before} → {values.after}</dd></div>;
          })}</dl>
          {memberCorrectionAuditMeta(entry.row)}
        </li>;
        if (entry.kind === "EFFECTIVE_DATE") return <li key={entry.row.id}>
          <strong>会员生效日修改</strong>
          <dl>
            <div><dt>合同有效期</dt><dd>{formatDate(entry.row.prior_valid_from)} 至 {formatDate(entry.row.prior_valid_until)} → {formatDate(entry.row.corrected_valid_from)} 至 {formatDate(entry.row.corrected_valid_until)}</dd></div>
          </dl>
          {memberCorrectionAuditMeta(entry.row)}
        </li>;
        if (entry.kind === "BACKFILL") return <li key={entry.row.id}>
          <strong>历史办卡补录</strong>
          <dl>
            <div><dt>会员产品</dt><dd>{entry.row.product_name}</dd></div>
            <div><dt>会员开始日期</dt><dd>{formatDate(entry.row.actual_membership_date)}</dd></div>
            <div><dt>合同有效期</dt><dd>{formatDate(entry.row.actual_membership_date)} 至 {formatDate(entry.row.valid_until)}</dd></div>
            <div><dt>有效期规则</dt><dd>{membershipPeriodLabel(entry.row.validity_period)}</dd></div>
            <div><dt>成交价与权益</dt><dd>{formatMinor(entry.row.agreed_price_minor, entry.row.currency)} · {entitlementLabel(entry.row.entitlement_unit_kind, entry.row.entitlement_units)}</dd></div>
            <div><dt>企业微信收款日期</dt><dd>{formatDate(entry.row.business_date)}</dd></div>
            <div><dt>交易单号</dt><dd><code>{entry.row.transaction_reference}</code></dd></div>
          </dl>
          {memberCorrectionAuditMeta(entry.row)}
        </li>;
        if (entry.kind === "RECLASSIFICATION") return <li key={entry.row.id}>
          <strong>错误收款已冲销</strong>
          <dl>
            <div><dt>原错误收款冲销</dt><dd>{formatMinor(entry.row.amount_minor, entry.row.currency)}</dd></div>
            <div><dt>处理结果</dt><dd>原错误收款不再计入会员实收，也未计入新会员订单</dd></div>
          </dl>
          {memberCorrectionAuditMeta(entry.row)}
        </li>;
        return <li key={entry.row.id} data-copilot-group={`撤销错误办卡并重新升级 · ${entry.row.actual_membership_date}`}>
          <strong>撤销错误办卡并重新升级</strong>
          <dl>
            <div><dt>会员开始日期</dt><dd>{formatDate(entry.row.actual_membership_date)}</dd></div>
            <div><dt>系统合同期</dt><dd>{formatDate(entry.row.actual_membership_date)} 至 {formatDate(entry.row.valid_until)}</dd></div>
            <div><dt>原收款冲销</dt><dd>{formatMinor(entry.row.old_direct_collection_total_minor, entry.row.currency)}</dd></div>
            <div><dt>住宿收款转入</dt><dd>{formatMinor(entry.row.stay_transfer_total_minor, entry.row.currency)}</dd></div>
            <div><dt>历史核销</dt><dd>{entry.row.service_dates.length} 夜</dd></div>
            {entry.row.replacement_business_date ? <div><dt>企业微信差额收款日期</dt><dd>{formatDate(entry.row.replacement_business_date)}</dd></div> : null}
            {entry.row.replacement_transaction_reference ? <div><dt>差额企微交易单号</dt><dd><code>{entry.row.replacement_transaction_reference}</code></dd></div> : null}
          </dl>
          <Link className="room-status-text-button" to={`/orders/${encodeURIComponent(entry.row.source_order_id)}`}>查看来源住宿</Link>
          {memberCorrectionAuditMeta(entry.row)}
        </li>;
      })}
    </ol>
  </section>;
}

const memberCorrectionLabels: Record<MemberCorrectionCommandType, string> = {
  CORRECT_MEMBER_PROFILE: "修改会员资料",
  CORRECT_MEMBERSHIP_EFFECTIVE_DATE: "修改会员生效日",
  BACKFILL_HISTORICAL_MEMBERSHIP: "补录历史办卡",
  VOID_ERRONEOUS_MEMBERSHIP_AND_RECONVERT_STAY: "撤销错误办卡并重新升级"
};

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function membershipOrderOptionLabel(summary: MembershipOrderSummaryDto): string {
  const dates = summary.order.valid_from && summary.order.valid_until
    ? ` · ${formatDate(summary.order.valid_from)} 至 ${formatDate(summary.order.valid_until)}`
    : "";
  return `${summary.order.product_name}${dates}`;
}

function stayOrderOptionLabel(candidate: MembershipReconversionStayCandidate): string {
  const location = candidate.order.current_unit_code ? ` · ${candidate.order.current_unit_code}` : "";
  const currentPrimaryGuest = {
    fullName: candidate.primaryOccupant.fullName,
    nickname: candidate.primaryOccupant.nickname
  };
  return `${guestName(currentPrimaryGuest)} · ${formatDate(candidate.order.arrival_date)} 至 ${formatDate(candidate.order.departure_date)}${location}`;
}

export function mayRepairMembership(principal: PrincipalDto, propertyId: string, adminProperties: readonly string[] = []) {
  return principal.credentialType === "SESSION" && adminProperties.includes(propertyId)
    && principalCan(principal, propertyId, "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP")
    && principalCan(principal, propertyId, "RECORD_MEMBERSHIP_PAYMENT")
    && principalCan(principal, propertyId, "RECORD_REFUND");
}

export function isUnusedMembershipWithGap(view: MemberViewDto, summary: MembershipOrderSummaryDto) {
  const { order, paymentFacts, paymentTotalMinor, paymentDifferenceMinor } = summary;
  const lot = view.lots.find(item => item.id === order.entitlement_lot_id);
  return order.status === "ACTIVE" && order.member_id === view.member.id && order.price_adjustment_minor === 0
    && order.listed_price_minor === order.agreed_price_minor && paymentTotalMinor > 0 && paymentDifferenceMinor < 0
    && paymentTotalMinor - paymentDifferenceMinor === order.agreed_price_minor
    && paymentFacts.length > 0 && paymentFacts.every(item => item.fact_type === "COLLECTION" && item.source_type === "DIRECT_WECOM")
    && !summary.refundCandidates?.length && !!lot && lot.contract_id === order.contract_id
    && isEntitlementLotActive(view.contracts.find(item => item.id === lot.contract_id), lot.expires_on, view.balanceAsOfDate, lot.status)
    && view.lotBalances.some(item => item.lotId === lot.id && item.availableUnits === order.entitlement_units)
    && !view.ledger.some(entry => entry.lot_id === lot.id);
}

export function membershipRepairRequest(view: MemberViewDto, summary: MembershipOrderSummaryDto, candidate: MembershipReconversionStayCandidate, stay: OrderViewDto): CommandRequest {
  const card = summary.order;
  const { order, occupants, collectionFacts } = stay;
  const primary = occupants[0];
  if (!isUnusedMembershipWithGap(view, summary) || order.property_id !== card.property_id || order.id !== candidate.order.id
    || order.version !== candidate.order.version || stay.membershipConversion || stay.effectiveArrangement.intervals.length !== 1
    || occupants.length !== 1 || primary?.role !== "PRIMARY"
    || stay.stay.status !== "COMPLETED"
    || !eligibleMembershipReconversionStays([{ order: { ...order, stay_status: stay.stay.status }, primaryOccupant: primary }], view.member.phone, view.member.identity_card_number).length) {
    throw new Error("请核对会员和原住宿资料。仅限同店、同一位主住人、未换房的已退房企微住宿。资料有变化时请刷新后重选。");
  }
  const fact = collectionFacts[0];
  const gap = -summary.paymentDifferenceMinor;
  if (collectionFacts.length !== 1 || fact?.fact_type !== "COLLECTION" || fact.order_id !== order.id || fact.method !== "WECOM"
    || fact.transfer || !fact.transaction_reference || fact.currency !== card.currency || fact.amount_minor !== gap
    || fact.net_effect_minor !== gap || stay.amounts.netRecordedCollection.minorUnits !== gap || order.current_contract_amount_minor !== gap) {
    throw new Error("原住宿须有一笔未退、未转入的企微收款，金额正好补足会员差额。请核对住宿收款记录或重选住宿。");
  }
  return {
    commandType: "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP", title: "补办会员升级",
    description: "确认后，住宿款将转入原会员订单，会员有效期从住宿首晚起算，并核销本次住宿。不另开卡，不再收款或退款。",
    input: { propertyId: card.property_id, memberId: card.member_id, existingMembershipOrderId: card.id,
      repairFromFirstNight: true, orderId: order.id, membershipProductId: card.product_id,
      agreedPriceMinor: card.agreed_price_minor, collectionFactIds: [fact.fact_id] },
    initialReason: { code: "STAY_COLLECTION_TO_MEMBERSHIP", note: "补办会员升级" }
  };
}

export function MembershipRepairDialog({ view, summary, stays, loading, loadError, hasMore, loadMore, disabled, draftOrderId, onClose, onSubmit }: {
  view: MemberViewDto;
  summary: MembershipOrderSummaryDto;
  stays: MembershipReconversionStayCandidate[];
  loading: boolean;
  loadError: unknown;
  hasMore: boolean;
  loadMore: () => void;
  disabled: boolean;
  draftOrderId: string;
  onClose: () => void;
  onSubmit: (request: CommandRequest) => void;
}) {
  const [orderId, setOrderId] = useState(draftOrderId);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<unknown>();
  const request = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => request.current?.abort(), []);
  const card = summary.order;
  const gap = -summary.paymentDifferenceMinor;
  const candidates = eligibleMembershipReconversionStays(stays, view.member.phone, view.member.identity_card_number)
    .filter(({ order }) => order.property_id === card.property_id && order.current_contract_amount_minor === gap
      && order.currency === card.currency && (card.allowed_room_type_codes ?? [card.allowed_room_type_code]).includes(order.current_unit_room_type_code ?? ""));
  const selected = candidates.find(item => item.order.id === orderId);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || loading || request.current || !selected) return;
    const controller = new AbortController();
    request.current = controller;
    setReading(true);
    setError(undefined);
    const timeout = window.setTimeout(() => controller.abort(new Error("读取住宿超时，请重新核对。")), 12_000);
    try {
      const stay = await api.order(selected.order.id, controller.signal);
      if (!controller.signal.aborted) onSubmit(membershipRepairRequest(view, summary, selected, stay));
    } catch (cause) {
      setError(controller.signal.aborted ? controller.signal.reason : cause);
    } finally {
      window.clearTimeout(timeout);
      request.current = undefined;
      setReading(false);
    }
  }
  return <Modal title="补办会员升级" onClose={onClose} footer={null}>
    <form data-copilot="review" className="modal-form" onSubmit={submit}>
      <div className="form-grid">
        <div className="span-two"><strong>{view.member.full_name} · {card.product_name}</strong>
          <p className="muted compact">有效收款 {formatMinor(summary.paymentTotalMinor, card.currency)}，与成交价相差 {formatMinor(gap, card.currency)}。</p>
        </div>
        <label className="span-two">原住宿订单<select data-copilot="draft" data-testid="membership-repair-stay" aria-busy={loading || reading} required value={selected?.order.id ?? ""} disabled={loading || reading || !candidates.length}
          onChange={event => { setOrderId(event.target.value); setError(undefined); }}>
          <option value="">{loading ? "正在载入已退房住宿" : candidates.length ? "请选择要转入的原住宿" : "暂无匹配住宿"}</option>
          {candidates.map(item => <option key={item.order.id} value={item.order.id}>{stayOrderOptionLabel(item)} · {formatMinor(gap, card.currency)}</option>)}
        </select></label>
        <div className="span-two" aria-live="polite">
          {!!loadError && <InlineError context="read" error={loadError} title="历史住宿未能完整载入" />}
          {!loading && !loadError && !candidates.length ? <p className="muted compact" data-copilot-blocker>当前未找到手机号、房型和金额匹配的已退房企微住宿。请核对原订单和主住人资料。</p> : null}
          {hasMore || loadError ? <button data-copilot="open" type="button" className="button button-secondary button-small" disabled={loading || reading} onClick={loadMore}>{loadError ? "重试载入住宿" : "载入更多历史住宿"}</button> : null}
          <InlineError context="read" error={error} title="暂时无法补办" />
        </div>
        <p className="span-two form-field-note">下一步仅核对，不改账。确认补办后，会员有效期将从住宿首晚起算，并扣除已住夜数。</p>
      </div>
      <div className="form-actions"><button type="button" className="button button-secondary" onClick={onClose}>取消</button>
        <button type="submit" data-copilot="review" className="button button-primary" disabled={!selected || disabled || loading || reading}>{reading ? "正在核对" : "下一步"}</button></div>
    </form>
  </Modal>;
}

export function MemberCorrectionDialog({ propertyId, view, availableCommands, stayOrders, stayOrdersLoading, draft, onClose, onSubmit, onRequestStayOrders, stayOrdersError, hasMoreStayOrders, onLoadMoreStayOrders, onRetryStayOrders }: {
  propertyId: string;
  view: MemberViewDto;
  availableCommands: MemberCorrectionCommandType[];
  stayOrders: MembershipReconversionStayCandidate[];
  stayOrdersLoading: boolean;
  draft?: CommandRequest;
  onClose: () => void;
  onSubmit: (request: CommandRequest) => void;
  onRequestStayOrders?: () => void;
  stayOrdersError?: unknown;
  hasMoreStayOrders?: boolean;
  onLoadMoreStayOrders?: () => void;
  onRetryStayOrders?: () => void;
}) {
  const draftCommand = availableCommands.includes(draft?.commandType as MemberCorrectionCommandType)
    ? draft?.commandType as MemberCorrectionCommandType
    : undefined;
  const [mode, setMode] = useState<MemberCorrectionCommandType>(() => draftCommand ?? availableCommands[0]!);
  const correctedProfileDraft = recordValue(draft?.input.correctedProfile);
  const paymentDraft = recordValue(draft?.input.payment);
  const replacementDraft = recordValue(draft?.input.replacementDirectPayment);
  const activeOrders = view.membershipOrders.filter(({ order }) => order.status === "ACTIVE");
  const eligibleStays = eligibleMembershipReconversionStays(stayOrders, view.member.phone, view.member.identity_card_number);
  const [fullName, setFullName] = useState(() => typeof correctedProfileDraft?.fullName === "string" ? correctedProfileDraft.fullName : view.member.full_name);
  const [nickname, setNickname] = useState(() => typeof correctedProfileDraft?.nickname === "string" ? correctedProfileDraft.nickname : view.member.nickname);
  const [identityCardNumber, setIdentityCardNumber] = useState(() => typeof correctedProfileDraft?.identityCardNumber === "string" ? correctedProfileDraft.identityCardNumber : view.member.identity_card_number ?? "");
  const [phone, setPhone] = useState(() => typeof correctedProfileDraft?.phone === "string" ? correctedProfileDraft.phone : view.member.phone);
  const [wechat, setWechat] = useState(() => typeof correctedProfileDraft?.wechat === "string" ? correctedProfileDraft.wechat : view.member.wechat);
  const [membershipOrderId, setMembershipOrderId] = useState(() => typeof draft?.input.membershipOrderId === "string" ? draft.input.membershipOrderId : activeOrders[0]?.order.id ?? "");
  const [membershipProductId, setMembershipProductId] = useState(() => typeof draft?.input.membershipProductId === "string" ? draft.input.membershipProductId : "");
  const [historicalProducts, setHistoricalProducts] = useState<MembershipProductDto[]>([]);
  const [historicalProductsError, setHistoricalProductsError] = useState<unknown>();
  useEffect(() => {
    if (mode !== "BACKFILL_HISTORICAL_MEMBERSHIP") return;
    let active = true;
    api.membershipVersions(propertyId).then(rows => { if (active) setHistoricalProducts(rows); })
      .catch(error => { if (active) setHistoricalProductsError(error); });
    return () => { active = false; };
  }, [mode, propertyId]);
  const [actualMembershipDate, setActualMembershipDate] = useState(() => typeof draft?.input.actualMembershipDate === "string" ? draft.input.actualMembershipDate : "");
  const [paymentAmountYuan, setPaymentAmountYuan] = useState(() => typeof paymentDraft?.amountMinor === "number" ? String(paymentDraft.amountMinor / 100) : "");
  const [paymentDate, setPaymentDate] = useState(() => typeof paymentDraft?.businessDate === "string" ? paymentDraft.businessDate : "");
  const [paymentReference, setPaymentReference] = useState(() => typeof paymentDraft?.transactionReference === "string" ? paymentDraft.transactionReference : "");
  const [paymentNote, setPaymentNote] = useState(() => typeof paymentDraft?.note === "string" ? paymentDraft.note : "");
  const [erroneousMembershipOrderId, setErroneousMembershipOrderId] = useState(() => typeof draft?.input.erroneousMembershipOrderId === "string" ? draft.input.erroneousMembershipOrderId : activeOrders[0]?.order.id ?? "");
  const [sourceStayOrderId, setSourceStayOrderId] = useState(() => typeof draft?.input.sourceStayOrderId === "string" ? draft.input.sourceStayOrderId : eligibleStays[0]?.order.id ?? "");
  const [hasReplacementPayment, setHasReplacementPayment] = useState(Boolean(replacementDraft));
  const [replacementPaymentDate, setReplacementPaymentDate] = useState(() => typeof replacementDraft?.businessDate === "string" ? replacementDraft.businessDate : "");
  const [replacementReference, setReplacementReference] = useState(() => typeof replacementDraft?.transactionReference === "string" ? replacementDraft.transactionReference : "");
  const [evidenceNote, setEvidenceNote] = useState(() => typeof draft?.input.evidenceNote === "string" ? draft.input.evidenceNote : "");
  const [validationError, setValidationError] = useState<string>();
  const selectedErroneousMembershipOrderId = currentOrFirstCandidateId(erroneousMembershipOrderId, activeOrders.map(({ order }) => order.id));
  const selectedSourceStayOrderId = sourceStayOrderId || eligibleStays[0]?.order.id || "";
  const sourceStayNotLoaded = Boolean(selectedSourceStayOrderId && !eligibleStays.some(({ order }) => order.id === selectedSourceStayOrderId));

  useEffect(() => {
    if (mode === "VOID_ERRONEOUS_MEMBERSHIP_AND_RECONVERT_STAY") onRequestStayOrders?.();
  }, [mode, onRequestStayOrders]);

  function correctionRequest(commandType: MemberCorrectionCommandType, title: string, description: string, input: Record<string, unknown>): CommandRequest {
    return {
      commandType,
      title,
      description,
      input,
      initialReason: { code: "DATA_ENTRY_CORRECTION", note: evidenceNote.trim() }
    };
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setValidationError(undefined);
    const evidence = evidenceNote.trim();
    if (!evidence) {
      setValidationError("请填写事实依据和修改原因");
      return;
    }
    if (mode === "CORRECT_MEMBER_PROFILE") {
      const expectedPriorProfile = {
        fullName: view.member.full_name,
        nickname: view.member.nickname,
        identityCardNumber: view.member.identity_card_number,
        phone: view.member.phone,
        wechat: view.member.wechat
      };
      const correctedProfile = {
        fullName: fullName.trim(),
        nickname: nickname.trim(),
        identityCardNumber: identityCardNumber.trim() ? identityCardNumber.trim().toUpperCase() : null,
        phone: phone.trim(),
        wechat: wechat.trim()
      };
      if (!correctedProfile.fullName || !correctedProfile.nickname || !correctedProfile.phone || !correctedProfile.wechat) {
        setValidationError("姓名、昵称、手机号和微信号均不能为空");
        return;
      }
      if (JSON.stringify(expectedPriorProfile) === JSON.stringify(correctedProfile)) {
        setValidationError("请至少修改一项会员资料");
        return;
      }
      onSubmit(correctionRequest(mode, "修改会员资料", "请核对本次修改内容。", {
        propertyId,
        memberId: view.member.id,
        expectedPriorProfile,
        correctedProfile,
        evidenceNote: evidence
      }));
      return;
    }
    if (!actualMembershipDate) {
      setValidationError("请填写会员开始日期");
      return;
    }
    if (mode === "CORRECT_MEMBERSHIP_EFFECTIVE_DATE") {
      if (!membershipOrderId) {
        setValidationError("当前会员没有可以修改生效日的有效会员订单");
        return;
      }
      onSubmit(correctionRequest(mode, "修改会员生效日", "请核对会员开始日期和系统重新计算的结果。", {
        propertyId,
        membershipOrderId,
        actualMembershipDate,
        evidenceNote: evidence
      }));
      return;
    }
    if (mode === "BACKFILL_HISTORICAL_MEMBERSHIP") {
      const amountMinor = yuanInputToMinor(paymentAmountYuan);
      if (!membershipProductId || !amountMinor || !paymentDate || !paymentReference.trim()) {
        setValidationError("请完整填写会员产品、会员开始日期、实际收款金额、企业微信收款日期和交易单号");
        return;
      }
      onSubmit(correctionRequest(mode, "补录历史办卡", "请核对实际办卡和企业微信收款记录。", {
        propertyId,
        memberId: view.member.id,
        membershipProductId,
        actualMembershipDate,
        payment: {
          amountMinor,
          businessDate: paymentDate,
          transactionReference: paymentReference.trim(),
          ...(paymentNote.trim() ? { note: paymentNote.trim() } : {})
        },
        evidenceNote: evidence
      }));
      return;
    }
    if (!selectedErroneousMembershipOrderId || !selectedSourceStayOrderId || sourceStayNotLoaded) {
      setValidationError("必须选择错误会员订单和对应的已完成历史住宿");
      return;
    }
    if (hasReplacementPayment && (!replacementPaymentDate || !replacementReference.trim())) {
      setValidationError("存在真实差额收款时，请填写企业微信收款日期和交易单号");
      return;
    }
    onSubmit(correctionRequest(mode, "撤销错误办卡并重新升级", "请核对撤销、收款和重新升级结果。", {
      propertyId,
      erroneousMembershipOrderId: selectedErroneousMembershipOrderId,
      sourceStayOrderId: selectedSourceStayOrderId,
      actualMembershipDate,
      ...(hasReplacementPayment ? { replacementDirectPayment: { businessDate: replacementPaymentDate, transactionReference: replacementReference.trim() } } : {}),
      evidenceNote: evidence
    }));
  }

  return <Modal title="修改会员记录" onClose={onClose} footer={null}>
    <form data-copilot="review" className="modal-form" onSubmit={submit}>
      <div className="form-grid">
        <label className="span-two">修改类型<select data-copilot="draft" value={mode} onChange={(event) => { setMode(event.target.value as MemberCorrectionCommandType); setValidationError(undefined); }} data-testid="member-correction-mode">
          {availableCommands.map((commandType) => <option key={commandType} value={commandType}>{memberCorrectionLabels[commandType]}</option>)}
        </select></label>

        {mode === "CORRECT_MEMBER_PROFILE" ? <>
          <label>姓名<input data-copilot="draft" value={fullName} onChange={(event) => setFullName(event.target.value)} required maxLength={200} data-testid="correct-member-full-name" /></label>
          <label>昵称<input data-copilot="draft" value={nickname} onChange={(event) => setNickname(event.target.value)} required maxLength={200} data-testid="correct-member-nickname" /></label>
          <label>身份证号（选填）<input value={identityCardNumber} onChange={(event) => setIdentityCardNumber(event.target.value)} maxLength={200} data-testid="correct-member-identity" /></label>
          <label>手机号<input data-copilot="draft" value={phone} onChange={(event) => setPhone(event.target.value)} required maxLength={200} inputMode="tel" data-testid="correct-member-phone" /></label>
          <label className="span-two">微信号<input data-copilot="draft" value={wechat} onChange={(event) => setWechat(event.target.value)} required maxLength={200} data-testid="correct-member-wechat" /></label>
        </> : null}

        {mode === "CORRECT_MEMBERSHIP_EFFECTIVE_DATE" ? <>
          <label className="span-two">会员订单<select data-copilot="draft" value={membershipOrderId} onChange={(event) => setMembershipOrderId(event.target.value)} required data-testid="effective-date-membership-order">
            {!activeOrders.length ? <option value="">没有有效会员订单</option> : activeOrders.map((summary) => <option key={summary.order.id} value={summary.order.id}>{membershipOrderOptionLabel(summary)}</option>)}
          </select></label>
          <label className="span-two"><span className="form-label-with-hint">会员开始日期<InfoHint label="会员开始日期说明" text={membershipStartDateHelp} /></span><input data-copilot="draft" type="date" max={view.balanceAsOfDate} value={actualMembershipDate} onChange={(event) => setActualMembershipDate(event.target.value)} required data-testid="actual-membership-date" /></label>
          <div className="membership-product-summary span-two" aria-label="系统保持一致的会员事实"><div><span>合同截止日</span><strong>系统计算</strong></div><div><span>权益有效期</span><strong>系统计算</strong></div><div><span>资金与产品</span><strong>保持不变</strong></div><div><span>已用与剩余权益</span><strong>保持不变</strong></div></div>
        </> : null}

        {mode === "BACKFILL_HISTORICAL_MEMBERSHIP" ? <><InlineError error={historicalProductsError} />
          <label className="span-two">会员产品<select data-copilot="draft" value={membershipProductId} onChange={(event) => setMembershipProductId(event.target.value)} required data-testid="backfill-membership-product">
            <option value="">请选择与真实历史一致的产品版本</option>{historicalProducts.map((product) => <option key={product.id} value={product.id}>{product.name} · 版本{product.version} · {formatMinor(product.list_price_minor, product.currency)} · {entitlementLabel(product.entitlement_unit_kind, product.entitlement_units)} · {membershipPeriodLabel(product.validity_period)} · {productScopeLabel(product)}</option>)}
          </select></label>
          <label><span className="form-label-with-hint">会员开始日期<InfoHint label="会员开始日期说明" text={membershipStartDateHelp} /></span><input data-copilot="draft" type="date" max={view.balanceAsOfDate} value={actualMembershipDate} onChange={(event) => setActualMembershipDate(event.target.value)} required data-testid="actual-membership-date" /></label>
          <label>真实企微收款金额（人民币元）<input data-copilot="draft" type="number" min="0.01" step="0.01" inputMode="decimal" value={paymentAmountYuan} onChange={(event) => setPaymentAmountYuan(event.target.value)} required data-testid="historical-membership-payment-yuan" /></label>
          <label><span className="form-label-with-hint">企业微信收款日期<InfoHint label="企业微信收款日期说明" text={membershipPaymentDateHelp} /></span><input data-copilot="draft" type="date" max={view.balanceAsOfDate} value={paymentDate} onChange={(event) => setPaymentDate(event.target.value)} required data-testid="historical-membership-payment-date" /></label>
          <ExternalPaymentPicker propertyId={propertyId} value={paymentReference} amountMinor={yuanInputToMinor(paymentAmountYuan)} testId="historical-membership-payment-reference" onChange={(reference, item) => { setPaymentReference(reference); if (item?.amountMinor) { setPaymentAmountYuan(String(item.amountMinor / 100)); setPaymentDate(new Date(new Date(item.occurredAt).getTime() + 8 * 3600000).toISOString().slice(0, 10)); } }} />
          <label className="span-two">收款备注（可选）<textarea data-copilot="draft" rows={2} value={paymentNote} onChange={(event) => setPaymentNote(event.target.value)} maxLength={1000} /></label>
        </> : null}

        {mode === "VOID_ERRONEOUS_MEMBERSHIP_AND_RECONVERT_STAY" ? <>
          <div className="membership-payment-difference span-two" role="note"><strong>这不是退款</strong><small>这里只处理办卡记录错误且权益从未使用的情况。确实需要把钱退给会员时，不能使用本操作。</small></div>
          <label className="span-two">错误会员订单<select data-copilot="draft" value={selectedErroneousMembershipOrderId} onChange={(event) => setErroneousMembershipOrderId(event.target.value)} required data-testid="erroneous-membership-order">
            {!activeOrders.length ? <option value="">没有可选择的有效会员订单</option> : activeOrders.map((summary) => <option key={summary.order.id} value={summary.order.id}>{membershipOrderOptionLabel(summary)}</option>)}
          </select></label>
          <label className="span-two">对应历史住宿<select data-copilot="draft" value={selectedSourceStayOrderId} onChange={(event) => setSourceStayOrderId(event.target.value)} required disabled={stayOrdersLoading} aria-busy={stayOrdersLoading} aria-invalid={sourceStayNotLoaded || undefined} data-testid="membership-reconversion-source-stay">
            {sourceStayNotLoaded ? <option value={selectedSourceStayOrderId}>原选住宿尚未载入，请载入更多或重新选择</option> : null}
            {!eligibleStays.length && stayOrdersLoading ? <option value="">正在载入已完成住宿</option> : !eligibleStays.length ? <option value="">{stayOrdersError ? "住宿尚未载入，请重试" : "没有身份一致的已完成企微住宿"}</option> : eligibleStays.map((candidate) => <option key={candidate.order.id} value={candidate.order.id}>{stayOrderOptionLabel(candidate)}</option>)}
          </select></label>
          <div className="span-two" aria-live="polite">
            {stayOrdersError ? <><InlineError context="read" error={stayOrdersError} title="历史住宿未能完整载入" /><button data-copilot="open" type="button" className="button button-secondary" disabled={stayOrdersLoading} onClick={onRetryStayOrders}>重试载入住宿</button></> : null}
            {hasMoreStayOrders && !stayOrdersError ? <button data-copilot="open" type="button" className="button button-secondary" disabled={stayOrdersLoading} onClick={onLoadMoreStayOrders}>{stayOrdersLoading ? "正在载入" : "载入更多历史住宿"}</button> : null}
            {eligibleStays.length ? <p className="muted compact">已载入 {eligibleStays.length} 条身份一致的住宿；最终可用性将在核对时重新检查。</p> : null}
          </div>
          <label className="span-two"><span className="form-label-with-hint">会员开始日期<InfoHint label="会员开始日期说明" text={membershipStartDateHelp} /></span><input data-copilot="draft" type="date" max={view.balanceAsOfDate} value={actualMembershipDate} onChange={(event) => setActualMembershipDate(event.target.value)} required data-testid="actual-membership-date" /></label>
          <label className="span-two check-row"><input data-copilot="draft" type="checkbox" checked={hasReplacementPayment} onChange={(event) => setHasReplacementPayment(event.target.checked)} data-testid="has-replacement-direct-payment" /><span>存在一笔真实企微差额收款</span></label>
          {hasReplacementPayment ? <>
            <label><span className="form-label-with-hint">企业微信收款日期<InfoHint label="企业微信收款日期说明" text={membershipPaymentDateHelp} /></span><input data-copilot="draft" type="date" max={view.balanceAsOfDate} value={replacementPaymentDate} onChange={(event) => setReplacementPaymentDate(event.target.value)} required data-testid="replacement-payment-date" /></label>
            <ExternalPaymentPicker propertyId={propertyId} value={replacementReference} testId="replacement-payment-reference" onChange={(reference, item) => { setReplacementReference(reference); if (item) setReplacementPaymentDate(new Date(new Date(item.occurredAt).getTime() + 8 * 3600000).toISOString().slice(0, 10)); }} />
          </> : null}
        </> : null}

        <label className="span-two">事实依据和修改原因<textarea data-copilot="draft" rows={4} value={evidenceNote} onChange={(event) => { setEvidenceNote(event.target.value); setValidationError(undefined); }} required maxLength={1000} data-testid="member-correction-evidence" /></label>
      </div>
      {validationError ? <InlineError error={new Error(validationError)} /> : null}
      <div className="form-actions"><button type="button" className="button button-secondary" onClick={onClose}>取消</button><button type="submit" data-copilot="review" className="button button-primary"><CalendarClock aria-hidden="true" size={17} />生成只读核对</button></div>
    </form>
  </Modal>;
}

export function ledgerEntryLabel(
  entryType: MemberViewDto["ledger"][number]["entry_type"],
  reason?: string
): string {
  if (entryType === "ADJUST") return "余额更正";
  if (entryType === "HOLD") return "预订冻结";
  if (entryType === "RELEASE") return "冻结释放";
  if (entryType === "CONSUME") return reason === "EXTEND_STAY_ENTITLEMENT_CONSUMED" ? "续住核销" : "入住核销";
  if (entryType === "CONVERSION_CONSUME") return "住宿转会员核销";
  if (entryType === "RESTORE") return "权益恢复";
  if (entryType === "EXPIRE") return "权益到期";
  if (entryType === "VOID") return "错误权益作废";
  return entryType;
}

export function ledgerEntryDisplayQuantity(
  entryType: MemberViewDto["ledger"][number]["entry_type"],
  quantityDelta: number
): { label: string; quantity: number; prefix: string; tone: string } {
  if (entryType === "CONSUME" || entryType === "CONVERSION_CONSUME") return { label: "本次核销", quantity: Math.abs(quantityDelta) || 1, prefix: "", tone: "is-negative" };
  if (entryType === "VOID") return { label: "本次作废", quantity: Math.abs(quantityDelta), prefix: "", tone: "is-negative" };
  return {
    label: "余额",
    quantity: quantityDelta,
    prefix: quantityDelta > 0 ? "+" : "",
    tone: quantityDelta > 0 ? "is-positive" : quantityDelta < 0 ? "is-negative" : ""
  };
}

function membershipPaymentFactLabel(fact: MembershipPaymentFactDto): string {
  if (fact.fact_type === "REFUND") return "已匹配企微退款";
  if (fact.fact_type === "REVERSAL") return "冲销原收款";
  if (fact.corrects_fact_id) return "更正后收款";
  if (fact.source_type === "STAY_COLLECTION_TRANSFER") return "住宿收款转入";
  return "企微收款";
}

function CorrectEntitlementBalanceDialog({ propertyId, lot, currentBalance, draft, onClose, onSubmit }: {
  propertyId: string;
  lot: MemberViewDto["lots"][number];
  currentBalance: number;
  draft?: CommandRequest;
  onClose: () => void;
  onSubmit: (request: CommandRequest) => void;
}) {
  const [targetBalance, setTargetBalance] = useState(() => typeof draft?.input.targetAvailableBalance === "number" ? String(draft.input.targetAvailableBalance) : String(currentBalance));
  const [reason, setReason] = useState(() => typeof draft?.input.adjustmentReason === "string" ? draft.input.adjustmentReason : "");
  const [validationError, setValidationError] = useState<string>();
  const unit = lot.unit_kind === "ROOM_NIGHT" ? "间夜" : "床夜";

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const target = parseEntitlementBalance(targetBalance);
    if (target === undefined) {
      setValidationError(`更正后剩余${unit}数必须是非负整数`);
      return;
    }
    if (target === currentBalance) {
      setValidationError("更正后余额必须与当前余额不同");
      return;
    }
    if (!reason.trim()) {
      setValidationError("必须填写余额更正原因");
      return;
    }
    onSubmit({
      commandType: "CORRECT_MEMBER_ENTITLEMENT_BALANCE",
      title: "更正会员余额",
      description: `确认后系统将从当前 ${currentBalance} ${unit}更正为 ${target} ${unit}，并保留原账本历史。`,
      input: {
        propertyId,
        entitlementLotId: lot.id,
        expectedAvailableBalance: currentBalance,
        targetAvailableBalance: target,
        adjustmentReason: reason.trim()
      }
    });
  }

  return <Modal title="更正会员余额" onClose={onClose} footer={null}>
    <form data-copilot="review" className="modal-form" onSubmit={submit}>
      <div className="form-grid">
        <label>当前可用余额<input value={`${currentBalance} ${unit}`} disabled /></label>
        <label>{`更正后剩余${unit}数`}<input data-copilot="draft" type="number" min="0" step="1" inputMode="numeric" value={targetBalance} onChange={(event) => { setTargetBalance(event.target.value); setValidationError(undefined); }} required data-testid="target-entitlement-balance" /></label>
        <label className="span-two">更正原因<textarea data-copilot="draft" rows={3} value={reason} onChange={(event) => { setReason(event.target.value); setValidationError(undefined); }} required maxLength={1000} data-testid="entitlement-adjustment-reason" /></label>
      </div>
      {validationError ? <InlineError error={new Error(validationError)} /> : null}
      <div className="form-actions"><button type="button" className="button button-secondary" onClick={onClose}>取消</button><button type="submit" data-copilot="review" className="button button-primary">核对余额更正</button></div>
    </form>
  </Modal>;
}

function MemberEntitlementsPanel({ view, disabled, targetContractId, canCorrect, onCorrect }: {
  view: MemberViewDto;
  disabled: boolean;
  targetContractId?: string;
  canCorrect: boolean;
  onCorrect: (lot: MemberViewDto["lots"][number], currentBalance: number) => void;
}) {
  const targetArticleRef = useRef<HTMLElement>(null);
  const balanceByLot = new Map(view.lotBalances.map((balance) => [balance.lotId, balance.availableUnits]));
  const orderByLot = new Map(view.membershipOrders.flatMap((summary) => summary.order.entitlement_lot_id ? [[summary.order.entitlement_lot_id, summary.order] as const] : []));
  const formalLotIds = formalEntitlementLotIds(view.membershipOrders);
  const formalLots = view.lots.filter((lot) => formalLotIds.has(lot.id));
  const formalLedger = view.ledger.filter((entry) => formalLotIds.has(entry.lot_id));
  const ledgerItems = memberLedgerDisplayItems(formalLedger);
  const contractById = new Map(view.contracts.map((contract) => [contract.id, contract]));
  const lotById = new Map(formalLots.map((lot) => [lot.id, lot]));
  const formalBalance = formalLots.reduce((total, lot) => {
    total[lot.unit_kind] += balanceByLot.get(lot.id) ?? 0;
    return total;
  }, { ROOM_NIGHT: 0, BED_NIGHT: 0 });
  useEffect(() => {
    if (!targetContractId || !targetArticleRef.current) return;
    targetArticleRef.current.focus({ preventScroll: true });
    targetArticleRef.current.scrollIntoView({ block: "center", inline: "nearest" });
  }, [targetContractId]);
  return <section className="member-entitlements-panel" aria-labelledby="member-entitlements-heading">
    <div className="section-title-row">
      <div><span className="section-kicker">会员权益</span><h2 id="member-entitlements-heading">可住宿余额</h2></div>
      <span>截至 {formatDate(view.balanceAsOfDate)}</span>
    </div>
    <div className="member-balance-summary" data-testid="member-balance-summary">
      <div><span>间夜余额</span><strong>{formalBalance.ROOM_NIGHT} 间夜</strong></div>
      <div><span>床夜余额</span><strong>{formalBalance.BED_NIGHT} 床夜</strong></div>
    </div>
    {!formalLots.length ? <EmptyState title="尚无可住宿权益" detail="会员订单生效后，系统会在这里显示对应的间夜或床夜。" /> : <div className="member-entitlement-lots">
      {formalLots.map((lot) => {
        const order = orderByLot.get(lot.id)!;
        const contract = contractById.get(lot.contract_id);
        const available = balanceByLot.get(lot.id) ?? 0;
        const unit = lot.unit_kind === "ROOM_NIGHT" ? "间夜" : "床夜";
        const active = isEntitlementLotActive(contract, lot.expires_on, view.balanceAsOfDate, lot.status);
        const voided = lot.status === "VOIDED" || contract?.status === "VOIDED" || order.status === "VOIDED";
        const targeted = lot.contract_id === targetContractId;
        return <article key={lot.id} className="member-entitlement-lot" data-copilot-group={`${order.product_name} · ${lot.expires_on}`} data-testid={targeted ? "member-entitlement-target" : "member-entitlement-lot"} {...(targeted ? { ref: targetArticleRef, tabIndex: -1, "aria-current": "true" as const } : {})}>
          <div className="member-entitlement-heading"><div>{targeted ? <span className="section-kicker">当前住宿使用</span> : null}<h3>{order.product_name}</h3><p>{voided ? "已作废" : order.status === "EXHAUSTED" ? "权益已用完" : active ? "有效" : "已失效"}</p></div><strong>{available} {unit}</strong></div>
          <dl>
            <div><dt>会员类型</dt><dd>{order.product_name}</dd></div>
            <div><dt>有效期</dt><dd>{contract ? `${formatDate(contract.valid_from)} 至 ${formatDate(contract.valid_until)}` : `至 ${formatDate(lot.expires_on)}`}</dd></div>
            <div><dt>初始发放</dt><dd>{lot.total_units} {unit}</dd></div>
            <div><dt>当前可用</dt><dd><strong>{available} {unit}</strong></dd></div>
          </dl>
          {active && canCorrect ? <button data-copilot="open" type="button" className="button button-secondary button-small" disabled={disabled} onClick={() => onCorrect(lot, available)} data-testid="correct-entitlement-balance"><PencilLine aria-hidden="true" size={15} />更正余额</button> : null}
        </article>;
      })}
    </div>}
    <section className="member-ledger-history" aria-labelledby="member-ledger-heading" data-testid="member-ledger-history">
      <div className="membership-subheading"><h3 id="member-ledger-heading">权益变动历史</h3><span>{ledgerItems.length} 条</span></div>
      {!ledgerItems.length ? <p className="membership-empty-line">尚无冻结、释放、核销或更正记录</p> : <ol>
        {ledgerItems.map((item) => {
          if (item.kind === "conversion") {
            const lot = lotById.get(item.entry.lot_id);
            const order = orderByLot.get(item.entry.lot_id)!;
            const unit = lot?.unit_kind === "BED_NIGHT" ? "床夜" : "间夜";
            const orderHref = ledgerOrderHref(item.entry);
            return <li key={item.key} data-copilot-group={`${order.product_name} · ${item.serviceStart} 至 ${item.serviceEnd}`} data-testid="member-ledger-entry-conversion-consume">
              <div><strong>住宿升级会员</strong><span className="is-negative" data-testid="member-ledger-quantity">本次核销 {item.quantity} {unit}</span></div>
              <small>{order.product_name} · 住宿期间 {formatDate(item.serviceStart)} 至 {formatDate(item.serviceEnd)}</small>
              {orderHref ? <Link className="room-status-text-button" to={orderHref}>查看住宿订单</Link> : null}
            </li>;
          }
          const entry = item.entry;
          const lot = lotById.get(entry.lot_id);
          const order = orderByLot.get(entry.lot_id)!;
          const unit = lot?.unit_kind === "BED_NIGHT" ? "床夜" : "间夜";
          const displayQuantity = ledgerEntryDisplayQuantity(entry.entry_type, entry.quantity_delta);
          const orderHref = ledgerOrderHref(entry);
          return <li key={entry.fact_id} data-copilot-group={`${order.product_name} · ${entry.service_date ?? formatDate(entry.created_at)}`} data-testid={`member-ledger-entry-${entry.entry_type.toLowerCase()}`}>
            <div><strong>{ledgerEntryLabel(entry.entry_type, entry.reason)}</strong><span className={displayQuantity.tone} data-testid="member-ledger-quantity">{displayQuantity.label} {displayQuantity.prefix}{displayQuantity.quantity} {unit}</span></div>
            <small>{order.product_name} · {entry.service_date ? `住宿日期 ${formatDate(entry.service_date)}` : formatDate(entry.created_at)}</small>
            {entry.entry_type === "ADJUST" ? <p>{entry.reason}</p> : null}
            {orderHref ? <Link className="room-status-text-button" to={orderHref}>查看住宿订单</Link> : null}
          </li>;
        })}
      </ol>}
    </section>
  </section>;
}

export function MembershipOrdersPanel({ view, disabled, targetMembershipOrderId, canCreate, canRecordPayment, canCorrectPayment, canActivate, canCancel = false, onCreate, onPayment, onMatchRefund, onCorrect, onActivate, onCancel, onRepair }: {
  view: MemberViewDto;
  disabled: boolean;
  targetMembershipOrderId?: string;
  canCreate: boolean;
  canRecordPayment: boolean;
  canCorrectPayment: boolean;
  canActivate: boolean;
  canCancel?: boolean;
  onCancel?: (summary: MembershipOrderSummaryDto) => void;
  onCreate: () => void;
  onPayment: (summary: MembershipOrderSummaryDto) => void;
  onMatchRefund?: (summary: MembershipOrderSummaryDto, refund: MembershipRefundCandidate) => void;
  onRepair?: (summary: MembershipOrderSummaryDto) => void;
  onCorrect: (summary: MembershipOrderSummaryDto, fact: MembershipPaymentFactDto) => void;
  onActivate: (summary: MembershipOrderSummaryDto) => void;
}) {
  const targetOrderRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!targetMembershipOrderId || !targetOrderRef.current) return;
    targetOrderRef.current.focus({ preventScroll: true });
    targetOrderRef.current.scrollIntoView({ block: "center", inline: "nearest" });
  }, [targetMembershipOrderId]);
  return <section className="membership-orders-panel" aria-labelledby="membership-orders-heading">
      <div className="section-title-row">
      <div><span className="section-kicker">会员购买</span><h2 id="membership-orders-heading">会员订单</h2></div>
      {canCreate ? <button data-copilot="open" type="button" className="button button-primary" onClick={onCreate} disabled={disabled || view.membershipProducts.length === 0} data-testid="create-membership-order"><CreditCard aria-hidden="true" size={17} />办理会员</button> : null}
    </div>
    {!view.membershipOrders.length ? <EmptyState title="尚无会员订单" detail="办理会员后，可登记多笔企微收款并由工作人员明确生效。" /> : <div className="membership-order-list">
      {view.membershipOrders.map((summary) => {
        const { order, paymentFacts } = summary;
        const cancelled = order.status === "VOIDED" && Boolean(summary.cancellation);
        const cancellable = canCancel && Boolean(onCancel) && order.status === "DRAFT" && paymentFacts.length === 0
          && !order.contract_id && !order.entitlement_lot_id && !order.activated_at && !order.activated_by_command_id && !order.valid_from && !order.valid_until;
        const canCollect = canRecordPayment && order.status !== "VOIDED" && summary.paymentDifferenceMinor < 0;
        const targeted = order.id === targetMembershipOrderId;
        const reversedIds = new Set(paymentFacts.filter((fact) => fact.reverses_fact_id).map((fact) => fact.reverses_fact_id));
        const refunds = paymentFacts.filter(fact => fact.fact_type === "REFUND");
        const refundedMinor = refunds.reduce((sum, fact) => sum + fact.amount_minor, 0);
        const activeCollections = paymentFacts.filter((fact) => fact.fact_type === "COLLECTION" && !reversedIds.has(fact.fact_id));
        return <article className="membership-order-item" key={order.id} data-copilot-group={`${order.product_name} · ${order.valid_from ?? "待生效"}`} data-testid={targeted ? "membership-order-target" : "membership-order-item"} data-membership-order-id={order.id} {...(targeted ? { ref: targetOrderRef, tabIndex: -1, "aria-current": "true" as const } : {})}>
          <div className="membership-order-heading">
            <div>{targeted ? <span className="section-kicker">当前住宿升级</span> : null}<h3>{order.product_name}</h3><p>{entitlementLabel(order.entitlement_unit_kind, order.entitlement_units)} · {order.allowed_inventory_kind === "ROOM" ? "按房使用" : "按床使用"}</p></div>
            <span className={`membership-status membership-status-${order.status.toLowerCase()}`}>{order.status === "EXHAUSTED" ? "权益已用完" : order.status === "ACTIVE" ? "已生效" : order.status === "VOIDED" ? cancelled ? "已取消" : "已作废" : "待生效"}</span>
          </div>
          <dl className={refundedMinor ? "membership-order-pricing has-refund" : "membership-order-pricing"}>
            <div><dt>标价</dt><dd>{formatMinor(order.listed_price_minor, order.currency)}</dd></div>
            <div><dt>成交价</dt><dd><strong>{formatMinor(order.agreed_price_minor, order.currency)}</strong></dd></div>
            <div><dt>调价差额</dt><dd>{formatMinor(order.price_adjustment_minor, order.currency)}</dd></div>
            {refundedMinor > 0 && <>
              <div><dt>原收款合计</dt><dd>{formatMinor(summary.paymentTotalMinor + refundedMinor, order.currency)}</dd></div>
              <div><dt>已匹配退款</dt><dd>{formatMinor(refundedMinor, order.currency)}</dd></div>
            </>}
            <div><dt>{refundedMinor ? "净收款" : "有效收款"}</dt><dd><strong>{formatMinor(summary.paymentTotalMinor, order.currency)}</strong></dd></div>
          </dl>
          {order.price_adjustment_reason ? <p className="membership-adjustment-reason"><span>调价原因</span>{order.price_adjustment_reason}</p> : null}
          {!cancelled ? <div className={`membership-payment-difference ${summary.paymentDifferenceMinor === 0 ? "is-balanced" : ""}`} data-testid="membership-payment-difference">
            {refundedMinor ? "净收款" : "收款"}{summary.paymentDifferenceMinor === 0
              ? "合计与成交价一致"
              : `比成交价${summary.paymentDifferenceMinor < 0 ? "少" : "多"} ${formatMinor(Math.abs(summary.paymentDifferenceMinor), order.currency)}`}
            <small>仅提示差额，不代表自动到账、结清或改价。</small>
            {onRepair && isUnusedMembershipWithGap(view, summary) ? <div className="membership-order-actions">
              <button data-copilot="open" type="button" className="button button-secondary button-small" disabled={disabled} onClick={() => onRepair(summary)} data-testid="open-membership-repair"><BadgeCheck aria-hidden="true" size={16} />补办会员升级</button>
            </div> : null}
          </div> : null}
          {cancelled && summary.cancellation ? <div className="membership-cancellation-summary" data-testid="membership-cancellation-summary"><p><strong>取消原因：</strong>{summary.cancellation.reason}</p><p className="muted">{summary.cancellation.actor_display_name} · {formatDateTime(summary.cancellation.created_at)}</p></div> : null}
          {order.status === "ACTIVE" || order.status === "EXHAUSTED" ? <div className="membership-activation-summary" data-testid="membership-activation-summary"><BadgeCheck aria-hidden="true" size={18} /><div><strong>{formatDate(order.valid_from ?? undefined)} 至 {formatDate(order.valid_until ?? undefined)}</strong><span>已发放 {entitlementLabel(order.entitlement_unit_kind, order.entitlement_units)}</span></div></div> : null}
          <section className="membership-payments" aria-label={`${order.product_name}收款记录`}>
            <div className="membership-subheading"><h4>{refundedMinor ? "收退款记录" : "收款记录"}</h4><span>{activeCollections.length} 笔有效收款{refunds.length ? ` · ${refunds.length} 笔退款` : ""}</span></div>
            {!paymentFacts.length ? <p className="membership-empty-line">尚无收款记录</p> : <ol>
              {paymentFacts.map((fact) => {
                const reversed = fact.fact_type === "COLLECTION" && reversedIds.has(fact.fact_id);
                return <li key={fact.fact_id} data-copilot-group={`${order.product_name} · ${membershipPaymentFactLabel(fact)} · ${formatMinor(fact.net_effect_minor, fact.currency)}`} className={fact.fact_type === "REVERSAL" || reversed ? "is-reversed" : ""}>
                  <div>
                    <strong>{membershipPaymentFactLabel(fact)}</strong>
                    <span>{formatMinor(fact.net_effect_minor, fact.currency)}</span>
                    {fact.transaction_reference ? <code>{fact.transaction_reference}</code> : null}
                    {fact.source_type === "STAY_COLLECTION_TRANSFER" && fact.source_order_id ? <Link className="inline-link" to={`/orders/${encodeURIComponent(fact.source_order_id)}`}>查看住宿订单</Link> : null}
                    {fact.fact_type === "REFUND" ? <>
                      <code>退款单号 {fact.refund_reference}</code>
                      <small>原收款 {paymentFacts.find(item => item.fact_id === fact.refund_of_fact_id)?.transaction_reference}</small>
                    </> : null}
                    <small>{fact.fact_type === "REFUND" ? "匹配日期" : "收款日期"} {formatDate(fact.business_date)} · 系统记录 {formatDateTime(fact.created_at)}</small>
                    {canRecordPayment && onMatchRefund && !reversed && order.status !== "VOIDED" && fact.fact_type === "COLLECTION"
                      && fact.source_type === "DIRECT_WECOM" && summary.refundCandidates
                        ?.filter(candidate => candidate.originalPaymentFactId === fact.fact_id)
                        .map(candidate => <div key={candidate.externalPaymentBillId} data-copilot-group={`${order.product_name} · ${formatDateTime(candidate.occurredAt)}`} className="membership-refund-candidate">
                          <small>企微已退款 · {formatDateTime(candidate.occurredAt)}</small>
                          <code>{candidate.refundReference}</code>
                          <button data-copilot="open" type="button" className="button button-secondary button-small" disabled={disabled}
                            onClick={() => onMatchRefund(summary, candidate)}>匹配退款 {formatMinor(candidate.amountMinor, order.currency)}</button>
                        </div>)}
                    {reversed ? <small>已由后续更正冲销</small> : fact.note ? <small>{fact.note}</small> : null}
                  </div>
                  {order.status === "DRAFT" && fact.fact_type === "COLLECTION" && !reversed && !refunds.some(refund => refund.refund_of_fact_id === fact.fact_id) && canCorrectPayment ? <button data-copilot="open" type="button" className="button button-secondary button-small" onClick={() => onCorrect(summary, fact)} disabled={disabled}><PencilLine aria-hidden="true" size={15} />更正</button> : null}
                </li>;
              })}
            </ol>}
          </section>
          {canCollect || cancellable || (order.status === "DRAFT" && canActivate) ? <div className="membership-order-actions">
            {canCollect ? <button data-copilot="open" type="button" className="button button-secondary" onClick={() => onPayment(summary)} disabled={disabled} data-testid="record-membership-payment"><CircleDollarSign aria-hidden="true" size={17} />收款</button> : null}
            {order.status === "DRAFT" && canActivate ? <button data-copilot="open" type="button" className="button button-primary" onClick={() => onActivate(summary)} disabled={disabled} data-testid="activate-membership-order"><BadgeCheck aria-hidden="true" size={17} />生效会员订单</button> : null}
            {cancellable ? <button data-copilot="open" type="button" className="button button-secondary" onClick={() => onCancel?.(summary)} disabled={disabled} data-testid="cancel-membership-order">取消订单</button> : null}
          </div> : null}
        </article>;
      })}
    </div>}
  </section>;
}

export function MembersPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const { principal, propertyId, meta, refreshMeta } = useWorkspace();
  const initialDeepLink = useRef(parseMemberDeepLink(location.search));
  const initialStayUpgradeCreation = useRef(stayUpgradeMemberCreationState(parseStayUpgradeMemberCreationIntent(location.search)));
  const memberParams = new URLSearchParams(location.search);
  const pageBeforeId = memberParams.get("before") ?? "";
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const previousPages: string[] = Array.isArray(location.state?.memberPreviousPages) ? location.state.memberPreviousPages : [];
  function changeMemberUrl(changes: Record<string, string | undefined>, pages = previousPages) {
    const params = new URLSearchParams(location.search);
    for (const [key, value] of Object.entries(changes)) { if (value) params.set(key, value); else params.delete(key); }
    params.set("propertyId", propertyId);
    navigate(`/members?${params}`, { state: { memberPreviousPages: pages } });
  }
  const commandRecovery = usePersistentCommandRecovery({ subjectId: principal.subjectId, scopeId: `property:${propertyId}` });
  const recoveryPendingAllowed = commandRecoveryAvailable(principal, propertyId, commandRecovery.pending?.commandType);
  const commandsBlocked = commandRecovery.blocked && recoveryPendingAllowed;
  const canCreateMember = principalCan(principal, propertyId, "CREATE_MEMBER");
  const canCreateMembershipOrder = principalCan(principal, propertyId, "CREATE_MEMBERSHIP_ORDER");
  const canRecordMembershipPayment = principalCan(principal, propertyId, "RECORD_MEMBERSHIP_PAYMENT");
  const canRepair = mayRepairMembership(principal, propertyId, meta.membershipRepairAdminProperties);
  const canCorrectMembershipPayment = principalCan(principal, propertyId, "CORRECT_MEMBERSHIP_PAYMENT");
  const canCancelMembershipOrder = principalCan(principal, propertyId, "CANCEL_MEMBERSHIP_ORDER");
  const canActivateMembershipOrder = principalCan(principal, propertyId, "ACTIVATE_MEMBERSHIP_ORDER");
  const canCorrectEntitlementBalance = principalCan(principal, propertyId, "CORRECT_MEMBER_ENTITLEMENT_BALANCE");
  const availableMemberCorrections = availableMemberCorrectionCommandTypes((commandType) => principalCan(principal, propertyId, commandType));
  const canCorrectMemberRecords = availableMemberCorrections.length > 0;
  const [searchInput, setSearchInput] = useState(memberParams.get("q") ?? "");
  const searchQuery = memberParams.get("q") ?? "";
  function setSearchQuery(value: string) { changeMemberUrl({ q: value, before: undefined, memberId: undefined }, []); }
  useEffect(() => { setSearchInput(searchQuery); }, [searchQuery]);
  const [members, setMembers] = useState<MemberSummaryDto[]>([]);
  const [selectedMemberId, setSelectedMemberId] = useState(memberParams.get("memberId") ?? "");
  useEffect(() => { setSelectedMemberId(new URLSearchParams(location.search).get("memberId") ?? ""); }, [location.search]);
  const memberPropertyRef = useRef(propertyId);
  const memberListReturnRef = useRef<{ id: string; scrollY: number } | undefined>(undefined);
  useEffect(() => {
    if (selectedMemberId || !memberListReturnRef.current || window.matchMedia("(min-width: 768px)").matches) return;
    const target = memberListReturnRef.current;
    const frame = requestAnimationFrame(() => {
      document.querySelector<HTMLButtonElement>(`[data-member-id="${CSS.escape(target.id)}"]`)?.focus({ preventScroll: true });
      window.scrollTo({ top: target.scrollY });
    });
    return () => cancelAnimationFrame(frame);
  }, [selectedMemberId]);
  const [targetContractId, setTargetContractId] = useState<string | undefined>(initialDeepLink.current.contractId);
  const [targetMembershipOrderId, setTargetMembershipOrderId] = useState<string | undefined>(initialDeepLink.current.membershipOrderId);
  const [memberState, setMemberState] = useState<{ propertyId: string; view: MemberViewDto }>();
  const member = memberState?.propertyId === propertyId ? memberState.view : undefined;
  function setMember(value: MemberViewDto | undefined) { setMemberState(value ? { propertyId, view: value } : undefined); }
  const [loadingList, setLoadingList] = useState(true);
  const [loadingMember, setLoadingMember] = useState(false);
  const [error, setError] = useState<unknown>();
  const [recoveryError, setRecoveryError] = useState<unknown>();
  const [refreshToken, setRefreshToken] = useState(0);
  const [creatingMember, setCreatingMember] = useState(stayUpgradeMemberCreationShouldOpen(initialStayUpgradeCreation.current, commandsBlocked));
  const [cancellingMembershipOrder, setCancellingMembershipOrder] = useState<MembershipOrderSummaryDto>();
  const [creatingMembershipOrder, setCreatingMembershipOrder] = useState(false);
  const [paymentOrder, setPaymentOrder] = useState<MembershipOrderSummaryDto>();
  const [repairCardId, setRepairCardId] = useState<string>();
  const repairCard = member?.membershipOrders.find(item => item.order.id === repairCardId);
  const [correctingPayment, setCorrectingPayment] = useState<{ summary: MembershipOrderSummaryDto; fact: MembershipPaymentFactDto }>();
  const [correctingEntitlement, setCorrectingEntitlement] = useState<{ lot: MemberViewDto["lots"][number]; currentBalance: number }>();
  const [correctingMemberRecords, setCorrectingMemberRecords] = useState(false);
  const [correctionStayOrders, setCorrectionStayOrders] = useState<MembershipReconversionStayCandidate[]>([]);
  const [loadingCorrectionStays, setLoadingCorrectionStays] = useState(false);
  const correctionStayOrdersRequested = useRef(false);
  const correctionStayRequest = useRef<AbortController | undefined>(undefined);
  const correctionStayCursor = useRef<string | undefined>(undefined);
  const [hasMoreCorrectionStays, setHasMoreCorrectionStays] = useState(false);
  const [correctionStayError, setCorrectionStayError] = useState<unknown>();
  const [command, setCommand] = useState<CommandRequest>();
  const [commandDraft, setCommandDraft] = useState<CommandRequest>();
  const [recoveryDialogOpen, setRecoveryDialogOpen] = useState(false);
  const [commandNotice, setCommandNotice] = useState<string>();

  useEffect(() => {
    setCreatingMember(stayUpgradeMemberCreationShouldOpen(initialStayUpgradeCreation.current, commandsBlocked));
    setCreatingMembershipOrder(false);
    setCancellingMembershipOrder(undefined);
    setPaymentOrder(undefined);
    setCorrectingPayment(undefined);
    setCorrectingEntitlement(undefined);
    setCorrectingMemberRecords(false);
    setCorrectionStayOrders([]);
    setLoadingCorrectionStays(false);
    setCommand(undefined);
    setCommandDraft(undefined);
    setRecoveryDialogOpen(false);
    setRecoveryError(undefined);
    setCommandNotice(undefined);
    if (memberPropertyRef.current !== propertyId) {
      memberPropertyRef.current = propertyId;
      setSelectedMemberId("");
      changeMemberUrl({ before: undefined, memberId: undefined }, []);
    }
    setTargetContractId(initialDeepLink.current.contractId);
    setTargetMembershipOrderId(initialDeepLink.current.membershipOrderId);
  }, [propertyId]);

  useEffect(() => {
    if (initialStayUpgradeCreation.current) {
      setCreatingMember(stayUpgradeMemberCreationShouldOpen(initialStayUpgradeCreation.current, commandsBlocked));
    }
  }, [commandsBlocked]);

  useEffect(() => {
    let current = true;
    setLoadingList(true);
    setError(undefined);
    setMembers([]);
    setMember(undefined);
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(new Error("会员列表读取超时，请重试")), 12_000);
    api.members(propertyId, searchQuery || undefined, { directory: true, ...(pageBeforeId ? { beforeId: pageBeforeId } : {}), signal: controller.signal })
      .then((response) => {
        if (current) {
          setMembers(response.members);
          setNextCursor(response.nextCursor);
        }
      })
      .catch((nextError) => {
        if (current) setError(controller.signal.aborted ? controller.signal.reason : nextError);
      })
      .finally(() => {
        window.clearTimeout(timeout);
        if (current) setLoadingList(false);
      });
    return () => { current = false; controller.abort(); window.clearTimeout(timeout); };
  }, [propertyId, searchQuery, pageBeforeId, refreshToken]);

  const currentMemberId = !memberParams.get("propertyId") || memberParams.get("propertyId") === propertyId ? selectedMemberId || (!loadingList && window.matchMedia("(min-width: 768px)").matches ? members[0]?.member.id ?? "" : "") : "";
  useEffect(() => {
    if (member?.member.id === currentMemberId && window.matchMedia("(max-width: 767px)").matches) document.getElementById("member-profile-heading")?.focus();
  }, [member?.member.id, currentMemberId]);
  const activeTargetContractId = member ? targetEntitlementContractId(member, targetContractId) : undefined;
  const activeTargetMembershipOrderId = member
    ? targetMembershipOrderDeepLinkId(member, targetMembershipOrderId)
    : undefined;

  useEffect(() => {
    if (!currentMemberId) {
      setMember(undefined);
      setLoadingMember(false);
      return;
    }
    let current = true;
    setMember(undefined);
    setLoadingMember(true);
    setError(undefined);
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(new Error("会员档案读取超时，请重试")), 12_000);
    api.member(currentMemberId, propertyId, controller.signal)
      .then((response) => current && setMember(response))
      .catch((nextError) => {
        if (current) {
          setMember(undefined);
          setError(nextError);
        }
      })
      .finally(() => { window.clearTimeout(timeout); if (current) setLoadingMember(false); });
    return () => { current = false; controller.abort(); window.clearTimeout(timeout); };
  }, [currentMemberId, propertyId, refreshToken]);

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // Keep the button focusable during the lookup, but ignore clicks and Enter.
    if (loadingList) return;
    setSelectedMemberId("");
    setTargetContractId(undefined);
    setTargetMembershipOrderId(undefined);
    setSearchQuery(normalizeMemberQuery(searchInput));
  }

  function selectMember(memberId: string) {
    memberListReturnRef.current = { id: memberId, scrollY: window.scrollY };
    setSelectedMemberId(memberId);
    setCorrectingMemberRecords(false);
    setCommandDraft(undefined);
    setTargetContractId(undefined);
    setTargetMembershipOrderId(undefined);
    changeMemberUrl({ memberId });
  }

  function refresh() {
    setRefreshToken((value) => value + 1);
    void refreshMeta();
  }

  const resetCorrectionStays = useCallback(() => {
    correctionStayRequest.current?.abort();
    correctionStayRequest.current = undefined;
    correctionStayCursor.current = undefined;
    correctionStayOrdersRequested.current = false;
    setCorrectionStayOrders([]);
    setLoadingCorrectionStays(false);
    setHasMoreCorrectionStays(false);
    setCorrectionStayError(undefined);
  }, []);

  useEffect(() => {
    resetCorrectionStays();
    setRepairCardId(undefined);
    return () => correctionStayRequest.current?.abort();
  }, [propertyId, currentMemberId, resetCorrectionStays]);

  function openMemberCorrections() {
    if (!canCorrectMemberRecords || commandsBlocked) return;
    resetCorrectionStays();
    setCorrectingMemberRecords(true);
  }

  const loadCorrectionStayPage = useCallback(() => {
    if (correctionStayRequest.current || !currentMemberId) return;
    const controller = new AbortController();
    correctionStayRequest.current = controller;
    const timeout = window.setTimeout(() => controller.abort(new Error("历史住宿读取超时，请重试")), 12_000);
    setLoadingCorrectionStays(true);
    setCorrectionStayError(undefined);
    const beforeId = correctionStayCursor.current;
    api.orders(propertyId, "CHECKED_OUT", {
      reconversionMemberId: currentMemberId, pageSize: 25,
      ...(beforeId ? { beforeId } : {}), signal: controller.signal
    }).then((response) => {
      if (controller.signal.aborted) return;
      if (!(response.nextCursor === null || typeof response.nextCursor === "string" && response.nextCursor.length > 0)) {
        throw new Error("历史住宿分页信息不完整，请重试");
      }
      const candidates = reconversionCandidatesFromRows(response.orders);
      setCorrectionStayOrders((prior) => {
        const existing = new Set(prior.map(({ order }) => order.id));
        return [...prior, ...candidates.filter(({ order }) => !existing.has(order.id))];
      });
      correctionStayCursor.current = response.nextCursor ?? undefined;
      setHasMoreCorrectionStays(Boolean(response.nextCursor));
    }).catch((nextError) => {
      if (correctionStayRequest.current === controller) setCorrectionStayError(controller.signal.aborted ? controller.signal.reason : nextError);
    }).finally(() => {
      window.clearTimeout(timeout);
      if (correctionStayRequest.current !== controller) return;
      correctionStayRequest.current = undefined;
      setLoadingCorrectionStays(false);
    });
  }, [propertyId, currentMemberId]);

  const requestCorrectionStayOrders = useCallback(() => {
    if (correctionStayOrdersRequested.current) return;
    correctionStayOrdersRequested.current = true;
    loadCorrectionStayPage();
  }, [loadCorrectionStayPage]);

  function startCommand(request: CommandRequest) {
    if (!principalCan(principal, propertyId, request.commandType as CommandCapability)) return;
    if (commandsBlocked) return;
    setRecoveryDialogOpen(false);
    setCommandDraft(undefined);
    setCommand(request);
  }

  function submitBusinessCommand(request: CommandRequest) {
    setRepairCardId(undefined);
    setCreatingMembershipOrder(false);
    setCancellingMembershipOrder(undefined);
    setPaymentOrder(undefined);
    setCorrectingPayment(undefined);
    setCorrectingEntitlement(undefined);
    setCorrectingMemberRecords(false);
    startCommand(request);
  }

  function applyCommittedReceipt(receipt: { result?: Record<string, unknown> }) {
    const nextMemberId = receipt.result && typeof receipt.result.memberId === "string" ? receipt.result.memberId : undefined;
    if (nextMemberId) setSelectedMemberId(nextMemberId);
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
      if (context?.receipt.businessCommitted) applyCommittedReceipt(context.receipt);
      if (await commandRecovery.clearResolved()) setRecoveryError(undefined);
      else setRecoveryError(new Error("无法清除已完成操作的本地恢复记录；为避免重复建档，写入继续暂停"));
    }
    setCommand(undefined);
    setRecoveryDialogOpen(false);
    if (refreshAfterClose) refresh();
  }

  function returnCommandToEdit(request: CommandRequest) {
    setCommandDraft(request);
    if (request.commandType === "CREATE_MEMBER") {
      setCreatingMember(true);
      return;
    }
    if (!member) return;
    if (request.commandType === "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP" && request.input.repairFromFirstNight === true
      && request.input.memberId === member.member.id && typeof request.input.existingMembershipOrderId === "string" && canRepair) {
      setRepairCardId(request.input.existingMembershipOrderId);
      requestCorrectionStayOrders();
      return;
    }
    if (memberCorrectionCommandTypes.includes(request.commandType as MemberCorrectionCommandType)) {
      setCorrectingMemberRecords(true);
      return;
    }
    if (request.commandType === "CREATE_MEMBERSHIP_ORDER") {
      setCreatingMembershipOrder(true);
      return;
    }
    const membershipOrderId = request.input.membershipOrderId;
    const summary = typeof membershipOrderId === "string"
      ? member.membershipOrders.find((candidate) => candidate.order.id === membershipOrderId)
      : undefined;
    if (!summary) return;
    if (request.commandType === "CANCEL_MEMBERSHIP_ORDER") {
      setCancellingMembershipOrder(summary);
    } else if (request.commandType === "RECORD_MEMBERSHIP_PAYMENT") {
      if (request.input.refund) {
        setCommandDraft(undefined);
        refresh();
        return;
      }
      setPaymentOrder(summary);
    } else if (request.commandType === "CORRECT_MEMBERSHIP_PAYMENT") {
      const originalFactId = request.input.originalPaymentFactId;
      const fact = typeof originalFactId === "string" ? summary.paymentFacts.find((candidate) => candidate.fact_id === originalFactId) : undefined;
      if (fact) setCorrectingPayment({ summary, fact });
    } else if (request.commandType === "CORRECT_MEMBER_ENTITLEMENT_BALANCE") {
      const lotId = request.input.entitlementLotId;
      const lot = typeof lotId === "string" ? member.lots.find((candidate) => candidate.id === lotId) : undefined;
      const currentBalance = request.input.expectedAvailableBalance;
      if (lot && typeof currentBalance === "number") setCorrectingEntitlement({ lot, currentBalance });
    }
  }

  return <div className={`members-page${currentMemberId ? " member-detail-visible" : ""}`}>
    <header className="page-heading page-heading-actions">
      <div><p className="eyebrow">会员管理</p><h1>会员档案</h1><p>查询和维护当前门店的会员资料</p></div>
      <div className="page-heading-buttons" role="group" aria-label="会员档案操作">
        {principal.credentialType === "SESSION" && principalCan(principal, propertyId, "CREATE_ORDER") && <Link className="button button-secondary" to="/members/bookings">服务号预订与交互</Link>}
        {canCreateMember ? <button data-copilot="open" className="button button-primary" type="button" onClick={() => setCreatingMember(true)} disabled={commandsBlocked} data-testid="create-member"><UserPlus aria-hidden="true" size={17} />新建会员</button> : null}
        <button data-copilot="open" className="button button-secondary" type="button" onClick={refresh} disabled={loadingList || loadingMember}><RefreshCw className={loadingList || loadingMember ? "spin" : ""} aria-hidden="true" size={17} />刷新</button>
      </div>
    </header>

    <InlineError error={recoveryError} title="恢复记录未完成" />
    {commandRecovery.canDiscardCorrupt
      ? <DamagedCommandRecoveryNotice error={commandRecovery.error} onDiscard={commandRecovery.discardCorruptAfterReview} testId="member-damaged-command-recovery" />
      : <InlineError error={commandRecovery.error} title="本地操作恢复记录不可用" />}
    <QuoteRecoveryConflictNotice conflict={commandRecovery.conflict} testId="member-quote-recovery-conflict" />
    <CommandResultNotice message={commandNotice} onDismiss={() => setCommandNotice(undefined)} />
    <CommandResultNotice
      message={stayUpgradeMemberCreationAutoOpenBlockedNotice(initialStayUpgradeCreation.current, commandsBlocked)}
      onDismiss={() => undefined}
    />
    {commandRecovery.pending && recoveryPendingAllowed ? <CommandRecoveryBar recovery={commandRecovery.pending} onOpen={openRecoveryDialog} testId="member-command-recovery" businessFacing /> : null}
    {commandRecovery.pending && !recoveryPendingAllowed ? <section className="recovery-bar" role="status" data-testid="member-command-recovery-forbidden"><div><strong>原操作当前无权继续</strong><p>当前账号已没有该命令授权，恢复入口已隐藏；请由具备权限的账号处理或清理终态记录。</p></div></section> : null}

    <form className="member-search" role="search" aria-label="搜索会员" onSubmit={search}>
      <label htmlFor="member-search-query">搜索会员<input data-copilot="draft" id="member-search-query" value={searchInput} onChange={(event) => setSearchInput(event.target.value)} placeholder="昵称、姓名、手机号或微信号" data-testid="member-search-query" /></label>
      <button data-copilot="search" className="button button-secondary" type="submit" aria-disabled={loadingList}><Search aria-hidden="true" size={17} />搜索</button>
      {searchQuery ? <button data-copilot="open" className="button button-secondary" type="button" onClick={() => { setSearchInput(""); setSearchQuery(""); setSelectedMemberId(""); setTargetContractId(undefined); setTargetMembershipOrderId(undefined); }}>清除</button> : null}
    </form>

    <InlineError context="read" error={error} title="无法载入会员档案" />
    {error ? <button data-copilot="open" type="button" className="button button-secondary" onClick={refresh}>重新载入</button> : null}
    <div className={`member-directory${currentMemberId ? " member-directory-detail-open" : ""}`}>
      <div className="member-directory-list">
        {loadingList ? <LoadingBlock label="正在载入会员列表" /> : error && !members.length ? null : !members.length ? <EmptyState title="未找到会员" detail="可更换搜索条件，或新建一位会员。" /> : <MemberList members={members} selectedMemberId={currentMemberId} onSelect={selectMember} />}
        {pageBeforeId || nextCursor ? <nav className="list-pagination" aria-label="会员分页">
          <button data-copilot="open" type="button" className="button button-secondary" disabled={loadingList || !pageBeforeId} onClick={() => changeMemberUrl({ before: previousPages.at(-1), memberId: undefined }, previousPages.slice(0, -1))}>上一页</button>
          <span>本页 {members.length} 位会员</span>
          <button data-copilot="open" type="button" className="button button-secondary" disabled={loadingList || !nextCursor} onClick={() => changeMemberUrl({ before: nextCursor ?? undefined, memberId: undefined }, [...previousPages, pageBeforeId])}>下一页</button>
        </nav> : null}
      </div>
      {currentMemberId ? <button data-copilot="open" type="button" className="button button-secondary member-list-return" onClick={() => { setSelectedMemberId(""); changeMemberUrl({ memberId: undefined }); }}>返回会员列表</button> : null}
      {loadingMember ? <LoadingBlock label="正在载入会员档案" /> : member ? <div className="member-detail-stack">
        {meta.wechatMemberPropertyId === propertyId && canCreateMember && principal.credentialType === "SESSION" && <WechatMemberBinding key={propertyId + member.member.id} propertyId={propertyId} memberId={member.member.id} name={member.member.full_name} />}
        {principal.credentialType === "SESSION" && principalCan(principal, propertyId, "CREATE_ORDER") && <Link to={"/members/bookings?tab=history&memberId="+encodeURIComponent(member.member.id)}>查看这位会员的服务号交互</Link>}
        <MemberProfile member={member} canCorrect={canCorrectMemberRecords} disabled={commandsBlocked} onCorrect={openMemberCorrections} deletionControl={canCorrectMemberRecords && principal.credentialType === "SESSION" ? <MemberDeletionButton key={`${propertyId}:${member.member.id}`} propertyId={propertyId} memberId={member.member.id} disabled={commandsBlocked} onDeleted={() => { setSelectedMemberId(""); setMember(undefined); setCommandNotice("会员已删除，原档案与删除记录已保留。"); refresh(); }} /> : undefined} />
        {principalCan(principal, propertyId, "CREATE_ORDER") ? <div className="member-stay-continuation"><InfoHint label="安排住宿说明" text="前往房态选择日期与房间，自动带入当前会员。" /><button data-copilot="open" type="button" className="button button-primary" disabled={commandsBlocked} onClick={() => navigate(memberStayHref(propertyId, member.member.id))} data-testid="arrange-member-stay"><CalendarClock aria-hidden="true" size={17} />安排住宿</button></div> : null}
        <MemberEntitlementsPanel view={member} disabled={commandsBlocked} canCorrect={canCorrectEntitlementBalance} {...(activeTargetContractId ? { targetContractId: activeTargetContractId } : {})} onCorrect={(lot, currentBalance) => setCorrectingEntitlement({ lot, currentBalance })} />
        <MembershipOrdersPanel
          view={member}
          disabled={commandsBlocked}
          canCreate={canCreateMembershipOrder}
          canRecordPayment={canRecordMembershipPayment}
          canCorrectPayment={canCorrectMembershipPayment}
          canActivate={canActivateMembershipOrder}
          canCancel={canCancelMembershipOrder}
          onCancel={setCancellingMembershipOrder}
          {...(activeTargetMembershipOrderId ? { targetMembershipOrderId: activeTargetMembershipOrderId } : {})}
          onCreate={() => setCreatingMembershipOrder(true)}
          onPayment={setPaymentOrder}
          {...(canRepair ? { onRepair: (summary: MembershipOrderSummaryDto) => {
            resetCorrectionStays();
            setRepairCardId(summary.order.id);
            requestCorrectionStayOrders();
          } } : {})}
          {...(canRecordMembershipPayment && principalCan(principal, propertyId, "RECORD_REFUND") ? {
            onMatchRefund: (summary: MembershipOrderSummaryDto, candidate: MembershipRefundCandidate) => {
              const { originalPaymentFactId, externalPaymentBillId, refundReference, amountMinor } = candidate;
              startCommand({
                commandType: "RECORD_MEMBERSHIP_PAYMENT", title: "匹配会员退款",
                description: "仅匹配企微已经成功的退款。不会再次退款，也不会变更成交价、会员期限或剩余权益。",
                input: { propertyId, membershipOrderId: summary.order.id, refund: { originalPaymentFactId, externalPaymentBillId, refundReference, amountMinor } }
              });
            }
          } : {})}
          onCorrect={(summary, fact) => setCorrectingPayment({ summary, fact })}
          onActivate={(summary) => startCommand({
            commandType: "ACTIVATE_MEMBERSHIP_ORDER",
            title: "生效会员订单",
            description: "确认当前企微净收款和差额后，使会员订单生效并从今天起按本订单锁定期限计算有效期。",
            input: { propertyId, membershipOrderId: summary.order.id }
          })}
        />
        <MemberCorrectionHistoryPanel view={member} />
      </div> : null}
    </div>

    {creatingMember && canCreateMember ? <CreateMemberDialog propertyId={propertyId} {...(commandDraft?.commandType === "CREATE_MEMBER" ? { draft: commandDraft } : {})} {...(initialStayUpgradeCreation.current ? {
      prefill: initialStayUpgradeCreation.current,
      onCorrectSource: () => navigate(stayUpgradeOccupantCorrectionHref(initialStayUpgradeCreation.current!), { replace: true })
    } : {})} onClose={() => { setCreatingMember(false); setCommandDraft(undefined); }} onSubmit={(request) => { if (commandsBlocked) return; setCreatingMember(false); startCommand(request); }} /> : null}
    {cancellingMembershipOrder && canCancelMembershipOrder ? <CancelMembershipOrderDialog propertyId={propertyId} summary={cancellingMembershipOrder} {...(commandDraft?.commandType === "CANCEL_MEMBERSHIP_ORDER" ? { draft: commandDraft } : {})} onClose={() => { setCancellingMembershipOrder(undefined); setCommandDraft(undefined); }} onSubmit={submitBusinessCommand} /> : null}
    {creatingMembershipOrder && member && canCreateMembershipOrder ? <CreateMembershipOrderDialog propertyId={propertyId} member={member.member} products={member.membershipProducts} {...(commandDraft?.commandType === "CREATE_MEMBERSHIP_ORDER" ? { draft: commandDraft } : {})} onClose={() => { setCreatingMembershipOrder(false); setCommandDraft(undefined); }} onSubmit={submitBusinessCommand} /> : null}
    {paymentOrder && canRecordMembershipPayment ? <MembershipPaymentDialog propertyId={propertyId} summary={paymentOrder} {...(commandDraft?.commandType === "RECORD_MEMBERSHIP_PAYMENT" ? { draft: commandDraft } : {})} onClose={() => { setPaymentOrder(undefined); setCommandDraft(undefined); }} onSubmit={submitBusinessCommand} /> : null}
    {correctingPayment && canCorrectMembershipPayment ? <MembershipPaymentDialog propertyId={propertyId} summary={correctingPayment.summary} correction={correctingPayment.fact} {...(commandDraft?.commandType === "CORRECT_MEMBERSHIP_PAYMENT" ? { draft: commandDraft } : {})} onClose={() => { setCorrectingPayment(undefined); setCommandDraft(undefined); }} onSubmit={submitBusinessCommand} /> : null}
    {correctingEntitlement && canCorrectEntitlementBalance ? <CorrectEntitlementBalanceDialog propertyId={propertyId} lot={correctingEntitlement.lot} currentBalance={correctingEntitlement.currentBalance} {...(commandDraft?.commandType === "CORRECT_MEMBER_ENTITLEMENT_BALANCE" ? { draft: commandDraft } : {})} onClose={() => { setCorrectingEntitlement(undefined); setCommandDraft(undefined); }} onSubmit={(request) => { setCorrectingEntitlement(undefined); submitBusinessCommand(request); }} /> : null}
    {repairCard && canRepair && member && member.member.id === currentMemberId && repairCard.order.property_id === propertyId ? <MembershipRepairDialog
      key={repairCard.order.id} view={member} summary={repairCard} stays={correctionStayOrders} disabled={commandsBlocked}
      loading={loadingCorrectionStays} loadError={correctionStayError} hasMore={hasMoreCorrectionStays} loadMore={loadCorrectionStayPage}
      draftOrderId={commandDraft?.input.existingMembershipOrderId === repairCard.order.id && typeof commandDraft.input.orderId === "string" ? commandDraft.input.orderId : ""}
      onClose={() => { resetCorrectionStays(); setRepairCardId(undefined); setCommandDraft(undefined); }} onSubmit={submitBusinessCommand}
    /> : null}
    {correctingMemberRecords && member && canCorrectMemberRecords ? <MemberCorrectionDialog
      key={`${member.member.id}:${commandDraft?.commandType ?? "new"}`}
      propertyId={propertyId}
      view={member}
      availableCommands={availableMemberCorrections}
      stayOrders={correctionStayOrders}
      stayOrdersLoading={loadingCorrectionStays}
      {...(commandDraft && memberCorrectionCommandTypes.includes(commandDraft.commandType as MemberCorrectionCommandType) ? { draft: commandDraft } : {})}
      onClose={() => { resetCorrectionStays(); setCorrectingMemberRecords(false); setCommandDraft(undefined); }}
      onSubmit={submitBusinessCommand}
      onRequestStayOrders={requestCorrectionStayOrders}
      stayOrdersError={correctionStayError}
      hasMoreStayOrders={hasMoreCorrectionStays}
      onLoadMoreStayOrders={loadCorrectionStayPage}
      onRetryStayOrders={loadCorrectionStayPage}
    /> : null}
    {command ? <CommandDialog
      key={recoveryDialogOpen ? `recovery-${commandRecovery.pending?.confirmationKey ?? "missing"}` : "new-member-command"}
      request={command}
      onClose={closeCommandDialog}
      {...(recoveryDialogOpen && commandRecovery.pending ? {
        initialConfirmationKey: commandRecovery.pending.confirmationKey
      } : {})}
      onCommitted={async (receipt) => {
        const clearSearch = shouldClearMemberSearchAfterCommit(command.commandType);
        const nextMemberId = receipt.result && typeof receipt.result.memberId === "string"
          ? receipt.result.memberId
          : currentMemberId || undefined;
        const [listResponse, memberResponse] = await Promise.all([
          api.members(propertyId, clearSearch ? undefined : searchQuery || undefined, { ...(!clearSearch && pageBeforeId ? { beforeId: pageBeforeId } : {}) }),
          nextMemberId ? api.member(nextMemberId, propertyId) : Promise.resolve(undefined)
        ]);
        setMembers(listResponse.members);
        setNextCursor(listResponse.nextCursor);
        if (memberResponse) setMember(memberResponse);
        applyCommittedReceipt(receipt);
        if (clearSearch) {
          setSearchInput("");
          changeMemberUrl({ q: undefined, before: undefined, memberId: nextMemberId }, []);
        }
        if (command.commandType === "CREATE_MEMBER" && initialStayUpgradeCreation.current && memberResponse) {
          const continuation = continueStayUpgradeAfterMemberCreated(initialStayUpgradeCreation.current, memberResponse.member);
          if (!continuation) {
            setError(new Error("新建会员手机号与原订单主要住宿人不一致，已停止自动升级；请返回订单重新核对。"));
            return;
          }
          await refreshMeta();
          navigate(stayUpgradeOrderHref(continuation), { replace: true });
        }
      }}
      onProgress={(progress) => commandRecovery.track(command, progress)}
      onBusinessSuccess={(message) => setCommandNotice(message)}
      onBusinessNotExecuted={(message) => setCommandNotice(message)}
      onReturnToEdit={returnCommandToEdit}
    /> : null}
  </div>;
}
