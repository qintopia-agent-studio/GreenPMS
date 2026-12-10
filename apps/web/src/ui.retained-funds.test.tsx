import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { CommandType, PreviewDto, ReceiptDto } from "@qintopia/contracts";
import type { CommandRequest } from "./types";

// Run only CommandDialog's hooks; child rendering uses React's normal SSR dispatcher.
// This exercises its real effects and button handlers without installing a browser runtime.
const hooks = vi.hoisted(() => ({ active: false, cursor: 0, slots: [] as any[], effects: [] as (() => void)[] }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const sameDeps = (a?: readonly unknown[], b?: readonly unknown[]) => Boolean(a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i])));
  return { ...actual,
    useState(initial: any) {
      if (!hooks.active) return actual.useState(initial);
      const i = hooks.cursor++;
      hooks.slots[i] ??= { value: typeof initial === "function" ? initial() : initial };
      return [hooks.slots[i].value, (value: any) => { hooks.slots[i].value = typeof value === "function" ? value(hooks.slots[i].value) : value; }];
    },
    useRef(initial: any) {
      if (!hooks.active) return actual.useRef(initial);
      const i = hooks.cursor++;
      return hooks.slots[i] ??= { current: initial };
    },
    useMemo(fn: () => any, deps: readonly unknown[]) {
      if (!hooks.active) return actual.useMemo(fn, deps);
      const i = hooks.cursor++;
      if (!sameDeps(hooks.slots[i]?.deps, deps)) hooks.slots[i] = { deps, value: fn() };
      return hooks.slots[i].value;
    },
    useEffect(fn: () => any, deps?: readonly unknown[]) {
      if (!hooks.active) return actual.useEffect(fn, deps);
      const i = hooks.cursor++;
      if (sameDeps(hooks.slots[i]?.deps, deps)) return;
      const previous = hooks.slots[i];
      hooks.slots[i] = { deps };
      hooks.effects.push(() => { previous?.cleanup?.(); hooks.slots[i].cleanup = fn(); });
    }
  };
});
import { api, ApiError } from "./api";
import { CommandDialog, CommandRecoveryBar, ReceiptPanel, receiptHasCommandEvidence, commandCapabilityBusinessLabels, fundsCommandCanReturnToEdit, recoveryCommandRequest, type PersistedCommandRecovery } from "./ui";

