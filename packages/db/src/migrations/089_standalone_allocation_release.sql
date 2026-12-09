-- PMS records one authenticated disposition at a time. Existing issuer
-- restrictions, where present, remain binding. Migration grants no share.
CREATE SCHEMA pms_release_permissions;
REVOKE ALL ON SCHEMA pms_release_permissions FROM PUBLIC, qintopia_runtime, qintopia_reconciliation_service;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA pms_release_permissions;

CREATE TABLE pms_release_permissions.issuers (
  property_id text NOT NULL REFERENCES public.properties(id),
  issuer_id text NOT NULL,
  verification_key bytea NOT NULL CHECK (octet_length(verification_key) >= 32),
  enabled boolean NOT NULL DEFAULT false,
  PRIMARY KEY (property_id, issuer_id)
);
CREATE TABLE pms_release_permissions.grants (
  property_id text NOT NULL,
  allocation_id text NOT NULL REFERENCES public.external_payment_allocations(id),
  issuer_id text NOT NULL,
  decision_id text NOT NULL CHECK (btrim(decision_id) <> ''),
  evidence_ref text NOT NULL CHECK (btrim(evidence_ref) <> ''),
  valid_from_ms bigint NOT NULL,
  valid_until_ms bigint NOT NULL CHECK (valid_until_ms > valid_from_ms),
  document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object'),
  signature bytea NOT NULL CHECK (octet_length(signature) = 32),
  revoked_at timestamptz,
  PRIMARY KEY (property_id, allocation_id),
  UNIQUE (property_id, issuer_id, decision_id),
  FOREIGN KEY (property_id, issuer_id) REFERENCES pms_release_permissions.issuers(property_id, issuer_id)
);
REVOKE ALL ON ALL TABLES IN SCHEMA pms_release_permissions FROM PUBLIC, qintopia_runtime, qintopia_reconciliation_service;

-- pgcrypto may already be installed in another schema on a managed database.
-- Bind to the extension member at installation without changing its location.
DO $install$
DECLARE crypto_schema name;
BEGIN
  SELECT n.nspname INTO STRICT crypto_schema FROM pg_catalog.pg_extension e
    JOIN pg_catalog.pg_namespace n ON n.oid=e.extnamespace
    JOIN pg_catalog.pg_proc p ON p.pronamespace=n.oid AND p.proname='hmac'
      AND p.proargtypes='17 17 25'::oidvector
    JOIN pg_catalog.pg_depend d ON d.objid=p.oid AND d.classid='pg_catalog.pg_proc'::regclass
      AND d.refclassid='pg_catalog.pg_extension'::regclass AND d.refobjid=e.oid AND d.deptype='e'
    WHERE e.extname='pgcrypto';
  EXECUTE format($ddl$
    CREATE FUNCTION pms_release_permissions.authentic(doc jsonb, signature bytea, verification_key bytea)
    RETURNS boolean LANGUAGE sql STRICT IMMUTABLE SET search_path=pg_catalog AS $body$
      SELECT sha256(%I.hmac(convert_to(public.qintopia_reconciliation_json(doc),'UTF8'),
                            verification_key,'sha256')) = sha256(signature)
    $body$
  $ddl$, crypto_schema);
END $install$;
REVOKE ALL ON FUNCTION pms_release_permissions.authentic(jsonb,bytea,bytea) FROM PUBLIC;

