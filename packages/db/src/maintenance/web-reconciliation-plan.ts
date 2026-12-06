import { hasProspectiveReversals } from "./prospective-reconciliation.ts";
import { latestReview } from "./reconciliation-review.ts";
import assert from "node:assert/strict";
import { sql } from "kysely";
import { sha256, stableHash } from "@qintopia/domain";
import { createDatabase } from "../database.ts";
import { readReconciliationSnapshot } from "./reconciliation-snapshot.ts";
import type { ReconciliationPlan } from "./reversed-allocation-plan.ts";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";

export interface ReconciliationTarget {
  property: string;
  order: string;
  bill: string;
  subject: string;
}

export async function readRecoveryEvidence(database: string) {
  // The maintenance host attests successful restoration. The web client cannot
  // supply the backup, choose a database login or select a filesystem path.
  for (const path of ["/etc", "/etc/greenpms"]) {
    const info = await lstat(path);
    assert(info.isDirectory() && info.uid === 0 && !(info.mode & 0o022), "恢复核验目录无效");
  }
  const file = await open(
    "/etc/greenpms/reconciliation-recovery.json",
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    assert(info.isFile() && info.uid === 0 && !(info.mode & 0o022) && info.size <= 8192, "恢复核验记录无效");
    const record = JSON.parse(await file.readFile("utf8"));
    assert(
      record.database === database &&
        record.restored === true &&
        typeof record.backupId === "string" &&
        record.backupId.trim() &&
        typeof record.sha256 === "string" &&
        /^[0-9a-f]{64}$/.test(record.sha256) &&
        Number.isFinite(Date.parse(record.verifiedAt)) &&
        Date.parse(record.verifiedAt) <= Date.now(),
      "缺少本数据库的备份恢复核验记录",
    );
    return JSON.stringify({ backupId: record.backupId, sha256: record.sha256, verifiedAt: record.verifiedAt });
  } finally {
    await file.close();
  }
}

export async function buildWebReconciliationPlan(
  target: ReconciliationTarget,
  sessionId: string,
  secret: string,
  recovery = readRecoveryEvidence,
): Promise<ReconciliationPlan> {
  const url = process.env.SINGLE_BILL_MAINTENANCE_URL;
  assert(url, "缺少具名维护连接");
  const db = createDatabase(url);
  try {
    return await db
      .transaction()
      .setIsolationLevel("repeatable read")
      .execute(async (trx) => {
        await sql`SET TRANSACTION READ ONLY`.execute(trx);
        const actor = (
          await sql<{ login: string; database: string; profile: string }>`
        SELECT current_user AS login, current_database() AS database, a.profile FROM pg_database d
        JOIN subjects s ON s.id=${target.subject} AND s.status='ACTIVE'
        JOIN web_sessions w ON w.subject_id=s.id AND w.id=${sessionId} AND w.secret_hash=${sha256(secret)}
        JOIN subject_property_grants g ON g.subject_id=s.id AND g.property_id=${target.property} AND g.access_level='WRITE'
        JOIN staff_profile_assignments a ON a.subject_id=s.id AND a.property_id=g.property_id AND a.profile IN ('STAFF','ADMIN')
        JOIN subject_command_grants c ON c.subject_id=s.id AND c.property_id=g.property_id AND c.command_type='RECORD_COLLECTION'
        WHERE d.datname=current_database() AND session_user=current_user AND current_user=pg_get_userbyid(d.datdba)
          AND NOT pg_has_role(session_user,'qintopia_runtime','MEMBER')
          AND current_user NOT IN ('postgres','qintopia_runtime','qintopia_payment_worker','qintopia_allocation_delivery_worker')
          AND w.revoked_at IS NULL AND w.expires_at>clock_timestamp()`.execute(trx)
        ).rows[0];
        assert(actor, "办理会话或具名维护登录无效");
        const business = await readReconciliationSnapshot(trx, target.property, target.order, target.bill);
        const singleAdmin = actor.profile === "ADMIN" && (await hasProspectiveReversals(trx, target));
        let approval: Pick<ReconciliationPlan, "review" | "singleAdmin">;
        if (singleAdmin) {
          approval = { singleAdmin: true };
        } else {
          const application = await latestReview(trx, target);
          assert(
            application &&
              application.reviewer === target.subject &&
              application.initiator !== target.subject &&
              application.snapshot === stableHash(business),
            "待复核申请不匹配或原单已变化",
          );
          approval = { review: { id: application.id, initiator: application.initiator, session: application.session } };
        }
        return {
          ...business,
          ...approval,
          login: actor.login,
          database: actor.database,
          subject: target.subject,
          operation: "pms-" + stableHash([target.property, target.order, target.bill, business.shares]),
          basis: "原企微分配已全额冲销但仍占用，将原流水重新核销至同一订单",
          recoveryEvidence: await recovery(actor.database),
        };
      });
  } finally {
    await db.destroy();
  }
}