const commands = ["RETAIN_ORDER_FUNDS", "APPLY_RETAINED_FUNDS", "RELEASE_RETAINED_FUNDS", "REFUND_RETAINED_FUNDS"] as const;
function requestFor(commandType: typeof commands[number]): CommandRequest {
  return { commandType, title: commandCapabilityBusinessLabels[commandType], description: "仅处理现有资金归属。",
    input: { propertyId: "property_1", orderId: "order_1", amountMinor: 60000,
      ...(commandType === "RETAIN_ORDER_FUNDS" ? { sourceFactId: "source_1", ownerName: "留存客户", ownerContact: "核验联系方式", confirmationNote: "客户确认下次使用" }
        : { retainedFundId: "retained_1", ...(commandType === "APPLY_RETAINED_FUNDS" ? { authorizationNote: "归属人授权本订单使用" } : { note: "客户确认处理" }) }),
      ...(commandType === "REFUND_RETAINED_FUNDS" ? { externalPaymentBillId: "bill_1", refundReference: "refund_1" } : {}) }
  };
}
function previewFor(request: CommandRequest): PreviewDto {
  return { previewId: "preview_1", commandType: request.commandType as CommandType, expiresAt: new Date(Date.now() + 60000).toISOString(),
    effectHash: "a".repeat(64), effect: { operation: request.commandType, ...request.input }, warnings: [] } as PreviewDto;
}
function receiptFor(commandType: CommandType): ReceiptDto {
  return { receiptId: "receipt_1", commandId: "command_1", correlationId: "correlation_1", committedAt: "2026-10-02T00:00:00Z",
    executionStatus: "EXECUTED", businessCommitted: true, resourceRefs: ["order_1", "retained_1"], factRefs: [],
    result: { operation: commandType, orderId: "order_1", retainedFundId: "retained_1", amountMinor: 60000, remainingMinor: 20000 } };
}
function recoveryFor(commandType: CommandType): PersistedCommandRecovery {
  return { version: 1, propertyId: "property_1", commandType, confirmationKey: "original_key", targetRefs: ["order_1"],
    state: "UNKNOWN", updatedAt: "2026-10-02T00:00:00Z" } as PersistedCommandRecovery;
}
function walk(node: ReactNode, predicate: (element: ReactElement<any>) => boolean): ReactElement<any> | undefined {
  if (Array.isArray(node)) return node.map(n => walk(n, predicate)).find(Boolean);
  if (!isValidElement(node)) return undefined;
  const element = node as ReactElement<any>;
  return predicate(element) ? element : walk(element.props.children, predicate) ?? walk(element.props.footer, predicate);
}
const markup = (tree: ReactElement) => renderToStaticMarkup(createElement(MemoryRouter, null, tree));
function mount(props: Parameters<typeof CommandDialog>[0]) {
  let tree: ReactElement;
  const render = () => {
    hooks.cursor = 0; hooks.active = true;
    try { tree = CommandDialog(props); } finally { hooks.active = false; }
    const pending = hooks.effects.splice(0); pending.forEach(effect => effect());
    return tree;
  };
  const settle = async () => { for (let i = 0; i < 8; i++) { await Promise.resolve(); render(); } return tree!; };
  render();
  return { render, settle, button: (id: string) => walk(tree!, element => element.props["data-testid"] === id),
    clickText: (text: string) => {
      const button = walk(tree!, element => element.type === "button" && markup(element).includes(text));
      expect(button, text).toBeDefined(); button!.props.onClick();
    } };
}
beforeEach(() => {
  hooks.slots = []; hooks.effects = []; hooks.active = false;
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  vi.spyOn(api, "commandMetadata").mockReturnValue({ idempotencyKey: "preview_key", correlationId: "preview_correlation" });
  vi.spyOn(api, "recoveryKey").mockReturnValue("confirmation_key");
});
afterEach(() => { hooks.slots.forEach(slot => slot?.cleanup?.()); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe.each(commands)("%s retained funds command shell", (command) => {
  it("automatically previews the original input and enables only explicit staff confirmation with the retained summary", async () => {
    const request = requestFor(command);
    const preview = vi.spyOn(api, "preview").mockResolvedValue({ preview: previewFor(request), receipt: receiptFor(command) });
    const confirm = vi.spyOn(api, "confirm").mockResolvedValue(receiptFor(command));
    const onCommitted = vi.fn();
    const dialog = mount({ request, onClose: vi.fn(), onCommitted });
    const html = markup(await dialog.settle());
    expect(preview).toHaveBeenCalledTimes(1);
    expect(preview.mock.calls[0]![0]).toEqual({ commandType: command, input: request.input });
    expect(confirm).not.toHaveBeenCalled();
    expect(html).toContain(`请核对${request.title}`);
    expect(html).not.toContain("生成服务端预览");
    expect(html).not.toContain("本次会员操作");
    expect(html).not.toContain("reason-heading");
    if (command === "REFUND_RETAINED_FUNDS") expect(html).toContain("refund_1");
    const button = dialog.button("confirm-command")!;
    expect(button.props.disabled).toBe(false);
    expect(markup(button)).toContain(`确认${request.title}`);
    button.props.onClick();
    const resultHtml = markup(await dialog.settle());
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0]!.slice(0, 4)).toEqual(["preview_1", "property_1", command, "a".repeat(64)]);
    expect(onCommitted).toHaveBeenCalledTimes(1);
    expect(resultHtml).toContain(`${request.title}已完成`);
    expect(resultHtml).toContain("留存余额");
    expect(resultHtml).not.toContain("会员");
    expect(dialog.button("confirm-command")).toBeUndefined();
  });
  it("keeps an uncertain confirmation on the original-key recovery path, never sending another preview or confirmation", async () => {
    const request = requestFor(command);
    const preview = vi.spyOn(api, "preview").mockResolvedValue({ preview: previewFor(request), receipt: receiptFor(command) });
    const confirm = vi.spyOn(api, "confirm").mockRejectedValue(new Error("network lost"));
    const resolve = vi.spyOn(api, "resolveCommandResult").mockResolvedValue(receiptFor(command));
    const dialog = mount({ request, onClose: vi.fn() });
    await dialog.settle(); dialog.button("confirm-command")!.props.onClick();
    const uncertainHtml = markup(await dialog.settle());
    expect(uncertainHtml).toContain(`${request.title}结果需要查询`);
    expect(uncertainHtml).toContain("不会重复写入留存或订单资金记录");
    expect(dialog.button("confirm-command")).toBeUndefined();
    dialog.clickText(`查询${request.title}结果`);
    const recoveredHtml = markup(await dialog.settle());
    expect(resolve.mock.calls[0]!.slice(0, 3)).toEqual(["property_1", command, "confirmation_key"]);
    expect(recoveredHtml).toContain(`${request.title}已完成`);
    expect(recoveredHtml).toContain("没有重复写入留存或订单资金记录");
    expect(preview).toHaveBeenCalledTimes(1); expect(confirm).toHaveBeenCalledTimes(1);
  });
  it("restores a persisted operation as query-only and gives the recovery bar business labels", async () => {
    const recovery = recoveryFor(command);
    const request = recoveryCommandRequest(recovery);
    expect(request.title).toBe(`查询${commandCapabilityBusinessLabels[command]}结果`);
    const preview = vi.spyOn(api, "preview"); const confirm = vi.spyOn(api, "confirm");
    const resolve = vi.spyOn(api, "resolveCommandResult").mockResolvedValue(receiptFor(command));
    const dialog = mount({ request, initialConfirmationKey: recovery.confirmationKey, onClose: vi.fn() });
    await dialog.settle(); dialog.clickText(`查询${commandCapabilityBusinessLabels[command]}结果`); await dialog.settle();
    expect(resolve.mock.calls[0]!.slice(0, 3)).toEqual(["property_1", command, "original_key"]);
    expect(preview).not.toHaveBeenCalled(); expect(confirm).not.toHaveBeenCalled();
    const html = markup(<CommandRecoveryBar recovery={recovery} onOpen={vi.fn()}/>);
    expect(html).toContain(`${commandCapabilityBusinessLabels[command]}结果需要恢复查询`);
    expect(html).not.toContain(command); expect(html).not.toContain("原命令");
  });
  it("respects blocked writes and pre-send editor safety", async () => {
    const preview = vi.spyOn(api, "preview"); const confirm = vi.spyOn(api, "confirm");
    const dialog = mount({ request: requestFor(command), onClose: vi.fn(), writeBlocked: true });
    await dialog.settle(); expect(preview).not.toHaveBeenCalled(); expect(confirm).not.toHaveBeenCalled();
    const flags = { commandType: command, hasEditor: true, busy: false, recoveryOnly: false, networkUncertain: false, hasConfirmationKey: false, hasReceipt: false };
    expect(fundsCommandCanReturnToEdit(flags)).toBe(true);
    for (const flag of ["busy", "recoveryOnly", "networkUncertain", "hasConfirmationKey", "hasReceipt"] as const)
      expect(fundsCommandCanReturnToEdit({ ...flags, [flag]: true })).toBe(false);
  });
  it("requires a new review when the server preview has expired", async () => {
    const request = requestFor(command);
    vi.spyOn(api, "preview").mockResolvedValue({ preview: { ...previewFor(request), expiresAt: new Date(Date.now() - 1000).toISOString() }, receipt: receiptFor(command) });
    const confirm = vi.spyOn(api, "confirm");
    const dialog = mount({ request, onClose: vi.fn() });
    const html = markup(await dialog.settle());
    expect(html).toContain("核对已失效"); expect(html).toContain("重新载入核对信息");
    expect(dialog.button("confirm-command")).toBeUndefined(); expect(confirm).not.toHaveBeenCalled();
  });
  it("returns the preserved draft only before submission when an editor is provided", async () => {
    const request = requestFor(command);
    vi.spyOn(api, "preview").mockResolvedValue({ preview: previewFor(request), receipt: receiptFor(command) });
    const confirm = vi.spyOn(api, "confirm"); const onClose = vi.fn(); const onReturnToEdit = vi.fn();
    const dialog = mount({ request, onClose, onReturnToEdit });
    await dialog.settle();
    dialog.button("command-return-to-edit")!.props.onClick(); await dialog.settle();
    expect(onClose).toHaveBeenCalledTimes(1); expect(onReturnToEdit).toHaveBeenCalledTimes(1);
    const draft = onReturnToEdit.mock.calls[0]![0] as CommandRequest;
    expect(draft.input).toEqual(request.input); expect(draft.commandType).toBe(command);
    expect(draft.initialReason?.code).toBe(command); expect(confirm).not.toHaveBeenCalled();
  });
  it("describes not-executed receipts without asserting successful funds changes", () => {
    const { result: _result, ...identity } = receiptFor(command);
    const receipt: ReceiptDto = { ...identity, businessCommitted: false, executionStatus: "NOT_EXECUTED",
      error: { code: "VALIDATION_ERROR", message: "本次余额不足，请重新核对。", correlationId: "correlation_1", retryable: false } };
    const html = markup(<ReceiptPanel receipt={receipt} businessCommand={command}/>);
    expect(html).toContain(`${commandCapabilityBusinessLabels[command]}未执行`);
    expect(html).toContain("没有写入留存或订单资金记录"); expect(html).not.toContain("留存余额");
  });
});

