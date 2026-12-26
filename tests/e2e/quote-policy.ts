import { expect, type APIRequestContext } from "@playwright/test";
import type { MetaDto } from "../../apps/web/src/types";

// Adding a room publishes a new version, even when the nightly prices are
// unchanged. Use the same dated, published policy selection as the booking UI.
export async function paidQuotePolicyId(request: APIRequestContext, propertyId: string, arrivalDate: string) {
  const response = await request.get("/api/v1/meta");
  expect(response.ok()).toBe(true);
  const { pricingPolicyVersions } = await response.json() as MetaDto;
  const policy = pricingPolicyVersions.filter(p => p.property_id === propertyId && p.status === "PUBLISHED"
    && p.calculation_kind === "DURATION_BAND_TOTAL" && p.stay_type === null
    && p.effective_from !== null && p.effective_from <= arrivalDate
    && (p.effective_until === null || arrivalDate < p.effective_until))
    .sort((a, b) => (b.effective_from ?? "").localeCompare(a.effective_from ?? "")
      || Number(b.code === "MANAGED_ROOM_PRICES") - Number(a.code === "MANAGED_ROOM_PRICES") || b.version - a.version)[0];
  expect(policy, "published policy for " + arrivalDate).toBeDefined();
  return policy!.id;
}
