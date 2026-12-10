import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { SocketModeClient } from "@slack/socket-mode";
import type { App as BoltApp, ReceiverEvent } from "@slack/bolt";
import { createEnvelopeStaging, type StagedEnvelope } from "../src/slack/envelope-staging.ts";
import { createDeferredAckReceiver, type AckGate } from "../src/slack/deferred-ack.ts";
import { createHttpEventsReceiver } from "../src/slack/http-events.ts";
import { createDeduper, createThreadTracker, dedupedRun } from "../src/slack/message-gating.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDirectory } from "../src/slack/directory.ts";
import { createMirror } from "../src/slack/mirror.ts";
import { createSlackHistoryReader } from "../src/slack/history.ts";
import { createConversationSerializer } from "../src/slack/conversation-view.ts";
import { createTurnHandler } from "../src/slack/turn-handler.ts";
import type { SlackCoreClient } from "../src/api/slack-core-client.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { testDatabaseUrl, testMap } from "./support/test-database.ts";
import { settle } from "./support/settle.ts";

function fixture(options: { secondary?: boolean; failWrite?: boolean; throwWrite?: boolean } = {}) {
  const store = createPostgresDirectoryStore(testDatabaseUrl());
  const state = {
    memberIds: ["U_ONE"],
    failMembers: false,
    failUser: false,
    failGroupPersist: false,
    writes: 0,
    groupRosters: [] as Array<{ groupId: string; principalIds: string[] }>,
  };
  const client = {
    async *paginate(method: string) {
      if (method === "conversations.members") {
        if (state.failMembers) throw Error("unavailable");
        yield { members: state.memberIds };
      } else if (method === "users.list") yield { members: [] };
      else yield { channels: [] };
    },
    conversations: {
      info: async ({ channel }: { channel: string }) => ({ channel: { id: channel, is_mpim: true } }),
      replies: async () => ({ messages: [{ ts: "1.1", user: "U_ONE", text: "root" }] }),
    },
    users: {
      info: async ({ user }: { user: string }) => {
        if (state.failUser || user === "U_TRANSIENT") throw Error("unavailable");
        return { user: { id: user, team_id: "T_TEST", ...(user === "U_GUEST" ? { is_ultra_restricted: true } : {}) } };
      },
    },
  };
  let remembered = 0;
  const core = {
    holdDirectorySync: async () => null,
    ingestSurfaceEvents: async () => {},
    rememberSurfaceHistory: async (evs: unknown[]) => {
      remembered += evs.length;
    },
    pushDirectory: async (body: Parameters<SlackCoreClient["pushDirectory"]>[0]) => {
      state.writes++;
      if (options.throwWrite) throw new Error("directory transport unavailable");
      if (options.failWrite) return false;
      return store.replaceChannels(
        body.channels!,
        body.channelMembers,
        body.channelsSyncedAt,
        body.channelRosterIds,
        body.channelRevocations,
        body.partialChannels,
      );
    },
    registerGroupRoster: async (groupId: string, principalIds: readonly string[] | undefined, at: number) => {
      if (state.failGroupPersist) throw new Error("core unreachable");
      state.groupRosters.push({ groupId, principalIds: [...(principalIds ?? [])] });
      return store.upsertGroup(groupId, principalIds, "slack", at);
    },
  } as unknown as SlackCoreClient;
  const ids = {
    ownTeamId: "T_TEST",
    botUserId: "U_BOT",
    ownBotId: "B_BOT",
    botHandle: "bot",
    ownWorkspaceUrl: "",
    identityMode: "slack-id" as const,
  };
  const directory = createDirectory({ core, coreSingleton: !options.secondary, ids });
  const mirror = createMirror({ account: "a", core, ids, directory, externalParticipantsEnabled: async () => false });
  const observe = (
    info: import("../src/slack/identity.ts").ChannelMeta | undefined = { name: "room", is_private: true },
  ) => directory.channelMembership(client, "C_ONE", { externalId: "U_ONE" }, "U_ONE", info, Date.now());
  return { store, state, observe, directory, client, mirror, core, ids, remembered: () => remembered };
}

test("verified channel membership persists before admission without deleting another room", async () => {
  const { store, observe } = fixture();
  await store.replaceChannels([{ channelId: "C_OTHER", name: "other" }], [], 1);
  const result = await observe();
  assert.ok(result.publishMembers);
  assert.equal(await store.channelMember("C_ONE", "U_ONE"), true);
  assert.equal(await store.channelPrivacy("C_ONE"), true);
  assert.equal(await store.channelPrivacy("C_OTHER"), false);
});

