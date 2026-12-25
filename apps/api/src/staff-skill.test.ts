import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { ordinaryStaffCommandGrants, commandFeatureEnabled } from "@qintopia/domain";
import { staffBusinessScopes } from "@qintopia/contracts";
import { CommandEnvelopeSchema, ConfirmSchema } from "./schemas.ts";

// Exercise the installed client's schema selector against the actual API request types.
// Fake only the transport and identity. No production access or employee credentials.
function inspect(actions: string[], confirm: unknown = ConfirmSchema) {
  const program = `
import json, runpy, sys
from pathlib import Path
check = runpy.run_path("scripts/skills/check-staff-api.py")["check"]
skill = Path("skills/greenpms-api")
api = runpy.run_path(str(skill / "scripts/greenpms.py"))
client = api["Client"]({"GREENPMS_BASE_URL":"https://test.invalid",
    "GREENPMS_PROPERTY_ID":"test", "GREENPMS_API_TOKEN":"offline-test-only"})
data = json.load(sys.stdin)
print(json.dumps(check(skill, api, client, set(data["commands"]), data["me"], data["document"])))
`;
  const post = (schema: unknown) => ({ post: { requestBody: { content: { "application/json": { schema } } } } });
  return JSON.parse(execFileSync("python3", ["-B", "-c", program], {
    encoding: "utf8",
    input: JSON.stringify({
      commands: ordinaryStaffCommandGrants.filter(commandFeatureEnabled),
      me: { credentialType: "TOKEN", propertyAccess: { test: "WRITE" }, allowedActions: { test: actions } },
      document: { paths: {
        "/api/v1/properties/{property}/member-bookings/{id}/decision": {post:{}},
        "/api/v1/wechat-member-bindings/{property}/{member}": {post:{}},
        "/api/v2/orders/{orderId}/unreleased-reversals/{billId}/action": {post:{}},
        "/api/v1/command-previews": post(CommandEnvelopeSchema),
        "/api/v1/command-previews/{id}/confirm": post(confirm)
      } }
    })
  }));
}

const staff = ordinaryStaffCommandGrants.filter(commandFeatureEnabled);
it("covers enabled staff commands in API previews, confirmations, the agent client and its guide", () => {
  expect(inspect(staff)).toMatchObject({ ok: true, unsupported: [], undocumented: [] });
});

it("distinguishes a missing staff grant from an unexpected administrator grant", () => {
  const actions = [...staff.filter(name => name !== "APPLY_RETAINED_FUNDS"), "REVOKE_CHECK_OUT"];
  expect(inspect(actions)).toMatchObject({
    ok: false, missing: ["APPLY_RETAINED_FUNDS"], unexpected: ["REVOKE_CHECK_OUT"], unsupported: []
  });
});

it("reports a missing confirmation contract even when all permissions match", () => {
  expect(inspect(staff, {})).toMatchObject({ ok: false, missing: [], unexpected: [], unsupported: staff.filter(n => !(staffBusinessScopes as readonly string[]).includes(n)).sort() });
});
