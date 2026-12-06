-- The maintenance login has one application capability. Only the deployment
-- administrator can provision its authentication or change these routines.
DO $$
BEGIN
 IF EXISTS (SELECT FROM pg_roles WHERE rolname='qintopia_reconciliation_service' AND
   (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
   RAISE EXCEPTION 'dedicated service role name already in use';
 END IF;
 IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='qintopia_reconciliation_service') THEN
   CREATE ROLE qintopia_reconciliation_service NOLOGIN NOINHERIT NOSUPERUSER
     NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
 END IF;
 EXECUTE format('GRANT CONNECT ON DATABASE %I TO qintopia_reconciliation_service',current_database());
END $$;

CREATE TABLE allocation_reconciliation_previews (
 token_hash text PRIMARY KEY, session_id text NOT NULL, subject_id text NOT NULL,
 property_id text NOT NULL, order_id text NOT NULL, bill_id text NOT NULL,
 baseline text NOT NULL, expires_ms bigint NOT NULL, operation_id text NOT NULL,
 result jsonb
);
CREATE INDEX allocation_reconciliation_preview_expiry ON allocation_reconciliation_previews(expires_ms);
REVOKE ALL ON allocation_reconciliation_previews FROM PUBLIC,qintopia_runtime,qintopia_reconciliation_service;

-- Matches stableJson on the fixed application-owned ASCII keys of this snapshot.
CREATE FUNCTION qintopia_reconciliation_json(j jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 CASE jsonb_typeof(j)
 WHEN 'object' THEN RETURN (SELECT '{'||coalesce(string_agg(to_json(k)::text||':'||public.qintopia_reconciliation_json(v),',' ORDER BY k COLLATE "C"),'')||'}' FROM jsonb_each(j) e(k,v));
 WHEN 'array' THEN RETURN (SELECT '['||coalesce(string_agg(public.qintopia_reconciliation_json(v),',' ORDER BY i),'')||']' FROM jsonb_array_elements(j) WITH ORDINALITY e(v,i));
 ELSE RETURN j::text;
 END CASE;
END $$;
REVOKE ALL ON FUNCTION qintopia_reconciliation_json(jsonb) FROM PUBLIC;

-- Build one complete source graph. Incomplete history, unrelated allocations,
-- refunds, transferred funds and any previously released share fail closed.
CREATE FUNCTION qintopia_reconciliation_basis(prop text, ord text, bill text, actor text) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
 header record; shares jsonb; others jsonb; chain jsonb; marked boolean; independent boolean;
 total bigint; net bigint; n integer; business jsonb;
BEGIN
 SELECT o.version,r.current_contract_amount_minor AS contract,r.id AS revision,
   b.amount_minor AS amount,b.reference INTO STRICT header
 FROM orders o JOIN pricing_revisions r ON r.id=o.current_revision_id AND r.order_id=o.id
 JOIN external_payment_bills b ON b.property_id=o.property_id
 JOIN external_payment_sources s ON s.id=b.source_id AND s.enabled AND b.occurred_at>=s.matching_since
 JOIN external_payment_accounts acct ON acct.source_id=s.id AND acct.property_id=o.property_id AND acct.merchant_id=b.merchant_id
 WHERE o.id=ord AND o.property_id=prop AND r.currency='CNY' AND b.id=bill AND b.kind='COLLECTION'
   AND b.state='SUCCESS' AND NOT b.needs_review AND b.amount_minor>0 AND r.current_contract_amount_minor>0
   AND o.status IN ('RESERVED','CHECKED_IN','CHECKED_OUT')
   AND coalesce(o.booking_channel_code,'') NOT IN ('YOUMUDAO','CTRIP','MEITUAN')
   AND NOT EXISTS(SELECT FROM amendments x WHERE x.order_id=ord AND (x.amendment_type='CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP'
     OR (x.amendment_type='CREATE_ORDER' AND (x.reason_code='TEMPORARY_OTHER_ROOM' OR x.payload ? 'temporaryOtherRoomArrangement'))))
   AND NOT EXISTS(SELECT FROM external_payment_bills d WHERE d.property_id=prop AND d.reference=b.reference AND d.kind=b.kind AND d.id<>bill)
   AND NOT EXISTS(SELECT FROM external_payment_bills d WHERE d.property_id=prop AND d.source_id=b.source_id AND d.merchant_id=b.merchant_id
     AND d.kind='REFUND' AND (d.transaction_id=b.reference OR d.original_trade_no=b.original_trade_no))
   AND NOT EXISTS(SELECT FROM retained_funds WHERE bill_id=bill OR source_order_id=ord)
   AND NOT EXISTS(SELECT FROM external_payment_matches WHERE bill_id=bill)
   AND NOT EXISTS(SELECT FROM membership_payment_facts WHERE transaction_reference=b.reference OR source_collection_fact_id IN (SELECT collection_fact_id FROM external_payment_allocations WHERE bill_id=bill))
   AND NOT EXISTS(SELECT FROM stay_collection_membership_transfers WHERE source_collection_fact_id IN (SELECT collection_fact_id FROM external_payment_allocations WHERE bill_id=bill))
   AND NOT EXISTS(SELECT FROM collection_facts WHERE references_fact_id IN (SELECT collection_fact_id FROM external_payment_allocations WHERE bill_id=bill))
   AND NOT EXISTS(SELECT FROM collection_facts f JOIN orders fo ON fo.id=f.order_id WHERE fo.property_id=prop
     AND (f.transaction_reference=b.reference OR f.external_payment_bill_id=bill) AND
       (fo.id<>ord OR NOT EXISTS(SELECT FROM external_payment_allocations a WHERE a.bill_id=bill AND a.collection_fact_id=f.fact_id)));

 SELECT count(*), sum(a.amount_minor),
   jsonb_agg(jsonb_build_object('fact',f.fact_id,'allocation',a.id,'reversal',r.fact_id,'reversalCommand',r.command_id,'amount',a.amount_minor) ORDER BY a.id),
   jsonb_agg(jsonb_build_array(to_jsonb(f),to_jsonb(r),c.id,c.subject_id,c.credential_id,rc.id,rc.subject_id,rc.credential_id,
      cr.id,rr.id,ca.entries,ra.entries) ORDER BY a.id),
   bool_and(coalesce(cr.result->>'allocationCorrectionPolicy'='PROPERTY_ADMIN_V1',false)
        AND coalesce(rr.result->>'allocationCorrectionPolicy'='PROPERTY_ADMIN_V1',false)),
   bool_and(actor<>c.subject_id AND actor<>rc.subject_id)
 INTO n,total,shares,chain,marked,independent
 FROM external_payment_allocations a
 JOIN collection_facts f ON f.fact_id=a.collection_fact_id AND f.order_id=ord AND f.fact_type='COLLECTION' AND f.currency='CNY'
   AND f.net_effect_minor=f.amount_minor AND f.amount_minor=a.amount_minor AND f.method='WECOM' AND f.transaction_reference=header.reference
 JOIN collection_facts r ON r.reverses_fact_id=f.fact_id AND r.order_id=ord AND r.fact_type='REVERSAL' AND r.currency='CNY'
   AND r.amount_minor=f.amount_minor AND r.net_effect_minor=-f.amount_minor
 JOIN command_executions c ON c.id=f.command_id AND c.property_id=prop AND c.state='APPLIED'
 JOIN command_executions rc ON rc.id=r.command_id AND rc.property_id=prop AND rc.state='APPLIED'
 JOIN command_receipts cr ON cr.command_id=c.id AND cr.business_committed AND cr.execution_status='EXECUTED' AND cr.fact_refs ? f.fact_id
 JOIN command_receipts rr ON rr.command_id=rc.id AND rr.business_committed AND rr.execution_status='EXECUTED' AND rr.fact_refs ? r.fact_id
 CROSS JOIN LATERAL (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) entries FROM audit_entries e
   WHERE e.command_id=c.id AND e.subject_id=c.subject_id AND e.credential_id=c.credential_id AND e.decision='ALLOWED') ca
 CROSS JOIN LATERAL (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) entries FROM audit_entries e
   WHERE e.command_id=rc.id AND e.subject_id=rc.subject_id AND e.credential_id=rc.credential_id AND e.decision='ALLOWED') ra
 WHERE a.bill_id=bill AND ca.entries IS NOT NULL AND ra.entries IS NOT NULL
   AND NOT EXISTS(SELECT FROM external_payment_allocation_releases x WHERE x.allocation_id=a.id);
 IF n=0 OR total<>header.amount OR n<>(SELECT count(*) FROM external_payment_allocations WHERE bill_id=bill) THEN
   RAISE EXCEPTION 'invalid allocation lineage';
 END IF;
 SELECT coalesce(jsonb_agg(jsonb_build_object('id',f.fact_id,'type',f.fact_type,'amount',f.amount_minor,
   'net',f.net_effect_minor,'currency',f.currency) ORDER BY f.fact_id),'[]'),coalesce(sum(f.net_effect_minor),0)
 INTO others,net FROM collection_facts f WHERE f.order_id=ord AND NOT EXISTS(
   SELECT FROM jsonb_array_elements(shares) s WHERE f.fact_id IN (s->>'fact',s->>'reversal'));
 IF net+header.amount<>header.contract THEN RAISE EXCEPTION 'order balance changed'; END IF;
 business:=jsonb_build_object('property',prop,'order',ord,'bill',bill,'version',header.version,'contractMinor',header.contract,
   'reference',header.reference,'billMinor',header.amount,'shares',shares,'otherFacts',others);
 RETURN jsonb_build_object('business',business,'revision',header.revision,'marked',marked,'independent',independent,
   'history',encode(sha256(convert_to(jsonb_build_array(chain,(SELECT jsonb_agg(to_jsonb(f) ORDER BY f.fact_id)
     FROM collection_facts f WHERE f.order_id=ord))::text,'UTF8')),'hex'));
