-- A separately sold card with no refunds. At commit exclude only the new
-- command's own facts, whose shape and cardinality are checked below.
CREATE FUNCTION qintopia_upgrade_repair_eligible(stay_key text, card_key text, repair_key text)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $$
 SELECT EXISTS (
  SELECT FROM orders o JOIN stays s ON s.order_id=o.id
  JOIN membership_orders m ON m.property_id=o.property_id AND m.id=card_key
  JOIN members guest ON guest.id=m.member_id AND guest.deleted_at IS NULL
  JOIN active_order_occupants occupant ON occupant.order_id=o.id AND occupant.role='PRIMARY'
  LEFT JOIN LATERAL (SELECT * FROM order_occupant_corrections x WHERE x.occupant_id=occupant.id
                     ORDER BY sequence DESC LIMIT 1) fix ON true
  JOIN member_contracts c ON c.id=m.contract_id AND c.membership_order_id=m.id AND c.member_id=m.member_id
   AND c.property_id=m.property_id AND c.valid_from=m.valid_from AND c.valid_until=m.valid_until
  JOIN entitlement_lots l ON l.id=m.entitlement_lot_id AND l.contract_id=c.id AND l.expires_on=m.valid_until
   AND l.unit_kind=m.entitlement_unit_kind AND l.total_units=m.entitlement_units
  JOIN collection_facts f ON f.order_id=o.id AND f.fact_type='COLLECTION' AND f.method='WECOM'
   AND f.net_effect_minor=f.amount_minor AND f.amount_minor>0 AND f.currency=m.currency
  JOIN external_payment_allocations a ON a.collection_fact_id=f.fact_id AND a.amount_minor=f.amount_minor
  JOIN external_payment_bills b ON b.id=a.bill_id AND b.kind='COLLECTION' AND b.property_id=o.property_id
   AND b.reference=f.transaction_reference AND b.amount_minor=a.amount_minor AND b.state='SUCCESS' AND NOT b.needs_review
  JOIN external_payment_sources src ON src.id=b.source_id AND src.enabled AND b.occurred_at>=src.matching_since
  WHERE o.id=stay_key AND o.status='CHECKED_OUT' AND s.status='COMPLETED' AND o.booking_channel_code='WECOM'
   AND o.stay_type<>'FREE' AND o.departure_date-o.arrival_date BETWEEN 1 AND m.entitlement_units
   AND o.departure_date-1 <= (o.arrival_date+m.validity_period::interval)::date
   AND (repair_key IS NOT NULL OR (o.member_id IS NULL AND o.member_contract_id IS NULL))
   AND (SELECT count(*) FROM active_order_occupants WHERE order_id=o.id)=1
   AND (CASE WHEN fix.id IS NULL THEN occupant.phone ELSE fix.corrected_phone END)=guest.phone
   AND (guest.identity_card_number IS NULL OR COALESCE(CASE WHEN fix.id IS NULL THEN occupant.document_number
       ELSE fix.corrected_document_number END,guest.identity_card_number)=guest.identity_card_number)
   AND (SELECT count(*) FROM stay_segments seg WHERE seg.stay_id=s.id)=1
   AND EXISTS (SELECT FROM stay_segments seg JOIN inventory_units u ON u.id=seg.inventory_unit_id
      WHERE seg.stay_id=s.id AND seg.arrival_date=o.arrival_date AND seg.departure_date=o.departure_date
      AND u.kind=m.allowed_inventory_kind AND u.room_type_code=ANY(COALESCE(m.allowed_room_type_codes,ARRAY[m.allowed_room_type_code])))
   AND m.status='ACTIVE' AND c.status='ACTIVE' AND l.status='ACTIVE'
   AND m.price_adjustment_minor=0 AND m.valid_from>=o.arrival_date
   AND EXISTS (SELECT FROM command_executions WHERE id=m.created_by_command_id AND command_type='CREATE_MEMBERSHIP_ORDER' AND state='APPLIED')
   AND EXISTS (SELECT FROM command_executions WHERE id=m.activated_by_command_id AND command_type='ACTIVATE_MEMBERSHIP_ORDER' AND state='APPLIED')
   AND NOT EXISTS (SELECT FROM coverage_items WHERE lot_id=l.id OR order_id=o.id)
   AND NOT EXISTS (SELECT FROM entitlement_ledger WHERE (lot_id=l.id OR order_id=o.id) AND (repair_key IS NULL OR command_id IS DISTINCT FROM repair_key))
   AND NOT EXISTS (SELECT FROM stay_collection_membership_transfers WHERE (membership_order_id=m.id OR order_id=o.id)
      AND (repair_key IS NULL OR command_id IS DISTINCT FROM repair_key))
   AND NOT EXISTS (SELECT FROM retained_funds WHERE source_fact_id=f.fact_id OR bill_id=b.id)
   AND NOT EXISTS (SELECT FROM collection_facts x WHERE x.order_id=o.id AND x.fact_id<>f.fact_id
      AND (repair_key IS NULL OR x.command_id IS DISTINCT FROM repair_key))
   AND NOT EXISTS (SELECT FROM external_payment_allocation_releases WHERE allocation_id=a.id)
   AND NOT EXISTS (SELECT FROM external_payment_allocations x WHERE x.bill_id=b.id AND x.id<>a.id
      AND NOT EXISTS (SELECT FROM external_payment_allocation_releases y WHERE y.allocation_id=x.id))
   AND NOT EXISTS (SELECT FROM external_payment_bills r WHERE r.source_id=b.source_id AND r.merchant_id=b.merchant_id
      AND r.kind='REFUND' AND r.transaction_id=b.reference AND (r.state<>'CLOSED' OR r.needs_review))
   AND NOT EXISTS (SELECT FROM membership_payment_facts p WHERE p.membership_order_id=m.id
      AND (repair_key IS NULL OR p.command_id IS DISTINCT FROM repair_key)
      AND (p.source_type<>'DIRECT_WECOM' OR p.fact_type<>'COLLECTION' OR p.net_effect_minor<>p.amount_minor
        OR p.currency<>m.currency OR NOT EXISTS (
          SELECT FROM external_payment_matches x JOIN external_payment_bills mb ON mb.id=x.bill_id
          JOIN external_payment_sources ms ON ms.id=mb.source_id AND ms.enabled AND mb.occurred_at>=ms.matching_since
          WHERE x.membership_payment_fact_id=p.fact_id AND mb.state='SUCCESS' AND NOT mb.needs_review
            AND mb.kind='COLLECTION' AND mb.reference=p.transaction_reference AND mb.property_id=m.property_id
            AND mb.amount_minor=p.amount_minor AND mb.id<>b.id
            AND NOT EXISTS (SELECT FROM external_payment_bills r WHERE r.source_id=mb.source_id AND r.merchant_id=mb.merchant_id
              AND r.kind='REFUND' AND r.transaction_id=mb.reference AND (r.state<>'CLOSED' OR r.needs_review)))))
   AND m.agreed_price_minor>f.amount_minor AND m.agreed_price_minor=f.amount_minor+
      (SELECT sum(net_effect_minor) FROM membership_payment_facts WHERE membership_order_id=m.id
         AND (repair_key IS NULL OR command_id IS DISTINCT FROM repair_key))
 )
