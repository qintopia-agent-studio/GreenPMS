import { loadDashboardMembership } from "../../packages/db/src/dashboard-membership.ts";
import { buildServer } from "../../apps/api/src/server.ts";
import { conversionPreviewHasEvidence, conversionReceiptHasEvidence, u1PreviewHasBusinessEvidence } from "../../apps/web/src/ui.tsx";
import { classifyDashboardMoney } from "../../packages/domain/src/dashboard-metrics.ts";
import { loadDashboardMoney } from "../../packages/db/src/dashboard-money.ts";
import { runtimeDatabaseUrlForTesting } from "../helpers/runtime-database.ts";
import { hasTemporaryOtherRoomMemberChainEvidence } from "../../packages/db/src/orders.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthPrincipal, CommandEnvelope, ReceiptDto } from "@qintopia/contracts";
import {
  createDatabase,
  confirmCommandPreview,
  createCommandPreview,
  getOrderView,
  databaseReady,
  propertyLocalToday,
  withPropertyClockForTesting,
  type Database
} from "@qintopia/db";
import { sql, type Kysely, type Transaction } from "kysely";
import { createQuoteForTesting } from "../../packages/db/src/pricing-service.ts";
import { demo } from "../../packages/db/src/seed.ts";
import { authScope } from "../helpers/auth-principals.ts";
import { resetDatabase } from "../helpers/database.ts";

const databaseUrl = process.env.STAY_COLLECTION_MEMBERSHIP_CONVERSION_DATABASE_URL
  ?? "postgres://qintopia:qintopia@127.0.0.1:55432/qintopia_stay_collection_membership_conversion";

const principal: AuthPrincipal = {
  subjectId: demo.agentSubjectId,
  credentialId: "token_demo_write",
  credentialType: "TOKEN",
  displayName: "Demo Agent",
  ...authScope()
};
const ordinaryCommandGrants = principal.propertyCommandGrants.get(demo.propertyId)!;

const products = {
  sharedSingle: "membership_product_shared_bath_single_v1",
  privateSingle: "membership_product_private_bath_single_v1"
} as const;

const stayDates = {
  arrival: "2026-09-01",
  departure: "2026-09-08"
} as const;

let db: Kysely<Database>;
let sequence = 0;

function metadata(prefix: string) {
  sequence += 1;
  return { idempotencyKey: `${prefix}-${sequence}`, correlationId: `${prefix}-${sequence}` };
}

function serviceDates(arrivalDate: string, departureDate: string): string[] {
  const dates: string[] = [];
  const current = new Date(`${arrivalDate}T00:00:00.000Z`);
  const end = new Date(`${departureDate}T00:00:00.000Z`);
  while (current < end) {
    dates.push(current.toISOString().slice(0, 10));
    current.setUTCDate(current.getUTCDate() + 1);
  }
  return dates;
}

