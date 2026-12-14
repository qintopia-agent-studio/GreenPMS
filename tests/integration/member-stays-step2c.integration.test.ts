import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthPrincipal, CommandEnvelope, ReceiptDto } from "@qintopia/contracts";
import { runtimeDatabaseUrlForTesting } from "../helpers/runtime-database.ts";
import { createDatabase, withPropertyClockForTesting, confirmCommandPreview, createCommandPreview, getMemberView, memberCenterView, propertyLocalToday, type Database } from "@qintopia/db";
import { sql, type Kysely } from "kysely";
import { createQuoteForTesting } from "../../packages/db/src/pricing-service.ts";
import { demo } from "../../packages/db/src/seed.ts";
import { authScope } from "../helpers/auth-principals.ts";
import { resetDatabase } from "../helpers/database.ts";

const databaseUrl = process.env.MEMBER_STAYS_STEP2C_DATABASE_URL
  ?? "postgres://qintopia:qintopia@127.0.0.1:55432/qintopia_member_stays_step2c";

const principal: AuthPrincipal = {
  subjectId: demo.agentSubjectId,
  credentialId: "token_demo_write",
  credentialType: "TOKEN",
  displayName: "Demo Agent",
  ...authScope()
};

const products = {
  sharedSingle: "membership_product_shared_bath_single_v1",
  privateShared: "membership_product_private_bath_shared_v1",
  privateSingle: "membership_product_private_bath_single_v1",
  sharedQuad: "membership_product_shared_bath_quad_v1"
} as const;

let db: Kysely<Database>;
let sequence = 0;
let memberPhoneSequence = 0;

