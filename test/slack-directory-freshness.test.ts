import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { createDirectory } from "../src/slack/directory.ts";
import type { SlackIdentityMode } from "../src/slack/identity.ts";
import type { SlackCoreClient } from "../src/api/slack-core-client.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { settle } from "./support/settle.ts";

const channel = (id: string, isPrivate = false) => ({
  id,
  name: id.toLowerCase(),
  is_member: true,
  is_private: isPrivate,
});

function fixture(t: TestContext) {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  const advance = (ms = 301_000) => {
    now += ms;
  };
  const store = createPostgresDirectoryStore(testDatabaseUrl());
  function core(channels = [channel("C_ONE")], identityMode: SlackIdentityMode = "slack-id") {
    const state = {
      channels,
      memberIds: ["U_ONE"],
      groups: [] as ReturnType<typeof channel>[],
      failMembers: false,
      failList: false,
      memberCalls: 0,
      inviteGuest: false,
      rejectPush: false,
      apps: [] as Array<{ id: string; team_id: string; is_bot: true }>,
    };
    const pushes: Parameters<SlackCoreClient["pushDirectory"]>[0][] = [];
    const user = { id: "U_ONE", team_id: "T_TEST", profile: { email: "one@example.test" } };
    const client = {
      async *paginate(method: string, args: { types?: string }) {
        if (method === "users.list")
          yield {
            members: [
              user,
              ...state.apps,
              { id: "U_GUEST", team_id: "T_TEST", is_ultra_restricted: true, profile: { email: "guest@example.test" } },
            ],
          };
        else if (method === "conversations.list") {
          if (state.failList) throw Error("list unavailable");
          yield { channels: args.types === "mpim" ? state.groups : state.channels };
        } else if (method === "conversations.members") {
          state.memberCalls++;
          if (state.failMembers) throw Error("members unavailable");
          yield { members: state.memberIds };
        }
      },
      users: { info: async () => ({ user }) },
      bots: { info: async () => ({ bot: { icons: { image_72: "https://avatars.slack-edge.com/app_72.png" } } }) },
    };
    const directory = createDirectory({
      core: {
        invitedExternal: (email: string) => state.inviteGuest && email === "guest@example.test",
        registerGroupRoster: (id: string, ids: readonly string[] | undefined, at: number) =>
          store.upsertGroup(id, ids, "slack", at),
        holdDirectorySync: async (_team: string, fn: (lost: Promise<void>) => Promise<boolean>) =>
          fn(new Promise(() => {})),
        pushDirectory: async (body: Parameters<SlackCoreClient["pushDirectory"]>[0]) => {
          if (state.rejectPush) {
            pushes.push(body);
            return false;
          }
          const members = await store.replace(body.members ?? [], body.membersSyncedAt);
          const channels = body.channels
            ? await store.replaceChannels(
                body.channels,
                body.channelMembers,
                body.channelsSyncedAt,
                body.channelRosterIds,
                body.channelRevocations,
                body.partialChannels,
                body.channelObservedIds,
              )
            : true;
          const groups = body.groupMembers
            ? await store.replaceGroups(
                body.groupMembers,
                body.groupsSyncedAt,
                body.groupIds,
                body.groupRosterIds,
                body.groupObservedIds,
              )
            : true;
          pushes.push(body);
          return members && channels && groups;
        },
      } as SlackCoreClient,
      ids: {
        ownTeamId: "T_TEST",
        botUserId: "U_BOT",
        ownBotId: "B_BOT",
        botHandle: "bot",
        ownWorkspaceUrl: "",
        identityMode,
      },
    });
    async function refresh() {
      const count = pushes.length;
      await directory.getUserSnapshot(client);
      await settle(async () => pushes.length > count);
      assert.equal(pushes.length, count + 1);
      await setImmediate();
      return pushes.at(-1)!;
    }
    return { state, directory, client, refresh, pushes };
  }
  return { store, core, advance };
}