-- Each release has its own posting command and receipt. The original reversal
-- command remains a separately verifiable source reference.
CREATE TABLE public.standalone_allocation_release_postings (
  allocation_id text PRIMARY KEY REFERENCES public.external_payment_allocations(id),
  property_id text NOT NULL REFERENCES public.properties(id),
  order_id text NOT NULL REFERENCES public.orders(id),
  bill_id text NOT NULL REFERENCES public.external_payment_bills(id),
  reversal_fact_id text NOT NULL UNIQUE REFERENCES public.collection_facts(fact_id),
  reversal_command_id text NOT NULL REFERENCES public.command_executions(id),
  release_id text NOT NULL UNIQUE REFERENCES public.external_payment_allocation_releases(id),
  command_id text NOT NULL UNIQUE REFERENCES public.command_executions(id),
  receipt_id text NOT NULL UNIQUE REFERENCES public.command_receipts(id),
  event_id text NOT NULL UNIQUE REFERENCES public.payment_allocation_events(event_id),
  confirmed_impact jsonb NOT NULL,
  receipt jsonb NOT NULL,
  CHECK (command_id <> reversal_command_id)
);
CREATE INDEX standalone_release_original_order ON public.standalone_allocation_release_postings(property_id,order_id);
CREATE TRIGGER standalone_release_immutable BEFORE UPDATE OR DELETE ON public.standalone_allocation_release_postings
  FOR EACH ROW EXECUTE FUNCTION public.qintopia_allocation_immutable();
REVOKE ALL ON public.standalone_allocation_release_postings FROM PUBLIC, qintopia_runtime, qintopia_reconciliation_service;
GRANT SELECT ON public.standalone_allocation_release_postings TO qintopia_runtime;

-- Existing reversal and whole-bill validations remain in place. A difference
-- between the two command IDs is valid only for a protected, complete posting.
DO $graph$
DECLARE
  old_body text := pg_get_functiondef('public.qintopia_assert_allocation_graph()'::regprocedure);
  original constant text := 'OR f.command_id<>r.command_id';
  replacement constant text := 'OR (f.command_id<>r.command_id AND NOT EXISTS (
    SELECT FROM public.standalone_allocation_release_postings post
    WHERE post.allocation_id=a.id AND post.bill_id=a.bill_id AND post.release_id=r.id
      AND post.reversal_fact_id=f.fact_id AND post.reversal_command_id=f.command_id AND post.command_id=r.command_id))';
BEGIN
  IF (length(old_body)-length(replace(old_body,original,''))) <> length(original) THEN
    RAISE EXCEPTION 'unexpected allocation graph definition';
  END IF;
  EXECUTE replace(old_body,original,replacement);
END $graph$;

