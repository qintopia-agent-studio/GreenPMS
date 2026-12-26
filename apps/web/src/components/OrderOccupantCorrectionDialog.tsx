import { useState, type FormEvent } from "react";
import type { CommandRequest, OrderViewDto } from "../types";
import { InlineError, Modal } from "../ui";

export type OrderOccupant = OrderViewDto["occupants"][number];

export interface OrderOccupantCorrectionDialogProps {
  view: OrderViewDto;
  occupant: OrderOccupant;
  onClose: () => void;
  onSubmit: (request: CommandRequest) => void;
  draft?: CommandRequest;
  phoneRequiredForStayMembershipUpgrade?: boolean;
}

export interface OrderOccupantCorrectionValues {
  nickname: string;
  fullName: string;
  phone: string;
  documentNumber: string;
  reason: string;
}

export interface OrderOccupantCorrectionOptions {
  phoneRequiredForStayMembershipUpgrade?: boolean;
}

function optionalTrimmed(value: string): string | null {
  const trimmed = value.trim();
  return trimmed || null;
}

export function restoredOptionalCorrectionValue(value: unknown, fallback: string | null): string {
  return value === null ? "" : typeof value === "string" ? value : fallback ?? "";
}

export function correctionDraftMatchesOccupant(draft: CommandRequest | undefined, orderId: string, occupantId: string): draft is CommandRequest {
  return draft?.commandType === "CORRECT_ORDER_OCCUPANT"
    && draft.input.orderId === orderId
    && draft.input.occupantId === occupantId;
}

export function buildOrderOccupantCorrectionRequest(
  view: OrderViewDto,
  occupant: OrderOccupant,
  values: OrderOccupantCorrectionValues,
  options: OrderOccupantCorrectionOptions = {}
): CommandRequest {
  const nickname = values.nickname.trim();
  const fullName = values.fullName.trim();
  const reason = values.reason.trim();
  const phone = optionalTrimmed(values.phone);
  const documentNumber = optionalTrimmed(values.documentNumber);
  if (!nickname) throw new Error("昵称不能为空");
  if (!fullName) throw new Error("姓名不能为空");
  if (!reason) throw new Error("必须填写更正原因");
  if (options.phoneRequiredForStayMembershipUpgrade && !phone) {
    throw new Error("升级会员前必须填写主要住宿人手机号。");
  }
  if (nickname === occupant.nickname
    && fullName === occupant.fullName
    && phone === occupant.phone
    && documentNumber === occupant.documentNumber) {
    throw new Error("资料没有变化，请至少修改一项后继续核对。");
  }

  return {
    commandType: "CORRECT_ORDER_OCCUPANT",
    title: "更正住宿人资料",
    description: "服务端将校验订单、住宿人与当前资料版本，并追加不可变更正记录。",
    input: {
      propertyId: view.order.property_id,
      orderId: view.order.id,
      occupantId: occupant.id,
      expectedPriorSnapshot: {
        fullName: occupant.fullName,
        nickname: occupant.nickname,
        phone: occupant.phone,
        documentNumber: occupant.documentNumber
      },
      correctedSnapshot: {
        nickname,
        fullName,
        phone,
        documentNumber
      }
    },
    initialReason: {
      code: "CORRECT_ORDER_OCCUPANT",
      note: reason
    }
  };
}

export function OrderOccupantCorrectionDialog({
  view,
  occupant,
  onClose,
  onSubmit,
  draft,
  phoneRequiredForStayMembershipUpgrade = false
}: OrderOccupantCorrectionDialogProps) {
  const [baselineOccupant] = useState(() => occupant);
  // A board revision can belong to another stay. Compare only the original
  // occupant facts checked by the server, including a draft returned from review.
  const prior = draft?.input.expectedPriorSnapshot;
  const baseline = prior && typeof prior === "object" ? prior as Record<string, unknown> : baselineOccupant;
  const changed = occupant.id !== baselineOccupant.id || occupant.nickname !== baseline.nickname
    || occupant.fullName !== baseline.fullName || occupant.phone !== baseline.phone
    || occupant.documentNumber !== baseline.documentNumber;
  const corrected = draft?.input.correctedSnapshot && typeof draft.input.correctedSnapshot === "object"
    ? draft.input.correctedSnapshot as Record<string, unknown>
    : undefined;
  const [nickname, setNickname] = useState(() => typeof corrected?.nickname === "string" ? corrected.nickname : occupant.nickname ?? "");
  const [fullName, setFullName] = useState(() => typeof corrected?.fullName === "string" ? corrected.fullName : occupant.fullName ?? "");
  const [phone, setPhone] = useState(() => restoredOptionalCorrectionValue(corrected?.phone, occupant.phone));
  const [documentNumber, setDocumentNumber] = useState(() => restoredOptionalCorrectionValue(corrected?.documentNumber, occupant.documentNumber));
  const [reason, setReason] = useState(draft?.initialReason?.note ?? "");
  const [validationError, setValidationError] = useState<unknown>();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (changed) return;
    setValidationError(undefined);
    try {
      onSubmit(buildOrderOccupantCorrectionRequest(view, baselineOccupant, {
        nickname,
        fullName,
        phone,
        documentNumber,
        reason
      }, { phoneRequiredForStayMembershipUpgrade }));
    } catch (error) {
      setValidationError(error);
    }
  }

  return (
    <Modal title="更正住宿人资料" onClose={onClose} footer={null}>
      <form data-copilot="review" className="modal-form" onSubmit={submit}>
        {changed ? <p role="alert">住宿人资料已被其他人更正。草稿已保留，请核对最新资料后重新打开表单。</p> : null}
        <InlineError error={validationError} title="无法继续" />
        <div className="form-grid form-grid-two">
          <label>昵称<input data-copilot="draft" value={nickname} onChange={(event) => setNickname(event.target.value)} required maxLength={200} data-testid="occupant-correction-nickname" /></label>
          <label>姓名<input data-copilot="draft" value={fullName} onChange={(event) => setFullName(event.target.value)} required maxLength={200} data-testid="occupant-correction-full-name" /></label>
          <label>{phoneRequiredForStayMembershipUpgrade ? "手机号" : "联系电话"}<input data-copilot="draft" value={phone} onChange={(event) => { setPhone(event.target.value); setValidationError(undefined); }} inputMode="tel" maxLength={80} data-testid="occupant-correction-phone" required={phoneRequiredForStayMembershipUpgrade} /></label>
          {phoneRequiredForStayMembershipUpgrade ? <p className="form-field-note span-two" data-testid="occupant-correction-phone-required">升级会员前必须填写主要住宿人手机号。</p> : null}
          <label>证件号码（选填）<input value={documentNumber} onChange={(event) => setDocumentNumber(event.target.value)} maxLength={120} data-testid="occupant-correction-document-number" /></label>
          <label className="span-two">更正原因<textarea data-copilot="draft" rows={3} value={reason} onChange={(event) => setReason(event.target.value)} required maxLength={1000} data-testid="occupant-correction-reason" /></label>
        </div>
        <div className="form-actions">
          <button type="button" className="button button-secondary" onClick={onClose}>取消</button>
          <button data-copilot="review" type="submit" className="button button-primary" disabled={changed}>继续核对更正</button>
        </div>
      </form>
    </Modal>
  );
}
