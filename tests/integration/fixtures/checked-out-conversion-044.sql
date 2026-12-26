-- Synthetic revision 044 writes from the 2480420 command handlers with stable fixture IDs.
-- Replay after seedDemo, keeping each command in its own transaction for deferred guards.

-- CREATE_MEMBER
BEGIN;
INSERT INTO "command_executions" ("id", "subject_id", "credential_id", "property_id", "command_type", "idempotency_key", "request_hash", "correlation_id", "state", "completed_at")
VALUES ('command_044_1', 'subject_demo_agent', 'token_demo_write', 'prop_qintopia_demo', 'CREATE_MEMBER', 'migration-045-member-legacy-fixture', '982ae066ca64ffeec0efe696aae5f145b35bcbad22f679c4a1d87e7345d0d389', 'migration-045-member-legacy-fixture', 'EXECUTING', NULL);
INSERT INTO "members" ("id", "identity_card_number", "nickname", "full_name", "phone", "wechat")
VALUES ('member_044_1', 'MIGRATION-045-MEMBER', 'migration-045', 'Migration 045 Member', '13904500001', 'migration-045');
INSERT INTO "member_property_links" ("member_id", "property_id")
VALUES ('member_044_1', 'prop_qintopia_demo');
UPDATE "command_executions" set "state" = 'APPLIED', "completed_at" = transaction_timestamp() where "id" = 'command_044_1';
INSERT INTO "command_receipts" ("id", "command_id", "execution_status", "business_committed", "result", "error", "resource_refs", "fact_refs", "committed_at")
VALUES ('receipt_044_1', 'command_044_1', 'EXECUTED', 'true', '{"memberId":"member_044_1","memberCreated":true}', NULL, '["member_044_1"]', '[]', transaction_timestamp());
INSERT INTO "audit_entries" ("id", "subject_id", "credential_id", "action", "decision", "command_id", "correlation_id", "reason", "target_refs", "metadata")
VALUES ('audit_044_1', 'subject_demo_agent', 'token_demo_write', 'CREATE_MEMBER', 'ALLOWED', 'command_044_1', 'migration-045-member-legacy-fixture', '{"code":"STAGE47_ACCEPTANCE","note":"populated 044 to 047 migration regression"}', '["member_044_1"]', '{"effectHash":"b1360807fa2062771aca6e25af42fd33c323b94e5114b8df66fcda6b87483d0c","fixture":"legacy-044-to-047-migration"}');
COMMIT;

-- Quote
BEGIN;
INSERT INTO "quotes" ("id", "property_id", "inventory_unit_id", "stay_type", "arrival_date", "departure_date", "policy_version_id", "member_id", "member_contract_id", "requester_subject_id", "input_hash", "coverage_set", "cash_lines", "cash_remainder_minor", "current_contract_amount_minor", "currency", "expires_at")
VALUES ('quote_044_1', 'prop_qintopia_demo', 'unit_room_d_gen_01', 'CUSTOM', '2026-12-24', '2026-12-31', 'policy_qintopia_public_2026_rev561_v1', NULL, NULL, NULL, 'b1d0e72a9d69c7404f9a86e42530f26ddaf000f9df67e583bcff1d53f36492d8', '[]', '[{"lineKind":"STAY_TOTAL","arrivalDate":"2026-12-24","departureDate":"2026-12-31","inventoryUnitId":"unit_room_d_gen_01","description":"Accommodation total from locked duration band","pricingBandAnchorNights":7,"calculationSegments":[{"inventoryUnitId":"unit_room_d_gen_01","pricingProductCode":"shared_bath_single_room","arrivalDate":"2026-12-24","departureDate":"2026-12-31","nights":7,"anchorAmountMinor":59000,"numeratorMinor":413000,"denominator":7}],"amount":{"currency":"CNY","minorUnits":59000}}]', '59000', '59000', 'CNY', '2026-12-26T10:20:14.056Z');
COMMIT;

