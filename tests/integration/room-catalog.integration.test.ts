import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql, type Kysely } from "kysely";
import { databaseReady, createDatabase, createCommandPreview, confirmCommandPreview, getOrderView, type Database } from "@qintopia/db";
import { sha256 } from "@qintopia/domain";
import type { AuthPrincipal, RoomCatalogInput, RoomCatalogEffect, CommandType } from "@qintopia/contracts";
import { resetDatabase } from "../helpers/database.ts";
import { runtimeDatabaseUrlForTesting } from "../helpers/runtime-database.ts";
import { authScope } from "../helpers/auth-principals.ts";
import { demo } from "../../packages/db/src/seed.ts";
import { readRoomCatalog, resolveCatalogPolicyId } from "../../packages/db/src/room-catalog.ts";
import { createQuoteForTesting } from "../../packages/db/src/pricing-service.ts";
import { listOrders } from "../../packages/db/src/order-list.ts";
import { propertyLocalToday, withPropertyClockForTesting } from "../../packages/db/src/members.ts";
import { loadInventoryUnit, listAvailability } from "../../packages/db/src/inventory.ts";
import { getRoomStatusBoard } from "../../packages/db/src/room-status.ts";
import { buildServer } from "../../apps/api/src/server.ts";
import { parseOrderView } from "../../apps/web/src/orderViewValidation.ts";

const url = process.env.ROOM_CATALOG_TEST_DATABASE_URL ?? "postgres://qintopia:qintopia@127.0.0.1:55432/qintopia_room_catalog_test";
let owner: Kysely<Database>, db: Kysely<Database>;
let sequence = 0;
let lockedOrderId: string;
const metadata = () => ({ idempotencyKey: `catalog-${++sequence}`, correlationId: `catalog-${sequence}` });
const admin: AuthPrincipal = { subjectId: demo.administratorSubjectId, credentialId: "session_catalog_admin", credentialType: "SESSION",
  displayName: "房型管理员", ...authScope({ credentialType: "SESSION", profile: "administrator" }) };
const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const anchors = { "1": 8000, "7": 40000, "14": 60000, "30": 100000 };
async function preview(input: Omit<RoomCatalogInput, "propertyId" | "expectedVersion"> & { expectedVersion?: number }) {
  const current = await readRoomCatalog(db, demo.propertyId);
  return createCommandPreview(db, admin, { commandType: "MANAGE_ROOM_CATALOG", input: {
    propertyId: demo.propertyId, expectedVersion: current.version, ...input } }, metadata());
}
async function commit(prepared: Awaited<ReturnType<typeof preview>>, key = metadata()) {
  const result = await confirmCommandPreview(db, admin, prepared.preview.previewId, { propertyId: demo.propertyId,
    commandType: "MANAGE_ROOM_CATALOG", expectedEffectHash: prepared.preview.effectHash, confirmation: true,
    reason: { code: "ROOM_CATALOG_CHANGE", note: "本地合成验收" } }, key);
  expect(result.businessCommitted, JSON.stringify(result.error)).toBe(true);
  return result;
}
async function change(input: Parameters<typeof preview>[0]) { return commit(await preview(input)); }
async function newType(name: string, saleMode: "ROOM" | "BED" = "ROOM") {
  const prepared = await preview({ action: "SAVE_TYPE", name, bathroom: "PRIVATE", saleMode, bedCount: 2, capacity: 2 });
  const type = (prepared.preview.effect as unknown as RoomCatalogEffect).after.types.at(-1)!;
  await commit(prepared);
  return type;
}

