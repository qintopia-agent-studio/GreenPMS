-- Only ordinary, explicitly confirmed activation may retire the old chain.
ALTER TABLE membership_orders
  DROP CONSTRAINT membership_orders_status_check,
  DROP CONSTRAINT membership_orders_lifecycle_state_check,
  ADD CONSTRAINT membership_orders_status_check CHECK (status IN ('DRAFT','ACTIVE','VOIDED','EXHAUSTED')),
  ADD CONSTRAINT membership_orders_lifecycle_state_check CHECK (
    (status IN ('DRAFT','VOIDED') AND activated_at IS NULL AND valid_from IS NULL AND valid_until IS NULL
      AND contract_id IS NULL AND entitlement_lot_id IS NULL AND activated_by_command_id IS NULL)
    OR (status IN ('ACTIVE','VOIDED','EXHAUSTED') AND activated_at IS NOT NULL AND valid_from IS NOT NULL AND valid_until IS NOT NULL
      AND contract_id IS NOT NULL AND entitlement_lot_id IS NOT NULL AND activated_by_command_id IS NOT NULL));
ALTER TABLE member_contracts DROP CONSTRAINT member_contracts_status_check,
  ADD CONSTRAINT member_contracts_status_check CHECK (status IN ('ACTIVE','EXPIRED','VOIDED','EXHAUSTED'));
ALTER TABLE entitlement_lots DROP CONSTRAINT entitlement_lots_status_check,
  ADD CONSTRAINT entitlement_lots_status_check CHECK (status IN ('ACTIVE','VOIDED','EXHAUSTED'));

-- Extend only pinned guard bodies. Keep the existing trigger identities, ACLs and
-- every unrelated branch. All three transitions are checked again at commit.
DO $migration$
DECLARE
  guard regprocedure;
  expected text;
  addition text;
  definition text;
  retirement text := $body$
  IF OLD.status = 'ACTIVE' AND NEW.status = 'EXHAUSTED'
    AND NEW.version = OLD.version + 1
    AND to_jsonb(NEW) - 'status' - 'version' = to_jsonb(OLD) - 'status' - 'version'
  THEN
    RETURN NEW;
  END IF;
