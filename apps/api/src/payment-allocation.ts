import { allocationCorrectionPolicy } from "../../../packages/db/src/maintenance/prospective-reconciliation.ts";
import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { sql, type Kysely } from 'kysely';
import { DomainError } from '@qintopia/contracts';
import type { Database } from '@qintopia/db';
import { listPaymentAllocations, type PaymentAllocationQuery } from '../../../packages/db/src/payment-allocation.ts';
import { listRetainedFunds, type RetainedFundsQuery } from '../../../packages/db/src/retained-funds.ts';
import { requirePrincipal, requirePropertyAccess } from './auth.ts';
import { ErrorResponse, Id, originalReleaseReceiptSchema, postedReleaseSchema } from './schemas.ts';
import { paymentRefundContextSchemas } from './payment-reconciliation.ts';
import { originalReleaseReceipts } from "./original-allocation-release-receipt.ts";
import { registerAllocationReleaseImpact } from "./allocation-release-impact.ts";
import { registerAllocationReviewRequests } from "./allocation-review-request.ts";
import { registerReconciliationAction } from "./reversed-allocation-action.ts";
import { registerReversedAllocationCase } from './reversed-allocation-case.ts';
import { staffSessionContext } from './account-management.ts';
import { registerLodgingPaymentMatch } from "./lodging-payment-match.ts";
const opt=(schema:ReturnType<typeof Type.String>)=>Type.Optional(schema);
const nullableId=Type.Union([Id,Type.Null()]);
const int=Type.Integer({minimum:0,maximum:2147483647});
const common={enabled:Type.Boolean(),hasMore:Type.Boolean(),nextBeforeId:nullableId};
const allocationItem=Type.Object({id:Id,kind:Type.Union([Type.Literal('COLLECTION'),Type.Literal('REFUND')]),reference:Type.String(),originalTransactionReference:Type.Union([Type.String(),Type.Null()]),
  amountMinor:Type.Union([int,Type.Null()]),occurredAt:Type.String(),nickname:Type.Union([Type.String(),Type.Null()]),
  status:Type.Union(['AVAILABLE','PARTIALLY_MATCHED','MATCHED','HISTORICAL','REVIEW','PENDING','UNVERIFIED'].map(x=>Type.Literal(x))),orderId:nullableId,membershipOrderId:nullableId,recommendationReasons:Type.Array(Type.String()),
  allocatedMinor:int,remainingMinor:int,allocations:Type.Array(Type.Object({id:Id,orderId:Id,factId:Id,amountMinor:int,released:Type.Boolean(),createdAt:Type.String()})),...paymentRefundContextSchemas});
const retainedItem=Type.Object({id:Id,propertyId:Id,sourceOrderId:Id,sourceFactId:Id,billId:Id,ownerName:Type.String(),ownerContact:Type.String(),confirmationNote:Type.String(),
  amountMinor:int,usedMinor:int,refundedMinor:int,releasedMinor:int,remainingMinor:int,createdAt:Type.String()});
