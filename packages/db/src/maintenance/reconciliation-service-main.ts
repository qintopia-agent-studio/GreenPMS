import assert from "node:assert/strict";
import { chmod, lstat, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import { requirePaymentAllocationEnabled } from "../payment-allocation.ts";
import { readRecoveryEvidence } from "./reconciliation-recovery.ts";
import { createReconciliationService, reconciliationSocket, requireReconciliationConnection } from "./reconciliation-web.ts";

async function prepareSocket() {
  const directory = await lstat(dirname(reconciliationSocket));
  assert(directory.isDirectory() && directory.uid === 0 && !(directory.mode & 0o022), "通信目录权限不符");
  const entry = await lstat(reconciliationSocket).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!entry) return;
  assert(entry.isSocket() && entry.uid === 0, "通信端点无效");
  await new Promise<void>((resolve, reject) => {
    const probe = createConnection(reconciliationSocket);
    probe.once("connect", () => { probe.destroy(); reject(new Error("服务已运行")); });
    probe.once("error", (error: NodeJS.ErrnoException) => error.code === "ECONNREFUSED" ? resolve() : reject(error));
  });
  const stale = await lstat(reconciliationSocket);
  assert(stale.ino === entry.ino && stale.dev === entry.dev, "通信端点发生变化");
  await unlink(reconciliationSocket);
}

async function main() {
  requirePaymentAllocationEnabled();
  const {db, database} = await requireReconciliationConnection();
  try {
    await readRecoveryEvidence(database);
  } finally {
    await db.destroy();
  }
  await prepareSocket();
  const service = createReconciliationService();
  process.umask(0o077);
  service.listen(reconciliationSocket, () => {
    void chmod(reconciliationSocket, 0o660).catch(() => service.close());
  });
  process.once("SIGTERM", () => service.close());
}
void main().catch(() => {
  console.error("核销服务启动失败，请核对专用账号、恢复记录和套接字目录");
  process.exitCode = 1;
});
