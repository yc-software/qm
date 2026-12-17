import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { recordSlackPostInThreadSession, withPostOrigins } from "../src/delivery/slack-thread-echo.ts";
import { currentTenant, withTenant } from "../src/tenants/context.ts";
import { scopeId } from "../src/types.ts";
import { sleep } from "../src/util/async.ts";

const ROOT = "1797385904.826179";
const THREAD_REF = `ch:C-eng:${ROOT}`;
const OWN_TS = "1797391972.137419";
const REACH_TS = "1797462121.227949";

test("a reach into a Slack thread from another conversation shows in that thread's transcript; its own posts don't", async () => {
  const built = buildApp(testConfig());
  await built.app.upsertDirectory([{ principalId: "U-carol", displayName: "Carol", type: "internal" }]);
  await built.app.upsertChannels([{ channelId: "C-eng", name: "eng" }]);
  const channel = scopeId("channel", "C-eng");
  const thread = await built.sessions.getOrCreateByThread(THREAD_REF, "channel", channel, undefined, "slack");
  const other = await built.sessions.getOrCreateByThread("web:carol:s1", "dm", channel, undefined, "web");
  await built.sessions.updateTitle(other.id, "Release desktop");
  const own = await built.deliveries.enqueue({
    destination: { type: "slack", target: `C-eng:${ROOT}`, persona: { id: "p1", name: "QM Dev" } },
    text: "Checking now.",
    idempotencyKey: `post:${OWN_TS}`,
    provenance: {
      trigger: "conversation",
      surface: "slack",
      fireKey: `post:${OWN_TS}`,
      sourceScopeId: channel,
      sourceThreadRef: THREAD_REF,
      sourceSessionId: thread.id,
    },
  });
  await built.app.ackDelivery(own.id, undefined, OWN_TS);
  const reached = await withTenant(currentTenant(), (tenant) =>
    built.app.reachNow({
      tenant,
      senderId: "U-carol",
      senderScope: scopeId("personal", "U-carol"),
      sessionId: other.id,
      channel: "eng",
      threadTs: ROOT,
      text: "Update: the installer PR merged.",
    }),
  );
  assert.ok(reached.ok);
  await built.app.ackDelivery(reached.delivery.id, undefined, REACH_TS);
  const echoes = async () =>
    (await built.sessions.getItems(thread.id)).filter((i) => i.kind === "UserMessage" && i.body.overheard === true);
  for (let i = 0; i < 50 && (await echoes()).length === 0; i++) await sleep(20);
  await recordSlackPostInThreadSession(built, own.id, OWN_TS);

  assert.deepEqual(
    (await echoes()).map((i) => [i.externalId, i.text, i.body]),
    [
      [
        REACH_TS,
        "Update: the installer PR merged.",
        { overheard: true, sourceRole: "agent", via: "conversation", sourceTitle: "Release desktop" },
      ],
    ],
  );
  const caughtUp = await withTenant(currentTenant(), (tenant) =>
    withPostOrigins(built, tenant, THREAD_REF, [
      { overheard: true, sourceRole: "agent", ts: OWN_TS, text: "Checking now." },
      { overheard: true, sourceRole: "agent", ts: REACH_TS, text: "Update." },
    ]),
  );
  assert.deepEqual(
    caughtUp.map((e) => e.sourceTitle ?? null),
    [null, "Release desktop"],
  );
});