-- CREATE_ORDER
BEGIN;
INSERT INTO "inventory_room_days" ("room_id", "service_date", "whole_claim_id", "version")
VALUES ('unit_room_d_gen_01', '2026-12-24', NULL, '0') on conflict ("room_id", "service_date") do nothing;
INSERT INTO "inventory_room_days" ("room_id", "service_date", "whole_claim_id", "version")
VALUES ('unit_room_d_gen_01', '2026-12-25', NULL, '0') on conflict ("room_id", "service_date") do nothing;
INSERT INTO "inventory_room_days" ("room_id", "service_date", "whole_claim_id", "version")
VALUES ('unit_room_d_gen_01', '2026-12-26', NULL, '0') on conflict ("room_id", "service_date") do nothing;
INSERT INTO "inventory_room_days" ("room_id", "service_date", "whole_claim_id", "version")
VALUES ('unit_room_d_gen_01', '2026-12-27', NULL, '0') on conflict ("room_id", "service_date") do nothing;
INSERT INTO "inventory_room_days" ("room_id", "service_date", "whole_claim_id", "version")
VALUES ('unit_room_d_gen_01', '2026-12-28', NULL, '0') on conflict ("room_id", "service_date") do nothing;
INSERT INTO "inventory_room_days" ("room_id", "service_date", "whole_claim_id", "version")
VALUES ('unit_room_d_gen_01', '2026-12-29', NULL, '0') on conflict ("room_id", "service_date") do nothing;
INSERT INTO "inventory_room_days" ("room_id", "service_date", "whole_claim_id", "version")
VALUES ('unit_room_d_gen_01', '2026-12-30', NULL, '0') on conflict ("room_id", "service_date") do nothing;
INSERT INTO "command_executions" ("id", "subject_id", "credential_id", "property_id", "command_type", "idempotency_key", "request_hash", "correlation_id", "state", "completed_at")
VALUES ('command_044_2', 'subject_demo_agent', 'token_demo_write', 'prop_qintopia_demo', 'CREATE_ORDER', 'migration-045-order-legacy-fixture', '6f38fe499133a9d61dd4042bdac55d204b0a02f6f6fd5c1b4704e0457be1eafc', 'migration-045-order-legacy-fixture', 'EXECUTING', NULL);
INSERT INTO "orders" ("id", "property_id", "status", "stay_type", "arrival_date", "departure_date", "primary_guest_snapshot", "booking_channel_code", "channel_order_reference", "free_stay_reason", "free_stay_category_code", "pricing_policy_version_id", "member_id", "member_contract_id", "current_revision_id", "version")
VALUES ('order_044_1', 'prop_qintopia_demo', 'RESERVED', 'CUSTOM', '2026-12-24', '2026-12-31', '{"fullName":"Migration 045 Guest","nickname":"migration-045","phone":"13904500001","documentNumber":"MIGRATION-045-GUEST"}', 'WECOM', NULL, NULL, NULL, 'policy_qintopia_public_2026_rev561_v1', NULL, NULL, NULL, '1');
INSERT INTO "order_occupants" ("id", "order_id", "ordinal", "role", "full_name", "nickname", "phone", "document_number", "created_by_command_id", "created_at")
VALUES ('occupant_044_1', 'order_044_1', '1', 'PRIMARY', 'Migration 045 Guest', 'migration-045', '13904500001', 'MIGRATION-045-GUEST', 'command_044_2', transaction_timestamp());
INSERT INTO "stays" ("id", "order_id", "status")
VALUES ('stay_044_1', 'order_044_1', 'PLANNED');
INSERT INTO "amendments" ("id", "order_id", "sequence", "amendment_type", "reason_code", "reason_note", "prior_version", "new_version", "payload", "command_id")
VALUES ('amend_044_1', 'order_044_1', '1', 'CREATE_ORDER', 'CREATE_STANDARD_ORDER', '', '0', '1', '{"quoteId":"quote_044_1","inventoryUnitId":"unit_room_d_gen_01","arrivalDate":"2026-12-24","departureDate":"2026-12-31","primaryGuest":{"fullName":"Migration 045 Guest","nickname":"migration-045","phone":"13904500001","documentNumber":"MIGRATION-045-GUEST"},"occupants":[{"id":"occupant_044_1","ordinal":1,"role":"PRIMARY","fullName":"Migration 045 Guest","nickname":"migration-045","phone":"13904500001","documentNumber":"MIGRATION-045-GUEST"}],"bookingChannelCode":"WECOM","channelOrderReference":null,"freeStayReason":null,"freeStayCategoryCode":null,"pricingDecision":{"pricingBasis":"POLICY","policyBaseAmount":{"currency":"CNY","minorUnits":59000},"targetCurrentContractAmount":{"currency":"CNY","minorUnits":59000},"differenceFromPolicy":{"currency":"CNY","minorUnits":0},"manualAdjustmentMinor":0,"differenceExceedsThreshold":false,"reason":{"code":"CREATE_ORDER_POLICY_PRICE","note":""}}}', 'command_044_2');
INSERT INTO "stay_segments" ("id", "stay_id", "sequence", "inventory_unit_id", "arrival_date", "departure_date", "segment_type", "supersedes_segment_id", "amendment_id")
VALUES ('segment_044_1', 'stay_044_1', '1', 'unit_room_d_gen_01', '2026-12-24', '2026-12-31', 'INITIAL', NULL, 'amend_044_1');
INSERT INTO "pricing_revisions" ("id", "order_id", "revision_no", "amendment_id", "policy_version_id", "arrival_date", "departure_date", "coverage_set", "cash_lines", "policy_base_amount_minor", "pricing_basis", "manual_adjustment_minor", "current_contract_amount_minor", "currency")
VALUES ('revision_044_1', 'order_044_1', '1', 'amend_044_1', 'policy_qintopia_public_2026_rev561_v1', '2026-12-24', '2026-12-31', '[]', '[{"lineKind":"STAY_TOTAL","arrivalDate":"2026-12-24","departureDate":"2026-12-31","inventoryUnitId":"unit_room_d_gen_01","description":"Accommodation total from locked duration band","pricingBandAnchorNights":7,"calculationSegments":[{"inventoryUnitId":"unit_room_d_gen_01","pricingProductCode":"shared_bath_single_room","arrivalDate":"2026-12-24","departureDate":"2026-12-31","nights":7,"anchorAmountMinor":59000,"numeratorMinor":413000,"denominator":7}],"amount":{"currency":"CNY","minorUnits":59000}}]', '59000', 'POLICY', '0', '59000', 'CNY');
UPDATE "orders" set "current_revision_id" = 'revision_044_1' where "id" = 'order_044_1';
INSERT INTO "inventory_claims" ("id", "property_id", "room_id", "inventory_unit_id", "service_date", "source_type", "source_id", "active", "released_at")
VALUES ('claim_044_1', 'prop_qintopia_demo', 'unit_room_d_gen_01', 'unit_room_d_gen_01', '2026-12-24', 'ORDER_SEGMENT', 'segment_044_1', 'true', NULL);
UPDATE "inventory_room_days" set "whole_claim_id" = 'claim_044_1', "version" = version + 1, "updated_at" = transaction_timestamp() where "room_id" = 'unit_room_d_gen_01' and "service_date" = '2026-12-24';
INSERT INTO "inventory_claims" ("id", "property_id", "room_id", "inventory_unit_id", "service_date", "source_type", "source_id", "active", "released_at")
VALUES ('claim_044_2', 'prop_qintopia_demo', 'unit_room_d_gen_01', 'unit_room_d_gen_01', '2026-12-25', 'ORDER_SEGMENT', 'segment_044_1', 'true', NULL);
UPDATE "inventory_room_days" set "whole_claim_id" = 'claim_044_2', "version" = version + 1, "updated_at" = transaction_timestamp() where "room_id" = 'unit_room_d_gen_01' and "service_date" = '2026-12-25';
INSERT INTO "inventory_claims" ("id", "property_id", "room_id", "inventory_unit_id", "service_date", "source_type", "source_id", "active", "released_at")
VALUES ('claim_044_3', 'prop_qintopia_demo', 'unit_room_d_gen_01', 'unit_room_d_gen_01', '2026-12-26', 'ORDER_SEGMENT', 'segment_044_1', 'true', NULL);
UPDATE "inventory_room_days" set "whole_claim_id" = 'claim_044_3', "version" = version + 1, "updated_at" = transaction_timestamp() where "room_id" = 'unit_room_d_gen_01' and "service_date" = '2026-12-26';
INSERT INTO "inventory_claims" ("id", "property_id", "room_id", "inventory_unit_id", "service_date", "source_type", "source_id", "active", "released_at")
VALUES ('claim_044_4', 'prop_qintopia_demo', 'unit_room_d_gen_01', 'unit_room_d_gen_01', '2026-12-27', 'ORDER_SEGMENT', 'segment_044_1', 'true', NULL);
UPDATE "inventory_room_days" set "whole_claim_id" = 'claim_044_4', "version" = version + 1, "updated_at" = transaction_timestamp() where "room_id" = 'unit_room_d_gen_01' and "service_date" = '2026-12-27';
INSERT INTO "inventory_claims" ("id", "property_id", "room_id", "inventory_unit_id", "service_date", "source_type", "source_id", "active", "released_at")
VALUES ('claim_044_5', 'prop_qintopia_demo', 'unit_room_d_gen_01', 'unit_room_d_gen_01', '2026-12-28', 'ORDER_SEGMENT', 'segment_044_1', 'true', NULL);
UPDATE "inventory_room_days" set "whole_claim_id" = 'claim_044_5', "version" = version + 1, "updated_at" = transaction_timestamp() where "room_id" = 'unit_room_d_gen_01' and "service_date" = '2026-12-28';
INSERT INTO "inventory_claims" ("id", "property_id", "room_id", "inventory_unit_id", "service_date", "source_type", "source_id", "active", "released_at")
VALUES ('claim_044_6', 'prop_qintopia_demo', 'unit_room_d_gen_01', 'unit_room_d_gen_01', '2026-12-29', 'ORDER_SEGMENT', 'segment_044_1', 'true', NULL);
UPDATE "inventory_room_days" set "whole_claim_id" = 'claim_044_6', "version" = version + 1, "updated_at" = transaction_timestamp() where "room_id" = 'unit_room_d_gen_01' and "service_date" = '2026-12-29';
INSERT INTO "inventory_claims" ("id", "property_id", "room_id", "inventory_unit_id", "service_date", "source_type", "source_id", "active", "released_at")
VALUES ('claim_044_7', 'prop_qintopia_demo', 'unit_room_d_gen_01', 'unit_room_d_gen_01', '2026-12-30', 'ORDER_SEGMENT', 'segment_044_1', 'true', NULL);
UPDATE "inventory_room_days" set "whole_claim_id" = 'claim_044_7', "version" = version + 1, "updated_at" = transaction_timestamp() where "room_id" = 'unit_room_d_gen_01' and "service_date" = '2026-12-30';
UPDATE "command_executions" set "state" = 'APPLIED', "completed_at" = transaction_timestamp() where "id" = 'command_044_2';
INSERT INTO "command_receipts" ("id", "command_id", "execution_status", "business_committed", "result", "error", "resource_refs", "fact_refs", "committed_at")
VALUES ('receipt_044_2', 'command_044_2', 'EXECUTED', 'true', '{"orderId":"order_044_1","stayId":"stay_044_1","segmentId":"segment_044_1","pricingRevisionId":"revision_044_1","primaryGuest":{"fullName":"Migration 045 Guest","nickname":"migration-045","phone":"13904500001","documentNumber":"MIGRATION-045-GUEST"},"occupants":[{"id":"occupant_044_1","orderId":"order_044_1","ordinal":1,"role":"PRIMARY","fullName":"Migration 045 Guest","nickname":"migration-045","phone":"13904500001","documentNumber":"MIGRATION-045-GUEST","createdAt":"2026-12-26T10:05:14.065Z"}],"bookingChannelCode":"WECOM","channelOrderReference":null,"freeStayReason":null,"freeStayCategoryCode":null,"pricingPolicyVersionId":"policy_qintopia_public_2026_rev561_v1","pricingDecision":{"pricingBasis":"POLICY","policyBaseAmount":{"currency":"CNY","minorUnits":59000},"targetCurrentContractAmount":{"currency":"CNY","minorUnits":59000},"differenceFromPolicy":{"currency":"CNY","minorUnits":0},"manualAdjustmentMinor":0,"differenceExceedsThreshold":false,"reason":{"code":"CREATE_ORDER_POLICY_PRICE","note":""}}}', NULL, '["order_044_1","stay_044_1","segment_044_1","revision_044_1","occupant_044_1"]', '[]', transaction_timestamp());
INSERT INTO "audit_entries" ("id", "subject_id", "credential_id", "action", "decision", "command_id", "correlation_id", "reason", "target_refs", "metadata")
VALUES ('audit_044_2', 'subject_demo_agent', 'token_demo_write', 'CREATE_ORDER', 'ALLOWED', 'command_044_2', 'migration-045-order-legacy-fixture', '{"code":"CREATE_STANDARD_ORDER","note":""}', '["order_044_1","stay_044_1","segment_044_1","revision_044_1","occupant_044_1"]', '{"effectHash":"ab22f0744af4ce06de1bebabfad6fe83c493d572cd135c9400618944081d0bb9","fixture":"legacy-044-to-047-migration"}');
COMMIT;