it("preserves deterministic preview failure and prevents confirmation without a preview", async () => {
  vi.spyOn(api, "preview").mockRejectedValue(new ApiError(409, { code: "FUNDS_CONFLICT", message: "留存余额不足", correlationId: "c", retryable: false }));
  const confirm = vi.spyOn(api, "confirm");
  const dialog = mount({ request: requestFor("APPLY_RETAINED_FUNDS"), onClose: vi.fn() });
  const html = markup(await dialog.settle());
  expect(html).toContain("填写内容需要修改"); expect(dialog.button("confirm-command")).toBeUndefined(); expect(confirm).not.toHaveBeenCalled();
});

it("does not start an automatic preview when the recovery coordinator denies the lease", async () => {
  const preview = vi.spyOn(api, "preview"); const confirm = vi.spyOn(api, "confirm");
  const dialog = mount({ request: requestFor("RETAIN_ORDER_FUNDS"), onClose: vi.fn(), onProgress: () => false });
  const html = markup(await dialog.settle());
  expect(html).toContain("本次核对尚未开始"); expect(preview).not.toHaveBeenCalled(); expect(confirm).not.toHaveBeenCalled();
});

it("labels grouped refund confirmation as completing both collection and refunds", async () => {
  const request: CommandRequest = { commandType: "RECORD_REFUND", title: "一起补齐收款与退款", description: "",
    input: { propertyId: "property_1", orderId: "order_1", reconciliation: {
      source: { externalPaymentBillId: "collection_bill", amountMinor: 100000 },
      refunds: [{ externalPaymentBillId: "refund_bill", amountMinor: 100000 }], note: "已收已退漏记"
    } }, initialReason: { code: "RECORD_REFUND", note: "已收已退漏记" } };
  const preview: PreviewDto = { ...previewFor(request), effect: {
    operation: "RECONCILE_WECOM_REFUNDS", orderId: "order_1", orderStatus: "CANCELLED", currency: "CNY",
    source: { externalPaymentBillId: "collection_bill", transactionReference: "COLLECTION-1000", amountMinor: 100000, occurredAt: "2026-11-01T08:00:00Z" },
    refunds: [{ externalPaymentBillId: "refund_bill", refundReference: "REFUND-1000", amountMinor: 100000, occurredAt: "2026-11-02T08:00:00Z" }],
    collectedMinor: 100000, refundedMinor: 100000, netEffectMinor: 0, note: "已收已退漏记"
  } };
  vi.spyOn(api, "preview").mockResolvedValue({ preview, receipt: receiptFor("RECORD_REFUND") });
  const dialog = mount({ request, onClose: vi.fn() });
  await dialog.settle();
  const button = dialog.button("confirm-command")!;
  expect(button.props.disabled).toBe(false);
  expect(markup(button)).toContain("确认补齐收款与退款");
  expect(markup(button)).not.toContain("确认登记退款");
});


