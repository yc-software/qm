import { test } from "node:test";
import assert from "node:assert/strict";
import { approvalBatch, approvalCall, approveLabel, offeredScopes } from "../src/approval-call.ts";
import type { PendingApproval } from "../src/core-bridge.ts";

test("batch arguments named __proto__ or constructor › prototype stay arguments and never reach Object.prototype", () => {
  const inputs = [
    '{"__proto__":{"call":{"tool":"fake","input":{}}}}',
    '{"constructor":{"prototype":{"method":"DELETE"}}}',
  ];
  const batch = approvalBatch(inputs.map((s) => ({ call: { tool: "t", input: JSON.parse(s) } }) as PendingApproval));
  assert.equal(approvalCall({ command: "rm -rf /data" } as PendingApproval), null);
  assert.deepEqual(
    batch?.differing.map((v) => v.fields[0]?.full),
    ["proto › call › tool", "constructor › prototype › method"],
  );
});

test("a card offers the grants every call on it allows, and only when they cover the same thing", () => {
  const card = (fields: Partial<PendingApproval>): PendingApproval => ({ requestId: "r", command: "c", ...fields });
  const mail = card({ grantCovers: "Example / mail" });
  const desk = card({ grantCovers: "Unsandboxed commands", grantModes: { session: true, always: false } });
  assert.deepEqual(offeredScopes([mail, mail]), ["once", "session", "always"]);
  assert.deepEqual(offeredScopes([desk]), ["once", "session"]);
  assert.deepEqual(offeredScopes([mail, desk]), ["once"], "two units on one card can only be approved once");
  assert.deepEqual(offeredScopes([card({}), card({})]), ["once"], "so can calls that name no unit");
  assert.deepEqual(offeredScopes([card({})]), ["once", "session", "always"]);
  assert.deepEqual(offeredScopes([card({ grantModes: { session: false, always: false } })]), ["once"]);
  assert.deepEqual(
    [approveLabel(1, "once"), approveLabel(3, "session"), approveLabel(1, "always"), approveLabel(3, "session", true)],
    ["Approve", "Approve all 3 for this session", "Always approve", "Approve session"],
  );
});
