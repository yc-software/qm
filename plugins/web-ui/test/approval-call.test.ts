import { test } from "node:test";
import assert from "node:assert/strict";
import { approvalBatch, approvalCall } from "../src/approval-call.ts";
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