$body$;
BEGIN
  FOR guard, expected, addition IN SELECT * FROM (VALUES
    ('qintopia_protect_membership_order_identity()'::regprocedure,
     '3bb869dbdb04acce2e7e29594a965b6ed1cc00484e4d5cc7373eb5065d1a1d12', retirement),
    ('qintopia_protect_temporary_other_room_member_chain()'::regprocedure,
     'b26f75a93c4f5e0580847d61c267c72db734f1a4dc2ed7fe3590c43ff0798004',
     E'\n  IF TG_OP = ''UPDATE'' THEN\n' || retirement || E'  END IF;\n'),
    ('qintopia_guard_runtime_membership_projection_update_050()'::regprocedure,
     '226dfeeabfaa1fe8923c327e8cce680d174fba7df84bc90908d69cbdc48b6ff3',
     $body$
  IF TG_OP = 'INSERT' THEN
    RAISE EXCEPTION 'only renewal may mark a membership exhausted' USING ERRCODE = '23514';
  END IF;
  IF OLD.status = 'EXHAUSTED' THEN
    RAISE EXCEPTION 'exhausted membership history is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'EXHAUSTED' THEN
    IF OLD.status <> 'ACTIVE' OR NEW.version <> OLD.version + 1
      OR to_jsonb(NEW) - 'status' - 'version' <> to_jsonb(OLD) - 'status' - 'version'
      OR NOT EXISTS (
        SELECT 1 FROM membership_orders prior
        JOIN member_contracts c ON c.id = prior.contract_id AND c.membership_order_id = prior.id
          AND c.property_id = prior.property_id AND c.member_id = prior.member_id
        JOIN entitlement_lots l ON l.id = prior.entitlement_lot_id AND l.contract_id = c.id
        JOIN membership_orders fresh ON fresh.property_id = prior.property_id AND fresh.member_id = prior.member_id
          AND fresh.status = 'ACTIVE' AND fresh.xmin = current_xid
        JOIN member_contracts nc ON nc.id = fresh.contract_id AND nc.membership_order_id = fresh.id
          AND nc.member_id = fresh.member_id AND nc.property_id = fresh.property_id AND nc.status = 'ACTIVE' AND nc.xmin = current_xid
        JOIN entitlement_lots nl ON nl.id = fresh.entitlement_lot_id AND nl.contract_id = nc.id
          AND nl.status = 'ACTIVE' AND nl.xmin = current_xid
        JOIN audit_entries a ON a.command_id = fresh.activated_by_command_id AND a.decision = 'ALLOWED'
        JOIN command_previews p ON p.id = a.metadata->>'previewId' AND p.status = 'USED'
          AND p.command_type = 'ACTIVATE_MEMBERSHIP_ORDER' AND p.property_id = fresh.property_id
          AND p.effect->>'membershipOrderId' = fresh.id
        WHERE OLD.id = CASE TG_TABLE_NAME WHEN 'membership_orders' THEN prior.id
          WHEN 'member_contracts' THEN c.id WHEN 'entitlement_lots' THEN l.id END
          AND prior.status = 'EXHAUSTED' AND c.status = 'EXHAUSTED' AND l.status = 'EXHAUSTED'
          AND prior.xmin = current_xid AND c.xmin = current_xid AND l.xmin = current_xid
          AND p.effect->'exhaustedMembership' = jsonb_build_object(
            'orderId',prior.id,'contractId',c.id,'lotId',l.id,
            'orderVersion',prior.version-1,'contractVersion',c.version-1,'lotVersion',l.version-1)
          AND l.total_units + coalesce((SELECT sum(quantity_delta) FROM entitlement_ledger WHERE lot_id=l.id),0) = 0
          AND NOT EXISTS (SELECT 1 FROM coverage_items WHERE lot_id=l.id AND status='HELD')
          AND NOT EXISTS (
            SELECT 1 FROM orders o WHERE o.property_id = prior.property_id AND o.status = 'CHECKED_IN'
              AND (o.member_contract_id = c.id OR EXISTS (
                SELECT 1 FROM coverage_items x WHERE x.order_id = o.id AND x.lot_id = l.id AND x.status = 'CONSUMED'
              ))
          )
          AND qintopia_has_typed_runtime_command_evidence(fresh.activated_by_command_id,'ACTIVATE_MEMBERSHIP_ORDER',fresh.property_id)
      ) THEN
      RAISE EXCEPTION 'membership exhaustion requires confirmed renewal and zero unheld balance'
        USING ERRCODE = '23514', CONSTRAINT = 'membership_renewal_evidence';
    END IF;
    RETURN NEW;
  END IF;
$body$)
  ) AS patches(signature, digest, patch)
  LOOP
    SELECT pg_get_functiondef(oid) INTO STRICT definition FROM pg_proc
      WHERE oid = guard AND encode(sha256(convert_to(prosrc,'UTF8')),'hex') = expected;
    IF position(E'\nBEGIN\n' IN definition) = 0 THEN RAISE EXCEPTION 'unexpected guard %', guard; END IF;
    EXECUTE replace(definition, E'\nBEGIN\n', E'\nBEGIN\n' || addition);
  END LOOP;
END;
$migration$;

CREATE TRIGGER membership_orders_reject_exhausted_insert BEFORE INSERT ON membership_orders
FOR EACH ROW WHEN (NEW.status = 'EXHAUSTED')
EXECUTE FUNCTION qintopia_guard_runtime_membership_projection_update_050();

CREATE TRIGGER member_contracts_reject_exhausted_insert BEFORE INSERT ON member_contracts
FOR EACH ROW WHEN (NEW.status = 'EXHAUSTED')
EXECUTE FUNCTION qintopia_guard_runtime_membership_projection_update_050();

CREATE TRIGGER entitlement_lots_reject_exhausted_insert BEFORE INSERT ON entitlement_lots
FOR EACH ROW WHEN (NEW.status = 'EXHAUSTED')
EXECUTE FUNCTION qintopia_guard_runtime_membership_projection_update_050();
