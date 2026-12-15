-- The original sale and activation remain the roots of the contract. Only a
-- settled, single-night stay with one fully allocated bill may supply the gap.
CREATE FUNCTION qintopia_stay_repair_eligible(stay_key text, card_key text, repair_key text)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $$
 SELECT EXISTS (
  SELECT FROM orders o JOIN stays s ON s.order_id=o.id
  JOIN membership_orders m ON m.property_id=o.property_id AND m.id=card_key
  JOIN members guest ON guest.id=m.member_id AND guest.deleted_at IS NULL
  JOIN order_occupants occupant ON occupant.order_id=o.id AND occupant.role='PRIMARY'
  LEFT JOIN LATERAL (SELECT * FROM order_occupant_corrections x WHERE x.occupant_id=occupant.id
                      ORDER BY sequence DESC LIMIT 1) fix ON true
  JOIN member_contracts c ON c.id=m.contract_id AND c.membership_order_id=m.id AND c.member_id=m.member_id
  JOIN entitlement_lots l ON l.id=m.entitlement_lot_id AND l.contract_id=c.id
  JOIN collection_facts f ON f.order_id=o.id AND f.fact_type='COLLECTION' AND f.method='WECOM'
  JOIN external_payment_allocations a ON a.collection_fact_id=f.fact_id AND a.amount_minor=f.amount_minor
  JOIN external_payment_bills b ON b.id=a.bill_id AND b.kind='COLLECTION' AND b.property_id=o.property_id
   AND b.reference=f.transaction_reference AND b.amount_minor=a.amount_minor AND b.state='SUCCESS' AND NOT b.needs_review
  JOIN external_payment_sources src ON src.id=b.source_id AND src.enabled AND b.occurred_at>=src.matching_since
  WHERE o.id=stay_key AND o.status='CHECKED_OUT' AND s.status='COMPLETED' AND o.booking_channel_code='WECOM'
   AND o.stay_type<>'FREE' AND o.departure_date=o.arrival_date+1
   AND (CASE WHEN fix.id IS NULL THEN occupant.phone ELSE fix.corrected_phone END)=guest.phone
   AND (guest.identity_card_number IS NULL OR COALESCE(fix.corrected_document_number,occupant.document_number,guest.identity_card_number)=guest.identity_card_number)
   AND (SELECT count(*) FROM stay_segments seg WHERE seg.stay_id=s.id)=1
   AND EXISTS (SELECT FROM stay_segments seg JOIN inventory_units u ON u.id=seg.inventory_unit_id
      WHERE seg.stay_id=s.id AND seg.arrival_date=o.arrival_date AND seg.departure_date=o.departure_date
      AND u.kind=m.allowed_inventory_kind AND u.room_type_code=ANY(COALESCE(m.allowed_room_type_codes,ARRAY[m.allowed_room_type_code])))
   AND m.status='ACTIVE' AND c.status='ACTIVE' AND l.status='ACTIVE' AND l.total_units=m.entitlement_units
   AND m.price_adjustment_minor=0 AND m.valid_from>=o.arrival_date
   AND EXISTS (SELECT FROM command_executions WHERE id=m.created_by_command_id AND command_type='CREATE_MEMBERSHIP_ORDER' AND state='APPLIED')
   AND EXISTS (SELECT FROM command_executions WHERE id=m.activated_by_command_id AND command_type='ACTIVATE_MEMBERSHIP_ORDER' AND state='APPLIED')
   AND NOT EXISTS (SELECT FROM coverage_items WHERE lot_id=l.id OR order_id=o.id)
   AND NOT EXISTS (SELECT FROM entitlement_ledger WHERE (lot_id=l.id OR order_id=o.id) AND (repair_key IS NULL OR command_id IS DISTINCT FROM repair_key))
   AND NOT EXISTS (SELECT FROM stay_collection_membership_transfers WHERE (membership_order_id=m.id OR order_id=o.id)
      AND (repair_key IS NULL OR command_id IS DISTINCT FROM repair_key))
   AND NOT EXISTS (SELECT FROM retained_funds WHERE source_fact_id=f.fact_id)
   AND NOT EXISTS (SELECT FROM collection_facts x WHERE x.order_id=o.id AND x.fact_id<>f.fact_id
      AND (repair_key IS NULL OR x.command_id IS DISTINCT FROM repair_key))
   AND NOT EXISTS (SELECT FROM external_payment_allocation_releases WHERE allocation_id=a.id)
   AND NOT EXISTS (SELECT FROM external_payment_allocations x WHERE x.bill_id=b.id AND x.id<>a.id
      AND NOT EXISTS (SELECT FROM external_payment_allocation_releases y WHERE y.allocation_id=x.id))
   AND NOT EXISTS (SELECT FROM external_payment_bills r WHERE r.source_id=b.source_id AND r.merchant_id=b.merchant_id
      AND r.kind='REFUND' AND r.transaction_id=b.reference AND (r.state<>'CLOSED' OR r.needs_review))
   AND EXISTS (SELECT FROM membership_payment_facts p WHERE p.membership_order_id=m.id AND p.fact_type='REFUND')
   AND NOT EXISTS (SELECT FROM membership_payment_facts p WHERE p.membership_order_id=m.id
      AND (repair_key IS NULL OR p.command_id IS DISTINCT FROM repair_key)
      AND (p.source_type<>'DIRECT_WECOM' OR p.fact_type NOT IN ('COLLECTION','REFUND')
        OR NOT EXISTS (SELECT FROM external_payment_matches x JOIN external_payment_bills mb ON mb.id=x.bill_id
          WHERE x.membership_payment_fact_id=p.fact_id AND mb.state='SUCCESS' AND NOT mb.needs_review AND mb.amount_minor=p.amount_minor)))
   AND m.agreed_price_minor>f.amount_minor AND m.agreed_price_minor=f.amount_minor+
      (SELECT sum(net_effect_minor) FROM membership_payment_facts WHERE membership_order_id=m.id
         AND (repair_key IS NULL OR command_id IS DISTINCT FROM repair_key))
 )
