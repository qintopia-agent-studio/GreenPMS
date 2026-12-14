-- Match a whole, verified WeCom refund. No release, transfer or entitlement write.
ALTER TABLE membership_payment_facts
  DROP CONSTRAINT membership_payment_facts_fact_type_check,
  ADD COLUMN refund_of_fact_id text REFERENCES membership_payment_facts(fact_id),
  ADD COLUMN refund_reference text,
  ADD CONSTRAINT membership_payment_facts_fact_type_check CHECK (fact_type IN ('COLLECTION','REVERSAL','REFUND')),
  ADD CONSTRAINT membership_refund_shape CHECK (
    (fact_type <> 'REFUND' AND refund_of_fact_id IS NULL AND refund_reference IS NULL)
    OR (fact_type = 'REFUND' AND refund_of_fact_id IS NOT NULL AND refund_reference IS NOT NULL
      AND transaction_reference IS NULL AND corrects_fact_id IS NULL AND reverses_fact_id IS NULL
      AND source_type = 'DIRECT_WECOM' AND net_effect_minor = -amount_minor AND currency = 'CNY'));
CREATE INDEX membership_payment_refunds ON membership_payment_facts (refund_of_fact_id) WHERE refund_of_fact_id IS NOT NULL;

-- One eligibility rule for the member view, preview, locked confirmation and INSERT.
-- A same-reference correction keeps the match on its predecessor.
CREATE FUNCTION qintopia_membership_refund_candidates(order_key text)
RETURNS TABLE(original_id text, parent_bill_id text, bill_id text, refund_reference text, amount_minor integer, occurred_at timestamptz)
LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
  WITH RECURSIVE lineage(original_id, fact_id, predecessor_id, reference) AS (
    SELECT f.fact_id, f.fact_id, f.corrects_fact_id, f.transaction_reference
    FROM membership_payment_facts f
    WHERE f.membership_order_id=order_key AND f.fact_type='COLLECTION' AND f.source_type='DIRECT_WECOM'
      AND NOT EXISTS (SELECT 1 FROM membership_payment_facts rev WHERE rev.reverses_fact_id=f.fact_id)
    UNION
    SELECT l.original_id, prev.fact_id, prev.corrects_fact_id, l.reference
    FROM lineage l JOIN membership_payment_facts prev ON prev.fact_id=l.predecessor_id
      AND prev.membership_order_id=order_key AND prev.transaction_reference=l.reference
  )
  SELECT f.fact_id, p.id, r.id, r.reference, r.amount_minor, r.occurred_at
  FROM lineage l JOIN membership_payment_facts f ON f.fact_id=l.original_id
  JOIN membership_orders o ON o.id=f.membership_order_id
  JOIN command_executions creation ON creation.id=o.created_by_command_id
  JOIN external_payment_matches m ON m.membership_payment_fact_id=l.fact_id
  JOIN external_payment_bills p ON p.id=m.bill_id AND p.property_id=o.property_id
    AND p.kind='COLLECTION' AND p.reference=f.transaction_reference AND p.amount_minor=f.amount_minor
  JOIN external_payment_sources s ON s.id=p.source_id AND s.enabled
  JOIN external_payment_bills r ON r.property_id=p.property_id AND r.source_id=p.source_id
    AND r.merchant_id=p.merchant_id AND r.kind='REFUND' AND r.transaction_id=p.reference
    AND r.original_trade_no=p.original_trade_no
  WHERE o.status IN ('DRAFT','ACTIVE','EXHAUSTED') AND f.currency='CNY'
    AND creation.command_type NOT IN ('CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP','VOID_ERRONEOUS_MEMBERSHIP_AND_RECONVERT_STAY')
    AND p.state='SUCCESS' AND NOT p.needs_review AND p.occurred_at>=s.matching_since
    AND r.state='SUCCESS' AND NOT r.needs_review AND r.occurred_at>=s.matching_since
    AND NOT EXISTS (SELECT 1 FROM external_payment_bills d WHERE d.property_id=o.property_id
      AND ((d.kind=p.kind AND d.reference=p.reference AND d.id<>p.id)
        OR (d.kind=r.kind AND d.reference=r.reference AND d.id<>r.id)))
    AND NOT EXISTS (SELECT 1 FROM external_payment_matches x WHERE x.bill_id=r.id)
    AND NOT EXISTS (SELECT 1 FROM external_payment_allocations x WHERE x.bill_id=r.id)
    AND NOT EXISTS (SELECT 1 FROM collection_facts cf JOIN orders stay ON stay.id=cf.order_id
      WHERE stay.property_id=o.property_id AND cf.method='WECOM' AND cf.fact_type='REFUND'
        AND (cf.external_payment_bill_id=r.id OR cf.refund_reference=r.reference)
        AND NOT EXISTS (SELECT 1 FROM collection_facts rev WHERE rev.reverses_fact_id=cf.fact_id))
    AND r.amount_minor <= f.amount_minor - COALESCE((SELECT sum(x.amount_minor)
      FROM membership_payment_facts x WHERE x.refund_of_fact_id=f.fact_id),0)
    AND (SELECT sum(x.amount_minor) FROM external_payment_bills x
      WHERE x.source_id=p.source_id AND x.merchant_id=p.merchant_id AND x.kind='REFUND'
        AND x.transaction_id=p.reference AND x.state='SUCCESS') <= p.amount_minor
