-- Apply the current property administrator's authority to the correction itself.
-- Existing receipts and grants remain intact. Keep the function owner and ACL.
CREATE OR REPLACE FUNCTION qintopia_reconcile_original_bill(
 prop text, ord text, bill text, actor text, sid text, session_proof text,
 action_mode text, ticket jsonb, recovery text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp SET timezone='UTC' AS $$
DECLARE
 profile_name text; basis jsonb; business jsonb; scope_key text; review_row record; approval jsonb;
 baseline_hash text; token text; expiry bigint; saved allocation_reconciliation_previews%ROWTYPE;
 amount integer; contract integer; receipt jsonb; operation text; fid text; allocation text; links jsonb;
 ledger_constraints text; nominated boolean := false;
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
 -- Honor an existing nomination, including a grant change from staff to admin
 -- between preview and confirmation. Keep its original approval and audit trail.
 IF profile_name<>'ADMIN' OR NOT (basis->>'marked')::boolean THEN
   SELECT e.id,e.subject_id,e.credential_id,e.metadata INTO review_row FROM audit_entries e
     WHERE e.action='REQUEST_ALLOCATION_RECONCILIATION' AND e.decision='ALLOWED' AND e.correlation_id=scope_key
     AND e.target_refs=jsonb_build_array(prop,ord,bill) ORDER BY e.created_at DESC,e.id DESC LIMIT 1;
   nominated:=FOUND AND review_row.subject_id<>actor AND (review_row.metadata->>'reviewer' IS NOT DISTINCT FROM actor)
     AND (basis->>'independent')::boolean;
 END IF;
 IF profile_name='ADMIN' AND NOT nominated THEN
   IF (basis->>'marked')::boolean THEN
     approval:=jsonb_build_object('approval','PROPERTY_ADMIN_V1');
   ELSE
     approval:=jsonb_build_object('approval','PROPERTY_ADMIN_HISTORICAL_V1',
       'participatedInOriginalOrReversal',NOT (basis->>'independent')::boolean);
   END IF;
 ELSE
   IF NOT (basis->>'independent')::boolean THEN RAISE EXCEPTION 'independent reviewer required' USING ERRCODE='42501'; END IF;
   IF NOT nominated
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