test("live observation repairs stale privacy", async () => {
  const { store, observe } = fixture();
  await store.replaceChannels([{ channelId: "C_ONE", name: "old", isPrivate: true }], [], 1);
  await observe({ name: "room", is_private: false });
  assert.equal(await store.channelPrivacy("C_ONE"), false);
  assert.equal(await store.channelMember("C_ONE", "U_ONE"), true);
});

test("secondary accounts never publish live channels", async () => {
  const { state, observe } = fixture({ secondary: true });
  assert.ok((await observe()).publishMembers);
  assert.equal(state.writes, 0);
});

test("failed persistence propagates to envelope recovery instead of declaring an external audience", async () => {
  for (const options of [{ failWrite: true }, { throwWrite: true }]) {
    const { observe } = fixture(options);
    await assert.rejects(observe(), /not persisted before admission|directory transport unavailable/);
  }
});

test("removed speakers and failed member classification do not publish", async () => {
  for (const failure of ["removed", "members", "user"]) {
    const { state, store, observe } = fixture();
    await store.replaceChannels([{ channelId: "C_ONE", name: "room" }], [{ channelId: "C_ONE", principalId: "U_ONE" }]);
    if (failure === "removed") state.memberIds = [];
    if (failure === "members") state.failMembers = true;
    if (failure === "user") state.failUser = true;
    assert.equal((await observe()).publishMembers, undefined);
    assert.deepEqual(await store.channelMemberIds("C_ONE"), []);
    assert.deepEqual(await store.rosterPrincipalIds("channel", "C_ONE"), []);
  }
});

test("unknown, external and group metadata never publish an ordinary channel", async () => {
  for (const info of [
    {},
    { name: "room" },
    { name: "room", is_private: true, is_member: false },
    { name: "room", is_private: true, is_mpim: true },
  ]) {
    const { state, observe } = fixture();
    await observe(info);
    assert.equal(state.writes, 0);
  }
  const { store, observe } = fixture();
  assert.equal((await observe({ name: "room", is_private: true, is_ext_shared: true })).publishMembers, undefined);
  assert.equal(await store.channelMember("C_ONE", "U_ONE"), true);
  assert.equal(await store.rosterCoversAudience("C_ONE"), false);
});

test("a group DM records its verified roster as a group, not a channel", async () => {
  const { state, observe } = fixture();
  await observe({ name: "room", is_private: true, is_mpim: true });
  assert.equal(state.writes, 0);
  assert.deepEqual(state.groupRosters, [{ groupId: "C_ONE", principalIds: ["U_ONE"] }]);
});

test("a rejected group observation is not published", async () => {
  const { store, observe } = fixture();
  await store.upsertGroup("C_ONE", undefined, "slack", Date.now() + 1000);
  await assert.rejects(observe({ is_mpim: true }), /not persisted/);
});

