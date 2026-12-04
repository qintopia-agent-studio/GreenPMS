import assert from "node:assert/strict";
import { lstat, open } from "node:fs/promises";
import { constants } from "node:fs";
import { reconcileReversedAllocations } from "./reconcile-reversed-allocations.ts";

// The business plan and its reviewed digest come from the maintenance host.
// Neither the API runtime nor the calling client can select a file or supply a digest.
async function main() {
  const [operation, mode = "preview", ...rest] = process.argv.slice(2);
  assert(operation && /^[a-zA-Z0-9_-]{1,80}$/.test(operation) && !rest.length, "请提供封存的工单编号");
  assert(mode === "preview" || mode === "execute" || mode === "verify", "操作应为 preview、execute 或 verify");
  const directory = "/etc/greenpms/approved-reconciliations";
  for (const parent of ["/etc", "/etc/greenpms", directory]) {
    const info = await lstat(parent);
    assert(info.isDirectory() && info.uid === 0 && !(info.mode & 0o022), "已批准工单目录权限无效");
  }
  const file = await open(
    directory + "/" + operation + ".json",
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    assert(info.isFile() && info.uid === 0 && !(info.mode & 0o022), "工单未封存");
    const { plan, approvedDigest } = JSON.parse(await file.readFile("utf8"));
    assert.equal(plan.operation, operation, "工单编号不一致");
    console.log(JSON.stringify(await reconcileReversedAllocations(plan, approvedDigest, mode)));
  } finally {
    await file.close();
  }
}
void main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
