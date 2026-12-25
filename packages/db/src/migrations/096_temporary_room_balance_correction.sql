-- Extend the pinned 052/092 guard without replacing its lifecycle or renewal rules.
DO $migration$
DECLARE
  definition text;
  correction text := $body$
        UNION ALL
        SELECT ledger.entry_type, execution.command_type
        FROM entitlement_ledger ledger
        JOIN entitlement_lots lot ON lot.id = ledger.lot_id
        JOIN command_executions execution ON execution.id = ledger.command_id
        WHERE (CASE WHEN TG_TABLE_NAME = 'member_contracts' THEN lot.contract_id ELSE lot.id END) = OLD.id AND ledger.xmin = current_xid AND ledger.entry_type = 'ADJUST'
          AND execution.command_type = 'CORRECT_MEMBER_ENTITLEMENT_BALANCE'
          AND execution.state = 'EXECUTING' AND execution.xmin = current_xid
$body$;
BEGIN
  SELECT pg_get_functiondef(oid) INTO STRICT definition FROM pg_proc
  WHERE oid = 'qintopia_protect_temporary_other_room_member_chain()'::regprocedure
    AND encode(sha256(convert_to(prosrc,'UTF8')),'hex') = '87e5cdf6bb40d74f6b2f24854fb6f9728c89381733063b0acde21bd74f608ca6';

  -- Only the matching contract and Lot may advance, once each under the original locks.
  definition := replace(definition, E'\n      )\n      SELECT EXISTS (SELECT 1 FROM eligible_evidence),',
    correction
    || E'      )\n      SELECT EXISTS (SELECT 1 FROM eligible_evidence),');

  definition := replace(definition, $old$  IF source_referenced
    AND NEW.entry_type NOT IN$old$, $new$
  IF TG_WHEN = 'AFTER' THEN
    -- Confirmation writes the receipt, audit and used preview after the ledger row.
    IF source_referenced AND NOT EXISTS (
      SELECT 1 FROM entitlement_lots l
      JOIN member_contracts c ON c.id = l.contract_id
      JOIN command_executions e ON e.id = NEW.command_id
      JOIN audit_entries a ON a.command_id = e.id AND a.decision = 'ALLOWED'
      JOIN command_previews p ON p.id = a.metadata->>'previewId'
        AND p.subject_id = e.subject_id AND p.property_id = c.property_id
        AND p.command_type = e.command_type AND p.status = 'USED' AND p.xmin = current_xid
        AND p.effect_hash = a.metadata->>'effectHash'
      JOIN command_receipts r ON r.command_id = e.id AND r.fact_refs = jsonb_build_array(NEW.fact_id)
      WHERE l.id = NEW.lot_id AND l.status = 'ACTIVE' AND c.status = 'ACTIVE'
        AND l.xmin = current_xid AND c.xmin = current_xid
        AND l.version = (p.basis_versions->>'lotVersion')::bigint + 1
        AND c.version = (p.basis_versions->>'contractVersion')::bigint + 1
        AND p.effect->>'contractId' = c.id AND p.effect->>'entitlementLotId' = l.id
        AND p.effect->>'adjustmentReason' = NEW.reason AND p.effect->>'quantityDelta' = NEW.quantity_delta::text
        AND r.result->>'adjustmentFactId' = NEW.fact_id AND r.result->>'entitlementLotId' = l.id
        AND r.result->>'quantityDelta' = NEW.quantity_delta::text
        AND r.result->>'availableBefore' = p.effect->>'availableBefore'
        AND r.result->>'availableAfter' = p.effect->>'availableAfter'
        AND (p.effect->>'availableAfter')::bigint = (p.effect->>'availableBefore')::bigint + NEW.quantity_delta
        AND (p.effect->>'availableAfter')::bigint = l.total_units +
          (SELECT sum(quantity_delta) FROM entitlement_ledger WHERE lot_id = l.id)
        AND qintopia_has_typed_runtime_command_evidence(e.id,'CORRECT_MEMBER_ENTITLEMENT_BALANCE',c.property_id)
    ) THEN
      RAISE EXCEPTION 'temporary room balance correction requires matching confirmation'
        USING ERRCODE = '23514', CONSTRAINT = 'temporary_other_room_member_chain_closed';
    END IF;
    RETURN NEW;
  END IF;
  IF source_referenced AND NEW.entry_type = 'ADJUST' AND NEW.order_id IS NULL
    AND NEW.coverage_id IS NULL AND NEW.service_date IS NULL AND NEW.quantity_delta <> 0
    AND EXISTS (SELECT 1 FROM command_executions e WHERE e.id = NEW.command_id
      AND e.command_type = 'CORRECT_MEMBER_ENTITLEMENT_BALANCE' AND e.state = 'EXECUTING' AND e.xmin = current_xid)
  THEN
    RETURN NEW;
  END IF;
  IF source_referenced
    AND NEW.entry_type NOT IN$new$);
  EXECUTE definition;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc WHERE oid = 'qintopia_protect_temporary_other_room_member_chain()'::regprocedure
      AND encode(sha256(convert_to(prosrc,'UTF8')),'hex') = 'e34750bfb1dac4f0bc6457fc83fe95f490f319810300dad59fe27dfc9dda1b43'
  ) THEN
    RAISE EXCEPTION 'temporary room balance guard was not installed as reviewed';
  END IF;
END;
$migration$;

CREATE CONSTRAINT TRIGGER entitlement_ledger_confirm_temporary_balance
AFTER INSERT ON entitlement_ledger DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (NEW.entry_type = 'ADJUST')
EXECUTE FUNCTION qintopia_protect_temporary_other_room_member_chain();
