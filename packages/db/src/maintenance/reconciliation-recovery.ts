import assert from "node:assert/strict";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";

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