$$;
REVOKE ALL ON FUNCTION qintopia_membership_refund_candidates(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION qintopia_membership_refund_candidates(text) TO qintopia_runtime;

-- Extend pinned guards in place, preserving the original checks and ACLs.
DO $migration$
DECLARE
  definition text;
  anchor text;
BEGIN
  SELECT pg_get_functiondef(oid) INTO STRICT definition FROM pg_proc
    WHERE oid='qintopia_validate_membership_payment_fact()'::regprocedure
      AND encode(sha256(convert_to(prosrc,'UTF8')),'hex')='cce1edb6109475403047b936d164c8cb18b6577b9078c6c398c25ce0f22a41c1';
  anchor := '  IF NEW.fact_type = ''COLLECTION'' THEN';
  IF position(anchor IN definition)=0 THEN RAISE EXCEPTION 'unexpected membership payment guard'; END IF;
  EXECUTE replace(definition, anchor, $body$
  IF NEW.fact_type = 'REFUND' THEN
    IF NOT EXISTS (
      SELECT 1 FROM qintopia_membership_refund_candidates(NEW.membership_order_id) candidate
      WHERE candidate.original_id=NEW.refund_of_fact_id AND candidate.refund_reference=NEW.refund_reference
        AND candidate.amount_minor=NEW.amount_minor
    ) THEN
      RAISE EXCEPTION 'membership refund requires an available verified refund of the original payment'
        USING ERRCODE='23514', CONSTRAINT='membership_refund_source';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.fact_type='REVERSAL' AND EXISTS (
    SELECT 1 FROM membership_payment_facts refund WHERE refund.refund_of_fact_id=NEW.reverses_fact_id
  ) THEN
    RAISE EXCEPTION 'cannot reverse a refunded membership payment'
      USING ERRCODE='23514', CONSTRAINT='membership_refund_original';
  END IF;
$body$ || anchor);

  -- A deletion would reverse the original receipt. Reject it at preview too.
  SELECT pg_get_functiondef(oid) INTO STRICT definition FROM pg_proc
    WHERE oid='qintopia_member_deletion_basis(text,text)'::regprocedure
      AND encode(sha256(convert_to(prosrc,'UTF8')),'hex')='41433184cb5e3731fd7b6287f971bb7359b80d4147370afa587b5ca36ee5ef50';
  anchor := '  ELSIF EXISTS(SELECT 1 FROM jsonb_array_elements(basis->''ledger'')';
  IF position(anchor IN definition)=0 THEN RAISE EXCEPTION 'unexpected deletion guard'; END IF;
  EXECUTE replace(definition, anchor, $body$  ELSIF EXISTS(SELECT 1 FROM jsonb_array_elements(basis->'payments') p WHERE p->>'fact_type'='REFUND') THEN
    blocked := '会员收款已匹配退款，不能作为误录收款冲销并删除。';
$body$ || anchor);

  SELECT pg_get_functiondef(oid) INTO STRICT definition FROM pg_proc
    WHERE oid='qintopia_validate_external_payment_match()'::regprocedure
      AND encode(sha256(convert_to(prosrc,'UTF8')),'hex')='b98e0f557b7ac875ddfb488c32bdaf2d51e501e9050edac40cc6373ed3270352';
  anchor := $body$OR bill.kind <> 'COLLECTION'
      OR member_fact.fact_type <> 'COLLECTION' OR member_fact.amount_minor <> bill.amount_minor
      OR member_fact.currency <> 'CNY' OR member_fact.transaction_reference IS DISTINCT FROM bill.reference$body$;
  IF position(anchor IN definition)=0 THEN RAISE EXCEPTION 'unexpected external match guard'; END IF;
  EXECUTE replace(definition, anchor, $body$OR member_fact.fact_type <> bill.kind
      OR member_fact.amount_minor <> bill.amount_minor OR member_fact.currency <> 'CNY'
      OR (CASE WHEN bill.kind='REFUND' THEN member_fact.refund_reference ELSE member_fact.transaction_reference END)
        IS DISTINCT FROM bill.reference$body$);
END;
$migration$;

CREATE FUNCTION qintopia_membership_refund_evidence() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM membership_orders o
    JOIN external_payment_matches m ON m.membership_payment_fact_id=NEW.fact_id AND m.origin='CONFIRMED'
    JOIN external_payment_bills r ON r.id=m.bill_id
    JOIN audit_entries a ON a.command_id=NEW.command_id AND a.decision='ALLOWED'
    JOIN command_previews p ON p.id=a.metadata->>'previewId' AND p.status='USED'
      AND p.property_id=o.property_id AND p.command_type='RECORD_MEMBERSHIP_PAYMENT'
    JOIN command_executions e ON e.id=NEW.command_id AND e.subject_id=p.subject_id
    JOIN command_receipts receipt ON receipt.command_id=e.id AND receipt.result->>'paymentFactId'=NEW.fact_id
      AND receipt.result->>'membershipOrderId'=o.id AND receipt.result->>'refundReference'=NEW.refund_reference
      AND receipt.result->>'amountMinor'=NEW.amount_minor::text AND receipt.fact_refs=jsonb_build_array(NEW.fact_id)
    JOIN subject_command_grants g ON g.subject_id=p.subject_id AND g.property_id=o.property_id AND g.command_type='RECORD_REFUND'
    WHERE o.id=NEW.membership_order_id AND m.xmin=pg_current_xact_id()::text::xid
      AND p.effect->>'operation'='MATCH_MEMBERSHIP_REFUND' AND p.effect->>'membershipOrderId'=o.id
      AND p.effect->>'originalPaymentFactId'=NEW.refund_of_fact_id AND p.effect->>'externalPaymentBillId'=r.id
      AND p.effect->>'refundReference'=NEW.refund_reference AND p.effect->>'amountMinor'=NEW.amount_minor::text
      AND p.effect->>'businessDate'=NEW.business_date::text
      AND qintopia_has_typed_runtime_command_evidence(NEW.command_id,'RECORD_MEMBERSHIP_PAYMENT',o.property_id)
  ) THEN
    RAISE EXCEPTION 'membership refund requires confirmed payment evidence and its unique bill match'
      USING ERRCODE='23514', CONSTRAINT='membership_refund_evidence';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION qintopia_membership_refund_evidence() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER membership_refund_evidence AFTER INSERT ON membership_payment_facts
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.fact_type='REFUND')
EXECUTE FUNCTION qintopia_membership_refund_evidence();