CREATE FUNCTION pms_release_permissions.allocation_basis(prop text, ord text, bill text, part text)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE selected record; held bigint; split boolean;
BEGIN
  SELECT b.reference,b.amount_minor AS total,b.source_id,b.merchant_id,b.original_trade_no,
         o.status,o.property_id,a.amount_minor AS amount, f.fact_id AS original,r.fact_id AS reversal,
         rev.id AS reversal_command,cr.id AS original_receipt,rr.id AS reversal_receipt
    INTO STRICT selected
    FROM external_payment_allocations a
    JOIN external_payment_bills b ON b.id=a.bill_id AND b.kind='COLLECTION'
      AND b.property_id=prop AND b.state='SUCCESS' AND NOT b.needs_review AND b.amount_minor>0
    JOIN external_payment_sources s ON s.id=b.source_id AND s.enabled AND b.occurred_at>=s.matching_since
    JOIN external_payment_accounts ac ON ac.source_id=s.id AND ac.merchant_id=b.merchant_id AND ac.property_id=prop
    JOIN collection_facts f ON f.fact_id=a.collection_fact_id AND f.order_id=ord AND f.fact_type='COLLECTION'
      AND f.currency='CNY' AND f.method='WECOM' AND f.amount_minor=a.amount_minor
      AND f.net_effect_minor=f.amount_minor AND f.transaction_reference=b.reference
    JOIN orders o ON o.id=f.order_id AND o.property_id=prop
    JOIN collection_facts r ON r.reverses_fact_id=f.fact_id AND r.order_id=ord AND r.fact_type='REVERSAL'
      AND r.currency=f.currency AND r.amount_minor=f.amount_minor AND r.net_effect_minor=-f.amount_minor
    JOIN command_executions reg ON reg.id=f.command_id AND reg.property_id=prop AND reg.state='APPLIED'
    JOIN command_executions rev ON rev.id=r.command_id AND rev.property_id=prop AND rev.state='APPLIED' AND rev.command_type='REVERSE_FACT'
    JOIN command_receipts cr ON cr.command_id=reg.id AND cr.business_committed AND cr.execution_status='EXECUTED'
      AND cr.committed_at IS NOT NULL AND cr.fact_refs ? f.fact_id AND cr.resource_refs ? ord
    JOIN command_receipts rr ON rr.command_id=rev.id AND rr.business_committed AND rr.execution_status='EXECUTED'
      AND rr.committed_at IS NOT NULL AND rr.fact_refs ? r.fact_id AND rr.resource_refs ? ord
    WHERE a.id=part AND a.bill_id=bill
      AND NOT EXISTS (SELECT FROM external_payment_allocation_releases l WHERE l.allocation_id=a.id)
      AND EXISTS (
        SELECT FROM audit_entries e JOIN command_previews p ON p.id=e.metadata->>'previewId'
          AND p.effect_hash=e.metadata->>'effectHash' AND p.status='USED' AND p.used_at IS NOT NULL
          AND p.property_id=prop AND p.subject_id=rev.subject_id AND p.command_type=rev.command_type
        WHERE e.command_id=rev.id AND e.subject_id=rev.subject_id AND e.credential_id=rev.credential_id
          AND e.action=rev.command_type AND e.decision='ALLOWED'
          AND p.normalized_input @> jsonb_build_object('orderId',ord,'reversesFactId',f.fact_id)
          AND p.effect @> jsonb_build_object('orderId',ord,'reversesFactId',f.fact_id,'amountMinor',r.amount_minor)
          AND coalesce(p.normalized_input->'releaseExternalPaymentAllocation','false'::jsonb)='false'::jsonb
          AND coalesce(p.effect->'releaseExternalPaymentAllocation','false'::jsonb)='false'::jsonb
          AND NOT (p.effect ? 'releaseAllocationId')
      );

  IF EXISTS (SELECT FROM external_payment_bills b WHERE b.property_id=prop AND b.kind='COLLECTION'
              AND b.reference=selected.reference AND b.id<>bill)
     OR EXISTS (SELECT FROM external_payment_bills b WHERE b.property_id=prop AND b.source_id=selected.source_id
              AND b.merchant_id=selected.merchant_id AND b.kind='REFUND'
              AND (b.transaction_id=selected.reference OR b.original_trade_no=selected.original_trade_no))
     OR EXISTS (SELECT FROM external_payment_matches m WHERE m.bill_id=bill AND m.membership_payment_fact_id IS NOT NULL)
     OR EXISTS (SELECT FROM retained_funds h WHERE h.bill_id=bill)
     OR EXISTS (SELECT FROM membership_payment_facts m WHERE m.transaction_reference=selected.reference
                   OR m.source_collection_fact_id IN (SELECT a.collection_fact_id FROM external_payment_allocations a WHERE a.bill_id=bill))
     OR EXISTS (SELECT FROM stay_collection_membership_transfers m JOIN external_payment_allocations a
                   ON a.collection_fact_id=m.source_collection_fact_id WHERE a.bill_id=bill)
     OR EXISTS (SELECT FROM collection_facts x JOIN external_payment_allocations a
                   ON x.references_fact_id=a.collection_fact_id WHERE a.bill_id=bill)
     OR EXISTS (SELECT FROM collection_facts x JOIN orders o ON o.id=x.order_id
                 WHERE o.property_id=prop AND x.fact_type='COLLECTION' AND x.method='WECOM'
                   AND x.transaction_reference=selected.reference AND NOT EXISTS
                   (SELECT FROM external_payment_allocations a WHERE a.collection_fact_id=x.fact_id AND a.bill_id=bill))
     OR EXISTS (SELECT FROM external_payment_allocations a JOIN collection_facts f ON f.fact_id=a.collection_fact_id
                 JOIN orders o ON o.id=f.order_id WHERE a.bill_id=bill AND
                   (o.property_id<>prop OR o.member_contract_id IS NOT NULL OR o.stay_type='FREE'
                    OR coalesce(o.booking_channel_code,'WECOM')<>'WECOM'
                    OR EXISTS (SELECT FROM amendments m WHERE m.order_id=o.id AND
                        (m.amendment_type='CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP'
                         OR (m.amendment_type='CREATE_ORDER' AND
                             (m.reason_code='TEMPORARY_OTHER_ROOM' OR m.payload ? 'temporaryOtherRoomArrangement'))))))
  THEN RAISE EXCEPTION 'ambiguous or occupied lodging funds' USING ERRCODE='23514'; END IF;

  SELECT coalesce(sum(a.amount_minor) FILTER (WHERE l.id IS NULL),0),count(DISTINCT f.order_id)>1
    INTO held,split FROM external_payment_allocations a JOIN collection_facts f ON f.fact_id=a.collection_fact_id
    LEFT JOIN external_payment_allocation_releases l ON l.allocation_id=a.id WHERE a.bill_id=bill;
  IF held>selected.total OR held<selected.amount THEN RAISE EXCEPTION 'invalid held balance'; END IF;
  RETURN jsonb_build_object('impact',jsonb_build_object(
    'reference',selected.reference,'allocationId',part,'originalFactId',selected.original,'reversalFactId',selected.reversal,
    'amountMinor',selected.amount,'currentRemainingMinor',selected.total-held,
    'projectedRemainingMinor',selected.total-held+selected.amount),
    'originalReceiptId',selected.original_receipt,'reversalReceiptId',selected.reversal_receipt,
    'reversalCommandId',selected.reversal_command,'orderStatus',selected.status,'splitAcrossOrders',split);
