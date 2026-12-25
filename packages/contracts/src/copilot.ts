// A read-only suggestion, never a command envelope or a price quote.
export interface ExtensionPlan {
  propertyId: string;
  orderId: string;
  revisionId: string;
  unitId: string;
  room: string;
  from: string;
  to: string;
  reason: string;
}

interface ExtensionSource {
  accessLevel: string;
  allowedActions: readonly { code: string; enabled: boolean }[];
  order: {
    id: string; property_id: string; status: string; stay_type: string; booking_channel_code: string | null;
    member_id: string | null; member_contract_id: string | null; current_revision_id: string | null;
  };
  effectiveArrangement: { businessDate: string; arrivalDate: string; departureDate: string };
  currentSegment: { inventoryUnitId: string };
  pricingRevisions: readonly { id: string; pricing_basis: string; difference_from_policy_minor: number }[];
}

export function extensionEligible(view: ExtensionSource, plan: ExtensionPlan) {
  const { order, effectiveArrangement: stay } = view;
  const revision = view.pricingRevisions.find(r => r.id === plan.revisionId);
  const end = Date.parse(plan.to);
  return view.accessLevel === "WRITE" && order.property_id === plan.propertyId && order.id === plan.orderId
    && order.status === "CHECKED_IN" && order.stay_type === "TRANSIENT" && order.booking_channel_code === "WECOM"
    && !order.member_id && !order.member_contract_id && order.current_revision_id === plan.revisionId
    && revision?.pricing_basis === "POLICY" && revision.difference_from_policy_minor === 0
    && view.currentSegment.inventoryUnitId === plan.unitId && stay.departureDate === plan.from && stay.businessDate <= plan.from
    && Number.isFinite(end) && new Date(end).toISOString().slice(0, 10) === plan.to
    && plan.to > plan.from && end - Date.parse(stay.arrivalDate) <= 366 * 86400000
    && view.allowedActions.some(action => action.code === "EXTEND_STAY" && action.enabled);
}

export function extensionEnd(from: string, nights?: number, departure?: string) {
  if (nights === undefined) return departure;
  if (!Number.isInteger(nights) || nights < 1 || nights > 366) return undefined;
  const date = new Date(Date.parse(from) + nights * 86400000).toISOString().slice(0, 10);
  return departure && date !== departure ? undefined : date;
}
