-- Separate opt-in capability. Signing a new Token or rotating a narrower Token
-- is a normal PMS operation. This migration grants no existing Token a new ceiling.
LOCK TABLE command_catalog, staff_command_profile_catalog, subject_command_grants IN SHARE ROW EXCLUSIVE MODE;
INSERT INTO command_catalog(command_type, command_class) VALUES
  ('MANAGE_WECHAT_BOOKINGS','HUMAN_COMMAND'),
  ('MANAGE_WECHAT_BINDINGS','HUMAN_COMMAND'),
  ('RECONCILE_ORIGINAL_BILL','HUMAN_COMMAND'),
  ('DELETE_MEMBER','HUMAN_COMMAND'),
  ('MANAGE_MEMBER_NOTIFICATIONS','HUMAN_COMMAND'),
  ('REPAIR_EXISTING_MEMBERSHIP','HUMAN_COMMAND');
DO $$ DECLARE definition text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO STRICT definition FROM pg_constraint
  WHERE conrelid = 'subject_command_grants'::regclass AND conname = 'subject_command_grants_human_exact_check';
  IF position('''CORRECT_ORDER_OCCUPANT''::text' IN definition) = 0 THEN RAISE EXCEPTION 'catalog grant constraint not recognized'; END IF;
  definition := replace(definition, '''CORRECT_ORDER_OCCUPANT''::text', '''CORRECT_ORDER_OCCUPANT''::text, ''MANAGE_WECHAT_BOOKINGS''::text, ''MANAGE_WECHAT_BINDINGS''::text, ''RECONCILE_ORIGINAL_BILL''::text, ''DELETE_MEMBER''::text, ''MANAGE_MEMBER_NOTIFICATIONS''::text, ''REPAIR_EXISTING_MEMBERSHIP''::text');
  ALTER TABLE subject_command_grants DROP CONSTRAINT subject_command_grants_human_exact_check;
  EXECUTE 'ALTER TABLE subject_command_grants ADD CONSTRAINT subject_command_grants_human_exact_check ' || definition;
END $$;
-- The catalog permits explicit issuance. Effective rights require a separate
-- token_command_ceilings row created by the normal issuance command.
UPDATE staff_command_profile_catalog SET token_default=true
 WHERE profile='ADMIN' AND command_type IN ('MANAGE_ROOM_CATALOG','MANAGE_MEMBERSHIP_CATALOG');
INSERT INTO staff_command_profile_catalog(profile,command_type,token_default) VALUES
  ('STAFF','MANAGE_WECHAT_BOOKINGS',true),
  ('STAFF','MANAGE_WECHAT_BINDINGS',true),
  ('STAFF','RECONCILE_ORIGINAL_BILL',true),
  ('ADMIN','MANAGE_WECHAT_BOOKINGS',true),
  ('ADMIN','MANAGE_WECHAT_BINDINGS',true),
  ('ADMIN','RECONCILE_ORIGINAL_BILL',true),
  ('ADMIN','DELETE_MEMBER',true),
  ('ADMIN','MANAGE_MEMBER_NOTIFICATIONS',true),
  ('ADMIN','REPAIR_EXISTING_MEMBERSHIP',true);
INSERT INTO subject_command_grants(subject_id,property_id,command_type)
SELECT a.subject_id,a.property_id,c.command_type FROM staff_profile_assignments a
 JOIN staff_command_profile_catalog c USING(profile)
 WHERE c.command_type IN ('MANAGE_WECHAT_BOOKINGS','MANAGE_WECHAT_BINDINGS','RECONCILE_ORIGINAL_BILL',
   'DELETE_MEMBER','MANAGE_MEMBER_NOTIFICATIONS','REPAIR_EXISTING_MEMBERSHIP')
 ON CONFLICT DO NOTHING;
UPDATE staff_profile_reconciliation_state SET projection_hash = (
  SELECT encode(sha256(convert_to(COALESCE(string_agg(row_value, E'\n' ORDER BY row_value), ''), 'UTF8')), 'hex')
  FROM (
    SELECT format('A|%s|%s|%s', subject_id, property_id, profile) AS row_value FROM staff_profile_assignments
    UNION ALL SELECT format('G|%s|%s|%s', subject_id, property_id, command_type) FROM subject_command_grants
  ) AS projection
), reconciled_by = current_user, reconciled_at = now() WHERE singleton;


-- Patch only known definitions, preserving ownership, ACL and all business checks.
DO $migration$
DECLARE def text; prior text;
BEGIN
  SELECT pg_get_functiondef(oid),encode(sha256(convert_to(prosrc,'UTF8')),'hex') INTO STRICT def,prior
    FROM pg_proc WHERE oid='qintopia_apply_room_catalog(text,jsonb,text)'::regprocedure;
  IF prior <> 'b264c78496af279f37ca7c5a71bf950ef5cb678df0bb37ff8cea0e3762655676' THEN RAISE EXCEPTION 'unexpected qintopia_apply_room_catalog(text,jsonb,text)'; END IF;
  def := replace(def,$old$    OR NOT EXISTS (SELECT 1 FROM web_sessions WHERE id = execution.credential_id
      AND subject_id = execution.subject_id AND revoked_at IS NULL AND expires_at > clock_timestamp())$old$,$new$$new$);
  def := replace(def,$old$    JOIN web_sessions AS session$old$,$new$    LEFT JOIN web_sessions AS session$new$);
  def := replace(def,$old$AND session.revoked_at IS NULL AND session.expires_at > clock_timestamp()$old$,$new$AND ((session.revoked_at IS NULL AND session.expires_at > clock_timestamp()) OR EXISTS (
       SELECT FROM api_tokens tok JOIN token_command_ceilings lim ON lim.token_id=tok.id
       WHERE tok.id=execution.credential_id AND tok.subject_id=execution.subject_id
         AND tok.property_scope=execution.property_id AND tok.access_ceiling='WRITE'
         AND tok.revoked_at IS NULL AND tok.replaced_by_id IS NULL AND tok.expires_at>clock_timestamp()
         AND lim.command_type=execution.command_type))$new$);
  EXECUTE def;

  SELECT pg_get_functiondef(oid),encode(sha256(convert_to(prosrc,'UTF8')),'hex') INTO STRICT def,prior
    FROM pg_proc WHERE oid='qintopia_apply_membership_catalog(text,jsonb,text)'::regprocedure;
  IF prior <> 'bdac43627f76b7d3836ab38ba7fda35214963d87b79d1d3fb9b3ac2c09c3ad7c' THEN RAISE EXCEPTION 'unexpected qintopia_apply_membership_catalog(text,jsonb,text)'; END IF;
  def := replace(def,$old$    JOIN web_sessions w$old$,$new$    LEFT JOIN web_sessions w$new$);
  def := replace(def,$old$AND w.revoked_at IS NULL AND w.expires_at > clock_timestamp()$old$,$new$AND ((w.revoked_at IS NULL AND w.expires_at > clock_timestamp()) OR EXISTS (
       SELECT FROM api_tokens tok JOIN token_command_ceilings lim ON lim.token_id=tok.id
       WHERE tok.id=execution.credential_id AND tok.subject_id=execution.subject_id
         AND tok.property_scope=execution.property_id AND tok.access_ceiling='WRITE'
         AND tok.revoked_at IS NULL AND tok.replaced_by_id IS NULL AND tok.expires_at>clock_timestamp()
         AND lim.command_type=execution.command_type))$new$);
  EXECUTE def;

  SELECT pg_get_functiondef(oid),encode(sha256(convert_to(prosrc,'UTF8')),'hex') INTO STRICT def,prior
    FROM pg_proc WHERE oid='qintopia_assert_stage13_stay_conversion_command(text)'::regprocedure;
  IF prior <> 'f44a2a8d386a7f0f94ac9c7aebcc333d3927510e553a5f9a55b6e49b01f4651d' THEN RAISE EXCEPTION 'unexpected qintopia_assert_stage13_stay_conversion_command(text)'; END IF;
  def := replace(def,$old$JOIN web_sessions ws ON ws.id=e.credential_id AND ws.subject_id=e.subject_id$old$,$new$JOIN subjects u ON u.id=e.subject_id AND u.status='ACTIVE'
      JOIN subject_property_grants g ON g.subject_id=u.id AND g.property_id=e.property_id AND g.access_level='WRITE'
      LEFT JOIN web_sessions ws ON ws.id=e.credential_id AND ws.subject_id=e.subject_id$new$);
  def := replace(def,$old$WHERE a.command_id=target_command_id AND a.amendment_type=e.command_type
        AND p.normalized_input$old$,$new$WHERE a.command_id=target_command_id AND a.amendment_type=e.command_type
        AND ((ws.revoked_at IS NULL AND ws.expires_at>clock_timestamp()) OR
          (SELECT count(*) FROM api_tokens tok JOIN token_command_ceilings lim ON lim.token_id=tok.id
            WHERE tok.id=e.credential_id AND tok.subject_id=e.subject_id AND tok.property_scope=e.property_id
              AND tok.access_ceiling='WRITE' AND tok.revoked_at IS NULL AND tok.replaced_by_id IS NULL
              AND tok.expires_at>clock_timestamp() AND lim.command_type IN
                (e.command_type,'REPAIR_EXISTING_MEMBERSHIP','RECORD_MEMBERSHIP_PAYMENT','RECORD_REFUND'))=4)
        AND p.normalized_input$new$);
  EXECUTE def;

  SELECT pg_get_functiondef(oid),encode(sha256(convert_to(prosrc,'UTF8')),'hex') INTO STRICT def,prior
    FROM pg_proc WHERE oid='qintopia_manage_account(text,text,text,text,text,text,text,text,jsonb)'::regprocedure;
  IF prior <> '2733c974f0f544fd3c4689d0e01777e262aa6007484f3d00d9b085016310736e' THEN RAISE EXCEPTION 'unexpected qintopia_manage_account(text,text,text,text,text,text,text,text,jsonb)'; END IF;
  def := replace(def,$old$OR actor.status <> 'ACTIVE' OR NOT EXISTS ($old$,$new$OR actor.status <> 'ACTIVE' OR NOT (EXISTS ($new$);
  def := replace(def,$old$  ) THEN
    RAISE EXCEPTION 'MANAGEMENT_SESSION'$old$,$new$  ) OR (operation IS NOT DISTINCT FROM 'DELETE_MEMBER' AND EXISTS (
    SELECT FROM api_tokens t JOIN token_command_ceilings c ON c.token_id=t.id
    WHERE t.subject_id=actor_id AND t.id=session_id AND t.property_scope=target_property
      AND t.secret_hash=encode(sha256(convert_to(session_hash,'UTF8')),'hex')
      AND t.access_ceiling='WRITE' AND t.expires_at>clock_timestamp() AND t.revoked_at IS NULL
      AND t.replaced_by_id IS NULL AND c.command_type='DELETE_MEMBER' FOR SHARE OF t,c
  ))) THEN
    RAISE EXCEPTION 'MANAGEMENT_SESSION'$new$);
  EXECUTE def;

  SELECT pg_get_functiondef(oid),encode(sha256(convert_to(prosrc,'UTF8')),'hex') INTO STRICT def,prior
    FROM pg_proc WHERE oid='qintopia_guard_runtime_token_mutation()'::regprocedure;
  IF prior <> '092ae1bb31ab8cd2b854e26f76fd58ab896d29a8dfb3393bc73a43d80038d5fe' THEN RAISE EXCEPTION 'unexpected qintopia_guard_runtime_token_mutation()'; END IF;
  def := replace(def,$old$      OR EXISTS (
        SELECT 1
        FROM api_tokens AS caller_token
        WHERE caller_token.id = execution.credential_id
          AND caller_token.subject_id = execution.subject_id
          AND caller_token.property_scope = execution.property_id
          AND caller_token.access_ceiling = 'WRITE'
          AND caller_token.expires_at > statement_timestamp()
          AND (
            caller_token.revoked_at IS NULL
            OR (
              caller_token.id = source_token_id
              AND caller_token.xmin = current_xid
              AND caller_token.revoked_at IS NOT NULL
              AND (
                source_was_active_credential
                OR (
                  expected_command_type = 'ROTATE_TOKEN'
                  AND caller_token.replaced_by_id = target_token_id
                )
              )
            )
          )
          AND EXISTS (
            SELECT 1
            FROM token_command_ceilings AS caller_command_ceiling
            WHERE caller_command_ceiling.token_id = caller_token.id
              AND caller_command_ceiling.subject_id = caller_token.subject_id
              AND caller_command_ceiling.property_id = caller_token.property_scope
              AND caller_command_ceiling.command_type = execution.command_type
          )
          AND (
            expected_command_type = 'REVOKE_TOKEN'
            OR target_expires_at <= caller_token.expires_at
          )
          AND (expected_command_type = 'REVOKE_TOKEN' OR NOT EXISTS (
            SELECT 1
            FROM jsonb_array_elements_text(
              CASE jsonb_typeof(receipt.result -> 'commandCeiling')
                WHEN 'array' THEN receipt.result -> 'commandCeiling'
                ELSE '[]'::jsonb
              END
            )
              AS requested_ceiling(command_type)
            WHERE NOT EXISTS (
                SELECT 1
                FROM token_command_ceilings AS caller_ceiling
                WHERE caller_ceiling.token_id = caller_token.id
                  AND caller_ceiling.subject_id = caller_token.subject_id
                  AND caller_ceiling.property_id = caller_token.property_scope
                  AND caller_ceiling.command_type = requested_ceiling.command_type
              )
          ))
      )
$old$,$new$$new$);
  def := replace(def,$old$WHERE caller_ceiling_grant.subject_id = execution.subject_id$old$,$new$WHERE requested_ceiling.command_type NOT IN ('ISSUE_TOKEN','ROTATE_TOKEN','REVOKE_TOKEN')
            AND caller_ceiling_grant.subject_id = execution.subject_id$new$);
  -- Preserve all original rows as evidence, but compare only effective commands
  -- when a web administrator rotates or revokes a pre-migration management Token.
  def := replace(def,$old$AND persisted_catalog.command_class = 'HUMAN_COMMAND'$old$,
    $new$AND persisted_catalog.command_class = 'HUMAN_COMMAND'
            AND persisted_catalog.command_type NOT IN ('ISSUE_TOKEN','ROTATE_TOKEN','REVOKE_TOKEN')$new$);
  def := replace(def,$old$AND source_catalog.command_class = 'HUMAN_COMMAND'$old$,
    $new$AND source_catalog.command_class = 'HUMAN_COMMAND'
              AND source_catalog.command_type NOT IN ('ISSUE_TOKEN','ROTATE_TOKEN','REVOKE_TOKEN')$new$);
  EXECUTE def;

  SELECT pg_get_functiondef(oid),encode(sha256(convert_to(prosrc,'UTF8')),'hex') INTO STRICT def,prior
    FROM pg_proc WHERE oid='qintopia_reconcile_original_bill(text,text,text,text,text,text,text,jsonb,text)'::regprocedure;
  IF prior <> '2db917c04bc49ad60c2db8e2fbb0a375a4acee1d6ce51fbb6360aceb31bde5ce' THEN RAISE EXCEPTION 'unexpected qintopia_reconcile_original_bill(text,text,text,text,text,text,text,jsonb,text)'; END IF;
  def := replace(def,$old$profile_name text;$old$,$new$is_token boolean := false; profile_name text;$new$);
  def := replace(def,$old$ IF NOT FOUND THEN RAISE EXCEPTION 'invalid PMS session$old$,$new$ IF NOT FOUND THEN
   is_token := true;
   SELECT a.profile INTO profile_name FROM api_tokens w JOIN subjects u ON u.id=w.subject_id AND u.status='ACTIVE'
    JOIN subject_property_grants g ON g.subject_id=u.id AND g.property_id=prop AND g.access_level='WRITE'
    JOIN staff_profile_assignments a ON a.subject_id=u.id AND a.property_id=prop AND a.profile IN ('ADMIN','STAFF')
    JOIN token_command_ceilings c ON c.token_id=w.id AND c.command_type='RECORD_COLLECTION'
    JOIN token_command_ceilings r ON r.token_id=w.id AND r.command_type='RECONCILE_ORIGINAL_BILL'
    WHERE w.id=sid AND u.id=actor AND w.property_scope=prop AND w.access_ceiling='WRITE'
      AND w.revoked_at IS NULL AND w.replaced_by_id IS NULL AND w.expires_at>clock_timestamp()
      AND session_proof=encode(sha256(convert_to(qintopia_reconciliation_json(jsonb_build_array(
        prop,ord,bill,actor,sid,action_mode,ticket->>'mac'))||w.secret_hash,'UTF8')),'hex')
    FOR SHARE OF u,w,g,a,c,r;
 END IF;
 IF NOT FOUND THEN RAISE EXCEPTION 'invalid PMS session$new$);
  def := replace(def,$old$   IF NOT FOUND THEN RAISE EXCEPTION 'initiator grant revoked'$old$,$new$   IF NOT FOUND THEN
     PERFORM FROM audit_entries e JOIN api_tokens t ON t.id=e.credential_id AND t.subject_id=e.subject_id
       JOIN subjects s ON s.id=e.subject_id AND s.status='ACTIVE'
       JOIN staff_profile_assignments a ON a.subject_id=s.id AND a.property_id=prop AND a.profile='ADMIN'
       JOIN subject_property_grants g ON g.subject_id=s.id AND g.property_id=prop AND g.access_level='WRITE'
       JOIN token_command_ceilings c ON c.token_id=t.id AND c.command_type='RECORD_COLLECTION'
       JOIN token_command_ceilings r ON r.token_id=t.id AND r.command_type='RECONCILE_ORIGINAL_BILL'
       WHERE e.id=review_row.id AND t.property_scope=prop AND t.access_ceiling='WRITE'
         AND t.created_at<=e.created_at AND t.expires_at>e.created_at AND (t.revoked_at IS NULL OR t.revoked_at>e.created_at)
       FOR SHARE OF s,a,g,t,c,r;
   END IF;
   IF NOT FOUND THEN RAISE EXCEPTION 'initiator grant revoked'$new$);
  def := replace(def,$old$OR NOT EXISTS(SELECT FROM web_sessions WHERE id=sid AND expires_at>clock_timestamp())$old$,$new$OR NOT (CASE WHEN is_token THEN EXISTS(SELECT FROM api_tokens WHERE id=sid AND expires_at>clock_timestamp())
     ELSE EXISTS(SELECT FROM web_sessions WHERE id=sid AND expires_at>clock_timestamp()) END)$new$);
  def := replace(def,$old$'webSessionId',sid$old$,$new$CASE WHEN is_token THEN 'tokenId' ELSE 'webSessionId' END,sid$new$);
  EXECUTE def;

END;
$migration$;