END $$;
REVOKE ALL ON FUNCTION pms_release_permissions.allocation_basis(text,text,text,text) FROM PUBLIC;

-- An immutable, receipt-linked decision. Neither application login has table
-- access. Only the web authorizer can record a decision, only the maintenance
-- login can consume one, and both reconstruct the property and payment scope.
CREATE TABLE pms_release_permissions.confirmations (
  id text PRIMARY KEY,
  allocation_id text NOT NULL REFERENCES public.external_payment_allocations(id),
  subject_id text NOT NULL REFERENCES public.subjects(id),
  session_id text NOT NULL REFERENCES public.web_sessions(id),
  document jsonb NOT NULL,
  confirmed_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > confirmed_at)
);
CREATE INDEX release_confirmation_session ON pms_release_permissions.confirmations(allocation_id,subject_id,session_id,expires_at);
CREATE TRIGGER release_confirmation_immutable BEFORE UPDATE OR DELETE ON pms_release_permissions.confirmations
  FOR EACH ROW EXECUTE FUNCTION public.qintopia_allocation_immutable();
REVOKE ALL ON pms_release_permissions.confirmations FROM PUBLIC,qintopia_runtime,qintopia_reconciliation_service;

CREATE FUNCTION pms_release_permissions.admin_session(prop text, actor text, sid text, intent jsonb, proof text)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE login text;
BEGIN
  SELECT u.username INTO login FROM subjects u
    JOIN subject_property_grants g ON g.subject_id=u.id AND g.property_id=prop AND g.access_level='WRITE'
    JOIN staff_profile_assignments a ON a.subject_id=u.id AND a.property_id=prop AND a.profile='ADMIN'
    JOIN subject_command_grants c ON c.subject_id=u.id AND c.property_id=prop AND c.command_type='RECORD_COLLECTION'
    JOIN subject_command_grants v ON v.subject_id=u.id AND v.property_id=prop AND v.command_type='REVERSE_FACT'
    JOIN web_sessions w ON w.subject_id=u.id AND w.id=sid AND w.revoked_at IS NULL AND w.expires_at>clock_timestamp()
    WHERE u.id=actor AND u.status='ACTIVE'
      AND proof=encode(sha256(convert_to(public.qintopia_reconciliation_json(intent)||w.secret_hash,'UTF8')),'hex')
    FOR SHARE OF u,g,a,c,v,w;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid session or property funds permissions' USING ERRCODE='42501'; END IF;
  RETURN login;
END $$;
REVOKE ALL ON FUNCTION pms_release_permissions.admin_session(text,text,text,jsonb,text) FROM PUBLIC;

