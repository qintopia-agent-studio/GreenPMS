import assert from "node:assert/strict";
import { chmod, lstat } from "node:fs/promises";
import { dirname } from "node:path";
import { createReconciliationService, reconciliationSocket } from "./reconciliation-web.ts";

async function main() {
  assert(process.env.SINGLE_BILL_MAINTENANCE_URL, "缺少具名维护连接");
  const directory = await lstat(dirname(reconciliationSocket));
  assert(directory.isDirectory() && !(directory.mode & 0o022), "通信目录不允许其他账号写入");
  const service = createReconciliationService();
  process.umask(0o077);
  service.listen(reconciliationSocket, () => {
    void chmod(reconciliationSocket, 0o660).catch(() => service.close());
  });
  process.once("SIGTERM", () => service.close());
}
void main().catch(() => {
  console.error("维护服务未能启动，请核对受控环境配置");
  process.exitCode = 1;
});
