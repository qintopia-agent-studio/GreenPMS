import { randomBytes } from "node:crypto";
import { createReconciliationService } from "../../../packages/db/src/maintenance/reconciliation-web.ts";
// Run with: node --import tsx --test scripts/operations/tests/reversed-allocation.pg-test.ts
// initdb/pg_ctl must be on PATH. All connections use a fresh private Unix socket.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { sql } from "kysely";
import pg from "pg";
import { sha256, stableHash, stableJson } from "@qintopia/domain";
import { createCommandPreview, confirmCommandPreview, createDatabase, databaseReady } from "@qintopia/db";
import type { CommandEnvelope } from "@qintopia/contracts";
import { buildServer } from "../../../apps/api/src/server.ts";
import { demo } from "../../../packages/db/src/seed.ts";
import { resetDatabase } from "../../../tests/helpers/database.ts";
import { createQuoteForTesting } from "../../../packages/db/src/pricing-service.ts";
import { authScope } from "../../../tests/helpers/auth-principals.ts";
import { reconcileReversedAllocations } from "../../../packages/db/src/maintenance/reconcile-reversed-allocations.ts";
import type { ReconciliationPlan } from "../../../packages/db/src/maintenance/reversed-allocation-plan.ts";
import { paymentAllocationReady, paymentAllocationSchemaFingerprint } from "../../../packages/db/src/payment-allocation-readiness.ts";