describe.sequential("administrator room catalog with the restricted runtime role", () => {
  beforeAll(async () => {
    owner = await resetDatabase(url);
    await owner.insertInto("web_sessions").values({ id: admin.credentialId, subject_id: admin.subjectId,
      secret_hash: sha256("synthetic-catalog-session"), expires_at: new Date("2030-01-01"), revoked_at: null }).execute();
    db = createDatabase(runtimeDatabaseUrlForTesting(url));
  }, 120000);
  afterAll(async () => { if (db) await db.destroy(); if (owner) await owner.destroy(); });

  it("passes complete runtime readiness", async () => {
    expect(await databaseReady(db, { staffProfileManifestName: "demo" })).toBe(true);
  });
  it("reads the existing catalog without rewriting it", async () => {
    const catalog = await readRoomCatalog(db, demo.propertyId);
    expect(catalog.rooms.filter((room) => room.active)).toHaveLength(44);
    expect(catalog.types).toHaveLength(8);
    expect(catalog.prices).toHaveLength(8);
    expect(catalog.version).toBe(0);
  });
  it("renames before the first catalog write without changing canonical inventory", async () => {
    const before = await loadInventoryUnit(db, demo.propertyId, "unit_room_d_gen_01");
    await change({ action: "RENAME_ROOM", roomId: before.id, code: "D001" });
    expect((await readRoomCatalog(db, demo.propertyId)).rooms.find((room) => room.unitId === before.id)?.code).toBe("D001");
    expect(await loadInventoryUnit(db, demo.propertyId, before.id)).toEqual(before);
    await change({ action: "RENAME_ROOM", roomId: before.id, code: "D01" });
  });
  it("creates and deletes an unused room type with receipt, audit and replay", async () => {
    const historyCount = (await readRoomCatalog(db, demo.propertyId)).history.length;
    const prepared = await preview({ action: "SAVE_TYPE", name: "误建测试房型", bathroom: "PRIVATE", saleMode: "ROOM", bedCount: 1, capacity: 2 });
    const key = metadata();
    const first = await commit(prepared, key);
    expect((await commit(prepared, key)).receiptId).toBe(first.receiptId);
    const type = (await readRoomCatalog(db, demo.propertyId)).types.find((item) => item.name === "误建测试房型")!;
    await change({ action: "DELETE_TYPE", typeCode: type.code });
    expect((await readRoomCatalog(db, demo.propertyId)).types.some((item) => item.code === type.code)).toBe(false);
    expect((await readRoomCatalog(db, demo.propertyId)).history).toHaveLength(historyCount + 2);
  });
  it("reclassifies a room by retaining the old inventory identity and retiring its entire bed set", async () => {
    const catalog = await readRoomCatalog(db, demo.propertyId);
    const old = catalog.rooms.find((room) => room.code === "101")!;
    const target = catalog.types.find((type) => type.code === "shared_bath_double")!;
    await change({ action: "SAVE_ROOM", roomId: old.unitId, code: old.code, buildingCode: old.buildingCode, typeCode: target.code, bedCount: 2, capacity: 2 });
    const room = (await readRoomCatalog(db, demo.propertyId)).rooms.find((item) => item.code === old.code)!;
    expect(room.unitId).not.toBe(old.unitId);
    expect(room.assetId).toBe(old.assetId);
    expect(room.beds).toHaveLength(2);
    expect(await owner.selectFrom("inventory_units").select(["active", "room_type_code"]).where("id", "=", old.unitId).executeTakeFirst()).toEqual({ active: false, room_type_code: "shared_bath_quad" });
    expect(await owner.selectFrom("inventory_units").select("id").where("parent_room_id", "=", old.unitId).where("active", "=", true).execute()).toHaveLength(0);
    await expect(loadInventoryUnit(db, demo.propertyId, old.beds[0]!.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(preview({ action: "DELETE_TYPE", typeCode: target.code })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
  it("publishes scheduled prices, selects by arrival and preserves other room-type schedules", async () => {
    await change({ action: "PUBLISH_RATES", typeCode: "shared_bath_double", effectiveFrom: "2028-11-01", anchors });
    await change({ action: "PUBLISH_RATES", typeCode: "shared_bath_single", effectiveFrom: "2028-10-01", anchors: { ...anchors, "1": 16000 } });
    const november = await resolveCatalogPolicyId(db, demo.propertyId, "2028-11-10");
    const policy = await db.selectFrom("pricing_policy_versions").selectAll().where("id", "=", november!).executeTakeFirstOrThrow();
    expect(policy.product_anchor_rates_minor).toMatchObject({ shared_bath_double_bed: { "1": 8000 }, shared_bath_single_room: { "1": 16000 } });
    const room = (await readRoomCatalog(db, demo.propertyId)).rooms.find((item) => item.code === "101")!;
    const quote = await createQuoteForTesting(db, { propertyId: demo.propertyId, inventoryUnitId: room.beds[0]!.id,
      arrivalDate: "2028-11-10", departureDate: "2028-11-11", pricingPolicyVersionId: november! });
    expect(quote.currentContractAmount.minorUnits).toBe(8000);
    await expect(createQuoteForTesting(db, { propertyId: demo.propertyId, inventoryUnitId: room.beds[0]!.id,
      arrivalDate: "2028-11-10", departureDate: "2028-11-11", pricingPolicyVersionId: demo.publicPricingPolicyId })).rejects.toMatchObject({ code: "PREVIEW_STALE" });
  });
  it("locks the original price on an existing booking and blocks structural changes until its booking is handled", async () => {
    const room = (await readRoomCatalog(db, demo.propertyId)).rooms.find((item) => item.code === "101")!;
    const policyId = (await resolveCatalogPolicyId(db, demo.propertyId, "2028-11-15"))!;
    const quote = await createQuoteForTesting(db, { propertyId: demo.propertyId, inventoryUnitId: room.beds[0]!.id,
      arrivalDate: "2028-11-15", departureDate: "2028-11-16", pricingPolicyVersionId: policyId });
    const prepared = await createCommandPreview(db, admin, { commandType: "CREATE_ORDER", input: { propertyId: demo.propertyId,
      quoteId: quote.quoteId, primaryGuest: { fullName: "价格验收", nickname: "价格验收" }, bookingChannelCode: "WECOM" } }, metadata());
    const receipt = await confirmCommandPreview(db, admin, prepared.preview.previewId, { propertyId: demo.propertyId, commandType: "CREATE_ORDER",
      expectedEffectHash: prepared.preview.effectHash, confirmation: true, reason: { code: "CREATE_STANDARD_ORDER", note: "" } }, metadata());
    expect(receipt.businessCommitted, JSON.stringify(receipt.error)).toBe(true);
    const orderId = String(receipt.result!.orderId);
    lockedOrderId = orderId;
    await change({ action: "PUBLISH_RATES", typeCode: "shared_bath_double", effectiveFrom: "2028-11-01", anchors: { ...anchors, "1": 9000 } });
    const order = await db.selectFrom("orders").select("pricing_policy_version_id").where("id", "=", orderId).executeTakeFirstOrThrow();
    expect(order.pricing_policy_version_id).toBe(policyId);
    await expect(preview({ action: "SET_ROOM_ACTIVE", roomId: room.unitId, active: false })).rejects.toMatchObject({ code: "INVENTORY_CONFLICT" });
    const rescheduled = await createCommandPreview(db, admin, { commandType: "RESCHEDULE_STAY", input: { propertyId: demo.propertyId, orderId,
      newArrivalDate: "2028-11-15", newDepartureDate: "2028-11-17" } }, metadata());
    expect(rescheduled.preview.effect).toMatchObject({ after: { pricing: { currentContractAmount: { minorUnits: 16000 } } } });
    expect(await getOrderView(db, orderId, "WRITE")).toBeDefined();
  });
  it("rejects a stale maintenance preview without partial changes", async () => {
    const stale = await preview({ action: "SAVE_TYPE", name: "并发原稿", bathroom: "PRIVATE", saleMode: "ROOM", bedCount: 1, capacity: 1 });
    await newType("并发先完成");
    const result = await confirmCommandPreview(db, admin, stale.preview.previewId, { propertyId: demo.propertyId, commandType: "MANAGE_ROOM_CATALOG",
      expectedEffectHash: stale.preview.effectHash, confirmation: true, reason: { code: "ROOM_CATALOG_CHANGE", note: "过期稿" } }, metadata());
    expect(result.businessCommitted).toBe(false);
    expect(result.error?.code).toBe("PREVIEW_STALE");
    expect((await readRoomCatalog(db, demo.propertyId)).types.some((type) => type.name === "并发原稿")).toBe(false);
  });
  it("allows a new bed structure and retires and restores it without losing versions", async () => {
    const type = await newType("六床测试房", "BED");
    await change({ action: "SAVE_ROOM", code: "TEST-601", buildingCode: "测试", typeCode: type.code, bedCount: 6, capacity: 6 });
    let room = (await readRoomCatalog(db, demo.propertyId)).rooms.find((item) => item.code === "TEST-601")!;
    expect(room.beds).toHaveLength(6);
    await change({ action: "SET_ROOM_ACTIVE", roomId: room.unitId, active: false });
    expect((await readRoomCatalog(db, demo.propertyId)).rooms.find((item) => item.code === room.code)?.active).toBe(false);
    await change({ action: "SET_ROOM_ACTIVE", roomId: room.unitId, active: true });
    const restored = (await readRoomCatalog(db, demo.propertyId)).rooms.find((item) => item.code === room.code)!;
    expect(restored.active).toBe(true);
    expect(restored.unitId).not.toBe(room.unitId);
    expect(restored.assetId).toBe(room.assetId);
  });
  it("serializes simultaneous settings confirmations", async () => {
    const drafts = await Promise.all(["竞争甲", "竞争乙"].map((name) => preview({ action: "SAVE_TYPE", name, bathroom: "PRIVATE", saleMode: "ROOM", bedCount: 1, capacity: 1 })));
    const results = await Promise.all(drafts.map((draft) => confirmCommandPreview(db, admin, draft.preview.previewId, {
      propertyId: demo.propertyId, commandType: "MANAGE_ROOM_CATALOG", expectedEffectHash: draft.preview.effectHash,
      confirmation: true, reason: { code: "ROOM_CATALOG_CHANGE", note: "同时修改" } }, metadata())));
    expect(results.filter((result) => result.businessCommitted)).toHaveLength(1);
    expect(results.find((result) => !result.businessCommitted)?.error?.code).toBe("PREVIEW_STALE");
    expect((await readRoomCatalog(db, demo.propertyId)).types.filter((type) => ["竞争甲", "竞争乙"].includes(type.name))).toHaveLength(1);
  });
  it("prices six beds and prevents simultaneous whole-room and single-bed sales", async () => {
    const room = (await readRoomCatalog(db, demo.propertyId)).rooms.find((item) => item.code === "TEST-601")!;
    await change({ action: "PUBLISH_RATES", typeCode: room.typeCode, effectiveFrom: "2028-10-01", anchors });
    const policy = (await resolveCatalogPolicyId(db, demo.propertyId, "2028-12-01"))!;
    const quotes = await Promise.all([room.unitId, room.beds[0]!.id].map((inventoryUnitId) => createQuoteForTesting(db, {
      propertyId: demo.propertyId, inventoryUnitId, arrivalDate: "2028-12-01", departureDate: "2028-12-02", pricingPolicyVersionId: policy })));
    expect(quotes.map((quote) => quote.currentContractAmount.minorUnits)).toEqual([48000, 8000]);
    const drafts = await Promise.all(quotes.map((quote) => createCommandPreview(db, admin, { commandType: "CREATE_ORDER", input: {
      propertyId: demo.propertyId, quoteId: quote.quoteId, primaryGuest: { fullName: "并发房客", nickname: "并发房客" }, bookingChannelCode: "WECOM"
    } }, metadata())));
    const results = await Promise.all(drafts.map((draft) => confirmCommandPreview(db, admin, draft.preview.previewId, {
      propertyId: demo.propertyId, commandType: "CREATE_ORDER", expectedEffectHash: draft.preview.effectHash, confirmation: true,
      reason: { code: "CREATE_STANDARD_ORDER", note: "" }
    }, metadata())));
    expect(results.filter((result) => result.businessCommitted)).toHaveLength(1);
    await expect(preview({ action: "SET_TYPE_ACTIVE", typeCode: room.typeCode, active: false })).rejects.toMatchObject({ code: "INVENTORY_CONFLICT" });
  });
  it("arbitrates new booking against concurrent room retirement", async () => {
    const room = (await readRoomCatalog(db, demo.propertyId)).rooms.find((item) => item.code === "102")!;
    const quote = await createQuoteForTesting(db, { propertyId: demo.propertyId, inventoryUnitId: room.beds[0]!.id,
      arrivalDate: "2028-12-05", departureDate: "2028-12-06", pricingPolicyVersionId: (await resolveCatalogPolicyId(db, demo.propertyId, "2028-12-05"))! });
    const booking = await createCommandPreview(db, admin, { commandType: "CREATE_ORDER", input: { propertyId: demo.propertyId,
      quoteId: quote.quoteId, primaryGuest: { fullName: "竞争预订", nickname: "竞争预订" }, bookingChannelCode: "WECOM" } }, metadata());
    const retirement = await preview({ action: "SET_ROOM_ACTIVE", roomId: room.unitId, active: false });
    const results = await Promise.all([
      confirmCommandPreview(db, admin, booking.preview.previewId, { propertyId: demo.propertyId, commandType: "CREATE_ORDER",
        expectedEffectHash: booking.preview.effectHash, confirmation: true, reason: { code: "CREATE_STANDARD_ORDER", note: "" } }, metadata()),
      confirmCommandPreview(db, admin, retirement.preview.previewId, { propertyId: demo.propertyId, commandType: "MANAGE_ROOM_CATALOG",
        expectedEffectHash: retirement.preview.effectHash, confirmation: true, reason: { code: "ROOM_CATALOG_CHANGE", note: "竞争停用" } }, metadata())
    ]);
    expect(results.filter((result) => result.businessCommitted)).toHaveLength(1);
    const final = (await readRoomCatalog(db, demo.propertyId)).rooms.find((item) => item.code === room.code)!;
    const claims = await db.selectFrom("inventory_claims").select("id").where("room_id", "=", room.unitId).where("active", "=", true).execute();
    expect(final.active ? claims.length > 0 : claims.length === 0).toBe(true);
  });
  it("rechecks revoked administrator sessions", async () => {
    const draft = await preview({ action: "SAVE_TYPE", name: "失效会话", bathroom: "PRIVATE", saleMode: "ROOM", bedCount: 1, capacity: 1 });
    await owner.updateTable("web_sessions").set({ revoked_at: new Date() }).where("id", "=", admin.credentialId).execute();
    try {
      await expect(confirmCommandPreview(db, admin, draft.preview.previewId, { propertyId: demo.propertyId, commandType: "MANAGE_ROOM_CATALOG",
        expectedEffectHash: draft.preview.effectHash, confirmation: true, reason: { code: "ROOM_CATALOG_CHANGE", note: "已撤销" } }, metadata())).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
    } finally {
      await owner.updateTable("web_sessions").set({ revoked_at: null }).where("id", "=", admin.credentialId).execute();
    }
    expect((await readRoomCatalog(db, demo.propertyId)).types.some((type) => type.name === "失效会话")).toBe(false);
  });
  it("serves HTTP catalog and trial contracts and rejects cross-property reads", async () => {
    const app = await buildServer(createDatabase(runtimeDatabaseUrlForTesting(url)));
    try {
      const cookies = { qintopia_session: "synthetic-catalog-session" };
      const current = await app.inject({ method: "GET", url: `/api/v1/properties/${demo.propertyId}/room-catalog`, cookies });
      expect(current.statusCode, current.body).toBe(200);
      expect(current.json().rooms.length).toBeGreaterThan(0);
      const denied = await app.inject({ method: "GET", url: "/api/v1/properties/ungranted/room-catalog", cookies });
      expect(denied.statusCode).toBe(403);
      const trial = await app.inject({ method: "POST", url: `/api/v1/properties/${demo.propertyId}/room-rate-trial`, cookies,
        payload: { anchors, arrivalDate: "2028-12-01", departureDate: "2028-12-14", multiplier: 6 } });
      expect(trial.statusCode, trial.body).toBe(200);
      expect(trial.json()).toEqual({ nights: 13, anchorNights: 7, amountMinor: 445700 });
      const postPreview = async (input: Record<string, unknown>) => {
        const response = await app.inject({ method: "POST", url: "/api/v1/command-previews", cookies,
          headers: { "idempotency-key": `http-${++sequence}`, "x-correlation-id": `http-${sequence}` },
          payload: { commandType: "MANAGE_ROOM_CATALOG", input: { propertyId: demo.propertyId,
            expectedVersion: (await readRoomCatalog(db, demo.propertyId)).version, ...input } } });
        expect(response.statusCode, response.body).toBe(200);
        return response.json().preview;
      };
      const postConfirm = async (draft: { previewId: string; effectHash: string }) => {
        const response = await app.inject({ method: "POST", url: `/api/v1/command-previews/${draft.previewId}/confirm`, cookies,
          headers: { "idempotency-key": `http-${++sequence}`, "x-correlation-id": `http-${sequence}` },
          payload: { propertyId: demo.propertyId, commandType: "MANAGE_ROOM_CATALOG", expectedEffectHash: draft.effectHash,
            confirmation: true, reason: { code: "ROOM_CATALOG_CHANGE", note: "HTTP 验收" } } });
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json()).toMatchObject({ businessCommitted: true, result: { changeId: expect.any(String) } });
      };
      const created = await postPreview({ action: "SAVE_TYPE", name: "HTTP 双床房", bathroom: "PRIVATE", saleMode: "ROOM", bedCount: 2, capacity: 2 });
      await postConfirm(created);
      const typeCode = created.effect.after.types.at(-1).code;
      await postPreview({ action: "DELETE_TYPE", typeCode });
      await postPreview({ action: "SET_TYPE_ACTIVE", typeCode, active: false });
      const published = await postPreview({ action: "PUBLISH_RATES", typeCode, effectiveFrom: "2028-10-01", anchors });
      expect(published.effect.after.rates.at(-1).anchors).toEqual(anchors);
      await postConfirm(published);
      const roomDraft = await postPreview({ action: "SAVE_ROOM", typeCode, code: "HTTP-1", buildingCode: "测试", bedCount: 2, capacity: 2 });
      await postConfirm(roomDraft);
      await postPreview({ action: "SET_ROOM_ACTIVE", roomId: roomDraft.effect.roomLink.newUnitId, active: false });
      const statistics = await postPreview({ action: "SET_OPERATING_STATISTICS", assetIds: [roomDraft.effect.roomLink.assetId], included: false });
      expect(statistics.effect.operatingStatisticsChange).toEqual({ assetIds: [roomDraft.effect.roomLink.assetId], included: false });
      await postConfirm(statistics);
      const configured = await app.inject({ method: "GET", url: `/api/v1/properties/${demo.propertyId}/room-catalog`, cookies });
      expect(configured.statusCode, configured.body).toBe(200);
      expect(configured.json().rooms.find((room: { assetId: string }) => room.assetId === roomDraft.effect.roomLink.assetId).includedInOperatingStatistics).toBe(false);
      await postConfirm(await postPreview({ action: "SET_OPERATING_STATISTICS", assetIds: [roomDraft.effect.roomLink.assetId], included: true }));
    } finally { await app.close(); }
  });
  it("protects the second shared membership room type from losing its last supply in preview", async () => {
    async function execute(commandType: CommandType, input: Record<string, unknown>) {
      const prepared = await createCommandPreview(db, admin, { commandType, input: { propertyId: demo.propertyId, ...input } } as Parameters<typeof createCommandPreview>[2], metadata());
      const receipt = await confirmCommandPreview(db, admin, prepared.preview.previewId, {
        propertyId: demo.propertyId, commandType, expectedEffectHash: prepared.preview.effectHash,
        confirmation: true, reason: { code: "DATA_ENTRY_CORRECTION", note: "合成通用会员房源保护" }
      }, metadata());
      expect(receipt.businessCommitted, JSON.stringify(receipt.error)).toBe(true);
      return receipt.result!;
    }
    const member = await execute("CREATE_MEMBER", { fullName: "通用房源保护", nickname: "通用房源保护",
      phone: "13928003333", identityCardNumber: "CATALOG-SHARED-SCOPE", wechat: "catalog-shared-scope" });
    const order = await execute("CREATE_MEMBERSHIP_ORDER", { memberId: member.memberId,
      membershipProductId: "membership_product_private_bath_shared_v1", agreedPriceMinor: 280_000 });
    await execute("RECORD_MEMBERSHIP_PAYMENT", { membershipOrderId: order.membershipOrderId,
      amountMinor: 280_000, transactionReference: "WX-CATALOG-SHARED-SCOPE" });
    await execute("ACTIVATE_MEMBERSHIP_ORDER", { membershipOrderId: order.membershipOrderId });
    const before = await readRoomCatalog(db, demo.propertyId);
    expect(before.rooms.some((room) => room.active && room.typeCode === "private_bath_king")).toBe(true);
    await expect(preview({ action: "SET_TYPE_ACTIVE", typeCode: "private_bath_king", active: false }))
      .rejects.toMatchObject({ code: "ENTITLEMENT_CONFLICT", message: expect.stringContaining("最后一间") });
    expect(await readRoomCatalog(db, demo.propertyId)).toEqual(before);
  });
  it("keeps the last supply for a live membership and rolls back incomplete catalog commands", async () => {
    await expect(preview({ action: "SET_TYPE_ACTIVE", typeCode: "shared_bath_single", active: false })).rejects.toMatchObject({ code: "ENTITLEMENT_CONFLICT" });
    const before = await readRoomCatalog(db, demo.propertyId);
    const draft = await preview({ action: "SAVE_TYPE", name: "必须回滚", bathroom: "PRIVATE", saleMode: "ROOM", bedCount: 1, capacity: 1 });
    await expect(db.transaction().execute(async (trx) => {
      await trx.insertInto("command_executions").values({ id: "catalog_incomplete", subject_id: admin.subjectId,
        credential_id: admin.credentialId, property_id: demo.propertyId, command_type: "MANAGE_ROOM_CATALOG",
        idempotency_key: "catalog_incomplete", request_hash: sha256("incomplete"), correlation_id: "catalog_incomplete",
        state: "EXECUTING", completed_at: null }).execute();
      await sql`select qintopia_apply_room_catalog('catalog_incomplete', ${JSON.stringify(draft.preview.effect)}::jsonb, '缺少回执')`.execute(trx);
    })).rejects.toThrow("catalog command requires matching change, receipt and audit");
    const after = await readRoomCatalog(db, demo.propertyId);
    expect(after.version).toBe(before.version);
    expect(after.history).toEqual(before.history);
    expect(after.types.some((type) => type.name === "必须回滚")).toBe(false);
  });
  it("fails readiness if a catalog guard is disabled and recovers after rollback", async () => {
    const rollback = new Error("rollback catalog guard probe");
    await expect(owner.transaction().execute(async (trx) => {
      await sql`alter table room_catalog_changes disable trigger room_catalog_changes_commit_guard`.execute(trx);
      expect(await databaseReady(trx, { identity: "maintenance-owner", staffProfileManifestName: "demo" })).toBe(false);
      throw rollback;
    })).rejects.toBe(rollback);
    expect(await databaseReady(db, { staffProfileManifestName: "demo" })).toBe(true);
  });
  it("accepts scoped admin tokens but denies staff and direct runtime projection mutation", async () => {
    const input = { propertyId: demo.propertyId, expectedVersion: (await readRoomCatalog(db, demo.propertyId)).version,
      action: "SAVE_TYPE", name: "越权", bathroom: "PRIVATE", saleMode: "ROOM", bedCount: 1, capacity: 1 };
    const token: AuthPrincipal = { ...admin, credentialType: "TOKEN", credentialId: "token_demo_admin_write", ...authScope({ profile: "administrator" }) };
    const prepared = await createCommandPreview(db, token, { commandType: "MANAGE_ROOM_CATALOG", input }, metadata());
    const result = await confirmCommandPreview(db, token, prepared.preview.previewId, {
      propertyId: demo.propertyId, commandType: "MANAGE_ROOM_CATALOG", expectedEffectHash: prepared.preview.effectHash,
      confirmation: true, reason: { code: "ROOM_CATALOG_CHANGE", note: "管理员授权" }
    }, metadata());
    expect(result.businessCommitted, JSON.stringify(result.error)).toBe(true);
    const staff = { ...admin, subjectId: demo.agentSubjectId, ...authScope({ credentialType: "SESSION" }) };
    await expect(createCommandPreview(db, staff, { commandType: "MANAGE_ROOM_CATALOG", input }, metadata())).rejects.toMatchObject({ code: "INSUFFICIENT_ACCESS" });
    await expect(sql`update room_catalog_state set version=999 where property_id=${demo.propertyId}`.execute(db)).rejects.toThrow();
    await expect(sql`update inventory_units set active=false where code='A01'`.execute(db)).rejects.toThrow();
  });
  it("keeps historical room identity after a handled booking and subsequent reclassification", async () => {
    const draft = await createCommandPreview(db, admin, { commandType: "CANCEL_ORDER", input: {
      propertyId: demo.propertyId, orderId: lockedOrderId } }, metadata());
    const result = await confirmCommandPreview(db, admin, draft.preview.previewId, { propertyId: demo.propertyId,
      commandType: "CANCEL_ORDER", expectedEffectHash: draft.preview.effectHash, confirmation: true,
      reason: { code: "CANCEL_ORDER", note: "先处理订单再调整房型" } }, metadata());
    expect(result.businessCommitted, JSON.stringify(result.error)).toBe(true);
    const before = await getOrderView(db, lockedOrderId, "WRITE");
    const room = (await readRoomCatalog(db, demo.propertyId)).rooms.find((item) => item.code === "101")!;
    await change({ action: "SAVE_ROOM", roomId: room.unitId, typeCode: "private_bath_standard", code: room.code,
      buildingCode: room.buildingCode, bedCount: 2, capacity: 2 });
    const after = await getOrderView(db, lockedOrderId, "WRITE");
    expect(after.referencedInventoryUnits).toEqual(before.referencedInventoryUnits.map((unit) => ({ ...unit, active: false })));
    expect(after.currentSegment).toEqual(before.currentSegment);
    expect(after.order.pricing_policy_version_id).toBe(before.order.pricing_policy_version_id);
  });
  it("persists building order before pagination, appends new buildings and preserves business facts", async () => {
    const beforeNew = await readRoomCatalog(db, demo.propertyId);
    await change({ action: "SAVE_ROOM", code: "000-F", buildingCode: "F", typeCode: "private_bath_standard", bedCount: 2, capacity: 2 });
    const current = await readRoomCatalog(db, demo.propertyId);
    expect(current.buildingOrder).toEqual([...beforeNew.buildingOrder!, "F"]);
    const order = current.buildingOrder!.filter((code) => code !== "F");
    order.splice(order.indexOf("E") + 1, 0, "F");
    const units = await owner.selectFrom("inventory_units").selectAll().orderBy("id").execute();
    const policies = await owner.selectFrom("pricing_policy_versions").selectAll().orderBy("id").execute();
    const claims = await owner.selectFrom("inventory_claims").selectAll().orderBy("id").execute();
    const draft = await preview({ action: "SET_BUILDING_ORDER", buildingOrder: order });
    const key = metadata();
    const result = await commit(draft, key);
    expect((await commit(draft, key)).receiptId).toBe(result.receiptId);
    const reloaded = await readRoomCatalog(db, demo.propertyId);
    expect(reloaded.buildingOrder).toEqual(order);
    expect(reloaded.history[0]?.title).toBe("调整楼栋顺序");
    expect(await owner.selectFrom("inventory_units").selectAll().orderBy("id").execute()).toEqual(units);
    expect(await owner.selectFrom("pricing_policy_versions").selectAll().orderBy("id").execute()).toEqual(policies);
    expect(await owner.selectFrom("inventory_claims").selectAll().orderBy("id").execute()).toEqual(claims);
    const options = { propertyId: demo.propertyId, arrivalDate: "2028-12-01", departureDate: "2028-12-02",
      accessLevel: "READ" as const, commandGrants: new Set<string>(), requestingSubjectId: admin.subjectId };
    const all = await getRoomStatusBoard(db, { ...options, pageSize: 200 });
    const visibleOrder = [...new Set(all.rooms.map((room) => room.buildingCode))];
    expect(visibleOrder.indexOf("F")).toBe(visibleOrder.indexOf("E") + 1);
    const firstPage = await getRoomStatusBoard(db, { ...options, pageSize: 3 });
    expect(firstPage.rooms.map((room) => room.id)).toEqual(all.rooms.slice(0, 3).map((room) => room.id));
    await change({ action: "SAVE_ROOM", code: "000-G", buildingCode: "新楼栋", typeCode: "private_bath_standard", bedCount: 2, capacity: 2 });
    expect((await readRoomCatalog(db, demo.propertyId)).buildingOrder).toEqual([...order, "新楼栋"]);
  });
  it("rejects incomplete, duplicate, unknown, stale and unauthorized building order changes", async () => {
    const current = await readRoomCatalog(db, demo.propertyId);
    const order = current.buildingOrder!;
    for (const invalid of [order.slice(1), [...order.slice(1), order[1]!], [...order.slice(1), "不存在"]]) {
      await expect(preview({ action: "SET_BUILDING_ORDER", buildingOrder: invalid })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    const reversed = [...order].reverse();
    const stale = await preview({ action: "SET_BUILDING_ORDER", buildingOrder: reversed });
    await newType("排序并发测试房型");
    const rejected = await confirmCommandPreview(db, admin, stale.preview.previewId, { propertyId: demo.propertyId,
      commandType: "MANAGE_ROOM_CATALOG", expectedEffectHash: stale.preview.effectHash, confirmation: true,
      reason: { code: "ROOM_CATALOG_CHANGE", note: "过期排序" } }, metadata());
    expect(rejected.businessCommitted).toBe(false);
    expect(rejected.error?.code).toBe("PREVIEW_STALE");
    expect((await readRoomCatalog(db, demo.propertyId)).buildingOrder).toEqual(order);
    const input = { propertyId: demo.propertyId, expectedVersion: current.version, action: "SET_BUILDING_ORDER", buildingOrder: reversed };
    const staff = { ...admin, subjectId: demo.agentSubjectId, ...authScope({ credentialType: "SESSION" }) };
    await expect(createCommandPreview(db, staff, { commandType: "MANAGE_ROOM_CATALOG", input }, metadata())).rejects.toMatchObject({ code: "INSUFFICIENT_ACCESS" });
    await expect(createCommandPreview(db, admin, { commandType: "MANAGE_ROOM_CATALOG", input: { ...input, propertyId: "ungranted" } }, metadata())).rejects.toMatchObject({ code: "INSUFFICIENT_ACCESS" });
  });

  it("rejects forged ordering effects at the database boundary and rolls back", async () => {
    const current = await readRoomCatalog(db, demo.propertyId);
    const draft = await preview({ action: "SET_BUILDING_ORDER", buildingOrder: [...current.buildingOrder!].reverse() });
    const invalidOrder = structuredClone(draft.preview.effect) as unknown as RoomCatalogEffect;
    invalidOrder.after.buildingOrder = ["other-property-building"];
    const invalidPricing = structuredClone(draft.preview.effect) as unknown as RoomCatalogEffect;
    invalidPricing.after.types[0]!.name = "cannot change types while sorting";
    for (const [effect, message] of [[invalidOrder, "building order must contain each property building exactly once"],
      [invalidPricing, "building order cannot change inventory or pricing"]] as const) {
      await expect(owner.transaction().execute(async (trx) => {
        const source = await trx.selectFrom("command_previews").selectAll().where("id", "=", draft.preview.previewId).executeTakeFirstOrThrow();
        await trx.insertInto("command_previews").values({ ...source, id: `forged_order_preview_${++sequence}`,
          effect: effect as unknown as Record<string, unknown> }).execute();
        await sql`set local role qintopia_runtime`.execute(trx);
        const id = `catalog_bad_order_${++sequence}`;
        await trx.insertInto("command_executions").values({ id, subject_id: admin.subjectId,
          credential_id: admin.credentialId, property_id: demo.propertyId, command_type: "MANAGE_ROOM_CATALOG",
          idempotency_key: id, request_hash: sha256(id), correlation_id: id, state: "EXECUTING", completed_at: null }).execute();
        await sql`select qintopia_apply_room_catalog(${id}, ${JSON.stringify(effect)}::jsonb, 'database boundary probe')`.execute(trx);
      })).rejects.toThrow(message);
    }
    expect(await readRoomCatalog(db, demo.propertyId)).toEqual(current);
  });

  let renamedRoomId: string, renamedOrderId: string, renameToday: string;
  async function executeBusiness(commandType: CommandType, input: Record<string, unknown>) {
    const draft = await createCommandPreview(db, admin, { commandType, input: { propertyId: demo.propertyId, ...input } }, metadata());
    const receipt = await confirmCommandPreview(db, admin, draft.preview.previewId, { propertyId: demo.propertyId,
      commandType, expectedEffectHash: draft.preview.effectHash, confirmation: true,
      reason: { code: commandType === "CREATE_ORDER" ? "CREATE_STANDARD_ORDER" : commandType, note: commandType === "CREATE_ORDER" ? "" : "改号回归" } }, metadata());
    expect(receipt.businessCommitted, JSON.stringify(receipt.error)).toBe(true);
    return receipt;
  }
  it("renames an occupied room without changing its order, inventory, claims, coverage or prices", async () => {
    const room = (await readRoomCatalog(db, demo.propertyId)).rooms.find((item) => item.code === "A01")!;
    renamedRoomId = room.unitId;
    renameToday = await propertyLocalToday(db, demo.propertyId);
    const quote = await createQuoteForTesting(db, { propertyId: demo.propertyId, inventoryUnitId: room.unitId,
      arrivalDate: renameToday, departureDate: addDays(renameToday, 2),
      pricingPolicyVersionId: (await resolveCatalogPolicyId(db, demo.propertyId, renameToday))! });
    renamedOrderId = String((await executeBusiness("CREATE_ORDER", { quoteId: quote.quoteId,
      primaryGuest: { fullName: "改号合成住客", nickname: "改号验收" }, bookingChannelCode: "WECOM" })).result!.orderId);
    await executeBusiness("CHECK_IN", { orderId: renamedOrderId });
    const before = await getOrderView(db, renamedOrderId);
    const units = await owner.selectFrom("inventory_units").selectAll().orderBy("id").execute();
    const policies = await owner.selectFrom("pricing_policy_versions").selectAll().orderBy("id").execute();
    const claims = await owner.selectFrom("inventory_claims").selectAll().orderBy("id").execute();
    const coverage = await owner.selectFrom("coverage_items").selectAll().orderBy("id").execute();
    const draft = await preview({ action: "SAVE_ROOM", roomId: room.unitId, code: "F01", typeCode: room.typeCode,
      buildingCode: room.buildingCode, bedCount: room.bedCount, capacity: room.capacity });
    expect(draft.preview.effect).toMatchObject({ action: "SAVE_ROOM", roomRename: { afterCode: "F01" }, retireUnitIds: [], insertUnits: [], policies: [], roomLink: null });
    const key = metadata(), receipt = await commit(draft, key);
    expect((await commit(draft, key)).receiptId).toBe(receipt.receiptId);
    const after = await getOrderView(db, renamedOrderId);
    expect(after.order).toEqual(before.order);
    expect(after.amendments).toEqual(before.amendments);
    expect(after.currentSegment).toEqual(before.currentSegment);
    expect(after.referencedInventoryUnits.find((unit) => unit.id === room.unitId)).toMatchObject({ code: "A01", display_code: "F01" });
    expect(await owner.selectFrom("inventory_units").selectAll().orderBy("id").execute()).toEqual(units);
    expect(await owner.selectFrom("pricing_policy_versions").selectAll().orderBy("id").execute()).toEqual(policies);
    expect(await owner.selectFrom("inventory_claims").selectAll().orderBy("id").execute()).toEqual(claims);
    expect(await owner.selectFrom("coverage_items").selectAll().orderBy("id").execute()).toEqual(coverage);
    const catalog = await readRoomCatalog(db, demo.propertyId);
    expect(catalog.rooms.find((item) => item.unitId === room.unitId)).toMatchObject({ code: "F01", active: true });
    expect(catalog.history[0]).toMatchObject({ title: "修改房号：F01", reason: "本地合成验收" });
    expect((await listOrders(db, { propertyId: demo.propertyId, query: "F01", pageSize: 1 })).orders[0]).toMatchObject({ id: renamedOrderId, current_unit_code: "F01" });
    const available = await listAvailability(db, demo.propertyId, renameToday, addDays(renameToday, 1));
    expect(available.find((unit) => unit.id === room.unitId)).toMatchObject({ code: "F01", available: false });
    const board = await getRoomStatusBoard(db, { propertyId: demo.propertyId, arrivalDate: renameToday,
      departureDate: addDays(renameToday, 1), accessLevel: "READ", commandGrants: new Set(), requestingSubjectId: admin.subjectId, pageSize: 200 });
    expect(board.rooms.find((item) => item.id === room.unitId)?.code).toBe("F01");
  });
  it("returns HTTP 409 for occupied room/type retirement and structure edits instead of serialization 500", async () => {
    const app = await buildServer(createDatabase(runtimeDatabaseUrlForTesting(url)));
    try {
      const catalog = await readRoomCatalog(db, demo.propertyId), room = catalog.rooms.find((item) => item.unitId === renamedRoomId)!;
      const drafts = [
        { action: "SET_ROOM_ACTIVE", roomId: room.unitId, active: false },
        { action: "SET_TYPE_ACTIVE", typeCode: room.typeCode, active: false },
        { action: "SAVE_ROOM", roomId: room.unitId, code: room.code, typeCode: room.typeCode,
          buildingCode: room.buildingCode, bedCount: room.bedCount + 1, capacity: room.capacity }
      ];
      for (const input of drafts) {
        const response = await app.inject({ method: "POST", url: "/api/v1/command-previews", cookies: { qintopia_session: "synthetic-catalog-session" },
          headers: { "idempotency-key": `conflict-${++sequence}`, "x-correlation-id": `conflict-${sequence}` },
          payload: { commandType: "MANAGE_ROOM_CATALOG", input: { propertyId: demo.propertyId, expectedVersion: catalog.version, ...input } } });
        expect(response.statusCode, response.body).toBe(409);
        expect(response.json()).toMatchObject({ code: "INVENTORY_CONFLICT", details: { roomCodes: expect.arrayContaining(["F01"]) } });
        expect(response.json().message).toContain("有关联预订");
      }
      const details = await app.inject({ method: "GET", url: `/api/v1/orders/${renamedOrderId}`, cookies: { qintopia_session: "synthetic-catalog-session" } });
      expect(details.statusCode, details.body).toBe(200);
      expect(() => parseOrderView(details.json())).not.toThrow();
      expect(details.json().referencedInventoryUnits.find((unit: { id: string }) => unit.id === renamedRoomId)).toMatchObject({ code: "A01", display_code: "F01" });
    } finally { await app.close(); }
  });
  it("rejects duplicate, unchanged, unauthorized and stale renames and never republishes prices", async () => {
    const catalog = await readRoomCatalog(db, demo.propertyId), room = catalog.rooms.find((item) => item.unitId === renamedRoomId)!;
    for (const code of ["F01", "A02"]) await expect(preview({ action: "RENAME_ROOM", roomId: room.unitId, code })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(preview({ action: "SAVE_ROOM", code: "F01", buildingCode: "F", typeCode: room.typeCode, bedCount: 2, capacity: 2 })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    const staff = { ...admin, subjectId: demo.agentSubjectId, ...authScope({ credentialType: "SESSION" }) };
    await expect(createCommandPreview(db, staff, { commandType: "MANAGE_ROOM_CATALOG", input: { propertyId: demo.propertyId,
      expectedVersion: catalog.version, action: "RENAME_ROOM", roomId: room.unitId, code: "F001" } }, metadata())).rejects.toMatchObject({ code: "INSUFFICIENT_ACCESS" });
    const [first, stale] = await Promise.all(["F001", "F0001"].map((code) => preview({ action: "RENAME_ROOM", roomId: room.unitId, code })));
    await commit(first!);
    const rejected = await confirmCommandPreview(db, admin, stale!.preview.previewId, { propertyId: demo.propertyId,
      commandType: "MANAGE_ROOM_CATALOG", expectedEffectHash: stale!.preview.effectHash, confirmation: true,
      reason: { code: "ROOM_CATALOG_CHANGE", note: "过期改名" } }, metadata());
    expect(rejected.businessCommitted).toBe(false);
    expect(rejected.error?.code).toBe("PREVIEW_STALE");
    await change({ action: "RENAME_ROOM", roomId: room.unitId, code: "F01" });
  });
  it("renames child beds without changing their IDs or suffixes and retains canonical move snapshots", async () => {
    const room = (await readRoomCatalog(db, demo.propertyId)).rooms.find((item) => item.code === "103")!;
    const before = await loadInventoryUnit(db, demo.propertyId, room.beds[0]!.id);
    await change({ action: "RENAME_ROOM", roomId: room.unitId, code: "F02" });
    const renamed = (await readRoomCatalog(db, demo.propertyId)).rooms.find((item) => item.unitId === room.unitId)!;
    expect(renamed.beds.map((bed) => bed.id)).toEqual(room.beds.map((bed) => bed.id));
    expect(renamed.beds.map((bed) => bed.code)).toEqual(room.beds.map((bed) => `F02${bed.code.slice(room.code.length)}`));
    expect(await loadInventoryUnit(db, demo.propertyId, room.beds[0]!.id)).toEqual(before);
    await expect(preview({ action: "RENAME_ROOM", roomId: renamedRoomId, code: renamed.beds[0]!.code })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    // A real move into the renamed whole room still uses canonical business snapshots.
    await executeBusiness("MOVE_UNIT", { orderId: renamedOrderId, newInventoryUnitId: room.unitId, effectiveDate: renameToday });
    expect((await getOrderView(db, renamedOrderId)).currentSegment.inventoryUnitId).toBe(room.unitId);
  });
  it("checks out a renamed room and keeps completed order snapshots and prior audit records unchanged", async () => {
    const before = await getOrderView(db, renamedOrderId);
    const canonicalCodes = before.referencedInventoryUnits.map((unit) => unit.code);
    const history = (await readRoomCatalog(db, demo.propertyId)).history;
    await withPropertyClockForTesting(new Date(`${addDays(renameToday, 2)}T04:00:00Z`), () => executeBusiness("CHECK_OUT", { orderId: renamedOrderId }));
    const after = await getOrderView(db, renamedOrderId);
    expect(after.order.status).toBe("CHECKED_OUT");
    expect(after.referencedInventoryUnits.map((unit) => unit.code)).toEqual(canonicalCodes);
    expect(after.referencedInventoryUnits.every((unit) => !("display_code" in unit))).toBe(true);
    expect((await readRoomCatalog(db, demo.propertyId)).history).toEqual(history);
  });
  it("rejects forged rename scope, structural effects and aliases injected through other actions at the database boundary", async () => {
    const current = await readRoomCatalog(db, demo.propertyId);
    const draft = await preview({ action: "RENAME_ROOM", roomId: renamedRoomId, code: "F001" });
    for (const corrupt of [
      (effect: RoomCatalogEffect) => { effect.after.unitCodes!["unit_room_b01"] = "injected"; },
      (effect: RoomCatalogEffect) => { effect.after.types[0]!.capacity += 1; },
      (effect: RoomCatalogEffect) => { effect.retireUnitIds = [renamedRoomId]; },
      (effect: RoomCatalogEffect) => { effect.action = "SAVE_ROOM"; delete effect.roomRename; },
      (effect: RoomCatalogEffect) => { effect.roomRename!.beforeCode = "wrong"; },
      (effect: RoomCatalogEffect) => { effect.roomRename!.afterCode = "A02"; effect.after.unitCodes![renamedRoomId] = "A02"; }
    ]) {
      const effect = structuredClone(draft.preview.effect) as unknown as RoomCatalogEffect;
      corrupt(effect);
      await expect(owner.transaction().execute(async (trx) => {
        const source = await trx.selectFrom("command_previews").selectAll().where("id", "=", draft.preview.previewId).executeTakeFirstOrThrow();
        await trx.insertInto("command_previews").values({ ...source, id: `forged_rename_${++sequence}`, effect: effect as unknown as Record<string, unknown> }).execute();
        await sql`set local role qintopia_runtime`.execute(trx);
        const id = `bad_rename_${++sequence}`;
        await trx.insertInto("command_executions").values({ id, subject_id: admin.subjectId, credential_id: admin.credentialId,
          property_id: demo.propertyId, command_type: "MANAGE_ROOM_CATALOG", idempotency_key: id, request_hash: sha256(id), correlation_id: id,
          state: "EXECUTING", completed_at: null }).execute();
        await sql`select qintopia_apply_room_catalog(${id}, ${JSON.stringify(effect)}::jsonb, 'synthetic boundary test')`.execute(trx);
      })).rejects.toMatchObject({ code: "23514" });
    }
    expect(await readRoomCatalog(db, demo.propertyId)).toEqual(current);
  });

});

describe.sequential("operating lodging statistics with protected asset settings", () => {
  beforeAll(async () => {
    owner = await resetDatabase(url);
    await owner.insertInto("web_sessions").values({ id: admin.credentialId, subject_id: admin.subjectId,
      secret_hash: sha256("synthetic-catalog-session"), expires_at: new Date("2030-01-01"), revoked_at: null }).execute();
    db = createDatabase(runtimeDatabaseUrlForTesting(url));
  }, 120000);
  afterAll(async () => { await db?.destroy(); await owner?.destroy(); });

  it("rejects any buildingOrder field on the first statistics write, even in a matching forged preview", async () => {
    const before = await readRoomCatalog(db, demo.propertyId);
    expect(before.version).toBe(0);
    const draft = await preview({ action: "SET_OPERATING_STATISTICS", assetIds: [before.rooms[0]!.assetId], included: false });
    expect((draft.preview.effect as unknown as RoomCatalogEffect).after).not.toHaveProperty("buildingOrder");
    for (const buildingOrder of [null, [], ["injected-building"], before.buildingOrder]) {
      const effect = structuredClone(draft.preview.effect) as unknown as RoomCatalogEffect;
      (effect.after as unknown as Record<string, unknown>).buildingOrder = buildingOrder;
      await expect(owner.transaction().execute(async trx => {
        const source = await trx.selectFrom("command_previews").selectAll().where("id", "=", draft.preview.previewId).executeTakeFirstOrThrow();
        await trx.insertInto("command_previews").values({ ...source, id: `forged_initial_statistics_${++sequence}`,
          effect: effect as unknown as Record<string, unknown> }).execute();
        await sql`set local role qintopia_runtime`.execute(trx);
        const id = `bad_initial_statistics_${++sequence}`;
        await trx.insertInto("command_executions").values({ id, subject_id: admin.subjectId, credential_id: admin.credentialId,
          property_id: demo.propertyId, command_type: "MANAGE_ROOM_CATALOG", idempotency_key: id,
          request_hash: sha256(id), correlation_id: id, state: "EXECUTING", completed_at: null }).execute();
        await sql`select qintopia_apply_room_catalog(${id}, ${JSON.stringify(effect)}::jsonb, 'initial statistics boundary probe')`.execute(trx);
      })).rejects.toMatchObject({ code: "23514", message: "operating statistics must initialize the unchanged catalog baseline" });
    }
    expect(await owner.selectFrom("room_catalog_state").selectAll().where("property_id", "=", demo.propertyId).execute()).toEqual([]);
    expect(await owner.selectFrom("room_operating_statistics").selectAll().where("property_id", "=", demo.propertyId).execute()).toEqual([]);
    expect((await readRoomCatalog(db, demo.propertyId)).buildingOrder).toEqual(before.buildingOrder);
  });

  it("initializes a version-zero catalog without changing its types, rates, inventory or prices", async () => {
    const before = await readRoomCatalog(db, demo.propertyId);
    expect(before.version).toBe(0);
    expect(before.rooms.every(room => room.includedInOperatingStatistics)).toBe(true);
    const room = before.rooms.find(room => room.code === "A01")!;
    const inventory = await owner.selectFrom("inventory_units").selectAll().orderBy("id").execute();
    const policies = await owner.selectFrom("pricing_policy_versions").selectAll().orderBy("id").execute();
    const draft = await preview({ action: "SET_OPERATING_STATISTICS", assetIds: [room.assetId], included: false });
    expect(draft.preview.effect).toMatchObject({ retireUnitIds: [], insertUnits: [], policies: [], roomLink: null });
    const key = metadata(), receipt = await commit(draft, key);
    expect((await commit(draft, key)).receiptId).toBe(receipt.receiptId);
    const after = await readRoomCatalog(db, demo.propertyId);
    expect(after.version).toBe(1);
    const state = await owner.selectFrom("room_catalog_state").select("snapshot").where("property_id", "=", demo.propertyId).executeTakeFirstOrThrow();
    expect(state.snapshot).not.toHaveProperty("buildingOrder");
    expect(after.buildingOrder).toEqual(before.buildingOrder);
    expect(after.types).toEqual(before.types);
    expect(after.rates).toEqual(before.rates);
    expect(after.rooms.find(item => item.assetId === room.assetId)?.includedInOperatingStatistics).toBe(false);
    expect(await owner.selectFrom("inventory_units").selectAll().orderBy("id").execute()).toEqual(inventory);
    expect(await owner.selectFrom("pricing_policy_versions").selectAll().orderBy("id").execute()).toEqual(policies);
    expect(await databaseReady(db, { staffProfileManifestName: "demo" })).toBe(true);
  });

  it("inherits exclusion through rename, replacement versions and their child beds", async () => {
    const { loadOperatingStatisticsScope } = await import("../../packages/db/src/operating-statistics.ts");
    const old = (await readRoomCatalog(db, demo.propertyId)).rooms.find(room => room.code === "A01")!;
    await change({ action: "RENAME_ROOM", roomId: old.unitId, code: "A统计" });
    await change({ action: "SAVE_ROOM", roomId: old.unitId, code: "A统计", buildingCode: old.buildingCode,
      typeCode: "shared_bath_double", bedCount: 2, capacity: 2 });
    const latest = (await readRoomCatalog(db, demo.propertyId)).rooms.find(room => room.assetId === old.assetId)!;
    expect(latest.unitId).not.toBe(old.unitId);
    expect(latest.includedInOperatingStatistics).toBe(false);
    const scope = await loadOperatingStatisticsScope(db, demo.propertyId);
    expect(scope.classifyUnit(old.unitId)).toBe(false);
    expect(scope.classifyUnit(latest.unitId)).toBe(false);
    expect(latest.beds).toHaveLength(2);
    expect(latest.beds.every(bed => !scope.includesUnit(bed.id))).toBe(true);
    await change({ action: "SET_OPERATING_STATISTICS", assetIds: [old.assetId], included: true });
    const enabled = await loadOperatingStatisticsScope(db, demo.propertyId);
    expect([old.unitId, latest.unitId, ...latest.beds.map(bed => bed.id)].every(enabled.includesUnit)).toBe(true);
  });

  it("accepts one room only, rejects batch/duplicate/foreign assets, and invalidates stale previews", async () => {
    const catalog = await readRoomCatalog(db, demo.propertyId);
    const assets = catalog.rooms.filter(room => room.buildingCode === "A").map(room => room.assetId);
    expect(assets.length).toBeGreaterThan(1);
    const stale = await preview({ action: "SET_OPERATING_STATISTICS", assetIds: [assets[0]!], included: false });
    await change({ action: "SET_OPERATING_STATISTICS", assetIds: [assets[0]!], included: false });
    const receipt = await confirmCommandPreview(db, admin, stale.preview.previewId, { propertyId: demo.propertyId,
      commandType: "MANAGE_ROOM_CATALOG", expectedEffectHash: stale.preview.effectHash, confirmation: true,
      reason: { code: "ROOM_CATALOG_CHANGE", note: "旧核对不能覆盖单房新设置" } }, metadata());
    expect(receipt.businessCommitted).toBe(false);
    expect((await readRoomCatalog(db, demo.propertyId)).rooms.find(room => room.assetId === assets[0])!.includedInOperatingStatistics).toBe(false);
    for (const assetIds of [assets, [assets[0]!, assets[0]!], ["foreign"], []]) {
      await expect(preview({ action: "SET_OPERATING_STATISTICS", assetIds, included: true })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    await change({ action: "SET_OPERATING_STATISTICS", assetIds: [assets[0]!], included: true });
  });

  it("enforces the same narrow mutation at the SQL boundary even with a forged matching preview", async () => {
    const room = (await readRoomCatalog(db, demo.propertyId)).rooms[0]!;
    const draft = await preview({ action: "SET_OPERATING_STATISTICS", assetIds: [room.assetId], included: false });
    const mutations: Array<(effect: RoomCatalogEffect) => void> = [
      effect => { effect.operatingStatisticsChange!.assetIds = ["foreign"]; },
      effect => { effect.operatingStatisticsChange!.assetIds = [room.assetId, room.assetId]; },
      effect => { effect.after.types[0]!.name = "hidden type edit"; },
      effect => { effect.retireUnitIds = [room.unitId]; },
      effect => { effect.action = "SET_BUILDING_ORDER"; },
      effect => { (effect.operatingStatisticsChange as unknown as Record<string, unknown>).included = "false"; },
      () => { /* A valid write without a matching receipt/audit must roll back the settings too. */ }
    ];
    for (const mutate of mutations) {
      const effect = structuredClone(draft.preview.effect) as unknown as RoomCatalogEffect;
      mutate(effect);
      await expect(owner.transaction().execute(async trx => {
        const source = await trx.selectFrom("command_previews").selectAll().where("id", "=", draft.preview.previewId).executeTakeFirstOrThrow();
        await trx.insertInto("command_previews").values({ ...source, id: `forged_statistics_${++sequence}`, effect: effect as unknown as Record<string, unknown> }).execute();
        await sql`set local role qintopia_runtime`.execute(trx);
        const id = `bad_statistics_${++sequence}`;
        await trx.insertInto("command_executions").values({ id, subject_id: admin.subjectId, credential_id: admin.credentialId,
          property_id: demo.propertyId, command_type: "MANAGE_ROOM_CATALOG", idempotency_key: id,
          request_hash: sha256(id), correlation_id: id, state: "EXECUTING", completed_at: null }).execute();
        await sql`select qintopia_apply_room_catalog(${id}, ${JSON.stringify(effect)}::jsonb, 'statistics boundary probe')`.execute(trx);
      })).rejects.toMatchObject({ code: "23514" });
    }
    expect((await readRoomCatalog(db, demo.propertyId)).rooms.find(item => item.assetId === room.assetId)?.includedInOperatingStatistics).toBe(true);
    await expect(sql`update room_operating_statistics set included=false`.execute(db)).rejects.toMatchObject({ code: "42501" });
    await owner.transaction().execute(async trx => {
      await sql`grant update on room_operating_statistics to qintopia_runtime`.execute(trx);
      expect(await databaseReady(trx as unknown as Kysely<Database>, { staffProfileManifestName: "demo" })).toBe(false);
      await sql`revoke update on room_operating_statistics from qintopia_runtime`.execute(trx);
    });
    expect(await databaseReady(db, { staffProfileManifestName: "demo" })).toBe(true);
  });

  it("filters current/future lodging while preserving orders, claims, collections, debts and operating sales", async () => {
    const { getDashboard, getDashboardDetails } = await import("../../packages/db/src/dashboard.ts");
    async function business(commandType: CommandType, input: Record<string, unknown>) {
      const draft = await createCommandPreview(db, admin, { commandType, input: { propertyId: demo.propertyId, ...input } }, metadata());
      const result = await confirmCommandPreview(db, admin, draft.preview.previewId, { propertyId: demo.propertyId,
        commandType, expectedEffectHash: draft.preview.effectHash, confirmation: true,
        reason: { code: commandType === "CREATE_ORDER" ? "CREATE_STANDARD_ORDER" : "ACCEPTANCE", note: commandType === "CREATE_ORDER" ? "" : "统计不改变财务" } }, metadata());
      expect(result.businessCommitted, JSON.stringify(result.error)).toBe(true);
      return result;
    }
    const today = await propertyLocalToday(db, demo.propertyId);
    const room = (await readRoomCatalog(db, demo.propertyId)).rooms.find(item => item.code === "A02")!;
    const quote = await createQuoteForTesting(db, { propertyId: demo.propertyId, inventoryUnitId: room.unitId,
      arrivalDate: today, departureDate: addDays(today, 2), pricingPolicyVersionId: (await resolveCatalogPolicyId(db, demo.propertyId, today))! });
    const created = await business("CREATE_ORDER", { quoteId: quote.quoteId, primaryGuest: { fullName: "统计财务验收", nickname: "统计财务验收" }, bookingChannelCode: "WECOM" });
    const orderId = String(created.result!.orderId);
    await business("RECORD_COLLECTION", { orderId, amountMinor: 100, method: "BANK_TRANSFER", transactionReference: "STATISTICS-FINANCE", note: "真实合成收款" });
    await business("CHECK_IN", { orderId });
    const before = await getDashboard(db, demo.propertyId, {});
    const facts = await owner.selectFrom("collection_facts").selectAll().orderBy("fact_id").execute();
    const claims = await owner.selectFrom("inventory_claims").selectAll().orderBy("id").execute();
    const view = await getOrderView(db, orderId);
    const financialMetrics = ["TODAY_ORDERS", "TODAY_COLLECTIONS", "DEBT", "RETAINED", "MONEY"] as const;
    const detailsBefore = await Promise.all(financialMetrics.map(metric => getDashboardDetails(db, demo.propertyId, { metric })));
    expect(before.current.paidGuests).toBe(1);
    expect(before.current.todayOrders).toBe(1);
    expect(before.current.todayCollections[0]?.amountMinor).toBe("100");
    await change({ action: "SET_OPERATING_STATISTICS", assetIds: [room.assetId], included: false });
    const after = await getDashboard(db, demo.propertyId, {});
    expect(after.current.paidGuests).toBe(0);
    expect(after.community.current.total).toBe(0);
    expect(after.future[0]!.capacity).toBe(before.future[0]!.capacity - 1);
    expect(after.future[0]!.paid).toBe(before.future[0]!.paid - 1);
    expect(after.current.todayOrders).toBe(before.current.todayOrders);
    expect(after.current.todayCollections).toEqual(before.current.todayCollections);
    expect(after.current.todaySales).toEqual(before.current.todaySales);
    expect(after.current.debts).toEqual(before.current.debts);
    expect(after.current.retained).toEqual(before.current.retained);
    expect(after.sales).toEqual(before.sales);
    expect(after.money).toEqual(before.money);
    for (const [index, metric] of financialMetrics.entries()) {
      expect((await getDashboardDetails(db, demo.propertyId, { metric })).items).toEqual(detailsBefore[index]!.items);
    }
    expect(await owner.selectFrom("collection_facts").selectAll().orderBy("fact_id").execute()).toEqual(facts);
    expect(await owner.selectFrom("inventory_claims").selectAll().orderBy("id").execute()).toEqual(claims);
    expect((await getOrderView(db, orderId)).order).toEqual(view.order);
    await change({ action: "SET_OPERATING_STATISTICS", assetIds: [room.assetId], included: true });
    expect((await getDashboard(db, demo.propertyId, {})).current.paidGuests).toBe(1);
  });

  it("seeds only existing F assets in prop_qintopia, never the demo/other property, and never overwrites an explicit choice", async () => {
    const { readFile } = await import("node:fs/promises");
    const { loadOperatingStatisticsScope } = await import("../../packages/db/src/operating-statistics.ts");
    const source = await owner.selectFrom("inventory_units").selectAll().where("kind", "=", "ROOM").where("code", "=", "A02").executeTakeFirstOrThrow();
    await owner.insertInto("inventory_units").values({ ...source, id: "demo_f", code: "F-demo", building_code: "F" }).execute();
    for (const propertyId of ["prop_qintopia", "prop_other"]) {
      await owner.insertInto("properties").values({ id: propertyId, code: propertyId, name: "合成统计物业", timezone: "Asia/Shanghai", currency: "CNY" }).execute();
      await owner.insertInto("inventory_units").values({ ...source, id: `${propertyId}_f`, property_id: propertyId, building_code: "F" }).execute();
    }
    const migration = await readFile("packages/db/src/migrations/075_room_operating_statistics.sql", "utf8");
    const seed = migration.slice(migration.indexOf("WITH initialized AS"), migration.indexOf("DO $migration$"));
    await sql.raw(seed).execute(owner);
    const revision = await owner.selectFrom("room_status_revisions").select("revision").where("property_id", "=", "prop_qintopia").executeTakeFirstOrThrow();
    expect(String(revision.revision)).toBe("1");
    expect((await loadOperatingStatisticsScope(db, "prop_qintopia")).classifyUnit("prop_qintopia_f")).toBe(false);
    expect((await loadOperatingStatisticsScope(db, "prop_other")).classifyUnit("prop_other_f")).toBe(true);
    expect((await loadOperatingStatisticsScope(db, demo.propertyId)).classifyUnit("demo_f")).toBe(true);
    await owner.updateTable("room_operating_statistics").set({ included: true }).where("property_id", "=", "prop_qintopia").execute();
    await sql.raw(seed).execute(owner);
    expect((await loadOperatingStatisticsScope(db, "prop_qintopia")).classifyUnit("prop_qintopia_f")).toBe(true);
    expect(await owner.selectFrom("room_status_revisions").select("revision").where("property_id", "=", "prop_qintopia").executeTakeFirstOrThrow()).toEqual(revision);
    await owner.insertInto("inventory_units").values({ ...source, id: "formal_new_f", property_id: "prop_qintopia", code: "F-new", building_code: "F" }).execute();
    expect((await loadOperatingStatisticsScope(db, "prop_qintopia")).classifyUnit("formal_new_f")).toBe(true);
  });
});
