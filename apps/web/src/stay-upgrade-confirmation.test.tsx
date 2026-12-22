import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CommandDialog, EffectSummary, conversionPreviewHasEvidence } from "./ui";

// SSR 不运行联网副作用，只预置对话框的预览、回执与错误状态。
const state = vi.hoisted(() => [] as unknown[]);
vi.mock("react", async original => {
  const react = await original<typeof import("react")>();
  return { ...react, useState: (initial: unknown) => react.useState(state.length ? state.shift() : initial) };
});

const money = (minorUnits: number) => ({ currency: "CNY", minorUnits });
const input = {
  propertyId: "store", orderId: "stay", memberId: "member", membershipProductId: "year",
  agreedPriceMinor: 93_600, collectionFactIds: ["original"], remainingPaymentTransactionReference: "WX-820"
};
const effect = {
  operation: "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP" as const, orderId: "stay", stayId: "stay-id",
  primaryOccupant: { fullName: "模拟住客", nickname: "小绿", phone: "13800000000" },
  member: { memberId: "member", fullName: "模拟住客", phone: "13800000000" },
  product: { productId: "year", name: "年卡", code: "Y", version: 1, entitlementUnitKind: "ROOM_NIGHT",
    entitlementUnits: 30, validityPeriod: "P1Y", allowedRoomTypeCode: "STD", allowedInventoryKind: "ROOM" },
  transfer: { total: money(11_600), collections: [{ factId: "original", transactionReference: "WX-116",
    amount: money(11_600), recordedAt: "2026-12-17T01:00:00Z" }] },
  membershipPricing: { listedPrice: money(93_600), agreedPrice: money(93_600), adjustment: money(0), adjustmentReason: null },
  remainingPayment: { amount: money(82_000), transactionReference: "WX-820", note: "" },
  entitlement: { entitlementUnitKind: "ROOM_NIGHT", entitlementUnits: 30, consumedUnits: 2, remainingUnits: 28,
    serviceDates: ["2026-12-17", "2026-12-18"], validFrom: "2026-12-17", validUntil: "2027-12-17" },
  before: { currentContractAmount: money(11_600), netRecordedCollection: money(11_600) },
  pricingDecision: { pricingBasis: "MEMBER_ENTITLEMENT", policyBaseAmount: money(0), targetCurrentContractAmount: money(0),
    differenceFromPolicy: money(0), manualAdjustmentMinor: 0, differenceExceedsThreshold: false,
    reason: { code: "STAY_COLLECTION_TO_MEMBERSHIP", note: "升级会员，住宿金额归零" } },
  pricing: { coverageSet: [], cashLines: [], cashRemainder: money(0), currentContractAmount: money(0) }
};

function summary(candidate: Record<string, unknown>) {
  return renderToStaticMarkup(<EffectSummary commandInput={input} businessCommand={effect.operation} preview={{
    previewId: "preview", commandType: effect.operation, effectHash: "a".repeat(64), effect: candidate, expiresAt: "2026-12-18T02:00:00Z"
  }} />);
}

describe("住宿升级核对", () => {
  it("真实确认按钮只接受合法预览，结果未知后即使过期也只查询原操作", () => {
    const preview = { previewId: "preview", commandType: effect.operation, effectHash: "a".repeat(64), effect,
      expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const dialog = (changes: Record<string, unknown>, unknown = false) => {
      state.push({}, { ...preview, ...changes }, undefined, unknown ? new Error("timeout") : undefined);
      return renderToStaticMarkup(<CommandDialog request={{ commandType: effect.operation, input, title: "升级会员", description: "" }}
        onClose={() => {}} {...(unknown ? { initialConfirmationKey: "original" } : {})} />);
    };
    const confirm = (html: string) => html.match(/<button[^>]*data-testid="confirm-command"[^>]*>/)?.[0];
    expect(confirm(dialog({}))).toMatch(/^<button(?![^>]*disabled)/);
    expect(confirm(dialog({ effect: { ...effect, extra: true } }))).toContain("disabled");
    const catalog = dialog({ commandType: "MANAGE_MEMBERSHIP_CATALOG" });
    expect(confirm(catalog)).toContain("disabled");
    expect(catalog).toContain("升级会员核对信息不一致");
    expect(catalog).not.toContain("销售状态");
    const expired = { expiresAt: new Date(0).toISOString() };
    expect(dialog(expired)).toContain("regenerate-command-preview");
    const recovery = dialog(expired, true);
    expect(recovery).toContain("升级结果待查询");
    expect(recovery).toContain("查询原操作结果");
    expect(recovery).not.toMatch(/操作处理失败|重新载入|confirm-command|regenerate-command-preview/);
  });

  it("月卡包含到期当天，不覆盖到期次日", () => {
    for (const nights of [29, 30]) {
      const serviceDates = Array.from({ length: nights }, (_, i) => new Date(Date.UTC(2027, 1, i + 1)).toISOString().slice(0, 10));
      expect(conversionPreviewHasEvidence({ ...effect, product: { ...effect.product, validityPeriod: "P1M" },
        entitlement: { ...effect.entitlement, validFrom: "2027-02-01", validUntil: "2027-03-01", serviceDates,
          consumedUnits: nights, remainingUnits: 30 - nights } }, input)).toBe(nights === 29);
    }
  });

  it("按首晚起算，区分会员期限与补款日期", () => {
    expect(conversionPreviewHasEvidence(effect, input)).toBe(true);
    const html = summary(effect);
    for (const label of ["住宿首晚起算", "按办理营业日登记", "28 间夜", "¥820.00"]) expect(html).toContain(label);
    expect(conversionPreviewHasEvidence({ ...effect, product: { ...effect.product, validityPeriod: "P6M" },
      entitlement: { ...effect.entitlement, validUntil: "2027-06-17" } }, input)).toBe(true);
  });

  it("拒绝非法期限、额外字段及不一致的日期或差额，并指明下一步", () => {
    for (const change of [
      ...[undefined, null, "P0M", "P-1Y", "P1D", "P1M", "P9999999Y", ["P1Y"]].map(validityPeriod => ({ product: { ...effect.product, validityPeriod } })),
      { product: { ...effect.product, unknown: true } }, { extra: true },
      { product: { ...effect.product, allowedInventoryKind: "BED" } },
      { entitlement: { ...effect.entitlement, validFrom: "2026-12-18" } },
      { entitlement: { ...effect.entitlement, serviceDates: ["2026-12-17", "2026-12-19"] } },
      { remainingPayment: { ...effect.remainingPayment, amount: money(81_900) } }, { remainingPayment: null }
    ]) {
      const candidate = { ...effect, ...change };
      expect(conversionPreviewHasEvidence(candidate, input)).toBe(false);
      expect(summary(candidate)).toContain("联系管理员");
    }
    expect(conversionPreviewHasEvidence(effect, { ...input, remainingPaymentTransactionReference: "" })).toBe(false);
    for (const transactionReference of ["", "WX-116"]) {
      expect(conversionPreviewHasEvidence({ ...effect, remainingPayment: { ...effect.remainingPayment, transactionReference } },
        { ...input, remainingPaymentTransactionReference: transactionReference })).toBe(false);
    }
  });
});