$$;
REVOKE ALL ON FUNCTION qintopia_upgrade_repair_eligible(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION qintopia_upgrade_repair_eligible(text,text,text) TO qintopia_runtime;

DO $migration$
DECLARE def text; anchor text;
BEGIN
 SELECT pg_get_functiondef(oid) INTO STRICT def FROM pg_proc
 WHERE oid='qintopia_protect_membership_order_identity()'::regprocedure
 AND encode(sha256(convert_to(prosrc,'UTF8')),'hex')='afc02b87ccc7766aa71543baae8252bf85fdddbb5a7eaa6a1d26b62d0dba9876';
 anchor := '  IF OLD.status = ''ACTIVE'' AND NEW IS DISTINCT FROM OLD THEN';
 IF position(anchor IN def)=0 THEN RAISE EXCEPTION 'unexpected membership identity guard'; END IF;
 EXECUTE replace(def,anchor,anchor || $body$
    IF NEW.version=OLD.version+1 AND OLD.valid_from>=NEW.valid_from
      AND to_jsonb(NEW)-ARRAY['valid_from','valid_until','version','updated_at'] =
          to_jsonb(OLD)-ARRAY['valid_from','valid_until','version','updated_at']
      AND EXISTS (SELECT FROM amendments a JOIN command_executions e ON e.id=a.command_id
        WHERE a.xmin=current_xid AND e.xmin=current_xid AND e.state='EXECUTING'
          AND e.command_type='CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP' AND a.amendment_type=e.command_type
          AND a.payload#>>'{existingMembership,membershipOrderId}'=OLD.id
          AND a.payload#>>'{existingMembership,originalValidFrom}'=OLD.valid_from::text
          AND a.payload#>>'{existingMembership,originalValidUntil}'=OLD.valid_until::text
          AND a.payload#>>'{entitlement,validFrom}'=NEW.valid_from::text
          AND a.payload#>>'{entitlement,validUntil}'=NEW.valid_until::text)
    THEN RETURN NEW; END IF;
$body$);

 SELECT pg_get_functiondef(oid) INTO STRICT def FROM pg_proc
 WHERE oid='qintopia_guard_runtime_membership_projection_update_050()'::regprocedure
 AND encode(sha256(convert_to(prosrc,'UTF8')),'hex')='877765706797c2712c2b3714cdb9857bc03cf2228f3f2527b93882e0c8a10db2';
 anchor := '  IF current_user IS DISTINCT FROM ''qintopia_runtime''';
 IF position(anchor IN def)=0 THEN RAISE EXCEPTION 'unexpected projection guard'; END IF;
 EXECUTE replace(def,anchor,$body$
  IF OLD.status='ACTIVE' AND NEW.version=OLD.version+1
    AND to_jsonb(NEW)-ARRAY['valid_from','valid_until','expires_on','version','updated_at'] =
        to_jsonb(OLD)-ARRAY['valid_from','valid_until','expires_on','version','updated_at']
    AND EXISTS (
      SELECT FROM amendments a JOIN command_executions e ON e.id=a.command_id
      WHERE a.xmin=current_xid AND e.xmin=current_xid AND e.state='APPLIED'
        AND e.command_type='CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP' AND a.amendment_type=e.command_type
        AND qintopia_has_typed_runtime_command_evidence(e.id,e.command_type,e.property_id)
        AND OLD.id=CASE TG_TABLE_NAME WHEN 'membership_orders' THEN a.payload#>>'{existingMembership,membershipOrderId}'
          WHEN 'member_contracts' THEN a.payload#>>'{existingMembership,contractId}'
          WHEN 'entitlement_lots' THEN a.payload#>>'{existingMembership,entitlementLotId}' END
        AND (TG_TABLE_NAME='entitlement_lots' OR (to_jsonb(OLD)->>'valid_from'=a.payload#>>'{existingMembership,originalValidFrom}'
          AND to_jsonb(NEW)->>'valid_from'=a.payload#>>'{entitlement,validFrom}'))
        AND COALESCE(to_jsonb(OLD)->>'valid_until',to_jsonb(OLD)->>'expires_on')=a.payload#>>'{existingMembership,originalValidUntil}'
        AND COALESCE(to_jsonb(NEW)->>'valid_until',to_jsonb(NEW)->>'expires_on')=a.payload#>>'{entitlement,validUntil}'
    ) THEN RETURN NEW; END IF;
$body$ || anchor);

 SELECT pg_get_functiondef(oid) INTO STRICT def FROM pg_proc
 WHERE oid='qintopia_allocation_membership_guard()'::regprocedure
 AND encode(sha256(convert_to(prosrc,'UTF8')),'hex')='98f0eaf166f1222317db674e3efc5a12e25dd1e6309b0afd50fb0c368bd5edcb';
 anchor := 'qintopia_stay_repair_eligible(NEW.source_order_id,NEW.membership_order_id,NULL)';
 IF position(anchor IN def)=0 THEN RAISE EXCEPTION 'unexpected allocation guard'; END IF;
 EXECUTE replace(def,anchor,'('||anchor||' OR qintopia_upgrade_repair_eligible(NEW.source_order_id,NEW.membership_order_id,NULL))');

 SELECT pg_get_functiondef(oid) INTO STRICT def FROM pg_proc
 WHERE oid='qintopia_assert_stage13_stay_conversion_command(text)'::regprocedure
 AND encode(sha256(convert_to(prosrc,'UTF8')),'hex')='ffc4b3bb6db8bb8af6b4386dc044b4a1273cc896768390e93546c525e86d3d51';
 anchor := '        AND qintopia_stay_repair_eligible(o.id,m.id,e.id)';
 IF position(anchor IN def)=0 THEN RAISE EXCEPTION 'unexpected stay repair guard'; END IF;
 -- Reuse the 094 administrator, preview, payment, reversal and receipt checks.
 def := replace(def,'(m.entitlement_units-1)::text','(m.entitlement_units-(o.departure_date-o.arrival_date))::text');
 def := replace(def,'(SELECT count(*) FROM entitlement_ledger WHERE command_id=e.id)=1',
   '(SELECT count(*) FROM entitlement_ledger WHERE command_id=e.id)=o.departure_date-o.arrival_date');
 EXECUTE replace(def,anchor,$body$
        AND CASE WHEN p.normalized_input->'repairFromFirstNight'='true'::jsonb THEN
          qintopia_upgrade_repair_eligible(o.id,m.id,e.id)
          AND m.xmin=e.xmin AND m.valid_from=o.arrival_date AND m.valid_until=(o.arrival_date+m.validity_period::interval)::date
          AND m.valid_until>=(p.basis_versions->>'businessDate')::date
          AND m.version=(p.basis_versions->>'existingOrderVersion')::integer+1
          AND a.payload#>>'{existingMembership,contractId}'=m.contract_id
          AND a.payload#>>'{existingMembership,entitlementLotId}'=m.entitlement_lot_id
          AND a.payload#>>'{entitlement,validFrom}'=m.valid_from::text
          AND a.payload#>>'{entitlement,validUntil}'=m.valid_until::text
          AND a.payload#>>'{entitlement,consumedUnits}'=(o.departure_date-o.arrival_date)::text
          AND a.payload#>>'{entitlement,remainingUnits}'=receipt.result->>'remainingUnits'
          AND EXISTS (SELECT FROM member_contracts c JOIN entitlement_lots l ON l.contract_id=c.id
            WHERE c.id=m.contract_id AND l.id=m.entitlement_lot_id AND c.xmin=e.xmin AND l.xmin=e.xmin
              AND p.basis_versions#>'{membership,contracts}' @> jsonb_build_array(jsonb_build_object('id',c.id,'version',c.version-1))
              AND p.basis_versions#>'{membership,lots}' @> jsonb_build_array(jsonb_build_object('id',l.id,'version',l.version-1)))
          AND NOT EXISTS (SELECT FROM generate_series(0,o.departure_date-o.arrival_date-1) AS nights(i)
            WHERE a.payload#>'{entitlement,serviceDates}'->>i IS DISTINCT FROM (o.arrival_date+i)::text
               OR NOT EXISTS (SELECT FROM entitlement_ledger x WHERE x.command_id=e.id AND x.lot_id=m.entitlement_lot_id
                 AND x.order_id=o.id AND x.entry_type='CONVERSION_CONSUME' AND x.quantity_delta=-1
                 AND x.coverage_id IS NULL AND x.service_date=o.arrival_date+i))
        ELSE NOT (a.payload->'existingMembership' ? 'originalValidFrom') AND qintopia_stay_repair_eligible(o.id,m.id,e.id) END
$body$);
END;
$migration$;
