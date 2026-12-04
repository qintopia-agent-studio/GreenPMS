// Run with: node --import tsx --test scripts/operations/tests/reversed-allocation.pg-test.ts
// initdb/pg_ctl must be on PATH. All connections use a fresh private Unix socket.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { sql } from "kysely";
import pg from "pg";
import { stableHash } from "@qintopia/domain";
import { createCommandPreview, confirmCommandPreview, createDatabase } from "@qintopia/db";
import type { CommandEnvelope } from "@qintopia/contracts";
import { buildServer } from "../../../apps/api/src/server.ts";
import { demo } from "../../../packages/db/src/seed.ts";
import { resetDatabase } from "../../../tests/helpers/database.ts";
import { createQuoteForTesting } from "../../../packages/db/src/pricing-service.ts";
import { authScope } from "../../../tests/helpers/auth-principals.ts";
import { reconcileReversedAllocations } from "../../../packages/db/src/maintenance/reconcile-reversed-allocations.ts";
import type { ReconciliationPlan } from "../../../packages/db/src/maintenance/reversed-allocation-plan.ts";

test("sealed reconciliation runs only as the independent property administrator", { timeout: 120000 }, async (t) => {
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
  async function apply(command: CommandEnvelope) {
    const pre = await createCommandPreview(db, actor, command, meta());
    const receipt = await confirmCommandPreview(
      db,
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
  const quote = await createQuoteForTesting(db, {
    propertyId: property,
    inventoryUnitId: demo.roomId,
    stayType: "TRANSIENT",
    arrivalDate: "2028-12-01",
    departureDate: "2028-12-02",
    pricingPolicyVersionId: demo.transientPolicyId,
  });
  const order = (
    await apply({
      commandType: "CREATE_ORDER",
      input: {
        propertyId: property,
        quoteId: quote.quoteId,
        primaryGuest: { fullName: "Synthetic", nickname: "Fixture" },
        bookingChannelCode: "WECOM",
        targetCurrentContractAmountMinor: 19000,
        manualPriceAdjustmentReason: "Synthetic agreement",
      },
    })
  ).result!.orderId as string;
  await sql`INSERT INTO external_payment_sources(id,corp_id,enabled,matching_since,import_since,synced_until,baseline_complete) VALUES('s','c',true,'2026-09-01','2026-09-01',now(),true)`.execute(
    db,
  );
  await sql`INSERT INTO external_payment_accounts VALUES('s','m',${property})`.execute(db);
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
  const { version } = await db.selectFrom("orders").select("version").where("id", "=", order).executeTakeFirstOrThrow();
  const plan: ReconciliationPlan = {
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
  for (const database of ["refund_fixture", "lost_receipt_fixture"]) {
    await sql.raw("CREATE DATABASE " + database + " OWNER operator").execute(db);
    execFileSync("pg_restore", ["--exit-on-error", "-d", url("fixture_root", database), dump]);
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
