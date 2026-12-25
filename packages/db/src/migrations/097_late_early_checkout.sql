-- Extend the existing shortening guards without replacing their pricing,
-- inventory, entitlement, and command-completeness checks.
DO $late$
DECLARE
  definition text;
  prior text;
BEGIN
  SELECT pg_get_functiondef(oid), encode(sha256(convert_to(prosrc,'UTF8')), 'hex')
    INTO STRICT definition, prior FROM pg_proc
    WHERE oid = 'qintopia_validate_stage10_pricing_revision()'::regprocedure;
  IF prior <> '64211610721e98ff379fde70151f897cb09aa5302d8283f3414a0d7814bdb8a8' THEN
    RAISE EXCEPTION 'unexpected shortening pricing guard before 097';
  END IF;
  EXECUTE replace(definition, $old$    OR business_date >= before_departure
    OR after_departure < business_date
    OR (change_amendment.payload ->> 'completionMode' = 'EARLY_CHECK_OUT' AND after_departure IS DISTINCT FROM business_date)$old$,
$new$    OR (after_departure < business_date AND (
      target_order.booking_channel_code IS DISTINCT FROM 'WECOM'
      OR target_order.stay_type = 'FREE'
      OR target_order.member_id IS NOT NULL OR target_order.member_contract_id IS NOT NULL
      OR change_amendment.payload ->> 'businessDate' IS DISTINCT FROM business_date::text
    ))
    OR (change_amendment.payload ->> 'completionMode' = 'EARLY_CHECK_OUT' AND after_departure > business_date)$new$);

  SELECT pg_get_functiondef(oid), encode(sha256(convert_to(prosrc,'UTF8')), 'hex')
    INTO STRICT definition, prior FROM pg_proc
    WHERE oid = 'qintopia_assert_stage10_shorten_combination(text)'::regprocedure;
  IF prior <> 'a9ea4fc40b6f4e204db8b9c9ec05869b493f5220c389bbd6443ee355cc30db4b' THEN
    RAISE EXCEPTION 'unexpected shortening combination guard before 097';
  END IF;
  -- Count only already effective moves that the proposed stay would erase.
  definition := replace(definition, 'AND service_date >= business_date',
    'AND service_date >= after_departure AND service_date < business_date');
  definition := replace(definition, 'future_transition_count', 'removed_past_transition_count');
  EXECUTE replace(definition, $old$      OR checkout_amendment.payload ->> 'businessDate' IS DISTINCT FROM after_departure::text
      OR checkout_amendment.payload ->> 'recordingMode' IS DISTINCT FROM 'ON_SCHEDULE'$old$,
$new$      OR after_departure > business_date
      OR checkout_amendment.payload ->> 'businessDate' IS DISTINCT FROM business_date::text
      OR checkout_amendment.payload ->> 'recordingMode' IS DISTINCT FROM
        (CASE WHEN after_departure < business_date THEN 'LATE_RECORDED' ELSE 'ON_SCHEDULE' END)
      OR removed_past_transition_count <> 0$new$);
  IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')), 'hex') FROM pg_proc
        WHERE oid = 'qintopia_validate_stage10_pricing_revision()'::regprocedure)
      IS DISTINCT FROM 'eb6986ad33d01bd33809c7b5c7ef6d582859114e94339af7a449121e15e8b111'
    OR (SELECT encode(sha256(convert_to(prosrc,'UTF8')), 'hex') FROM pg_proc
        WHERE oid = 'qintopia_assert_stage10_shorten_combination(text)'::regprocedure)
      IS DISTINCT FROM 'd2016b663205a80b2b0cc6cb211bfb7e1e41834c6c0d71ba8533388e56a8689d' THEN
    RAISE EXCEPTION 'migration 097 did not install the expected shortening guards';
  END IF;
END;
$late$;
