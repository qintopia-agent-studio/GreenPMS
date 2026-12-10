-- 不回写既有冲销、匹配或分配；替换原函数以保留其所有者与执行权限。
CREATE OR REPLACE FUNCTION public.qintopia_link_historical_external_payment(bill_key text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE bill external_payment_bills%ROWTYPE; candidates jsonb; candidate jsonb; candidate_count integer; property_key text;
BEGIN
  -- 直接调用也遵循同步与订单确认的锁序：先门店，再流水；等锁后重新读。
  SELECT property_id INTO STRICT property_key FROM external_payment_bills WHERE id=bill_key;
  PERFORM pg_advisory_xact_lock(hashtextextended('payment-allocation:'||property_key,0));
  SELECT * INTO STRICT bill FROM external_payment_bills WHERE id=bill_key AND property_id=property_key FOR UPDATE;
  IF EXISTS(SELECT 1 FROM external_payment_matches WHERE bill_id=bill_key) THEN RETURN 1; END IF;
  IF bill.state <> 'SUCCESS' OR bill.amount_minor IS NULL THEN RETURN 0; END IF;
  IF bill.kind='REFUND' AND EXISTS (
    SELECT 1 FROM collection_facts f JOIN orders o ON o.id=f.order_id
    JOIN collection_facts original ON original.fact_id=f.references_fact_id
    WHERE o.property_id=bill.property_id AND f.fact_type='REFUND' AND f.method='WECOM'
      AND f.amount_minor=bill.amount_minor AND f.refund_reference IS NULL
      AND original.transaction_reference=bill.transaction_id
  ) THEN
    UPDATE external_payment_bills SET needs_review=true WHERE id=bill_key;
    RETURN 2;
  END IF;
  SELECT COALESCE(jsonb_agg(to_jsonb(candidate_rows)), '[]'::jsonb) INTO candidates FROM (
    SELECT f.fact_id, 'LODGING' AS target FROM collection_facts f JOIN orders o ON o.id=f.order_id
    LEFT JOIN collection_facts original ON original.fact_id=f.references_fact_id
    WHERE o.property_id=bill.property_id AND f.method='WECOM' AND f.fact_type=bill.kind
      AND f.amount_minor=bill.amount_minor AND f.currency='CNY'
      AND ((bill.kind='COLLECTION' AND f.transaction_reference=bill.reference)
        OR (bill.kind='REFUND' AND original.transaction_reference=bill.transaction_id
          AND (f.refund_reference=bill.reference OR f.refund_reference IS NULL)))
    UNION ALL
    SELECT f.fact_id, 'MEMBERSHIP' FROM membership_payment_facts f JOIN membership_orders o ON o.id=f.membership_order_id
    WHERE bill.kind='COLLECTION' AND o.property_id=bill.property_id AND f.fact_type='COLLECTION'
      AND f.source_type='DIRECT_WECOM' AND f.transaction_reference=bill.reference
      AND f.amount_minor=bill.amount_minor AND f.currency='CNY'
  ) candidate_rows;
  candidate_count := jsonb_array_length(candidates);
  IF candidate_count=1 THEN
    candidate := candidates->0;
    IF EXISTS(SELECT 1 FROM external_payment_matches WHERE collection_fact_id=candidate->>'fact_id'
      OR membership_payment_fact_id=candidate->>'fact_id') THEN
      UPDATE external_payment_bills SET needs_review=true WHERE id=bill_key;
      RETURN 2;
    END IF;
    -- 保留 060 对歧义、旧退款和会员的处理；只拦住原本即将自动关联的单一住宿候选。
    IF candidate->>'target'='LODGING' AND EXISTS (
      SELECT 1 FROM collection_facts reversal
      JOIN command_receipts receipt ON receipt.command_id=reversal.command_id
      WHERE reversal.reverses_fact_id=candidate->>'fact_id' AND reversal.fact_type='REVERSAL'
        AND receipt.business_committed AND receipt.execution_status='EXECUTED'
        AND receipt.result->>'factId'=reversal.fact_id AND receipt.result->>'matchOutcome'='ORDER_ONLY'
    ) THEN RETURN 0; END IF;
    INSERT INTO external_payment_matches(bill_id,collection_fact_id,membership_payment_fact_id,origin)
      VALUES(bill_key,CASE WHEN candidate->>'target'='LODGING' THEN candidate->>'fact_id' END,
        CASE WHEN candidate->>'target'='MEMBERSHIP' THEN candidate->>'fact_id' END,'HISTORICAL_LINK');
  ELSIF candidate_count>1 THEN
    UPDATE external_payment_bills SET needs_review=true WHERE id=bill_key;
  END IF;
  RETURN candidate_count;
END;
$$;
