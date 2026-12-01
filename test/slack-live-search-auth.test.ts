import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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
      directory: {} as never,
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
        query: { count: 5, searchAll: "launch", ...(viewerToken ? { viewerToken } : {}) },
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

test("live search refuses non-internal caller rooms and filters external and guest matches", async () => {
  let hits = 0;
  const server = createServer((_req, res) => {
    hits++;
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        ok: true,
        messages: {
          matches: [
            { ts: "1.0", user: "U1", text: "internal ch", channel: { id: "CINT" } },
            { ts: "1.1", user: "U1", text: "internal dup", channel: { id: "CINT" } },
            { ts: "2.0", user: "U1", text: "ext ch", channel: { id: "CEXT", is_ext_shared: true } },
            { ts: "3.0", user: "U1", text: "guest ch", channel: { id: "CGUEST" } },
            { ts: "4.0", user: "U1", text: "internal dm", channel: { id: "DINT", is_im: true, name: "U1" } },
            { ts: "5.0", user: "UG", text: "guest dm", channel: { id: "DGUEST", is_im: true, name: "UG" } },
          ],
        },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const fulfilled: any[] = [];
  let cintChecks = 0;
  const run = async (external: boolean, query: Record<string, unknown>) => {
    fulfilled.length = 0;
    cintChecks = 0;
    const f = createSurfaceContextFulfiller({
      core: { fulfillContextRequest: async (_id: string, outcome: unknown) => void fulfilled.push(outcome) } as never,
      directory: {
        getChannelInfo: async (_c: unknown, id: string) =>
          (({ CEXT: { is_ext_shared: true }, CINT: {}, CGUEST: {} }) as Record<string, unknown>)[id],
        allInternalRosters: async (_c: unknown, refs: Array<{ id: string }>) => {
          if (refs.some((r) => r.id === "CINT")) cintChecks++;
          return new Map(refs.filter((r) => r.id === "CINT").map((r) => [r.id, ["U1"]]));
        },
        classifyUserCached: async (_c: unknown, id: string) => ({
          ok: true,
          actor: { externalId: id, isExternalGuest: id === "UG" },
        }),
      } as never,
      serializer: {} as never,
      externalParticipantsEnabled: async () => external,
      botToken: "xoxb-test",
      userToken: "xoxp-install",
      clientOptions: {
        slackApiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`,
        retryConfig: { retries: 0 },
      },
    });
    await f.fulfillSurfaceContext({}, { id: "r1", source: "slack", createdAt: Date.now(), status: "pending", query });
    return fulfilled[0];
  };
  try {
    assert.match(
      (await run(true, { count: 10, searchAll: "x", conversationTarget: "CEXT" })).error,
      /externally shared/,
    );
    assert.match(
      (await run(true, { count: 10, searchAll: "x", conversationTarget: "CGUEST" })).error,
      /external participants or guests/,
    );
    assert.equal(hits, 0);
    const filtered = await run(false, { count: 10, searchAll: "x", conversationTarget: "CINT" });
    assert.deepEqual(
      filtered.result.messages.map((m: any) => m.text),
      ["internal ch", "internal dup", "internal dm"],
    );
    assert.equal(cintChecks, 2);
    const extOn = await run(true, { count: 10, searchAll: "x", conversationTarget: "CINT" });
    assert.deepEqual(
      extOn.result.messages.map((m: any) => m.text),
      ["internal ch", "internal dup", "guest ch", "internal dm", "guest dm"],
    );
  } finally {
    server.close();
  }
});
