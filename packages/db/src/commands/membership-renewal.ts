import { DomainError } from "@qintopia/contracts";
import { sql } from "kysely";
import type { DbExecutor } from "../inventory.ts";

// Activation already holds the member entitlement lock on confirmation.
export async function exhaustedMembership(db: DbExecutor, propertyId: string, memberId: string) {
  const [orders, contracts, lots] = await Promise.all([
    db.selectFrom("membership_orders").select(["id", "version", "contract_id", "entitlement_lot_id"])
      .where("member_id", "=", memberId).where("property_id", "=", propertyId).where("status", "=", "ACTIVE").execute(),
    db.selectFrom("member_contracts").select(["id", "version", "membership_order_id"])
      .where("member_id", "=", memberId).where("property_id", "=", propertyId).where("status", "=", "ACTIVE").execute(),
    db.selectFrom("entitlement_lots as l").innerJoin("member_contracts as c", "c.id", "l.contract_id")
      .select(["l.id", "l.version", "l.contract_id",
        sql<boolean>`l.total_units + coalesce((select sum(quantity_delta) from entitlement_ledger where lot_id=l.id),0) = 0`.as("empty"),
        sql<boolean>`exists(select 1 from coverage_items where lot_id=l.id and status='HELD')`.as("held")])
      .where("c.member_id", "=", memberId).where("c.property_id", "=", propertyId).where("l.status", "=", "ACTIVE").execute()
  ]);
  if (!orders.length && !contracts.length && !lots.length) return null;
  const [order] = orders, [contract] = contracts, [lot] = lots;
  if (!order || !contract || !lot || orders.length !== 1 || contracts.length !== 1 || lots.length !== 1 || order.contract_id !== contract.id
    || contract.membership_order_id !== order.id || order.entitlement_lot_id !== lot.id || lot.contract_id !== contract.id) {
    throw new DomainError("ENTITLEMENT_CONFLICT", "原会员订单、合同与权益记录不一致，请联系管理员核对", 409);
  }
  if (lot.held) throw new DomainError("ENTITLEMENT_CONFLICT", "原会员仍有预订冻结的权益，请先核对相关住宿订单", 409);
  const inHouse = await db.selectFrom("orders as o").select("o.id")
    .where("o.property_id", "=", propertyId).where("o.status", "=", "CHECKED_IN")
    .where(eb => eb.or([eb("o.member_contract_id", "=", contract.id),
      eb.exists(eb.selectFrom("coverage_items as x").select("x.id").whereRef("x.order_id", "=", "o.id")
        .where("x.lot_id", "=", lot.id).where("x.status", "=", "CONSUMED"))]))
    .executeTakeFirst();
  if (inHouse) throw new DomainError("ENTITLEMENT_CONFLICT", "原卡还有在住订单，请先办理退房，再核对剩余权益并生效新订单", 409);
  if (!lot.empty) throw new DomainError("ENTITLEMENT_CONFLICT", "原会员权益尚未用完，暂不能生效新订单", 409);
  return { orderId: order.id, contractId: contract.id, lotId: lot.id,
    orderVersion: order.version, contractVersion: contract.version, lotVersion: lot.version };
}