$$;
REVOKE ALL ON FUNCTION qintopia_stay_repair_eligible(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION qintopia_stay_repair_eligible(text,text,text) TO qintopia_runtime;

-- Append a separate branch to the deferred graph validator. Never reinterpret
-- a normal conversion, even if its original sale is later changed.
DO $migration$
DECLARE def text; anchor text;
BEGIN
 SELECT pg_get_functiondef(oid) INTO STRICT def FROM pg_proc
 WHERE oid='qintopia_assert_stage13_stay_conversion_command(text)'::regprocedure
 AND encode(sha256(convert_to(prosrc,'UTF8')),'hex')='9f9d7311054a9c99b68999dcd799cd662996d0496573cdd783fc747ca1466459';
 anchor := '  IF execution_state IS DISTINCT FROM ''APPLIED'' THEN';
 IF position(anchor IN def)=0 THEN RAISE EXCEPTION 'unexpected conversion guard'; END IF;
 EXECUTE replace(def,anchor,$body$
  IF execution_state='APPLIED' AND EXISTS (SELECT FROM amendments WHERE command_id=target_command_id AND payload ? 'existingMembership') THEN
    IF NOT EXISTS (
      SELECT FROM amendments a
      JOIN command_executions e ON e.id=a.command_id AND e.xmin=pg_current_xact_id()::text::xid
      JOIN staff_profile_assignments admin ON admin.subject_id=e.subject_id AND admin.property_id=e.property_id AND admin.profile='ADMIN'
      JOIN web_sessions ws ON ws.id=e.credential_id AND ws.subject_id=e.subject_id
      JOIN audit_entries audit ON audit.command_id=e.id AND audit.action=e.command_type
      JOIN command_previews p ON p.id=audit.metadata->>'previewId' AND p.status='USED' AND p.effect=a.payload
        AND p.command_type=e.command_type AND p.subject_id=e.subject_id AND p.property_id=e.property_id
      JOIN orders o ON o.id=a.order_id AND o.property_id=e.property_id AND o.version=a.new_version
      JOIN pricing_revisions rev ON rev.id=o.current_revision_id AND rev.amendment_id=a.id AND rev.current_contract_amount_minor=0
      JOIN membership_orders m ON m.id=a.payload#>>'{existingMembership,membershipOrderId}'
        AND m.member_id=o.member_id AND m.contract_id=o.member_contract_id
      JOIN stay_collection_membership_transfers t ON t.command_id=e.id AND t.order_id=o.id AND t.membership_order_id=m.id
      JOIN entitlement_ledger ledger ON ledger.command_id=e.id AND ledger.order_id=o.id AND ledger.lot_id=m.entitlement_lot_id
        AND ledger.entry_type='CONVERSION_CONSUME' AND ledger.quantity_delta=-1 AND ledger.service_date=o.arrival_date
      JOIN command_receipts receipt ON receipt.command_id=e.id AND receipt.result->>'membershipOrderId'=m.id
        AND receipt.result->>'orderId'=o.id AND receipt.result->>'remainingUnits'=(m.entitlement_units-1)::text
      WHERE a.command_id=target_command_id AND a.amendment_type=e.command_type
        AND p.normalized_input->>'existingMembershipOrderId'=m.id AND p.normalized_input->>'orderId'=o.id
        AND qintopia_has_typed_runtime_command_evidence(e.id,e.command_type,e.property_id)
        AND (SELECT count(*) FROM subject_command_grants WHERE subject_id=e.subject_id AND property_id=e.property_id
               AND command_type IN ('RECORD_MEMBERSHIP_PAYMENT','RECORD_REFUND'))=2
        AND qintopia_stay_repair_eligible(o.id,m.id,e.id)
        AND (SELECT sum(net_effect_minor) FROM membership_payment_facts WHERE membership_order_id=m.id)=m.agreed_price_minor
        AND (SELECT sum(net_effect_minor) FROM collection_facts WHERE order_id=o.id)=0
        AND (SELECT count(*) FROM amendments WHERE command_id=e.id)=1
        AND (SELECT count(*) FROM stay_collection_membership_transfers WHERE command_id=e.id)=1
        AND (SELECT count(*) FROM membership_payment_facts WHERE command_id=e.id)=1
        AND (SELECT count(*) FROM collection_facts WHERE command_id=e.id)=1
        AND (SELECT count(*) FROM entitlement_ledger WHERE command_id=e.id)=1
        AND NOT EXISTS (SELECT FROM membership_orders WHERE created_by_command_id=e.id OR activated_by_command_id=e.id)
    ) THEN RAISE EXCEPTION 'invalid existing membership transfer' USING ERRCODE='23514', CONSTRAINT='existing_membership_transfer_graph'; END IF;
    RETURN;
  END IF;
$body$ || anchor);
 SELECT pg_get_functiondef(oid) INTO STRICT def FROM pg_proc
 WHERE oid='qintopia_validate_conversion_consume_entitlement_fact()'::regprocedure
 AND encode(sha256(convert_to(prosrc,'UTF8')),'hex')='9da328e757d777ad7c36611a87a68d231d5f6fd6690f35c9d376d6517867dcaf';
 anchor := 'OR target_membership_order.activated_by_command_id IS DISTINCT FROM NEW.command_id';
 IF position(anchor IN def)=0 THEN RAISE EXCEPTION 'unexpected consumption guard'; END IF;
 EXECUTE replace(def,anchor,$body$OR (target_membership_order.activated_by_command_id IS DISTINCT FROM NEW.command_id
      AND NOT EXISTS (SELECT FROM amendments a WHERE a.command_id=NEW.command_id AND a.order_id=NEW.order_id
       AND a.amendment_type='CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP'
       AND a.payload#>>'{existingMembership,membershipOrderId}'=target_membership_order.id))$body$);
END;
$migration$;

-- A formally released allocation is history. The ordinary path still requires
-- the original single allocation; the existing-card path checks the live one.
DO $migration$
DECLARE def text; anchor text;
BEGIN
 SELECT pg_get_functiondef(oid) INTO STRICT def FROM pg_proc
 WHERE oid='qintopia_allocation_membership_guard()'::regprocedure
 AND encode(sha256(convert_to(prosrc,'UTF8')),'hex')='610535fbf284865feac8b037e829032f24fffa55b303991852d8a749b839fbf6';
 anchor := '(SELECT count(*) FROM external_payment_allocations WHERE bill_id=k)<>1';
 IF position(anchor IN def)=0 THEN RAISE EXCEPTION 'unexpected allocation guard'; END IF;
 EXECUTE replace(def,anchor,$body$((SELECT count(*) FROM external_payment_allocations WHERE bill_id=k)<>1
       AND NOT (EXISTS (SELECT FROM membership_orders m WHERE m.id=NEW.membership_order_id AND m.status='ACTIVE')
        AND qintopia_stay_repair_eligible(NEW.source_order_id,NEW.membership_order_id,NULL)))$body$);
END;
$migration$;

DO $migration$
DECLARE def text; anchor text;
BEGIN
 SELECT pg_get_functiondef(oid) INTO STRICT def FROM pg_proc
 WHERE oid='qintopia_reject_lodging_funds_after_membership_transfer()'::regprocedure
 AND encode(sha256(convert_to(prosrc,'UTF8')),'hex')='db65662dcfcffcde84fb0abc91d54a7a1b2b720b4cd42a8b34375f9499943d5e';
 anchor := 'WHERE created_by_command_id = NEW.command_id';
 IF position(anchor IN def)=0 THEN RAISE EXCEPTION 'unexpected lodging funds guard'; END IF;
 EXECUTE replace(def,anchor,$body$WHERE (created_by_command_id = NEW.command_id OR (
          execution_type='CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP' AND status='ACTIVE'
          AND EXISTS (SELECT FROM membership_payment_facts mp WHERE mp.membership_order_id=membership_orders.id
            AND mp.command_id=NEW.command_id AND mp.source_collection_fact_id=NEW.reverses_fact_id
            AND mp.source_order_id=NEW.order_id AND mp.amount_minor=NEW.amount_minor
            AND mp.source_type='STAY_COLLECTION_TRANSFER')))$body$);
END;
$migration$;

DO $migration$
DECLARE def text; anchor text;
BEGIN
 SELECT pg_get_functiondef(oid) INTO STRICT def FROM pg_proc
 WHERE oid='qintopia_protect_order_identity()'::regprocedure
 AND encode(sha256(convert_to(prosrc,'UTF8')),'hex')='4d4499b14cc8c2aa14f4c8e85b18ddcb8b22e90ad7bae6a001b2f97d658cc0e9';
 anchor := 'membership_order.created_by_command_id = execution.id
          AND membership_order.activated_by_command_id = execution.id';
 IF position(anchor IN def)=0 THEN RAISE EXCEPTION 'unexpected order identity guard'; END IF;
 EXECUTE replace(def,anchor,'((' || anchor || $body$) OR (
          execution.command_type='CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP'
          AND amendment.payload#>>'{existingMembership,membershipOrderId}'=membership_order.id
          AND EXISTS (SELECT FROM stay_collection_membership_transfers t WHERE t.order_id=NEW.id
            AND t.membership_order_id=membership_order.id AND t.command_id=execution.id)))$body$);
END;
$migration$;
