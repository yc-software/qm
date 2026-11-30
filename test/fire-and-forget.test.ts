import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";

test("a fire-and-forget web session keeps its brief on later turns and sends its approvals to the person", async () => {
  const user = "ada@example.com";
  const fired = `web:${user}:fired`;
  const plain = `web:${user}:plain`;
  const built = buildApp(testConfig({ publicWebUrl: "https://qm.example.com" }));
  const turn = (threadRef: string, text: string, fireAndForget?: true) =>
    built.app.turn({
      surface: "web",
      actor: { externalId: user },
      conversation: { kind: "dm", threadRef },
      text,
      ...(fireAndForget ? { fireAndForget } : {}),
    });

  const first = await turn(fired, "!sysprompt", true);
  const link = `https://qm.example.com/s/${first.sessionId}`;
  assert.ok(first.reply?.includes(link), "the brief links the conversation to message the person about");
  assert.ok((await turn(fired, "!sysprompt")).reply?.includes(link), "a later plain turn is still briefed");
  assert.ok(!(await turn(plain, "!sysprompt")).reply?.includes("https://qm.example.com/s/"));
  const listed = await built.sessions.listByParticipant(user);
  assert.deepEqual(
    listed.filter((s) => s.fireAndForget).map((s) => s.threadRef),
    [fired],
  );

  const homeCards = async () =>
    (await built.deliveries.pending("web")).filter((d) => d.destination.target === `web:${user}:direct`).length;
  await turn(plain, "!paused-approval-quiet rm -rf /tmp/x");
  assert.equal(await homeCards(), 0, "an ordinary web approval waits in its own conversation");
  await turn(fired, "!paused-approval-quiet rm -rf /tmp/x");
  assert.equal(await homeCards(), 1, "nobody is watching, so the approval is sent to the person");
});