function shiftDate(value: string, days: number): string {
  const date = new Date(`${value}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

async function preview(envelope: CommandEnvelope, prefix: string) {
  return createCommandPreview(db, principal, envelope, metadata(`${prefix}-preview`));
}

async function writableOrderView(orderId: string) {
  return getOrderView(db, orderId, "WRITE", ordinaryCommandGrants);
}

async function confirmPrepared(envelope: CommandEnvelope, prepared: Awaited<ReturnType<typeof preview>>, prefix: string): Promise<ReceiptDto> {
  return confirmCommandPreview(db, principal, prepared.preview.previewId, {
    propertyId: envelope.input.propertyId as string,
    commandType: envelope.commandType,
    confirmation: true,
    expectedEffectHash: prepared.preview.effectHash,
    reason: envelope.commandType === "CREATE_ORDER"
      ? { code: "CREATE_STANDARD_ORDER", note: "" }
      : { code: "STAGE47_ACCEPTANCE", note: `Stage 47 ${envelope.commandType} acceptance` }
  }, metadata(`${prefix}-confirm`));
}

async function execute(envelope: CommandEnvelope, prefix: string): Promise<ReceiptDto> {
  const prepared = await preview(envelope, prefix);
  const receipt = await confirmPrepared(envelope, prepared, prefix);
  if (!receipt.businessCommitted) {
    throw new Error(`${envelope.commandType} failed: ${JSON.stringify(receipt.error)}`);
  }
  return receipt;
}

async function createMember(identityCardNumber: string, prefix: string): Promise<string> {
  const receipt = await execute({
    commandType: "CREATE_MEMBER",
    input: {
      propertyId: demo.propertyId,
      fullName: `Stage 47 Member ${prefix}`,
      nickname: `Stage47 ${prefix}`,
      identityCardNumber,
      phone: fixturePhone(prefix),
      wechat: `stage47-${prefix}`
    }
  }, `${prefix}-member`);
  return receipt.result!.memberId as string;
}

function fixturePhone(seed: string): string {
  let hash = 0;
  for (const ch of seed) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return `139${String(hash % 100_000_000).padStart(8, "0")}`;
}

async function createDraftMembershipOrder(memberId: string, prefix: string): Promise<string> {
  const receipt = await execute({
    commandType: "CREATE_MEMBERSHIP_ORDER",
    input: {
      propertyId: demo.propertyId,
      memberId,
      membershipProductId: products.sharedSingle,
      agreedPriceMinor: 162_000
    }
  }, `${prefix}-membership-order`);
  return receipt.result!.membershipOrderId as string;
}

async function recordMembershipPayment(membershipOrderId: string, prefix: string): Promise<string> {
  const receipt = await execute({
    commandType: "RECORD_MEMBERSHIP_PAYMENT",
    input: {
      propertyId: demo.propertyId,
      membershipOrderId,
      amountMinor: 100,
      transactionReference: `WX-STAGE47-${prefix.toUpperCase()}`
    }
  }, `${prefix}-membership-payment`);
  return receipt.result!.paymentFactId as string;
}

async function insertRawConversionExecution(
  commandId: string,
  state: "EXECUTING" | "REJECTED"
): Promise<void> {
  await db.insertInto("command_executions").values({
    id: commandId,
    subject_id: principal.subjectId,
    credential_id: principal.credentialId,
    property_id: demo.propertyId,
    command_type: "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP",
    idempotency_key: commandId,
    request_hash: "f".repeat(64),
    correlation_id: commandId,
    state,
    completed_at: state === "REJECTED" ? new Date() : null
  }).execute();
}

async function insertRawDraftMembershipOrder(options: {
  membershipOrderId: string;
  memberId: string;
  commandId: string;
}, executor: Kysely<Database> | Transaction<Database> = db): Promise<void> {
  await executor.insertInto("membership_orders").values({
    id: options.membershipOrderId,
    property_id: demo.propertyId,
    member_id: options.memberId,
    product_id: products.sharedSingle,
    product_code: "SHARED_BATH_SINGLE_30",
    product_version: 1,
    product_name: "公卫单人间会员",
    listed_price_minor: 162_000,
    agreed_price_minor: 162_000,
    price_adjustment_minor: 0,
    price_adjustment_reason: null,
    currency: "CNY",
    entitlement_unit_kind: "ROOM_NIGHT",
    entitlement_units: 30,
    allowed_room_type_code: "shared_bath_single",
    allowed_inventory_kind: "ROOM",
    status: "DRAFT",
    activated_at: null,
    valid_from: null,
    valid_until: null,
    contract_id: null,
    entitlement_lot_id: null,
    version: 1,
    created_by_command_id: options.commandId,
    activated_by_command_id: null
  }).execute();
}

async function conversionCommandArtifactCounts(commandId: string) {
  const count = sql<number>`count(*)::integer`.as("count");
  const [amendments, lodgingCollections, membershipCollections, transfers, entitlements, membershipOrders] = await Promise.all([
    db.selectFrom("amendments").select(count).where("command_id", "=", commandId).executeTakeFirstOrThrow(),
    db.selectFrom("collection_facts").select(count).where("command_id", "=", commandId).executeTakeFirstOrThrow(),
    db.selectFrom("membership_payment_facts").select(count).where("command_id", "=", commandId).executeTakeFirstOrThrow(),
    db.selectFrom("stay_collection_membership_transfers").select(count).where("command_id", "=", commandId).executeTakeFirstOrThrow(),
    db.selectFrom("entitlement_ledger").select(count).where("command_id", "=", commandId).executeTakeFirstOrThrow(),
    db.selectFrom("membership_orders")
      .select(count)
      .where((expression) => expression.or([
        expression("created_by_command_id", "=", commandId),
        expression("activated_by_command_id", "=", commandId)
      ]))
      .executeTakeFirstOrThrow()
  ]);
  return {
    amendments: amendments.count,
    lodgingCollections: lodgingCollections.count,
    membershipCollections: membershipCollections.count,
    transfers: transfers.count,
    entitlements: entitlements.count,
    membershipOrders: membershipOrders.count
  };
}

async function createCheckedOutStay(options: {
  prefix: string;
  documentNumber: string;
  guestPhone?: string;
  unitId?: string;
  bookingChannelCode?: "WECOM" | "MEITUAN";
  skipCheckOut?: boolean;
  skipCollection?: boolean;
  collectionAmountMinor?: number;
  transactionReference?: string;
  arrivalDate?: string;
  departureDate?: string;
}) {
  const unitId = options.unitId ?? "unit_room_d_gen_01";
  const arrivalDate = options.arrivalDate ?? stayDates.arrival;
  const departureDate = options.departureDate ?? stayDates.departure;
  const quote = await createQuoteForTesting(db, {
    propertyId: demo.propertyId,
    inventoryUnitId: unitId,
    arrivalDate,
    departureDate,
    pricingPolicyVersionId: demo.publicPricingPolicyId
  });
  const createOrder = () => execute({
    commandType: "CREATE_ORDER",
    input: {
      propertyId: demo.propertyId,
      quoteId: quote.quoteId,
      primaryGuest: {
        fullName: `Stage 47 Guest ${options.prefix}`,
        nickname: `Stage47 ${options.prefix}`,
        phone: options.guestPhone ?? fixturePhone(options.prefix),
        documentNumber: options.documentNumber
      },
      bookingChannelCode: options.bookingChannelCode ?? "WECOM",
      channelOrderReference: options.bookingChannelCode && options.bookingChannelCode !== "WECOM"
        ? `STAGE47-${options.prefix.toUpperCase()}-CHANNEL`
        : null,
      targetCurrentContractAmountMinor: quote.currentContractAmount.minorUnits
    }
  }, `${options.prefix}-order`);
  const currentBusinessDate = await propertyLocalToday(db, demo.propertyId);
  const order = arrivalDate < currentBusinessDate
    ? await withPropertyClockForTesting(new Date(`${arrivalDate}T12:00:00.000Z`), createOrder)
    : await createOrder();
  const orderId = order.result!.orderId as string;
  const stayId = order.result!.stayId as string;
  await withPropertyClockForTesting(new Date(`${arrivalDate}T12:00:00.000Z`), () => execute({
    commandType: "CHECK_IN",
    input: { propertyId: demo.propertyId, orderId }
  }, `${options.prefix}-checkin`));
  if (!options.skipCheckOut) {
    await withPropertyClockForTesting(new Date(`${departureDate}T12:00:00.000Z`), () => execute({
      commandType: "CHECK_OUT",
      input: { propertyId: demo.propertyId, orderId }
    }, `${options.prefix}-checkout`));
  }

  const collectionAmountMinor = options.collectionAmountMinor ?? 59_000;
  if (options.skipCollection) {
    return {
      orderId,
      stayId,
      collectionFactId: "",
      transactionReference: options.transactionReference ?? `WX-STAGE47-${options.prefix}-SOURCE`
    };
  }
  const collection = await execute({
    commandType: "RECORD_COLLECTION",
    input: {
      propertyId: demo.propertyId,
      orderId,
      amountMinor: collectionAmountMinor,
      method: "WECOM",
      transactionReference: options.transactionReference ?? `WX-STAGE47-${options.prefix}-SOURCE`,
      note: "住宿收款待转会员"
    }
  }, `${options.prefix}-collection`);

  return {
    orderId,
    stayId,
    collectionFactId: collection.result!.factId as string,
    transactionReference: options.transactionReference ?? `WX-STAGE47-${options.prefix}-SOURCE`
  };
}

function conversionEnvelope(options: {
  orderId: string;
  memberId: string;
  collectionFactId: string;
  collectionFactIds?: string[];
  membershipProductId?: string;
  agreedPriceMinor?: number;
  priceAdjustmentReason?: string;
  remainingPaymentTransactionReference?: string;
}): CommandEnvelope {
  return {
    commandType: "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP",
    input: {
      propertyId: demo.propertyId,
      orderId: options.orderId,
      memberId: options.memberId,
      membershipProductId: options.membershipProductId ?? products.sharedSingle,
      collectionFactIds: options.collectionFactIds ?? [options.collectionFactId],
      agreedPriceMinor: options.agreedPriceMinor ?? 162_000,
      ...(options.priceAdjustmentReason ? { priceAdjustmentReason: options.priceAdjustmentReason } : {}),
      ...(options.remainingPaymentTransactionReference
        ? { remainingPaymentTransactionReference: options.remainingPaymentTransactionReference }
        : {})
    }
  };
}

async function createCompletedConversionFixture(options: {
  prefix: string;
  documentNumber: string;
  collectionAmountMinor: number;
  agreedPriceMinor: number;
  remainingPaymentTransactionReference?: string;
}) {
  const memberId = await createMember(options.documentNumber, options.prefix);
  const stay = await createCheckedOutStay({
    prefix: options.prefix,
    documentNumber: options.documentNumber,
    collectionAmountMinor: options.collectionAmountMinor,
    transactionReference: `WX-STAGE47-${options.prefix.toUpperCase()}-SOURCE`
  });
  const envelope = conversionEnvelope({
    orderId: stay.orderId,
    memberId,
    collectionFactId: stay.collectionFactId,
    agreedPriceMinor: options.agreedPriceMinor,
    ...(options.remainingPaymentTransactionReference
      ? { remainingPaymentTransactionReference: options.remainingPaymentTransactionReference }
      : {})
  });
  const prepared = await preview(envelope, `${options.prefix}-conversion`);
  const receipt = await confirmPrepared(envelope, prepared, `${options.prefix}-conversion`);
  expect(receipt.businessCommitted).toBe(true);
  return {
    commandId: receipt.commandId,
    membershipOrderId: receipt.result!.membershipOrderId as string,
    prepared,
    receipt,
    stay
  };
}

async function expectRemainingPaymentBindingRejects(options: {
  commandId: string;
  membershipOrderId: string;
  mutate: (
    trx: Transaction<Database>,
    directFact: {
      fact_id: string;
      amount_minor: number;
      currency: string;
      transaction_reference: string | null;
      business_date: string;
    } | undefined
  ) => Promise<void>;
}) {
  const directFact = await db.selectFrom("membership_payment_facts")
    .select(["fact_id", "amount_minor", "currency", "transaction_reference", "business_date"])
    .where("membership_order_id", "=", options.membershipOrderId)
    .where("source_type", "=", "DIRECT_WECOM")
    .executeTakeFirst();
  const corruptWrite = db.transaction().execute(async (trx) => {
    await sql`
      ALTER TABLE membership_payment_facts
      DISABLE TRIGGER membership_payment_facts_append_only
    `.execute(trx);
    await sql`
      ALTER TABLE membership_payment_facts
      DISABLE TRIGGER membership_payment_stage13_reject_after_transfer
    `.execute(trx);
    await options.mutate(trx, directFact);
    await sql`SELECT qintopia_assert_stage13_stay_conversion_command(${options.commandId})`.execute(trx);
    throw new Error("conversion remaining-payment guard accepted a corrupt graph");
  });
  await expect(corruptWrite).rejects.toMatchObject({
    constraint: "stage13_conversion_remaining_payment_binding"
  });
}

async function conversionArtifactCounts(orderId?: string) {
  const membershipOrdersQuery = db.selectFrom("membership_orders").select(sql<number>`count(*)::integer`.as("count"));
  const transfersQuery = db.selectFrom("stay_collection_membership_transfers").select(sql<number>`count(*)::integer`.as("count"));
  const ledgerQuery = db.selectFrom("entitlement_ledger")
    .select(sql<number>`count(*)::integer`.as("count"))
    .where("entry_type", "=", "CONVERSION_CONSUME");
  const revisionsQuery = db.selectFrom("pricing_revisions")
    .select(sql<number>`count(*)::integer`.as("count"));
  const amendmentsQuery = db.selectFrom("amendments")
    .select(sql<number>`count(*)::integer`.as("count"))
    .where("amendment_type", "=", "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP");
  const [membershipOrders, transfers, conversionLedger, revisions, amendments] = await Promise.all([
    membershipOrdersQuery.executeTakeFirstOrThrow(),
    orderId ? transfersQuery.where("order_id", "=", orderId).executeTakeFirstOrThrow() : transfersQuery.executeTakeFirstOrThrow(),
    orderId ? ledgerQuery.where("order_id", "=", orderId).executeTakeFirstOrThrow() : ledgerQuery.executeTakeFirstOrThrow(),
    orderId ? revisionsQuery.where("order_id", "=", orderId).executeTakeFirstOrThrow() : revisionsQuery.executeTakeFirstOrThrow(),
    orderId ? amendmentsQuery.where("order_id", "=", orderId).executeTakeFirstOrThrow() : amendmentsQuery.executeTakeFirstOrThrow()
  ]);
  return {
    membershipOrders: membershipOrders.count,
    transfers: transfers.count,
    conversionLedger: conversionLedger.count,
    pricingRevisions: revisions.count,
    conversionAmendments: amendments.count
  };
}

async function createInHouseConversion(options: {
  prefix: string;
  businessDate?: string;
  membershipProductId?: string;
  temporaryOtherRoomReason?: string;
  collectionAmountMinor?: number;
  skipCollection?: boolean;
  unitId?: string;
  agreedPriceMinor?: number;
  priceAdjustmentReason?: string;
  arrivalDate?: string;
  departureDate?: string;
}) {
  const businessDate = options.businessDate ?? "2026-09-02";
  const collectionAmountMinor = options.collectionAmountMinor ?? 59_000;
  const agreedPriceMinor = options.agreedPriceMinor ?? 162_000;
  const memberId = await createMember(`STAGE86-${options.prefix.toUpperCase()}-ID`, options.prefix);
  const stay = await createCheckedOutStay({
    prefix: options.prefix,
    documentNumber: `STAGE86-${options.prefix.toUpperCase()}-ID`,
    skipCheckOut: true,
    ...(options.skipCollection ? { skipCollection: true } : {}),
    ...(options.unitId ? { unitId: options.unitId } : {}),
    ...(options.arrivalDate ? { arrivalDate: options.arrivalDate } : {}),
    ...(options.departureDate ? { departureDate: options.departureDate } : {}),
    collectionAmountMinor,
    transactionReference: `WX-STAGE86-${options.prefix.toUpperCase()}-SOURCE`
  });
  const envelope = conversionEnvelope({
    orderId: stay.orderId,
    memberId,
    collectionFactId: stay.collectionFactId,
    ...(options.skipCollection ? { collectionFactIds: [] } : {}),
    agreedPriceMinor,
    ...(options.priceAdjustmentReason ? { priceAdjustmentReason: options.priceAdjustmentReason } : {}),
    ...(agreedPriceMinor > (options.skipCollection ? 0 : collectionAmountMinor)
      ? { remainingPaymentTransactionReference: `WX-STAGE86-${options.prefix.toUpperCase()}-REMAINING` }
      : {})
  });
  if (options.membershipProductId) envelope.input.membershipProductId = options.membershipProductId;
  if (options.temporaryOtherRoomReason !== undefined) envelope.input.temporaryOtherRoomReason = options.temporaryOtherRoomReason;
  const prepared = await withPropertyClockForTesting(new Date(`${businessDate}T12:00:00.000Z`), () =>
    preview(envelope, `${options.prefix}-conversion`)
  );
  const receipt = await withPropertyClockForTesting(new Date(`${businessDate}T12:00:00.000Z`), () =>
    confirmPrepared(envelope, prepared, `${options.prefix}-conversion`)
  );
  expect(receipt.businessCommitted, JSON.stringify(receipt.error)).toBe(true);
  return {
    memberId,
    stay,
    envelope,
    prepared,
    receipt,
    membershipOrderId: receipt.result!.membershipOrderId as string,
    contractId: receipt.result!.contractId as string,
    entitlementLotId: receipt.result!.entitlementLotId as string
  };
}

async function conversionEntitlementBalance(entitlementLotId: string): Promise<number> {
  const balance = await db.selectFrom("entitlement_lots")
    .leftJoin("entitlement_ledger", "entitlement_ledger.lot_id", "entitlement_lots.id")
    .select(sql<number>`coalesce(entitlement_lots.total_units + sum(entitlement_ledger.quantity_delta), entitlement_lots.total_units)::integer`.as("balance"))
    .where("entitlement_lots.id", "=", entitlementLotId)
    .groupBy(["entitlement_lots.id", "entitlement_lots.total_units"])
    .executeTakeFirstOrThrow();
  return balance.balance;
}

async function assertConversionCommandStillValid(commandId: string): Promise<void> {
  await sql`SELECT qintopia_assert_stage13_stay_conversion_command(${commandId})`.execute(db);
}

async function assertCorruptConversionRevisionRejected(commandId: string): Promise<void> {
  const conversionRevision = await db.selectFrom("pricing_revisions as revision")
    .innerJoin("amendments as amendment", "amendment.id", "revision.amendment_id")
    .select("revision.id")
    .where("amendment.command_id", "=", commandId)
    .where("amendment.amendment_type", "=", "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP")
    .executeTakeFirstOrThrow();
  const corruptWrite = db.transaction().execute(async (trx) => {
    await sql`ALTER TABLE pricing_revisions DISABLE TRIGGER pricing_revisions_append_only`.execute(trx);
    await trx.updateTable("pricing_revisions")
      .set({ current_contract_amount_minor: 1 })
      .where("id", "=", conversionRevision.id)
      .execute();
    await sql`SELECT qintopia_assert_stage13_stay_conversion_command(${commandId})`.execute(trx);
    throw new Error("conversion assertion accepted a corrupt conversion revision");
  });
  await expect(corruptWrite).rejects.toMatchObject({
    code: "23514",
    constraint: "stage13_conversion_order_state"
  });
}

async function conversionRollbackSnapshot(orderId: string, memberId?: string) {
  const [order, collections, transfers, membershipLedger, amendments, coverage] = await Promise.all([
    db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirstOrThrow(),
    db.selectFrom("collection_facts").selectAll().where("order_id", "=", orderId).orderBy("fact_id").execute(),
    db.selectFrom("stay_collection_membership_transfers").selectAll().where("order_id", "=", orderId).orderBy("id").execute(),
    db.selectFrom("entitlement_ledger").selectAll().where("order_id", "=", orderId).orderBy("fact_id").execute(),
    db.selectFrom("amendments").selectAll().where("order_id", "=", orderId).orderBy("sequence").execute(),
    db.selectFrom("coverage_items").selectAll().where("order_id", "=", orderId).orderBy("id").execute()
  ]);
  const membershipOrders = memberId
    ? await db.selectFrom("membership_orders")
      .selectAll()
      .where("member_id", "=", memberId)
      .orderBy("id")
      .execute()
    : await db.selectFrom("membership_orders")
      .innerJoin("member_contracts", "member_contracts.membership_order_id", "membership_orders.id")
      .innerJoin("orders", "orders.member_contract_id", "member_contracts.id")
      .selectAll("membership_orders")
      .where("orders.id", "=", orderId)
      .orderBy("membership_orders.id")
      .execute();
  const membershipOrderIds = membershipOrders.map((membershipOrder) => membershipOrder.id);
  const [membershipPayments, contracts, lots] = await Promise.all([
    membershipOrderIds.length > 0
      ? db.selectFrom("membership_payment_facts").selectAll().where("membership_order_id", "in", membershipOrderIds).orderBy("fact_id").execute()
      : Promise.resolve([]),
    memberId
      ? db.selectFrom("member_contracts").selectAll().where("member_id", "=", memberId).orderBy("id").execute()
      : db.selectFrom("member_contracts")
        .innerJoin("orders", "orders.member_contract_id", "member_contracts.id")
        .selectAll("member_contracts")
        .where("orders.id", "=", orderId)
        .orderBy("member_contracts.id")
        .execute(),
    membershipOrderIds.length > 0
      ? db.selectFrom("entitlement_lots")
        .innerJoin("membership_orders", "membership_orders.entitlement_lot_id", "entitlement_lots.id")
        .selectAll("entitlement_lots")
        .where("membership_orders.id", "in", membershipOrderIds)
        .orderBy("entitlement_lots.id")
        .execute()
      : Promise.resolve([])
  ]);
  return JSON.parse(JSON.stringify({
    order,
    collections,
    transfers,
    membershipLedger,
    amendments,
    coverage,
    membershipOrders,
    membershipPayments,
    contracts,
    lots
  }));
}

async function linkMemberToAdditionalProperty(memberId: string): Promise<string> {
  const propertyId = "prop_stage86_additional_member_link";
  await db.insertInto("properties").values({
    id: propertyId,
    code: "STAGE86-OTHER",
    name: "Stage 86 Additional Property",
    timezone: "Asia/Shanghai",
    currency: "CNY"
  }).execute();
  await db.insertInto("member_property_links").values({
    member_id: memberId,
    property_id: propertyId
  }).execute();
  return propertyId;
}

beforeEach(async () => {
  sequence = 0;
  db = await resetDatabase(databaseUrl);
});

afterEach(async () => {
  if (db) await db.destroy();
});

describe("4.7 stay collection conversion to membership", () => {
  it("allows upgrade on the expiry date but refuses expired issuance without writes", async () => {
    const prefix = "expiry-boundary";
    const documentNumber = "STAGE47-EXPIRY";
    const memberId = await createMember(documentNumber, prefix);
    const stay = await createCheckedOutStay({ prefix, documentNumber });
    const envelope = conversionEnvelope({ ...stay, memberId, remainingPaymentTransactionReference: "WX-EXPIRY-TEST" });
    const before = await conversionRollbackSnapshot(stay.orderId, memberId);
    const prepared = await withPropertyClockForTesting(new Date("2027-09-01T04:00:00Z"), () => preview(envelope, prefix));
    expect(prepared.preview.effect.entitlement).toMatchObject({ validUntil: "2027-09-01", remainingUnits: 23 });
    await withPropertyClockForTesting(new Date("2027-09-02T04:00:00Z"), async () => {
      await expect(preview(envelope, prefix)).rejects.toThrow("会员有效期已过");
      await expect(confirmPrepared(envelope, prepared, prefix)).resolves.toMatchObject({
        businessCommitted: false, executionStatus: "NOT_EXECUTED", error: { code: "PREVIEW_STALE", details: { causeCode: "ENTITLEMENT_CONFLICT" } }
      });
    });
    expect(await conversionRollbackSnapshot(stay.orderId, memberId)).toEqual(before);
  });

  it("rejects the thirtieth night beyond a one-month term despite sufficient units", async () => {
    const admin: AuthPrincipal = { subjectId: demo.administratorSubjectId, credentialId: "session_short_term", credentialType: "SESSION", displayName: "合成管理员", ...authScope({credentialType:"SESSION",profile:"administrator"}) };
    await db.insertInto("web_sessions").values({id:admin.credentialId,subject_id:admin.subjectId,secret_hash:"a".repeat(64),expires_at:new Date("2030-01-01"),revoked_at:null}).execute();
    const configured = await createCommandPreview(db, admin, { commandType: "MANAGE_MEMBERSHIP_CATALOG", input: {
      propertyId: demo.propertyId, expectedRoomCatalogVersion: 0, action: "CREATE", specification: {
        name: "模拟月卡", listPriceMinor: 162000, entitlementUnits: 30, validityPeriod: "P1M", allowedRoomTypeCodes: ["private_bath_standard"]
      } } }, metadata("short-term-preview"));
    const created = await confirmCommandPreview(db, admin, configured.preview.previewId, { propertyId: demo.propertyId,
      commandType: "MANAGE_MEMBERSHIP_CATALOG", confirmation: true, expectedEffectHash: configured.preview.effectHash,
      reason: { code: "MEMBERSHIP_CATALOG_CHANGE", note: "合成月卡" } }, metadata("short-term-confirm"));
    expect(created.businessCommitted).toBe(true);
    const membershipProductId = (configured.preview.effect.after as { current: { productId: string } }).current.productId;
    const unit = await db.selectFrom("inventory_units").select("id").where("room_type_code", "=", "private_bath_standard").where("active", "=", true).where("kind", "=", "ROOM").executeTakeFirstOrThrow();
    const prefix = "short-term";
    const documentNumber = "STAGE47-SHORT-TERM";
    const memberId = await createMember(documentNumber, prefix);
    const stay = await createCheckedOutStay({ prefix, documentNumber, unitId: unit.id, skipCheckOut: true,
      arrivalDate: "2027-02-01", departureDate: "2027-03-03" });
    const envelope = conversionEnvelope({ ...stay, memberId, membershipProductId, remainingPaymentTransactionReference: "WX-MONTHLY-TEST" });
    const before = await conversionRollbackSnapshot(stay.orderId, memberId);
    await withPropertyClockForTesting(new Date("2027-02-02T04:00:00Z"), async () => {
      await expect(preview(envelope, prefix)).rejects.toThrow("会员有效期不能覆盖全部住宿夜");
    });
    expect(await conversionRollbackSnapshot(stay.orderId, memberId)).toEqual(before);
  });

  it("reviews and confirms two nights from the 17th without backdating the 18th's 820 payment", async () => {
    const prefix = "first-night";
    const documentNumber = "STAGE47-FIRST-NIGHT";
    const memberId = await createMember(documentNumber, prefix);
    const stay = await createCheckedOutStay({ prefix, documentNumber, skipCheckOut: true,
      arrivalDate: "2026-12-17", departureDate: "2026-12-19", collectionAmountMinor: 11_600 });
    const envelope = conversionEnvelope({ ...stay, memberId, agreedPriceMinor: 93_600,
      priceAdjustmentReason: "测试年卡价", remainingPaymentTransactionReference: "WX-FIRST-NIGHT-820" });
    await withPropertyClockForTesting(new Date("2026-12-18T04:00:00Z"), async () => {
      const prepared = await preview(envelope, prefix);
      const { effect, effectHash } = prepared.preview;
      expect(effect).toMatchObject({ product: { validityPeriod: "P1Y" }, transfer: { total: { minorUnits: 11_600 } },
        remainingPayment: { amount: { minorUnits: 82_000 } }, entitlement: { consumedUnits: 2, remainingUnits: 28,
          serviceDates: ["2026-12-17", "2026-12-18"], validFrom: "2026-12-17", validUntil: "2027-12-17" } });
      expect(u1PreviewHasBusinessEvidence("CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP", effect, envelope.input)).toBe(true);
      const beforeActivation = Date.now();
      const receipt = await confirmPrepared(envelope, prepared, prefix);
      expect(receipt.businessCommitted, JSON.stringify(receipt.error)).toBe(true);
      expect(conversionReceiptHasEvidence(receipt, envelope.input, effect, effectHash)).toBe(true);
      const result = receipt.result!;
      const membershipOrderId = String(result.membershipOrderId);
      const { activated_at } = await db.selectFrom("membership_orders").select("activated_at").where("id", "=", membershipOrderId).executeTakeFirstOrThrow();
      expect(activated_at!.getTime()).toBeGreaterThanOrEqual(beforeActivation);
      expect(activated_at!.getTime()).toBeLessThanOrEqual(Date.now());
      const source = await db.selectFrom("collection_facts as f").innerJoin("orders as o", "o.id", "f.order_id")
        .innerJoin("properties as p", "p.id", "o.property_id").select(sql<string>`(f.created_at AT TIME ZONE p.timezone)::date`.as("business_date"))
        .where("f.fact_id", "=", stay.collectionFactId).executeTakeFirstOrThrow();
      expect(await db.selectFrom("membership_payment_facts").select(["amount_minor", "business_date"]).where("membership_order_id", "=", membershipOrderId)
        .where("source_collection_fact_id", "=", stay.collectionFactId).execute()).toEqual([{ amount_minor: 11_600, business_date: source.business_date }]);
      expect(await db.selectFrom("membership_orders").select(["valid_from", "valid_until"]).where("id", "=", membershipOrderId)
        .executeTakeFirstOrThrow()).toEqual({ valid_from: "2026-12-17", valid_until: "2027-12-17" });
      expect(await db.selectFrom("membership_payment_facts").select(["amount_minor", "business_date"]).where("membership_order_id", "=", membershipOrderId)
        .where("transaction_reference", "=", "WX-FIRST-NIGHT-820").execute()).toEqual([{ amount_minor: 82_000, business_date: "2026-12-18" }]);
      expect(await conversionEntitlementBalance(String(result.entitlementLotId))).toBe(28);
      expect(await db.selectFrom("entitlement_ledger").select("service_date").where("lot_id", "=", String(result.entitlementLotId))
        .orderBy("service_date").execute()).toEqual([{ service_date: "2026-12-17" }, { service_date: "2026-12-18" }]);
    });
  });

  it("converts a completed ordinary WeCom stay collection into one active membership order", async () => {
    const memberId = await createMember("STAGE47-GOLD-ID", "gold");
    const stay = await createCheckedOutStay({
      prefix: "gold",
      documentNumber: "STAGE47-GOLD-ID",
      guestPhone: "139 0317 8592",
      collectionAmountMinor: 59_000,
      transactionReference: "WX-STAGE47-GOLD-SOURCE"
    });
    const envelope = conversionEnvelope({
      orderId: stay.orderId,
      memberId,
      collectionFactId: stay.collectionFactId,
      remainingPaymentTransactionReference: "WX-STAGE47-GOLD-REMAINING"
    });
    const prepared = await preview(envelope, "gold-conversion");
    expect(prepared.preview.effect).toMatchObject({
      operation: "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP",
      orderId: stay.orderId,
      primaryOccupant: { phone: "13903178592" },
      member: { phone: "13903178592" },
      transfer: {
        total: { currency: "CNY", minorUnits: 59_000 },
        collections: [{ factId: stay.collectionFactId, transactionReference: "WX-STAGE47-GOLD-SOURCE" }]
      },
      membershipPricing: {
        listedPrice: { currency: "CNY", minorUnits: 162_000 },
        agreedPrice: { currency: "CNY", minorUnits: 162_000 }
      },
      remainingPayment: {
        amount: { currency: "CNY", minorUnits: 103_000 },
        transactionReference: "WX-STAGE47-GOLD-REMAINING"
      },
      entitlement: {
        consumedUnits: 7,
        remainingUnits: 23,
        serviceDates: serviceDates(stayDates.arrival, stayDates.departure)
      },
      pricing: {
        currentContractAmount: { currency: "CNY", minorUnits: 0 }
      }
    });

    const receipt = await confirmPrepared(envelope, prepared, "gold-conversion");
    expect(receipt.businessCommitted).toBe(true);
    expect(conversionReceiptHasEvidence(receipt, envelope.input, prepared.preview.effect, prepared.preview.effectHash)).toBe(true);
    const result = receipt.result!;
    expect(result).toMatchObject({
      status: "ACTIVE",
      orderId: stay.orderId,
      transferredCollectionFactIds: [stay.collectionFactId],
      transferredAmount: { currency: "CNY", minorUnits: 59_000 },
      membershipAgreedPrice: { currency: "CNY", minorUnits: 162_000 },
      remainingPaymentAmount: { currency: "CNY", minorUnits: 103_000 },
      entitlementUnitKind: "ROOM_NIGHT",
      conversionMode: "COMPLETED",
      convertedUnits: 7,
      remainingUnits: 23
    });

    const orderState = await db.selectFrom("orders")
      .innerJoin("stays", "stays.order_id", "orders.id")
      .innerJoin("pricing_revisions", "pricing_revisions.id", "orders.current_revision_id")
      .select([
        "orders.status as orderStatus",
        "stays.status as stayStatus",
        "pricing_revisions.current_contract_amount_minor as currentContractAmountMinor"
      ])
      .where("orders.id", "=", stay.orderId)
      .executeTakeFirstOrThrow();
    expect(orderState).toEqual({
      orderStatus: "CHECKED_OUT",
      stayStatus: "COMPLETED",
      currentContractAmountMinor: 0
    });

    const lodgingNet = await db.selectFrom("collection_facts")
      .select(sql<number>`coalesce(sum(net_effect_minor), 0)::integer`.as("net"))
      .where("order_id", "=", stay.orderId)
      .executeTakeFirstOrThrow();
    expect(lodgingNet.net).toBe(0);
    const lodgingFacts = await db.selectFrom("collection_facts")
      .select(["fact_id", "fact_type", "amount_minor", "net_effect_minor", "method", "transaction_reference", "reverses_fact_id"])
      .where("order_id", "=", stay.orderId)
      .orderBy("fact_type")
      .execute();
    expect(lodgingFacts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        fact_id: stay.collectionFactId,
        fact_type: "COLLECTION",
        amount_minor: 59_000,
        net_effect_minor: 59_000,
        method: "WECOM",
        transaction_reference: "WX-STAGE47-GOLD-SOURCE"
      }),
      expect.objectContaining({
        fact_type: "REVERSAL",
        amount_minor: 59_000,
        net_effect_minor: -59_000,
        method: "REVERSAL",
        transaction_reference: null,
        reverses_fact_id: stay.collectionFactId
      })
    ]));

    const membershipOrderId = result.membershipOrderId as string;
    const membershipOrder = await db.selectFrom("membership_orders")
      .select(["status", "agreed_price_minor", "entitlement_units", "contract_id", "entitlement_lot_id"])
      .where("id", "=", membershipOrderId)
      .executeTakeFirstOrThrow();
    expect(membershipOrder).toMatchObject({
      status: "ACTIVE",
      agreed_price_minor: 162_000,
      entitlement_units: 30
    });
    expect(membershipOrder.contract_id).toBeTruthy();
    expect(membershipOrder.entitlement_lot_id).toBeTruthy();

    const transfer = await db.selectFrom("stay_collection_membership_transfers")
      .selectAll()
      .where("order_id", "=", stay.orderId)
      .executeTakeFirstOrThrow();
    expect(transfer).toMatchObject({
      source_collection_fact_id: stay.collectionFactId,
      membership_order_id: membershipOrderId
    });

    const payments = await db.selectFrom("membership_payment_facts")
      .select(["fact_type", "amount_minor", "net_effect_minor", "transaction_reference", "source_type", "source_order_id", "source_collection_fact_id"])
      .where("membership_order_id", "=", membershipOrderId)
      .execute();
    expect(payments).toEqual(expect.arrayContaining([
      expect.objectContaining({
        fact_type: "COLLECTION",
        amount_minor: 59_000,
        net_effect_minor: 59_000,
        transaction_reference: null,
        source_type: "STAY_COLLECTION_TRANSFER",
        source_order_id: stay.orderId,
        source_collection_fact_id: stay.collectionFactId
      }),
      expect.objectContaining({
        fact_type: "COLLECTION",
        amount_minor: 103_000,
        net_effect_minor: 103_000,
        transaction_reference: "WX-STAGE47-GOLD-REMAINING",
        source_type: "DIRECT_WECOM",
        source_order_id: null,
        source_collection_fact_id: null
      })
    ]));

    const conversionLedger = await db.selectFrom("entitlement_ledger")
      .select(["entry_type", "quantity_delta", "service_date", "order_id"])
      .where("order_id", "=", stay.orderId)
      .where("entry_type", "=", "CONVERSION_CONSUME")
      .orderBy("service_date")
      .execute();
    expect(conversionLedger).toHaveLength(7);
    expect(conversionLedger.map((item) => item.service_date)).toEqual(serviceDates(stayDates.arrival, stayDates.departure));
    expect(conversionLedger.every((item) => item.quantity_delta === -1)).toBe(true);

    await expect(preview({
      commandType: "RECORD_COLLECTION",
      input: {
        propertyId: demo.propertyId,
        orderId: stay.orderId,
        amountMinor: 1_000,
        method: "WECOM",
        transactionReference: "WX-STAGE47-AFTER-CONVERSION"
      }
    }, "after-conversion-collection")).rejects.toMatchObject({
      code: "AGGREGATE_VERSION_CONFLICT",
      message: expect.stringContaining("已完成升级会员")
    });
    await expect(preview({
      commandType: "RECORD_REFUND",
      input: {
        propertyId: demo.propertyId,
        orderId: stay.orderId,
        referencesFactId: stay.collectionFactId,
        amountMinor: 1_000,
        method: "WECOM",
        refundReference: "REFUND-stay-collection-membership-conversion-0",
        note: "升级会员后不能再从住宿订单退款"
      }
    }, "after-conversion-refund")).rejects.toMatchObject({
      code: "AGGREGATE_VERSION_CONFLICT",
      message: expect.stringContaining("已完成升级会员")
    });
  });

  it("converts an in-house stay, keeping the order checked in while zeroing lodging funds", async () => {
    const memberId = await createMember("STAGE47-INHOUSE-ID", "inhouse");
    const stay = await createCheckedOutStay({
      prefix: "inhouse",
      documentNumber: "STAGE47-INHOUSE-ID",
      skipCheckOut: true,
      collectionAmountMinor: 59_000,
      transactionReference: "WX-STAGE47-INHOUSE-SOURCE"
    });
    const envelope = conversionEnvelope({
      orderId: stay.orderId,
      memberId,
      collectionFactId: stay.collectionFactId,
      remainingPaymentTransactionReference: "WX-STAGE47-INHOUSE-REMAINING"
    });
    const receipt = await withPropertyClockForTesting(new Date("2026-09-02T12:00:00.000Z"), async () => {
      const prepared = await preview(envelope, "inhouse-conversion");
      return confirmPrepared(envelope, prepared, "inhouse-conversion");
    });
    expect(receipt.businessCommitted).toBe(true);
    expect(receipt.result).toMatchObject({
      status: "ACTIVE",
      transferredCollectionFactIds: [stay.collectionFactId],
      transferredAmount: { currency: "CNY", minorUnits: 59_000 },
      remainingPaymentAmount: { currency: "CNY", minorUnits: 103_000 },
      conversionMode: "IN_HOUSE",
      convertedUnits: 7,
      remainingUnits: 23
    });

    // 在住升级后订单保持在住，住宿金额归零，权益按整段住宿夜核销。
    const orderState = await db.selectFrom("orders")
      .innerJoin("stays", "stays.order_id", "orders.id")
      .innerJoin("pricing_revisions", "pricing_revisions.id", "orders.current_revision_id")
      .select([
        "orders.status as orderStatus",
        "stays.status as stayStatus",
        "pricing_revisions.current_contract_amount_minor as currentContractAmountMinor"
      ])
      .where("orders.id", "=", stay.orderId)
      .executeTakeFirstOrThrow();
    expect(orderState).toEqual({
      orderStatus: "CHECKED_IN",
      stayStatus: "IN_HOUSE",
      currentContractAmountMinor: 0
    });
    const conversionLedger = await db.selectFrom("entitlement_ledger")
      .select(["service_date"])
      .where("order_id", "=", stay.orderId)
      .where("entry_type", "=", "CONVERSION_CONSUME")
      .orderBy("service_date")
      .execute();
    expect(conversionLedger.map((item) => item.service_date)).toEqual(serviceDates(stayDates.arrival, stayDates.departure));

    // 升级会员后的在住订单到计划退房日仍能正常退房。
    await withPropertyClockForTesting(new Date(`${stayDates.departure}T12:00:00.000Z`), () => execute({
      commandType: "CHECK_OUT",
      input: { propertyId: demo.propertyId, orderId: stay.orderId }
    }, "inhouse-checkout-after-conversion"));
    const checkedOut = await db.selectFrom("orders")
      .select("status")
      .where("id", "=", stay.orderId)
      .executeTakeFirstOrThrow();
    expect(checkedOut.status).toBe("CHECKED_OUT");
    await assertConversionCommandStillValid(receipt.commandId);
  });

  it("converts a stay with zero recorded collections by charging the full membership price directly", async () => {
    const memberId = await createMember("STAGE47-NOCOL-ID", "nocol");
    const stay = await createCheckedOutStay({
      prefix: "nocol",
      documentNumber: "STAGE47-NOCOL-ID",
      skipCollection: true
    });

    // 零收款升级时会员费全额作为差额收款，必须填写新的企微交易单号。
    await expect(preview(conversionEnvelope({
      orderId: stay.orderId,
      memberId,
      collectionFactId: "",
      collectionFactIds: []
    }), "nocol-conversion-no-ref")).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    const envelope = conversionEnvelope({
      orderId: stay.orderId,
      memberId,
      collectionFactId: "",
      collectionFactIds: [],
      remainingPaymentTransactionReference: "WX-STAGE47-NOCOL-FULL"
    });
    const prepared = await preview(envelope, "nocol-conversion");
    expect(prepared.preview.effect).toMatchObject({
      transfer: { total: { currency: "CNY", minorUnits: 0 }, collections: [] },
      remainingPayment: {
        amount: { currency: "CNY", minorUnits: 162_000 },
        transactionReference: "WX-STAGE47-NOCOL-FULL"
      }
    });
    const receipt = await confirmPrepared(envelope, prepared, "nocol-conversion");
    expect(receipt.businessCommitted).toBe(true);
    expect(receipt.result).toMatchObject({
      status: "ACTIVE",
      transferredCollectionFactIds: [],
      lodgingReversalFactIds: [],
      transferIds: [],
      transferredAmount: { currency: "CNY", minorUnits: 0 },
      remainingPaymentAmount: { currency: "CNY", minorUnits: 162_000 }
    });

    const transfers = await db.selectFrom("stay_collection_membership_transfers")
      .selectAll()
      .where("order_id", "=", stay.orderId)
      .execute();
    expect(transfers).toEqual([]);
    const lodgingFacts = await db.selectFrom("collection_facts")
      .selectAll()
      .where("order_id", "=", stay.orderId)
      .execute();
    expect(lodgingFacts).toEqual([]);
    const payments = await db.selectFrom("membership_payment_facts")
      .select(["fact_type", "amount_minor", "source_type", "transaction_reference"])
      .where("membership_order_id", "=", receipt.result!.membershipOrderId as string)
      .execute();
    expect(payments).toEqual([expect.objectContaining({
      fact_type: "COLLECTION",
      amount_minor: 162_000,
      source_type: "DIRECT_WECOM",
      transaction_reference: "WX-STAGE47-NOCOL-FULL"
    })]);

    // 订单还有未转入的已记录净收款时，不允许提交空收款列表。
    const mixedMemberId = await createMember("STAGE47-NOCOLMIX-ID", "nocolmix");
    const mixedStay = await createCheckedOutStay({
      prefix: "nocolmix",
      documentNumber: "STAGE47-NOCOLMIX-ID",
      collectionAmountMinor: 59_000,
      transactionReference: "WX-STAGE47-NOCOLMIX-SOURCE"
    });
    await expect(preview(conversionEnvelope({
      orderId: mixedStay.orderId,
      memberId: mixedMemberId,
      collectionFactId: "",
      collectionFactIds: [],
      remainingPaymentTransactionReference: "WX-STAGE47-NOCOLMIX-FULL"
    }), "nocolmix-conversion")).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("allows exactly zero direct WeCom facts when the transferred lodging funds cover the agreed membership price", async () => {
    const fixture = await createCompletedConversionFixture({
      prefix: "zero-remaining",
      documentNumber: "STAGE47-ZERO-REMAINING-ID",
      collectionAmountMinor: 162_000,
      agreedPriceMinor: 162_000
    });

    expect(fixture.prepared.preview.effect).toMatchObject({ remainingPayment: null });
    expect(await db.selectFrom("membership_payment_facts")
      .select("fact_id")
      .where("membership_order_id", "=", fixture.membershipOrderId)
      .where("source_type", "=", "DIRECT_WECOM")
      .execute()).toHaveLength(0);
  });

  it("binds the conversion direct WeCom fact one-to-one to the reviewed remaining payment", async () => {
    const splitFixture = await createCompletedConversionFixture({
      prefix: "remaining-split",
      documentNumber: "STAGE47-REMAINING-SPLIT-ID",
      collectionAmountMinor: 59_000,
      agreedPriceMinor: 162_000,
      remainingPaymentTransactionReference: "WX-STAGE47-REMAINING-SPLIT"
    });
    await expectRemainingPaymentBindingRejects({
      commandId: splitFixture.commandId,
      membershipOrderId: splitFixture.membershipOrderId,
      mutate: async (trx, directFact) => {
        expect(directFact).toBeDefined();
        await trx.updateTable("membership_payment_facts")
          .set({ amount_minor: 50_000, net_effect_minor: 50_000 })
          .where("fact_id", "=", directFact!.fact_id)
          .execute();
        await trx.insertInto("membership_payment_facts").values({
          fact_id: "membership_payment_stage47_remaining_split_second",
          membership_order_id: splitFixture.membershipOrderId,
          fact_type: "COLLECTION",
          amount_minor: 53_000,
          net_effect_minor: 53_000,
          currency: "CNY",
          transaction_reference: "WX-STAGE47-REMAINING-SPLIT-SECOND",
          corrects_fact_id: null,
          reverses_fact_id: null,
          source_type: "DIRECT_WECOM",
          source_order_id: null,
          source_collection_fact_id: null,
          note: "损坏形状：把唯一差额收款拆成两笔",
          command_id: splitFixture.commandId,
          business_date: directFact!.business_date
        }).execute();
      }
    });

    const mismatchCases = [
      {
        name: "amount",
        prefix: "remaining-amount",
        documentNumber: "STAGE47-REMAINING-AMOUNT-ID",
        transactionReference: "WX-STAGE47-REMAINING-AMOUNT",
        update: { amount_minor: 103_001, net_effect_minor: 103_001 }
      },
      {
        name: "currency",
        prefix: "remaining-currency",
        documentNumber: "STAGE47-REMAINING-CURRENCY-ID",
        transactionReference: "WX-STAGE47-REMAINING-CURRENCY",
        update: { currency: "USD" }
      },
      {
        name: "transaction-reference",
        prefix: "remaining-reference",
        documentNumber: "STAGE47-REMAINING-REFERENCE-ID",
        transactionReference: "WX-STAGE47-REMAINING-REFERENCE",
        update: { transaction_reference: "WX-STAGE47-REMAINING-REFERENCE-DAMAGED" }
      }
    ] as const;
    for (const mismatch of mismatchCases) {
      const fixture = await createCompletedConversionFixture({
        prefix: mismatch.prefix,
        documentNumber: mismatch.documentNumber,
        collectionAmountMinor: 59_000,
        agreedPriceMinor: 162_000,
        remainingPaymentTransactionReference: mismatch.transactionReference
      });
      await expectRemainingPaymentBindingRejects({
        commandId: fixture.commandId,
        membershipOrderId: fixture.membershipOrderId,
        mutate: async (trx, directFact) => {
          expect(directFact, mismatch.name).toBeDefined();
          await trx.updateTable("membership_payment_facts")
            .set(mismatch.update)
            .where("fact_id", "=", directFact!.fact_id)
            .execute();
        }
      });
    }

    const zeroFixture = await createCompletedConversionFixture({
      prefix: "zero-with-direct",
      documentNumber: "STAGE47-ZERO-WITH-DIRECT-ID",
      collectionAmountMinor: 162_000,
      agreedPriceMinor: 162_000
    });
    await expectRemainingPaymentBindingRejects({
      commandId: zeroFixture.commandId,
      membershipOrderId: zeroFixture.membershipOrderId,
      mutate: async (trx, directFact) => {
        expect(directFact).toBeUndefined();
        await trx.insertInto("membership_payment_facts").values({
          fact_id: "membership_payment_stage47_zero_with_direct",
          membership_order_id: zeroFixture.membershipOrderId,
          fact_type: "COLLECTION",
          amount_minor: 100,
          net_effect_minor: 100,
          currency: "CNY",
          transaction_reference: "WX-STAGE47-ZERO-WITH-DIRECT",
          corrects_fact_id: null,
          reverses_fact_id: null,
          source_type: "DIRECT_WECOM",
          source_order_id: null,
          source_collection_fact_id: null,
          note: "损坏形状：无差额仍登记直接企微收款",
          command_id: zeroFixture.commandId,
          business_date: await propertyLocalToday(trx, demo.propertyId)
        }).execute();
      }
    });
  });

  it("rejects direct database conversion reversals that are not exactly bridged to transferred collections", async () => {
    const memberId = await createMember("STAGE47-REVERSAL-BRIDGE-ID", "reversal-bridge");
    const stay = await createCheckedOutStay({
      prefix: "reversal-bridge",
      documentNumber: "STAGE47-REVERSAL-BRIDGE-ID",
      collectionAmountMinor: 59_000,
      transactionReference: "WX-STAGE47-REVERSAL-BRIDGE-SOURCE"
    });
    const unrelatedStay = await createCheckedOutStay({
      prefix: "reversal-bridge-unrelated",
      documentNumber: "STAGE47-REVERSAL-BRIDGE-UNRELATED-ID",
      unitId: "unit_room_e_gen_01",
      collectionAmountMinor: 100,
      transactionReference: "WX-STAGE47-REVERSAL-BRIDGE-UNRELATED"
    });
    const envelope = conversionEnvelope({
      orderId: stay.orderId,
      memberId,
      collectionFactId: stay.collectionFactId,
      remainingPaymentTransactionReference: "WX-STAGE47-REVERSAL-BRIDGE-REMAINING"
    });
    const prepared = await preview(envelope, "reversal-bridge-conversion");
    const receipt = await confirmPrepared(envelope, prepared, "reversal-bridge-conversion");
    expect(receipt.businessCommitted).toBe(true);

    const unrelatedOrder = await db.selectFrom("orders")
      .select("current_revision_id")
      .where("id", "=", unrelatedStay.orderId)
      .executeTakeFirstOrThrow();
    const factsBefore = await db.selectFrom("collection_facts")
      .select(sql<number>`count(*)::integer`.as("count"))
      .where("order_id", "=", unrelatedStay.orderId)
      .executeTakeFirstOrThrow();
    const corruptFactId = "fact_stage47_unbridged_collection_reversal";

    const corruptWrite = db.transaction().execute(async (trx) => {
      await sql`
        ALTER TABLE collection_facts
        DISABLE TRIGGER collection_facts_stage13_reject_after_transfer
      `.execute(trx);
      await trx.insertInto("collection_facts").values({
        fact_id: corruptFactId,
        order_id: unrelatedStay.orderId,
        fact_type: "REVERSAL",
        amount_minor: 100,
        net_effect_minor: -100,
        currency: "CNY",
        references_fact_id: null,
        reverses_fact_id: unrelatedStay.collectionFactId,
        method: "REVERSAL",
        note: "损坏形状：夹带未转入住宿收款的额外冲销",
        transaction_reference: null,
        pricing_revision_id: unrelatedOrder.current_revision_id,
        command_id: receipt.commandId
      }).execute();
    });
    await expect(corruptWrite).rejects.toMatchObject({
      constraint: "stage13_conversion_reversal_bridge_exact"
    });
    expect(await db.selectFrom("collection_facts")
      .select("fact_id")
      .where("fact_id", "=", corruptFactId)
      .execute()).toHaveLength(0);
    expect(await db.selectFrom("collection_facts")
      .select(sql<number>`count(*)::integer`.as("count"))
      .where("order_id", "=", unrelatedStay.orderId)
      .executeTakeFirstOrThrow()).toEqual(factsBefore);
  });

  it("keeps an applied conversion command exclusive to its conversion graph", async () => {
    const memberId = await createMember("STAGE47-APPLIED-EXCLUSIVE-ID", "applied-exclusive");
    const stay = await createCheckedOutStay({
      prefix: "applied-exclusive",
      documentNumber: "STAGE47-APPLIED-EXCLUSIVE-ID",
      transactionReference: "WX-STAGE47-APPLIED-EXCLUSIVE-SOURCE"
    });
    const envelope = conversionEnvelope({
      orderId: stay.orderId,
      memberId,
      collectionFactId: stay.collectionFactId,
      remainingPaymentTransactionReference: "WX-STAGE47-APPLIED-EXCLUSIVE-REMAINING"
    });
    const prepared = await preview(envelope, "applied-exclusive-conversion");
    const receipt = await confirmPrepared(envelope, prepared, "applied-exclusive-conversion");
    expect(receipt.businessCommitted).toBe(true);

    const unrelatedStay = await createCheckedOutStay({
      prefix: "applied-exclusive-unrelated",
      documentNumber: "STAGE47-APPLIED-EXCLUSIVE-UNRELATED-ID",
      unitId: "unit_room_e_gen_01",
      skipCollection: true
    });
    const unrelatedOrder = await db.selectFrom("orders")
      .select("current_revision_id")
      .where("id", "=", unrelatedStay.orderId)
      .executeTakeFirstOrThrow();
    const factsBefore = await conversionCommandArtifactCounts(receipt.commandId);

    const unrelatedEntitlementFactId = "fact_stage47_applied_conversion_unrelated_adjust";
    await expect(db.insertInto("entitlement_ledger").values({
      fact_id: unrelatedEntitlementFactId,
      lot_id: demo.roomLotId,
      entry_type: "ADJUST",
      quantity_delta: 1,
      service_date: null,
      order_id: null,
      coverage_id: null,
      reason: "不得复用已完成转会员命令调整无关权益",
      command_id: receipt.commandId
    }).execute()).rejects.toMatchObject({
      constraint: "stage13_conversion_entitlement"
    });
    expect(await db.selectFrom("entitlement_ledger")
      .select("fact_id")
      .where("fact_id", "=", unrelatedEntitlementFactId)
      .executeTakeFirst()).toBeUndefined();
    expect(await conversionCommandArtifactCounts(receipt.commandId)).toEqual(factsBefore);

    const unrelatedMembershipPaymentFactId = "fact_stage47_applied_conversion_unrelated_membership_payment";
    await expect(db.insertInto("membership_payment_facts").values({
      fact_id: unrelatedMembershipPaymentFactId,
      membership_order_id: demo.membershipOrderId,
      fact_type: "COLLECTION",
      amount_minor: 100,
      net_effect_minor: 100,
      currency: "CNY",
      transaction_reference: "WX-STAGE47-APPLIED-CONVERSION-UNRELATED",
      corrects_fact_id: null,
      reverses_fact_id: null,
      source_type: "DIRECT_WECOM",
      source_order_id: null,
      source_collection_fact_id: null,
      note: "不得复用已完成转会员命令登记无关会员收款",
      command_id: receipt.commandId,
      business_date: await propertyLocalToday(db, demo.propertyId)
    }).execute()).rejects.toMatchObject({
      constraint: "stage13_conversion_command_fact_exclusivity"
    });
    expect(await db.selectFrom("membership_payment_facts")
      .select("fact_id")
      .where("fact_id", "=", unrelatedMembershipPaymentFactId)
      .executeTakeFirst()).toBeUndefined();
    expect(await conversionCommandArtifactCounts(receipt.commandId)).toEqual(factsBefore);

    const unrelatedLodgingCollectionFactId = "fact_stage47_applied_conversion_unrelated_lodging_collection";
    await expect(db.insertInto("collection_facts").values({
      fact_id: unrelatedLodgingCollectionFactId,
      order_id: unrelatedStay.orderId,
      fact_type: "COLLECTION",
      amount_minor: 100,
      net_effect_minor: 100,
      currency: "CNY",
      references_fact_id: null,
      reverses_fact_id: null,
      method: "CASH",
      note: "不得复用已完成转会员命令登记无关住宿收款",
      transaction_reference: null,
      pricing_revision_id: unrelatedOrder.current_revision_id,
      command_id: receipt.commandId
    }).execute()).rejects.toMatchObject({
      constraint: "stage13_conversion_initial_lodging_fund_shape"
    });
    expect(await db.selectFrom("collection_facts")
      .select("fact_id")
      .where("fact_id", "=", unrelatedLodgingCollectionFactId)
      .executeTakeFirst()).toBeUndefined();
    expect(await conversionCommandArtifactCounts(receipt.commandId)).toEqual(factsBefore);
  });

  it("keeps EXECUTING and REJECTED conversion commands artifact-free across every child fact table", async () => {
    const memberId = await createMember("STAGE47-NON-APPLIED-PARTIAL-ID", "non-applied-partial");
    const stay = await createCheckedOutStay({
      prefix: "non-applied-partial",
      documentNumber: "STAGE47-NON-APPLIED-PARTIAL-ID",
      transactionReference: "WX-STAGE47-NON-APPLIED-PARTIAL-SOURCE"
    });
    const membershipOrderId = await createDraftMembershipOrder(memberId, "non-applied-partial");
    const membershipPaymentFactId = await recordMembershipPayment(membershipOrderId, "non-applied-partial");
    const order = await db.selectFrom("orders")
      .select(["current_revision_id", "version"])
      .where("id", "=", stay.orderId)
      .executeTakeFirstOrThrow();

    for (const state of ["EXECUTING", "REJECTED"] as const) {
      const stateSuffix = state.toLowerCase();
      const directFacts: Array<{
        kind: string;
        expectedConstraint?: string;
        write: (trx: Transaction<Database>, commandId: string, rowId: string) => Promise<void>;
      }> = [
        {
          kind: "amendment",
          write: async (trx, commandId, rowId) => {
            await trx.insertInto("amendments").values({
              id: rowId,
              order_id: stay.orderId,
              sequence: order.version + 1,
              amendment_type: "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP",
              reason_code: "STAGE13_DIRECT_WRITE_PROBE",
              reason_note: "未完成转换命令不得挂载住宿变更",
              prior_version: order.version,
              new_version: order.version + 1,
              payload: {},
              command_id: commandId
            }).execute();
          }
        },
        {
          kind: "lodging-collection",
          expectedConstraint: "stage13_conversion_initial_lodging_fund_shape",
          write: async (trx, commandId, rowId) => {
            await trx.insertInto("collection_facts").values({
              fact_id: rowId,
              order_id: stay.orderId,
              fact_type: "COLLECTION",
              amount_minor: 100,
              net_effect_minor: 100,
              currency: "CNY",
              references_fact_id: null,
              reverses_fact_id: null,
              method: "WECOM",
              note: "未完成转换命令不得挂载住宿资金",
              transaction_reference: `WX-STAGE47-${state}-${rowId}`,
              pricing_revision_id: order.current_revision_id,
              command_id: commandId
            }).execute();
          }
        },
        {
          kind: "membership-collection",
          write: async (trx, commandId, rowId) => {
            await trx.insertInto("membership_payment_facts").values({
              fact_id: rowId,
              membership_order_id: membershipOrderId,
              fact_type: "COLLECTION",
              amount_minor: 100,
              net_effect_minor: 100,
              currency: "CNY",
              transaction_reference: `WX-STAGE47-${state}-${rowId}`,
              corrects_fact_id: null,
              reverses_fact_id: null,
              source_type: "DIRECT_WECOM",
              source_order_id: null,
              source_collection_fact_id: null,
              note: "未完成转换命令不得挂载会员资金",
              command_id: commandId,
              business_date: await propertyLocalToday(trx, demo.propertyId)
            }).execute();
          }
        },
        {
          kind: "transfer",
          write: async (trx, commandId, rowId) => {
            await sql`
              ALTER TABLE stay_collection_membership_transfers
              DISABLE TRIGGER stay_collection_membership_transfers_validate_insert
            `.execute(trx);
            await trx.insertInto("stay_collection_membership_transfers").values({
              id: rowId,
              property_id: demo.propertyId,
              order_id: stay.orderId,
              source_collection_fact_id: stay.collectionFactId,
              source_reversal_fact_id: stay.collectionFactId,
              membership_order_id: membershipOrderId,
              membership_payment_fact_id: membershipPaymentFactId,
              command_id: commandId
            }).execute();
          }
        },
        {
          kind: "entitlement",
          write: async (trx, commandId, rowId) => {
            await sql`
              ALTER TABLE entitlement_ledger
              DISABLE TRIGGER entitlement_ledger_validate_conversion_consume
            `.execute(trx);
            await trx.insertInto("entitlement_ledger").values({
              fact_id: rowId,
              lot_id: demo.roomLotId,
              entry_type: "CONVERSION_CONSUME",
              quantity_delta: -1,
              service_date: stayDates.arrival,
              order_id: stay.orderId,
              coverage_id: null,
              reason: "STAGE13_DIRECT_WRITE_PROBE",
              command_id: commandId
            }).execute();
          }
        },
        {
          kind: "entitlement-adjust",
          write: async (trx, commandId, rowId) => {
            await trx.insertInto("entitlement_ledger").values({
              fact_id: rowId,
              lot_id: demo.roomLotId,
              entry_type: "ADJUST",
              quantity_delta: 0,
              service_date: null,
              order_id: stay.orderId,
              coverage_id: null,
              reason: "STAGE13_DIRECT_ADJUST_PROBE",
              command_id: commandId
            }).execute();
          }
        },
        {
          kind: "entitlement-expire",
          write: async (trx, commandId, rowId) => {
            await trx.insertInto("entitlement_ledger").values({
              fact_id: rowId,
              lot_id: demo.roomLotId,
              entry_type: "EXPIRE",
              quantity_delta: 0,
              service_date: stayDates.arrival,
              order_id: stay.orderId,
              coverage_id: null,
              reason: "STAGE13_DIRECT_EXPIRE_PROBE",
              command_id: commandId
            }).execute();
          }
        },
        {
          kind: "membership-order",
          write: async (trx, commandId, rowId) => {
            await insertRawDraftMembershipOrder({
              membershipOrderId: rowId,
              memberId,
              commandId
            }, trx);
          }
        }
      ];

      for (const directFact of directFacts) {
        const commandId = `command_stage47_non_applied_${stateSuffix}_${directFact.kind}`;
        const rowId = `stage47_non_applied_${stateSuffix}_${directFact.kind}`;
        await insertRawConversionExecution(commandId, state);
        expect(await conversionCommandArtifactCounts(commandId)).toEqual({
          amendments: 0,
          lodgingCollections: 0,
          membershipCollections: 0,
          transfers: 0,
          entitlements: 0,
          membershipOrders: 0
        });

        const write = db.transaction().execute((trx) => directFact.write(trx, commandId, rowId));
        await expect(write).rejects.toMatchObject({
          constraint: directFact.expectedConstraint ?? "stage13_conversion_execution_state"
        });
        expect(await conversionCommandArtifactCounts(commandId)).toEqual({
          amendments: 0,
          lodgingCollections: 0,
          membershipCollections: 0,
          transfers: 0,
          entitlements: 0,
          membershipOrders: 0
        });
        expect(await db.selectFrom("command_executions")
          .select("state")
          .where("id", "=", commandId)
          .executeTakeFirstOrThrow()).toEqual({ state });
      }
    }
  });

  it("rejects applied conversion state regression and closed-membership-funds command bypasses", async () => {
    const memberId = await createMember("STAGE47-STATE-REGRESSION-ID", "state-regression");
    const stay = await createCheckedOutStay({
      prefix: "state-regression",
      documentNumber: "STAGE47-STATE-REGRESSION-ID",
      transactionReference: "WX-STAGE47-STATE-REGRESSION-SOURCE"
    });
    const envelope = conversionEnvelope({
      orderId: stay.orderId,
      memberId,
      collectionFactId: stay.collectionFactId,
      remainingPaymentTransactionReference: "WX-STAGE47-STATE-REGRESSION-REMAINING"
    });
    const prepared = await preview(envelope, "state-regression-conversion");
    const receipt = await confirmPrepared(envelope, prepared, "state-regression-conversion");
    expect(receipt.businessCommitted).toBe(true);
    const membershipOrderId = receipt.result!.membershipOrderId as string;

    for (const state of ["EXECUTING", "REJECTED"] as const) {
      await expect(db.updateTable("command_executions")
        .set({ state, completed_at: state === "REJECTED" ? new Date() : null })
        .where("id", "=", receipt.commandId)
        .execute()).rejects.toMatchObject({
          code: "55000",
          message: "command execution state may only advance from EXECUTING to a completed state"
        });
      expect(await db.selectFrom("command_executions")
        .select("state")
        .where("id", "=", receipt.commandId)
        .executeTakeFirstOrThrow()).toEqual({ state: "APPLIED" });

      const suffix = state.toLowerCase();
      const bypassCommandId = `command_stage47_closed_funds_${suffix}`;
      const bypassFactId = `membership_payment_stage47_closed_funds_${suffix}`;
      await insertRawConversionExecution(bypassCommandId, state);
      await expect(db.insertInto("membership_payment_facts").values({
        fact_id: bypassFactId,
        membership_order_id: membershipOrderId,
        fact_type: "COLLECTION",
        amount_minor: 100,
        net_effect_minor: 100,
        currency: "CNY",
        transaction_reference: `WX-STAGE47-CLOSED-FUNDS-${state}`,
        corrects_fact_id: null,
        reverses_fact_id: null,
        source_type: "DIRECT_WECOM",
        source_order_id: null,
        source_collection_fact_id: null,
        note: "不得借其他未完成转会员命令追加资金",
        command_id: bypassCommandId,
        business_date: await propertyLocalToday(db, demo.propertyId)
      }).execute()).rejects.toMatchObject({
        constraint: "stage13_conversion_membership_funds_closed"
      });
      expect(await db.selectFrom("membership_payment_facts")
        .select("fact_id")
        .where("fact_id", "=", bypassFactId)
        .execute()).toHaveLength(0);
    }
  });

  it("rejects ambiguous or unsafe conversion inputs before writing anything", async () => {
    const mismatchMemberId = await createMember("STAGE47-MEMBER-ID", "identity-mismatch");
    const mismatchStay = await createCheckedOutStay({
      prefix: "identity-mismatch",
      guestPhone: "13999990001",
      documentNumber: "STAGE47-GUEST-ID",
      transactionReference: "WX-STAGE47-IDENTITY-SOURCE"
    });
    await expect(preview(conversionEnvelope({
      orderId: mismatchStay.orderId,
      memberId: mismatchMemberId,
      collectionFactId: mismatchStay.collectionFactId,
      remainingPaymentTransactionReference: "WX-STAGE47-IDENTITY-REMAINING"
    }), "identity-mismatch-conversion")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining("手机号必须与主要住宿人一致")
    });
    expect(await db.selectFrom("stay_collection_membership_transfers").select("id").execute()).toHaveLength(0);

    await db.destroy();
    db = await resetDatabase(databaseUrl);
    const productMemberId = await createMember("STAGE47-PRODUCT-ID", "product-mismatch");
    const productStay = await createCheckedOutStay({
      prefix: "product-mismatch",
      documentNumber: "STAGE47-PRODUCT-ID",
      transactionReference: "WX-STAGE47-PRODUCT-SOURCE"
    });
    await expect(preview(conversionEnvelope({
      orderId: productStay.orderId,
      memberId: productMemberId,
      collectionFactId: productStay.collectionFactId,
      membershipProductId: products.privateSingle,
      agreedPriceMinor: 216_000,
      remainingPaymentTransactionReference: "WX-STAGE47-PRODUCT-REMAINING"
    }), "product-mismatch-conversion")).rejects.toMatchObject({
      code: "ENTITLEMENT_CONFLICT",
      message: expect.stringContaining("不适用于本次住宿房型")
    });
    expect(await db.selectFrom("stay_collection_membership_transfers").select("id").execute()).toHaveLength(0);

    await db.destroy();
    db = await resetDatabase(databaseUrl);
    const priceMemberId = await createMember("STAGE47-PRICE-ID", "price-guard");
    const priceStay = await createCheckedOutStay({
      prefix: "price-guard",
      documentNumber: "STAGE47-PRICE-ID",
      transactionReference: "WX-STAGE47-PRICE-SOURCE"
    });
    await expect(preview(conversionEnvelope({
      orderId: priceStay.orderId,
      memberId: priceMemberId,
      collectionFactId: priceStay.collectionFactId,
      agreedPriceMinor: 58_000,
      priceAdjustmentReason: "测试成交价低于用于升级的住宿收款"
    }), "price-too-low-conversion")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining("会员成交价不能低于本次用于升级")
    });
    await expect(preview(conversionEnvelope({
      orderId: priceStay.orderId,
      memberId: priceMemberId,
      collectionFactId: priceStay.collectionFactId
    }), "missing-remaining-transaction")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining("必须填写差额企业微信交易单号")
    });
    await expect(preview(conversionEnvelope({
      orderId: priceStay.orderId,
      memberId: priceMemberId,
      collectionFactId: priceStay.collectionFactId,
      remainingPaymentTransactionReference: "WX-STAGE47-PRICE-SOURCE"
    }), "reused-remaining-transaction")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining("不能沿用原住宿收款交易单号")
    });
    expect(await db.selectFrom("stay_collection_membership_transfers").select("id").execute()).toHaveLength(0);

    await db.destroy();
    db = await resetDatabase(databaseUrl);
    const partialMemberId = await createMember("STAGE47-PARTIAL-ID", "partial-net");
    const partialStay = await createCheckedOutStay({
      prefix: "partial-net",
      documentNumber: "STAGE47-PARTIAL-ID",
      collectionAmountMinor: 1_000,
      transactionReference: "WX-STAGE47-PARTIAL-A"
    });
    const secondCollection = await execute({
      commandType: "RECORD_COLLECTION",
      input: {
        propertyId: demo.propertyId,
        orderId: partialStay.orderId,
        amountMinor: 59_000,
        method: "WECOM",
        transactionReference: "WX-STAGE47-PARTIAL-B",
        note: "第二笔有效住宿收款"
      }
    }, "partial-net-second-collection");
    await expect(preview(conversionEnvelope({
      orderId: partialStay.orderId,
      memberId: partialMemberId,
      collectionFactId: secondCollection.result!.factId as string,
      remainingPaymentTransactionReference: "WX-STAGE47-PARTIAL-REMAINING"
    }), "partial-net-conversion")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining("升级会员必须一次转入全部当前可留存的企微住宿净收款")
    });
    expect(await db.selectFrom("stay_collection_membership_transfers").select("id").execute()).toHaveLength(0);

    await db.destroy();
    db = await resetDatabase(databaseUrl);
    const staleReferenceMemberId = await createMember("STAGE47-STALE-REF-ID", "stale-ref");
    const staleReferenceStay = await createCheckedOutStay({
      prefix: "stale-ref",
      documentNumber: "STAGE47-STALE-REF-ID",
      collectionAmountMinor: 1_000,
      transactionReference: "WX-STAGE47-STALE-OLD"
    });
    await execute({
      commandType: "REVERSE_FACT",
      input: {
        propertyId: demo.propertyId,
        orderId: staleReferenceStay.orderId,
        reversesFactId: staleReferenceStay.collectionFactId,
        note: "旧住宿收款录错后冲销"
      }
    }, "stale-ref-reverse-old");
    const activeCollection = await execute({
      commandType: "RECORD_COLLECTION",
      input: {
        propertyId: demo.propertyId,
        orderId: staleReferenceStay.orderId,
        amountMinor: 59_000,
        method: "WECOM",
        transactionReference: "WX-STAGE47-STALE-ACTIVE",
        note: "当前有效住宿收款"
      }
    }, "stale-ref-active-collection");
    await expect(preview(conversionEnvelope({
      orderId: staleReferenceStay.orderId,
      memberId: staleReferenceMemberId,
      collectionFactId: activeCollection.result!.factId as string,
      remainingPaymentTransactionReference: "WX-STAGE47-STALE-OLD"
    }), "stale-ref-conversion")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining("住宿资金记录包含非企微、冲销或无法核对的收退款事实")
    });
    expect(await db.selectFrom("stay_collection_membership_transfers").select("id").execute()).toHaveLength(0);
  });

  it("transfers only the remaining WeCom amount when a lodging collection was partially refunded", async () => {
    const memberId = await createMember("STAGE47-REFUNDED-ID", "refunded");
    const stay = await createCheckedOutStay({
      prefix: "refunded",
      documentNumber: "STAGE47-REFUNDED-ID",
      transactionReference: "WX-STAGE47-REFUNDED-SOURCE"
    });
    await execute({
      commandType: "RECORD_REFUND",
      input: {
        propertyId: demo.propertyId,
        orderId: stay.orderId,
        referencesFactId: stay.collectionFactId,
        amountMinor: 1_000,
        method: "WECOM",
        refundReference: "REFUND-stay-collection-membership-conversion-1",
        note: "部分退款后按剩余企微净额升级会员"
      }
    }, "refunded-source-refund");

    const envelope = conversionEnvelope({
      orderId: stay.orderId,
      memberId,
      collectionFactId: stay.collectionFactId,
      remainingPaymentTransactionReference: "WX-STAGE47-REFUNDED-REMAINING"
    });
    const prepared = await preview(envelope, "refunded-source-conversion");
    expect(prepared.preview.effect).toMatchObject({
      transfer: {
        total: { currency: "CNY", minorUnits: 58_000 },
        collections: [{ factId: stay.collectionFactId, amount: { currency: "CNY", minorUnits: 58_000 } }]
      },
      remainingPayment: {
        amount: { currency: "CNY", minorUnits: 104_000 },
        transactionReference: "WX-STAGE47-REFUNDED-REMAINING"
      }
    });

    const receipt = await confirmPrepared(envelope, prepared, "refunded-source-conversion");
    expect(receipt.businessCommitted, JSON.stringify(receipt.error)).toBe(true);
    expect(receipt.result).toMatchObject({
      transferredCollectionFactIds: [stay.collectionFactId],
      transferredAmount: { currency: "CNY", minorUnits: 58_000 },
      remainingPaymentAmount: { currency: "CNY", minorUnits: 104_000 }
    });
    const lodgingNet = await db.selectFrom("collection_facts")
      .select(sql<number>`coalesce(sum(net_effect_minor), 0)::integer`.as("net"))
      .where("order_id", "=", stay.orderId)
      .executeTakeFirstOrThrow();
    expect(lodgingNet.net).toBe(0);
    const transferPayment = await db.selectFrom("membership_payment_facts")
      .select(["amount_minor", "source_type", "source_collection_fact_id"])
      .where("membership_order_id", "=", receipt.result!.membershipOrderId as string)
      .where("source_type", "=", "STAY_COLLECTION_TRANSFER")
      .executeTakeFirstOrThrow();
    expect(transferPayment).toEqual({
      amount_minor: 58_000,
      source_type: "STAY_COLLECTION_TRANSFER",
      source_collection_fact_id: stay.collectionFactId
    });
  });

  it("fails closed at the entry and preview for a historical WeCom refund that still carries its own transaction reference", async () => {
    const memberId = await createMember("STAGE86-LEGACY-REFUND-REFERENCE-ID", "legacy-refund-reference");
    const stay = await createCheckedOutStay({
      prefix: "legacy-refund-reference",
      documentNumber: "STAGE86-LEGACY-REFUND-REFERENCE-ID",
      skipCheckOut: true,
      transactionReference: "WX-STAGE86-LEGACY-REFUND-SOURCE"
    });
    const refund = await execute({
      commandType: "RECORD_REFUND",
      input: {
        propertyId: demo.propertyId,
        orderId: stay.orderId,
        referencesFactId: stay.collectionFactId,
        amountMinor: 1_000,
        method: "WECOM",
        refundReference: "REFUND-stay-collection-membership-conversion-2",
        note: "构造迁移 032 前遗留的企微退款交易单号"
      }
    }, "legacy-refund-reference-refund");

    // Migration 009 required a refund transaction number. Reproduce that
    // immutable historical shape without weakening the current write guard.
    await db.transaction().execute(async (trx) => {
      await sql`ALTER TABLE collection_facts DISABLE TRIGGER collection_facts_append_only`.execute(trx);
      await trx.updateTable("collection_facts")
        .set({ transaction_reference: "WX-STAGE86-LEGACY-REFUND" })
        .where("fact_id", "=", refund.result!.factId as string)
        .executeTakeFirstOrThrow();
      await sql`ALTER TABLE collection_facts ENABLE TRIGGER collection_facts_append_only`.execute(trx);
    });

    const before = await conversionRollbackSnapshot(stay.orderId, memberId);
    const view = await writableOrderView(stay.orderId);
    expect(view.allowedActions.find((action) => action.code === "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP"))
      .toMatchObject({ enabled: false, disabledReason: "NO_TRANSFERABLE_COLLECTION" });
    await expect(preview(conversionEnvelope({
      orderId: stay.orderId,
      memberId,
      collectionFactId: stay.collectionFactId,
      remainingPaymentTransactionReference: "WX-STAGE86-LEGACY-REFUND-MEMBER"
    }), "legacy-refund-reference-conversion")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining("住宿资金记录包含非企微、冲销或无法核对的收退款事实")
    });
    expect(await conversionRollbackSnapshot(stay.orderId, memberId)).toEqual(before);
  });

  it("fails closed at the entry when a historical lodging fact currency does not match the order", async () => {
    const memberId = await createMember("STAGE86-CURRENCY-MISMATCH-ID", "currency-mismatch");
    const stay = await createCheckedOutStay({
      prefix: "currency-mismatch",
      documentNumber: "STAGE86-CURRENCY-MISMATCH-ID",
      skipCheckOut: true,
      transactionReference: "WX-STAGE86-CURRENCY-MISMATCH-SOURCE"
    });
    await db.transaction().execute(async (trx) => {
      await sql`ALTER TABLE collection_facts DISABLE TRIGGER collection_facts_append_only`.execute(trx);
      await sql`
        UPDATE collection_facts
        SET
          currency = 'USD',
          created_at = GREATEST(
            created_at,
            (
              SELECT max(amendment.created_at) + interval '1 microsecond'
              FROM amendments AS amendment
              WHERE amendment.order_id = ${stay.orderId}
            )
          )
        WHERE fact_id = ${stay.collectionFactId}
      `.execute(trx);
      await sql`ALTER TABLE collection_facts ENABLE TRIGGER collection_facts_append_only`.execute(trx);
    });

    const before = await conversionRollbackSnapshot(stay.orderId, memberId);
    const view = await writableOrderView(stay.orderId);
    expect(view.allowedActions.find((action) => action.code === "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP"))
      .toMatchObject({ enabled: false, disabledReason: "NO_TRANSFERABLE_COLLECTION" });
    await expect(preview(conversionEnvelope({
      orderId: stay.orderId,
      memberId,
      collectionFactId: stay.collectionFactId,
      remainingPaymentTransactionReference: "WX-STAGE86-CURRENCY-MISMATCH-MEMBER"
    }), "currency-mismatch-conversion")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining("无法核对的收退款事实")
    });
    expect(await conversionRollbackSnapshot(stay.orderId, memberId)).toEqual(before);
  });

  it("rejects non-WeCom or ambiguous channels and disables the action for mixed funds", async () => {
    const memberId = await createMember("STAGE47-CHANNEL-ID", "channel-guard");
    const externalStay = await createCheckedOutStay({
      prefix: "external-channel",
      documentNumber: "STAGE47-CHANNEL-ID",
      bookingChannelCode: "MEITUAN",
      skipCollection: true
    });
    await expect(preview(conversionEnvelope({
      orderId: externalStay.orderId,
      memberId,
      collectionFactId: "fact_external_placeholder",
      remainingPaymentTransactionReference: "WX-STAGE47-EXTERNAL-REMAINING"
    }), "external-channel-conversion")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining("外部渠道订单")
    });
    let view = await writableOrderView(externalStay.orderId);
    expect(view.allowedActions.find((action) => action.code === "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP"))
      .toMatchObject({ enabled: false, disabledReason: expect.stringContaining("外部渠道订单") });

    await db.destroy();
    db = await resetDatabase(databaseUrl);
    const mixedMemberId = await createMember("STAGE47-MIXED-ID", "mixed-funds");
    const mixedStay = await createCheckedOutStay({
      prefix: "mixed-funds",
      documentNumber: "STAGE47-MIXED-ID",
      collectionAmountMinor: 59_000,
      transactionReference: "WX-STAGE47-MIXED-SOURCE"
    });
    await execute({
      commandType: "RECORD_COLLECTION",
      input: {
        propertyId: demo.propertyId,
        orderId: mixedStay.orderId,
        amountMinor: 1_000,
        method: "CASH",
        note: "Cashier A"
      }
    }, "mixed-cash-collection");
    view = await writableOrderView(mixedStay.orderId);
    expect(view.allowedActions.find((action) => action.code === "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP"))
      .toMatchObject({ enabled: false, disabledReason: "NO_TRANSFERABLE_COLLECTION" });
    await expect(preview(conversionEnvelope({
      orderId: mixedStay.orderId,
      memberId: mixedMemberId,
      collectionFactId: mixedStay.collectionFactId,
      remainingPaymentTransactionReference: "WX-STAGE47-MIXED-REMAINING"
    }), "mixed-funds-conversion")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining("住宿资金记录包含非企微、冲销或无法核对的收退款事实")
    });
    expect(await db.selectFrom("stay_collection_membership_transfers").select("id").execute()).toHaveLength(0);
  });

  it("fails closed for stale previews and concurrent confirmations without duplicating membership artifacts", async () => {
    const staleMemberId = await createMember("STAGE47-STALE-PREVIEW-ID", "stale-preview");
    const staleStay = await createCheckedOutStay({
      prefix: "stale-preview",
      documentNumber: "STAGE47-STALE-PREVIEW-ID",
      transactionReference: "WX-STAGE47-STALE-PREVIEW-SOURCE"
    });
    const staleEnvelope = conversionEnvelope({
      orderId: staleStay.orderId,
      memberId: staleMemberId,
      collectionFactId: staleStay.collectionFactId,
      remainingPaymentTransactionReference: "WX-STAGE47-STALE-PREVIEW-REMAINING"
    });
    const stalePrepared = await preview(staleEnvelope, "stale-preview-conversion");
    const beforeStale = await conversionArtifactCounts(staleStay.orderId);
    await execute({
      commandType: "RECORD_COLLECTION",
      input: {
        propertyId: demo.propertyId,
        orderId: staleStay.orderId,
        amountMinor: 1_000,
        method: "WECOM",
        transactionReference: "WX-STAGE47-STALE-PREVIEW-EXTRA",
        note: "核对后又登记了一笔住宿收款"
      }
    }, "stale-preview-extra-collection");
    const staleReceipt = await confirmPrepared(staleEnvelope, stalePrepared, "stale-preview-conversion");
    expect(staleReceipt).toMatchObject({
      executionStatus: "NOT_EXECUTED",
      businessCommitted: false,
      error: { code: "PREVIEW_STALE" }
    });
    expect(await conversionArtifactCounts(staleStay.orderId)).toEqual({
      ...beforeStale,
      pricingRevisions: beforeStale.pricingRevisions
    });

    await db.destroy();
    db = await resetDatabase(databaseUrl);
    const concurrentMemberId = await createMember("STAGE47-CONCURRENT-ID", "concurrent");
    const concurrentStay = await createCheckedOutStay({
      prefix: "concurrent",
      documentNumber: "STAGE47-CONCURRENT-ID",
      transactionReference: "WX-STAGE47-CONCURRENT-SOURCE"
    });
    const concurrentEnvelope = conversionEnvelope({
      orderId: concurrentStay.orderId,
      memberId: concurrentMemberId,
      collectionFactId: concurrentStay.collectionFactId,
      remainingPaymentTransactionReference: "WX-STAGE47-CONCURRENT-REMAINING"
    });
    const first = await preview(concurrentEnvelope, "concurrent-conversion-a");
    const second = await preview(concurrentEnvelope, "concurrent-conversion-b");
    const firstConfirmation = {
      propertyId: demo.propertyId,
      commandType: "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP" as const,
      confirmation: true as const,
      expectedEffectHash: first.preview.effectHash,
      reason: { code: "STAGE47_ACCEPTANCE", note: "Concurrent conversion A" }
    };
    const firstMetadata = { idempotencyKey: "stage47-concurrent-confirm-a", correlationId: "stage47-concurrent-confirm-a" };
    const firstReceipt = await confirmCommandPreview(db, principal, first.preview.previewId, firstConfirmation, firstMetadata);
    const replayReceipt = await confirmCommandPreview(db, principal, first.preview.previewId, firstConfirmation, firstMetadata);
    expect(replayReceipt.receiptId).toBe(firstReceipt.receiptId);
    const secondReceipt = await confirmCommandPreview(db, principal, second.preview.previewId, {
      propertyId: demo.propertyId,
      commandType: "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP",
      confirmation: true,
      expectedEffectHash: second.preview.effectHash,
      reason: { code: "STAGE47_ACCEPTANCE", note: "Concurrent conversion B" }
    }, metadata("stage47-concurrent-confirm-b"));
    expect(firstReceipt.businessCommitted).toBe(true);
    expect(secondReceipt).toMatchObject({ executionStatus: "NOT_EXECUTED", businessCommitted: false, error: { code: "PREVIEW_STALE" } });
    expect(await db.selectFrom("stay_collection_membership_transfers").select("id").where("order_id", "=", concurrentStay.orderId).execute()).toHaveLength(1);
    expect(await db.selectFrom("membership_orders").select("id").where("created_by_command_id", "=", firstReceipt.commandId).execute()).toHaveLength(1);
    expect(await db.selectFrom("entitlement_ledger").select("fact_id").where("order_id", "=", concurrentStay.orderId).where("entry_type", "=", "CONVERSION_CONSUME").execute()).toHaveLength(7);
    expect(await db.selectFrom("amendments").select("id").where("order_id", "=", concurrentStay.orderId).where("amendment_type", "=", "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP").execute()).toHaveLength(1);
  });

  it("transfers all split WeCom lodging collections without an arbitrary 20-payment cap", async () => {
    const memberId = await createMember("STAGE47-MANY-ID", "many-collections");
    const stay = await createCheckedOutStay({
      prefix: "many-collections",
      documentNumber: "STAGE47-MANY-ID",
      collectionAmountMinor: 100,
      transactionReference: "WX-STAGE47-MANY-00"
    });
    const collectionFactIds = [stay.collectionFactId];
    for (let index = 1; index <= 20; index += 1) {
      const receipt = await execute({
        commandType: "RECORD_COLLECTION",
        input: {
          propertyId: demo.propertyId,
          orderId: stay.orderId,
          amountMinor: 100,
          method: "WECOM",
          transactionReference: `WX-STAGE47-MANY-${String(index).padStart(2, "0")}`,
          note: "分笔住宿收款"
        }
      }, `many-collections-${index}`);
      collectionFactIds.push(receipt.result!.factId as string);
    }
    expect(collectionFactIds).toHaveLength(21);
    const prepared = await preview(conversionEnvelope({
      orderId: stay.orderId,
      memberId,
      collectionFactId: stay.collectionFactId,
      collectionFactIds,
      remainingPaymentTransactionReference: "WX-STAGE47-MANY-REMAINING"
    }), "many-collections-conversion");
    expect(prepared.preview.effect).toMatchObject({
      transfer: {
        total: { currency: "CNY", minorUnits: 2_100 }
      },
      remainingPayment: {
        amount: { currency: "CNY", minorUnits: 159_900 }
      }
    });
    const receipt = await confirmPrepared(conversionEnvelope({
      orderId: stay.orderId,
      memberId,
      collectionFactId: stay.collectionFactId,
      collectionFactIds,
      remainingPaymentTransactionReference: "WX-STAGE47-MANY-REMAINING"
    }), prepared, "many-collections-conversion");
    expect(receipt.businessCommitted).toBe(true);
    expect(receipt.result).toMatchObject({
      transferredAmount: { currency: "CNY", minorUnits: 2_100 }
    });
    const transferredCollectionFactIds = receipt.result!.transferredCollectionFactIds as string[];
    expect(transferredCollectionFactIds).toHaveLength(collectionFactIds.length);
    expect(new Set(transferredCollectionFactIds)).toEqual(new Set(collectionFactIds));
    expect(await db.selectFrom("stay_collection_membership_transfers").select("id").where("order_id", "=", stay.orderId).execute()).toHaveLength(21);
  });

  describe("8.6 in-house stay membership conversion fulfillment", () => {
    it("fails closed before preview when the target member is linked to more than the current property", async () => {
      const prefix = "inhouse-multi-property-preview";
      const memberId = await createMember("STAGE86-MULTI-PROPERTY-PREVIEW-ID", prefix);
      const stay = await createCheckedOutStay({
        prefix,
        documentNumber: "STAGE86-MULTI-PROPERTY-PREVIEW-ID",
        skipCheckOut: true,
        skipCollection: true
      });
      await linkMemberToAdditionalProperty(memberId);
      const before = await conversionRollbackSnapshot(stay.orderId, memberId);

      await expect(withPropertyClockForTesting(new Date("2026-09-02T12:00:00.000Z"), () => preview(conversionEnvelope({
        orderId: stay.orderId,
        memberId,
        collectionFactId: "",
        collectionFactIds: [],
        remainingPaymentTransactionReference: "WX-STAGE86-MULTI-PROPERTY-PREVIEW-REMAINING"
      }), "inhouse-multi-property-preview-conversion"))).rejects.toMatchObject({
        code: "VALIDATION_ERROR",
        message: "当前版本仅支持单门店会员；该会员已关联其他门店，不能升级会员"
      });
      expect(await conversionRollbackSnapshot(stay.orderId, memberId)).toEqual(before);
    });

    it("rejects confirmation without conversion artifacts when a second property link appears after preview", async () => {
      const prefix = "inhouse-multi-property-confirm";
      const memberId = await createMember("STAGE86-MULTI-PROPERTY-CONFIRM-ID", prefix);
      const stay = await createCheckedOutStay({
        prefix,
        documentNumber: "STAGE86-MULTI-PROPERTY-CONFIRM-ID",
        skipCheckOut: true,
        skipCollection: true
      });
      const envelope = conversionEnvelope({
        orderId: stay.orderId,
        memberId,
        collectionFactId: "",
        collectionFactIds: [],
        remainingPaymentTransactionReference: "WX-STAGE86-MULTI-PROPERTY-CONFIRM-REMAINING"
      });
      const prepared = await withPropertyClockForTesting(new Date("2026-09-02T12:00:00.000Z"), () =>
        preview(envelope, "inhouse-multi-property-confirm-conversion")
      );
      const before = await conversionRollbackSnapshot(stay.orderId, memberId);
      await linkMemberToAdditionalProperty(memberId);

      const receipt = await withPropertyClockForTesting(new Date("2026-09-02T12:00:00.000Z"), () =>
        confirmPrepared(envelope, prepared, "inhouse-multi-property-confirm-conversion")
      );
      expect(receipt).toMatchObject({
        executionStatus: "NOT_EXECUTED",
        businessCommitted: false,
        error: { code: "PREVIEW_STALE" }
      });
      expect(await conversionCommandArtifactCounts(receipt.commandId)).toEqual({
        amendments: 0,
        lodgingCollections: 0,
        membershipCollections: 0,
        transfers: 0,
        entitlements: 0,
        membershipOrders: 0
      });
      expect(await conversionRollbackSnapshot(stay.orderId, memberId)).toEqual(before);
    });

    it("marks a zero-collection in-house stay as upgraded without creating a fictitious zero payment", async () => {
      const converted = await createInHouseConversion({
        prefix: "inhouse-zero-collection",
        skipCollection: true
      });
      expect(converted.receipt.result).toMatchObject({
        transferredCollectionFactIds: [],
        lodgingReversalFactIds: [],
        transferIds: [],
        transferredAmount: { currency: "CNY", minorUnits: 0 },
        remainingPaymentAmount: { currency: "CNY", minorUnits: 162_000 }
      });
      const order = await db.selectFrom("orders")
        .innerJoin("stays", "stays.order_id", "orders.id")
        .innerJoin("pricing_revisions", "pricing_revisions.id", "orders.current_revision_id")
        .select([
          "orders.status as orderStatus",
          "orders.member_id as memberId",
          "orders.member_contract_id as memberContractId",
          "stays.status as stayStatus",
          "pricing_revisions.current_contract_amount_minor as currentContractAmountMinor"
        ])
        .where("orders.id", "=", converted.stay.orderId)
        .executeTakeFirstOrThrow();
      expect(order).toEqual({
        orderStatus: "CHECKED_IN",
        memberId: converted.memberId,
        memberContractId: converted.contractId,
        stayStatus: "IN_HOUSE",
        currentContractAmountMinor: 0
      });
      expect(await db.selectFrom("collection_facts")
        .select("fact_id")
        .where("order_id", "=", converted.stay.orderId)
        .execute()).toEqual([]);
      expect(await db.selectFrom("stay_collection_membership_transfers")
        .select("id")
        .where("order_id", "=", converted.stay.orderId)
        .execute()).toEqual([]);
      expect(await db.selectFrom("membership_payment_facts")
        .select(["amount_minor", "source_type", "transaction_reference"])
        .where("membership_order_id", "=", converted.membershipOrderId)
        .execute()).toEqual([{
        amount_minor: 162_000,
        source_type: "DIRECT_WECOM",
        transaction_reference: "WX-STAGE86-INHOUSE-ZERO-COLLECTION-REMAINING"
      }]);
      const coverage = await db.selectFrom("coverage_items")
        .select(["id", "service_date", "status"])
        .where("order_id", "=", converted.stay.orderId)
        .orderBy("service_date")
        .execute();
      expect(coverage).toEqual(serviceDates(stayDates.arrival, stayDates.departure)
        .map((service_date) => expect.objectContaining({ service_date, status: "CONSUMED" })));
      const contract = await db.selectFrom("member_contracts")
        .select("valid_from")
        .where("id", "=", converted.contractId)
        .executeTakeFirstOrThrow();
      expect(contract.valid_from).toBe(stayDates.arrival);
      expect(coverage.filter((item) => item.service_date < contract.valid_from)
        .map((item) => item.service_date)).toEqual([]);
      expect(converted.receipt.result).toMatchObject({
        conversionCoverageIds: coverage.map((item) => item.id)
      });
      const conversionLedger = await db.selectFrom("entitlement_ledger")
        .select(["entry_type", "quantity_delta", "service_date"])
        .where("order_id", "=", converted.stay.orderId)
        .where("entry_type", "=", "CONVERSION_CONSUME")
        .orderBy("service_date")
        .execute();
      expect(conversionLedger).toEqual(serviceDates(stayDates.arrival, stayDates.departure)
        .map((service_date) => ({ entry_type: "CONVERSION_CONSUME", quantity_delta: -1, service_date })));
      expect((await getOrderView(db, converted.stay.orderId)).membershipConversion).toEqual({
        membershipOrderId: converted.membershipOrderId,
        memberId: converted.memberId,
        contractId: converted.contractId,
        entitlementLotId: converted.entitlementLotId,
        commandId: converted.receipt.commandId
      });

      const beforeClosedFundsAction = await conversionRollbackSnapshot(converted.stay.orderId, converted.memberId);
      await expect(preview({
        commandType: "RECORD_COLLECTION",
        input: {
          propertyId: demo.propertyId,
          orderId: converted.stay.orderId,
          amountMinor: 1_000,
          method: "WECOM",
          transactionReference: "WX-STAGE86-ZERO-AFTER-CONVERSION",
          note: "零转入升级后不得再追加住宿收款"
        }
      }, "inhouse-zero-after-conversion-collection")).rejects.toMatchObject({
        code: "AGGREGATE_VERSION_CONFLICT"
      });
      await expect(preview(conversionEnvelope({
        orderId: converted.stay.orderId,
        memberId: converted.memberId,
        collectionFactId: "",
        collectionFactIds: [],
        remainingPaymentTransactionReference: "WX-STAGE86-ZERO-REPEATED-CONVERSION"
      }), "inhouse-zero-repeated-conversion")).rejects.toMatchObject({
        code: "AGGREGATE_VERSION_CONFLICT"
      });
      expect(await conversionRollbackSnapshot(converted.stay.orderId, converted.memberId)).toEqual(beforeClosedFundsAction);
    });

    it("rejects untyped consumed coverage, pre-validity held coverage, and direct consumed release", async () => {
      const converted = await createInHouseConversion({
        prefix: "inhouse-coverage-write-guards",
        skipCollection: true
      });
      const source = await db.selectFrom("coverage_items")
        .selectAll()
        .where("order_id", "=", converted.stay.orderId)
        .where("service_date", "=", stayDates.arrival)
        .executeTakeFirstOrThrow();

      await expect(db.insertInto("coverage_items").values({
        ...source,
        id: "coverage_untyped_consumed_guard",
        created_at: new Date(),
        updated_at: new Date()
      }).execute()).rejects.toMatchObject({
        code: "55000",
        constraint: "coverage_conversion_consumed_insert"
      });

      await expect(db.transaction().execute(async trx => {
        // 模拟旧版次日生效合同，确保测试命中有效期约束，而不是房晚重复约束。
        await trx.updateTable("member_contracts").set({ valid_from: shiftDate(stayDates.arrival, 1) }).where("id", "=", source.contract_id).execute();
        await trx.insertInto("coverage_items").values({
        ...source,
        id: "coverage_pre_validity_held_guard",
        service_date: stayDates.arrival,
        status: "HELD",
        created_at: new Date(),
        updated_at: new Date()
        }).execute();
      })).rejects.toMatchObject({
        code: "23514",
        constraint: "coverage_items_entitlement_valid"
      });

      await expect(db.updateTable("coverage_items")
        .set({ status: "RELEASED", updated_at: new Date() })
        .where("id", "=", source.id)
        .execute()).rejects.toMatchObject({
        code: "55000",
        constraint: "coverage_status_typed_transition"
      });
      expect(await db.selectFrom("coverage_items")
        .select("status")
        .where("id", "=", source.id)
        .executeTakeFirstOrThrow()).toEqual({ status: "CONSUMED" });
    });

    it("rejects fake typed conversion coverage with a mismatched revision, order, member, contract, or lot", async () => {
      const converted = await createInHouseConversion({
        prefix: "inhouse-conversion-coverage-binding",
        skipCollection: true
      });
      const other = await createInHouseConversion({
        prefix: "inhouse-conversion-coverage-binding-other",
        skipCollection: true,
        unitId: "unit_room_d_gen_04"
      });
      const source = await db.selectFrom("coverage_items")
        .selectAll()
        .where("order_id", "=", converted.stay.orderId)
        .where("service_date", "=", stayDates.arrival)
        .executeTakeFirstOrThrow();
      const originalRevision = await db.selectFrom("pricing_revisions")
        .select("id")
        .where("order_id", "=", converted.stay.orderId)
        .where("revision_no", "=", 1)
        .executeTakeFirstOrThrow();

      const mismatches = [
        {
          name: "fake conversion revision",
          values: { held_by_revision_id: originalRevision.id }
        },
        {
          name: "wrong order",
          values: { order_id: other.stay.orderId }
        },
        {
          name: "wrong member graph",
          values: { contract_id: other.contractId, lot_id: other.entitlementLotId }
        },
        {
          name: "wrong contract",
          values: { contract_id: other.contractId }
        },
        {
          name: "wrong lot",
          values: { lot_id: other.entitlementLotId }
        }
      ] as const;

      for (const [index, mismatch] of mismatches.entries()) {
        const coverageId = `coverage_conversion_binding_guard_${index}`;
        const corruptWrite = db.transaction().execute(async (trx) => {
          await sql`ALTER TABLE command_executions DISABLE TRIGGER command_executions_protect_identity`.execute(trx);
          await trx.updateTable("command_executions")
            .set({ state: "EXECUTING", completed_at: null })
            .where("id", "=", converted.receipt.commandId)
            .executeTakeFirstOrThrow();
          await trx.insertInto("coverage_items").values({
            ...source,
            id: coverageId,
            ...mismatch.values,
            created_at: new Date(),
            updated_at: new Date()
          }).execute();
          throw new Error(`coverage guard accepted ${mismatch.name}`);
        });
        await expect(corruptWrite, mismatch.name).rejects.toMatchObject({
          code: "55000",
          constraint: "coverage_conversion_consumed_insert"
        });
        expect(await db.selectFrom("coverage_items")
          .select("id")
          .where("id", "=", coverageId)
          .executeTakeFirst(), mismatch.name).toBeUndefined();
      }
      expect(await db.selectFrom("command_executions")
        .select("state")
        .where("id", "=", converted.receipt.commandId)
        .executeTakeFirstOrThrow()).toEqual({ state: "APPLIED" });
    });

    it("binds a full in-house WeCom lodging transfer to the source fact carrying the original real transaction", async () => {
      const converted = await createInHouseConversion({
        prefix: "inhouse-full-transfer",
        agreedPriceMinor: 59_000,
        priceAdjustmentReason: "住宿企微收款全额转入会员成交价"
      });
      expect(converted.receipt.result).toMatchObject({
        transferredAmount: { currency: "CNY", minorUnits: 59_000 },
        remainingPaymentAmount: { currency: "CNY", minorUnits: 0 }
      });
      expect(await db.selectFrom("membership_payment_facts")
        .select(["amount_minor", "source_type", "source_collection_fact_id", "transaction_reference"])
        .where("membership_order_id", "=", converted.membershipOrderId)
        .execute()).toEqual([{
        amount_minor: 59_000,
        source_type: "STAY_COLLECTION_TRANSFER",
        source_collection_fact_id: converted.stay.collectionFactId,
        transaction_reference: null
      }]);
      expect(await db.selectFrom("collection_facts")
        .select(["fact_id", "method", "transaction_reference"])
        .where("fact_id", "=", converted.stay.collectionFactId)
        .executeTakeFirstOrThrow()).toEqual({
        fact_id: converted.stay.collectionFactId,
        method: "WECOM",
        transaction_reference: "WX-STAGE86-INHOUSE-FULL-TRANSFER-SOURCE"
      });
      expect(await db.selectFrom("membership_payment_facts")
        .select("fact_id")
        .where("membership_order_id", "=", converted.membershipOrderId)
        .where("source_type", "=", "DIRECT_WECOM")
        .execute()).toEqual([]);
    });

    it("rejects a zero membership agreed price before creating any in-house conversion artifact", async () => {
      const memberId = await createMember("STAGE86-ZERO-AGREED-ID", "zero-agreed");
      const stay = await createCheckedOutStay({
        prefix: "zero-agreed",
        documentNumber: "STAGE86-ZERO-AGREED-ID",
        skipCheckOut: true,
        skipCollection: true
      });
      const before = await conversionRollbackSnapshot(stay.orderId, memberId);
      await expect(withPropertyClockForTesting(new Date("2026-09-02T12:00:00.000Z"), () => preview(conversionEnvelope({
        orderId: stay.orderId,
        memberId,
        collectionFactId: "",
        collectionFactIds: [],
        agreedPriceMinor: 0,
        priceAdjustmentReason: "会员成交价不能为零"
      }), "inhouse-zero-agreed-price"))).rejects.toMatchObject({
        code: "VALIDATION_ERROR"
      });
      expect(await conversionRollbackSnapshot(stay.orderId, memberId)).toEqual(before);
    });

    it("allows a fully refunded WeCom fund graph to upgrade with zero transfer and one real direct membership payment", async () => {
      const memberId = await createMember("STAGE86-NET-ZERO-REFUND-ID", "net-zero-refund-allowed");
      const stay = await createCheckedOutStay({
        prefix: "net-zero-refund-allowed",
        documentNumber: "STAGE86-NET-ZERO-REFUND-ID",
        skipCheckOut: true,
        transactionReference: "WX-STAGE86-NET-ZERO-REFUND-SOURCE"
      });
      await execute({
        commandType: "RECORD_REFUND",
        input: {
          propertyId: demo.propertyId,
          orderId: stay.orderId,
          referencesFactId: stay.collectionFactId,
          amountMinor: 59_000,
          method: "WECOM",
          refundReference: "REFUND-stay-collection-membership-conversion-3",
          note: "全额退款后本订单企微净额为零"
        }
      }, "net-zero-refund-allowed-wecom-refund");

      const envelope = conversionEnvelope({
        orderId: stay.orderId,
        memberId,
        collectionFactId: "",
        collectionFactIds: [],
        remainingPaymentTransactionReference: "WX-STAGE86-NET-ZERO-REFUND-MEMBER"
      });
      const prepared = await withPropertyClockForTesting(new Date("2026-09-02T12:00:00.000Z"), () =>
        preview(envelope, "net-zero-refund-allowed-conversion")
      );
      expect(prepared.preview.effect).toMatchObject({
        transfer: { total: { currency: "CNY", minorUnits: 0 }, collections: [] },
        remainingPayment: {
          amount: { currency: "CNY", minorUnits: 162_000 },
          transactionReference: "WX-STAGE86-NET-ZERO-REFUND-MEMBER"
        }
      });

      const receipt = await withPropertyClockForTesting(new Date("2026-09-02T12:00:00.000Z"), () =>
        confirmPrepared(envelope, prepared, "net-zero-refund-allowed-conversion")
      );
      expect(receipt.businessCommitted, JSON.stringify(receipt.error)).toBe(true);
      expect(receipt.result).toMatchObject({
        transferredCollectionFactIds: [],
        lodgingReversalFactIds: [],
        transferIds: [],
        transferredAmount: { currency: "CNY", minorUnits: 0 },
        remainingPaymentAmount: { currency: "CNY", minorUnits: 162_000 }
      });
      expect(await db.selectFrom("stay_collection_membership_transfers")
        .select("id")
        .where("order_id", "=", stay.orderId)
        .execute()).toEqual([]);
      expect(await db.selectFrom("collection_facts")
        .select(["fact_type", "amount_minor", "net_effect_minor"])
        .where("order_id", "=", stay.orderId)
        .orderBy("created_at")
        .execute()).toEqual([
        { fact_type: "COLLECTION", amount_minor: 59_000, net_effect_minor: 59_000 },
        { fact_type: "REFUND", amount_minor: 59_000, net_effect_minor: -59_000 }
      ]);
      expect(await db.selectFrom("membership_payment_facts")
        .select(["amount_minor", "source_type", "transaction_reference"])
        .where("membership_order_id", "=", receipt.result!.membershipOrderId as string)
        .execute()).toEqual([{
        amount_minor: 162_000,
        source_type: "DIRECT_WECOM",
        transaction_reference: "WX-STAGE86-NET-ZERO-REFUND-MEMBER"
      }]);
    });

    it("keeps the upgrade entry open after a refunded WeCom collection is followed by new valid collections", async () => {
      const memberId = await createMember("STAGE86-NET-RECOLLECT-ID", "net-recollect");
      const stay = await createCheckedOutStay({
        prefix: "net-recollect",
        documentNumber: "STAGE86-NET-RECOLLECT-ID",
        skipCheckOut: true,
        collectionAmountMinor: 3_300,
        transactionReference: "WX-STAGE86-NET-RECOLLECT-A"
      });
      await execute({
        commandType: "RECORD_REFUND",
        input: {
          propertyId: demo.propertyId,
          orderId: stay.orderId,
          referencesFactId: stay.collectionFactId,
          amountMinor: 3_300,
          method: "WECOM",
          refundReference: "REFUND-stay-collection-membership-conversion-4",
          note: "第一笔企微住宿收款全额退回"
        }
      }, "net-recollect-refund-a");
      const second = await execute({
        commandType: "RECORD_COLLECTION",
        input: {
          propertyId: demo.propertyId,
          orderId: stay.orderId,
          amountMinor: 3_300,
          method: "WECOM",
          transactionReference: "WX-STAGE86-NET-RECOLLECT-B",
          note: "退款后重新收到企微住宿收款"
        }
      }, "net-recollect-collection-b");
      const third = await execute({
        commandType: "RECORD_COLLECTION",
        input: {
          propertyId: demo.propertyId,
          orderId: stay.orderId,
          amountMinor: 30_000,
          method: "WECOM",
          transactionReference: "WX-STAGE86-NET-RECOLLECT-C",
          note: "后续追加的企微住宿收款"
        }
      }, "net-recollect-collection-c");

      const view = await writableOrderView(stay.orderId);
      expect(view.allowedActions.find((action) => action.code === "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP"))
        .toMatchObject({ enabled: true, disabledReason: null });
      const envelope = conversionEnvelope({
        orderId: stay.orderId,
        memberId,
        collectionFactId: second.result!.factId as string,
        collectionFactIds: [second.result!.factId as string, third.result!.factId as string],
        remainingPaymentTransactionReference: "WX-STAGE86-NET-RECOLLECT-MEMBER"
      });
      const prepared = await withPropertyClockForTesting(new Date("2026-09-02T12:00:00.000Z"), () =>
        preview(envelope, "net-recollect-conversion")
      );
      expect(prepared.preview.effect).toMatchObject({
        transfer: {
          total: { currency: "CNY", minorUnits: 33_300 },
          collections: [
            { factId: second.result!.factId, amount: { currency: "CNY", minorUnits: 3_300 } },
            { factId: third.result!.factId, amount: { currency: "CNY", minorUnits: 30_000 } }
          ]
        },
        remainingPayment: {
          amount: { currency: "CNY", minorUnits: 128_700 },
          transactionReference: "WX-STAGE86-NET-RECOLLECT-MEMBER"
        }
      });
      const receipt = await withPropertyClockForTesting(new Date("2026-09-02T12:00:00.000Z"), () =>
        confirmPrepared(envelope, prepared, "net-recollect-conversion")
      );
      expect(receipt.businessCommitted, JSON.stringify(receipt.error)).toBe(true);
      expect(receipt.result).toMatchObject({
        transferredCollectionFactIds: [second.result!.factId, third.result!.factId],
        transferredAmount: { currency: "CNY", minorUnits: 33_300 },
        remainingPaymentAmount: { currency: "CNY", minorUnits: 128_700 }
      });
      const lodgingFacts = await db.selectFrom("collection_facts")
        .select(["fact_type", "amount_minor", "net_effect_minor", "reverses_fact_id"])
        .where("order_id", "=", stay.orderId)
        .orderBy("created_at")
        .execute();
      expect(lodgingFacts).toEqual([
        expect.objectContaining({ fact_type: "COLLECTION", amount_minor: 3_300, net_effect_minor: 3_300, reverses_fact_id: null }),
        expect.objectContaining({ fact_type: "REFUND", amount_minor: 3_300, net_effect_minor: -3_300, reverses_fact_id: null }),
        expect.objectContaining({ fact_type: "COLLECTION", amount_minor: 3_300, net_effect_minor: 3_300, reverses_fact_id: null }),
        expect.objectContaining({ fact_type: "COLLECTION", amount_minor: 30_000, net_effect_minor: 30_000, reverses_fact_id: null }),
        expect.objectContaining({ fact_type: "REVERSAL", amount_minor: 3_300, net_effect_minor: -3_300, reverses_fact_id: second.result!.factId }),
        expect.objectContaining({ fact_type: "REVERSAL", amount_minor: 30_000, net_effect_minor: -30_000, reverses_fact_id: third.result!.factId })
      ]);
      const lodgingNet = await db.selectFrom("collection_facts")
        .select(sql<number>`coalesce(sum(net_effect_minor), 0)::integer`.as("net"))
        .where("order_id", "=", stay.orderId)
        .executeTakeFirstOrThrow();
      expect(lodgingNet.net).toBe(0);
    });

    it.each(["reversal", "mixed"] as const)(
      "does not treat net-zero in-house %s funds as a zero-transfer conversion",
      async (variant) => {
        const memberId = await createMember(`STAGE86-NET-ZERO-${variant}`, `net-zero-${variant}`);
        const stay = await createCheckedOutStay({
          prefix: `net-zero-${variant}`,
          documentNumber: `STAGE86-NET-ZERO-${variant}`,
          skipCheckOut: true,
          transactionReference: `WX-STAGE86-NET-ZERO-${variant}`
        });
        if (variant === "reversal") {
          await execute({
            commandType: "REVERSE_FACT",
            input: {
              propertyId: demo.propertyId,
              orderId: stay.orderId,
              reversesFactId: stay.collectionFactId,
              note: "净零冲销资金不得升级会员"
            }
          }, "net-zero-reversal");
        }
        if (variant === "mixed") {
          await execute({
            commandType: "RECORD_REFUND",
            input: {
              propertyId: demo.propertyId,
              orderId: stay.orderId,
              referencesFactId: stay.collectionFactId,
              amountMinor: 59_000,
              method: "WECOM",
              refundReference: "REFUND-stay-collection-membership-conversion-5",
              note: "企微收款已全额退回，但订单还存在混合资金历史"
            }
          }, "net-zero-mixed-wecom-refund");
          const cash = await execute({
            commandType: "RECORD_COLLECTION",
            input: {
              propertyId: demo.propertyId,
              orderId: stay.orderId,
              amountMinor: 1_000,
              method: "CASH",
              cashCollector: "Stage 86 cashier",
              note: "混合资金"
            }
          }, "net-zero-mixed-cash");
          await execute({
            commandType: "RECORD_REFUND",
            input: {
              propertyId: demo.propertyId,
              orderId: stay.orderId,
              referencesFactId: cash.result!.factId as string,
              amountMinor: 1_000,
              method: "CASH",
              cashCollector: "Stage 86 cashier",
              note: "混合资金退款"
            }
          }, "net-zero-mixed-cash-refund");
        }
        const net = await db.selectFrom("collection_facts")
          .select(sql<number>`coalesce(sum(net_effect_minor), 0)::integer`.as("net"))
          .where("order_id", "=", stay.orderId)
          .executeTakeFirstOrThrow();
        expect(net.net).toBe(0);
        const before = await conversionRollbackSnapshot(stay.orderId, memberId);
        await expect(withPropertyClockForTesting(new Date("2026-09-02T12:00:00.000Z"), () => preview(conversionEnvelope({
          orderId: stay.orderId,
          memberId,
          collectionFactId: "",
          collectionFactIds: [],
          remainingPaymentTransactionReference: `WX-STAGE86-NET-ZERO-${variant}-MEMBER`
        }), `net-zero-${variant}-conversion`))).rejects.toMatchObject({
          code: "VALIDATION_ERROR"
        });
        expect(await conversionRollbackSnapshot(stay.orderId, memberId)).toEqual(before);
      }
    );

    it("adds entitlement only for new extension nights without rewriting converted coverage history", async () => {
      const converted = await createInHouseConversion({ prefix: "inhouse-extend" });
      expect(await conversionEntitlementBalance(converted.entitlementLotId)).toBe(23);
      const originalDates = serviceDates(stayDates.arrival, stayDates.departure);
      expect(await db.selectFrom("coverage_items")
        .select(["service_date", "status"])
        .where("order_id", "=", converted.stay.orderId)
        .orderBy("service_date")
        .execute()).toEqual(originalDates
        .map((service_date) => ({ service_date, status: "CONSUMED" })));
      const originalCoverage = await db.selectFrom("coverage_items")
        .selectAll()
        .where("order_id", "=", converted.stay.orderId)
        .where("service_date", "in", originalDates)
        .orderBy("service_date")
        .orderBy("id")
        .execute();
      const originalLedger = await db.selectFrom("entitlement_ledger")
        .selectAll()
        .where("order_id", "=", converted.stay.orderId)
        .where("service_date", "in", originalDates)
        .orderBy("service_date")
        .orderBy("fact_id")
        .execute();

      const extension = await withPropertyClockForTesting(new Date("2026-09-02T12:00:00.000Z"), () => execute({
        commandType: "EXTEND_STAY",
        input: {
          propertyId: demo.propertyId,
          orderId: converted.stay.orderId,
          newDepartureDate: "2026-09-09"
        }
      }, "inhouse-extend-one-night"));
      expect(extension.businessCommitted).toBe(true);
      expect(await conversionEntitlementBalance(converted.entitlementLotId)).toBe(22);
      expect(await db.selectFrom("coverage_items")
        .selectAll()
        .where("order_id", "=", converted.stay.orderId)
        .where("service_date", "in", originalDates)
        .orderBy("service_date")
        .orderBy("id")
        .execute()).toEqual(originalCoverage);
      expect(await db.selectFrom("entitlement_ledger")
        .selectAll()
        .where("order_id", "=", converted.stay.orderId)
        .where("service_date", "in", originalDates)
        .orderBy("service_date")
        .orderBy("fact_id")
        .execute()).toEqual(originalLedger);
      const extendedOrder = await db.selectFrom("orders")
        .select("current_revision_id")
        .where("id", "=", converted.stay.orderId)
        .executeTakeFirstOrThrow();
      await expect(db.transaction().execute(async trx => {
        await trx.updateTable("member_contracts").set({ valid_from: shiftDate(stayDates.arrival, 1) }).where("id", "=", converted.contractId).execute();
        await trx.insertInto("coverage_items").values({
        ...originalCoverage[0]!,
        id: "coverage_extend_pre_validity_guard",
        held_by_revision_id: extendedOrder.current_revision_id!,
        service_date: stayDates.arrival,
        status: "HELD",
        created_at: new Date(),
        updated_at: new Date()
        }).execute();
      })).rejects.toMatchObject({
        code: "23514",
        constraint: "coverage_items_entitlement_valid"
      });

      const extensionLedger = await db.selectFrom("entitlement_ledger")
        .select(["entry_type", "quantity_delta", "service_date", "reason"])
        .where("order_id", "=", converted.stay.orderId)
        .orderBy("service_date")
        .execute();
      expect(extensionLedger.filter((item) => item.entry_type === "CONVERSION_CONSUME")).toHaveLength(7);
      expect(extensionLedger).toEqual(expect.arrayContaining([
        expect.objectContaining({
          entry_type: "HOLD",
          quantity_delta: -1,
          service_date: "2026-09-08",
          reason: "ORDER_COVERAGE_HOLD"
        }),
        expect.objectContaining({
          entry_type: "CONSUME",
          quantity_delta: 0,
          service_date: "2026-09-08",
          reason: "EXTEND_STAY_ENTITLEMENT_CONSUMED"
        })
      ]));
      await assertConversionCommandStillValid(converted.receipt.commandId);
      await assertCorruptConversionRevisionRejected(converted.receipt.commandId);

      await expect(withPropertyClockForTesting(new Date("2026-09-02T12:00:00.000Z"), () => preview({
        commandType: "EXTEND_STAY",
        input: {
          propertyId: demo.propertyId,
          orderId: converted.stay.orderId,
          newDepartureDate: "2026-10-02"
        }
      }, "inhouse-extend-insufficient"))).rejects.toMatchObject({
        code: "ENTITLEMENT_CONFLICT"
      });
      expect(await conversionEntitlementBalance(converted.entitlementLotId)).toBe(22);
    });

    it("returns only future converted nights when an in-house stay is shortened", async () => {
      const businessDate = await propertyLocalToday(db, demo.propertyId);
      const arrivalDate = shiftDate(businessDate, -1);
      const departureDate = shiftDate(businessDate, 6);
      const newDepartureDate = shiftDate(businessDate, 3);
      const restoredFutureDates = serviceDates(newDepartureDate, departureDate);
      const converted = await createInHouseConversion({
        prefix: "inhouse-shorten",
        businessDate,
        arrivalDate,
        departureDate
      });
      expect(await conversionEntitlementBalance(converted.entitlementLotId)).toBe(23);

      const temporaryArrivalDate = shiftDate(departureDate, 2);
      const temporaryDepartureDate = shiftDate(temporaryArrivalDate, 1);
      const temporaryInventoryUnit = await db.selectFrom("inventory_units")
        .select("id")
        .where("property_id", "=", demo.propertyId)
        .where("code", "=", "B01")
        .executeTakeFirstOrThrow();
      const temporaryQuote = await createQuoteForTesting(db, {
        propertyId: demo.propertyId,
        inventoryUnitId: temporaryInventoryUnit.id,
        arrivalDate: temporaryArrivalDate,
        departureDate: temporaryDepartureDate,
        pricingPolicyVersionId: demo.publicPricingPolicyId,
        memberId: converted.memberId,
        temporaryOtherRoom: true
      });
      expect(temporaryQuote.temporaryOtherRoomArrangement).toMatchObject({
        memberContractId: converted.contractId,
        entitlementLotId: converted.entitlementLotId
      });
      const temporaryReason = "转换入住后另行临时安排其他房型";
      const temporaryEnvelope: CommandEnvelope = {
        commandType: "CREATE_ORDER",
        input: {
          propertyId: demo.propertyId,
          quoteId: temporaryQuote.quoteId,
          primaryGuest: { fullName: "转换会员临时安排", nickname: "转换临时安排" },
          temporaryOtherRoomReason: temporaryReason
        }
      };
      const temporaryPrepared = await preview(temporaryEnvelope, "inhouse-shorten-temporary-reference");
      const temporaryReceipt = await confirmCommandPreview(db, principal, temporaryPrepared.preview.previewId, {
        propertyId: demo.propertyId,
        commandType: "CREATE_ORDER",
        confirmation: true,
        expectedEffectHash: temporaryPrepared.preview.effectHash,
        reason: { code: "TEMPORARY_OTHER_ROOM", note: temporaryReason }
      }, metadata("inhouse-shorten-temporary-reference-confirm"));
      expect(temporaryReceipt).toMatchObject({ businessCommitted: true, executionStatus: "EXECUTED" });
      expect(await conversionEntitlementBalance(converted.entitlementLotId)).toBe(22);

      const receipt = await withPropertyClockForTesting(new Date(`${businessDate}T12:00:00.000Z`), () => execute({
        commandType: "SHORTEN_STAY",
        input: {
          propertyId: demo.propertyId,
          orderId: converted.stay.orderId,
          newDepartureDate
        }
      }, "inhouse-shorten-future-nights"));
      expect(receipt.businessCommitted).toBe(true);
      expect(await conversionEntitlementBalance(converted.entitlementLotId)).toBe(25);

      const restoredDates = await db.selectFrom("entitlement_ledger")
        .select("service_date")
        .where("order_id", "=", converted.stay.orderId)
        .where("quantity_delta", "=", 1)
        .orderBy("service_date")
        .execute();
      expect(restoredDates.map((item) => item.service_date)).toEqual(restoredFutureDates);
      const releasedCoverage = await db.selectFrom("coverage_items")
        .select(["id", "service_date", "status"])
        .where("order_id", "=", converted.stay.orderId)
        .where("service_date", "in", restoredFutureDates)
        .orderBy("service_date")
        .execute();
      expect(releasedCoverage).toEqual(restoredFutureDates.map((service_date) =>
        expect.objectContaining({ service_date, status: "RELEASED" })
      ));
      const order = await db.selectFrom("orders")
        .select(["status", "departure_date"])
        .where("id", "=", converted.stay.orderId)
        .executeTakeFirstOrThrow();
      expect(order).toEqual({ status: "CHECKED_IN", departure_date: newDepartureDate });
      await assertConversionCommandStillValid(converted.receipt.commandId);

      await withPropertyClockForTesting(new Date(`${businessDate}T12:00:00.000Z`), () => execute({
        commandType: "EXTEND_STAY",
        input: {
          propertyId: demo.propertyId,
          orderId: converted.stay.orderId,
          newDepartureDate: shiftDate(newDepartureDate, 1)
        }
      }, "inhouse-shorten-then-extend"));
      expect(await conversionEntitlementBalance(converted.entitlementLotId)).toBe(24);
      await assertConversionCommandStillValid(converted.receipt.commandId);
      const reusedDateCoverage = await db.selectFrom("coverage_items")
        .select(["id", "status"])
        .where("order_id", "=", converted.stay.orderId)
        .where("service_date", "=", newDepartureDate)
        .orderBy("id")
        .execute();
      expect(reusedDateCoverage).toHaveLength(2);
      expect(reusedDateCoverage.find((item) => item.id === releasedCoverage[0]!.id)).toMatchObject({ status: "RELEASED" });
      expect(reusedDateCoverage.find((item) => item.id !== releasedCoverage[0]!.id)).toMatchObject({ status: "CONSUMED" });
    });

    it("keeps the conversion snapshot valid after an entitlement-backed early checkout", async () => {
      const businessDate = await propertyLocalToday(db, demo.propertyId);
      const arrivalDate = shiftDate(businessDate, -2);
      const departureDate = shiftDate(businessDate, 5);
      const converted = await createInHouseConversion({
        prefix: "inhouse-early-checkout",
        businessDate,
        arrivalDate,
        departureDate
      });

      const receipt = await withPropertyClockForTesting(new Date(`${businessDate}T12:00:00.000Z`), () => execute({
        commandType: "SHORTEN_STAY",
        input: {
          propertyId: demo.propertyId,
          orderId: converted.stay.orderId,
          newDepartureDate: businessDate
        }
      }, "inhouse-early-checkout"));
      expect(receipt.businessCommitted).toBe(true);
      expect(receipt.result).toMatchObject({
        completionMode: "EARLY_CHECK_OUT",
        departureDate: businessDate
      });
      expect(await db.selectFrom("orders")
        .innerJoin("stays", "stays.order_id", "orders.id")
        .select(["orders.status as orderStatus", "stays.status as stayStatus"])
        .where("orders.id", "=", converted.stay.orderId)
        .executeTakeFirstOrThrow()).toEqual({
        orderStatus: "CHECKED_OUT",
        stayStatus: "COMPLETED"
      });
      expect(await db.selectFrom("amendments")
        .select("amendment_type")
        .where("command_id", "=", receipt.commandId)
        .orderBy("sequence")
        .execute()).toEqual([
        { amendment_type: "SHORTEN_STAY" },
        { amendment_type: "CHECK_OUT" }
      ]);
      await assertConversionCommandStillValid(converted.receipt.commandId);
    });

    it("keeps converted entitlement quantity stable for an applicable move and fails closed for an incompatible room type", async () => {
      const businessDate = await propertyLocalToday(db, demo.propertyId);
      const arrivalDate = shiftDate(businessDate, -1);
      const departureDate = shiftDate(businessDate, 6);
      const effectiveDate = shiftDate(businessDate, 1);
      const converted = await createInHouseConversion({
        prefix: "inhouse-move",
        businessDate,
        arrivalDate,
        departureDate
      });
      const balanceBeforeMove = await conversionEntitlementBalance(converted.entitlementLotId);
      expect(balanceBeforeMove).toBe(23);

      const move = await withPropertyClockForTesting(new Date(`${businessDate}T12:00:00.000Z`), () => execute({
        commandType: "MOVE_UNIT",
        input: {
          propertyId: demo.propertyId,
          orderId: converted.stay.orderId,
          newInventoryUnitId: "unit_room_d_gen_04",
          effectiveDate
        }
      }, "inhouse-move-compatible"));
      expect(move.businessCommitted).toBe(true);
      expect(await conversionEntitlementBalance(converted.entitlementLotId)).toBe(balanceBeforeMove);
      expect(await db.selectFrom("coverage_items")
        .select(["service_date", "inventory_unit_id", "status"])
        .where("order_id", "=", converted.stay.orderId)
        .orderBy("service_date")
        .execute()).toEqual(serviceDates(arrivalDate, departureDate).map((service_date) => ({
        service_date,
        inventory_unit_id: "unit_room_d_gen_01",
        status: "CONSUMED"
      })));
      expect(await db.selectFrom("inventory_claims as claim")
        .innerJoin("stay_segments as segment", "segment.id", "claim.source_id")
        .select(["claim.service_date", "claim.inventory_unit_id"])
        .where("claim.source_type", "=", "ORDER_SEGMENT")
        .where("claim.active", "=", true)
        .where("segment.stay_id", "=", converted.stay.stayId)
        .orderBy("claim.service_date")
        .execute()).toEqual(serviceDates(arrivalDate, departureDate).map((service_date) => ({
        service_date,
        inventory_unit_id: service_date < effectiveDate ? "unit_room_d_gen_01" : "unit_room_d_gen_04"
      })));
      await assertConversionCommandStillValid(converted.receipt.commandId);

      await expect(withPropertyClockForTesting(new Date(`${businessDate}T12:00:00.000Z`), () => preview({
        commandType: "MOVE_UNIT",
        input: {
          propertyId: demo.propertyId,
          orderId: converted.stay.orderId,
          newInventoryUnitId: "unit_room_e_gen_01",
          effectiveDate
        }
      }, "inhouse-move-incompatible"))).rejects.toMatchObject({
        code: "ENTITLEMENT_CONFLICT"
      });
      expect(await conversionEntitlementBalance(converted.entitlementLotId)).toBe(balanceBeforeMove);
    });

    it("fails closed for ordinary reprice, check-in revocation, and coverage refresh after conversion", async () => {
      const converted = await createInHouseConversion({
        prefix: "inhouse-closed-actions",
        businessDate: "2026-09-01"
      });
      const baseInput = { propertyId: demo.propertyId, orderId: converted.stay.orderId };

      await expect(withPropertyClockForTesting(new Date("2026-09-01T12:00:00.000Z"), () => preview({
        commandType: "REPRICE_ORDER",
        input: { ...baseInput, targetCurrentContractAmountMinor: 1_000 }
      }, "inhouse-converted-reprice"))).rejects.toMatchObject({ code: "INVALID_ORDER_STATE" });
      await expect(withPropertyClockForTesting(new Date("2026-09-01T12:00:00.000Z"), () => preview({
        commandType: "REVOKE_CHECK_IN",
        input: { ...baseInput, unusedRoomConfirmed: true }
      }, "inhouse-converted-revoke"))).rejects.toMatchObject({ code: "INVALID_ORDER_STATE" });
      await expect(withPropertyClockForTesting(new Date("2026-09-01T12:00:00.000Z"), () => preview({
        commandType: "REFRESH_MEMBER_COVERAGE",
        input: baseInput
      }, "inhouse-converted-refresh"))).rejects.toMatchObject({
        code: "INSUFFICIENT_ACCESS",
        message: "Exact command grant is required"
      });
      expect(await conversionEntitlementBalance(converted.entitlementLotId)).toBe(23);
    });

    it("allows one of two concurrent in-house conversion previews and idempotently replays only its receipt", async () => {
      const memberId = await createMember("STAGE86-CONCURRENT-INHOUSE-ID", "concurrent-inhouse");
      const stay = await createCheckedOutStay({
        prefix: "concurrent-inhouse",
        documentNumber: "STAGE86-CONCURRENT-INHOUSE-ID",
        skipCheckOut: true,
        transactionReference: "WX-STAGE86-CONCURRENT-INHOUSE-SOURCE"
      });
      const envelope = conversionEnvelope({
        orderId: stay.orderId,
        memberId,
        collectionFactId: stay.collectionFactId,
        remainingPaymentTransactionReference: "WX-STAGE86-CONCURRENT-INHOUSE-REMAINING"
      });
      const [first, second] = await withPropertyClockForTesting(new Date("2026-09-02T12:00:00.000Z"), async () => [
        await preview(envelope, "concurrent-inhouse-a"),
        await preview(envelope, "concurrent-inhouse-b")
      ]);
      const candidates = [
        {
          prepared: first,
          metadata: { idempotencyKey: "stage86-concurrent-inhouse-confirm-a", correlationId: "stage86-concurrent-inhouse-confirm-a" },
          reason: { code: "STAGE47_ACCEPTANCE", note: "8.6 concurrent conversion A" }
        },
        {
          prepared: second,
          metadata: { idempotencyKey: "stage86-concurrent-inhouse-confirm-b", correlationId: "stage86-concurrent-inhouse-confirm-b" },
          reason: { code: "STAGE47_ACCEPTANCE", note: "8.6 concurrent conversion B" }
        }
      ] as const;
      const receipts = await withPropertyClockForTesting(new Date("2026-09-02T12:00:00.000Z"), () => Promise.all(candidates.map((candidate) =>
        confirmCommandPreview(db, principal, candidate.prepared.preview.previewId, {
          propertyId: demo.propertyId,
          commandType: "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP",
          confirmation: true,
          expectedEffectHash: candidate.prepared.preview.effectHash,
          reason: candidate.reason
        }, candidate.metadata)
      )));
      expect(receipts.filter((receipt) => receipt.businessCommitted)).toHaveLength(1);
      expect(receipts.filter((receipt) => !receipt.businessCommitted)).toEqual([
        expect.objectContaining({
          executionStatus: "NOT_EXECUTED",
          error: expect.objectContaining({ code: "PREVIEW_STALE" })
        })
      ]);
      const winnerIndex = receipts.findIndex((receipt) => receipt.businessCommitted);
      const winner = candidates[winnerIndex]!;
      const replay = await withPropertyClockForTesting(new Date("2026-09-02T12:00:00.000Z"), () => confirmCommandPreview(
        db,
        principal,
        winner.prepared.preview.previewId,
        {
          propertyId: demo.propertyId,
          commandType: "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP",
          confirmation: true,
          expectedEffectHash: winner.prepared.preview.effectHash,
          reason: winner.reason
        },
        winner.metadata
      ));
      expect(replay.receiptId).toBe(receipts[winnerIndex]!.receiptId);
      expect(await db.selectFrom("stay_collection_membership_transfers")
        .select("id")
        .where("order_id", "=", stay.orderId)
        .execute()).toHaveLength(1);
      expect(await db.selectFrom("membership_orders")
        .select("id")
        .where("created_by_command_id", "=", receipts[winnerIndex]!.commandId)
        .execute()).toHaveLength(1);
      expect(await db.selectFrom("coverage_items")
        .select("id")
        .where("order_id", "=", stay.orderId)
        .where("status", "=", "CONSUMED")
        .execute()).toHaveLength(7);
      expect(await db.selectFrom("entitlement_ledger")
        .select("fact_id")
        .where("order_id", "=", stay.orderId)
        .where("entry_type", "=", "CONVERSION_CONSUME")
        .execute()).toHaveLength(7);
    });

    it.each([
      {
        artifact: "Receipt",
        tableName: "command_receipts",
        functionName: "fail_stage86_conversion_receipt",
        triggerName: "fail_stage86_conversion_receipt_at_commit",
        failureMessage: "forced stage86 conversion receipt failure"
      },
      {
        artifact: "audit",
        tableName: "audit_entries",
        functionName: "fail_stage86_conversion_audit",
        triggerName: "fail_stage86_conversion_audit_at_commit",
        failureMessage: "forced stage86 conversion audit failure"
      }
    ] as const)("rolls back every in-house conversion artifact when $artifact persistence fails", async ({
      tableName,
      functionName,
      triggerName,
      failureMessage
    }) => {
      const memberId = await createMember(`STAGE86-ROLLBACK-${functionName}`, `rollback-${functionName}`);
      const stay = await createCheckedOutStay({
        prefix: `rollback-${functionName}`,
        documentNumber: `STAGE86-ROLLBACK-${functionName}`,
        skipCheckOut: true,
        transactionReference: `WX-STAGE86-ROLLBACK-${functionName}`
      });
      const envelope = conversionEnvelope({
        orderId: stay.orderId,
        memberId,
        collectionFactId: stay.collectionFactId,
        remainingPaymentTransactionReference: `WX-STAGE86-ROLLBACK-REMAINING-${functionName}`
      });
      const prepared = await withPropertyClockForTesting(new Date("2026-09-02T12:00:00.000Z"), () =>
        preview(envelope, `rollback-${functionName}`)
      );
      const before = await conversionRollbackSnapshot(stay.orderId, memberId);
      const confirmationMetadata = metadata(`rollback-${functionName}-confirm`);
      const confirmation = {
        propertyId: demo.propertyId,
        commandType: "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP" as const,
        confirmation: true as const,
        expectedEffectHash: prepared.preview.effectHash,
        reason: { code: "STAGE47_ACCEPTANCE", note: "8.6 conversion persistence rollback" }
      };

      try {
        await sql.raw(`
          CREATE OR REPLACE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION '${failureMessage}'; END $$;
          CREATE CONSTRAINT TRIGGER ${triggerName} AFTER INSERT ON ${tableName}
          DEFERRABLE INITIALLY DEFERRED
          FOR EACH ROW EXECUTE FUNCTION ${functionName}();
        `).execute(db);

        await expect(withPropertyClockForTesting(new Date("2026-09-02T12:00:00.000Z"), () => confirmCommandPreview(
          db,
          principal,
          prepared.preview.previewId,
          confirmation,
          confirmationMetadata
        ))).rejects.toThrow(failureMessage);
      } finally {
        await sql.raw(`
          DROP TRIGGER IF EXISTS ${triggerName} ON ${tableName};
          DROP FUNCTION IF EXISTS ${functionName}();
        `).execute(db);
      }

      expect(await conversionRollbackSnapshot(stay.orderId, memberId)).toEqual(before);
      expect(await db.selectFrom("command_executions")
        .select("id")
        .where("idempotency_key", "=", confirmationMetadata.idempotencyKey)
        .execute()).toEqual([]);
      expect(await db.selectFrom("audit_entries")
        .select("id")
        .where("correlation_id", "=", confirmationMetadata.correlationId)
        .execute()).toEqual([]);
      expect(await db.selectFrom("command_previews")
        .select(["status", "used_at"])
        .where("id", "=", prepared.preview.previewId)
        .executeTakeFirstOrThrow()).toEqual({ status: "OPEN", used_at: null });
    });
  });
});


describe("shared private-bath membership upgrade", () => {
  it("upgrades a continuous standard/king sequence as ordinary matching and moves without duplicate consumption", async () => {
    const businessDate = await propertyLocalToday(db, demo.propertyId);
    const arrivalDate = shiftDate(businessDate, -5);
    const departureDate = shiftDate(businessDate, 2);
    const standard = await db.selectFrom("inventory_units").select("id").where("room_type_code", "=", "private_bath_standard").where("active", "=", true).where("kind", "=", "ROOM").executeTakeFirstOrThrow();
    const king = await db.selectFrom("inventory_units").select("id").where("room_type_code", "=", "private_bath_king").where("active", "=", true).where("kind", "=", "ROOM").executeTakeFirstOrThrow();
    const prefix = "shared-private-sequence";
    const memberId = await createMember(`STAGE86-${prefix.toUpperCase()}-ID`, prefix);
    const stay = await createCheckedOutStay({ prefix, documentNumber: `STAGE86-${prefix.toUpperCase()}-ID`, skipCheckOut: true,
      unitId: standard.id, arrivalDate, departureDate, collectionAmountMinor: 72_000, transactionReference: "WX-SHARED-PRIVATE-SEQUENCE" });
    const move = await execute({ commandType: "MOVE_UNIT", input: { propertyId: demo.propertyId, orderId: stay.orderId,
      newInventoryUnitId: king.id, effectiveDate: businessDate } }, `${prefix}-move`);
    expect(move.businessCommitted, JSON.stringify(move.error)).toBe(true);
    const envelope = conversionEnvelope({ orderId: stay.orderId, memberId, collectionFactId: stay.collectionFactId,
      membershipProductId: "membership_product_private_bath_shared_v1", agreedPriceMinor: 280_000, remainingPaymentTransactionReference: "WX-SHARED-PRIVATE-REMAINING" });
    const prepared = await preview(envelope, `${prefix}-upgrade`);
    expect(prepared.preview.effect).not.toHaveProperty("crossRoomUpgrade");
    expect(prepared.preview.effect.product).toMatchObject({ allowedRoomTypeCodes: ["private_bath_standard", "private_bath_king"] });
    const receipt = await confirmPrepared(envelope, prepared, `${prefix}-upgrade`);
    expect(receipt.businessCommitted, JSON.stringify(receipt.error)).toBe(true);
    const lotId = receipt.result!.entitlementLotId as string;
    expect(await conversionEntitlementBalance(lotId)).toBe(23);
    const consumedBefore = await db.selectFrom("entitlement_ledger").selectAll().where("lot_id", "=", lotId).execute();
    const returnMove = await execute({ commandType: "MOVE_UNIT", input: { propertyId: demo.propertyId, orderId: stay.orderId,
      newInventoryUnitId: standard.id, effectiveDate: shiftDate(businessDate, 1) } }, `${prefix}-return`);
    expect(returnMove.businessCommitted, JSON.stringify(returnMove.error)).toBe(true);
    expect(await db.selectFrom("entitlement_ledger").selectAll().where("lot_id", "=", lotId).execute()).toEqual(consumedBefore);
    expect(await conversionEntitlementBalance(lotId)).toBe(23);
    await assertConversionCommandStillValid(receipt.commandId);
  });
  it("upgrades five standard and three king nights using a configurable twenty-night six-month product", async () => {
    const admin: AuthPrincipal = { subjectId: demo.administratorSubjectId, credentialId: "session_configured_membership", credentialType: "SESSION", displayName: "合成管理员", ...authScope({credentialType:"SESSION",profile:"administrator"}) };
    await db.insertInto("web_sessions").values({id:admin.credentialId,subject_id:admin.subjectId,secret_hash:"a".repeat(64),expires_at:new Date("2030-01-01"),revoked_at:null}).execute();
    const configured = await createCommandPreview(db,admin,{commandType:"MANAGE_MEMBERSHIP_CATALOG",input:{propertyId:demo.propertyId,expectedRoomCatalogVersion:0,action:"CREATE",specification:{name:"升级20夜6个月",listPriceMinor:180000,entitlementUnits:20,validityPeriod:"P6M",allowedRoomTypeCodes:["private_bath_standard","private_bath_king"]}}},metadata("configure-preview"));
    const configuredReceipt = await confirmCommandPreview(db,admin,configured.preview.previewId,{propertyId:demo.propertyId,commandType:"MANAGE_MEMBERSHIP_CATALOG",confirmation:true,expectedEffectHash:configured.preview.effectHash,reason:{code:"MEMBERSHIP_CATALOG_CHANGE",note:"合成规格"}},metadata("configure-confirm"));
    expect(configuredReceipt.businessCommitted,JSON.stringify(configuredReceipt.error)).toBe(true);
    const configuredProductId = ((configured.preview.effect.after as Record<string,unknown>).current as Record<string,unknown>).productId as string;
    const businessDate = await propertyLocalToday(db, demo.propertyId);
    const arrivalDate = shiftDate(businessDate, -5);
    const departureDate = shiftDate(businessDate, 3);
    const standard = await db.selectFrom("inventory_units").select("id").where("room_type_code", "=", "private_bath_standard").where("active", "=", true).where("kind", "=", "ROOM").executeTakeFirstOrThrow();
    const king = await db.selectFrom("inventory_units").select("id").where("room_type_code", "=", "private_bath_king").where("active", "=", true).where("kind", "=", "ROOM").executeTakeFirstOrThrow();
    const prefix = "configured-private-sequence";
    const memberId = await createMember(`STAGE86-${prefix.toUpperCase()}-ID`, prefix);
    const stay = await createCheckedOutStay({ prefix, documentNumber: `STAGE86-${prefix.toUpperCase()}-ID`, skipCheckOut: true,
      unitId: standard.id, arrivalDate, departureDate, collectionAmountMinor: 72_000, transactionReference: "WX-SHARED-PRIVATE-SEQUENCE" });
    const move = await execute({ commandType: "MOVE_UNIT", input: { propertyId: demo.propertyId, orderId: stay.orderId,
      newInventoryUnitId: king.id, effectiveDate: businessDate } }, `${prefix}-move`);
    expect(move.businessCommitted, JSON.stringify(move.error)).toBe(true);
    const envelope = conversionEnvelope({ orderId: stay.orderId, memberId, collectionFactId: stay.collectionFactId,
      membershipProductId: configuredProductId, agreedPriceMinor: 180_000, remainingPaymentTransactionReference: "WX-SHARED-PRIVATE-REMAINING" });
    const prepared = await preview(envelope, `${prefix}-upgrade`);
    expect(prepared.preview.effect).not.toHaveProperty("crossRoomUpgrade");
    expect(prepared.preview.effect.product).toMatchObject({ allowedRoomTypeCodes: ["private_bath_king", "private_bath_standard"] });
    const receipt = await confirmPrepared(envelope, prepared, `${prefix}-upgrade`);
    expect(receipt.businessCommitted, JSON.stringify(receipt.error)).toBe(true);
    const lotId = receipt.result!.entitlementLotId as string;
    const configuredOrder=await db.selectFrom("membership_orders").selectAll().where("entitlement_lot_id","=",lotId).executeTakeFirstOrThrow();
    expect(configuredOrder.validity_period).toBe("P6M");
    expect(configuredOrder.entitlement_units).toBe(20);
    expect(await conversionEntitlementBalance(lotId)).toBe(12);
    const consumedBefore = await db.selectFrom("entitlement_ledger").selectAll().where("lot_id", "=", lotId).execute();
    const returnMove = await execute({ commandType: "MOVE_UNIT", input: { propertyId: demo.propertyId, orderId: stay.orderId,
      newInventoryUnitId: standard.id, effectiveDate: shiftDate(businessDate, 1) } }, `${prefix}-return`);
    expect(returnMove.businessCommitted, JSON.stringify(returnMove.error)).toBe(true);
    expect(await db.selectFrom("entitlement_ledger").selectAll().where("lot_id", "=", lotId).execute()).toEqual(consumedBefore);
    expect(await conversionEntitlementBalance(lotId)).toBe(12);
    await assertConversionCommandStillValid(receipt.commandId);
  });
});

describe("cross-room membership upgrade", () => {
  it("retains the actual room and real funds, atomically consumes seven nights, and supports shortening and checkout", async () => {
    const businessDate = await propertyLocalToday(db, demo.propertyId);
    const arrivalDate = shiftDate(businessDate, -6);
    const departureDate = shiftDate(businessDate, 1);
    const unit = await db.selectFrom("inventory_units").select("id").where("code", "=", "A02").executeTakeFirstOrThrow();
    const converted = await createInHouseConversion({ prefix: "cross-room", unitId: unit.id,
      businessDate, arrivalDate, departureDate, collectionAmountMinor: 72_000,
      agreedPriceMinor: 216_000, membershipProductId: products.privateSingle,
      temporaryOtherRoomReason: "客户体验良好升级会员，本次继续住 A02" });
    expect(converted.prepared.preview.effect.crossRoomUpgrade).toMatchObject({
      actualInventoryUnitId: unit.id, originalRoomTypeCode: "private_bath_single", actualRoomTypeCode: "private_bath_standard"
    });
    expect(converted.receipt.result).toMatchObject({ transferredAmount: { minorUnits: 72_000 },
      remainingPaymentAmount: { minorUnits: 144_000 }, convertedUnits: 7, remainingUnits: 23 });
    expect(await conversionEntitlementBalance(converted.entitlementLotId)).toBe(23);
    const before = await writableOrderView(converted.stay.orderId);
    expect(before.order.status).toBe("CHECKED_IN");
    expect(before.amounts.currentContractAmount.minorUnits).toBe(0);
    expect(before.amounts.netRecordedCollection.minorUnits).toBe(0);
    expect(before.allowedActions.some(a => a.code === "EXTEND_STAY" && a.enabled)).toBe(false);
    expect(before.allowedActions.some(a => a.code === "MOVE_UNIT" && a.enabled)).toBe(false);
    const claims = await db.selectFrom("inventory_claims as c").innerJoin("stay_segments as s", "s.id", "c.source_id")
      .select(["c.inventory_unit_id", "c.service_date"]).where("s.stay_id", "=", converted.stay.stayId).where("c.active", "=", true).execute();
    expect(claims).toHaveLength(7);
    expect(claims.every(c => c.inventory_unit_id === unit.id)).toBe(true);
    const counts = await conversionArtifactCounts(converted.stay.orderId);
    const replay = await confirmCommandPreview(db, principal, converted.prepared.preview.previewId, {
      propertyId: demo.propertyId, commandType: converted.envelope.commandType, confirmation: true,
      expectedEffectHash: converted.prepared.preview.effectHash,
      reason: { code: "STAGE47_ACCEPTANCE", note: "Stage 47 CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP acceptance" }
    }, { idempotencyKey: `cross-room-conversion-confirm-${sequence}`, correlationId: "cross-room-replay" });
    expect(replay.commandId).toBe(converted.receipt.commandId);
    expect(await conversionArtifactCounts(converted.stay.orderId)).toEqual(counts);
    for (const commandType of ["EXTEND_STAY", "MOVE_UNIT"] as const) {
      await expect(preview({ commandType, input: { propertyId: demo.propertyId, orderId: converted.stay.orderId } }, commandType))
        .rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    const checkout = await execute({ commandType: "SHORTEN_STAY", input: {
      propertyId: demo.propertyId, orderId: converted.stay.orderId, newDepartureDate: businessDate
    } }, "cross-room-shorten");
    expect(checkout.businessCommitted).toBe(true);
    expect(await conversionEntitlementBalance(converted.entitlementLotId)).toBe(24);
    expect((await writableOrderView(converted.stay.orderId)).order.status).toBe("CHECKED_OUT");
    await assertConversionCommandStillValid(converted.receipt.commandId);
    await execute({ commandType: "CORRECT_MEMBER_ENTITLEMENT_BALANCE", input: {
      propertyId: demo.propertyId, entitlementLotId: converted.entitlementLotId,
      expectedAvailableBalance: 24, targetAvailableBalance: 25, adjustmentReason: "跨房型升级后补回一晚"
    } }, "cross-room-balance");
    expect(await conversionEntitlementBalance(converted.entitlementLotId)).toBe(25);
    await assertConversionCommandStillValid(converted.receipt.commandId);
  });

  it("accepts a continuous multi-room timeline after a pre-conversion room change", async () => {
    const businessDate = await propertyLocalToday(db, demo.propertyId);
    const arrivalDate = shiftDate(businessDate, -6);
    const departureDate = shiftDate(businessDate, 1);
    const sourceUnit = await db.selectFrom("inventory_units").select(["id", "room_type_code"])
      .where("code", "=", "A02").executeTakeFirstOrThrow();
    // The private-single product must appear in one timeline segment; B01 is the
    // current reference-catalog room for that product (D01 is shared-bath single).
    const targetUnit = await db.selectFrom("inventory_units").select(["id", "room_type_code"])
      .where("code", "=", "B01").where("active", "=", true).executeTakeFirstOrThrow();
    const prefix = "cross-room-sequence";
    const memberId = await createMember(`STAGE86-${prefix.toUpperCase()}-ID`, prefix);
    const stay = await createCheckedOutStay({
      prefix,
      documentNumber: `STAGE86-${prefix.toUpperCase()}-ID`,
      skipCheckOut: true,
      unitId: sourceUnit.id,
      arrivalDate,
      departureDate,
      collectionAmountMinor: 72_000,
      transactionReference: "WX-STAGE86-CROSS-ROOM-SEQUENCE-SOURCE"
    });
    const beforeMove = await writableOrderView(stay.orderId);
    const move = await withPropertyClockForTesting(new Date(`${businessDate}T12:00:00.000Z`), () => execute({
      commandType: "MOVE_UNIT",
      input: {
        propertyId: demo.propertyId,
        orderId: stay.orderId,
        newInventoryUnitId: targetUnit.id,
        effectiveDate: businessDate,
        targetCurrentContractAmountMinor: beforeMove.amounts.currentContractAmount.minorUnits,
        manualPriceAdjustmentReason: "房型变更后保留原住宿成交价"
      }
    }, `${prefix}-move`));
    expect(move.businessCommitted).toBe(true);

    const envelope = conversionEnvelope({
      orderId: stay.orderId,
      memberId,
      collectionFactId: stay.collectionFactId,
      membershipProductId: products.privateSingle,
      agreedPriceMinor: 216_000,
      remainingPaymentTransactionReference: "WX-STAGE86-CROSS-ROOM-SEQUENCE-REMAINING"
    });
    envelope.input.temporaryOtherRoomReason = "房型变更后按目标会员产品覆盖完整住宿时间线";
    const prepared = await withPropertyClockForTesting(new Date(`${businessDate}T12:00:00.000Z`), () =>
      preview(envelope, `${prefix}-conversion`));
    const upgrade = prepared.preview.effect.crossRoomUpgrade as Record<string, unknown>;
    expect(upgrade.kind).toBe("TEMPORARY_ROOM_SEQUENCE_UPGRADE");
    expect(upgrade.segments).toEqual([
      { inventoryUnitId: sourceUnit.id, roomTypeCode: sourceUnit.room_type_code, arrivalDate, departureDate: businessDate },
      { inventoryUnitId: targetUnit.id, roomTypeCode: targetUnit.room_type_code, arrivalDate: businessDate, departureDate }
    ]);
    const receipt = await withPropertyClockForTesting(new Date(`${businessDate}T12:00:00.000Z`), () => confirmPrepared(envelope, prepared, `${prefix}-conversion`));
    expect(receipt.businessCommitted).toBe(true);
    expect(receipt.result).toMatchObject({ convertedUnits: 7, remainingUnits: 23, transferredAmount: { minorUnits: 72_000 } });
    expect(await conversionEntitlementBalance(receipt.result!.entitlementLotId as string)).toBe(23);
    const claims = await db.selectFrom("inventory_claims as c").innerJoin("stay_segments as s", "s.id", "c.source_id")
      .select(["c.inventory_unit_id", "c.service_date"]).where("s.stay_id", "=", stay.stayId).where("c.active", "=", true)
      .orderBy("c.service_date").execute();
    expect(claims).toHaveLength(7);
    expect(claims.slice(0, 6).every((claim) => claim.inventory_unit_id === sourceUnit.id)).toBe(true);
    expect(claims[6]?.inventory_unit_id).toBe(targetUnit.id);
    const amendment = await db.selectFrom("amendments").select("payload").where("command_id", "=", receipt.commandId).executeTakeFirstOrThrow();
    expect((amendment.payload as Record<string, unknown>).crossRoomUpgrade).toEqual(upgrade);
    await assertConversionCommandStillValid(receipt.commandId);
  });

  it("rejects missing consent, blank or excessive reasons, bed products, and fake exceptions on matching rooms", async () => {
    const memberId = await createMember("CROSS-REJECT", "cross-reject");
    const unit = await db.selectFrom("inventory_units").select("id").where("code", "=", "A02").executeTakeFirstOrThrow();
    const stay = await createCheckedOutStay({ prefix: "cross-reject", documentNumber: "CROSS-REJECT", unitId: unit.id, skipCheckOut: true });
    const base = conversionEnvelope({ orderId: stay.orderId, memberId, collectionFactId: stay.collectionFactId,
      membershipProductId: products.privateSingle, agreedPriceMinor: 216_000, remainingPaymentTransactionReference: "WX-CROSS-REJECT-NEW" });
    const counts = await conversionArtifactCounts(stay.orderId);
    for (const reason of [undefined, " ", "x".repeat(201)]) {
      await expect(preview({ ...base, input: { ...base.input, ...(reason !== undefined ? { temporaryOtherRoomReason: reason } : {}) } }, "cross-invalid"))
        .rejects.toMatchObject({ code: reason === undefined ? "ENTITLEMENT_CONFLICT" : "VALIDATION_ERROR" });
    }
    await expect(preview({ ...base, input: { ...base.input, membershipProductId: "membership_product_shared_bath_quad_v1", agreedPriceMinor: 93_600, temporaryOtherRoomReason: "床位不允许" } }, "cross-bed"))
      .rejects.toMatchObject({ code: "ENTITLEMENT_CONFLICT" });
    expect(await conversionArtifactCounts(stay.orderId)).toEqual(counts);
    await expect(createInHouseConversion({ prefix: "cross-matching", temporaryOtherRoomReason: "不应标记例外" }))
      .rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});


describe("cross-room upgrade database evidence", () => {
  it("requires intact reviewed evidence and detects guard drift without weakening other constraints", async () => {
    const unit = await db.selectFrom("inventory_units").select("id").where("code", "=", "A02").executeTakeFirstOrThrow();
    const converted = await createInHouseConversion({ prefix: "cross-guards", unitId: unit.id,
      membershipProductId: products.privateSingle, agreedPriceMinor: 216_000, temporaryOtherRoomReason: "继续原房间" });
    const options = { staffProfileManifestName: "demo", identity: "maintenance-owner" } as const;
    expect(await databaseReady(db, options)).toBe(true);
    const amendment = await db.selectFrom("amendments").select(["id", "payload"]).where("command_id", "=", converted.receipt.commandId).executeTakeFirstOrThrow();
    for (const change of [{ reason: "" }, { actualInventoryUnitId: "unit_room_d_gen_01" }, { departureDate: "2099-01-01" }]) {
      await expect(db.transaction().execute(async trx => {
        await sql`ALTER TABLE amendments DISABLE TRIGGER amendments_append_only`.execute(trx);
        const payload = amendment.payload as Record<string, unknown>;
        await trx.updateTable("amendments").set({ payload: { ...payload,
          crossRoomUpgrade: { ...(payload.crossRoomUpgrade as Record<string, unknown>), ...change } } }).where("id", "=", amendment.id).execute();
        await sql`SELECT qintopia_assert_stage13_stay_conversion_command(${converted.receipt.commandId})`.execute(trx);
        throw new Error("corrupt cross-room evidence was accepted");
      })).rejects.toMatchObject({ code: "23514" });
    }
    const rollback = new Error("rollback readiness probe");
    await expect(db.transaction().execute(async trx => {
      await sql`ALTER TABLE amendments DISABLE TRIGGER cross_room_upgrade_evidence_guard`.execute(trx);
      expect(await databaseReady(trx, options)).toBe(false);
      throw rollback;
    })).rejects.toBe(rollback);
    expect(await databaseReady(db, options)).toBe(true);
    expect(await hasTemporaryOtherRoomMemberChainEvidence(db, demo.propertyId, { membershipOrderId: converted.membershipOrderId })).toBe(true);
    expect(await hasTemporaryOtherRoomMemberChainEvidence(db, demo.propertyId, { memberContractId: converted.contractId })).toBe(true);
  });

  it("allows exactly one of two concurrent cross-room upgrades", async () => {
    const prefix = "cross-concurrent";
    const memberId = await createMember("CROSS-CONCURRENT", prefix);
    const unit = await db.selectFrom("inventory_units").select("id").where("code", "=", "A02").executeTakeFirstOrThrow();
    const stay = await createCheckedOutStay({ prefix, documentNumber: "CROSS-CONCURRENT", unitId: unit.id, skipCheckOut: true });
    const envelope = conversionEnvelope({ orderId: stay.orderId, memberId, collectionFactId: stay.collectionFactId,
      membershipProductId: products.privateSingle, agreedPriceMinor: 216_000, remainingPaymentTransactionReference: "WX-CROSS-CONCURRENT-NEW" });
    envelope.input.temporaryOtherRoomReason = "客人保留原房间";
    const first = await preview(envelope, "cross-first");
    const second = await preview(envelope, "cross-second");
    const results = await Promise.all([confirmPrepared(envelope, first, "cross-first"), confirmPrepared(envelope, second, "cross-second")]);
    expect(results.filter(r => r.businessCommitted)).toHaveLength(1);
    expect(results.find(r => !r.businessCommitted)?.error?.code).toBe("PREVIEW_STALE");
    expect(await db.selectFrom("membership_orders").select("id").where("member_id", "=", memberId).execute()).toHaveLength(1);
    expect(await conversionEntitlementBalance(results.find(r => r.businessCommitted)!.result!.entitlementLotId as string)).toBe(23);
  });
});

async function withFirstNightRepair(check: (fixture: {
  env: CommandEnvelope;
  snapshot: () => ReturnType<typeof conversionRollbackSnapshot>;
  prepare: () => ReturnType<typeof createCommandPreview>;
  save: (p: Awaited<ReturnType<typeof createCommandPreview>>, key: ReturnType<typeof metadata>) => Promise<ReceiptDto>;
}) => Promise<void>, options: { correctedPhone?: string; activationDay?: string; directAmount?: number } = {}) {
  const propertyId = demo.propertyId;
  const prefix = "two-night-repair";
  const directAmount = options.directAmount ?? 82_000;
  const documentNumber = "SIM-REPAIR-2";
  const membershipProductId = "membership_product_shared_bath_quad_v1";
  const { orderId } = await createCheckedOutStay({ prefix, documentNumber, unitId: demo.bedAId,
    guestPhone: fixturePhone("prior-phone"), arrivalDate: "2026-12-17", departureDate: "2026-12-19",
    skipCheckOut: true, skipCollection: true });
  const memberId = await createMember(documentNumber, prefix);
  const admin: AuthPrincipal = { subjectId: demo.administratorSubjectId, credentialId: "session_first_night",
    credentialType: "SESSION", displayName: "模拟管理员", ...authScope({ credentialType: "SESSION", profile: "administrator" }) };
  await db.insertInto("web_sessions").values({ id: admin.credentialId, subject_id: admin.subjectId,
    secret_hash: "c".repeat(64), expires_at: new Date(Date.now() + 3600000), revoked_at: null }).execute();
  await sql`INSERT INTO external_payment_sources(id,corp_id,enabled,import_since,matching_since,synced_until,baseline_complete)
    VALUES ('src','corp',true,'2026-01-01','2026-01-01',now(),true)`.execute(db);
  await sql`INSERT INTO external_payment_accounts VALUES ('src','merchant',${propertyId})`.execute(db);
  await sql`INSERT INTO external_payment_bills(id,source_id,merchant_id,property_id,kind,reference,original_trade_no,transaction_id,amount_minor,occurred_at,state,external_user_id)
    VALUES ('stay','src','merchant',${propertyId},'COLLECTION','WX-116','stay-trade','WX-116',11600,'2026-12-17T04:00Z','SUCCESS','sim-user'),
           ('card','src','merchant',${propertyId},'COLLECTION','WX-820','card-trade','WX-820',${directAmount},'2026-12-18T04:00Z','SUCCESS','sim-user')`.execute(db);
  const runtime = createDatabase(runtimeDatabaseUrlForTesting(databaseUrl));
  vi.stubEnv("PMS_PAYMENT_ALLOCATION_ENABLED", "true");
  const prepare = (env: CommandEnvelope) => createCommandPreview(runtime, admin, env, metadata("repair-preview"));
  const save = (env: CommandEnvelope, p: Awaited<ReturnType<typeof prepare>>, key = metadata("repair-save")) =>
    confirmCommandPreview(runtime, admin, p.preview.previewId, { propertyId, commandType: env.commandType, confirmation: true,
      expectedEffectHash: p.preview.effectHash, reason: { code: "STAY_REPAIR", note: "核对原住宿及会员收款" } }, key);
  const run = async (env: CommandEnvelope) => {
    const receipt = await save(env, await prepare(env));
    expect(receipt.businessCommitted, JSON.stringify(receipt.error)).toBe(true);
    return receipt;
  };
  try {
    const collection = await run({ commandType: "RECORD_COLLECTION", input: { propertyId, orderId, externalPaymentBillId: "stay",
      transactionReference: "WX-116", method: "WECOM", amountMinor: 11_600, note: "两晚住宿" } });
    const membershipOrderId = await withPropertyClockForTesting(new Date("2026-12-18T06:00Z"), async () => {
      const draft = await run({ commandType: "CREATE_MEMBERSHIP_ORDER", input: { propertyId, memberId, membershipProductId, agreedPriceMinor: 93_600 } });
      const id = String(draft.result!.membershipOrderId);
      const [guest] = (await writableOrderView(orderId)).occupants;
      const expectedPriorSnapshot = { fullName: guest!.fullName, nickname: guest!.nickname, phone: guest!.phone, documentNumber: guest!.documentNumber };
      await run({ commandType: "CORRECT_ORDER_OCCUPANT", input: { propertyId, orderId, occupantId: guest!.id, expectedPriorSnapshot,
        correctedSnapshot: { ...expectedPriorSnapshot, phone: options.correctedPhone ?? fixturePhone(prefix) } } });
      await run({ commandType: "RECORD_MEMBERSHIP_PAYMENT", input: { propertyId, membershipOrderId: id, transactionReference: "WX-820", amountMinor: directAmount } });
      await withPropertyClockForTesting(new Date(`${options.activationDay ?? "2026-12-18"}T06:00Z`), () =>
        run({ commandType: "ACTIVATE_MEMBERSHIP_ORDER", input: { propertyId, membershipOrderId: id } }));
      return id;
    });
    await withPropertyClockForTesting(new Date("2026-12-19T05:00Z"), () => run({ commandType: "CHECK_OUT", input: { propertyId, orderId } }));
    const env = conversionEnvelope({ orderId, memberId, membershipProductId, collectionFactId: collection.factRefs[0]!, agreedPriceMinor: 93_600 });
    Object.assign(env.input, { existingMembershipOrderId: membershipOrderId, repairFromFirstNight: true });
    await withPropertyClockForTesting(new Date("2026-12-22T03:00Z"), () => check({ env,
      snapshot: () => conversionRollbackSnapshot(orderId, memberId), prepare: () => prepare(env), save: (p, key) => save(env, p, key) }));
  } finally {
    vi.unstubAllEnvs();
    await runtime.destroy();
  }
}

it("repairs two nights from the first night on the original card once, even with concurrent confirmation and replay", async () => {
  await withFirstNightRepair(async ({ env, snapshot, prepare, save }) => {
    const before = await snapshot();
    const [card] = before.membershipOrders;
    await expect(preview(env, "repair-token")).rejects.toThrow(/管理员/);
    const attempts = await Promise.all([prepare(), prepare()]);
    const { effect, effectHash } = attempts[0].preview;
    expect(effect).toMatchObject({ existingMembership: { membershipOrderId: card.id, netBeforeMinor: 82_000,
      originalValidFrom: "2026-12-18", originalValidUntil: "2027-12-18" }, transfer: { total: { minorUnits: 11_600 } },
      remainingPayment: null, entitlement: { validFrom: "2026-12-17", validUntil: "2027-12-17", consumedUnits: 2,
        serviceDates: ["2026-12-17", "2026-12-18"], remainingUnits: 28 } });
    expect(conversionPreviewHasEvidence(effect, env.input)).toBe(true);
    expect(await snapshot()).toEqual(before);
    const keys = attempts.map(() => metadata("race"));
    const receipts = await Promise.all(attempts.map((p, i) => save(p, keys[i]!)));
    expect(receipts.filter(r => r.businessCommitted), JSON.stringify(receipts.map(r => r.error))).toHaveLength(1);
    const winner = receipts.findIndex(r => r.businessCommitted);
    const receipt = receipts[winner]!;
    expect(conversionReceiptHasEvidence(receipt, env.input, effect, effectHash)).toBe(true);
    expect((await save(attempts[winner]!, keys[winner]!)).receiptId).toBe(receipt.receiptId);
    await expect(prepare()).rejects.toThrow();
    const after = await snapshot();
    expect(after.membershipOrders[0].version).toBe(card.version + 1);
    expect(after.contracts[0].version).toBe(before.contracts[0].version + 1);
    expect(after.lots[0].version).toBe(before.lots[0].version + 1);
    expect(after.membershipOrders).toEqual([expect.objectContaining({ id: card.id, activated_at: card.activated_at, created_at: card.created_at,
      status: "ACTIVE", agreed_price_minor: 93_600, valid_from: "2026-12-17", valid_until: "2027-12-17" })]);
    expect(after.contracts).toEqual([expect.objectContaining({ id: card.contract_id, valid_from: "2026-12-17", valid_until: "2027-12-17" })]);
    expect(after.lots).toEqual([expect.objectContaining({ id: card.entitlement_lot_id, expires_on: "2027-12-17" })]);
    expect(after.transfers).toHaveLength(1);
    expect(after.membershipPayments).toHaveLength(2);
    expect(after.membershipPayments).toEqual(expect.arrayContaining([before.membershipPayments[0], expect.objectContaining({
      net_effect_minor: 11_600, source_collection_fact_id: before.collections[0].fact_id })]));
    expect(before.membershipPayments[0]).toMatchObject({ net_effect_minor: 82_000, business_date: "2026-12-18" });
    expect(await conversionEntitlementBalance(card.entitlement_lot_id)).toBe(28);
    expect((await writableOrderView(before.order.id)).amounts.currentContractAmount.minorUnits).toBe(0);
    expect(await db.selectFrom("entitlement_ledger").select(["service_date", "quantity_delta"]).where("lot_id", "=", card.entitlement_lot_id)
      .orderBy("service_date").execute()).toEqual([{ service_date: "2026-12-17", quantity_delta: -1 }, { service_date: "2026-12-18", quantity_delta: -1 }]);
  });
});

it.each([
  { label: "corrected phone mismatch", options: { correctedPhone: fixturePhone("another-guest") } },
  { label: "card predating the stay", options: { activationDay: "2026-12-16" } },
  { label: "one cent missing", options: { directAmount: 81_999 } }
])("rejects first night repair with $label before changing the existing card", async ({ options }) => {
  await withFirstNightRepair(async ({ snapshot, prepare }) => {
    const before = await snapshot();
    await expect(prepare()).rejects.toThrow(/手机号|原卡|收款/);
    expect(await snapshot()).toEqual(before);
  }, options);
});

it("rechecks the matched card receipt for refunds between first night preview and confirmation", async () => {
  await withFirstNightRepair(async ({ snapshot, prepare, save }) => {
    const before = await snapshot();
    const prepared = await prepare();
    await sql`INSERT INTO external_payment_bills(id,source_id,merchant_id,property_id,kind,reference,original_trade_no,transaction_id,amount_minor,occurred_at,state)
      VALUES ('returned','src','merchant',${demo.propertyId},'REFUND','WX-RETURNED','card-trade','WX-820',100,'2026-12-22T02:00Z','SUCCESS')`.execute(db);
    expect(await save(prepared, metadata("stale-repair"))).toMatchObject({ businessCommitted: false, executionStatus: "NOT_EXECUTED" });
    await expect(prepare()).rejects.toThrow(/原卡|退款/);
    expect(await snapshot()).toEqual(before);
  });
});

it("rolls back the first night change, transfer and both nights if commit fails", async () => {
  await withFirstNightRepair(async ({ snapshot, prepare, save }) => {
    const before = await snapshot();
    const prepared = await prepare();
    await sql`CREATE FUNCTION fail_repair() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'repair commit failure'; END $$`.execute(db);
    await sql`CREATE CONSTRAINT TRIGGER fail_repair_at_commit AFTER INSERT ON command_receipts
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_repair()`.execute(db);
    try {
      await expect(save(prepared, metadata("failed-repair"))).rejects.toThrow("repair commit failure");
    } finally {
      await sql`DROP TRIGGER fail_repair_at_commit ON command_receipts`.execute(db);
      await sql`DROP FUNCTION fail_repair()`.execute(db);
    }
    expect(await snapshot()).toEqual(before);
  });
});

it("repairs a completed stay against a refunded existing card without creating cash, a second card or duplicate usage", async () => {
  const propertyId = demo.propertyId;
  const memberId = await createMember("REPAIR-ID", "repair");
  const membershipOrderId = await createDraftMembershipOrder(memberId, "repair");
  const stay = await createCheckedOutStay({ prefix: "repair", documentNumber: "REPAIR-ID",
    departureDate: "2026-09-02", skipCollection: true });
  const prior = await createCheckedOutStay({ prefix: "old", documentNumber: "OLD-ID",
    arrivalDate: "2026-09-03", departureDate: "2026-09-04", skipCollection: true });
  const amount = (await writableOrderView(stay.orderId)).amounts.currentContractAmount.minorUnits;
  expect(amount).toBeGreaterThan(0);
  vi.stubEnv("PMS_PAYMENT_ALLOCATION_ENABLED", "true");
  const admin: AuthPrincipal = { subjectId: demo.administratorSubjectId, credentialId: "session_repair", credentialType: "SESSION",
    displayName: "合成管理员", ...authScope({credentialType:"SESSION",profile:"administrator"}) };
  const runtime = createDatabase(runtimeDatabaseUrlForTesting(databaseUrl));
  const prepare = (env: CommandEnvelope) => createCommandPreview(runtime, admin, env, metadata("repair-preview"));
  const save = (env: CommandEnvelope, p: Awaited<ReturnType<typeof prepare>>, key = metadata("repair-save")) =>
    confirmCommandPreview(runtime, admin, p.preview.previewId, { propertyId, commandType: env.commandType, confirmation: true,
      expectedEffectHash: p.preview.effectHash, reason: { code: "STAY_REPAIR", note: "核对原单收退款后补转" } }, key);
  const run = async (env: CommandEnvelope) => {
    const receipt = await save(env, await prepare(env));
    expect(receipt.businessCommitted, JSON.stringify(receipt.error)).toBe(true);
    return receipt;
  };
  try {
    await db.insertInto("web_sessions").values({id:admin.credentialId,subject_id:admin.subjectId,secret_hash:"b".repeat(64),
      expires_at:new Date(Date.now()+3600000),revoked_at:null}).execute();
    await sql`INSERT INTO external_payment_sources(id,corp_id,enabled,import_since,matching_since,synced_until,baseline_complete)
      VALUES ('src','corp',true,'2026-01-01','2026-01-01',now(),true)`.execute(db);
    await sql`INSERT INTO external_payment_accounts VALUES ('src','merchant',${propertyId})`.execute(db);
    await sql`INSERT INTO external_payment_bills(id,source_id,merchant_id,property_id,kind,reference,original_trade_no,transaction_id,amount_minor,occurred_at,state)
      VALUES ('paid','src','merchant',${propertyId},'COLLECTION','WX-PAID','trade','WX-PAID',200000,'2026-09-01','SUCCESS'),
             ('bed','src','merchant',${propertyId},'COLLECTION','WX-BED','bed','WX-BED',${amount},'2026-09-01','SUCCESS'),
             ('returned','src','merchant',${propertyId},'REFUND','WX-RETURNED','trade','WX-PAID',${38000+amount},'2026-09-02','SUCCESS')`.execute(db);
    const collect = (orderId: string) => run({commandType:"RECORD_COLLECTION",input:{propertyId,orderId,externalPaymentBillId:"bed",
      transactionReference:"WX-BED",method:"WECOM",amountMinor:amount,note:"整笔住宿款"}});
    const wrong = await collect(prior.orderId);
    await run({commandType:"REVERSE_FACT",input:{propertyId,orderId:prior.orderId,reversesFactId:wrong.factRefs[0],
      allocationHandling:"ACTUAL_MATCH",note:"已核对原分配错误"}});
    const collectionFactId = (await collect(stay.orderId)).factRefs[0]!;
    const paid = await run({commandType:"RECORD_MEMBERSHIP_PAYMENT",input:{propertyId,membershipOrderId,
      transactionReference:"WX-PAID",amountMinor:200000}});
    await run({commandType:"ACTIVATE_MEMBERSHIP_ORDER",input:{propertyId,membershipOrderId}});
    const env = conversionEnvelope({orderId:stay.orderId,memberId,collectionFactId});
    env.input.existingMembershipOrderId = membershipOrderId;
    await expect(preview(env,"token")).rejects.toThrow(/管理员/);
    await expect(prepare(env)).rejects.toThrow(/补转需/);
    await run({commandType:"RECORD_MEMBERSHIP_PAYMENT",input:{propertyId,membershipOrderId,refund:{
      originalPaymentFactId:paid.factRefs[0],externalPaymentBillId:"returned",refundReference:"WX-RETURNED",amountMinor:38000+amount}}});
    const card = () => db.selectFrom("membership_orders").selectAll().where("id","=",membershipOrderId).executeTakeFirstOrThrow();
    const before = await card();
    const app = await buildServer(createDatabase(runtimeDatabaseUrlForTesting(databaseUrl)));
    try {
      const login = async (username: string) => {
        const res = await app.inject({method:"POST",url:"/api/v1/auth/login",payload:{username,password:"demo-pass-2026"}});
        expect(res.statusCode).toBe(200);
        return String(res.headers["set-cookie"]).split(";")[0]!;
      };
      const post = (cookie: string, key: string, payload: object, path = "") =>
        app.inject({method:"POST",url:"/api/v1/command-previews"+path,
          headers:{cookie,"idempotency-key":key,"x-correlation-id":key},payload});
      expect((await post(await login("operator"),"staff-repair",env)).statusCode).toBe(403);
      const cookie = await login("admin");
      const response = await post(cookie,"admin-repair",env);
      expect(response.statusCode,response.body).toBe(200);
      const p = response.json<Awaited<ReturnType<typeof prepare>>>();
      expect(p.preview.effect).toMatchObject({existingMembership:{membershipOrderId,netBeforeMinor:162000-amount},
        entitlement:{remainingUnits:29,validFrom:before.valid_from},remainingPayment:null});
      const other = (await post(cookie,"other-preview",env)).json<typeof p>();
      const confirm = (prepared: typeof p, key: string) => post(cookie,key,{propertyId,commandType:env.commandType,confirmation:true,
        expectedEffectHash:prepared.preview.effectHash,reason:{code:"STAY_REPAIR",note:"同人已退房住宿款补转"}},
        "/" + prepared.preview.previewId + "/confirm");
      const attempts = [[p, "admin-confirm"], [other, "other-confirm"]] as const;
      const responses = await Promise.all(attempts.map(([prepared,key]) => confirm(prepared,key)));
      expect(responses.map(r=>r.statusCode).sort(), responses.map(r=>r.body).join()).toEqual([200,409]);
      const index = responses.findIndex(r => r.statusCode === 200);
      const receipt = responses[index]!.json<ReceiptDto>();
      expect(receipt.businessCommitted, JSON.stringify(receipt.error)).toBe(true);
      const [winner, key] = attempts[index]!;
      expect((await confirm(winner,key)).json<ReceiptDto>().receiptId).toBe(receipt.receiptId);
      const money = await runtime.transaction().execute(trx => loadDashboardMoney(trx, propertyId, "Asia/Shanghai","2026-01-01","2099-01-01"));
      expect(money.filter(row => row.linkedTransfer).map(classifyDashboardMoney)).toEqual(["INTERNAL","INTERNAL"]);
    } finally { await app.close(); }
    expect(await card()).toEqual(before);
    const evidence = await runtime.transaction().execute(trx => loadDashboardMembership(trx, propertyId, ["2026-09-01"], "2026-09-04"));
    expect(evidence({id:"guest",role:"PRIMARY"},{id:stay.orderId})["2026-09-01"]).toMatchObject({status:"CONFIRMED",memberId});
    expect(await databaseReady(runtime, { staffProfileManifestName: "demo", identity: "runtime" })).toBe(true);
    expect((await writableOrderView(stay.orderId)).membershipConversion).toMatchObject({ membershipOrderId });
    await expect(prepare(env)).rejects.toThrow();
    const payments = await db.selectFrom("membership_payment_facts").selectAll().where("membership_order_id","=",membershipOrderId).execute();
    expect(payments.map(p=>p.net_effect_minor).reduce((a,b)=>a+b,0)).toBe(162000);
    expect(await db.selectFrom("entitlement_ledger").select(["quantity_delta","service_date"]).where("order_id","=",stay.orderId).execute())
      .toEqual([{quantity_delta:-1,service_date:"2026-09-01"}]);
  } finally { vi.unstubAllEnvs(); await runtime.destroy(); }
});