END $$;
REVOKE ALL ON FUNCTION qintopia_reconciliation_basis(text,text,text,text) FROM PUBLIC;

-- Only this function is callable by the dedicated login. The caller supplies
-- a target and a real PMS session. Monetary facts and the approval path are
-- derived again after acquiring the same property lock as ordinary payments.
CREATE FUNCTION qintopia_reconcile_original_bill(
 prop text, ord text, bill text, actor text, sid text, session_proof text,
 action_mode text, ticket jsonb, recovery text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp SET timezone='UTC' AS $$
DECLARE
 profile_name text; basis jsonb; business jsonb; scope_key text; review_row record; approval jsonb;
 baseline_hash text; token text; expiry bigint; saved allocation_reconciliation_previews%ROWTYPE;
 amount integer; contract integer; receipt jsonb; operation text; fid text; allocation text; links jsonb;
 ledger_constraints text;
 note constant text := '原企微分配已全额冲销但仍占用，将原流水重新核销至同一订单';
BEGIN
 IF session_user<>'qintopia_reconciliation_service' OR NOT EXISTS(
   SELECT FROM pg_roles p JOIN pg_database d ON d.datname=current_database() WHERE p.rolname=session_user
   AND NOT(p.rolsuper OR p.rolcreaterole OR p.rolcreatedb OR p.rolreplication OR p.rolbypassrls)
   AND NOT pg_has_role(p.oid,d.datdba,'MEMBER') AND NOT EXISTS(SELECT FROM pg_auth_members m WHERE m.member=p.oid)
 ) THEN RAISE EXCEPTION 'invalid service identity' USING ERRCODE='42501'; END IF;
 IF current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION 'unsupported isolation level'; END IF;
 IF action_mode IS NULL OR action_mode NOT IN ('preview','execute') OR recovery IS NULL OR length(recovery) NOT BETWEEN 1 AND 8192 THEN
   RAISE EXCEPTION 'invalid action';
 END IF;
 SELECT a.profile INTO profile_name FROM web_sessions w JOIN subjects u ON u.id=w.subject_id AND u.status='ACTIVE'
 JOIN subject_property_grants g ON g.subject_id=u.id AND g.property_id=prop AND g.access_level='WRITE'
 JOIN staff_profile_assignments a ON a.subject_id=u.id AND a.property_id=prop AND a.profile IN ('ADMIN','STAFF')
 JOIN subject_command_grants c ON c.subject_id=u.id AND c.property_id=prop AND c.command_type='RECORD_COLLECTION'
 WHERE w.id=sid AND u.id=actor AND w.revoked_at IS NULL AND w.expires_at>clock_timestamp()
   AND session_proof=encode(sha256(convert_to(qintopia_reconciliation_json(jsonb_build_array(
     prop,ord,bill,actor,sid,action_mode,ticket->>'mac'))||w.secret_hash,'UTF8')),'hex') FOR SHARE OF u,w,g,a,c;
 IF NOT FOUND THEN RAISE EXCEPTION 'invalid PMS session or property grant' USING ERRCODE='42501'; END IF;
 PERFORM pg_advisory_xact_lock_shared(hashtextextended('qintopia:migrate',0));
 scope_key:='allocation-review-'||encode(sha256(convert_to(qintopia_reconciliation_json(jsonb_build_array(prop,ord,bill)),'UTF8')),'hex');
 PERFORM pg_advisory_xact_lock(hashtextextended(scope_key,0));
 PERFORM pg_advisory_xact_lock(hashtextextended('payment-allocation:'||prop,0));
 IF action_mode='execute' THEN
   SELECT * INTO saved FROM allocation_reconciliation_previews t WHERE
     t.token_hash=encode(sha256(convert_to(ticket->>'mac','UTF8')),'hex') AND t.subject_id=actor AND t.session_id=sid
     AND t.property_id=prop AND t.order_id=ord AND t.bill_id=bill AND t.baseline=ticket->>'baseline'
     AND t.expires_ms=(ticket->>'expires')::bigint FOR UPDATE;
   IF NOT FOUND OR saved.expires_ms<=extract(epoch FROM clock_timestamp())*1000 THEN RAISE EXCEPTION 'invalid or expired preview'; END IF;
   IF saved.result IS NOT NULL THEN RETURN saved.result; END IF;
 END IF;
 PERFORM o.id FROM orders o WHERE o.property_id=prop AND o.id=ord FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'invalid order'; END IF;
 IF action_mode='execute' THEN LOCK TABLE external_payment_bills IN SHARE MODE; END IF;
 PERFORM b.id FROM external_payment_bills b JOIN external_payment_sources s ON s.id=b.source_id
   JOIN external_payment_accounts a ON a.source_id=s.id AND a.merchant_id=b.merchant_id AND a.property_id=prop
   WHERE b.id=bill AND b.property_id=prop FOR SHARE OF b,s,a;
 basis:=qintopia_reconciliation_basis(prop,ord,bill,actor);
 business:=basis->'business';
 amount:=(business->>'billMinor')::integer;
 contract:=(business->>'contractMinor')::integer;
 IF (basis->>'marked')::boolean AND profile_name='ADMIN' THEN
   approval:=jsonb_build_object('approval','PROPERTY_ADMIN_V1');
 ELSE
   IF NOT (basis->>'independent')::boolean THEN RAISE EXCEPTION 'independent reviewer required' USING ERRCODE='42501'; END IF;
   SELECT e.id,e.subject_id,e.credential_id,e.metadata INTO review_row FROM audit_entries e
     WHERE e.action='REQUEST_ALLOCATION_RECONCILIATION' AND e.decision='ALLOWED' AND e.correlation_id=scope_key
     AND e.target_refs=jsonb_build_array(prop,ord,bill) ORDER BY e.created_at DESC,e.id DESC LIMIT 1;
   IF NOT FOUND OR review_row.subject_id=actor OR review_row.metadata->>'reviewer' IS DISTINCT FROM actor
     OR review_row.metadata->>'snapshot' IS DISTINCT FROM encode(sha256(convert_to(qintopia_reconciliation_json(business),'UTF8')),'hex') THEN
     RAISE EXCEPTION 'independent review changed' USING ERRCODE='42501';
   END IF;
   PERFORM FROM audit_entries e JOIN web_sessions w ON w.id=e.credential_id AND w.subject_id=e.subject_id
     AND w.created_at<=e.created_at AND w.expires_at>e.created_at AND (w.revoked_at IS NULL OR w.revoked_at>e.created_at)
     JOIN subjects s ON s.id=e.subject_id AND s.status='ACTIVE'
     JOIN staff_profile_assignments a ON a.subject_id=s.id AND a.property_id=prop AND a.profile='ADMIN'
     JOIN subject_property_grants g ON g.subject_id=s.id AND g.property_id=prop AND g.access_level='WRITE'
     JOIN subject_command_grants c ON c.subject_id=s.id AND c.property_id=prop AND c.command_type='RECORD_COLLECTION'
     WHERE e.id=review_row.id FOR SHARE OF s,a,g,c,w;
   IF NOT FOUND THEN RAISE EXCEPTION 'initiator grant revoked' USING ERRCODE='42501'; END IF;
   approval:=jsonb_build_object('review',jsonb_build_object('id',review_row.id,'initiator',review_row.subject_id,'session',review_row.credential_id));
 END IF;
 baseline_hash:=encode(sha256(convert_to(jsonb_build_array(basis,approval,recovery)::text,'UTF8')),'hex');
 operation:='pms-'||encode(sha256(convert_to(qintopia_reconciliation_json(jsonb_build_array(prop,ord,bill,business->'shares')),'UTF8')),'hex');
 receipt:=jsonb_build_object('operation',operation,'amountMinor',amount,'reason',note,'shares',jsonb_array_length(business->'shares'));
 IF action_mode='preview' THEN
   DELETE FROM allocation_reconciliation_previews WHERE expires_ms<extract(epoch FROM clock_timestamp())*1000;
   IF (SELECT count(*) FROM allocation_reconciliation_previews WHERE result IS NULL)>=1024 THEN
     RAISE EXCEPTION 'too many active previews';
   END IF;
   token:=replace(gen_random_uuid()::text,'-','')||replace(gen_random_uuid()::text,'-','');
   expiry:=floor(extract(epoch FROM clock_timestamp())*1000)::bigint+300000;
   INSERT INTO allocation_reconciliation_previews(token_hash,session_id,subject_id,property_id,order_id,bill_id,baseline,expires_ms,operation_id)
     VALUES(encode(sha256(convert_to(token,'UTF8')),'hex'),sid,actor,prop,ord,bill,baseline_hash,expiry,operation);
   RETURN receipt||jsonb_build_object('status','ready','dueMinor',amount,'netMinor',contract-amount,
     'ticket',jsonb_build_object('baseline',baseline_hash,'mac',token,'expires',expiry));
 END IF;
 IF saved.baseline<>baseline_hash OR saved.operation_id<>operation OR saved.expires_ms<=extract(epoch FROM clock_timestamp())*1000
   OR NOT EXISTS(SELECT FROM web_sessions WHERE id=sid AND expires_at>clock_timestamp()) THEN RAISE EXCEPTION 'preview changed'; END IF;

 SELECT jsonb_agg(s||jsonb_build_object('release',operation||':release:'||i) ORDER BY i) INTO links
   FROM jsonb_array_elements(business->'shares') WITH ORDINALITY source(s,i);
 INSERT INTO external_payment_allocation_releases(id,allocation_id,reversal_fact_id,command_id)
   SELECT s->>'release',s->>'allocation',s->>'reversal',s->>'reversalCommand' FROM jsonb_array_elements(links) s;
 INSERT INTO command_executions(id,subject_id,credential_id,property_id,command_type,idempotency_key,request_hash,correlation_id,state)
   VALUES(operation,actor,sid,prop,'RECORD_COLLECTION',operation,baseline_hash,operation,'EXECUTING');
 fid:='fact_'||gen_random_uuid();
 allocation:='allocation_'||gen_random_uuid();
 INSERT INTO collection_facts(fact_id,order_id,fact_type,amount_minor,net_effect_minor,currency,method,note,command_id,
   pricing_revision_id,transaction_reference,external_payment_bill_id)
   VALUES(fid,ord,'COLLECTION',amount,amount,'CNY','WECOM',note,operation,basis->>'revision',business->>'reference',bill);
 INSERT INTO external_payment_allocations(id,bill_id,collection_fact_id,amount_minor,command_id,origin)
   VALUES(allocation,bill,fid,amount,operation,'CONFIRMED');
 UPDATE command_executions SET state='APPLIED',completed_at=clock_timestamp() WHERE id=operation;
 INSERT INTO command_receipts(id,command_id,execution_status,business_committed,result,resource_refs,fact_refs,committed_at)
   VALUES('receipt_'||gen_random_uuid(),operation,'EXECUTED',true,jsonb_build_object('orderId',ord,'factId',fid,'factType','COLLECTION',
   'netEffectMinor',amount,'transactionReference',business->>'reference'),jsonb_build_array(ord),jsonb_build_array(fid),clock_timestamp());
 INSERT INTO audit_entries(id,subject_id,credential_id,action,decision,command_id,correlation_id,reason,target_refs,metadata)
   VALUES('audit_'||gen_random_uuid(),actor,sid,'SINGLE_BILL_REPAIR','ALLOWED',operation,operation,
   jsonb_build_object('code','SINGLE_BILL_REPAIR','note',note),jsonb_build_array(ord,bill),approval||
   jsonb_build_object('login',session_user,'database',current_database(),'recoveryEvidence',recovery,'baseline',baseline_hash,
     'webSessionId',sid,'fact',fid,'allocation',allocation,'links',links,
     'before',jsonb_build_object('netMinor',contract-amount,'dueMinor',amount),'after',jsonb_build_object('netMinor',contract,'dueMinor',0)));
 IF (SELECT sum(net_effect_minor) FROM collection_facts WHERE order_id=ord) IS DISTINCT FROM contract::bigint
   OR (SELECT count(*) FROM external_payment_allocations a WHERE a.bill_id=bill AND NOT EXISTS(
     SELECT FROM external_payment_allocation_releases r WHERE r.allocation_id=a.id))<>1
   OR (SELECT count(*) FROM payment_allocation_events WHERE property_id=prop AND bill_id=bill AND
     (source_key='external_payment_allocations:'||allocation||':ALLOCATED' OR source_key IN (
       SELECT 'external_payment_allocation_releases:'||(s->>'release')||':ALLOCATION_RELEASED' FROM jsonb_array_elements(links) s)))
     <>jsonb_array_length(links)+1 THEN RAISE EXCEPTION 'posting verification failed'; END IF;
 -- Fire deferred ledger validators inside the posting privilege boundary.
 SELECT string_agg(format('public.%I',name),',') INTO ledger_constraints FROM (
   SELECT DISTINCT c.conname AS name FROM pg_catalog.pg_constraint c
   WHERE c.connamespace='public'::regnamespace AND c.condeferrable AND c.conrelid IN
     ('public.external_payment_allocation_releases'::regclass,'public.command_executions'::regclass,
      'public.collection_facts'::regclass,'public.external_payment_allocations'::regclass,
      'public.command_receipts'::regclass,'public.audit_entries'::regclass,
      'public.payment_allocation_events'::regclass)
 ) ledger;
 IF ledger_constraints IS NULL THEN RAISE EXCEPTION 'missing ledger constraints'; END IF;
 EXECUTE 'SET CONSTRAINTS '||ledger_constraints||' IMMEDIATE';
 receipt:=receipt||jsonb_build_object('status','verified','fact',fid,'dueMinor',0,'netMinor',contract);
 UPDATE allocation_reconciliation_previews SET result=receipt WHERE token_hash=saved.token_hash;
 RETURN receipt;
END $$;
REVOKE ALL ON FUNCTION qintopia_reconcile_original_bill(text,text,text,text,text,text,text,jsonb,text) FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO qintopia_reconciliation_service;
GRANT EXECUTE ON FUNCTION qintopia_reconcile_original_bill(text,text,text,text,text,text,text,jsonb,text) TO qintopia_reconciliation_service;