test("mirror room gate and bot-authored MPIM turns persist negative group rosters", async () => {
  const { store, state, directory, client, mirror, core, ids, remembered } = fixture();
  const [mpim, now] = [{ is_mpim: true }, Date.now()];
  const gate = (ch: string, info: any = mpim) => directory.isAllInternalRoom!(client, ch, { info });
  const botObs = (ch: string, info: any, at: number) =>
    directory.channelMembership(client, ch, { externalId: "B_OTHER", isBot: true }, undefined, info, at);
  await store.upsertGroup("G_MPIM", ["U_ONE"], "slack", 10);
  state.memberIds = ["U_ONE", "U_GUEST"];
  state.failGroupPersist = true;
  assert.equal(await gate("G_MPIM"), false);
  assert.equal(await store.rosterCoversAudience("G_MPIM", "group"), true);
  state.failGroupPersist = false;
  assert.equal(await gate("G_MPIM"), false);
  assert.deepEqual(await store.rosterPrincipalIds("group", "G_MPIM"), []);
  state.memberIds = ["U_ONE"];
  await directory.channelMembership(client, "G_MPIM", { externalId: "U_ONE" }, "U_ONE", mpim, Date.now() + 50);
  assert.equal(await gate("G_MPIM"), true);
  await store.upsertGroup("G_BOT", ["U_ONE"], "slack", 10);
  state.memberIds = ["U_ONE", "U_GUEST"];
  assert.equal((await botObs("G_BOT", mpim, now)).publishMembers, undefined);
  assert.equal(await store.rosterCoversAudience("G_BOT", "group"), false);
  await store.upsertGroup("G_BOT", ["U_ONE"], "slack", now + 10);
  state.memberIds = ["U_ONE", "U_TRANSIENT"];
  assert.equal((await botObs("G_BOT", mpim, now + 20)).publishMembers, undefined);
  assert.deepEqual(await store.rosterPrincipalIds("group", "G_BOT"), ["U_ONE"]);
  state.memberIds = ["U_TRANSIENT", "U_GUEST"];
  assert.equal((await botObs("G_BOT", mpim, now + 30)).publishMembers, undefined);
  assert.equal(await store.rosterCoversAudience("G_BOT", "group"), false);
  state.memberIds = ["U_ONE"];
  let okCalls = 0;
  const counted = {
    ...client,
    async *paginate(m: string, a: { channel?: string }) {
      if (m === "conversations.members" && a?.channel === "G_OK") {
        okCalls++;
        void directory.forceDirectorySync(counted, "G_OTHER");
      }
      yield* client.paginate(m);
    },
  };
  const ev = (ts: string) => ({ channel: "G_OK", channel_type: "mpim" as const, ts, user: "U_ONE", text: "hi" });
  await mirror.mirrorMessageEvent(ev("1.1"), counted);
  await mirror.mirrorMessageEvent(ev("1.2"), counted);
  assert.equal(okCalls, 1);
  const noExt = async () => false;
  const readHistory = createSlackHistoryReader({ core, ids, directory, externalParticipantsEnabled: noExt });
  const serializer = createConversationSerializer({ ids, directory, externalParticipantsEnabled: noExt, readHistory });
  const ackEmoji = { requestAckEmoji: async () => undefined, ackPickCandidates: () => [] };
  const flow = { callCore: async () => ({ status: "silent" }) };
  const turnDeps = { core, flow, directory, mirror, ids, threads: createThreadTracker(), ackEmoji, serializer };
  const turn = createTurnHandler({ ...turnDeps, externalParticipantsEnabled: noExt } as any);
  const inc = { kind: "channel" as const, channel: "G_OK", ts: "1.3", threadTs: "1.1", userId: "U_ONE", rawText: "hi" };
  await turn.handleIncoming({ ...inc, files: [], message: ev("1.3") }, counted);
  assert.equal(okCalls, 2);
  assert.equal(remembered(), 1);
  await mirror.mirrorMessageEvent(ev("1.4"), counted);
  assert.equal(okCalls, 3);
  assert.equal(await gate("G_EXT_WARM", mpim), true);
  assert.equal(await gate("G_EXT_WARM", { ...mpim, is_ext_shared: true }), false);
  const ext = { name: "ext", is_private: true, is_ext_shared: true };
  const ch = { channelId: "C_EXT", name: "ext", isPrivate: true, isExternal: true };
  await store.replaceChannels([ch], [{ channelId: "C_EXT", principalId: "U_ONE" }], 10);
  assert.equal(await gate("C_EXT", ext), false);
  await botObs("C_EXT", ext, now + 200);
  assert.equal(await store.channelMembership("C_EXT", "U_ONE"), true);
});

test("a privacy change without a membership observation clears the previous roster", async () => {
  const { store } = fixture();
  const room = { channelId: "C_ONE", name: "room", isPrivate: false };
  await store.replaceChannels([room], [{ channelId: room.channelId, principalId: "U_ONE" }], 100);
  await store.replaceChannels([{ ...room, isPrivate: true }], undefined, 200);
  assert.equal(await store.channelMembership(room.channelId, "U_ONE"), false);
});

test("newer removal rejects an older in-flight live observation", async () => {
  const { store, observe } = fixture();
  await store.replaceChannels([], [], Date.now() + 60_000);
  await assert.rejects(observe(), /not persisted before admission/);
  assert.equal(await store.channelPrivacy("C_ONE"), undefined);
});

test("equal observation stamps are admitted without changing the internal roster", async (t) => {
  t.mock.method(Date, "now", () => 100_000);
  const { store, observe } = fixture();
  assert.ok((await observe()).publishMembers);
  assert.ok((await observe()).publishMembers);
  assert.equal(await store.channelMember("C_ONE", "U_ONE"), true);
});

