import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { recordSlackPostInThreadSession, withPostOrigins } from "../src/delivery/slack-thread-echo.ts";
import { currentTenant, withTenant } from "../src/tenants/context.ts";
import { scopeId, type DeliveryProvenance } from "../src/types.ts";
import { sleep } from "../src/util/async.ts";

const ROOT = "1797385904.826179";
const THREAD_REF = `ch:C-eng:${ROOT}`;

test("a post into a Slack thread from another conversation shows in that thread's transcript; its own posts don't", async () => {
  const built = buildApp(testConfig());
  const channel = scopeId("channel", "C-eng");
  const thread = await built.sessions.getOrCreateByThread(THREAD_REF, "channel", channel, undefined, "slack");
  const other = await built.sessions.getOrCreateByThread("web:carol:s1", "dm", channel, undefined, "web");
  await built.sessions.updateTitle(other.id, "Release desktop");
  const from = (session: { id: string; threadRef: string }): DeliveryProvenance => ({
    trigger: "conversation",
    surface: "slack",
    fireKey: `post:${session.id}`,
    sourceScopeId: channel,
    sourceThreadRef: session.threadRef,
    sourceSessionId: session.id,
  });
  const post = async (text: string, ts: string, provenance: DeliveryProvenance) => {
    const d = await built.deliveries.enqueue({
      destination: { type: "slack", target: `C-eng:${ROOT}`, persona: { id: "p1", name: "QM Dev" } },
      text,
      idempotencyKey: `post:${ts}`,
      provenance,
    });
    await built.app.ackDelivery(d.id, undefined, ts);
    return d.id;
  };
  const echoes = async () =>
    (await built.sessions.getItems(thread.id)).filter((i) => i.kind === "UserMessage" && i.body.overheard === true);

  const own = await post("Checking now.", "1797391972.137419", from(thread));
  const update = await post("Update: the installer PR merged.", "1797462121.227949", from(other));
  for (let i = 0; i < 50 && (await echoes()).length === 0; i++) await sleep(20);
  assert.equal((await echoes()).length, 1);
  await recordSlackPostInThreadSession(built, own, "1797391972.137419");
  await recordSlackPostInThreadSession(built, update, "1797462121.227949");
  const caughtUp = await withTenant(currentTenant(), (tenant) =>
    withPostOrigins(built, tenant, THREAD_REF, [
      { overheard: true, sourceRole: "agent", ts: "1797391972.137419", text: "Checking now." },
      { overheard: true, sourceRole: "agent", ts: "1797462121.227949", text: "Update." },
    ]),
  );
  assert.deepEqual(
    caughtUp.map((e) => e.sourceTitle ?? null),
    [null, "Release desktop"],
  );

  const recorded = await echoes();
  assert.deepEqual(
    recorded.map((i) => [i.externalId, i.text, i.body]),
    [
      [
        "1797462121.227949",
        "Update: the installer PR merged.",
        {
          overheard: true,
          sourceRole: "agent",
          name: "QM Dev",
          via: "conversation",
          sourceTitle: "Release desktop",
          personaId: "p1",
        },
      ],
    ],
  );
});