test("a fresh listing discovers channels without replaying cached rosters", async (t) => {
  const { core, advance, store } = fixture(t);
  const a = core();
  await a.refresh();
  advance();
  a.state.channels.push(channel("C_NEW"));
  const pushed = await a.refresh();
  assert.equal(await store.channelPrivacy("C_NEW"), false);
  assert.equal(pushed.channelsSyncedAt, Date.now());
  assert.equal(pushed.channelRosterIds, undefined);
  assert.equal(pushed.channelMembers, undefined);
  assert.equal(pushed.groupMembers, undefined);
  assert.equal(pushed.appIconUrl, "https://avatars.slack-edge.com/app_72.png");
  assert.equal(await store.channelMember("C_ONE", "U_ONE"), true);
  assert.equal(a.state.memberCalls, 1);
});

test("fresh listings update names and privacy while roster refresh is throttled", async (t) => {
  const { core, advance, store } = fixture(t);
  const a = core();
  await a.refresh();
  advance();
  a.state.channels = [{ ...channel("C_ONE", true), name: "renamed" }];
  const pushed = await a.refresh();
  assert.equal(await store.channelPrivacy("C_ONE"), true);
  assert.equal(pushed.channels?.[0]?.name, "renamed");
  advance();
  a.state.channels = [channel("C_ONE")];
  await a.refresh();
  assert.equal(await store.channelPrivacy("C_ONE"), false);
});

test("two cores recover a successful omission through healthy periodic listings", async (t) => {
  const { core, advance, store } = fixture(t);
  const a = core();
  await a.refresh();
  advance(1);
  const b = core([channel("C_OTHER")]);
  await b.refresh();
  assert.equal(await store.channelPrivacy("C_ONE"), undefined);
  b.state.channels = [channel("C_ONE")];
  for (const node of [a, b, a, b]) {
    advance();
    await node.refresh();
    assert.equal(await store.channelPrivacy("C_ONE"), false);
    assert.equal(await store.channelMember("C_ONE", "U_ONE"), false);
  }
});

test("periodic and unrelated targeted refreshes cannot resurrect another core's revocation", async (t) => {
  const { core, advance, store } = fixture(t);
  const a = core([channel("C_ONE", true), channel("C_OTHER")]);
  await a.refresh();
  advance(1);
  const b = core([channel("C_ONE", true), channel("C_OTHER")]);
  await b.refresh();
  advance(1);
  await b.directory.forceDirectorySync(b.client, "C_ONE", "U_ONE");
  assert.equal(await store.channelMember("C_ONE", "U_ONE"), false);
  advance(1);
  await a.directory.forceDirectorySync(a.client, "C_OTHER");
  advance();
  await a.refresh();
  assert.equal(await store.channelMember("C_ONE", "U_ONE"), false);
  assert.equal(await store.channelMember("C_OTHER", "U_ONE"), true);
});

test("targeted refresh does not postpone the next full roster refresh", async (t) => {
  const { core, advance, store } = fixture(t);
  const a = core([channel("C_ONE"), channel("C_OTHER")]);
  await a.refresh();
  advance(1_500_000);
  await a.refresh();
  advance(299_000);
  await a.directory.forceDirectorySync(a.client, "C_OTHER");
  a.state.memberIds = [];
  advance(2_000);
  const pushed = await a.refresh();
  assert.deepEqual(pushed.channelRosterIds?.sort(), ["C_ONE", "C_OTHER"]);
  assert.equal(await store.channelMember("C_ONE", "U_ONE"), false);
});

test("unavailable member lists clear membership without removing the room", async (t) => {
  const { core, advance, store } = fixture(t);
  const a = core();
  await a.refresh();
  advance();
  a.state.failMembers = true;
  a.state.channels = [channel("C_ONE", true)];
  await a.directory.forceDirectorySync(a.client, "C_ONE");
  assert.equal(await store.channelPrivacy("C_ONE"), true);
  assert.deepEqual(await store.channelMemberIds("C_ONE"), []);
  advance();
  a.state.failList = true;
  await a.refresh();
  assert.equal(await store.channelPrivacy("C_ONE"), true);
  assert.deepEqual(await store.rosterPrincipalIds("channel", "C_ONE"), []);
  advance();
  a.state.failList = false;
  a.state.channels = [];
  await a.refresh();
  assert.equal(await store.channelPrivacy("C_ONE"), undefined);
  assert.equal(await store.channelMember("C_ONE", "U_ONE"), false);
});