-- CHECK_IN
BEGIN;
INSERT INTO "command_executions" ("id", "subject_id", "credential_id", "property_id", "command_type", "idempotency_key", "request_hash", "correlation_id", "state", "completed_at")
VALUES ('command_044_3', 'subject_demo_agent', 'token_demo_write', 'prop_qintopia_demo', 'CHECK_IN', 'migration-045-checkin-legacy-fixture', '9c21cf8aa362b18a98b53a670b72cf33c80a4c40fac0b9b7d756c41705c46a71', 'migration-045-checkin-legacy-fixture', 'EXECUTING', NULL);
INSERT INTO "amendments" ("id", "order_id", "sequence", "amendment_type", "reason_code", "reason_note", "prior_version", "new_version", "payload", "command_id", "created_at")
VALUES ('amend_044_2', 'order_044_1', '2', 'CHECK_IN', 'STAGE47_ACCEPTANCE', 'populated 044 to 047 migration regression', '1', '2', '{"orderId":"order_044_1","fromStatus":"RESERVED","toStatus":"CHECKED_IN","inventoryUnitId":"unit_room_d_gen_01","businessDate":"2026-12-24","effectiveDate":"2026-12-24","recordingMode":"ON_SCHEDULE","entitlementTransition":{"from":"HELD","to":"CONSUMED","coverageCount":0}}', 'command_044_3', greatest(
      transaction_timestamp(),
      coalesce(
        (select max(created_at) from amendments where order_id = 'order_044_1'),
        '-infinity'::timestamptz
      )
    ));