function groupedRecovery() {
  const request: CommandRequest = { commandType: "RECORD_REFUND", title: "一起补齐收款与退款", description: "",
    input: { propertyId: "property_1", orderId: "order_1", reconciliation: {
      source: { externalPaymentBillId: "collection_bill", amountMinor: 100000 },
      refunds: [{ externalPaymentBillId: "refund_bill", amountMinor: 100000 }], note: "已收已退漏记"
    } }, recoveryEffectHash: "a".repeat(64) };
  const receipt: ReceiptDto = { ...receiptFor("RECORD_REFUND"), resourceRefs: ["order_1"], factRefs: ["collection_fact", "refund_fact"], result: {
    operation: "RECONCILE_WECOM_REFUNDS", orderId: "order_1", orderStatus: "CANCELLED", currency: "CNY",
    source: { externalPaymentBillId: "collection_bill", transactionReference: "COLLECTION-1000", amountMinor: 100000, occurredAt: "2026-11-01T08:00:00Z" },
    refunds: [{ externalPaymentBillId: "refund_bill", refundReference: "REFUND-1000", amountMinor: 100000, occurredAt: "2026-11-02T08:00:00Z" }],
    collectedMinor: 100000, refundedMinor: 100000, netEffectMinor: 0, note: "已收已退漏记",
    sourceFactId: "collection_fact", refundFactIds: ["refund_fact"], effectHash: "a".repeat(64)
  } };
  return { request, receipt };
}
it("dispatches valid grouped recovery evidence and restores its committed receipt", async () => {
  const { request, receipt } = groupedRecovery();
  expect(receiptHasCommandEvidence("RECORD_REFUND", receipt, request.input, undefined, request.recoveryEffectHash)).toBe(true);
  const preview = vi.spyOn(api, "preview"); const confirm = vi.spyOn(api, "confirm"); const onCommitted = vi.fn();
  const dialog = mount({ request, initialReceipt: receipt, initialConfirmationKey: "original-group-key", onClose: vi.fn(), onCommitted });
  expect(markup(await dialog.settle())).toContain("收款与退款已一起登记");
  expect(onCommitted).toHaveBeenCalledTimes(1); expect(preview).not.toHaveBeenCalled(); expect(confirm).not.toHaveBeenCalled();
});
it.each(["missing-refund-ids", "missing-fact-refs", "wrong-hash"])("keeps %s grouped receipts query-only without showing success", async flaw => {
  const { request, receipt } = groupedRecovery();
  if (flaw === "missing-refund-ids") receipt.result!.refundFactIds = [];
  if (flaw === "missing-fact-refs") receipt.factRefs = ["collection_fact"];
  if (flaw === "wrong-hash") receipt.result!.effectHash = "b".repeat(64);
  expect(receiptHasCommandEvidence("RECORD_REFUND", receipt, request.input, undefined, request.recoveryEffectHash)).toBe(false);
  const preview = vi.spyOn(api, "preview"); const confirm = vi.spyOn(api, "confirm"); const onCommitted = vi.fn();
  const dialog = mount({ request, initialReceipt: receipt, initialConfirmationKey: "original-group-key", onClose: vi.fn(), onCommitted });
  const html = markup(await dialog.settle());
  expect(html).not.toContain("收款与退款已一起登记"); expect(html).toContain("查询原操作结果");
  expect(dialog.button("confirm-command")).toBeUndefined(); expect(onCommitted).not.toHaveBeenCalled();
  expect(preview).not.toHaveBeenCalled(); expect(confirm).not.toHaveBeenCalled();
});


