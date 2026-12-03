import assert from "node:assert/strict";
import { test } from "node:test";
import { cronDeliveryError } from "../src/cron/delivery.ts";
import { type Destination, type Session } from "../src/types.ts";

test("scheduled personal tasks use the actual destination when checking their audience", async () => {
  const session: Session = { id: "s", threadRef: "web:home", scopeId: "personal:alex", type: "dm", createdAt: 1 };
  let participants = ["alex"];
  const deps = {
    sessions: {
      getByThread: async (ref: string) => (ref === session.threadRef ? session : null),
      participantsOf: async () => participants,
    },
    surfaceCache: {
      containerState: async (container: string, opts?: { surface?: string; account?: string }) =>
        container === "partner-chat:test:dm:known" && opts?.account === undefined
          ? { container, kind: "dm" as const, updatedAt: 1 }
          : null,
    },
  };
  const allowed = async (destination: Destination, ownerScopeId = "personal:alex") =>
    (await cronDeliveryError({ ownerScopeId, action: "Report", destination }, deps)) === null;
  for (const [type, target, expected] of [
    ["web", "web:home", true],
    ["web", "web:missing", false],
    ["principal", "alex", true],
    ["principal", "alex,sam", false],
    ["slack", "D1:12", true],
    ["slack", "C1:12", false],
    ["group", "G1", false],
    ["partner-chat", "partner-chat:test:dm:known", true],
    ["partner-chat", "partner-chat:test:dm:unknown", false],
    ["partner-chat", "partner-chat:test:group:known", false],
    ["unknown", "somewhere", false],
  ] as const)
    assert.equal(await allowed({ type, target, audienceScopeId: "personal:alex" }), expected, target);
  participants = ["alex", "sam"];
  assert.equal(await allowed({ type: "web", target: "web:home" }), false);
  for (const [scope, ok] of [
    ["channel:C1", true],
    ["group:G1", true],
    ["team:T1", false],
    ["org:O1", false],
    ["personal:alex", false],
    ["persona:p1", false],
  ] as const)
    assert.equal(await allowed({ type: "slack", target: "C1" }, scope), ok, scope);
});