UPDATE "orders" set "status" = 'CHECKED_IN', "version" = '2', "updated_at" = transaction_timestamp() where "id" = 'order_044_1';
UPDATE "stays" set "status" = 'IN_HOUSE' where "id" = 'stay_044_1';
UPDATE "command_executions" set "state" = 'APPLIED', "completed_at" = transaction_timestamp() where "id" = 'command_044_3';
INSERT INTO "command_receipts" ("id", "command_id", "execution_status", "business_committed", "result", "error", "resource_refs", "fact_refs", "committed_at")
VALUES ('receipt_044_3', 'command_044_3', 'EXECUTED', 'true', '{"orderId":"order_044_1","amendmentId":"amend_044_2","status":"CHECKED_IN","entitlementTransition":{"from":"HELD","to":"CONSUMED","coverageCount":0},"fulfillmentTiming":{"effectiveDate":"2026-12-24","recordedBusinessDate":"2026-12-24","recordingMode":"ON_SCHEDULE"}}', NULL, '["order_044_1","amend_044_2"]', '[]', transaction_timestamp());
INSERT INTO "audit_entries" ("id", "subject_id", "credential_id", "action", "decision", "command_id", "correlation_id", "reason", "target_refs", "metadata")
VALUES ('audit_044_3', 'subject_demo_agent', 'token_demo_write', 'CHECK_IN', 'ALLOWED', 'command_044_3', 'migration-045-checkin-legacy-fixture', '{"code":"STAGE47_ACCEPTANCE","note":"populated 044 to 047 migration regression"}', '["order_044_1","amend_044_2"]', '{"effectHash":"66c5cc012b2ab76c5088c65d60dd5b5cdabd2bf6a8fd98984e994d76baeaa6e2","fixture":"legacy-044-to-047-migration"}');
COMMIT;

-- CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP
BEGIN;
INSERT INTO "command_executions" ("id", "subject_id", "credential_id", "property_id", "command_type", "idempotency_key", "request_hash", "correlation_id", "state", "completed_at")
VALUES ('command_044_4', 'subject_demo_agent', 'token_demo_write', 'prop_qintopia_demo', 'CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP', 'migration-045-conversion-legacy-fixture', 'bab8a1669e908ba01eed289cada64c80c0ded7636e07c06d13520a84c9856cd1', 'migration-045-conversion-legacy-fixture', 'EXECUTING', NULL);
INSERT INTO "membership_orders" ("id", "property_id", "member_id", "product_id", "product_code", "product_version", "product_name", "listed_price_minor", "agreed_price_minor", "price_adjustment_minor", "price_adjustment_reason", "currency", "entitlement_unit_kind", "entitlement_units", "allowed_room_type_code", "allowed_inventory_kind", "status", "activated_at", "valid_from", "valid_until", "contract_id", "entitlement_lot_id", "version", "created_by_command_id", "activated_by_command_id")
VALUES ('membership_order_044_1', 'prop_qintopia_demo', 'member_044_1', 'membership_product_shared_bath_single_v1', 'SHARED_BATH_SINGLE_30', '1', '公卫单人间会员', '162000', '162000', '0', NULL, 'CNY', 'ROOM_NIGHT', '30', 'shared_bath_single', 'ROOM', 'DRAFT', NULL, NULL, NULL, NULL, NULL, '1', 'command_044_4', NULL);
INSERT INTO "membership_payment_facts" ("fact_id", "membership_order_id", "fact_type", "amount_minor", "net_effect_minor", "currency", "transaction_reference", "corrects_fact_id", "reverses_fact_id", "note", "command_id")
VALUES ('membership_payment_044_1', 'membership_order_044_1', 'COLLECTION', '162000', '162000', 'CNY', 'WX-MIGRATION-045-DIRECT', NULL, NULL, '', 'command_044_4');
INSERT INTO "member_contracts" ("id", "property_id", "member_id", "member_name", "status", "valid_from", "valid_until", "version", "membership_order_id")
VALUES ('contract_044_1', 'prop_qintopia_demo', 'member_044_1', 'Migration 045 Member', 'ACTIVE', '2026-12-26', '2027-12-26', '1', 'membership_order_044_1');
INSERT INTO "entitlement_lots" ("id", "contract_id", "unit_kind", "total_units", "expires_on", "version")
VALUES ('lot_044_1', 'contract_044_1', 'ROOM_NIGHT', '30', '2027-12-26', '1');
UPDATE "membership_orders" set "status" = 'ACTIVE', "activated_at" = transaction_timestamp(), "valid_from" = '2026-12-26', "valid_until" = '2027-12-26', "contract_id" = 'contract_044_1', "entitlement_lot_id" = 'lot_044_1', "version" = version + 1, "activated_by_command_id" = 'command_044_4', "updated_at" = transaction_timestamp() where "id" = 'membership_order_044_1' and "status" = 'DRAFT' returning "id";
INSERT INTO "amendments" ("id", "order_id", "sequence", "amendment_type", "reason_code", "reason_note", "prior_version", "new_version", "payload", "command_id", "created_at")
VALUES ('amend_044_3', 'order_044_1', '3', 'CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP', 'STAGE47_ACCEPTANCE', 'populated 044 to 047 migration regression', '2', '3', '{"operation":"CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP","orderId":"order_044_1","stayId":"stay_044_1","primaryOccupant":{"fullName":"Migration 045 Guest","nickname":"migration-045","phone":"13904500001"},"member":{"memberId":"member_044_1","fullName":"Migration 045 Member","phone":"13904500001"},"product":{"productId":"membership_product_shared_bath_single_v1","code":"SHARED_BATH_SINGLE_30","version":1,"name":"公卫单人间会员","entitlementUnitKind":"ROOM_NIGHT","entitlementUnits":30,"allowedRoomTypeCode":"shared_bath_single","allowedInventoryKind":"ROOM"},"transfer":{"collections":[],"total":{"currency":"CNY","minorUnits":0}},"membershipPricing":{"listedPrice":{"currency":"CNY","minorUnits":162000},"agreedPrice":{"currency":"CNY","minorUnits":162000},"adjustment":{"currency":"CNY","minorUnits":0},"adjustmentReason":null},"remainingPayment":{"amount":{"currency":"CNY","minorUnits":162000},"transactionReference":"WX-MIGRATION-045-DIRECT","note":""},"entitlement":{"entitlementUnitKind":"ROOM_NIGHT","entitlementUnits":30,"consumedUnits":7,"remainingUnits":23,"serviceDates":["2026-12-24","2026-12-25","2026-12-26","2026-12-27","2026-12-28","2026-12-29","2026-12-30"],"validFrom":"2026-12-26","validUntil":"2027-12-26"},"before":{"currentContractAmount":{"currency":"CNY","minorUnits":59000},"netRecordedCollection":{"currency":"CNY","minorUnits":0}},"pricingDecision":{"pricingBasis":"MEMBER_ENTITLEMENT","policyBaseAmount":{"currency":"CNY","minorUnits":0},"targetCurrentContractAmount":{"currency":"CNY","minorUnits":0},"differenceFromPolicy":{"currency":"CNY","minorUnits":0},"manualAdjustmentMinor":0,"differenceExceedsThreshold":false,"reason":{"code":"STAY_COLLECTION_TO_MEMBERSHIP","note":"升级会员，住宿金额归零"}},"pricing":{"coverageSet":[],"cashLines":[],"cashRemainder":{"currency":"CNY","minorUnits":0},"currentContractAmount":{"currency":"CNY","minorUnits":0}}}', 'command_044_4', greatest(
      transaction_timestamp(),
      coalesce(
        (select max(created_at) from amendments where order_id = 'order_044_1'),
        '-infinity'::timestamptz
      )
    ));