describe("按实际匹配核对订单冲销", () => {
  const request: CommandRequest = {commandType: "REVERSE_FACT", title: "登记冲销", description: "核对冲销影响", input: {
    propertyId: "property_1", orderId: "order_1", reversesFactId: "fact_1", note: "记错订单", allocationHandling: "ACTUAL_MATCH"},
    initialReason: {code: "REVERSE_FACT", note: "记错订单"}};
  const base = {orderId: "order_1", reversesFactId: "fact_1", amountMinor: 8800, currency: "CNY", note: "记错订单"};
  const matched = {releaseExternalPaymentAllocation: true, releaseAllocationId: "share_1", matchedBillId: "bill_1", matchedReference: "TEST-88"};
  it.each([
    ["COLLECTION", "COLLECTION", -8800, "不会退款"], ["REFUND", "REFUND", 8800, "不会把钱收回来"],
    ["ORDER_ONLY", "COLLECTION", -8800, "减少"], ["ORDER_ONLY", "REFUND", 8800, "增加"]
  ] as const)("预览 %s %s，返回不写账", async (matchOutcome, originalFactType, netEffectMinor, expected) => {
    const effect = {...base, matchOutcome, originalFactType, netEffectMinor, ...(matchOutcome === "ORDER_ONLY" ? {} : matched)};
    vi.spyOn(api, "preview").mockResolvedValue({preview: {...previewFor(request), effect}, receipt: receiptFor("REVERSE_FACT")});
    const confirm = vi.spyOn(api, "confirm"), onReturnToEdit = vi.fn();
    const dialog = mount({request, onReturnToEdit, onClose: vi.fn()});
    const html = markup(await dialog.settle());
    expect(html).toContain(expected);
    expect(html).toContain("确认冲销");
    expect(html).toContain(`${originalFactType === "COLLECTION" ? "减少" : "增加"} ¥88.00`);
    if (matchOutcome === "ORDER_ONLY") expect(html).not.toMatch(/撤销匹配后|释放|可重新匹配/);
    else {
      expect(html).toContain(matchOutcome === "COLLECTION" ? "企微收款单号" : "企微退款单号");
      expect(html).toContain("TEST-88");
      expect(html).toContain("¥88.00 可重新匹配");
      expect(html).not.toContain("bill_1");
    }
    expect(dialog.button("confirm-command")!.props.disabled).toBe(false);
    dialog.button("command-return-to-edit")!.props.onClick(); await dialog.settle();
    expect(onReturnToEdit).toHaveBeenCalledWith(request);
    expect(confirm).not.toHaveBeenCalled();
  });
  function previewReversal(effect: Record<string, unknown> = {}) {
    return vi.spyOn(api, "preview").mockResolvedValue({preview: {...previewFor(request), effect: {
      ...base, originalFactType: "COLLECTION", netEffectMinor: -8800, matchOutcome: "ORDER_ONLY", ...effect
    }}, receipt: receiptFor("REVERSE_FACT")});
  }
  it("未匹配登记按服务端币种展示本单金额", async () => {
    previewReversal({currency: "EUR"});
    const dialog = mount({request, onClose: vi.fn()});
    const html = markup(await dialog.settle());
    expect(html).toContain("减少 €88.00");
    expect(html).not.toMatch(/¥|可重新匹配/);
    expect(dialog.button("confirm-command")!.props.disabled).toBe(false);
  });
  it.each(["eur", "", "EURO", null])("未匹配登记的币种 %s 无效时禁止确认", async currency => {
    previewReversal({currency});
    const dialog = mount({request, onClose: vi.fn()});
    expect(markup(await dialog.settle())).toContain("暂不能确认冲销");
    expect(dialog.button("confirm-command")!.props.disabled).toBe(true);
  });
  it.each([
    ["PREVIEW_STALE", "Preview has expired; request a new preview", "本次冲销核对已失效"],
    ["FACT_ALREADY_REVERSED", "Fact is already reversed", "所选记录已被冲销"],
    ["VALIDATION_ERROR", "当前未启用撤销匹配，不能单独冲销这笔登记", "当前未启用撤销匹配"]
  ] as const)("确认收到未执行回执 %s 时，以中文说明原因", async (code, message, expected) => {
    previewReversal();
    const {result: _result, ...identity} = receiptFor("REVERSE_FACT");
    const onCommitted = vi.fn();
    vi.spyOn(api, "confirm").mockResolvedValue({...identity, executionStatus: "NOT_EXECUTED", businessCommitted: false,
      error: {code, message, correlationId: identity.correlationId, receiptId: identity.receiptId, commandId: identity.commandId, retryable: false}, factRefs: [], resourceRefs: []});
    const dialog = mount({request, onClose: vi.fn(), onCommitted});
    await dialog.settle(); dialog.button("confirm-command")!.props.onClick();
    const html = markup(await dialog.settle());
    expect(html).toContain("冲销未执行"); expect(html).toContain(expected);
    expect(html).not.toContain(code); expect(html).not.toMatch(/Preview has expired|Fact is already reversed/);
    expect(dialog.button("confirm-command")).toBeUndefined(); expect(onCommitted).not.toHaveBeenCalled();
  });
  it("服务端明确拒绝过期确认时保留中文原因，不自动再次核对", async () => {
    const preview = previewReversal();
    const confirm = vi.spyOn(api, "confirm").mockRejectedValue(new ApiError(409, {
      code: "PREVIEW_STALE", message: "Preview has expired; request a new preview", correlationId: "c", retryable: false
    }));
    const dialog = mount({request, onClose: vi.fn()});
    await dialog.settle(); dialog.button("confirm-command")!.props.onClick();
    const html = markup(await dialog.settle());
    expect(html).toContain("本次冲销核对已失效"); expect(html).not.toMatch(/PREVIEW_STALE|Preview has expired/);
    expect(dialog.button("confirm-command")).toBeUndefined();
    expect(confirm).toHaveBeenCalledTimes(1); expect(preview).toHaveBeenCalledTimes(1);
  });
  it("确认结果未知时只查询原冲销，不声称未写入", async () => {
    const preview = previewReversal();
    const confirm = vi.spyOn(api, "confirm").mockRejectedValue(new ApiError(409, {
      code: "COMMAND_STATUS_UNKNOWN", message: "Result unknown", correlationId: "c", retryable: true
    }));
    const resolve = vi.spyOn(api, "resolveCommandResult").mockResolvedValue(receiptFor("REVERSE_FACT"));
    const dialog = mount({request, onClose: vi.fn()});
    await dialog.settle(); dialog.button("confirm-command")!.props.onClick();
    const html = markup(await dialog.settle());
    expect(html).toContain("查询冲销结果");
    expect(html).not.toMatch(/没有写入|未写入|未执行|操作处理失败|COMMAND_STATUS_UNKNOWN|Result unknown/);
    expect(dialog.button("confirm-command")).toBeUndefined();
    dialog.clickText("查询冲销结果"); await dialog.settle();
    expect(resolve.mock.calls[0]!.slice(0, 3)).toEqual(["property_1", "REVERSE_FACT", "confirmation_key"]);
    expect(confirm).toHaveBeenCalledTimes(1); expect(preview).toHaveBeenCalledTimes(1);
  });
  it("过期核对只能重新载入，不能确认", async () => {
    const effect = {...base, ...matched, netEffectMinor: -8800, originalFactType: "COLLECTION", matchOutcome: "COLLECTION"};
    vi.spyOn(api, "preview").mockResolvedValue({preview: {...previewFor(request), effect, expiresAt: new Date(0).toISOString()}, receipt: receiptFor("REVERSE_FACT")});
    const confirm = vi.spyOn(api, "confirm"), dialog = mount({request, onClose: vi.fn()});
    expect(markup(await dialog.settle())).toContain("本次核对已失效");
    expect(dialog.button("confirm-command")).toBeUndefined();
    expect(dialog.button("regenerate-command-preview")).toBeDefined();
    expect(confirm).not.toHaveBeenCalled();
  });
  it.each([{matchedReference: ""}, {netEffectMinor: 8800}, {matchOutcome: "ORDER_ONLY"}, {reversesFactId: "other"}, {channelOperating: true}, {currency: "EUR"}])("不提交不一致的预览 %o", async (invalid) => {
    const effect = {...base, ...matched, netEffectMinor: -8800, originalFactType: "COLLECTION", matchOutcome: "COLLECTION", ...invalid};
    vi.spyOn(api, "preview").mockResolvedValue({preview: {...previewFor(request), effect}, receipt: receiptFor("REVERSE_FACT")});
    const confirm = vi.spyOn(api, "confirm"), dialog = mount({request, onClose: vi.fn()});
    expect(markup(await dialog.settle())).toContain("暂不能确认冲销");
    const button = dialog.button("confirm-command")!;
    expect(button.props.disabled).toBe(true); button.props.onClick(); await dialog.settle();
    expect(confirm).not.toHaveBeenCalled();
  });
});
