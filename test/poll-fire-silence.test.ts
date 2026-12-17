import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "./support/build-app.ts";
import { scopeId, type TurnRequest } from "../src/types.ts";
import { testConfig } from "./support/test-config.ts";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function freshApp() {
  const dataDir = mkdtempSync(join(tmpdir(), "ap-pollsilence-"));
  return buildApp(testConfig({ dataDir }));
}

function monitorFire(text: string, channel: string, root: string, fireKey: string): TurnRequest {
  return {
    surface: "monitor",
    actor: { externalId: "U1" },
    conversation: { kind: "channel", threadRef: `ch:${channel}:${root}`, channelRef: channel },
    text,
    origin: {
      kind: "automation",
      destination: {
        type: "slack",
        target: `slack:${channel}:${root}`,
        audienceScopeId: scopeId("channel", channel),
      },
    },
    surfaceTools: true,
    addressed: true,
    idempotencyKey: fireKey,
    async: false,
  };
}

async function slackDeliveries(deliveries: { pending(type: string): Promise<unknown[]> }): Promise<any[]> {
  return (await deliveries.pending("slack")) as any[];
}

test("poll fire: narration before a tool call is NOT auto-posted as an ack when the turn ends silently", async () => {
  const built = freshApp();
  built.runtime.start();
  try {
    const res = await built.app.turn(
      monitorFire("!preamble-then-quiet Still queued — silent.", "C-watch", "800.1", "monitor:m1:f1"),
    );
    assert.equal(res.status, "silent", "the model finished silently — the turn is silent");
    await sleep(300);
    assert.deepEqual(
      (await slackDeliveries(built.deliveries)).map((d) => d.text),
      [],
      "no mid-turn narration leaks to the surface on a background fire that ends silent",
    );
  } finally {
    await built.runtime.stop();
  }
});

test("poll fire: a closing reply ending in a bracketed token is delivered, since only finish_silently silences", async () => {
  const built = freshApp();
  built.runtime.start();
  try {
    const res = await built.app.turn(monitorFire("Still queued.\n\n[no-update]", "C-watch2", "801.1", "monitor:m1:f2"));
    assert.equal(res.status, "silent", "surfaceTools turn: delivery happens via the surface, result is silent");
    await sleep(300);
    const texts = (await slackDeliveries(built.deliveries)).map((d) => d.text);
    assert.equal(texts.length, 1, JSON.stringify(texts));
    assert.match(texts[0]!, /You said: Still queued\.\n\n\[no-update\]/);
  } finally {
    await built.runtime.stop();
  }
});

test("poll fire: a genuine report is still delivered exactly once, buffered to the end of the turn", async () => {
  const built = freshApp();
  built.runtime.start();
  try {
    const res = await built.app.turn(
      monitorFire("!preamble Deploy finished — all green.", "C-watch3", "802.1", "monitor:m1:f3"),
    );
    assert.equal(res.status, "silent", "surfaceTools turn: delivery happens via the surface, result is silent");
    await sleep(300);
    const texts = (await slackDeliveries(built.deliveries)).map((d) => d.text);
    assert.equal(texts.length, 1, `exactly one delivery, buffered to turn end (got: ${JSON.stringify(texts)})`);
    assert.match(texts[0]!, /Deploy finished — all green\./, "the full report text is delivered");
    assert.match(texts[0]!, /All clear — nothing broke\./, "the trailing reply text is included");
  } finally {
    await built.runtime.stop();
  }
});

test("interactive mention: the first-block ack still posts immediately (unchanged)", async () => {
  const built = freshApp();
  built.runtime.start();
  try {
    await built.app.turn({
      surface: "slack",
      actor: { externalId: "U1" },
      conversation: {
        kind: "channel",
        threadRef: "ch:C-live:900.1",
        channelRef: "C-live",
        audience: [{ externalId: "U1" }],
      },
      deliveryTarget: "slack:C-live:900.1",
      text: "!preamble On it — checking.",
      origin: { kind: "human" },
      async: true,
    });
    const deadline = Date.now() + 5_000;
    let ack: any;
    while (Date.now() < deadline && !ack) {
      ack = (await slackDeliveries(built.deliveries)).find((d) => d.text === "On it — checking.");
      if (!ack) await sleep(50);
    }
    assert.ok(ack, "a person is waiting: the ack still posts mid-turn");
  } finally {
    await built.runtime.stop();
  }
});

test("a meeting check-in may end silently because it asks for an optional reply, not because it counts as a poll fire", async () => {
  const built = freshApp();
  built.runtime.start();
  try {
    const checkIn = (threadRef: string, replyOptional: boolean): TurnRequest => ({
      surface: "meeting",
      actor: { externalId: "U1" },
      conversation: { kind: "dm", threadRef },
      text: "!preamble-then-quiet Nothing worth flagging.",
      origin: { kind: "automation" },
      ...(replyOptional ? { replyOptional: true } : {}),
      async: false,
    });
    assert.equal((await built.app.turn(checkIn("web:U1:meeting-a", true))).status, "silent");
    assert.equal((await built.app.turn(checkIn("web:U1:meeting-b", false))).status, "ok");
  } finally {
    await built.runtime.stop();
  }
});
