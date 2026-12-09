-- Separate opt-in capability. Signing a new Token or rotating a narrower Token
-- is a normal PMS operation. This migration grants no existing Token a new ceiling.
LOCK TABLE command_catalog, staff_command_profile_catalog, subject_command_grants IN SHARE ROW EXCLUSIVE MODE;
INSERT INTO command_catalog(command_type, command_class) VALUES ('RELEASE_REVERSED_LODGING_ALLOCATION', 'HUMAN_COMMAND');
DO $$ DECLARE definition text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO STRICT definition FROM pg_constraint
  WHERE conrelid = 'subject_command_grants'::regclass AND conname = 'subject_command_grants_human_exact_check';
  IF position('''CORRECT_ORDER_OCCUPANT''::text' IN definition) = 0 THEN RAISE EXCEPTION 'catalog grant constraint not recognized'; END IF;
  definition := replace(definition, '''CORRECT_ORDER_OCCUPANT''::text', '''CORRECT_ORDER_OCCUPANT''::text, ''RELEASE_REVERSED_LODGING_ALLOCATION''::text');
  ALTER TABLE subject_command_grants DROP CONSTRAINT subject_command_grants_human_exact_check;
  EXECUTE 'ALTER TABLE subject_command_grants ADD CONSTRAINT subject_command_grants_human_exact_check ' || definition;
END $$;
-- The catalog permits explicit issuance. Effective rights require a separate
-- token_command_ceilings row created by the normal issuance command.
INSERT INTO staff_command_profile_catalog(profile, command_type, token_default) VALUES ('ADMIN', 'RELEASE_REVERSED_LODGING_ALLOCATION', true);
INSERT INTO subject_command_grants(subject_id, property_id, command_type)
SELECT subject_id, property_id, 'RELEASE_REVERSED_LODGING_ALLOCATION' FROM staff_profile_assignments WHERE profile = 'ADMIN';
UPDATE staff_profile_reconciliation_state SET projection_hash = (
  SELECT encode(sha256(convert_to(COALESCE(string_agg(row_value, E'\n' ORDER BY row_value), ''), 'UTF8')), 'hex')
  FROM (
    SELECT format('A|%s|%s|%s', subject_id, property_id, profile) AS row_value FROM staff_profile_assignments
    UNION ALL SELECT format('G|%s|%s|%s', subject_id, property_id, command_type) FROM subject_command_grants
  ) AS projection
), reconciled_by = current_user, reconciled_at = now() WHERE singleton;

ALTER TABLE pms_release_permissions.confirmations
  ALTER COLUMN session_id DROP NOT NULL,
  ADD COLUMN token_id text REFERENCES public.api_tokens(id),
  ADD CONSTRAINT release_confirmation_one_credential CHECK (num_nonnulls(session_id,token_id)=1);

-- Persist the specific source shares and the original matching identity before
-- the first write. A disconnected client can resume using just its three inputs.
CREATE TABLE public.lodging_payment_match_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id text NOT NULL REFERENCES public.properties(id),
  bill_id text NOT NULL REFERENCES public.external_payment_bills(id),
  target_order_id text NOT NULL REFERENCES public.orders(id),
  amount_minor integer NOT NULL CHECK (amount_minor>0),
  subject_id text NOT NULL REFERENCES public.subjects(id),
  token_id text NOT NULL REFERENCES public.api_tokens(id),
  preview_hash text NOT NULL CHECK (length(preview_hash)=64),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(property_id,bill_id,target_order_id,amount_minor)
);
REVOKE ALL ON public.lodging_payment_match_requests FROM PUBLIC,qintopia_runtime,qintopia_reconciliation_service;
GRANT SELECT,INSERT ON public.lodging_payment_match_requests TO qintopia_runtime;
CREATE TRIGGER lodging_match_immutable BEFORE UPDATE OR DELETE ON public.lodging_payment_match_requests
  FOR EACH ROW EXECUTE FUNCTION public.qintopia_allocation_immutable();
CREATE TABLE public.lodging_payment_match_shares (
  allocation_id text PRIMARY KEY REFERENCES public.external_payment_allocations(id),
  request_id uuid NOT NULL REFERENCES public.lodging_payment_match_requests(id),
  ordinal integer NOT NULL CHECK (ordinal>=0),
  UNIQUE(request_id,ordinal)
);
REVOKE ALL ON public.lodging_payment_match_shares FROM PUBLIC,qintopia_runtime,qintopia_reconciliation_service;
GRANT SELECT,INSERT ON public.lodging_payment_match_shares TO qintopia_runtime;
CREATE TRIGGER lodging_match_share_immutable BEFORE UPDATE OR DELETE ON public.lodging_payment_match_shares
  FOR EACH ROW EXECUTE FUNCTION public.qintopia_allocation_immutable();

