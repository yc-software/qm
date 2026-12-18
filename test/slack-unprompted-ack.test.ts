import { createSlackCoreClient } from "../src/api/slack-core-client.ts";
import { runDeliveryGuard } from "../src/slack/delivery-jobs.ts";
import { createDeliveryStore } from "../src/delivery/delivery-store.ts";
import { createNoopLeaderLease } from "../src/persistence/leader-lease.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { createTurnHandler } from "../src/slack/turn-handler.ts";
import { createConversationSerializer } from "../src/slack/conversation-view.ts";
import { createThreadTracker, createDeduper } from "../src/slack/lib.ts";
import type { BotIdentity, Directory } from "../src/slack/directory.ts";

const ids = { botUserId: "UBOT", ownBotId: "BBOT", botHandle: "qm" } as BotIdentity;
const actor = { externalId: "U1", displayName: "Teammate" };
const directory = {
  classifyUserCached: async () => ({ actor }),
} as unknown as Directory;

function agent(run: (hooks: any) => Promise<unknown>, deliveries = createDeliveryStore()) {
  const reactions: string[] = [];
  const posts: string[] = [];
  const postArgs: Array<Record<string, unknown>> = [];
  const turns: any[] = [];
  const acked: string[] = [];
  const client = {
    reactions: {
      add: async ({ name, timestamp }: { name: string; timestamp: string }) => {
        reactions.push(`+${name}@${timestamp}`);
      },
      remove: async ({ name, timestamp }: { name: string; timestamp: string }) => {
        reactions.push(`-${name}@${timestamp}`);
      },
    },
    chat: {
      postMessage: async (args: Record<string, unknown>) => {
        posts.push(args.text as string);
        postArgs.push(args);
        return { ts: `9${posts.length}.0` };
      },
      update: async () => ({}),
      delete: async () => ({}),
    },
  };
  const handler = createTurnHandler({
    withRunDelivery: runDeliveryGuard("tenant", createNoopLeaderLease(), deliveries),
    core: {
      stageBlob: async () => ({ blobId: "b", sizeBytes: 0 }),
      reportRunEditRef: async () => {},
    },
    flow: {
      inFlightRuns: { add() {}, delete() {}, has: () => false },
      ackRunDelivery: (runId: string) => acked.push(runId),
      callCore: async (turn: any, hooks: any) => {
        turns.push(turn);
        return run(hooks);
      },
    },
    directory,
    mirror: { mirrorMessageEvent: async () => {} },
    serializer: createConversationSerializer({
      ids,
      directory,
      externalParticipantsEnabled: async () => false,
      readHistory: async () => {
        throw new Error("history unavailable");
      },
    }),
    ackEmoji: {
      refreshAckEmoji() {},
      ackPickCandidates: () => [],
      requestAckEmoji: async () => undefined,
    },
    ackEmojiCandidates: () => ["eyes"],
    ids,
    threads: createThreadTracker(),
    deduper: createDeduper(),
    externalParticipantsEnabled: async () => false,
  } as unknown as Parameters<typeof createTurnHandler>[0]);
  const followup = {
    kind: "channel" as const,
    channel: "C1",
    userId: "U1",
    rawText: "can you also check staging?",
    files: [],
    threadTs: "1.000",
    ts: "2.000",
    unprompted: true,
    prefetched: { actor, info: { id: "C1", name: "eng" } as any, audience: [actor] },
  };
  return { handler, client, followup, reactions, posts, postArgs, turns, acked };
}

test("an unmentioned thread followup QM answers gets the ack reaction added then cleared", async () => {
  const h = agent(async (hooks) => {
    hooks.onReplying?.();
    await new Promise((r) => setTimeout(r, 2_200));
    return { status: "ok", reply: "Staging is green." };
  });
  await h.handler.handleIncoming(h.followup, h.client);
  assert.equal(h.turns[0].origin?.kind, "ambient");
  assert.deepEqual(h.reactions, ["+eyes@2.000", "-eyes@2.000"]);
  assert.deepEqual(h.posts, ["Staging is green."]);
});

test("an answered followup's ack clears as soon as QM posts into the thread", async () => {
  const h = agent(async (hooks) => {
    hooks.onReplying?.();
    await new Promise((r) => setTimeout(r, 2_200));
    hooks.onSurfacePosted?.();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(h.reactions, ["+eyes@2.000", "-eyes@2.000"]);
    return { status: "ok", reply: "" };
  });
  await h.handler.handleIncoming(h.followup, h.client);
  assert.deepEqual(h.reactions, ["+eyes@2.000", "-eyes@2.000"]);
});

test("an answered followup whose reply post fails still clears its ack", async () => {
  const h = agent(async (hooks) => {
    await hooks.onQueued?.("r1");
    hooks.onReplying?.();
    await new Promise((r) => setTimeout(r, 2_200));
    return { status: "ok", reply: "Staging is green." };
  });
  h.client.chat.postMessage = async () => {
    throw new Error("slack 500");
  };
  await h.handler.handleIncoming(h.followup, h.client);
  assert.deepEqual(h.reactions, ["+eyes@2.000", "-eyes@2.000"]);
});