function shiftDate(value: string, days: number): string {
  const date = new Date(`${value}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function metadata(prefix: string) {
  sequence += 1;
  return { idempotencyKey: `${prefix}-${sequence}`, correlationId: `${prefix}-${sequence}` };
}

async function preview(envelope: CommandEnvelope, prefix: string) {
  return createCommandPreview(db, principal, envelope, metadata(`${prefix}-preview`));
}

async function confirm(envelope: CommandEnvelope, prefix: string): Promise<ReceiptDto> {
  const prepared = await preview(envelope, prefix);
  return confirmCommandPreview(db, principal, prepared.preview.previewId, {
    propertyId: demo.propertyId,
    commandType: envelope.commandType,
    confirmation: true,
    expectedEffectHash: prepared.preview.effectHash,
    reason: envelope.commandType === "CREATE_ORDER"
      ? { code: "CREATE_STANDARD_ORDER", note: "" }
      : { code: "STEP_2C_ACCEPTANCE", note: `确认 ${prefix}` }
  }, metadata(`${prefix}-confirm`));
}

async function createMember(memberId: string) {
  memberPhoneSequence += 1;
  await db.insertInto("members").values({
    id: memberId,
    identity_card_number: `STEP2C-${memberId.toUpperCase()}`,
    nickname: `2C ${memberId}`,
    full_name: `2C ${memberId}`,
    phone: `139${String(memberPhoneSequence).padStart(8, "0")}`,
    wechat: `wx-${memberId}`
  }).execute();
  await db.insertInto("member_property_links").values({ member_id: memberId, property_id: demo.propertyId }).execute();
}

async function activateProduct(memberId: string, productId: string, prefix: string) {
  const order = await confirm({
    commandType: "CREATE_MEMBERSHIP_ORDER",
    input: { propertyId: demo.propertyId, memberId, membershipProductId: productId, agreedPriceMinor: productId === products.privateShared ? 280_000 : productId === products.sharedQuad ? 93_600 : productId === products.privateSingle ? 216_000 : 162_000 }
  }, `${prefix}-order`);
  const membershipOrderId = order.result!.membershipOrderId as string;
  await confirm({
    commandType: "RECORD_MEMBERSHIP_PAYMENT",
    input: { propertyId: demo.propertyId, membershipOrderId, amountMinor: 1, transactionReference: `WX-${prefix}` }
  }, `${prefix}-payment`);
  const activation = await confirm({
    commandType: "ACTIVATE_MEMBERSHIP_ORDER",
    input: { propertyId: demo.propertyId, membershipOrderId }
  }, `${prefix}-activation`);
  return {
    membershipOrderId,
    contractId: activation.result!.contractId as string,
    lotId: activation.result!.entitlementLotId as string
  };
}

async function insertLegacyActiveMembershipChain(sourceMembershipOrderId: string, prefix: string, validity?: { from: string; until: string }) {
  const source = await db.selectFrom("membership_orders")
    .selectAll()
    .where("id", "=", sourceMembershipOrderId)
    .executeTakeFirstOrThrow();
  if (!source.valid_from || !source.valid_until) throw new Error("Active fixture membership is missing its validity interval");
  const orderId = `membership_order_step2c_${prefix}`;
  const contractId = `contract_step2c_${prefix}`;
  const lotId = `lot_step2c_${prefix}`;
  await db.insertInto("membership_orders").values({
    id: orderId,
    property_id: source.property_id,
    member_id: source.member_id,
    product_id: source.product_id,
    product_code: source.product_code,
    product_version: source.product_version,
    product_name: source.product_name,
    listed_price_minor: source.listed_price_minor,
    agreed_price_minor: source.agreed_price_minor,
    price_adjustment_minor: source.price_adjustment_minor,
    price_adjustment_reason: source.price_adjustment_reason,
    currency: source.currency,
    entitlement_unit_kind: source.entitlement_unit_kind,
    entitlement_units: source.entitlement_units,
    allowed_room_type_code: source.allowed_room_type_code,
    allowed_room_type_codes: source.allowed_room_type_codes,
    allowed_inventory_kind: source.allowed_inventory_kind,
    status: "DRAFT",
    activated_at: null,
    valid_from: null,
    valid_until: null,
    contract_id: null,
    entitlement_lot_id: null,
    version: 1,
    created_by_command_id: source.created_by_command_id,
    activated_by_command_id: null
  }).execute();
  await db.insertInto("member_contracts").values({
    id: contractId,
    property_id: source.property_id,
    member_id: source.member_id,
    member_name: `Legacy ${prefix}`,
    status: "ACTIVE",
    valid_from: validity?.from ?? source.valid_from,
    valid_until: validity?.until ?? source.valid_until,
    version: 1,
    membership_order_id: orderId
  }).execute();
  await db.insertInto("entitlement_lots").values({
    id: lotId,
    contract_id: contractId,
    unit_kind: source.entitlement_unit_kind,
    total_units: source.entitlement_units,
    expires_on: validity?.until ?? source.valid_until,
    version: 1
  }).execute();
  await db.updateTable("membership_orders").set({
    status: "ACTIVE",
    activated_at: new Date(),
    valid_from: validity?.from ?? source.valid_from,
    valid_until: validity?.until ?? source.valid_until,
    contract_id: contractId,
    entitlement_lot_id: lotId,
    version: 2,
    activated_by_command_id: source.activated_by_command_id
  }).where("id", "=", orderId).execute();
}

async function unitId(code: string) {
  return (await db.selectFrom("inventory_units").select("id").where("property_id", "=", demo.propertyId).where("code", "=", code).executeTakeFirstOrThrow()).id;
}

async function roomForType(type: string) {
  return (await db.selectFrom("inventory_units").select("id").where("property_id", "=", demo.propertyId).where("room_type_code", "=", type).where("kind", "=", "ROOM").where("active", "=", true).executeTakeFirstOrThrow()).id;
}

async function memberQuote(memberId: string, inventoryUnitId: string, arrivalDate: string, departureDate: string) {
  return createQuoteForTesting(db, {
    propertyId: demo.propertyId,
    inventoryUnitId,
    arrivalDate,
    departureDate,
    pricingPolicyVersionId: demo.publicPricingPolicyId,
    memberId
  });
}

async function createStay(quoteId: string, prefix: string) {
  return confirm({
    commandType: "CREATE_ORDER",
    input: {
      propertyId: demo.propertyId,
      quoteId,
      primaryGuest: { fullName: `住客 ${prefix}`, nickname: `住客 ${prefix}` }
    }
  }, `${prefix}-stay`);
}

beforeEach(async () => {
  db = await resetDatabase(databaseUrl);
});

afterEach(async () => {
  await db.destroy();
});

describe("step 2C member balances and stays", () => {
  it("renews only after final consumption, preserves history and serializes competing paid drafts", async () => {
    const memberId = "member_renewal";
    const propertyId = demo.propertyId;
    const today = await propertyLocalToday(db, propertyId);
    await createMember(memberId);
    const old = await activateProduct(memberId, products.sharedSingle, "old-card");
    await confirm({ commandType: "CORRECT_MEMBER_ENTITLEMENT_BALANCE", input: {
      propertyId, entitlementLotId: old.lotId, expectedAvailableBalance: 30, targetAvailableBalance: 1, adjustmentReason: "测试最后一晚"
    } }, "last-night");
    const drafts: CommandEnvelope[] = [];
    for (const prefix of ["first", "second"]) {
      const order = await confirm({ commandType: "CREATE_MEMBERSHIP_ORDER", input: {
        propertyId, memberId, membershipProductId: products.sharedSingle, agreedPriceMinor: 60000, priceAdjustmentReason: "单笔特价"
      } }, prefix);
      const membershipOrderId = order.result!.membershipOrderId as string;
      await confirm({ commandType: "RECORD_MEMBERSHIP_PAYMENT", input: {
        propertyId, membershipOrderId, amountMinor: 60000, transactionReference: "renew-" + prefix
      } }, prefix + "-payment");
      drafts.push({ commandType: "ACTIVATE_MEMBERSHIP_ORDER", input: { propertyId, membershipOrderId } });
    }
    await expect(preview(drafts[0]!, "positive")).rejects.toMatchObject({ code: "ENTITLEMENT_CONFLICT" });
    const quote = await memberQuote(memberId, await unitId("D01"), today, shiftDate(today, 1));
    const stay = await createStay(quote.quoteId, "last");
    await expect(preview(drafts[0]!, "held")).rejects.toThrow(/冻结/);
    await confirm({ commandType: "CHECK_IN", input: { propertyId, orderId: stay.result!.orderId } }, "consume");
    await expect(preview(drafts[0]!, "in-house")).rejects.toThrow(/先办理退房/);
    const tomorrow = shiftDate(today, 1);
    await withPropertyClockForTesting(new Date(`${tomorrow}T04:00:00Z`), async () => {
      const checkout = await confirm({ commandType: "CHECK_OUT", input: { propertyId, orderId: stay.result!.orderId } }, "checkout");
      expect(checkout.businessCommitted).toBe(true);
    });
    const before = await memberCenterView(db, propertyId, memberId);
    const owner = db;
    db = createDatabase(runtimeDatabaseUrlForTesting(databaseUrl));
    try {
      await expect(db.updateTable("membership_orders").set({ status: "EXHAUSTED", version: sql`version + 1` })
        .where("id", "=", old.membershipOrderId).execute()).rejects.toMatchObject({ code: "23514" });
      await withPropertyClockForTesting(new Date(`${tomorrow}T04:00:00Z`), async () => {
        const prepared = await Promise.all(drafts.map((draft, i) => preview(draft, "renew-" + i)));
        const results = await Promise.all(prepared.map(({ preview: plan }, i) =>
          confirmCommandPreview(db, principal, plan.previewId, {
            propertyId, commandType: "ACTIVATE_MEMBERSHIP_ORDER", confirmation: true,
            expectedEffectHash: plan.effectHash, reason: { code: "RENEW", note: "确认续购" }
          }, metadata("confirm-renew-" + i))));
        expect(results.filter(r => r.businessCommitted)).toHaveLength(1);
        expect(results.find(r => r.businessCommitted)?.result).toMatchObject({
          exhaustedOrderId: old.membershipOrderId, validFrom: tomorrow, entitlementUnits: 30
        });
        const after = await memberCenterView(db, propertyId, memberId);
        expect(after.history).toEqual(before.history);
        expect(after.cards.map(c => c.status).sort()).toEqual(["ACTIVE", "EXHAUSTED", "PENDING"]);
        expect(after.cards.find(c => c.status === "EXHAUSTED")).toMatchObject({ available: 0, startsOn: today, reminderDates: [] });
        expect(after.cards.find(c => c.status === "ACTIVE")?.available).toBe(30);
        const supplement = await confirm({ commandType: "RECORD_MEMBERSHIP_PAYMENT", input: {
          propertyId, membershipOrderId: old.membershipOrderId, amountMinor: 161999, transactionReference: "old-card-balance"
        } }, "old-card-balance");
        expect(supplement.businessCommitted).toBe(true);
        const next = await memberQuote(memberId, await unitId("D04"), shiftDate(today, 2), shiftDate(today, 3));
        expect((await createStay(next.quoteId, "new-card")).businessCommitted).toBe(true);
        expect((await getMemberView(db, propertyId, memberId)).availableBalance.ROOM_NIGHT).toBe(29);
      });
    } finally {
      await db.destroy();
      db = owner;
    }
  });

  it("shares one thirty-night lot across private standard and king stays and releases cancelled holds", async () => {
    const memberId = "member_shared_private_bath";
    await createMember(memberId);
    const membership = await activateProduct(memberId, products.privateShared, "private-shared");
    const snapshot = await db.selectFrom("membership_orders").selectAll().where("id", "=", membership.membershipOrderId).executeTakeFirstOrThrow();
    expect(snapshot.allowed_room_type_codes).toEqual(["private_bath_standard", "private_bath_king"]);
    const today = await propertyLocalToday(db, demo.propertyId);
    const standard = await db.selectFrom("inventory_units").select("id").where("property_id", "=", demo.propertyId).where("room_type_code", "=", "private_bath_standard").where("kind", "=", "ROOM").where("active", "=", true).executeTakeFirstOrThrow();
    const king = await db.selectFrom("inventory_units").select("id").where("property_id", "=", demo.propertyId).where("room_type_code", "=", "private_bath_king").where("kind", "=", "ROOM").where("active", "=", true).executeTakeFirstOrThrow();
    const first = await memberQuote(memberId, standard.id, shiftDate(today, 5), shiftDate(today, 10));
    const firstStay = await createStay(first.quoteId, "shared-standard");
    const second = await memberQuote(memberId, king.id, shiftDate(today, 10), shiftDate(today, 13));
    await createStay(second.quoteId, "shared-king");
    let view = await getMemberView(db, demo.propertyId, memberId);
    expect(view.lots).toHaveLength(1);
    expect(view.availableBalance).toEqual({ ROOM_NIGHT: 22, BED_NIGHT: 0 });
    const coverage = await db.selectFrom("coverage_items").selectAll().where("lot_id", "=", membership.lotId).execute();
    expect(coverage).toHaveLength(8);
    expect(new Set(coverage.map((item) => item.contract_id))).toEqual(new Set([membership.contractId]));
    await expect(db.updateTable("membership_orders").set({ allowed_room_type_codes: ["shared_bath_single"] }).where("id", "=", membership.membershipOrderId).execute()).rejects.toThrow();
    await expect(memberQuote(memberId, await unitId("D01"), shiftDate(today, 15), shiftDate(today, 16))).rejects.toMatchObject({ code: "ENTITLEMENT_CONFLICT" });
    await confirm({ commandType: "CANCEL_ORDER", input: { propertyId: demo.propertyId, orderId: firstStay.result!.orderId as string } }, "shared-cancel");
    view = await getMemberView(db, demo.propertyId, memberId);
    expect(view.availableBalance.ROOM_NIGHT).toBe(27);
  });

  it("pages an entire month of entitlement activity without exposing internal fact identifiers or accepting another member's page", async () => {
    const member = "member_portal_history", other = "member_portal_other";
    await createMember(member);
    await createMember(other);
    await activateProduct(member, products.sharedSingle, "portal-history");
    const arrival = await propertyLocalToday(db, demo.propertyId);
    const quote = await memberQuote(member, await unitId("D01"), arrival, shiftDate(arrival, 28));
    await createStay(quote.quoteId, "portal-history");
    const first = await memberCenterView(db, demo.propertyId, member);
    expect(first.history).toHaveLength(25);
    expect(first.next).toMatch(/^[0-9a-f]{64}$/);
    const rest = await memberCenterView(db, demo.propertyId, member, first.next!);
    expect(rest.history).toHaveLength(3);
    expect(rest.next).toBeNull();
    expect(new Set([...first.history, ...rest.history].map(row => row.serviceDate)).size).toBe(28);
    await expect(memberCenterView(db, demo.propertyId, other, first.next!)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("moves a checked-in shared membership to the other applicable type without consuming any night twice", async () => {
    const memberId = "member_shared_private_move";
    await createMember(memberId);
    const realToday = await propertyLocalToday(db, demo.propertyId);
    const membership = await activateProduct(memberId, products.privateShared, "shared-move");
    await insertLegacyActiveMembershipChain(membership.membershipOrderId, "expired-shared", { from: shiftDate(realToday, -400), until: shiftDate(realToday, -35) });
    await insertLegacyActiveMembershipChain(membership.membershipOrderId, "future-shared", { from: shiftDate(realToday, 800), until: shiftDate(realToday, 1165) });
    const today = await propertyLocalToday(db, demo.propertyId);
    const standard = await roomForType("private_bath_standard");
    const king = await roomForType("private_bath_king");
    const quote = await memberQuote(memberId, standard, today, shiftDate(today, 3));
    const stay = await createStay(quote.quoteId, "shared-move");
    const orderId = stay.result!.orderId as string;
    await confirm({ commandType: "CHECK_IN", input: { propertyId: demo.propertyId, orderId } }, "shared-move-in");
    const before = await db.selectFrom("entitlement_ledger").selectAll().where("order_id", "=", orderId).execute();
    const move = await confirm({ commandType: "MOVE_UNIT", input: { propertyId: demo.propertyId, orderId, newInventoryUnitId: king, effectiveDate: shiftDate(today, 1) } }, "shared-move-king");
    expect(move.businessCommitted, JSON.stringify(move.error)).toBe(true);
    const after = await db.selectFrom("entitlement_ledger").selectAll().where("order_id", "=", orderId).execute();
    expect(after).toEqual(before);
    expect((await getMemberView(db, demo.propertyId, memberId)).lotBalances.find((lot) => lot.lotId === membership.lotId)?.availableUnits).toBe(27);
    const extended = await confirm({ commandType: "EXTEND_STAY", input: { propertyId: demo.propertyId, orderId, newDepartureDate: shiftDate(today, 4) } }, "shared-move-extend");
    expect(extended.businessCommitted, JSON.stringify(extended.error)).toBe(true);
    expect((await getMemberView(db, demo.propertyId, memberId)).lotBalances.find((lot) => lot.lotId === membership.lotId)?.availableUnits).toBe(26);
    expect(await db.selectFrom("coverage_items").select("id").where("lot_id", "=", membership.lotId).where("status", "=", "CONSUMED").execute()).toHaveLength(4);
  });

  it("seeds only formally classified demo entitlements", async () => {
    const view = await getMemberView(db, demo.propertyId, demo.memberId);
    const membership = view.membershipOrders.find(({ order }) => order.id === demo.membershipOrderId);

    expect(view.lots.map((lot) => lot.id)).toEqual([demo.roomLotId]);
    expect(view.availableBalance).toEqual({ ROOM_NIGHT: 2, BED_NIGHT: 0 });
    expect(view.membershipOrders.map(({ order }) => order.entitlement_lot_id)).toEqual([demo.roomLotId]);
    expect(membership).toMatchObject({
      order: { status: "ACTIVE", agreed_price_minor: 162_000 },
      paymentTotalMinor: 162_000,
      paymentDifferenceMinor: 0
    });
    expect(membership?.paymentFacts).toEqual([
      expect.objectContaining({
        fact_type: "COLLECTION",
        amount_minor: 162_000,
        net_effect_minor: 162_000,
        transaction_reference: "DEMO-WECOM-20260101-001"
      })
    ]);
  });

  it("derives the displayed balance from Lot/Ledger and corrects to a target balance by appending ADJUST", async () => {
    const memberId = "member_step2c_balance";
    await createMember(memberId);
    const membership = await activateProduct(memberId, products.sharedSingle, "balance");
    expect((await getMemberView(db, demo.propertyId, memberId)).availableBalance).toEqual({ ROOM_NIGHT: 30, BED_NIGHT: 0 });

    const envelope: CommandEnvelope = {
      commandType: "CORRECT_MEMBER_ENTITLEMENT_BALANCE",
      input: {
        propertyId: demo.propertyId,
        entitlementLotId: membership.lotId,
        expectedAvailableBalance: 30,
        targetAvailableBalance: 7,
        adjustmentReason: "人工验收把可住宿余额更正为 7 间夜"
      }
    };
    const prepared = await preview(envelope, "target-balance");
    expect(prepared.preview.effect).toMatchObject({ availableBefore: 30, availableAfter: 7, quantityDelta: -23 });
    const receipt = await confirmCommandPreview(db, principal, prepared.preview.previewId, {
      propertyId: demo.propertyId,
      commandType: envelope.commandType,
      confirmation: true,
      expectedEffectHash: prepared.preview.effectHash,
      reason: { code: "STEP_2C_BALANCE", note: "确认目标余额" }
    }, metadata("target-balance-confirm"));
    expect(receipt).toMatchObject({ businessCommitted: true, result: { availableBefore: 30, availableAfter: 7, quantityDelta: -23 } });

    const view = await getMemberView(db, demo.propertyId, memberId);
    expect(view.availableBalance.ROOM_NIGHT).toBe(7);
    expect(view.ledger).toEqual(expect.arrayContaining([
      expect.objectContaining({ lot_id: membership.lotId, entry_type: "ADJUST", quantity_delta: -23, reason: "人工验收把可住宿余额更正为 7 间夜" })
    ]));
    await expect(preview({
      ...envelope,
      input: { ...envelope.input, expectedAvailableBalance: 30, targetAvailableBalance: 5 }
    }, "stale-target-balance")).rejects.toMatchObject({ code: "AGGREGATE_VERSION_CONFLICT" });
  });

  it("enforces all three product mappings and rejects whole-room or mismatched inventory with zero writes", async () => {
    const today = await propertyLocalToday(db, demo.propertyId);
    const arrival = shiftDate(today, 5);
    const departure = shiftDate(today, 7);
    const sharedMember = "member_step2c_shared";
    const privateMember = "member_step2c_private";
    const quadMember = "member_step2c_quad";
    await createMember(sharedMember);
    await createMember(privateMember);
    await createMember(quadMember);
    await activateProduct(sharedMember, products.sharedSingle, "shared");
    await activateProduct(privateMember, products.privateSingle, "private");
    await activateProduct(quadMember, products.sharedQuad, "quad");
    const d01 = await unitId("D01");
    const b01 = await unitId("B01");
    const bed101a = await unitId("101-A");
    const room101 = await unitId("101");

    expect((await memberQuote(sharedMember, d01, arrival, departure)).coverageSet).toHaveLength(2);
    expect((await memberQuote(privateMember, b01, arrival, departure)).coverageSet).toHaveLength(2);
    expect((await memberQuote(quadMember, bed101a, arrival, departure)).coverageSet).toHaveLength(2);
    const quoteCount = await db.selectFrom("quotes").select(({ fn }) => fn.countAll<number>().as("count")).executeTakeFirstOrThrow();
    const ledgerCount = await db.selectFrom("entitlement_ledger").select(({ fn }) => fn.countAll<number>().as("count")).executeTakeFirstOrThrow();
    await expect(memberQuote(sharedMember, b01, arrival, departure)).rejects.toMatchObject({ code: "ENTITLEMENT_CONFLICT" });
    await expect(memberQuote(quadMember, room101, arrival, departure)).rejects.toMatchObject({ code: "ENTITLEMENT_CONFLICT" });
    expect(Number((await db.selectFrom("quotes").select(({ fn }) => fn.countAll<number>().as("count")).executeTakeFirstOrThrow()).count)).toBe(Number(quoteCount.count));
    expect(Number((await db.selectFrom("entitlement_ledger").select(({ fn }) => fn.countAll<number>().as("count")).executeTakeFirstOrThrow()).count)).toBe(Number(ledgerCount.count));
  });

  it("prices partial and zero coverage with daily P1 cash, and fails closed on two usable matching Lots", async () => {
    const today = await propertyLocalToday(db, demo.propertyId);
    const arrival = shiftDate(today, 10);
    const memberId = "member_step2c_partial";
    await createMember(memberId);
    const membership = await activateProduct(memberId, products.sharedSingle, "partial");
    await confirm({
      commandType: "CORRECT_MEMBER_ENTITLEMENT_BALANCE",
      input: { propertyId: demo.propertyId, entitlementLotId: membership.lotId, expectedAvailableBalance: 30, targetAvailableBalance: 2, adjustmentReason: "部分覆盖测试" }
    }, "partial-balance");
    const d01 = await unitId("D01");
    const partial = await memberQuote(memberId, d01, arrival, shiftDate(arrival, 4));
    expect(partial.coverageSet.map((item) => item.serviceDate)).toEqual([arrival, shiftDate(arrival, 1)]);
    expect(partial.cashLines).toHaveLength(2);
    expect(partial.cashRemainder.minorUnits).toBe(26_000);

    await confirm({
      commandType: "CORRECT_MEMBER_ENTITLEMENT_BALANCE",
      input: { propertyId: demo.propertyId, entitlementLotId: membership.lotId, expectedAvailableBalance: 2, targetAvailableBalance: 0, adjustmentReason: "零余额测试" }
    }, "zero-balance");
    const zero = await memberQuote(memberId, d01, arrival, shiftDate(arrival, 3));
    expect(zero.coverageSet).toEqual([]);
    expect(zero.cashLines).toHaveLength(3);
    expect(zero.cashRemainder.minorUnits).toBe(39_000);
    expect(zero.memberId).toBe(memberId);

    await insertLegacyActiveMembershipChain(membership.membershipOrderId, "ambiguous_a");
    await insertLegacyActiveMembershipChain(membership.membershipOrderId, "ambiguous_b");
    await expect(memberQuote(memberId, d01, arrival, shiftDate(arrival, 2))).rejects.toMatchObject({
      code: "ENTITLEMENT_CONFLICT",
      message: expect.stringContaining("多份权益")
    });
  });

  it("rejects a booking channel on member stays without writing an order, coverage, or ledger entry", async () => {
    const today = await propertyLocalToday(db, demo.propertyId);
    const memberId = "member_step2c_channel_guard";
    await createMember(memberId);
    await activateProduct(memberId, products.sharedSingle, "channel-guard");
    const quote = await memberQuote(memberId, await unitId("D01"), shiftDate(today, 15), shiftDate(today, 17));
    const countsBefore = await Promise.all([
      db.selectFrom("orders").select(({ fn }) => fn.countAll<number>().as("count")).executeTakeFirstOrThrow(),
      db.selectFrom("coverage_items").select(({ fn }) => fn.countAll<number>().as("count")).executeTakeFirstOrThrow(),
      db.selectFrom("entitlement_ledger").select(({ fn }) => fn.countAll<number>().as("count")).executeTakeFirstOrThrow()
    ]);

    await expect(preview({
      commandType: "CREATE_ORDER",
      input: {
        propertyId: demo.propertyId,
        quoteId: quote.quoteId,
        primaryGuest: { fullName: "会员渠道绕过测试", nickname: "渠道绕过" },
        bookingChannelCode: "WECOM"
      }
    }, "member-channel-rejected")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: "会员住宿不应填写订单来源渠道或渠道订单号"
    });

    const countsAfter = await Promise.all([
      db.selectFrom("orders").select(({ fn }) => fn.countAll<number>().as("count")).executeTakeFirstOrThrow(),
      db.selectFrom("coverage_items").select(({ fn }) => fn.countAll<number>().as("count")).executeTakeFirstOrThrow(),
      db.selectFrom("entitlement_ledger").select(({ fn }) => fn.countAll<number>().as("count")).executeTakeFirstOrThrow()
    ]);
    expect(countsAfter.map(({ count }) => Number(count))).toEqual(countsBefore.map(({ count }) => Number(count)));
  });

  it("holds on reservation, consumes on check-in, and releases only HELD coverage before arrival", async () => {
    const today = await propertyLocalToday(db, demo.propertyId);
    const checkedInArrival = today;
    const checkedInDeparture = shiftDate(checkedInArrival, 2);
    const cancelledArrival = shiftDate(today, 20);
    const cancelledDeparture = shiftDate(cancelledArrival, 2);
    const d01 = await unitId("D01");
    const d04 = await unitId("D04");

    const checkedInMember = "member_step2c_checked_in";
    await createMember(checkedInMember);
    const checkedInMembership = await activateProduct(checkedInMember, products.sharedSingle, "checked-in");
    const checkedInQuote = await memberQuote(checkedInMember, d01, checkedInArrival, checkedInDeparture);
    const checkedIn = await createStay(checkedInQuote.quoteId, "checked-in");
    const checkedInOrderId = checkedIn.result!.orderId as string;
    const beforeCheckIn = await memberCenterView(db, demo.propertyId, checkedInMember);
    expect(beforeCheckIn.cards[0]).toMatchObject({ available: 28, held: 2 });
    expect(beforeCheckIn.history.map(row => [row.action, row.quantity])).toEqual([["预订预留", 1], ["预订预留", 1]]);
    expect(await db.selectFrom("orders").select(["member_id", "booking_channel_code", "channel_order_reference"]).where("id", "=", checkedInOrderId).executeTakeFirstOrThrow()).toEqual({
      member_id: checkedInMember,
      booking_channel_code: null,
      channel_order_reference: null
    });
    expect(await db.selectFrom("coverage_items").select("status").where("order_id", "=", checkedInOrderId).execute()).toEqual([{ status: "HELD" }, { status: "HELD" }]);
    await confirm({ commandType: "CHECK_IN", input: { propertyId: demo.propertyId, orderId: checkedInOrderId } }, "check-in");
    expect(await db.selectFrom("coverage_items").select("status").where("order_id", "=", checkedInOrderId).execute()).toEqual([{ status: "CONSUMED" }, { status: "CONSUMED" }]);
    expect((await getMemberView(db, demo.propertyId, checkedInMember)).lotBalances).toContainEqual({ lotId: checkedInMembership.lotId, unitKind: "ROOM_NIGHT", availableUnits: 28 });

    const afterCheckIn = await memberCenterView(db, demo.propertyId, checkedInMember);
    expect(afterCheckIn.cards[0]).toMatchObject({ available: 28, held: 0 });
    expect(afterCheckIn.history.filter(row => row.action === "入住核销").map(row => row.quantity)).toEqual([1, 1]);

    const cancelledMember = "member_step2c_cancelled";
    await createMember(cancelledMember);
    const cancelledMembership = await activateProduct(cancelledMember, products.sharedSingle, "cancelled");
    const cancelledQuote = await memberQuote(cancelledMember, d04, cancelledArrival, cancelledDeparture);
    const cancelled = await createStay(cancelledQuote.quoteId, "cancelled");
    const cancelledOrderId = cancelled.result!.orderId as string;
    await confirm({ commandType: "CANCEL_ORDER", input: { propertyId: demo.propertyId, orderId: cancelledOrderId } }, "cancel-before-arrival");
    expect(await db.selectFrom("coverage_items").select("status").where("order_id", "=", cancelledOrderId).execute()).toEqual([{ status: "RELEASED" }, { status: "RELEASED" }]);
    const afterCancel = await memberCenterView(db, demo.propertyId, cancelledMember);
    expect(afterCancel.cards[0]).toMatchObject({ available: 30, held: 0 });
    expect(afterCancel.history.filter(row => row.action === "预留释放").map(row => row.quantity)).toEqual([1, 1]);
    expect((await getMemberView(db, demo.propertyId, cancelledMember)).lotBalances).toContainEqual({ lotId: cancelledMembership.lotId, unitKind: "ROOM_NIGHT", availableUnits: 30 });
  });

  it("refreshes a zero-coverage member stay through an ordinary reprice after audited balance replenishment", async () => {
    const today = await propertyLocalToday(db, demo.propertyId);
    const arrival = shiftDate(today, 30);
    const departure = shiftDate(arrival, 2);
    const memberId = "member_step2c_refresh";
    await createMember(memberId);
    const depleted = await activateProduct(memberId, products.sharedSingle, "refresh-depleted");
    await confirm({
      commandType: "CORRECT_MEMBER_ENTITLEMENT_BALANCE",
      input: { propertyId: demo.propertyId, entitlementLotId: depleted.lotId, expectedAvailableBalance: 30, targetAvailableBalance: 0, adjustmentReason: "先建立零余额住宿" }
    }, "refresh-deplete");
    const d01 = await unitId("D01");
    const zeroQuote = await memberQuote(memberId, d01, arrival, departure);
    expect(zeroQuote.coverageSet).toEqual([]);
    const stay = await createStay(zeroQuote.quoteId, "refresh-zero");
    const orderId = stay.result!.orderId as string;
    expect((await db.selectFrom("orders").select(["member_id", "member_contract_id"]).where("id", "=", orderId).executeTakeFirstOrThrow()).member_id).toBe(memberId);

    await confirm({
      commandType: "CORRECT_MEMBER_ENTITLEMENT_BALANCE",
      input: {
        propertyId: demo.propertyId,
        entitlementLotId: depleted.lotId,
        expectedAvailableBalance: 0,
        targetAvailableBalance: 30,
        adjustmentReason: "核对后补足原会员合同权益"
      }
    }, "refresh-replenish");
    const refreshed = await confirm({
      commandType: "REPRICE_ORDER",
      input: { propertyId: demo.propertyId, orderId, targetCurrentContractAmountMinor: 0 }
    }, "refresh-coverage-through-reprice");
    expect(refreshed.businessCommitted).toBe(true);
    const coverage = await db.selectFrom("coverage_items").selectAll().where("order_id", "=", orderId).orderBy("service_date").execute();
    expect(coverage).toHaveLength(2);
    expect(new Set(coverage.map((item) => item.contract_id))).toEqual(new Set([depleted.contractId]));
    expect(new Set(coverage.map((item) => item.lot_id))).toEqual(new Set([depleted.lotId]));
    expect(await db.selectFrom("entitlement_ledger").select("entry_type").where("order_id", "=", orderId).execute()).toEqual([{ entry_type: "HOLD" }, { entry_type: "HOLD" }]);
    expect(await db.selectFrom("pricing_revisions")
      .select("pricing_basis")
      .where("order_id", "=", orderId)
      .orderBy("revision_no")
      .execute()).toEqual([
      { pricing_basis: "MEMBER_ENTITLEMENT" },
      { pricing_basis: "MEMBER_ENTITLEMENT" }
    ]);
  });

  it.each([products.sharedSingle, products.privateShared])("serializes two stays competing for the final night of %s", async (productId) => {
    const today = await propertyLocalToday(db, demo.propertyId);
    const arrival = shiftDate(today, 40);
    const departure = shiftDate(arrival, 1);
    const memberId = "member_step2c_last_night";
    await createMember(memberId);
    const membership = await activateProduct(memberId, productId, "last-night");
    await confirm({
      commandType: "CORRECT_MEMBER_ENTITLEMENT_BALANCE",
      input: { propertyId: demo.propertyId, entitlementLotId: membership.lotId, expectedAvailableBalance: 30, targetAvailableBalance: 1, adjustmentReason: "并发只保留最后一间夜" }
    }, "last-night-balance");
    const [d01, d04] = await Promise.all(productId === products.privateShared ? [roomForType("private_bath_standard"), roomForType("private_bath_king")] : [unitId("D01"), unitId("D04")]);
    const [quoteA, quoteB] = await Promise.all([
      memberQuote(memberId, d01, arrival, departure),
      memberQuote(memberId, d04, arrival, departure)
    ]);
    const [previewA, previewB] = await Promise.all([
      preview({ commandType: "CREATE_ORDER", input: { propertyId: demo.propertyId, quoteId: quoteA.quoteId, primaryGuest: { fullName: "并发甲", nickname: "甲" } } }, "last-night-a"),
      preview({ commandType: "CREATE_ORDER", input: { propertyId: demo.propertyId, quoteId: quoteB.quoteId, primaryGuest: { fullName: "并发乙", nickname: "乙" } } }, "last-night-b")
    ]);
    const confirmation = (prepared: Awaited<ReturnType<typeof preview>>, label: string) => confirmCommandPreview(db, principal, prepared.preview.previewId, {
      propertyId: demo.propertyId,
      commandType: "CREATE_ORDER",
      confirmation: true,
      expectedEffectHash: prepared.preview.effectHash,
      reason: { code: "CREATE_STANDARD_ORDER", note: "" }
    }, metadata(`${label}-confirm`));
    const results = await Promise.all([confirmation(previewA, "last-night-a"), confirmation(previewB, "last-night-b")]);
    expect(results.filter((result) => result.businessCommitted)).toHaveLength(1);
    expect(results.filter((result) => !result.businessCommitted)).toEqual([
      expect.objectContaining({ executionStatus: "NOT_EXECUTED", error: expect.objectContaining({ code: "PREVIEW_STALE" }) })
    ]);
    expect(await db.selectFrom("coverage_items").select("id").execute()).toHaveLength(1);
    expect(await db.selectFrom("entitlement_ledger").select("fact_id").where("lot_id", "=", membership.lotId).where("entry_type", "=", "HOLD").execute()).toHaveLength(1);
    expect((await getMemberView(db, demo.propertyId, memberId)).lotBalances).toContainEqual({ lotId: membership.lotId, unitKind: "ROOM_NIGHT", availableUnits: 0 });
  });
});