-- Both entry points use the same posting transaction and native funds restrictions.
CREATE FUNCTION pms_release_permissions.post_share(
  credential_kind text,
  prop text, ord text, bill text, part text, actor text, cred_id text, verifier text, confirmed_impact jsonb, recovery text, confirmation_id text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp SET timezone='UTC' AS $$
DECLARE
  action_name constant text := 'RELEASE_REVERSED_LODGING_ALLOCATION';
  token_expiry timestamptz; username text; basis jsonb; impact jsonb; directive jsonb; decision record; native_doc jsonb;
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

  IF credential_kind='SESSION' THEN
    username:=pms_release_permissions.admin_session(prop,actor,cred_id,jsonb_build_array(
      action_name,prop,ord,bill,part,actor,cred_id,confirmed_impact,confirmation_id),verifier);
  ELSIF credential_kind='TOKEN' THEN
    -- Only the socket service computes this verifier from the presented bearer.
    -- Hold the credential, current role and all three scoped grants until commit.
    SELECT u.username,t.expires_at INTO username,token_expiry FROM subjects u
      JOIN subject_property_grants g ON g.subject_id=u.id AND g.property_id=prop AND g.access_level='WRITE'
      JOIN staff_profile_assignments a ON a.subject_id=u.id AND a.property_id=prop AND a.profile='ADMIN'
      JOIN api_tokens t ON t.subject_id=u.id AND t.id=cred_id AND t.property_scope=prop AND t.access_ceiling='WRITE'
      WHERE u.id=actor AND u.status='ACTIVE' AND t.secret_hash=verifier AND t.revoked_at IS NULL
        AND t.replaced_by_id IS NULL AND t.expires_at>clock_timestamp() FOR SHARE OF u,g,a,t;
    IF NOT FOUND THEN RAISE EXCEPTION 'invalid property release token' USING ERRCODE='42501'; END IF;
    PERFORM 1 FROM (
      SELECT c.command_type FROM subject_command_grants c JOIN token_command_ceilings v
        USING (subject_id,property_id,command_type)
      WHERE c.subject_id=actor AND c.property_id=prop AND v.token_id=cred_id
        AND c.command_type IN (action_name,'RECORD_COLLECTION','REVERSE_FACT')
      ORDER BY c.command_type FOR SHARE OF c,v
    ) AS live_grants HAVING count(*)=3;
    IF NOT FOUND THEN RAISE EXCEPTION 'release token command scope missing' USING ERRCODE='42501'; END IF;
  ELSE RAISE EXCEPTION 'unsupported release credential' USING ERRCODE='42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('payment-allocation:'||prop,0));
  SELECT * INTO saved FROM standalone_allocation_release_postings p WHERE p.allocation_id=part;
  IF FOUND THEN
    IF saved.property_id<>prop OR saved.order_id<>ord OR saved.bill_id<>bill
       OR saved.confirmed_impact IS DISTINCT FROM confirmed_impact THEN RAISE EXCEPTION 'different completed release'; END IF;
    RETURN saved.receipt;
  END IF;

  IF credential_kind='SESSION' THEN
    SELECT * INTO approval FROM pms_release_permissions.confirmations
      WHERE id=confirmation_id AND allocation_id=part AND subject_id=actor AND session_id=cred_id
        AND expires_at>clock_timestamp() FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'no active PMS allocation confirmation' USING ERRCODE='42501'; END IF;
  END IF;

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

  native_doc:=pms_release_permissions.confirmation_document(prop,ord,bill,part,actor,cred_id,basis);
  IF credential_kind='TOKEN' THEN
    native_doc:=(native_doc-'sessionId')||jsonb_build_object('credentialType','TOKEN','tokenId',cred_id);
    INSERT INTO pms_release_permissions.confirmations
      (id,allocation_id,subject_id,token_id,document,confirmed_at,expires_at)
      VALUES ('release_authorization_'||gen_random_uuid(),part,actor,cred_id,native_doc,clock_timestamp(),
        least(token_expiry,clock_timestamp()+interval '5 minutes')) RETURNING * INTO approval;
  END IF;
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
  IF committed>=approval.expires_at OR extract(epoch FROM committed)*1000 >= decision.valid_until_ms OR (credential_kind='SESSION' AND NOT EXISTS (
    SELECT FROM web_sessions w WHERE w.id=cred_id AND w.expires_at>committed AND w.revoked_at IS NULL))
  THEN RAISE EXCEPTION 'permission expired' USING ERRCODE='42501'; END IF;
  operation:='release_command_'||gen_random_uuid();
  release_key:='allocation_release_'||gen_random_uuid();
  receipt_key:='receipt_'||gen_random_uuid();

  INSERT INTO command_executions(id,subject_id,credential_id,property_id,command_type,idempotency_key,request_hash,correlation_id,state)
    VALUES(operation,actor,cred_id,prop,action_name,part,encode(sha256(convert_to(impact::text,'UTF8')),'hex'),operation,'EXECUTING');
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
  IF credential_kind='TOKEN' THEN
    result:=result||jsonb_build_object('credentialType','TOKEN','tokenId',cred_id);
  END IF;
  INSERT INTO command_receipts(id,command_id,execution_status,business_committed,result,resource_refs,fact_refs,committed_at)
    VALUES(receipt_key,operation,'EXECUTED',true,result,jsonb_build_array(ord,bill,part),jsonb_build_array(release_key,event_key),committed);
  INSERT INTO standalone_allocation_release_postings(allocation_id,property_id,order_id,bill_id,reversal_fact_id,reversal_command_id,
    release_id,command_id,receipt_id,event_id,confirmed_impact,receipt)
    VALUES(part,prop,ord,bill,impact->>'reversalFactId',basis->>'reversalCommandId',release_key,operation,receipt_key,event_key,impact,result);
  INSERT INTO audit_entries(id,subject_id,credential_id,action,decision,command_id,correlation_id,reason,target_refs,metadata)
    VALUES('audit_'||gen_random_uuid(),actor,cred_id,action_name,'ALLOWED',operation,operation,
      jsonb_build_object('code',action_name,'note','将本份已冲销的房费占用退回本物业原流水可分配余额'),
      jsonb_build_array(prop,ord,bill,part),jsonb_build_object('confirmationId',approval.id,'authorization',native_doc,
        'issuerDisposition',directive,'authorizationDigest',encode(sha256(convert_to(public.qintopia_reconciliation_json(native_doc),'UTF8')),'hex'),
        'database',current_database(),'service',session_user,'recoveryEvidence',recovery,'receipt',result)
        || CASE WHEN credential_kind='SESSION' THEN jsonb_build_object('sessionId',cred_id)
                ELSE jsonb_build_object('credentialType','TOKEN','tokenId',cred_id) END);
  UPDATE command_executions SET state='APPLIED',completed_at=committed WHERE id=operation;
  -- This service transaction contains exactly one posting. Run the deferred
  -- ledger graph while the definer still holds its table privileges.
  SET CONSTRAINTS ALL IMMEDIATE;
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION pms_release_permissions.post_share(text,text,text,text,text,text,text,text,jsonb,text,text)
  FROM PUBLIC,qintopia_runtime,qintopia_reconciliation_service;

CREATE OR REPLACE FUNCTION public.qintopia_release_reversed_lodging_allocation(
  prop text, ord text, bill text, part text, actor text, sid text, session_proof text, confirmed_impact jsonb, recovery text, confirmation_id text
) RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  -- Web confirmations have a required confirmation ID. Token authorizations are
  -- created inside the posting transaction after verifying the scoped credential.
  SELECT pms_release_permissions.post_share(
    CASE WHEN confirmation_id IS NULL THEN 'TOKEN' ELSE 'SESSION' END,
    prop,ord,bill,part,actor,sid,session_proof,confirmed_impact,recovery,confirmation_id)
$$;

CREATE FUNCTION public.qintopia_release_lodging_allocation_with_token(
  prop text, ord text, bill text, part text, actor text, token_id text, verifier text, impact jsonb, recovery text
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $$
  -- Keep the previous service's privileged-routine allowlist valid during rollout.
  SELECT public.qintopia_release_reversed_lodging_allocation(
    prop,ord,bill,part,actor,token_id,verifier,impact,recovery,NULL)
$$;
REVOKE ALL ON FUNCTION public.qintopia_release_lodging_allocation_with_token(text,text,text,text,text,text,text,jsonb,text) FROM PUBLIC,qintopia_runtime;
GRANT EXECUTE ON FUNCTION public.qintopia_release_lodging_allocation_with_token(text,text,text,text,text,text,text,jsonb,text)
  TO qintopia_reconciliation_service;