for (const mode of ["socket", "http"] as const)
  for (const afterCap of [false, true])
    test(`${mode} roster failure ${afterCap ? "after" : "before"} ack cap recovers without false external admission`, async (t) => {
      const options = { failWrite: true };
      const { observe } = fixture(options);
      const deduper = createDeduper();
      const map = testMap<StagedEnvelope>();
      const staging = createEnvelopeStaging(map, { account: "test", staleAfterMs: 0 });
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      let complete!: () => void;
      const completed = new Promise<void>((resolve) => {
        complete = resolve;
      });
      let eventDone: (() => void) | undefined;
      let attempts = 0;
      let admitted = 0;
      let externalRefusals = 0;
      let acks = 0;
      const retries: Array<number | undefined> = [];
      const processEvent = async (event: ReceiverEvent) => {
        await event.ack();
        retries.push(event.retryNum);
        const gate = event.customProperties!.ackGate as AckGate;
        await dedupedRun(
          deduper,
          "message-key",
          async () => {
            if (++attempts === 1 && afterCap) await blocked;
            const membership = await observe();
            if (!membership.publishMembers) {
              externalRefusals++;
              gate.persisted();
              return;
            }
            admitted++;
            gate.persisted();
          },
          (error) => gate.failed(String(error)),
        );
        eventDone?.();
        eventDone = undefined;
        complete();
      };
      const receiver =
        mode === "socket"
          ? createDeferredAckReceiver({ appToken: "xapp-test", capMs: afterCap ? 1 : 5000, staging })
          : createHttpEventsReceiver({ signingSecret: "test-secret", port: 0, capMs: afterCap ? 1 : 5000, staging });
      receiver.init?.({ processEvent } as unknown as BoltApp);
      const body = {
        type: "event_callback",
        event_id: "EvTest",
        event: { type: "app_mention", channel: "C_ONE", ts: "1.1" },
      };
      let acked!: () => void;
      const acknowledgement = new Promise<void>((resolve) => {
        acked = resolve;
      });
      const deliver = async (retryNum = 0): Promise<number | undefined> => {
        if ("client" in receiver) {
          const processed = new Promise<void>((resolve) => {
            eventDone = resolve;
          });
          (receiver.client as SocketModeClient).emit("slack_event", {
            body,
            retry_num: retryNum,
            ack: async () => {
              acks++;
              acked();
            },
          });
          if (afterCap && retryNum === 0) await acknowledgement;
          else await processed;
          return undefined;
        }
        const address = (receiver as ReturnType<typeof createHttpEventsReceiver>).server.address() as AddressInfo;
        const timestamp = String(Math.floor(Date.now() / 1000));
        const raw = JSON.stringify(body);
        const signature = `v0=${createHmac("sha256", "test-secret").update(`v0:${timestamp}:${raw}`).digest("hex")}`;
        const response = await fetch(`http://127.0.0.1:${address.port}/slack/events`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-slack-signature": signature,
            "x-slack-request-timestamp": timestamp,
            "x-slack-retry-num": String(retryNum),
          },
          body: raw,
        });
        if (response.status === 200) acks++;
        else assert.deepEqual(await response.json(), { error: "not_persisted" });
        return response.status;
      };
      if ("server" in receiver) {
        await receiver.start(0 as never);
        t.after(() => receiver.stop(0 as never));
      }
      const status = await deliver();
      if (mode === "http") assert.equal(status, afterCap ? 200 : 503);
      assert.equal(acks, afterCap ? 1 : 0);
      release();
      await completed;
      assert.equal(admitted, 0);
      assert.equal(externalRefusals, 0);
      assert.equal(deduper.seen("message-key"), false);
      deduper.forget("message-key");
      options.failWrite = false;
      if (afterCap) {
        assert.equal((await map.entries()).length, 1);
        assert.equal(
          await staging.sweep((replayed, ackGate) =>
            processEvent({ body: replayed, ack: async () => {}, customProperties: { ackGate } }),
          ),
          1,
        );
      } else {
        assert.equal((await map.entries()).length, 0);
        const retryStatus = await deliver(1);
        if (mode === "http") assert.equal(retryStatus, 200);
        assert.equal(retries.at(-1), 1);
      }
      await settle(async () => admitted > 0);
      assert.equal(admitted, 1);
      assert.equal(attempts, 2);
      await settle(async () => (await map.entries()).length === 0);
      assert.equal((await map.entries()).length, 0);
    });
