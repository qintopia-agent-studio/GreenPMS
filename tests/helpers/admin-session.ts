import type { Kysely } from "kysely";
import type { Database } from "@qintopia/db";
import { newOpaqueSecret, sha256 } from "@qintopia/domain";
import { demo } from "../../packages/db/src/seed.ts";

export const adminSessionId = "session_admin_lifecycle";
export const adminCookie = newOpaqueSecret("qts");

export async function insertAdminSession(db: Kysely<Database>) {
  await db.insertInto("web_sessions").values({
    id: adminSessionId,
    subject_id: demo.administratorSubjectId,
    secret_hash: sha256(adminCookie),
    expires_at: "2035-01-01T00:00:00.000Z",
    revoked_at: null
  }).execute();
}
