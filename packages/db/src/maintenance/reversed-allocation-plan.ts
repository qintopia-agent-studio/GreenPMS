import assert from "node:assert/strict";
import { stableHash } from "@qintopia/domain";

export interface ReconciliationShare {
  fact: string;
  reversal: string;
  allocation: string;
  reversalCommand: string;
  amount: number;
}

export interface ReconciliationPlan {
  operation: string;
  singleAdmin?: true;
  review?: { id: string; initiator: string; session: string };
  property: string;
  order: string;
  version: number;
  contractMinor: number;
  bill: string;
  reference: string;
  billMinor: number;
  shares: ReconciliationShare[];
  // All unrelated collection facts on the order as seen in the approved preview.
  otherFacts: {
    id: string;
    amount: number;
    net: number;
    type: string;
    currency: string;
  }[];
  basis: string;
  database: string;
  login: string;
  subject: string;
  recoveryEvidence: string;
}

export function validatePlan(plan: ReconciliationPlan, approvedDigest: string) {
  assert(/^[a-f0-9]{64}$/.test(approvedDigest) && stableHash(plan) === approvedDigest, "固定计划未封存或摘要不符");
  const positive = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= 2147483647;
  assert(/^[a-zA-Z0-9_-]{1,80}$/.test(plan.operation), "无效操作编号");
  assert(
    [
      plan.property,
      plan.bill,
      plan.order,
      plan.reference,
      plan.basis,
      plan.database,
      plan.login,
      plan.subject,
      plan.recoveryEvidence,
    ].every((value) => typeof value === "string" && value.trim()),
    "缺少固定目标、维护身份或恢复证据",
  );
  assert(positive(plan.version) && positive(plan.contractMinor) && positive(plan.billMinor), "订单版本或金额无效");
  assert(plan.shares.length > 0 && plan.shares.every((share) => positive(share.amount)), "旧分配必须为正数");
  for (const field of ["fact", "allocation", "reversal", "reversalCommand"] as const) {
    const values = plan.shares.map((share) => share[field]);
    assert(
      values.every((value) => typeof value === "string" && value.trim()) && new Set(values).size === values.length,
      "原登记或冲销编号无效",
    );
  }
  assert.equal(
    plan.shares.reduce((sum, share) => sum + share.amount, 0),
    plan.billMinor,
    "旧分配总额与流水金额不符",
  );
  assert(
    plan.otherFacts.every((f) => f.currency === "CNY" && positive(f.amount) && Number.isSafeInteger(f.net)),
    "其他款项无效",
  );
  assert.equal(
    plan.otherFacts.reduce((sum, f) => sum + f.net, 0) + plan.billMinor,
    plan.contractMinor,
    "原单欠款与流水金额不符",
  );
}
