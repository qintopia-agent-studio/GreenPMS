import { describe, expect, it } from "vitest";
import { stableHash } from "@qintopia/domain";
import { validatePlan, type ReconciliationPlan } from "../../packages/db/src/maintenance/reversed-allocation-plan.ts";

const plan: ReconciliationPlan = {
  operation: "fixture-1",
  property: "site",
  order: "stay",
  version: 2,
  contractMinor: 1900,
  bill: "bill",
  reference: "reference",
  billMinor: 1500,
  shares: [200, 200, 1100].map((amount, i) => ({
    fact: "f" + i,
    allocation: "a" + i,
    reversal: "r" + i,
    reversalCommand: "c" + i,
    amount,
  })),
  otherFacts: [{ id: "cash", type: "COLLECTION", amount: 400, net: 400, currency: "CNY" }],
  basis: "核对原登记和冲销",
  database: "fixture",
  login: "reviewer",
  subject: "reviewer-subject",
  recoveryEvidence: "restore-receipt",
};

describe("sealed reversed-allocation plan", () => {
  it("accepts equal-sized shares and a different number of shares", () => {
    expect(() => validatePlan(plan, stableHash(plan))).not.toThrow();
  });
  it("binds the approval to the order, amounts and historical facts", () => {
    expect(() => validatePlan({ ...plan, order: "other" }, stableHash(plan))).toThrow(/摘要/);
    for (const p of [
      { ...plan, billMinor: 1510 },
      { ...plan, contractMinor: 1910 },
      { ...plan, shares: [plan.shares[0]!, plan.shares[0]!, plan.shares[2]!] },
    ]) {
      expect(() => validatePlan(p, stableHash(p))).toThrow();
    }
  });
});
