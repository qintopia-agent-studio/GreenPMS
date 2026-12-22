import { sql, type Kysely } from "kysely";
import type { Database } from "./schema.ts";

// Fingerprints are frozen only after exercising the migrations in an isolated
// PostgreSQL fixture. The pre-reconciliation schema remains separately known.
const earlierFingerprints = [
  "d4d635134e75e362781d89d24f8f38bce28adc64dc6fcc52bd447ce313da75cc",
  // 081, isolated PostgreSQL 18, complete group proof and retained freeze.
  "4ea8ad3ef22718c032a46a52d35d54f7d66c61332b7b2290a6ddcaf3f34a0943",
];
const postingFingerprints = [
  // 089 on PostgreSQL 16 and 18. Both include the protected posting table.
  "7536d3cef7a65b377441413790fb4f3b6e266a09e0d55deae3ccb4d0e245e2b6",
  "84b0559ca17a199641b08facb6d703a6467d5306b5de698703c81025d48a84e0"
];
export async function paymentAllocationSchemaFingerprint(db: Kysely<Database>): Promise<string> {
  const row = (await sql<{ hash: string }>`WITH tables AS (
    SELECT c.oid,c.relname,c.relowner,c.relrowsecurity,c.relforcerowsecurity FROM pg_class c
    JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
      AND c.relname IN ('external_payment_allocations','external_payment_allocation_releases','retained_funds','retained_fund_entries','wecom_refund_reconciliations','standalone_allocation_release_postings') AND c.relkind='r'
  ), items AS (
    SELECT 'table:'||relname AS key,jsonb_build_array(relrowsecurity,relforcerowsecurity,relowner=(SELECT datdba FROM pg_database WHERE datname=current_database()))::text AS value FROM tables
    UNION ALL SELECT 'column:'||t.relname||':'||a.attname,jsonb_build_array(format_type(a.atttypid,a.atttypmod),a.attnotnull,pg_get_expr(d.adbin,d.adrelid))::text
      FROM tables t JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped LEFT JOIN pg_attrdef d ON d.adrelid=t.oid AND d.adnum=a.attnum
    UNION ALL SELECT 'constraint:'||t.relname||':'||c.conname,jsonb_build_array(pg_get_constraintdef(c.oid),c.convalidated)::text FROM tables t JOIN pg_constraint c ON c.conrelid=t.oid
    UNION ALL SELECT 'index:'||c.relname,jsonb_build_array(pg_get_indexdef(i.indexrelid),i.indisvalid,i.indisready)::text FROM tables t JOIN pg_index i ON i.indrelid=t.oid JOIN pg_class c ON c.oid=i.indexrelid
    UNION ALL SELECT 'trigger:'||c.relname||':'||t.tgname,jsonb_build_array(pg_get_triggerdef(t.oid),t.tgenabled)::text
      FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE NOT t.tgisinternal
        AND (t.tgname LIKE 'allocation_%' OR t.tgname LIKE 'wecom_refund_reconciliation_%' OR t.tgname IN ('retained_source_guard','external_payment_allocation_mirror') OR t.tgrelid IN (SELECT oid FROM tables))
    UNION ALL SELECT 'function:'||p.proname,jsonb_build_array(pg_get_functiondef(p.oid),p.proowner=(SELECT datdba FROM pg_database WHERE datname=current_database()))::text
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname IN
        ('qintopia_allocation_immutable','qintopia_allocation_lock','qintopia_allocation_fact_guard','qintopia_assert_allocation_graph',
         'qintopia_mirror_external_payment_allocation','qintopia_retained_source_guard','qintopia_allocation_unassigned_refund_guard','qintopia_allocation_membership_guard',
         'qintopia_wecom_refund_reconciliation_safe','qintopia_wecom_refund_reconciliation_complete')
    UNION ALL SELECT 'fact-column',jsonb_build_array(format_type(a.atttypid,a.atttypmod),a.attnotnull)::text FROM pg_attribute a
      WHERE a.attrelid='collection_facts'::regclass AND a.attname='external_payment_bill_id' AND NOT a.attisdropped
    UNION ALL SELECT 'fact-constraint:'||conname,jsonb_build_array(pg_get_constraintdef(oid),convalidated)::text FROM pg_constraint
      WHERE conrelid='collection_facts'::regclass AND conname IN ('collection_facts_fact_type_check','collection_facts_external_payment_bill_id_fkey')
  ) SELECT encode(sha256(convert_to(jsonb_agg(jsonb_build_array(key,value) ORDER BY key)::text,'UTF8')),'hex') AS hash FROM items`.execute(db)).rows[0];
  return row?.hash ?? "";
}
export async function paymentAllocationReady(db: Kysely<Database>): Promise<boolean> {
  const installed = await db.selectFrom("schema_migrations").select("name")
    .where("name","=","089_standalone_allocation_release.sql").executeTakeFirst();
  const repaired = await db.selectFrom("schema_migrations").select("name")
    .where("name", "=", "094_existing_membership_stay_repair.sql").executeTakeFirst();
  const upgraded = await db.selectFrom("schema_migrations").select("name")
    .where("name", "=", "095_membership_upgrade_repair.sql").executeTakeFirst();
  // 095 and 094 on isolated PostgreSQL 17 and 18, respectively.
  const expected = upgraded ? [
    "4c67c672719340f134ef38498c3c4a56ec483cb821ee2476dbc5cbcba50a9e73",
    "e7d4279a546f48e5f7376bbc2910d4c2a51df7e483d000218a557673bbbfa244"
  ] : repaired ? [
    "d245b76affb1fe0dff443624277b1109fe1ec21e1a386e7963e61f24bab52091",
    "3e14b4fdc62221925e34759fa50acf6301fec8056b286e66701eba6d35e8a114"
  ] : installed ? postingFingerprints : earlierFingerprints;
  if (!expected.includes(await paymentAllocationSchemaFingerprint(db))) return false;
  const row = (await sql<{ ready: boolean }>`SELECT
    NOT EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('DELETE'),('TRUNCATE'),('TRIGGER'),('REFERENCES')) privilege(name)
      WHERE n.nspname='public' AND c.relname IN ('external_payment_allocations','external_payment_allocation_releases','retained_funds','retained_fund_entries','wecom_refund_reconciliations')
      AND ((has_table_privilege('qintopia_runtime',c.oid,privilege.name) OR CASE WHEN privilege.name IN ('SELECT','INSERT','UPDATE','REFERENCES') THEN has_any_column_privilege('qintopia_runtime',c.oid,privilege.name) ELSE false END)
        IS DISTINCT FROM (privilege.name IN ('SELECT','INSERT'))
        OR has_table_privilege('public',c.oid,privilege.name)
        OR has_table_privilege('qintopia_payment_worker',c.oid,privilege.name)))
    AND NOT EXISTS(SELECT FROM pg_class c WHERE c.oid=to_regclass('public.standalone_allocation_release_postings')
      AND (NOT has_table_privilege('qintopia_runtime',c.oid,'SELECT')
        OR has_any_column_privilege('qintopia_runtime',c.oid,'INSERT,UPDATE,REFERENCES')
        OR has_table_privilege('qintopia_runtime',c.oid,'DELETE,TRUNCATE,TRIGGER')
        OR has_table_privilege('public',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')))
    AND NOT EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'
      AND p.proname IN ('qintopia_allocation_immutable','qintopia_allocation_lock','qintopia_allocation_fact_guard','qintopia_assert_allocation_graph',
        'qintopia_mirror_external_payment_allocation','qintopia_retained_source_guard','qintopia_allocation_unassigned_refund_guard','qintopia_allocation_membership_guard',
        'qintopia_wecom_refund_reconciliation_safe','qintopia_wecom_refund_reconciliation_complete')
      AND (has_function_privilege('public',p.oid,'EXECUTE') OR has_function_privilege('qintopia_runtime',p.oid,'EXECUTE')))
    AS ready`.execute(db)).rows[0];
  return row?.ready === true;
}