test("historical administrator corrections, independent PMS review and sealed CLI preserve the original ledger", { timeout: 120000 }, async (t) => {
  const temp = realpathSync(mkdtempSync("/tmp/greenpms-recon-"));
  const data = join(temp, "pg");
  const url = (user: string, database = "allocation_fixture") =>
    "postgresql://" + user + "@localhost/" + database + "?host=" + encodeURIComponent(temp);
  let started = false;
  let closeDatabase: (() => Promise<void>) | undefined;
  t.after(async () => {
    await closeDatabase?.();
    if (started) execFileSync("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
    rmSync(temp, { recursive: true, force: true });
  });
  execFileSync("initdb", ["-D", data, "-U", "fixture_root", "-A", "trust", "--encoding=UTF8", "--locale=C"]);
  execFileSync("pg_ctl", [
    "-D",
    data,
    "-l",
    join(temp, "postgres.log"),
    "-o",
    "-c listen_addresses= -c unix_socket_directories=" + temp + " -c unix_socket_permissions=0700",
    "-w",
    "start",
  ]);
  started = true;
  const bootstrap = new pg.Client({
    connectionString: url("fixture_root", "postgres"),
  });
  await bootstrap.connect();
  try {
    await bootstrap.query("CREATE DATABASE qintopia");
    await bootstrap.query("CREATE ROLE operator LOGIN");

  } finally {
    await bootstrap.end();
  }
  const db = await resetDatabase(url("fixture_root"));
  closeDatabase = () => db.destroy();
  assert.equal(await paymentAllocationReady(db), true, await paymentAllocationSchemaFingerprint(db));
  assert.equal(await databaseReady(db, {identity: "maintenance-owner", staffProfileManifestName: "demo"}), true, "migrated PMS readiness");
  await sql.raw("ALTER DATABASE allocation_fixture OWNER TO operator").execute(db);
  await sql.raw("GRANT ALL ON ALL TABLES IN SCHEMA public TO operator").execute(db);
  // Migrations are owned by the fixture bootstrap role in this private cluster.
  await sql.raw("GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO operator").execute(db);
  const oldFeature = process.env.PMS_PAYMENT_ALLOCATION_ENABLED,
    oldUrl = process.env.SINGLE_BILL_MAINTENANCE_URL;
  process.env.PMS_PAYMENT_ALLOCATION_ENABLED = "true";
  process.env.SINGLE_BILL_MAINTENANCE_URL = url("operator");
  t.after(() => {
    if (oldFeature === undefined) delete process.env.PMS_PAYMENT_ALLOCATION_ENABLED;
    else process.env.PMS_PAYMENT_ALLOCATION_ENABLED = oldFeature;
    if (oldUrl === undefined) delete process.env.SINGLE_BILL_MAINTENANCE_URL;
    else process.env.SINGLE_BILL_MAINTENANCE_URL = oldUrl;
  });
  const actor = {
    subjectId: demo.administratorSubjectId,
    credentialId: "fixture-session",
    credentialType: "SESSION" as const,
    displayName: "Fixture",
    ...authScope({ credentialType: "SESSION", profile: "administrator" }),
  };
  await db
    .insertInto("web_sessions")
    .values({
      id: actor.credentialId,
      subject_id: actor.subjectId,
      secret_hash: "a".repeat(64),
      expires_at: new Date(Date.now() + 3600000),
      revoked_at: null,
    })
    .execute();
  let n = 0;
  const meta = () => ({
    idempotencyKey: "fixture-" + ++n,
    correlationId: "fixture-" + n,
  });
  async function apply(command: CommandEnvelope, targetDb = db) {
    const pre = await createCommandPreview(targetDb, actor, command, meta());
    const receipt = await confirmCommandPreview(
      targetDb,
      actor,
      pre.preview.previewId,
      {
        propertyId: demo.propertyId,
        commandType: command.commandType,
        confirmation: true,
        expectedEffectHash: pre.preview.effectHash,
        reason:
          command.commandType === "CREATE_ORDER"
            ? { code: "CREATE_STANDARD_ORDER", note: "" }
            : { code: "FIXTURE", note: "synthetic evidence" },
      },
      meta(),
    );
    assert(receipt.businessCommitted, JSON.stringify(receipt.error));
    return receipt;
  }
  const property = demo.propertyId,
    bill = "synthetic-bill",
    reference = "synthetic-trade";
  await sql`INSERT INTO external_payment_sources(id,corp_id,enabled,matching_since,import_since,synced_until,baseline_complete) VALUES('s','c',true,'2026-09-01','2026-09-01',now(),true)`.execute(
    db,
  );
  await sql`INSERT INTO external_payment_accounts VALUES('s','m',${property})`.execute(db);
  async function createLodgingOrder(arrivalDate: string, departureDate: string, amountMinor = 19000) {
    const quote = await createQuoteForTesting(db, {
      propertyId: property,
      inventoryUnitId: demo.roomId,
      stayType: "TRANSIENT",
      arrivalDate,
      departureDate,
      pricingPolicyVersionId: demo.transientPolicyId,
    });
    return (
      await apply({
        commandType: "CREATE_ORDER",
        input: {
          propertyId: property,
          quoteId: quote.quoteId,
          primaryGuest: { fullName: "Synthetic", nickname: "Fixture" },
          bookingChannelCode: "WECOM",
          targetCurrentContractAmountMinor: amountMinor,
          manualPriceAdjustmentReason: "Synthetic agreement",
        },
      })
    ).result!.orderId as string;
  }
  async function prepareOrder(
    bill: string,
    reference: string,
    arrivalDate: string,
    departureDate: string,
  ): Promise<ReconciliationPlan> {
    const order = await createLodgingOrder(arrivalDate, departureDate);
    await sql`INSERT INTO external_payment_bills(id,source_id,merchant_id,property_id,kind,reference,original_trade_no,transaction_id,amount_minor,occurred_at,state)
    VALUES(${bill},'s','m',${property},'COLLECTION',${reference},'trade',${reference},15000,'2026-10-01','SUCCESS')`.execute(
      db,
    );
    const shares: ReconciliationPlan["shares"] = [];
    for (const amount of [2000, 2000, 11000]) {
      const fact = (
        await apply({
          commandType: "RECORD_COLLECTION",
          input: {
            propertyId: property,
            orderId: order,
            externalPaymentBillId: bill,
            amountMinor: amount,
            method: "WECOM",
            transactionReference: reference,
            note: "Synthetic share",
          },
        })
      ).factRefs[0]!;
      const reversal = (
        await apply({
          commandType: "REVERSE_FACT",
          input: {
            propertyId: property,
            orderId: order,
            reversesFactId: fact,
            note: "Synthetic reversal",
          },
        })
      ).factRefs[0]!;
      const allocation = await db
        .selectFrom("external_payment_allocations")
        .select("id")
        .where("collection_fact_id", "=", fact)
        .executeTakeFirstOrThrow();
      const reverse = await db
        .selectFrom("collection_facts")
        .select("command_id")
        .where("fact_id", "=", reversal)
        .executeTakeFirstOrThrow();
      shares.push({
        amount,
        fact,
        reversal,
        allocation: allocation.id,
        reversalCommand: reverse.command_id,
      });
    }
    const cash = (
      await apply({
        commandType: "RECORD_COLLECTION",
        input: {
          propertyId: property,
          orderId: order,
          amountMinor: 4000,
          method: "CASH",
          note: "Fixture cash",
        },
      })
    ).factRefs[0]!;
    const { version } = await db
      .selectFrom("orders")
      .select("version")
      .where("id", "=", order)
      .executeTakeFirstOrThrow();
    return {
      operation: "fixture-reconcile",
      property,
      order,
      version,
      contractMinor: 19000,
      bill,
      reference,
      billMinor: 15000,
      shares,
      otherFacts: [
        {
          id: cash,
          amount: 4000,
          net: 4000,
          type: "COLLECTION",
          currency: "CNY",
        },
      ],
      database: "allocation_fixture",
      login: "operator",
      subject: demo.operatorSubjectId,
      basis: "Fixture sealed case",
      recoveryEvidence: "fixture-restore-record",
    };
  }
  // A synthetic pre-upgrade registration followed by post-upgrade reversals.
  await sql`CREATE FUNCTION fixture_legacy_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.result ? 'allocationCorrectionPolicy' AND EXISTS (
        SELECT FROM command_executions WHERE id=NEW.command_id AND command_type='RECORD_COLLECTION'
      ) THEN NEW.result=NEW.result-'allocationCorrectionPolicy'; END IF;
      RETURN NEW;
    END $$`.execute(db);
  await sql`CREATE TRIGGER fixture_legacy_receipt BEFORE INSERT ON command_receipts FOR EACH ROW EXECUTE FUNCTION fixture_legacy_receipt()`.execute(
    db,
  );
  const plan = await prepareOrder(bill, reference, "2028-12-01", "2028-12-02");
  // On this older order neither the registrations nor their reversals carry a policy marker.
  await sql`CREATE OR REPLACE FUNCTION fixture_legacy_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN NEW.result=NEW.result-'allocationCorrectionPolicy'; RETURN NEW; END $$`.execute(db);
  const historical = await prepareOrder("legacy-bill", "legacy-trade", "2028-12-05", "2028-12-06");
  await sql`DROP TRIGGER fixture_legacy_receipt ON command_receipts`.execute(db);
  const fresh = await prepareOrder("new-bill", "new-trade", "2028-12-03", "2028-12-04");
  const splitBill = "fixture-impact-split";
  await sql`INSERT INTO external_payment_bills
    (id,source_id,merchant_id,property_id,kind,reference,original_trade_no,transaction_id,amount_minor,occurred_at,state)
    VALUES (${splitBill},'s','m',${property},'COLLECTION',${splitBill},${splitBill},${splitBill},8800,'2026-10-01','SUCCESS')`.execute(db);
  const splitParts: Array<{order: string; allocation: string; amount: number; fact: string; reversal: string}> = [];
  for (const [index, amount] of [5800, 3000].entries()) {
    const splitOrder = await createLodgingOrder(`2028-12-${10 + index}`, `2028-12-${11 + index}`);
    const registered = await apply({ commandType: "RECORD_COLLECTION", input: {
      propertyId: property, orderId: splitOrder, method: "WECOM", amountMinor: amount,
      externalPaymentBillId: splitBill, transactionReference: splitBill, note: "Fixture split share",
    }});
    const fact = registered.factRefs[0]!;
    const reversed = await apply({ commandType: "REVERSE_FACT", input: {
      propertyId: property, orderId: splitOrder, reversesFactId: fact, note: "Fixture full reversal",
    }});
    const allocation = await db.selectFrom("external_payment_allocations").select("id")
      .where("collection_fact_id","=",fact).executeTakeFirstOrThrow();
    splitParts.push({order: splitOrder, allocation: allocation.id, amount, fact, reversal: reversed.factRefs[0]!});
  }
  const matchTarget = await createLodgingOrder("2028-12-20","2028-12-21",8800);
  const { order, version, shares } = plan;
  const run = (mode: "preview" | "execute" | "verify", p = plan) =>
    reconcileReversedAllocations(p, stableHash(p), mode);
  const releases = () => db.selectFrom("external_payment_allocation_releases").select("id").execute();
  await assert.rejects(run("execute"), /具名维护登录/);
  await db
    .updateTable("staff_profile_assignments")
    .set({ profile: "ADMIN" })
    .where("subject_id", "=", plan.subject)
    .where("property_id", "=", property)
    .execute();
  let cookies: { qintopia_session: string };
  const app = await buildServer(createDatabase(url("qintopia_runtime")));
  try {
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "admin", password: "demo-pass-2026" },
    });
    assert.equal(login.statusCode, 200, login.body);
    cookies = { qintopia_session: login.cookies.find((cookie) => cookie.name === "qintopia_session")!.value };
    const route = `/api/v2/orders/${order}/unreleased-reversals/${bill}/case`;
    const exported = await app.inject({ method: "GET", url: route + "?propertyId=" + property, cookies });
    assert.equal(exported.statusCode, 200, exported.body);
    assert.deepEqual(exported.json(), {
      property,
      order,
      version,
      contractMinor: plan.contractMinor,
      bill,
      reference,
      billMinor: plan.billMinor,
      shares: [...shares].sort((a, b) => a.allocation.localeCompare(b.allocation)),
      otherFacts: plan.otherFacts,
    });
    assert.equal((await app.inject({ method: "GET", url: route + "?propertyId=other", cookies })).statusCode, 403);
    assert.equal((await app.inject({ method: "GET", url: route + "?propertyId=" + property })).statusCode, 401);
  } finally {
    await app.close();
  }
  const before = await run("preview");
  assert.equal(before.dueMinor, 15000);
  await db
    .updateTable("staff_profile_assignments")
    .set({ profile: "STAFF" })
    .where("subject_id", "=", plan.subject)
    .where("property_id", "=", property)
    .execute();
  await assert.rejects(run("execute"), /具名维护登录/);
  await db
    .updateTable("staff_profile_assignments")
    .set({ profile: "ADMIN" })
    .where("subject_id", "=", plan.subject)
    .where("property_id", "=", property)
    .execute();
  // Even a matching independent database login cannot correct its own original registrations.
  await sql.raw("CREATE ROLE admin LOGIN").execute(db);
  await sql.raw("ALTER DATABASE allocation_fixture OWNER TO admin").execute(db);
  await sql.raw("GRANT SELECT ON ALL TABLES IN SCHEMA public TO admin").execute(db);
  process.env.SINGLE_BILL_MAINTENANCE_URL = url("admin");
  try {
    await assert.rejects(
      run("execute", { ...plan, subject: demo.administratorSubjectId, login: "admin" }),
      /原授权或冲销审计不可区分/,
    );
  } finally {
    process.env.SINGLE_BILL_MAINTENANCE_URL = url("operator");
    await sql.raw("ALTER DATABASE allocation_fixture OWNER TO operator").execute(db);
  }

  await assert.rejects(run("execute", { ...plan, property: "elsewhere" }), /具名维护登录/);
  await assert.rejects(run("execute", { ...plan, subject: demo.administratorSubjectId }), /具名维护登录/);
  await assert.rejects(run("execute", { ...plan, version: version + 1 }), /漂移/);
  await sql`UPDATE external_payment_bills SET needs_review=true WHERE id=${bill}`.execute(db);
  await assert.rejects(run("execute"), /流水非唯一/);
  await sql`UPDATE external_payment_bills SET needs_review=false WHERE id=${bill}`.execute(db);
  await sql
    .raw(
      "CREATE FUNCTION fixture_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture audit failure'; END $$",
    )
    .execute(db);
  await sql
    .raw(
      "CREATE TRIGGER fixture_failure BEFORE INSERT ON audit_entries FOR EACH ROW WHEN (NEW.action='SINGLE_BILL_REPAIR') EXECUTE FUNCTION fixture_failure()",
    )
    .execute(db);
  await assert.rejects(run("execute"), /fixture audit failure/);
  assert.equal((await releases()).length, 0);
  assert.deepEqual(await run("preview"), before);
  await sql.raw("DROP TRIGGER fixture_failure ON audit_entries").execute(db);
  // Clone the clean preview snapshot for an actual refund arriving before confirmation.
  const dump = join(temp, "before.dump");
  execFileSync("pg_dump", ["-Fc", "-f", dump, url("fixture_root")]);
  for (const database of [
    "refund_fixture",
    "lost_receipt_fixture",
    "web_fixture",
    "web_token_fixture",
    ...(process.env.PMS_TEST_BROWSER_EXECUTABLE ? ["web_ui_fixture"] : []),
  ]) {
    await sql.raw("CREATE DATABASE " + database + " OWNER operator").execute(db);
    execFileSync("pg_restore", ["--exit-on-error", "-d", url("fixture_root", database), dump]);
    if (database.startsWith("web_")) {
      const fixture = createDatabase(url("fixture_root", database));
      try {
        // Plain pg_restore into an existing database does not restore database ACLs.
        await sql.raw("REVOKE TEMPORARY,CREATE ON DATABASE " + database + " FROM PUBLIC").execute(fixture);
        await sql.raw("ALTER ROLE qintopia_reconciliation_service LOGIN").execute(fixture);
        await fixture
          .updateTable("subjects")
          .set({ status: "DISABLED" })
          .where("id", "=", demo.agentSubjectId)
          .execute();
        await fixture
          .updateTable("staff_profile_assignments")
          .set({ profile: "STAFF" })
          .where("subject_id", "=", plan.subject)
          .where("property_id", "=", property)
          .execute();
      } finally {
        await fixture.destroy();
      }
    }
  }
  const refundDb = createDatabase(url("fixture_root", "refund_fixture"));
  process.env.SINGLE_BILL_MAINTENANCE_URL = url("operator", "refund_fixture");
  try {
    const refundPlan = { ...plan, database: "refund_fixture" };
    assert.equal((await run("preview", refundPlan)).status, "ready");
    await sql`INSERT INTO external_payment_bills(id,source_id,merchant_id,property_id,kind,reference,original_trade_no,transaction_id,amount_minor,occurred_at,state)
      VALUES('refund','s','m',${property},'REFUND','refund','trade',${reference},100,now(),'SUCCESS')`.execute(
      refundDb,
    );
    await assert.rejects(run("execute", refundPlan), /退款/);
    assert.equal((await refundDb.selectFrom("external_payment_allocation_releases").select("id").execute()).length, 0);
  } finally {
    await refundDb.destroy();
  }

  process.env.SINGLE_BILL_MAINTENANCE_URL = url("qintopia_reconciliation_service", "web_fixture");
  const socketPath = join(temp, "pms.sock");
  const service = createReconciliationService(async database => {
    assert.equal(database, "web_fixture");
    return "isolated clone restore";
  });
  await new Promise<void>((resolve, reject) => {
    service.once("error", reject);
    service.listen(socketPath, resolve);
  });
  const webApp = await buildServer(createDatabase(url("qintopia_runtime", "web_fixture")), {
    reconciliationSocketPath: socketPath,
  });
  const control = createDatabase(url("fixture_root", "web_fixture"));
  try {
    const endpoint = `/api/v2/orders/${order}/unreleased-reversals/${bill}/action`;
    const login = async () => {
      const r = await webApp.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: { username: "operator", password: "demo-pass-2026" },
      });
      assert.equal(r.statusCode, 200, r.body);
      return { qintopia_session: r.cookies.find((c) => c.name === "qintopia_session")!.value };
    };
    const clerk = await login();
    const example = splitParts[0]!;
    const exampleUrl = `/api/v2/orders/${example.order}/unreleased-reversals/${splitBill}/allocations/${example.allocation}/impact?propertyId=${property}`;
    await sql`UPDATE external_payment_bills SET needs_review=true WHERE id=${splitBill}`.execute(control);
    assert.equal((await webApp.inject({method: "GET", url: exampleUrl, cookies})).statusCode, 409);
    await sql`UPDATE external_payment_bills SET needs_review=false WHERE id=${splitBill}`.execute(control);
    const action = (who: typeof clerk, payload: Record<string, unknown>) =>
      webApp.inject({ method: "POST", url: endpoint, cookies: who, payload: { propertyId: property, ...payload } });
    const tokenPreview = (token: string) => webApp.inject({ method: "POST", url: endpoint,
      headers: { authorization: `Bearer ${token}` }, payload: { propertyId: property, mode: "preview" } });
    assert.equal((await tokenPreview(demo.writeToken)).statusCode, 403);
    const authorized = await tokenPreview(demo.administratorWriteToken);
    assert.equal(authorized.statusCode, 200, authorized.body);
    assert.equal((await action(cookies, { mode: "preview" })).statusCode, 200);
    assert.equal((await action(clerk, { mode: "preview", propertyId: "other-property" })).statusCode, 403);
    assert.equal((await action(clerk, { mode: "preview" })).statusCode, 403);
    const reviewUrl = endpoint.replace(/action$/, "review");
    const requestReview = (who: typeof clerk, reviewerId: string) =>
      webApp.inject({
        method: "POST",
        url: reviewUrl,
        cookies: who,
        payload: { propertyId: property, reviewerId },
      });
    // Use the real dedicated login without the HTTP route. The database itself
    // must protect staff identity, property scope, the ledger and the review.
    const limited = new pg.Client({connectionString: url("qintopia_reconciliation_service", "web_fixture")});
    await limited.connect();
    try {
      for (const statement of [
        "SELECT secret_hash FROM web_sessions LIMIT 0",
        "SELECT password_hash FROM subjects LIMIT 0",
        "UPDATE collection_facts SET net_effect_minor=0 WHERE false",
        "DELETE FROM audit_entries WHERE false",
        "UPDATE subject_command_grants SET command_type=command_type WHERE false",
        "SELECT * FROM pms_release_permissions.confirmations LIMIT 0",
        "SELECT public.qintopia_authorize_lodging_allocation_release('x','x','x','x','x','x','x','{}')",
        "SELECT * FROM allocation_reconciliation_previews LIMIT 0",
        "SELECT qintopia_reconciliation_basis('x','x','x','x')",
        "SET ROLE qintopia_runtime",
      ]) {
        await assert.rejects(limited.query(statement), {code: "42501"});
      }
      const loginSession = await control.selectFrom("web_sessions").select("id")
        .where("secret_hash","=", sha256(cookies.qintopia_session)).executeTakeFirstOrThrow();
      for (const [scope, secret] of [["other-property",cookies.qintopia_session], [property,"invalid"]]) {
        await assert.rejects(limited.query(
          "SELECT public.qintopia_reconcile_original_bill($1,$2,$3,$4,$5,$6,'preview',null,'fixture')",
          [scope,order,bill,demo.administratorSubjectId,loginSession.id,
            sha256(JSON.stringify([scope,order,bill,demo.administratorSubjectId,loginSession.id,"preview",null])+sha256(secret!))]
        ), {code: "42501"});
      }
    } finally {
      await limited.end();
    }
    const candidates = await webApp.inject({ method: "GET", url: reviewUrl + "?propertyId=" + property, cookies });
    assert.equal(candidates.statusCode, 200, candidates.body);
    assert.deepEqual(
      candidates.json().reviewers.map((r: { id: string }) => r.id),
      [plan.subject],
    );
    assert.equal((await requestReview(cookies, demo.administratorSubjectId)).statusCode, 403);
    assert.equal((await requestReview(clerk, demo.administratorSubjectId)).statusCode, 403);
    // An administrator requesting review cannot nominate someone who registered or reversed a share.
    await control
      .updateTable("staff_profile_assignments")
      .set({ profile: "ADMIN" })
      .where("subject_id", "=", plan.subject)
      .where("property_id", "=", property)
      .execute();
    const noCandidates = await webApp.inject({
      method: "GET",
      url: reviewUrl + "?propertyId=" + property,
      cookies: clerk,
    });
    assert.deepEqual(noCandidates.json().reviewers, []);
    assert.equal((await requestReview(clerk, demo.administratorSubjectId)).statusCode, 403);
    await control
      .updateTable("staff_profile_assignments")
      .set({ profile: "STAFF" })
      .where("subject_id", "=", plan.subject)
      .where("property_id", "=", property)
      .execute();
    const application = await requestReview(cookies, plan.subject);
    assert.equal(application.statusCode, 200, application.body);
    assert.deepEqual((await requestReview(cookies, plan.subject)).json(), application.json());
    assert.equal((await action(cookies, { mode: "preview" })).statusCode, 200);
    assert.equal((await control.selectFrom("external_payment_allocation_releases").select("id").execute()).length, 0);
    const preview = await action(clerk, { mode: "preview" });
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(preview.json().dueMinor, 15000);
    const confirm = { mode: "execute", confirmation: true, ticket: preview.json().ticket };
    assert.equal((await action(await login(), confirm)).statusCode, 409);
    await control
      .updateTable("subject_property_grants")
      .set({ access_level: "READ" })
      .where("subject_id", "=", plan.subject)
      .where("property_id", "=", property)
      .execute();
    assert.equal((await action(clerk, confirm)).statusCode, 403);
    await control
      .updateTable("subject_property_grants")
      .set({ access_level: "WRITE" })
      .where("subject_id", "=", plan.subject)
      .where("property_id", "=", property)
      .execute();
    await sql`UPDATE external_payment_sources SET enabled=false WHERE id='s'`.execute(control);
    assert.equal((await action(clerk, confirm)).statusCode, 409);
    await sql`UPDATE external_payment_sources SET enabled=true WHERE id='s'`.execute(control);
    await sql.raw("CREATE TRIGGER fixture_failure BEFORE INSERT ON audit_entries FOR EACH ROW WHEN (NEW.action='SINGLE_BILL_REPAIR') EXECUTE FUNCTION fixture_failure()").execute(control);
    assert.equal((await action(clerk, confirm)).statusCode, 409);
    assert.equal((await control.selectFrom("external_payment_allocation_releases").select("id").execute()).length, 0);
    await sql.raw("DROP TRIGGER fixture_failure ON audit_entries").execute(control);
    await control.updateTable("staff_profile_assignments").set({ profile: "ADMIN" })
      .where("subject_id", "=", plan.subject).where("property_id", "=", property).execute();
    const assignedStatus = await webApp.inject({method: "GET", url: reviewUrl + "?propertyId=" + property, cookies: clerk});
    assert.equal(assignedStatus.json().mayReview, true);
    assert.equal(assignedStatus.json().singleAdmin, false);
    const [one, two] = await Promise.all([action(clerk, confirm), action(clerk, confirm)]);
    assert.equal(one.statusCode, 200, one.body);
    assert.equal(two.statusCode, 200, two.body);
    assert.equal(one.json().fact, two.json().fact);
    assert.equal(one.json().dueMinor, 0);
    const list = await webApp.inject({
      method: "GET",
      url: `/api/v2/orders/${order}/unreleased-reversals?propertyId=${property}`,
      cookies: clerk,
    });
    assert.equal(list.json().items.length, 0);
    assert.equal(list.json().receipts[0].fact, one.json().fact);
    const audit = await control
      .selectFrom("audit_entries")
      .select(["subject_id", "metadata"])
      .where("command_id", "=", one.json().operation)
      .executeTakeFirstOrThrow();
    assert.equal(audit.subject_id, plan.subject);
    assert.equal((audit.metadata as { review: { id: string; initiator: string } }).review.id, application.json().id);
    assert.equal((audit.metadata as { review: { initiator: string } }).review.initiator, demo.administratorSubjectId);
    assert.ok((audit.metadata as { webSessionId: string }).webSessionId);
    const detail = await webApp.inject({ method: "GET", url: "/api/v1/orders/" + order, cookies: clerk });
    assert.equal(detail.json().amounts.collectionDifference.minorUnits, 0);

    await control.updateTable("staff_profile_assignments").set({ profile: "STAFF" })
      .where("subject_id", "=", plan.subject).where("property_id", "=", property).execute();

    const historicalPath = `/api/v2/orders/${historical.order}/unreleased-reversals/${historical.bill}`;
    const historyReceipts = () => sql<{id: string; result: Record<string, unknown>}>`
      SELECT r.id, r.result FROM command_receipts r JOIN collection_facts f ON f.command_id=r.command_id
      WHERE f.fact_id=ANY(${historical.shares.flatMap(s => [s.fact,s.reversal])}::text[])
      ORDER BY r.id`.execute(control);
    const originals = (await historyReceipts()).rows;
    assert.equal(originals.length, 2 * historical.shares.length);
    assert.ok(originals.every(r => !("allocationCorrectionPolicy" in r.result)));
    const mismatch = `/api/v2/orders/${historical.order}/unreleased-reversals/${fresh.bill}`;
    const mismatchStatus = await webApp.inject({method: "GET", url: mismatch + "/review?propertyId=" + property, cookies});
    assert.equal(mismatchStatus.statusCode, 404);
    const mismatchAction = await webApp.inject({method: "POST", url: mismatch + "/action", cookies,
      payload: {propertyId: property, mode: "preview"}});
    assert.equal(mismatchAction.statusCode, 404);
    const historicalAction = (user: typeof cookies, payload: Record<string, unknown>) => webApp.inject({
      method: "POST", url: historicalPath + "/action", cookies: user, payload: {propertyId: property, ...payload},
    });
    assert.equal((await historicalAction(clerk, {mode: "preview"})).statusCode, 403);
    assert.equal((await historicalAction(cookies, {mode: "preview", propertyId: "other-property"})).statusCode, 403);
    const historicPreview = await historicalAction(cookies, {mode: "preview"});
    assert.equal(historicPreview.statusCode, 200, historicPreview.body);
    assert.equal(historicPreview.json().dueMinor, historical.billMinor);
    const confirmHistory = {mode: "execute", confirmation: true, ticket: historicPreview.json().ticket};
    // A hold for investigation after preview must stop the entire write.
    await sql`UPDATE external_payment_bills SET needs_review=true WHERE id=${historical.bill}`.execute(control);
    assert.equal((await historicalAction(cookies, confirmHistory)).statusCode, 409);
    await sql`UPDATE external_payment_bills SET needs_review=false WHERE id=${historical.bill}`.execute(control);
    const otherPreview = await historicalAction(cookies, {mode: "preview"});
    assert.equal(otherPreview.statusCode, 200, otherPreview.body);
    const competing = {...confirmHistory, ticket: otherPreview.json().ticket};
    const attempts = [confirmHistory, competing];
    const results = await Promise.all(attempts.map(payload => historicalAction(cookies, payload)));
    assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 409]);
    const winner = results.findIndex(r => r.statusCode === 200);
    const posted = results[winner]!;
    const retried = await historicalAction(cookies, attempts[winner]!);
    assert.equal(retried.statusCode, 200, retried.body);
    assert.equal(posted.json().fact, retried.json().fact);
    assert.equal((await historicalAction(cookies, {mode: "preview"})).statusCode, 409);
    const historyList = await webApp.inject({
      method: "GET", url: `/api/v2/orders/${historical.order}/unreleased-reversals?propertyId=${property}`, cookies,
    });
    assert.deepEqual(historyList.json().items, []);
    assert.deepEqual(historyList.json().originalReleaseReceipts, []);
    assert.deepEqual(historyList.json().receipts, [{
      operation: posted.json().operation, fact: posted.json().fact, reference: historical.reference,
      amountMinor: historical.billMinor, username: "admin", singleAdmin: true,
    }]);
    const releasedUrl = `${historicalPath}/allocations/${historical.shares[0]!.allocation}/impact?propertyId=${property}`;
    assert.equal((await webApp.inject({method: "GET", url: releasedUrl, cookies})).statusCode, 409);
    const historicalDetail = await webApp.inject({method: "GET", url: "/api/v1/orders/" + historical.order, cookies});
    assert.equal(historicalDetail.json().amounts.collectionDifference.minorUnits, 0);
    const historyAudit = await control.selectFrom("audit_entries").select(["subject_id","credential_id","metadata"])
      .where("command_id","=",posted.json().operation).where("action","=","SINGLE_BILL_REPAIR").executeTakeFirstOrThrow();
    const metadata = historyAudit.metadata as {
      approval: string; participatedInOriginalOrReversal: boolean; webSessionId: string; links: unknown[];
    };
    assert.equal(metadata.approval, "PROPERTY_ADMIN_HISTORICAL_V1");
    assert.equal(metadata.participatedInOriginalOrReversal, true);
    assert.equal(historyAudit.subject_id, demo.administratorSubjectId);
    assert.equal(metadata.webSessionId, historyAudit.credential_id);
    assert.equal(metadata.links.length, historical.shares.length);
    assert.deepEqual((await historyReceipts()).rows, originals);

    const freshPath = `/api/v2/orders/${fresh.order}/unreleased-reversals/${fresh.bill}`;
    const soloStatus = await webApp.inject({
      method: "GET",
      url: freshPath + "/review?propertyId=" + property,
      cookies,
    });
    assert.equal(soloStatus.json().singleAdmin, true, soloStatus.body);
    const solo = (user: typeof cookies, payload: Record<string, unknown>) =>
      webApp.inject({
        method: "POST",
        url: freshPath + "/action",
        cookies: user,
        payload: { propertyId: property, ...payload },
      });
    assert.equal((await solo(clerk, { mode: "preview" })).statusCode, 403);
    const adminPreview = await solo(cookies, { mode: "preview" });
    assert.equal(adminPreview.statusCode, 200, adminPreview.body);
    const confirmSolo = { mode: "execute", confirmation: true, ticket: adminPreview.json().ticket };
    await control
      .updateTable("staff_profile_assignments")
      .set({ profile: "STAFF" })
      .where("subject_id", "=", demo.administratorSubjectId)
      .where("property_id", "=", property)
      .execute();
    assert.equal((await solo(cookies, confirmSolo)).statusCode, 403);
    await control
      .updateTable("staff_profile_assignments")
      .set({ profile: "ADMIN" })
      .where("subject_id", "=", demo.administratorSubjectId)
      .where("property_id", "=", property)
      .execute();
    const [first, repeat] = await Promise.all([solo(cookies, confirmSolo), solo(cookies, confirmSolo)]);
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(repeat.statusCode, 200, repeat.body);
    assert.equal(first.json().fact, repeat.json().fact);
    assert.equal(first.json().dueMinor, 0);
    const soloAudit = await control
      .selectFrom("audit_entries")
      .select(["metadata", "subject_id"])
      .where("command_id", "=", first.json().operation)
      .executeTakeFirstOrThrow();
    assert.equal(soloAudit.subject_id, demo.administratorSubjectId);
    assert.equal((soloAudit.metadata as { approval: string }).approval, "PROPERTY_ADMIN_V1");
    const amounts = soloAudit.metadata as { before: unknown; after: unknown };
    assert.deepEqual(amounts.before, { netMinor: 4000, dueMinor: 15000 });
    assert.deepEqual(amounts.after, { netMinor: 19000, dueMinor: 0 });

    // This second split bill has affirmative instructions in its original confirmations.
    // Exercise real command, event and receipt creation inside the isolated database.
    const directBill = "fixture-original-release";
    await sql`INSERT INTO external_payment_bills
      (id,source_id,merchant_id,property_id,kind,reference,original_trade_no,transaction_id,amount_minor,occurred_at,state)
      VALUES (${directBill},'s','m',${property},'COLLECTION',${directBill},${directBill},${directBill},8800,'2026-10-01','SUCCESS')`.execute(control);
    const directParts = [];
    for (const [index, amount] of [5800,3000].entries()) {
      const sourceOrder = splitParts[index]!.order;
      const collected = await apply({commandType: "RECORD_COLLECTION", input: {
        propertyId: property, orderId: sourceOrder, method: "WECOM", amountMinor: amount,
        externalPaymentBillId: directBill, transactionReference: directBill, note: "Original release fixture",
      }}, control);
      const fact = collected.factRefs[0]!;
      const allocation = await control.selectFrom("external_payment_allocations").select("id")
        .where("collection_fact_id", "=", fact).executeTakeFirstOrThrow();
      directParts.push({orderId: sourceOrder, amount, fact, allocation: allocation.id});
    }
    await apply({commandType: "CANCEL_ORDER", input: {propertyId: property, orderId: directParts[0]!.orderId}}, control);
    await t.test("post-reversal requests on a split bill preserve each hold until release is authorised", async () => {
      async function assertStillHeld() {
        const read = await webApp.inject({method: "GET", cookies,
          url: `/api/v2/external-payments?propertyId=${property}&kind=COLLECTION&status=ALL&billId=${splitBill}`});
        assert.equal(read.statusCode, 200, read.body);
        const item = read.json().items[0];
        assert.equal(item.amountMinor, 8800);
        assert.equal(item.allocatedMinor, 8800);
        assert.equal(item.remainingMinor, 0);
        assert.equal(item.allocations.length, 2);
        assert.ok(item.allocations.every((allocation: {released: boolean}) => !allocation.released));
        const events = await sql<{count: number}>`
          SELECT count(*)::integer AS count FROM payment_allocation_events
          WHERE property_id=${property} AND bill_id=${splitBill} AND event_type='ALLOCATION_RELEASED'
        `.execute(control);
        assert.equal(events.rows[0]!.count, 0);
      }
      const cancelled = await control.selectFrom("orders").select("status")
        .where("id", "=", splitParts[0]!.order).executeTakeFirstOrThrow();
      assert.equal(cancelled.status, "CANCELLED");
      await assertStillHeld();
      for (const part of splitParts) {
        const impactUrl = `/api/v2/orders/${part.order}/unreleased-reversals/${splitBill}/allocations/${part.allocation}/impact`;
        const impact = await webApp.inject({method: "GET", url: impactUrl + "?propertyId=" + property, cookies});
        assert.equal(impact.statusCode, 200, impact.body);
        assert.deepEqual(impact.json(), {
          reference: splitBill, allocationId: part.allocation, originalFactId: part.fact, reversalFactId: part.reversal,
          amountMinor: part.amount, currentRemainingMinor: 0, projectedRemainingMinor: part.amount,
        });
        assert.equal((await webApp.inject({method: "GET", url: impactUrl + "?propertyId=" + property, cookies: clerk})).statusCode, 403);
        assert.equal((await webApp.inject({method: "GET", url: impactUrl + "?propertyId=other-property", cookies})).statusCode, 403);
        const requestUrl = impactUrl.replace(/impact$/, "release-requests");
        const payload = {propertyId: property, confirmed: true, impact: impact.json()};
        for (const invalid of [
          {url: requestUrl, payload: {...payload, targetOrderId: "other-order"}},
          {url: requestUrl, payload: {...payload, impact: {...payload.impact, fundingPurpose: "OTHER"}}},
          {url: requestUrl, payload: {...payload, confirmed: "true"}},
          {url: requestUrl + "?autoMatch=true", payload},
        ]) {
          const rejected = await webApp.inject({method: "POST", cookies, ...invalid});
          assert.equal(rejected.statusCode, 400, rejected.body);
        }
        const rejectedAudit = await sql`SELECT id FROM audit_entries
          WHERE action='REQUEST_STANDALONE_ALLOCATION_RELEASE'
            AND target_refs=${JSON.stringify([property, part.order, splitBill, part.allocation])}::jsonb`.execute(control);
        assert.equal(rejectedAudit.rows.length, 0);
        const submit = (session: typeof cookies, snapshot = impact.json()) => webApp.inject({
          method: "POST", cookies: session, url: requestUrl,
          payload: {propertyId: property, confirmed: true, impact: snapshot},
        });
        assert.equal((await submit(clerk)).statusCode, 403);
        assert.equal((await submit(cookies, {...impact.json(), currentRemainingMinor: 1})).statusCode, 409);
        const [first, retry] = await Promise.all([submit(cookies), submit(cookies)]);
        assert.equal(first.statusCode, 200, first.body);
        assert.equal(retry.statusCode, 200, retry.body);
        assert.deepEqual(first.json(), retry.json());
        assert.equal(first.json().status, "REQUEST_RECORDED");
        assert.equal(first.json().receipt, undefined);
        const entry = await sql<{username: string; refs: string[]; subject: string; session: string; destination: unknown;
          sourceReceipts: {originalReceiptId: string; reversalReceiptId: string}}>`
          SELECT e.metadata->>'username' AS username,e.target_refs AS refs,e.subject_id AS subject,
            w.id AS session,e.metadata->'sourceReceipts' AS "sourceReceipts",e.metadata->'requestedDestination' AS destination
          FROM audit_entries e JOIN web_sessions w ON w.id=e.credential_id AND w.subject_id=e.subject_id
          WHERE e.id=${first.json().requestId} AND e.action='REQUEST_STANDALONE_ALLOCATION_RELEASE'
          AND e.command_id IS NULL`.execute(control);
        assert.equal(entry.rows.length, 1);
        assert.equal(entry.rows[0]!.subject, demo.administratorSubjectId);
        assert.equal(entry.rows[0]!.username, first.json().actor);
        assert.deepEqual(entry.rows[0]!.refs, [property, part.order, splitBill, part.allocation]);
        assert.deepEqual(entry.rows[0]!.destination, {kind: "ORIGINAL_BILL_AVAILABLE_BALANCE", propertyId: property, billId: splitBill});
        const committed = await sql<{fact: string; receipt: string}>`
          SELECT f.fact_id AS fact, c.id AS receipt FROM collection_facts f
          JOIN command_receipts c ON c.command_id=f.command_id AND c.business_committed
          WHERE f.order_id=${part.order} AND f.fact_id IN (${part.fact},${part.reversal})`.execute(control);
        const receipts = new Map(committed.rows.map(row => [row.fact, row.receipt]));
        assert.equal(receipts.size, 2);
        assert.deepEqual(entry.rows[0]!.sourceReceipts, {
          originalReceiptId: receipts.get(part.fact), reversalReceiptId: receipts.get(part.reversal),
        });
        const wrongOrder = splitParts.find(other => other.order !== part.order)!.order;
        assert.equal((await webApp.inject({method: "GET", url: impactUrl.replace(part.order, wrongOrder) + "?propertyId=" + property, cookies})).statusCode, 404);
        await assertStillHeld();
      }
    });
    await t.test("independently authorised lodging shares post once, with their own receipts and 0 → 58 → 88 available", async () => {
      const authorizations = () => sql<{count: number}>`SELECT count(*)::integer AS count
        FROM pms_release_permissions.confirmations`.execute(control);
      assert.deepEqual((await authorizations()).rows, [{count: 0}]);
      assert.deepEqual((await sql`SELECT count(*)::int n FROM pms_release_permissions.grants`.execute(control)).rows, [{n: 0}]);
      const acl = await sql<{rolname: string; accessible: boolean}>`SELECT rolname,
        has_schema_privilege(oid,'pms_release_permissions','CREATE,USAGE') AS accessible
        FROM pg_roles WHERE rolname IN ('qintopia_runtime','qintopia_reconciliation_service')`.execute(control);
      assert.equal(acl.rows.length, 2);
      assert.ok(acl.rows.every(r => !r.accessible));
      const funds = () => webApp.inject({method: "GET", cookies,
        url: `/api/v2/external-payments?propertyId=${property}&kind=COLLECTION&status=ALL&billId=${splitBill}`});
      const ledger = () => sql`SELECT f.fact_id,f.order_id,f.net_effect_minor FROM collection_facts f
        WHERE f.order_id IN (${splitParts[0]!.order},${splitParts[1]!.order}) ORDER BY f.fact_id`.execute(control);
      const originalFacts = (await ledger()).rows;
      const readFunds = async () => {
        const read = await funds();
        assert.equal(read.statusCode, 200, read.body);
        return read.json().items[0].remainingMinor as number;
      };
      const balances = [await readFunds()];
      const committed = new Set<string>();
      for (const part of splitParts) {
        const orderBase = `/api/v2/orders/${part.order}/unreleased-reversals`;
        const shareBase = `${orderBase}/${splitBill}/allocations/${part.allocation}`;
        const read = await webApp.inject({method: "GET", url: shareBase + "/impact?propertyId=" + property, cookies});
        assert.equal(read.statusCode, 200, read.body);
        const impact = read.json();
        const payload = {propertyId: property, confirmed: true, impact};
        const post = (body: Record<string, unknown> = payload, session = cookies) =>
          webApp.inject({method: "POST", url: shareBase + "/releases", cookies: session, payload: body});
        assert.equal((await post({...payload, matchOrderId: part.order})).statusCode, 400);
        assert.equal((await webApp.inject({method:"POST",url:shareBase + "/releases?autoMatch=true",cookies,payload})).statusCode, 400);
        assert.equal((await post({...payload, confirmed: "true"})).statusCode, 400);
        assert.equal((await post({...payload, propertyId: "other-property"})).statusCode, 403);
        assert.equal((await post(payload, clerk)).statusCode, 403);
        const enabled = process.env.PMS_PAYMENT_ALLOCATION_ENABLED;
        try {
          process.env.PMS_PAYMENT_ALLOCATION_ENABLED = "false";
          assert.equal((await post()).statusCode, 400);
        } finally {
          process.env.PMS_PAYMENT_ALLOCATION_ENABLED = enabled;
        }
        const source = (await sql<{registration: string; reversal: string; status: string}>`
          SELECT c.id AS registration,rc.id AS reversal,o.status FROM collection_facts f
          JOIN orders o ON o.id=f.order_id JOIN command_receipts c ON c.command_id=f.command_id
          JOIN collection_facts r ON r.reverses_fact_id=f.fact_id JOIN command_receipts rc ON rc.command_id=r.command_id
          WHERE f.fact_id=${part.fact} AND r.fact_id=${part.reversal}`.execute(control)).rows[0]!;
        // A real login, application or receipt cannot substitute for a confirmed
        // share. The service rejects an unissued ID even with valid session proof.
        const login = await control.selectFrom("web_sessions").select("id").where("secret_hash","=",sha256(cookies.qintopia_session)).executeTakeFirstOrThrow();
        async function postFromService(decisionId: string, allocation = part.allocation) {
          const serviceDb = createDatabase(url("qintopia_reconciliation_service", "web_fixture"));
          const proof = sha256(stableJson(["RELEASE_REVERSED_LODGING_ALLOCATION", property, part.order, splitBill,
            allocation, actor.subjectId, login.id, impact, decisionId]) + sha256(cookies.qintopia_session));
          try {
            return await sql`SELECT public.qintopia_release_reversed_lodging_allocation(
              ${property},${part.order},${splitBill},${allocation},${actor.subjectId},${login.id},${proof},
              ${JSON.stringify(impact)}::jsonb,'isolated clone restore',${decisionId})`.execute(serviceDb);
          } finally {
            await serviceDb.destroy();
          }
        }
        await assert.rejects(postFromService("unissued"), {code:"42501"});
        assert.equal((await post({...payload, impact: {...impact, amountMinor: part.amount + 1}})).statusCode, 409);
        if (balances.at(-1)! > 0) assert.equal((await post({...payload,
          impact: {...impact, currentRemainingMinor: 0, projectedRemainingMinor: part.amount}})).statusCode, 409);
        assert.equal(await readFunds(), balances.at(-1));
        // Throw after the allocation and event have been inserted; an unsuccessful
        // transaction must leave no posting, audit or partial balance movement.
        if (!committed.size) {
          await sql`CREATE FUNCTION fixture_interrupt_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'isolated receipt rollback'; END $$`.execute(control);
          await sql`CREATE TRIGGER fixture_interrupt_receipt BEFORE INSERT ON standalone_allocation_release_postings
            FOR EACH ROW EXECUTE FUNCTION fixture_interrupt_receipt()`.execute(control);
          assert.equal((await post()).statusCode, 409);
          assert.equal(await readFunds(), 0);
          await sql`DROP TRIGGER fixture_interrupt_receipt ON standalone_allocation_release_postings`.execute(control);
          const confirmation = (await sql<{id: string}>`SELECT id FROM pms_release_permissions.confirmations
            WHERE allocation_id=${part.allocation} AND session_id=${login.id}`.execute(control)).rows[0]!;
          await assert.rejects(postFromService(confirmation.id, splitParts[1]!.allocation), {code: "42501"});
          await sql`UPDATE staff_profile_assignments SET profile='STAFF'
            WHERE subject_id=${actor.subjectId} AND property_id=${property}`.execute(control);
          try {
            await assert.rejects(postFromService(confirmation.id), {code:"42501"});
          } finally {
            await sql`UPDATE staff_profile_assignments SET profile='ADMIN'
              WHERE subject_id=${actor.subjectId} AND property_id=${property}`.execute(control);
          }
          assert.equal(await readFunds(), 0);
        }
        const replies = await Promise.all([post(), post()]);
        for (const reply of replies) assert.equal(reply.statusCode, 200, reply.body);
        assert.deepEqual(replies[0]!.json(), replies[1]!.json());
        const {status, receipt} = replies[0]!.json();
        assert.equal(status, "RELEASED");
        assert.equal(receipt.actorId, actor.subjectId);
        assert.equal(receipt.actor, "admin");
        assert.match(receipt.authorizationId, /^release_authorization_/);
        assert.equal(receipt.amountMinor, part.amount);
        assert.equal(receipt.allocationId, part.allocation);
        assert.equal(receipt.beforeRemainingMinor, balances.at(-1));
        balances.push(await readFunds());
        assert.equal(receipt.remainingMinor, balances.at(-1));
        assert.ok(![source.registration,source.reversal].includes(receipt.receiptId));
        committed.add(receipt.receiptId);
        const list = await webApp.inject({method: "GET", url: orderBase + "?propertyId=" + property, cookies});
        assert.equal(list.statusCode, 200, list.body);
        assert.deepEqual(list.json().standaloneReleaseReceipts, [receipt]);
        const trace = await sql`SELECT p.receipt_id AS receipt, e.subject_id AS actor, ev.event_id AS event
          FROM standalone_allocation_release_postings p JOIN audit_entries e ON e.command_id=p.command_id
          JOIN command_receipts r ON r.id=p.receipt_id AND r.command_id=p.command_id AND r.business_committed
          JOIN payment_allocation_events ev ON ev.event_id=p.event_id AND ev.bill_id=p.bill_id AND ev.event_type='ALLOCATION_RELEASED'
          JOIN pms_release_permissions.confirmations c ON c.id=e.metadata->>'confirmationId'
            AND c.document=e.metadata->'authorization' AND c.allocation_id=p.allocation_id
            AND c.subject_id=e.subject_id AND c.session_id=e.credential_id
          WHERE p.allocation_id=${part.allocation} AND c.document->>'destination'='ORIGINAL_BILL_AVAILABLE_BALANCE'
            AND e.credential_id=e.metadata->>'sessionId'`.execute(control);
        assert.deepEqual(trace.rows, [{receipt: receipt.receiptId, actor: actor.subjectId, event: receipt.eventId}]);
        assert.deepEqual((await post()).json().receipt, receipt);
        t.diagnostic(`Isolated receipt ${receipt.receiptId}: ${receipt.amountMinor} minor units, actor ${receipt.actor}, available ${receipt.remainingMinor}`);
      }
      assert.deepEqual(balances, [0, 5800, 8800]);
      assert.equal(committed.size, 2);
      assert.deepEqual((await authorizations()).rows, [{count: 2}]);
      assert.deepEqual((await ledger()).rows, originalFacts);
      const events = await sql`SELECT count(*)::integer AS n FROM payment_allocation_events
        WHERE bill_id=${splitBill} AND event_type='ALLOCATION_RELEASED'`.execute(control);
      assert.deepEqual(events.rows, [{n: 2}]);
    });
    const balance = async () => {
      const read = await webApp.inject({method: "GET", cookies,
        url: `/api/v2/external-payments?propertyId=${property}&kind=COLLECTION&status=ALL&billId=${directBill}`});
      assert.equal(read.statusCode, 200, read.body);
      return read.json().items[0].remainingMinor as number;
    };
    let beforeMinor = 0;
    assert.equal(await balance(), beforeMinor);
    for (const part of directParts) {
      const original = await apply({commandType: "REVERSE_FACT", input: {propertyId: property, orderId: part.orderId,
        reversesFactId: part.fact, releaseExternalPaymentAllocation: true, note: "Release at original reversal"}}, control);
      const base = `/api/v2/orders/${part.orderId}/unreleased-reversals`;
      const list = await webApp.inject({method: "GET", cookies, url: base + "?propertyId=" + property});
      assert.equal(list.statusCode, 200, list.body);
      assert.equal(list.json().originalReleaseReceipts.length, 1);
      const [receipt] = list.json().originalReleaseReceipts;
      assert.equal(receipt.receiptId, original.receiptId);
      assert.equal(receipt.actorId, actor.subjectId);
      assert.equal(receipt.actor, "admin");
      assert.equal(receipt.allocationId, part.allocation);
      assert.equal(receipt.amountMinor, part.amount);
      const impact = {reference: directBill, allocationId: part.allocation, originalFactId: part.fact,
        reversalFactId: original.factRefs[0], amountMinor: part.amount, currentRemainingMinor: beforeMinor,
        projectedRemainingMinor: beforeMinor + part.amount};
      const recover = (scope = property, value = impact) => webApp.inject({method: "POST", cookies,
        url: `${base}/${directBill}/allocations/${part.allocation}/release-requests`,
        payload: {propertyId: scope, confirmed: true, impact: value}});
      for (const response of await Promise.all([recover(), recover()])) {
        assert.equal(response.statusCode, 200, response.body);
        assert.deepEqual(response.json(), {status: "RELEASED_AT_REVERSAL", receipt});
      }
      assert.equal((await recover("other-property")).statusCode, 403);
      assert.equal((await recover(property, {...impact, originalFactId: "unrelated-fact"})).statusCode, 409);
      beforeMinor += part.amount;
      assert.equal(await balance(), beforeMinor);
    }
  } finally {
    await webApp.close();
    await control.destroy();
    await new Promise<void>((resolve) => service.close(() => resolve()));
  }
  await t.test("scoped administrator Token releases 58 and 30, resumes after interruption, matches once and verifies both balances", async () => {
    const name = "web_token_fixture";
    const control = createDatabase(url("fixture_root",name));
    const socket = join(temp,"token.sock");
    const server = createReconciliationService(async database => {
      assert.equal(database,name);
      return "isolated restored Token fixture";
    });
    process.env.SINGLE_BILL_MAINTENANCE_URL=url("qintopia_reconciliation_service",name);
    await new Promise<void>(resolve=>server.listen(socket,resolve));
    const api=await buildServer(createDatabase(url("qintopia_runtime",name)),{reconciliationSocketPath:socket});
    const input={reference:splitBill,amountMinor:8800,targetOrderId:matchTarget};
    const post=(action:string, key:string, payload:Record<string,unknown>=input)=>api.inject({
      method:"POST",url:"/api/v2/lodging-payment-matches/"+action,headers:{authorization:"Bearer "+key},payload});
    const issue=async (key:string,ceiling:string[])=>apply({commandType:"ISSUE_TOKEN",input:{
      propertyId:property,subjectId:demo.administratorSubjectId,label:"Isolated lodging release",
      accessCeiling:"WRITE",commandCeiling:ceiling,expiresAt:new Date(Date.now()+86400000).toISOString(),tokenSecret:key}},control);
    try {
      await apply({commandType:"CANCEL_ORDER",input:{propertyId:property,orderId:splitParts[0]!.order}},control);
      const narrow="qtp_"+randomBytes(32).toString("base64url");
      let key="qtp_"+randomBytes(32).toString("base64url");
      await issue(narrow,["RECORD_COLLECTION","REVERSE_FACT"]);
      await issue(key,["RECORD_COLLECTION","REVERSE_FACT","RELEASE_REVERSED_LODGING_ALLOCATION"]);
      const tokenFor=(secret:string)=>control.selectFrom("api_tokens").select("id").where("secret_hash","=",sha256(secret)).executeTakeFirstOrThrow();
      const firstToken=await tokenFor(key);
      assert.equal((await post("preview",narrow)).statusCode,403);
      assert.equal((await post("preview",demo.readToken)).statusCode,403);
      assert.equal((await post("preview",key,{...input,propertyId:"other-property"})).statusCode,400);
      // The same person is a real administrator in two properties. Only the
      // credential's own property may be used to resolve a bank reference.
      const other = "prop_other_lodging_test";
      const otherSecret = "qtp_"+randomBytes(32).toString("base64url");
      await control.transaction().execute(async trx => {
        await trx.insertInto("properties").values({id:other,code:other,name:"Other fixture",timezone:"Asia/Shanghai",currency:"CNY"}).execute();
        await trx.insertInto("subject_property_grants").values({subject_id:actor.subjectId,property_id:other,access_level:"WRITE"}).execute();
        await trx.insertInto("staff_profile_assignments").values({subject_id:actor.subjectId,property_id:other,profile:"ADMIN"}).execute();
        await sql`INSERT INTO subject_command_grants(subject_id,property_id,command_type)
          SELECT ${actor.subjectId},${other},command_type FROM staff_command_profile_catalog WHERE profile='ADMIN'`.execute(trx);
        await sql`INSERT INTO api_tokens(id,subject_id,label,secret_hash,property_scope,access_ceiling,expires_at)
          VALUES ('token_other_fixture',${actor.subjectId},'Other property fixture',${sha256(otherSecret)},${other},'WRITE',now()+interval '1 day')`.execute(trx);
        await sql`INSERT INTO token_command_ceilings(token_id,subject_id,property_id,command_type)
          SELECT 'token_other_fixture',${actor.subjectId},${other},command_type FROM staff_command_profile_catalog
          WHERE profile='ADMIN' AND command_type IN ('RELEASE_REVERSED_LODGING_ALLOCATION','RECORD_COLLECTION','REVERSE_FACT')`.execute(trx);
      });
      assert.equal((await post("preview",otherSecret)).statusCode,404);
      const get=async()=>{const res=await post("status",key);assert.equal(res.statusCode,200,res.body);return res.json()};
      const initial=await get();
      assert.equal(initial.availableMinor,0); assert.equal(initial.orderDueMinor,8800);
      assert.deepEqual(initial.shares.map((s:{receipt:unknown})=>s.receipt),[null,null]);
      let confirmation={...input,expectedPlanHash:initial.planHash,confirmed:true};
      assert.equal((await post("confirm",key,{...confirmation,expectedPlanHash:"a".repeat(64)})).statusCode,409);
      await apply({commandType:"REVOKE_TOKEN",input:{propertyId:property,tokenId:firstToken.id}},control);
      assert.equal((await post("confirm",key,confirmation)).statusCode,401);
      key="qtp_"+randomBytes(32).toString("base64url");
      await issue(key,["RECORD_COLLECTION","REVERSE_FACT","RELEASE_REVERSED_LODGING_ALLOCATION"]);
      const token=await tokenFor(key);
      assert.equal((await post("confirm",key,confirmation)).statusCode,409);
      confirmation={...confirmation,expectedPlanHash:(await get()).planHash};
      await sql`CREATE FUNCTION fixture_interrupt_second_token_release() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.receipt->>'amountMinor'='3000' THEN RAISE EXCEPTION 'isolated interruption'; END IF; RETURN NEW; END $$`.execute(control);
      await sql`CREATE TRIGGER fixture_interrupt_token_release BEFORE INSERT ON standalone_allocation_release_postings
        FOR EACH ROW EXECUTE FUNCTION fixture_interrupt_second_token_release()`.execute(control);
      assert.equal((await post("confirm",key,confirmation)).statusCode,409);
      const partial=await get();
      assert.equal(partial.status,"IN_PROGRESS"); assert.equal(partial.availableMinor,5800);
      assert.equal(partial.orderDueMinor,8800); assert.equal(partial.collectionReceipt,null);
      assert.equal(partial.shares[0].receipt.tokenId,token.id); assert.equal(partial.shares[1].receipt,null);
      await sql`DROP TRIGGER fixture_interrupt_token_release ON standalone_allocation_release_postings`.execute(control);
      const attempts=await Promise.all([post("confirm",key,confirmation),post("confirm",key,confirmation)]);
      assert.ok(attempts.some(reply=>reply.statusCode===200 && reply.json().status==="COMPLETED"),
        attempts.map(reply=>reply.body).join("\n"));
      const result=await get();
      assert.equal(result.status,"COMPLETED");
      assert.equal(result.orderDueMinor,0); assert.equal(result.availableMinor,0);
      assert.equal(result.shares[0].receipt.receiptId,partial.shares[0].receipt.receiptId);
      assert.deepEqual(result.shares.map((s:{receipt:{beforeRemainingMinor:number;remainingMinor:number}})=>[
        s.receipt.beforeRemainingMinor,s.receipt.remainingMinor]),[[0,5800],[5800,8800]]);
      assert.equal(result.collectionReceipt.commandType,"RECORD_COLLECTION");
      assert.equal(result.collectionReceipt.businessCommitted,true);
      assert.equal(new Set([...result.shares.map((s:{receipt:{receiptId:string}})=>s.receipt.receiptId),result.collectionReceipt.receiptId]).size,3);
      for(const repeat of await Promise.all([post("confirm",key,confirmation),post("confirm",key,confirmation),post("status",key)])){
        assert.equal(repeat.statusCode,200,repeat.body); assert.deepEqual(repeat.json(),result);
      }
      const official=await api.inject({method:"GET",url:"/api/v1/receipts/"+result.collectionReceipt.receiptId,headers:{authorization:"Bearer "+key}});
      assert.equal(official.statusCode,200,official.body);
      assert.deepEqual(official.json().factRefs,[result.collectionReceipt.factId]);
      for (const share of result.shares) {
        const recovered = await api.inject({method:"GET",url:"/api/v1/receipts/"+share.receipt.receiptId,
          headers:{authorization:"Bearer "+key}});
        assert.equal(recovered.statusCode,200,recovered.body);
        assert.equal(recovered.json().commandType,"RELEASE_REVERSED_LODGING_ALLOCATION");
      }
      assert.equal((await sql`SELECT p.command_id FROM standalone_allocation_release_postings p
        JOIN audit_entries a ON a.command_id=p.command_id WHERE p.bill_id=${splitBill}
          AND a.subject_id=${demo.administratorSubjectId} AND a.credential_id=${token.id}
          AND a.metadata->>'credentialType'='TOKEN' AND NOT a.metadata ? 'sessionId'`.execute(control)).rows.length,2);
      t.diagnostic("Token: available 0 -> 5800 -> 8800 -> 0 minor units; target due 8800 -> 0; two release receipts and one collection receipt.");
    } finally {
      await api.close(); await control.destroy(); await new Promise<void>(resolve=>server.close(()=>resolve()));
    }
  });
  if (process.env.PMS_TEST_BROWSER_EXECUTABLE) {
    const { chromium } = await import("@playwright/test");
    const uiSocket = join(temp, "browser.sock");
    const uiService = createReconciliationService(async () => "isolated browser clone");
    await new Promise<void>((resolve, reject) => {
      uiService.once("error", reject);
      uiService.listen(uiSocket, resolve);
    });
    process.env.SINGLE_BILL_MAINTENANCE_URL = url("qintopia_reconciliation_service", "web_ui_fixture");
    const oldOrigin = process.env.WEB_ORIGIN;
    const origin = "http://127.0.0.1:49283";
    process.env.WEB_ORIGIN = origin;
    const uiApp = await buildServer(createDatabase(url("qintopia_runtime", "web_ui_fixture")), {
      reconciliationSocketPath: uiSocket,
    });
    const browser = await chromium.launch({
      executablePath: process.env.PMS_TEST_BROWSER_EXECUTABLE,
      headless: true,
    });
    try {
      await uiApp.listen({ host: "127.0.0.1", port: 49283 });
      const browserLogin = async (username: string) => {
        const context = await browser.newContext();
        const login = await uiApp.inject({
          method: "POST",
          url: "/api/v1/auth/login",
          payload: { username, password: "demo-pass-2026" },
        });
        assert.equal(login.statusCode, 200, login.body);
        await context.addCookies([
          {
            name: "qintopia_session",
            value: login.cookies.find((c) => c.name === "qintopia_session")!.value,
            url: origin,
          },
        ]);
        return context;
      };
      const initiator = await browser.newContext();
      const adminPage = await initiator.newPage();
      const browserDb = createDatabase(url("fixture_root","web_ui_fixture"));
      try {
        await apply({commandType: "CANCEL_ORDER", input: {propertyId: property, orderId: splitParts[0]!.order}}, browserDb);
        assert.deepEqual((await sql`SELECT (SELECT count(*)::int FROM pms_release_permissions.confirmations) AS confirmations,
          (SELECT count(*)::int FROM pms_release_permissions.grants) AS grants`.execute(browserDb)).rows, [{confirmations: 0, grants: 0}]);
        await adminPage.goto(origin + "/");
        await adminPage.getByLabel("账号", {exact: true}).fill("admin");
        await adminPage.getByLabel("密码", {exact: true}).fill("demo-pass-2026");
        const loggedIn = adminPage.waitForResponse(r => r.url().endsWith("/api/v1/auth/login"));
        await adminPage.getByRole("button", {name: "进入工作台", exact: true}).click();
        assert.equal((await loggedIn).status(), 200);
        const readBill = async () => {
          const res = await initiator.request.get(origin + `/api/v2/external-payments?propertyId=${property}&kind=COLLECTION&status=ALL&billId=${splitBill}`);
          assert.equal(res.status(), 200);
          return (await res.json()).items[0];
        };
        const balances = [(await readBill()).remainingMinor];
        const receiptIds = new Set<string>();
        for (const part of splitParts) {
          await adminPage.goto(origin + "/orders/" + part.order);
          const section = adminPage.getByText("核对已冲销的企微收款占用", {exact: true});
          await section.click();
          const row = adminPage.getByRole("row").filter({hasText: splitBill});
          await row.getByRole("button", {name: "查看释放影响"}).click();
          const release = adminPage.waitForResponse(r => r.url().endsWith("/allocations/" + part.allocation + "/releases"));
          await row.getByRole("button", {name: "确认只释放本笔"}).click();
          const ack = await release;
          assert.equal(ack.status(), 200, await ack.text());
          const {receipt} = await ack.json();
          assert.equal(receipt.amountMinor, part.amount);
          assert.equal(receipt.actor, "admin");
          assert.equal(receipt.beforeRemainingMinor, balances.at(-1));
          await adminPage.getByRole("status").filter({hasText: receipt.receiptId}).waitFor();
          await adminPage.reload();
          await section.click();
          await adminPage.getByRole("status").filter({hasText: receipt.receiptId}).waitFor();
          const bill = await readBill();
          balances.push(bill.remainingMinor);
          assert.equal(receipt.remainingMinor, bill.remainingMinor);
          const repeated = await initiator.request.post(ack.url(), {data: ack.request().postDataJSON()});
          assert.equal(repeated.status(), 200);
          assert.deepEqual((await repeated.json()).receipt, receipt);
          receiptIds.add(receipt.receiptId);
          t.diagnostic(`PMS browser: ${receipt.actor} released ${receipt.amountMinor}, balance ${receipt.beforeRemainingMinor} → ${bill.remainingMinor}; replay ${receipt.receiptId}`);
        }
        assert.deepEqual(balances, [0,5800,8800]);
        assert.equal(receiptIds.size, 2);
        assert.deepEqual((await sql`SELECT (SELECT count(*)::int FROM pms_release_permissions.confirmations) AS confirmations,
          (SELECT count(*)::int FROM pms_release_permissions.grants) AS grants,
          (SELECT count(*)::int FROM payment_allocation_events WHERE bill_id=${splitBill} AND event_type='ALLOCATION_RELEASED') AS releases
        `.execute(browserDb)).rows, [{confirmations: 2, grants: 0, releases: 2}]);
      } finally {
        await browserDb.destroy();
      }
      await adminPage.goto(origin + "/orders/" + order);
      await adminPage.getByText("核对已冲销的企微收款占用", { exact: true }).click({ timeout: 15000 });
      await adminPage.getByLabel("指定复核人").selectOption(plan.subject);
      await adminPage.getByRole("button", { name: "发起核销复核" }).click();
      await adminPage.getByRole("status").filter({ hasText: "已指定 operator" }).waitFor({ timeout: 10000 });
      const context = await browserLogin("operator");
      const page = await context.newPage();
      await page.goto(origin + "/orders/" + order);
      await page.getByText("核对已冲销的企微收款占用", { exact: true }).click({ timeout: 15000 });
      await page.getByRole("button", { name: /预览流水.*核销/ }).click({ timeout: 10000 });
      await page.getByRole("button", { name: "确认核销回原单" }).click({ timeout: 10000 });
      await page
        .getByRole("status")
        .filter({ hasText: /已核销.*至原单/ })
        .waitFor({ timeout: 15000 });
      const response = await context.request.get(origin + "/api/v1/orders/" + order);
      assert.equal((await response.json()).amounts.collectionDifference.minorUnits, 0);
      for (const target of [historical, fresh]) {
        await adminPage.goto(origin + "/orders/" + target.order);
        await adminPage.getByText("核对已冲销的企微收款占用", { exact: true }).click();
        await adminPage.getByRole("button", { name: /管理员单人纠错.*预览流水/ }).click();
        await adminPage.getByRole("button", { name: "确认核销回原单" }).click();
        await adminPage
          .getByRole("status")
          .filter({ hasText: /已核销.*至原单/ })
          .waitFor({ timeout: 15000 });
        await adminPage.getByRole("status").filter({ hasText: "管理员单人办理（admin）" }).waitFor({ timeout: 10000 });
        const detail = await initiator.request.get(origin + "/api/v1/orders/" + target.order);
        assert.equal((await detail.json()).amounts.collectionDifference.minorUnits, 0);
      }
    } finally {
      await browser.close();
      await uiApp.close();
      await new Promise<void>((resolve) => uiService.close(() => resolve()));
      if (oldOrigin === undefined) delete process.env.WEB_ORIGIN;
      else process.env.WEB_ORIGIN = oldOrigin;
    }
  }
  const lostReceiptPlan = { ...plan, database: "lost_receipt_fixture" };
  process.env.SINGLE_BILL_MAINTENANCE_URL = url("operator", "lost_receipt_fixture");
  // Drop only the successful write transaction's acknowledgement, after Postgres commits it.
  const wrote = new WeakSet<pg.Client>();
  const original = pg.Client.prototype.query;
  const hook = t.mock.method(pg.Client.prototype, "query", async function (this: pg.Client, ...args: unknown[]) {
    const query = args[0] as string | { text: string };
    const statement = (typeof query === "string" ? query : query.text).trim().toLowerCase();
    if (statement.startsWith("insert into external_payment_allocation_releases")) wrote.add(this);
    const result = await Reflect.apply(original, this, args);
    if (statement === "commit" && wrote.has(this)) throw new Error("fixture lost commit acknowledgement");
    return result;
  });
  try {
    await assert.rejects(run("execute", lostReceiptPlan), /fixture lost commit acknowledgement/);
  } finally {
    hook.mock.restore();
  }
  const recovered = await run("verify", lostReceiptPlan);
  assert.equal(recovered.status, "verified");
  assert.equal(recovered.dueMinor, 0);
  assert.deepEqual(await run("execute", lostReceiptPlan), recovered);
  process.env.SINGLE_BILL_MAINTENANCE_URL = url("operator");
  const [a, b] = await Promise.all([run("execute"), run("execute")]);
  assert.deepEqual(a, b);
  assert.equal(a.status, "verified");
  assert.equal(a.baseline, before.baseline);
  assert.deepEqual([a.netMinor, a.dueMinor, a.availableMinor], [19000, 0, 0]);
  assert.deepEqual(await run("verify"), a);
  assert.deepEqual(await run("execute"), a);
  assert.equal((await releases()).length, 3);
  const readback = await buildServer(createDatabase(url("qintopia_runtime")));
  try {
    const response = await readback.inject({ method: "GET", url: "/api/v1/orders/" + order, cookies });
    assert.equal(response.statusCode, 200, response.body);
    const { currentContractAmount, netRecordedCollection, collectionDifference } = response.json().amounts;
    assert.deepEqual(
      [currentContractAmount.minorUnits, netRecordedCollection.minorUnits, collectionDifference.minorUnits],
      [19000, 19000, 0],
    );
  } finally {
    await readback.close();
  }
});