export function registerPaymentAllocation(app:FastifyInstance,db:Kysely<Database>,socketPath?:string){
  registerLodgingPaymentMatch(app,db,socketPath);
  registerAllocationReleaseImpact(app,db,socketPath);
  registerAllocationReviewRequests(app,db);
  registerReversedAllocationCase(app, db);
  registerReconciliationAction(app, db, socketPath);
  app.get('/api/v2/orders/:orderId/unreleased-reversals', {
    schema: {
      tags: ['queries'],
      params: Type.Object({ orderId: Id }, { additionalProperties: false }),
      querystring: Type.Object({ propertyId: Id }, { additionalProperties: false }),
      response: {
        200: Type.Object({ items: Type.Array(Type.Object({
          billId: Id, reference: Type.String(), amountMinor: int, allocationId: Id,
          originalFactId: Id, reversalFactId: Id
        })), originalReleaseReceipts: Type.Array(originalReleaseReceiptSchema), standaloneReleaseReceipts: Type.Array(postedReleaseSchema),
          receipts: Type.Array(Type.Object({operation:Id, fact:Id, reference:Type.String(), amountMinor:int, singleAdmin:Type.Boolean(), username:Type.String()})) }),
        401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse
      }
    }
  }, async (request, reply) => {
    const principal = await requirePrincipal(db, request);
    const { propertyId } = request.query as { propertyId: string };
    const { orderId } = request.params as { orderId: string };
    reply.header('Cache-Control', 'no-store');
    return db.transaction().setIsolationLevel('repeatable read').execute(async trx => {
      await sql`SET TRANSACTION READ ONLY`.execute(trx);
      const actor = await staffSessionContext(trx, principal, propertyId);
      const admin = actor.profile === "ADMIN";
      const assigned = admin ? [] : (await sql<{bill:string}>`SELECT bill FROM (SELECT DISTINCT ON(correlation_id) metadata->>'reviewer' AS reviewer,target_refs->>2 AS bill
        FROM audit_entries WHERE action='REQUEST_ALLOCATION_RECONCILIATION' AND decision='ALLOWED'
          AND target_refs->>0=${propertyId} AND target_refs->>1=${orderId} ORDER BY correlation_id,created_at DESC,id DESC) latest
        WHERE reviewer=${actor.id}`.execute(trx)).rows.map(row=>row.bill);
      if (!admin && (!assigned.length || !principal.propertyCommandGrants.get(propertyId)?.has("RECORD_COLLECTION"))) throw new DomainError("INSUFFICIENT_ACCESS","当前账号未受本单复核指派",403);
      const order = await trx.selectFrom('orders').select('id').where('id', '=', orderId)
        .where('property_id', '=', propertyId).executeTakeFirst();
      if (!order) throw new DomainError('NOT_FOUND', '当前物业未找到该订单', 404);
      const result = await sql<{
        billId: string; reference: string; amountMinor: number; allocationId: string; originalFactId: string; reversalFactId: string;
      }>`
        SELECT b.id AS "billId", b.reference, a.amount_minor AS "amountMinor", a.id AS "allocationId",
               f.fact_id AS "originalFactId", r.fact_id AS "reversalFactId"
        FROM collection_facts f
        JOIN external_payment_allocations a ON a.collection_fact_id=f.fact_id
        JOIN external_payment_bills b ON b.id=a.bill_id AND b.property_id=${propertyId}
        JOIN collection_facts r ON r.reverses_fact_id=f.fact_id AND r.order_id=f.order_id
        WHERE (${admin} OR b.id=ANY(${assigned}::text[])) AND f.order_id=${orderId} AND f.fact_type='COLLECTION' AND f.method='WECOM' AND f.currency='CNY'
          AND b.kind='COLLECTION' AND f.transaction_reference=b.reference
          AND r.fact_type='REVERSAL' AND r.net_effect_minor=-f.net_effect_minor
          AND r.amount_minor=f.amount_minor AND f.amount_minor=a.amount_minor
          AND NOT EXISTS (SELECT FROM external_payment_allocation_releases x WHERE x.allocation_id=a.id)
        ORDER BY b.id,a.id,r.fact_id
      `.execute(trx);
      const receipts = await sql<{operation:string; fact:string; reference:string; amountMinor:number; singleAdmin:boolean; username:string}>`
        SELECT c.id AS operation, f.fact_id AS fact, b.reference, a.amount_minor AS "amountMinor", u.username,
          EXISTS(SELECT FROM audit_entries e WHERE e.command_id=c.id AND e.subject_id=c.subject_id
            AND e.action='SINGLE_BILL_REPAIR' AND e.decision='ALLOWED' AND e.metadata->>'approval' IN (${allocationCorrectionPolicy},'PROPERTY_ADMIN_HISTORICAL_V1')) AS "singleAdmin"
        FROM collection_facts f JOIN external_payment_allocations a ON a.collection_fact_id=f.fact_id
        JOIN external_payment_bills b ON b.id=a.bill_id AND b.property_id=${propertyId}
        JOIN command_executions c ON c.id=f.command_id AND c.property_id=b.property_id AND c.state='APPLIED'
        JOIN command_receipts r ON r.command_id=c.id AND r.business_committed
        JOIN subjects u ON u.id=c.subject_id
        WHERE (${admin} OR b.id=ANY(${assigned}::text[])) AND f.order_id=${orderId} AND EXISTS(SELECT FROM audit_entries e WHERE e.command_id=c.id
          AND e.action='SINGLE_BILL_REPAIR' AND e.decision='ALLOWED' AND e.subject_id=c.subject_id)
        ORDER BY r.committed_at DESC`.execute(trx);
      const canReadReleases = admin && principal.propertyCommandGrants.get(propertyId)?.has("RECORD_COLLECTION");
      const originalReleases = canReadReleases ? await originalReleaseReceipts(trx, propertyId, orderId) : [];
      const postings = canReadReleases ? (await sql<{receipt: unknown}>`SELECT receipt FROM standalone_allocation_release_postings
        WHERE property_id=${propertyId} AND order_id=${orderId} ORDER BY receipt->>'committedAt' DESC,receipt_id`.execute(trx)).rows : [];
      return { items: result.rows, receipts: receipts.rows, originalReleaseReceipts: originalReleases,
        standaloneReleaseReceipts: postings.map(p => p.receipt) };
    });
  });
  app.get('/api/v2/external-payments',{schema:{tags:['queries'],querystring:Type.Object({propertyId:Id,kind:Type.Union([Type.Literal('COLLECTION'),Type.Literal('REFUND')]),
    recommended:Type.Optional(Type.Boolean()),amountMinor:Type.Optional(Type.Integer({minimum:1,maximum:2147483647})),query:opt(Type.String({maxLength:200})),
    status:Type.Optional(Type.Union(['AVAILABLE','PARTIALLY_MATCHED','ALL','MATCHED','HISTORICAL'].map(x=>Type.Literal(x)))),begin:opt(Type.String({format:'date-time'})),end:opt(Type.String({format:'date-time'})),
    beforeId:Type.Optional(Id),billId:Type.Optional(Id),originalCollectionFactId:Type.Optional(Id),originalCollectionBillId:Type.Optional(Id),limit:Type.Optional(Type.Integer({minimum:1,maximum:100}))},{additionalProperties:false}),
    response:{200:Type.Object({...common,lastSyncedAt:Type.Union([Type.String(),Type.Null()]),synchronizationError:Type.Boolean(),items:Type.Array(allocationItem)}),400:ErrorResponse,401:ErrorResponse,403:ErrorResponse,404:ErrorResponse,500:ErrorResponse}}},async(request,reply)=>{
      const q=request.query as Omit<PaymentAllocationQuery,'begin'|'end'>&{propertyId:string;begin?:string;end?:string};
      requirePropertyAccess(await requirePrincipal(db,request),q.propertyId,'READ');reply.header('Cache-Control','no-store');
      const {begin,end,...query}=q;
      return listPaymentAllocations(db,q.propertyId,{...query,...(begin?{begin:new Date(begin)}:{}),...(end?{end:new Date(end)}:{})});
    });
  app.get('/api/v2/retained-funds',{schema:{tags:['queries'],querystring:Type.Object({propertyId:Id,query:opt(Type.String({maxLength:200})),orderId:Type.Optional(Id),
    status:Type.Optional(Type.Union([Type.Literal('AVAILABLE'),Type.Literal('ALL')])),beforeId:Type.Optional(Id),retainedFundId:Type.Optional(Id),limit:Type.Optional(Type.Integer({minimum:1,maximum:100}))},{additionalProperties:false}),
    response:{200:Type.Object({...common,items:Type.Array(retainedItem)}),400:ErrorResponse,401:ErrorResponse,403:ErrorResponse,500:ErrorResponse}}},async(request,reply)=>{
      const q=request.query as RetainedFundsQuery&{propertyId:string};requirePropertyAccess(await requirePrincipal(db,request),q.propertyId,'READ');reply.header('Cache-Control','no-store');
      return listRetainedFunds(db,q.propertyId,q);
    });
}
