import { testTenant } from "./support/test-tenant.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createDirectory } from "../src/slack/directory.ts";
import { createSurfaceContextFulfiller } from "../src/slack/surface-context.ts";

async function searchWith(error: string, viewerToken?: string): Promise<unknown> {
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: false, error }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const fulfilled: unknown[] = [];
  try {
    const f = createSurfaceContextFulfiller({
      core: { fulfillContextRequest: async (_id: string, outcome: unknown) => void fulfilled.push(outcome) } as never,
      directory: {
        ownTeamId: "T1",
        getChannelInfo: async () => ({ is_channel: true, is_private: false, context_team_id: "T1" }),
        isAllInternalRoom: async (_c: unknown, id: string) => id === "CINT",
      } as never,
      serializer: {} as never,
      externalParticipantsEnabled: async () => true,
      botToken: "xoxb-test",
      userToken: "xoxp-install",
      clientOptions: {
        slackApiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`,
        retryConfig: { retries: 0 },
      },
    });
    await f.fulfillSurfaceContext(
      {},
      {
        id: "r1",
        source: "slack",
        createdAt: Date.now(),
        status: "pending",
        query: {
          count: 5,
          searchAll: "launch",
          conversationTarget: "CINT",
          ...(viewerToken ? { viewerToken } : {}),
        },
      },
    );
  } finally {
    server.close();
  }
  return fulfilled[0];
}

test("a viewer token Slack rejects by auth error code reads as an unconnected live search", async () => {
  for (const code of ["invalid_auth", "token_revoked", "token_expired", "account_inactive", "not_authed"]) {
    assert.deepEqual(await searchWith(code, "xoxp-viewer"), {
      result: { messages: [], liveSearch: "unconnected" },
    });
  }
});

test("other Slack errors, or an auth error on the install token, surface as search failures", async () => {
  assert.deepEqual(await searchWith("ratelimited_by_policy", "xoxp-viewer"), {
    error: "Slack search failed: An API error occurred: ratelimited_by_policy",
  });
  assert.deepEqual(await searchWith("invalid_auth"), {
    error: "Slack search failed: An API error occurred: invalid_auth",
  });
});

test("live search enforces room visibility floor across public, private, group DM, and 1:1 DM rooms", async () => {
  let searchCalls = 0;
  let authIdentity: { user_id: string; team_id: string } = { user_id: "U1", team_id: "T1" };
  const matches = [
    { ts: "1.0", user: "U1", text: "pub-cur", channel: { id: "CPUB" } },
    { ts: "1.1", user: "U1", text: "pub-other", channel: { id: "CPUB2" } },
    { ts: "1.2", user: "U1", text: "pub-guest", channel: { id: "CGUEST" } },
    { ts: "2.0", user: "U1", text: "ext-ch", channel: { id: "CEXT", is_ext_shared: true } },
    { ts: "2.1", user: "U1", text: "org-shared", channel: { id: "CORG" } },
    { ts: "2.2", user: "U1", text: "other-team", channel: { id: "CFOREIGN" } },
    { ts: "3.0", user: "U1", text: "priv-cur", channel: { id: "CPRIV" } },
    { ts: "3.1", user: "U1", text: "priv-sup", channel: { id: "CPRIV_SUP" } },
    { ts: "3.2", user: "U1", text: "priv-sub", channel: { id: "CPRIV_SUB" } },
    { ts: "3.3", user: "U1", text: "priv-nobot", channel: { id: "CPRIV_NOBOT" } },
    { ts: "4.0", user: "U1", text: "mpim-sup", channel: { id: "GMPIM_SUP" } },
    { ts: "4.1", user: "U1", text: "mpim-sub", channel: { id: "GMPIM_SUB" } },
    { ts: "5.0", user: "U1", text: "dm-u1", channel: { id: "D_U1", is_im: true, name: "U1" } },
    { ts: "5.1", user: "U2", text: "dm-u2", channel: { id: "D_U2", is_im: true, name: "U2" } },
    { ts: "5.2", user: "UG", text: "dm-guest", channel: { id: "D_GUEST", is_im: true, name: "UG" } },
    { ts: "6.0", user: "U1", text: "err-ch", channel: { id: "CERR" } },
  ];
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url?.includes("auth.test")) {
      res.end(JSON.stringify({ ok: true, ...authIdentity }));
      return;
    }
    if (req.url?.includes("conversations.info")) {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const channel = new URLSearchParams(body).get("channel");
        if (channel === "CPRIV_NOBOT") {
          res.end(
            JSON.stringify({ ok: true, channel: { id: "CPRIV_NOBOT", is_private: true, context_team_id: "T1" } }),
          );
        } else {
          res.end(JSON.stringify({ ok: false, error: "channel_not_found" }));
        }
      });
      return;
    }
    searchCalls++;
    res.end(JSON.stringify({ ok: true, messages: { matches } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const infos: Record<string, Record<string, unknown>> = {
    CPUB: { is_channel: true, is_private: false, context_team_id: "T1" },
    CPUB2: { is_channel: true, is_private: false, context_team_id: "T1" },
    CGUEST: { is_channel: true, is_private: false, context_team_id: "T1" },
    CEXT: { is_channel: true, is_private: false, is_ext_shared: true, context_team_id: "T1" },
    CORG: { is_channel: true, is_private: false, is_org_shared: true, context_team_id: "T1" },
    CFOREIGN: { is_channel: true, is_private: false, context_team_id: "T2" },
    CPRIV: { is_channel: true, is_private: true, context_team_id: "T1" },
    CPRIV_SUP: { is_channel: true, is_private: true, context_team_id: "T1" },
    CPRIV_SUB: { is_channel: true, is_private: true, context_team_id: "T1" },
    GMPIM: { is_mpim: true, is_private: true, context_team_id: "T1" },
    GMPIM_SUP: { is_mpim: true, is_private: true, context_team_id: "T1" },
    GMPIM_SUB: { is_mpim: true, is_private: true, context_team_id: "T1" },
    D_U1: { is_im: true, user: "U1", context_team_id: "T1" },
  };
  const members: Record<string, string[]> = {
    CPUB: ["U1", "U2"],
    CPUB2: ["U1", "U2"],
    CPRIV: ["U1", "U2"],
    CPRIV_SUP: ["U1", "U2", "U3"],
    CPRIV_SUB: ["U1", "U3"],
    GMPIM: ["U1", "U2"],
    GMPIM_SUP: ["U1", "U2", "U3"],
    GMPIM_SUB: ["U1", "U3"],
    D_U1: ["U1"],
  };
  const internalSet = new Set([
    "CPUB",
    "CPUB2",
    "CPRIV",
    "CPRIV_SUP",
    "CPRIV_SUB",
    "GMPIM",
    "GMPIM_SUP",
    "GMPIM_SUB",
    "D_U1",
  ]);
  const fulfilled: any[] = [];
  const run = async (external: boolean, query: Record<string, unknown>, failMembers?: string) => {
    fulfilled.length = 0;
    const f = createSurfaceContextFulfiller({
      core: { fulfillContextRequest: async (_id: string, outcome: unknown) => void fulfilled.push(outcome) } as never,
      directory: {
        ownTeamId: "T1",
        botUserId: "UBOT",
        getChannelInfo: async (_c: unknown, id: string) => {
          if (id === "CERR") throw new Error("lookup boom");
          return infos[id];
        },
        channelMemberIds: async (_c: unknown, id: string) => {
          if (id === failMembers || !members[id]) throw new Error("not_in_channel");
          return members[id]!;
        },
        internalChannelMembers: async (_c: unknown, id: string) => {
          if (id === failMembers || !members[id]) throw new Error("not_in_channel");
          return internalSet.has(id) ? members[id]! : null;
        },
        isAllInternalRoom: async (_c: unknown, id: string, opts?: { info?: unknown }) => {
          if (!opts?.info && (id === "CERR" || !infos[id])) throw new Error("lookup boom");
          return internalSet.has(id);
        },
        classifyUserCached: async (_c: unknown, id: string) => ({
          ok: id !== "UERR",
          actor: { externalId: id, isExternalGuest: id === "UG" },
        }),
      } as never,
      serializer: { shapeRecentMessages: async (_c: unknown, raw: any[]) => raw } as never,
      externalParticipantsEnabled: async () => external,
      botToken: "xoxb-test",
      userToken: "xoxp-install",
      clientOptions: {
        slackApiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`,
        retryConfig: { retries: 0 },
      },
    });
    await f.fulfillSurfaceContext(
      { conversations: { history: async () => ({ messages: [{ ts: "9.0", user: "U1", text: "hist" }] }) } },
      { id: "r1", source: "slack", createdAt: Date.now(), status: "pending", query },
    );
    return fulfilled[0];
  };
  try {
    assert.match((await run(true, { count: 10, searchAll: "x" })).error, /conversation target/);
    for (const [target, re] of [
      ["CEXT", /externally shared/],
      ["CORG", /outside this workspace/],
      ["CFOREIGN", /outside this workspace/],
      ["CGUEST", /external participants or guests/],
      ["CUNK", /can't see that channel/],
    ] as const) {
      assert.match((await run(true, { count: 10, searchAll: "x", conversationTarget: target })).error, re);
    }
    assert.equal(searchCalls, 0);
    const texts = (r: any) => r.result.messages.map((m: any) => m.text);

    assert.deepEqual(
      texts(
        await run(false, { count: 20, searchAll: "x", conversationTarget: "CPUB", searchRoom: { kind: "public" } }),
      ),
      ["pub-cur", "pub-other"],
    );
    assert.deepEqual(
      texts(await run(true, { count: 20, searchAll: "x", conversationTarget: "CPUB", searchRoom: { kind: "public" } })),
      ["pub-cur", "pub-other", "pub-guest"],
    );

    assert.deepEqual(
      texts(
        await run(false, {
          count: 20,
          searchAll: "x",
          conversationTarget: "CPRIV",
          searchRoom: { kind: "private", requiredSlackIds: ["U1", "U2"] },
        }),
      ),
      ["pub-cur", "pub-other", "priv-cur", "priv-sup", "mpim-sup"],
    );
    assert.deepEqual(
      texts(
        await run(true, {
          count: 20,
          searchAll: "x",
          conversationTarget: "GMPIM",
          searchRoom: { kind: "private", requiredSlackIds: ["U1", "U2"] },
        }),
      ),
      ["pub-cur", "pub-other", "pub-guest", "priv-cur", "priv-sup", "mpim-sup"],
    );
    assert.deepEqual(
      texts(
        await run(false, {
          count: 20,
          searchAll: "x",
          conversationTarget: "CPRIV",
          searchRoom: { kind: "private", requiredSlackIds: ["U1", "U2", "U4"] },
        }),
      ),
      ["pub-cur", "pub-other", "priv-cur"],
    );
    assert.deepEqual(
      texts(
        await run(false, {
          count: 20,
          searchAll: "x",
          conversationTarget: "CPRIV",
          searchRoom: { kind: "private", unmappedMembers: true },
        }),
      ),
      ["pub-cur", "pub-other", "priv-cur"],
    );
    assert.deepEqual(
      texts(
        await run(
          false,
          { count: 20, searchAll: "x", conversationTarget: "CPRIV", searchRoom: { kind: "private" } },
          "CPRIV",
        ),
      ),
      ["pub-cur", "pub-other", "priv-cur"],
    );

    authIdentity = { user_id: "U1", team_id: "T1" };
    assert.deepEqual(
      texts(
        await run(false, {
          count: 20,
          searchAll: "x",
          conversationTarget: "D_U1",
          viewer: "U1",
          viewerSlackId: "U1",
          viewerToken: "xoxp-u1",
          searchRoom: { kind: "dm" },
        }),
      ),
      ["pub-cur", "pub-other", "priv-cur", "priv-sup", "priv-sub", "mpim-sup", "mpim-sub", "dm-u1", "dm-u2"],
    );
    assert.ok(
      texts(
        await run(true, {
          count: 20,
          searchAll: "x",
          conversationTarget: "D_U1",
          viewer: "U1",
          viewerSlackId: "U1",
          viewerToken: "xoxp-u1",
          searchRoom: { kind: "dm" },
        }),
      ).includes("priv-nobot"),
    );

    authIdentity = { user_id: "U2", team_id: "T1" };
    assert.deepEqual(
      await run(false, {
        count: 20,
        searchAll: "x",
        conversationTarget: "D_U1",
        viewer: "U1",
        viewerSlackId: "U1",
        viewerToken: "xoxp-wrong",
        searchRoom: { kind: "dm" },
      }),
      { result: { messages: [], liveSearch: "unconnected" } },
    );
    assert.deepEqual(
      texts(
        await run(false, {
          count: 20,
          searchAll: "x",
          conversationTarget: "D_U1",
          viewer: "U1",
          viewerSlackId: "U1",
          searchRoom: { kind: "dm" },
        }),
      ),
      ["pub-cur", "pub-other"],
    );
    authIdentity = { user_id: "U1", team_id: "T_OTHER" };
    assert.deepEqual(
      await run(false, {
        count: 20,
        searchAll: "x",
        conversationTarget: "CPUB",
        searchRoom: { kind: "public", callerChannelId: "CPUB" },
      }),
      { result: { messages: [], liveSearch: "unconnected" } },
    );

    assert.match(
      (await run(true, { channelId: "CPRIV", searchRoom: { kind: "public", callerChannelId: "CPUB" } })).error,
      /readable by everyone/,
    );
    assert.match(
      (
        await run(true, {
          channelId: "CPRIV_SUB",
          searchRoom: { kind: "private", callerChannelId: "CPRIV", requiredSlackIds: ["U1", "U2"] },
        })
      ).error,
      /readable by everyone/,
    );
    assert.equal(
      (
        await run(true, {
          channelId: "CPRIV_SUP",
          searchRoom: { kind: "private", callerChannelId: "CPRIV", requiredSlackIds: ["U1", "U2"] },
        })
      ).result.messages.length,
      1,
    );
  } finally {
    server.close();
  }
});

test("directory internalChannelMembers reuses one conversations.members fetch for guest and audience checks", async () => {
  let memberPages = 0;
  const dir = createDirectory({
    tenant: testTenant,
    core: {} as never,
    ids: {
      ownTeamId: "T1",
      botUserId: "UBOT",
      ownBotId: "B1",
      botHandle: "qm",
      ownWorkspaceUrl: "https://t1.slack.com",
      identityMode: "slack-id",
    },
  });
  const client = {
    users: {
      info: async ({ user }: { user: string }) => ({ user: { id: user, team_id: "T1", name: user } }),
    },
    paginate: async function* (method: string) {
      if (method === "users.list") {
        yield {
          members: [
            { id: "U1", team_id: "T1" },
            { id: "U2", team_id: "T1" },
          ],
        };
        return;
      }
      if (method === "conversations.members") {
        memberPages++;
        yield { members: ["U1", "U2", "UBOT"] };
      }
    },
  };
  const info = { is_channel: true, is_private: true, context_team_id: "T1" };
  assert.deepEqual(await dir.internalChannelMembers(client, "CPRIV", { info }), ["U1", "U2"]);
  assert.equal(await dir.isAllInternalRoom(client, "CPRIV", { info }), true);
  assert.equal(memberPages, 1);
});
