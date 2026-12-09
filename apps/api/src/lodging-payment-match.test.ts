import { describe, expect, it } from "vitest";
import { uniqueReleaseShares } from "./lodging-payment-match.ts";

describe("selecting fully reversed lodging shares by amount", () => {
  const shares = [
    { id: "a", amountMinor: 5800 },
    { id: "b", amountMinor: 3000 },
    { id: "c", amountMinor: 2800 },
  ];

  it("keeps the original order for the unique combination", () => {
    expect(uniqueReleaseShares(shares, 8800)).toEqual(shares.slice(0, 2));
    expect(uniqueReleaseShares(shares, 11600)).toEqual(shares);
  });

  it("rejects both equally valid and missing combinations", () => {
    expect(() => uniqueReleaseShares(shares, 5800)).toThrow();
    expect(() => uniqueReleaseShares(shares, 87)).toThrow();
    expect(() => uniqueReleaseShares([{ amountMinor: 3000 }, { amountMinor: 3000 }], 3000)).toThrow();
  });
});