INSERT INTO "pricing_revisions" ("id", "order_id", "revision_no", "amendment_id", "policy_version_id", "arrival_date", "departure_date", "coverage_set", "cash_lines", "policy_base_amount_minor", "pricing_basis", "manual_adjustment_minor", "current_contract_amount_minor", "currency")
VALUES ('revision_044_2', 'order_044_1', '2', 'amend_044_3', 'policy_qintopia_public_2026_rev561_v1', '2026-12-24', '2026-12-31', '[]', '[]', '0', 'MEMBER_ENTITLEMENT', '0', '0', 'CNY');
UPDATE "orders" set "current_revision_id" = 'revision_044_2', "member_id" = 'member_044_1', "member_contract_id" = 'contract_044_1', "version" = '3', "updated_at" = transaction_timestamp() where "id" = 'order_044_1';
INSERT INTO "coverage_items" ("id", "order_id", "contract_id", "lot_id", "inventory_unit_id", "service_date", "unit_kind", "status", "held_by_revision_id")
VALUES ('coverage_044_1', 'order_044_1', 'contract_044_1', 'lot_044_1', 'unit_room_d_gen_01', '2026-12-24', 'ROOM_NIGHT', 'CONSUMED', 'revision_044_2');
INSERT INTO "entitlement_ledger" ("fact_id", "lot_id", "entry_type", "quantity_delta", "service_date", "order_id", "coverage_id", "reason", "command_id")
VALUES ('fact_044_1', 'lot_044_1', 'CONVERSION_CONSUME', '-1', '2026-12-24', 'order_044_1', 'coverage_044_1', 'STAY_COLLECTION_TO_MEMBERSHIP_CONSUMED', 'command_044_4');
INSERT INTO "coverage_items" ("id", "order_id", "contract_id", "lot_id", "inventory_unit_id", "service_date", "unit_kind", "status", "held_by_revision_id")
VALUES ('coverage_044_2', 'order_044_1', 'contract_044_1', 'lot_044_1', 'unit_room_d_gen_01', '2026-12-25', 'ROOM_NIGHT', 'CONSUMED', 'revision_044_2');
INSERT INTO "entitlement_ledger" ("fact_id", "lot_id", "entry_type", "quantity_delta", "service_date", "order_id", "coverage_id", "reason", "command_id")
VALUES ('fact_044_2', 'lot_044_1', 'CONVERSION_CONSUME', '-1', '2026-12-25', 'order_044_1', 'coverage_044_2', 'STAY_COLLECTION_TO_MEMBERSHIP_CONSUMED', 'command_044_4');
INSERT INTO "coverage_items" ("id", "order_id", "contract_id", "lot_id", "inventory_unit_id", "service_date", "unit_kind", "status", "held_by_revision_id")
VALUES ('coverage_044_3', 'order_044_1', 'contract_044_1', 'lot_044_1', 'unit_room_d_gen_01', '2026-12-26', 'ROOM_NIGHT', 'CONSUMED', 'revision_044_2');
INSERT INTO "entitlement_ledger" ("fact_id", "lot_id", "entry_type", "quantity_delta", "service_date", "order_id", "coverage_id", "reason", "command_id")
VALUES ('fact_044_3', 'lot_044_1', 'CONVERSION_CONSUME', '-1', '2026-12-26', 'order_044_1', 'coverage_044_3', 'STAY_COLLECTION_TO_MEMBERSHIP_CONSUMED', 'command_044_4');
INSERT INTO "coverage_items" ("id", "order_id", "contract_id", "lot_id", "inventory_unit_id", "service_date", "unit_kind", "status", "held_by_revision_id")
VALUES ('coverage_044_4', 'order_044_1', 'contract_044_1', 'lot_044_1', 'unit_room_d_gen_01', '2026-12-27', 'ROOM_NIGHT', 'CONSUMED', 'revision_044_2');
INSERT INTO "entitlement_ledger" ("fact_id", "lot_id", "entry_type", "quantity_delta", "service_date", "order_id", "coverage_id", "reason", "command_id")
VALUES ('fact_044_4', 'lot_044_1', 'CONVERSION_CONSUME', '-1', '2026-12-27', 'order_044_1', 'coverage_044_4', 'STAY_COLLECTION_TO_MEMBERSHIP_CONSUMED', 'command_044_4');
INSERT INTO "coverage_items" ("id", "order_id", "contract_id", "lot_id", "inventory_unit_id", "service_date", "unit_kind", "status", "held_by_revision_id")
VALUES ('coverage_044_5', 'order_044_1', 'contract_044_1', 'lot_044_1', 'unit_room_d_gen_01', '2026-12-28', 'ROOM_NIGHT', 'CONSUMED', 'revision_044_2');
INSERT INTO "entitlement_ledger" ("fact_id", "lot_id", "entry_type", "quantity_delta", "service_date", "order_id", "coverage_id", "reason", "command_id")
VALUES ('fact_044_5', 'lot_044_1', 'CONVERSION_CONSUME', '-1', '2026-12-28', 'order_044_1', 'coverage_044_5', 'STAY_COLLECTION_TO_MEMBERSHIP_CONSUMED', 'command_044_4');
INSERT INTO "coverage_items" ("id", "order_id", "contract_id", "lot_id", "inventory_unit_id", "service_date", "unit_kind", "status", "held_by_revision_id")
VALUES ('coverage_044_6', 'order_044_1', 'contract_044_1', 'lot_044_1', 'unit_room_d_gen_01', '2026-12-29', 'ROOM_NIGHT', 'CONSUMED', 'revision_044_2');
INSERT INTO "entitlement_ledger" ("fact_id", "lot_id", "entry_type", "quantity_delta", "service_date", "order_id", "coverage_id", "reason", "command_id")
VALUES ('fact_044_6', 'lot_044_1', 'CONVERSION_CONSUME', '-1', '2026-12-29', 'order_044_1', 'coverage_044_6', 'STAY_COLLECTION_TO_MEMBERSHIP_CONSUMED', 'command_044_4');
INSERT INTO "coverage_items" ("id", "order_id", "contract_id", "lot_id", "inventory_unit_id", "service_date", "unit_kind", "status", "held_by_revision_id")
VALUES ('coverage_044_7', 'order_044_1', 'contract_044_1', 'lot_044_1', 'unit_room_d_gen_01', '2026-12-30', 'ROOM_NIGHT', 'CONSUMED', 'revision_044_2');
INSERT INTO "entitlement_ledger" ("fact_id", "lot_id", "entry_type", "quantity_delta", "service_date", "order_id", "coverage_id", "reason", "command_id")
VALUES ('fact_044_7', 'lot_044_1', 'CONVERSION_CONSUME', '-1', '2026-12-30', 'order_044_1', 'coverage_044_7', 'STAY_COLLECTION_TO_MEMBERSHIP_CONSUMED', 'command_044_4');
UPDATE "member_contracts" set "version" = version + 1 where "id" = 'contract_044_1';
UPDATE "entitlement_lots" set "version" = version + 1 where "id" in ('lot_044_1');
UPDATE "command_executions" set "state" = 'APPLIED', "completed_at" = transaction_timestamp() where "id" = 'command_044_4';
INSERT INTO "command_receipts" ("id", "command_id", "execution_status", "business_committed", "result", "error", "resource_refs", "fact_refs", "committed_at")
VALUES ('receipt_044_4', 'command_044_4', 'EXECUTED', 'true', '{"orderId":"order_044_1","memberId":"member_044_1","amendmentId":"amend_044_3","pricingRevisionId":"revision_044_2","membershipOrderId":"membership_order_044_1","status":"ACTIVE","contractId":"contract_044_1","entitlementLotId":"lot_044_1","transferredCollectionFactIds":[],"lodgingReversalFactIds":[],"membershipPaymentFactIds":["membership_payment_044_1"],"transferIds":[],"conversionMode":"IN_HOUSE","conversionCoverageIds":["coverage_044_1","coverage_044_2","coverage_044_3","coverage_044_4","coverage_044_5","coverage_044_6","coverage_044_7"],"conversionLedgerFactIds":["fact_044_1","fact_044_2","fact_044_3","fact_044_4","fact_044_5","fact_044_6","fact_044_7"],"transferredAmount":{"currency":"CNY","minorUnits":0},"membershipAgreedPrice":{"currency":"CNY","minorUnits":162000},"remainingPaymentAmount":{"currency":"CNY","minorUnits":162000},"entitlementUnitKind":"ROOM_NIGHT","convertedUnits":7,"remainingUnits":23}', NULL, '["order_044_1","amend_044_3","revision_044_2","membership_order_044_1","contract_044_1","lot_044_1","coverage_044_1","coverage_044_2","coverage_044_3","coverage_044_4","coverage_044_5","coverage_044_6","coverage_044_7"]', '["membership_payment_044_1","fact_044_1","fact_044_2","fact_044_3","fact_044_4","fact_044_5","fact_044_6","fact_044_7"]', transaction_timestamp());
INSERT INTO "audit_entries" ("id", "subject_id", "credential_id", "action", "decision", "command_id", "correlation_id", "reason", "target_refs", "metadata")
VALUES ('audit_044_4', 'subject_demo_agent', 'token_demo_write', 'CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP', 'ALLOWED', 'command_044_4', 'migration-045-conversion-legacy-fixture', '{"code":"STAGE47_ACCEPTANCE","note":"populated 044 to 047 migration regression"}', '["order_044_1","amend_044_3","revision_044_2","membership_order_044_1","contract_044_1","lot_044_1","coverage_044_1","coverage_044_2","coverage_044_3","coverage_044_4","coverage_044_5","coverage_044_6","coverage_044_7"]', '{"effectHash":"5f0e4719ab59505026faeb701cca73fb5e7c5ce71bdc54cd8df27160f10df5e6","fixture":"legacy-044-to-047-migration"}');
COMMIT;
INSERT INTO "inventory_room_days" ("room_id", "service_date", "whole_claim_id", "version")
VALUES ('unit_room_d_gen_01', '2026-12-30', NULL, '0') on conflict ("room_id", "service_date") do nothing;
INSERT INTO "command_executions" ("id", "subject_id", "credential_id", "property_id", "command_type", "idempotency_key", "request_hash", "correlation_id", "state", "completed_at")
VALUES ('command_044_5', 'subject_demo_agent', 'token_demo_write', 'prop_qintopia_demo', 'CHECK_OUT', 'migration-045-checkout-legacy-fixture', 'b703d65cc143493ce45363d5236e8d5c39daae17eeba7ae28bad51f9d173e5aa', 'migration-045-checkout-legacy-fixture', 'EXECUTING', NULL);
INSERT INTO "amendments" ("id", "order_id", "sequence", "amendment_type", "reason_code", "reason_note", "prior_version", "new_version", "payload", "command_id", "created_at")
VALUES ('amend_044_4', 'order_044_1', '4', 'CHECK_OUT', 'STAGE47_ACCEPTANCE', 'populated 044 to 047 migration regression', '3', '4', '{"orderId":"order_044_1","fromStatus":"CHECKED_IN","toStatus":"CHECKED_OUT","inventoryUnitId":"unit_room_d_gen_01","businessDate":"2026-12-31","effectiveDate":"2026-12-31","recordingMode":"ON_SCHEDULE","amounts":{"currentContractAmount":{"currency":"CNY","minorUnits":0},"netRecordedCollection":{"currency":"CNY","minorUnits":0},"collectionDifference":{"currency":"CNY","minorUnits":0},"refundReferenceAmount":{"currency":"CNY","minorUnits":0}}}', 'command_044_5', greatest(
      transaction_timestamp(),
      coalesce(
        (select max(created_at) from amendments where order_id = 'order_044_1'),
        '-infinity'::timestamptz
      )
    ));