test("a late live reply does not repeat a reply already sent by recovery", async () => {
  const deliveries = createDeliveryStore();
  const h = agent(async (hooks) => {
    await hooks.onQueued("r1");
    const row = await deliveries.enqueue({
      destination: { type: "slack", target: "C1:1.000" },
      text: "Done",
      idempotencyKey: "run:r1",
    });
    await deliveries.ack(row.id, Date.now());
    return { status: "ok", reply: "Done" };
  }, deliveries);
  await h.handler.handleIncoming(h.followup, h.client);
  assert.deepEqual(h.posts, []);
  assert.deepEqual(h.acked, []);
});

test("an unprompted followup whose run fails stays quiet and closes its run delivery", async () => {
  const h = agent(async (hooks) => {
    await hooks.onQueued?.("r1");
    return { status: "failed", reason: "model error" };
  });
  await h.handler.handleIncoming(h.followup, h.client);
  assert.deepEqual(h.posts, []);
  assert.deepEqual(h.acked, ["r1"]);
});

test("synthetic reaction turns never receive ack hooks", async () => {
  let hooksSeen: string[] = [];
  const h = agent(async (hooks) => {
    hooksSeen = Object.keys(hooks).filter((k) => k.startsWith("on") && typeof hooks[k] === "function");
    return { status: "silent" };
  });
  await h.handler.handleIncoming({ ...h.followup, synthetic: true }, h.client);
  assert.ok(!hooksSeen.includes("onReplying"));
  assert.ok(!hooksSeen.includes("onFirstBlock"));
  assert.deepEqual(h.reactions, []);
});

for (const outcome of [{ status: "silent" }, { status: "react", reactions: ["thumbsup"] }] as const) {
  test(`an unmentioned followup QM declines (${outcome.status}) gets no ack reaction`, async () => {
    const h = agent(async () => {
      await new Promise((r) => setTimeout(r, 2_200));
      return outcome;
    });
    await h.handler.handleIncoming(h.followup, h.client);
    assert.deepEqual(h.reactions, outcome.status === "react" ? ["+thumbsup@2.000"] : []);
    assert.deepEqual(h.posts, []);
  });
}

test("waitRun signals replying only once the run has passed detection and begun its reply", async () => {
  const { createTurnStream } = await import("../src/runs/turn-stream.ts");
  const turnStream = createTurnStream();
  let polls = 0;
  let replying = 0;
  const client = createSlackCoreClient({
    turnStream,
    runs: {
      watchSession: () => ({ changed: async () => {}, close() {} }),
      get: async () => {
        polls++;
        if (polls === 2) turnStream.begin("r1");
        return { id: "r1", status: polls >= 4 ? "done" : "running", attempts: 1 };
      },
    },
    app: { getRun: async () => ({ result: { status: "ok", reply: "done" } }) },
  } as any);
  await client.waitRun("r1", {
    onReplying: () => {
      assert.ok(polls >= 2, "not before the reply begins");
      replying++;
    },
  });
  assert.equal(replying, 1);
});

test("a mention-only thread reply starts a turn with the tag intact", async () => {
  const h = agent(async () => ({ status: "ok", reply: "On it." }));
  await h.handler.handleIncoming({ ...h.followup, unprompted: false, rawText: "<@UBOT>" }, h.client);
  assert.equal(h.turns.length, 1);
  assert.equal(h.turns[0].text, "@qm");
  assert.deepEqual(h.posts, ["On it."]);
});

test("the bot's own mention reaches the agent instead of being stripped", async () => {
  const h = agent(async () => ({ status: "ok", reply: "Done." }));
  await h.handler.handleIncoming({ ...h.followup, unprompted: false, rawText: "<@UBOT> check &amp; report" }, h.client);
  assert.equal(h.turns[0].text, "@qm check & report");
});

test("a reply the reply check rewrote is posted with an edit-note footer", async () => {
  const h = agent(async () => ({ status: "ok", reply: "Clean reply.", retracted: ["em dash"] }));
  await h.handler.handleIncoming({ ...h.followup, unprompted: false, rawText: "<@UBOT> compare them" }, h.client);
  assert.deepEqual(h.posts, ["Clean reply."]);
  assert.deepEqual((h.postArgs[0]!.blocks as unknown[]).at(-1), {
    type: "context",
    elements: [{ type: "plain_text", text: "Edited after a reply check: em dash", emoji: false }],
  });
  const plain = agent(async () => ({ status: "ok", reply: "Clean reply." }));
  await plain.handler.handleIncoming({ ...plain.followup, unprompted: false, rawText: "<@UBOT> hi" }, plain.client);
  assert.equal(plain.postArgs[0]!.blocks, undefined);
});