-- The merchant-to-property mapping is configured by the funds operator. The
-- original confirmed lodging instruction must name this very bill and share.
-- Free-text notes and a general administrator role cannot supply this evidence.
CREATE FUNCTION pms_release_permissions.confirmation_document(prop text, ord text, bill text, part text,
  actor text, sid text, basis jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE custody jsonb;
BEGIN
  SELECT jsonb_build_object('sourceId',b.source_id,'merchantId',merchant.merchant_id,
    'collectionPreviewId',p.id,'allocationEventId',ev.event_id) INTO STRICT custody
    FROM external_payment_allocations a
    JOIN external_payment_bills b ON b.id=a.bill_id AND b.property_id=prop
    JOIN external_payment_accounts merchant ON merchant.property_id=prop
      AND merchant.source_id=b.source_id AND merchant.merchant_id=b.merchant_id
    JOIN collection_facts f ON f.fact_id=a.collection_fact_id AND f.order_id=ord AND f.external_payment_bill_id=b.id
    JOIN command_executions c ON c.id=f.command_id AND c.id=a.command_id AND c.command_type='RECORD_COLLECTION'
      AND c.property_id=prop AND c.state='APPLIED'
    JOIN audit_entries e ON e.command_id=c.id AND e.action=c.command_type AND e.decision='ALLOWED'
      AND e.subject_id=c.subject_id AND e.credential_id=c.credential_id
    JOIN command_previews p ON p.id=e.metadata->>'previewId' AND p.property_id=prop AND p.subject_id=c.subject_id
      AND p.command_type=c.command_type AND p.status='USED' AND p.used_at IS NOT NULL AND p.effect_hash=e.metadata->>'effectHash'
      AND p.effect @> jsonb_build_object('orderId',ord,'method','WECOM','currency','CNY','externalPaymentBillId',bill,
        'transactionReference',b.reference,'amountMinor',a.amount_minor)
    JOIN payment_allocation_events ev ON ev.property_id=prop AND ev.bill_id=b.id AND ev.event_type='ALLOCATED'
      AND ev.source_key='external_payment_allocations:'||a.id||':ALLOCATED'
    WHERE a.id=part AND a.bill_id=bill AND a.origin='CONFIRMED';
  RETURN jsonb_build_object('policy','PMS_PROPERTY_ADMIN_LODGING_RELEASE_V1','database',current_database(),
    'propertyId',prop,'orderId',ord,'billId',bill,'allocationId',part,'actorId',actor,'sessionId',sid,
    'fundingPurpose','LODGING','destination','ORIGINAL_BILL_AVAILABLE_BALANCE','currency','CNY',
    'custody',custody,'basis',basis);
EXCEPTION WHEN NO_DATA_FOUND OR TOO_MANY_ROWS THEN
  RAISE EXCEPTION 'no unique confirmed lodging instruction for this merchant and share' USING ERRCODE='42501';
END $$;
REVOKE ALL ON FUNCTION pms_release_permissions.confirmation_document(text,text,text,text,text,text,jsonb) FROM PUBLIC;

CREATE FUNCTION public.qintopia_authorize_lodging_allocation_release(
  prop text, ord text, bill text, part text, actor text, sid text, proof text, confirmed_impact jsonb
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE basis jsonb; doc jsonb; decision text; at_time timestamptz; saved standalone_allocation_release_postings%ROWTYPE;
BEGIN
  IF session_user<>'qintopia_runtime' THEN RAISE EXCEPTION 'invalid authorizer identity' USING ERRCODE='42501'; END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('qintopia:migrate',0));
  PERFORM pms_release_permissions.admin_session(prop,actor,sid,jsonb_build_array(
    'AUTHORIZE_LODGING_ALLOCATION_RELEASE',prop,ord,bill,part,actor,sid,confirmed_impact),proof);
  PERFORM pg_advisory_xact_lock(hashtextextended('payment-allocation:'||prop,0));
  SELECT * INTO saved FROM standalone_allocation_release_postings WHERE allocation_id=part;
  IF FOUND THEN
    IF (saved.property_id,saved.order_id,saved.bill_id,saved.confirmed_impact)
       IS DISTINCT FROM (prop,ord,bill,confirmed_impact) THEN RAISE EXCEPTION 'different completed release'; END IF;
    RETURN saved.receipt->>'authorizationId';
  END IF;
  basis:=pms_release_permissions.allocation_basis(prop,ord,bill,part);
  IF basis->'impact' IS DISTINCT FROM confirmed_impact THEN RAISE EXCEPTION 'release preview changed'; END IF;
  doc:=pms_release_permissions.confirmation_document(prop,ord,bill,part,actor,sid,basis);
  at_time:=clock_timestamp();
  SELECT id INTO decision FROM pms_release_permissions.confirmations
    WHERE allocation_id=part AND subject_id=actor AND session_id=sid AND document=doc AND expires_at>at_time
    ORDER BY expires_at DESC LIMIT 1;
  IF FOUND THEN RETURN decision; END IF;
  decision:='release_authorization_'||gen_random_uuid();
  INSERT INTO pms_release_permissions.confirmations(id,allocation_id,subject_id,session_id,document,confirmed_at,expires_at)
    SELECT decision,part,actor,sid,doc,at_time,least(w.expires_at,at_time+interval '5 minutes') FROM web_sessions w
    WHERE w.id=sid AND w.expires_at>at_time;
  IF NOT FOUND THEN RAISE EXCEPTION 'expired confirmation session' USING ERRCODE='42501'; END IF;
  RETURN decision;
END $$;
REVOKE ALL ON FUNCTION public.qintopia_authorize_lodging_allocation_release(text,text,text,text,text,text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.qintopia_authorize_lodging_allocation_release(text,text,text,text,text,text,text,jsonb) TO qintopia_runtime;

CREATE FUNCTION public.qintopia_release_reversed_lodging_allocation(
  prop text, ord text, bill text, part text, actor text, sid text, session_proof text, confirmed_impact jsonb, recovery text, confirmation_id text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp SET timezone='UTC' AS $$
DECLARE
  action_name constant text := 'RELEASE_REVERSED_LODGING_ALLOCATION';
  username text; basis jsonb; impact jsonb; directive jsonb; decision record; native_doc jsonb;
  approval pms_release_permissions.confirmations%ROWTYPE;
  saved standalone_allocation_release_postings%ROWTYPE; result jsonb; committed timestamptz;
  operation text; release_key text; receipt_key text; event_key text; after_minor integer;
BEGIN
  IF session_user<>'qintopia_reconciliation_service' OR NOT EXISTS (
    SELECT FROM pg_roles p JOIN pg_database d ON d.datname=current_database() WHERE p.rolname=session_user
      AND NOT (p.rolsuper OR p.rolcreaterole OR p.rolcreatedb OR p.rolreplication OR p.rolbypassrls)
      AND NOT pg_has_role(p.oid,d.datdba,'MEMBER') AND NOT EXISTS (SELECT FROM pg_auth_members m WHERE m.member=p.oid)
  ) THEN RAISE EXCEPTION 'invalid posting identity' USING ERRCODE='42501'; END IF;
  IF current_setting('transaction_isolation')<>'read committed' OR recovery IS NULL OR length(recovery) NOT BETWEEN 1 AND 8192
     OR jsonb_typeof(confirmed_impact) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'invalid release context'; END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('qintopia:migrate',0));

  username:=pms_release_permissions.admin_session(prop,actor,sid,jsonb_build_array(
    action_name,prop,ord,bill,part,actor,sid,confirmed_impact,confirmation_id),session_proof);

  PERFORM pg_advisory_xact_lock(hashtextextended('payment-allocation:'||prop,0));
  SELECT * INTO saved FROM standalone_allocation_release_postings p WHERE p.allocation_id=part;
  IF FOUND THEN
    IF saved.property_id<>prop OR saved.order_id<>ord OR saved.bill_id<>bill
       OR saved.confirmed_impact IS DISTINCT FROM confirmed_impact THEN RAISE EXCEPTION 'different completed release'; END IF;
    RETURN saved.receipt;
  END IF;

  SELECT * INTO approval FROM pms_release_permissions.confirmations
    WHERE id=confirmation_id AND allocation_id=part AND subject_id=actor AND session_id=sid
      AND expires_at>clock_timestamp() FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'no active PMS allocation confirmation' USING ERRCODE='42501'; END IF;

  -- Freeze every affected original order and the external feed (including a
  -- newly arriving duplicate/refund) while reconstructing the selected share.
  PERFORM o.id FROM orders o WHERE o.id IN (
    SELECT f.order_id FROM external_payment_allocations a JOIN collection_facts f ON f.fact_id=a.collection_fact_id
    WHERE a.bill_id=bill) ORDER BY o.id FOR UPDATE;
  LOCK TABLE external_payment_bills IN SHARE MODE;
  PERFORM b.id FROM external_payment_bills b JOIN external_payment_sources s ON s.id=b.source_id
    JOIN external_payment_accounts ac ON ac.source_id=s.id AND ac.merchant_id=b.merchant_id AND ac.property_id=prop
    WHERE b.id=bill AND b.property_id=prop FOR UPDATE OF b FOR SHARE OF s,ac;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid property bill'; END IF;
  basis:=pms_release_permissions.allocation_basis(prop,ord,bill,part);
  impact:=basis->'impact';
  IF impact IS DISTINCT FROM confirmed_impact THEN RAISE EXCEPTION 'release preview changed'; END IF;

  native_doc:=pms_release_permissions.confirmation_document(prop,ord,bill,part,actor,sid,basis);
  IF approval.document IS DISTINCT FROM native_doc THEN RAISE EXCEPTION 'allocation authority changed' USING ERRCODE='42501'; END IF;
  -- Respect any additional disposition registered by the property funds issuer,
  -- including an explicit revocation, even when a PMS confirmation exists.
  SELECT g.*,i.enabled,i.verification_key INTO decision FROM pms_release_permissions.grants g
    JOIN pms_release_permissions.issuers i ON i.property_id=g.property_id AND i.issuer_id=g.issuer_id
    WHERE g.property_id=prop AND g.allocation_id=part FOR SHARE OF g,i;
  IF FOUND THEN
    IF NOT decision.enabled OR decision.revoked_at IS NOT NULL
       OR extract(epoch FROM clock_timestamp())*1000 < decision.valid_from_ms THEN
      RAISE EXCEPTION 'inactive issuer disposition' USING ERRCODE='42501';
    END IF;
    directive:=jsonb_build_object(
    'operation',action_name,'database',current_database(),'propertyId',prop,'orderId',ord,'billId',bill,'allocationId',part,
    'granteeRole','ADMIN','fundingPurpose','LODGING','destination','ORIGINAL_BILL_AVAILABLE_BALANCE','currency','CNY',
    'reference',impact->'reference','amountMinor',impact->'amountMinor','originalFactId',impact->'originalFactId',
    'reversalFactId',impact->'reversalFactId','originalReceiptId',basis->'originalReceiptId','reversalReceiptId',basis->'reversalReceiptId',
    'orderStatus',basis->'orderStatus','splitAcrossOrders',basis->'splitAcrossOrders','issuerId',decision.issuer_id,
    'decisionId',decision.decision_id,'evidenceRef',decision.evidence_ref,'validFromMs',decision.valid_from_ms,
    'validUntilMs',decision.valid_until_ms);
    IF directive IS DISTINCT FROM decision.document OR NOT pms_release_permissions.authentic(
       directive,decision.signature,decision.verification_key) THEN
      RAISE EXCEPTION 'invalid allocation disposition' USING ERRCODE='42501';
    END IF;
  END IF;
  committed:=clock_timestamp();
  IF committed>=approval.expires_at OR extract(epoch FROM committed)*1000 >= decision.valid_until_ms OR NOT EXISTS (
    SELECT FROM web_sessions w WHERE w.id=sid AND w.expires_at>committed AND w.revoked_at IS NULL)
  THEN RAISE EXCEPTION 'permission expired' USING ERRCODE='42501'; END IF;
  operation:='release_command_'||gen_random_uuid();
  release_key:='allocation_release_'||gen_random_uuid();
  receipt_key:='receipt_'||gen_random_uuid();

  INSERT INTO command_executions(id,subject_id,credential_id,property_id,command_type,idempotency_key,request_hash,correlation_id,state)
    VALUES(operation,actor,sid,prop,action_name,part,encode(sha256(convert_to(impact::text,'UTF8')),'hex'),operation,'EXECUTING');
  INSERT INTO external_payment_allocation_releases(id,allocation_id,reversal_fact_id,command_id)
    VALUES(release_key,part,impact->>'reversalFactId',operation);
  SELECT ev.event_id INTO STRICT event_key FROM payment_allocation_events ev WHERE ev.property_id=prop AND ev.bill_id=bill
    AND ev.event_type='ALLOCATION_RELEASED' AND ev.source_key='external_payment_allocation_releases:'||release_key||':ALLOCATION_RELEASED';
  SELECT b.amount_minor-coalesce(sum(a.amount_minor) FILTER (WHERE l.id IS NULL),0)
    INTO STRICT after_minor FROM external_payment_bills b JOIN external_payment_allocations a ON a.bill_id=b.id
    LEFT JOIN external_payment_allocation_releases l ON l.allocation_id=a.id WHERE b.id=bill GROUP BY b.amount_minor;
  IF after_minor IS DISTINCT FROM (impact->>'projectedRemainingMinor')::integer THEN RAISE EXCEPTION 'release balance mismatch'; END IF;
  result:=jsonb_build_object('receiptId',receipt_key,'authorizationId',approval.id,'eventId',event_key,'allocationId',part,
    'originalFactId',impact->'originalFactId','reversalFactId',impact->'reversalFactId','reference',impact->'reference',
    'amountMinor',impact->'amountMinor','actorId',actor,'actor',username,'committedAt',committed,
    'beforeRemainingMinor',impact->'currentRemainingMinor','remainingMinor',after_minor);
  INSERT INTO command_receipts(id,command_id,execution_status,business_committed,result,resource_refs,fact_refs,committed_at)
    VALUES(receipt_key,operation,'EXECUTED',true,result,jsonb_build_array(ord,bill,part),jsonb_build_array(release_key,event_key),committed);
  INSERT INTO standalone_allocation_release_postings(allocation_id,property_id,order_id,bill_id,reversal_fact_id,reversal_command_id,
    release_id,command_id,receipt_id,event_id,confirmed_impact,receipt)
    VALUES(part,prop,ord,bill,impact->>'reversalFactId',basis->>'reversalCommandId',release_key,operation,receipt_key,event_key,impact,result);
  INSERT INTO audit_entries(id,subject_id,credential_id,action,decision,command_id,correlation_id,reason,target_refs,metadata)
    VALUES('audit_'||gen_random_uuid(),actor,sid,action_name,'ALLOWED',operation,operation,
      jsonb_build_object('code',action_name,'note','将本份已冲销的房费占用退回本物业原流水可分配余额'),
      jsonb_build_array(prop,ord,bill,part),jsonb_build_object('confirmationId',approval.id,'authorization',native_doc,
        'issuerDisposition',directive,'authorizationDigest',encode(sha256(convert_to(public.qintopia_reconciliation_json(native_doc),'UTF8')),'hex'),
        'sessionId',sid,'database',current_database(),'service',session_user,'recoveryEvidence',recovery,'receipt',result));
  UPDATE command_executions SET state='APPLIED',completed_at=committed WHERE id=operation;
  -- This service transaction contains exactly one posting. Run the deferred
  -- ledger graph while the definer still holds its table privileges.
  SET CONSTRAINTS ALL IMMEDIATE;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.qintopia_release_reversed_lodging_allocation(text,text,text,text,text,text,text,jsonb,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.qintopia_release_reversed_lodging_allocation(text,text,text,text,text,text,text,jsonb,text,text)
  TO qintopia_reconciliation_service;