UPDATE "inventory_room_days" set "whole_claim_id" = NULL, "version" = version + 1, "updated_at" = transaction_timestamp() where "room_id" = 'unit_room_d_gen_01' and "service_date" = '2026-12-24' and "whole_claim_id" = 'claim_044_1';
UPDATE "inventory_claims" set "active" = 'false', "released_at" = transaction_timestamp() where "id" = 'claim_044_1' and "active" = 'true';
UPDATE "inventory_room_days" set "whole_claim_id" = NULL, "version" = version + 1, "updated_at" = transaction_timestamp() where "room_id" = 'unit_room_d_gen_01' and "service_date" = '2026-12-25' and "whole_claim_id" = 'claim_044_2';
UPDATE "inventory_claims" set "active" = 'false', "released_at" = transaction_timestamp() where "id" = 'claim_044_2' and "active" = 'true';
UPDATE "inventory_room_days" set "whole_claim_id" = NULL, "version" = version + 1, "updated_at" = transaction_timestamp() where "room_id" = 'unit_room_d_gen_01' and "service_date" = '2026-12-26' and "whole_claim_id" = 'claim_044_3';
UPDATE "inventory_claims" set "active" = 'false', "released_at" = transaction_timestamp() where "id" = 'claim_044_3' and "active" = 'true';
UPDATE "inventory_room_days" set "whole_claim_id" = NULL, "version" = version + 1, "updated_at" = transaction_timestamp() where "room_id" = 'unit_room_d_gen_01' and "service_date" = '2026-12-27' and "whole_claim_id" = 'claim_044_4';
UPDATE "inventory_claims" set "active" = 'false', "released_at" = transaction_timestamp() where "id" = 'claim_044_4' and "active" = 'true';
UPDATE "inventory_room_days" set "whole_claim_id" = NULL, "version" = version + 1, "updated_at" = transaction_timestamp() where "room_id" = 'unit_room_d_gen_01' and "service_date" = '2026-12-28' and "whole_claim_id" = 'claim_044_5';
UPDATE "inventory_claims" set "active" = 'false', "released_at" = transaction_timestamp() where "id" = 'claim_044_5' and "active" = 'true';
UPDATE "inventory_room_days" set "whole_claim_id" = NULL, "version" = version + 1, "updated_at" = transaction_timestamp() where "room_id" = 'unit_room_d_gen_01' and "service_date" = '2026-12-29' and "whole_claim_id" = 'claim_044_6';
UPDATE "inventory_claims" set "active" = 'false', "released_at" = transaction_timestamp() where "id" = 'claim_044_6' and "active" = 'true';
UPDATE "inventory_room_days" set "whole_claim_id" = NULL, "version" = version + 1, "updated_at" = transaction_timestamp() where "room_id" = 'unit_room_d_gen_01' and "service_date" = '2026-12-30' and "whole_claim_id" = 'claim_044_7';
UPDATE "inventory_claims" set "active" = 'false', "released_at" = transaction_timestamp() where "id" = 'claim_044_7' and "active" = 'true';
UPDATE "orders" set "status" = 'CHECKED_OUT', "version" = '4', "updated_at" = transaction_timestamp() where "id" = 'order_044_1';
UPDATE "stays" set "status" = 'COMPLETED' where "id" = 'stay_044_1';
UPDATE "command_executions" set "state" = 'APPLIED', "completed_at" = transaction_timestamp() where "id" = 'command_044_5';
INSERT INTO "command_receipts" ("id", "command_id", "execution_status", "business_committed", "result", "error", "resource_refs", "fact_refs", "committed_at")
VALUES ('receipt_044_5', 'command_044_5', 'EXECUTED', 'true', '{"orderId":"order_044_1","amendmentId":"amend_044_4","status":"CHECKED_OUT","fulfillmentTiming":{"effectiveDate":"2026-12-31","recordedBusinessDate":"2026-12-31","recordingMode":"ON_SCHEDULE"}}', NULL, '["order_044_1","amend_044_4"]', '[]', transaction_timestamp());
INSERT INTO "audit_entries" ("id", "subject_id", "credential_id", "action", "decision", "command_id", "correlation_id", "reason", "target_refs", "metadata")
VALUES ('audit_044_5', 'subject_demo_agent', 'token_demo_write', 'CHECK_OUT', 'ALLOWED', 'command_044_5', 'migration-045-checkout-legacy-fixture', '{"code":"STAGE47_ACCEPTANCE","note":"populated 044 to 047 migration regression"}', '["order_044_1","amend_044_4"]', '{"effectHash":"03abd479d83a8a151bd9759c93597d6fb6b148b2f95ac7b101d9b16b8c9c4c6c","fixture":"legacy-044-to-047-migration"}');
COMMIT;