test("channel and group membership reflect the latest local roster", async (t) => {
  const { core, store, advance } = fixture(t);
  const a = core([channel("C_ONE", true)], "email");
  a.state.inviteGuest = true;
  a.state.groups.push(channel("G_ONE"));
  await a.refresh();
  for (const [kind, id] of [
    ["channel", "C_ONE"],
    ["group", "G_ONE"],
  ] as const)
    assert.deepEqual(await store.rosterPrincipalIds(kind, id), ["one@example.test"]);
  assert.equal((await a.directory.classifyActor(a.client, "U_GUEST")).isExternalGuest, false);
  advance();
  a.state.memberIds.push("U_GUEST");
  await a.directory.forceDirectorySync(a.client);
  for (const [kind, id] of [
    ["channel", "C_ONE"],
    ["group", "G_ONE"],
  ] as const) {
    assert.equal(await store.conversationMembers(kind, id), undefined);
    assert.deepEqual(await store.rosterPrincipalIds(kind, id), []);
  }
});

test("failed member fetches keep the last rosters through a full crawl", async (t) => {
  const { core, advance, store } = fixture(t);
  const a = core([channel("C_ONE", true)]);
  a.state.groups.push(channel("G_ONE"));
  await a.refresh();
  advance(1_800_000);
  a.state.failMembers = true;
  await a.refresh();
  assert.equal(await store.channelMembership("C_ONE", "U_ONE"), true);
  assert.equal(await store.groupMembership("G_ONE", "U_ONE"), true);
});

test("a targeted group refresh leaves unrelated rosters alone", async (t) => {
  const { core, store, advance } = fixture(t);
  const a = core();
  a.state.groups.push(channel("G_ONE"), channel("G_TWO"));
  await a.refresh();
  const calls = a.state.memberCalls;
  advance();
  a.state.failMembers = true;
  await a.directory.forceDirectorySync(a.client, "G_ONE");
  await a.directory.forceDirectorySync(a.client, "C_UNLISTED");
  assert.equal(a.state.memberCalls, calls + 1);
  assert.equal(await store.groupMember("G_ONE", "U_ONE"), true);
  assert.equal(await store.groupMember("G_TWO", "U_ONE"), true);
  assert.equal(await store.channelMember("C_ONE", "U_ONE"), true);
});

test("a targeted refresh clears a group that is no longer listed", async (t) => {
  const { core, store, advance } = fixture(t);
  const a = core();
  a.state.groups.push(channel("G_ONE"), channel("G_TWO"));
  await a.refresh();
  a.state.groups.shift();
  advance(2);
  await a.directory.forceDirectorySync(a.client, "G_ONE");
  assert.deepEqual(await store.rosterPrincipalIds("group", "G_ONE"), []);
  assert.equal(await store.groupMember("G_TWO", "U_ONE"), true);
});

test("a rejected full crawl is retried instead of throttling unpublished rosters", async (t) => {
  const { core, advance, store } = fixture(t);
  const a = core();
  a.state.rejectPush = true;
  await a.refresh();
  assert.equal(await store.channelPrivacy("C_ONE"), undefined);
  a.state.rejectPush = false;
  advance();
  await a.refresh();
  assert.equal(await store.channelMember("C_ONE", "U_ONE"), true);
  assert.equal(a.state.memberCalls, 2);
});

test("every member is pushed and stored with Slack's bot flag, in both identity modes", async (t) => {
  const { core, store } = fixture(t);
  for (const [mode, person] of [
    ["slack-id", "U_ONE"],
    ["email", "one@example.test"],
  ] as const) {
    const a = core(undefined, mode);
    a.state.apps = [{ id: "U_APP", team_id: "T_TEST", is_bot: true }];
    const expected = [
      [person, false],
      ["U_APP", true],
    ];
    assert.deepEqual(
      (await a.refresh()).members?.map((m) => [m.principalId, m.isBot]),
      expected,
    );
    assert.deepEqual(
      [...(await store.getMany([person, "U_APP"])).values()].map((m) => [m.principalId, m.isBot]),
      expected,
    );
  }
});
