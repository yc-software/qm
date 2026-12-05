import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Core } from "../src/wiring.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { createServer } from "../src/api/server.ts";
import { scopeId } from "../src/types.ts";
import { projectGroupRef, projectScopeId } from "../src/projects/project-store.ts";
import { mintCapabilityToken, verifyCapabilityToken, CAPABILITY_TTL_MS } from "../src/auth/capability-token.ts";
import { signedRequestHeaders } from "../plugins/chassis/src/source-auth-sign.ts";
import { testConfig } from "./support/test-config.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { liveRunBinding, liveRunStore } from "./support/live-run.ts";

const SECRET = "surface-context-test-secret".repeat(3);

describe("surface-context pulls", async () => {
  let server: Server;
  let base: string;
  let built: Core;

  const cap = (overrides: Record<string, unknown> = {}) =>
    mintCapabilityToken(
      {
        actorId: "U1",
        scopeId: scopeId("channel", "C9"),
        audienceScopeId: scopeId("channel", "C9"),
        destination: { type: "slack", target: "C9:1700.0001", audienceScopeId: scopeId("channel", "C9") },
        internalAudience: true,
        exp: Date.now() + CAPABILITY_TTL_MS,
        ...liveRunBinding("U1"),
        ...overrides,
      },
      SECRET,
    );

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  let pollSeq = 0;
  const pendingPath = () => `/v1/surface-context/pending?source=slack&t=${pollSeq++}`;
  const signedGet = (path: string) =>
    fetch(`${base}${path}`, { headers: signedRequestHeaders(SECRET, "GET", path, "") });
  const signedPost = (path: string, body: unknown) => {
    const raw = JSON.stringify(body);
    return fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...signedRequestHeaders(SECRET, "POST", path, raw) },
      body: raw,
    });
  };

  const fulfillNext = async (answer: (q: any) => unknown): Promise<any> => {
    for (let i = 0; i < 100; i++) {
      const res = await signedGet(pendingPath());
      const { requests } = (await res.json()) as { requests: Array<{ id: string; query: any }> };
      if (requests.length) {
        const r = requests[0]!;
        const ok = await signedPost(`/v1/surface-context/${r.id}/result`, answer(r.query));
        assert.equal(ok.status, 200);
        return r.query;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("no pending context request appeared");
  };

  before(async () => {
    built = buildApp(
      testConfig({
        dataDir: mkdtempSync(join(tmpdir(), "surface-context-")),
        signingSecret: SECRET,
        externalSlackPolicies: {
          partner: { companyDomains: ["a.co"], companyTeamIds: ["T1"], serviceCredentials: [] },
        },
      }),
    );
    server = createServer(built.app, {
      ...testCore(built),
      replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
      signingSecret: SECRET,
      runs: liveRunStore(),
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
    await built.app.upsertDirectory([
      { principalId: "U1", displayName: "Una", type: "internal" },
      { principalId: "U-member", displayName: "Mia", type: "internal" },
    ]);
    await built.app.upsertChannels(
      [
        { channelId: "C9", name: "current" },
        { channelId: "C-ENG", name: "eng" },
        { channelId: "CPUBLIC01", name: "general" },
        { channelId: "C-SECRET", name: "warroom", isPrivate: true },
        { channelId: "C-PRIV-SUB", name: "private-room", isPrivate: true },
        { channelId: "C0EXTPUB1", name: "partner-pub", isExternal: true },
        { channelId: "C0EXTPRV1", name: "partner-prv", isPrivate: true, isExternal: true },
      ],
      [
        { channelId: "C9", principalId: "U1" },
        { channelId: "C9", principalId: "U-member" },
        { channelId: "C-SECRET", principalId: "U-member" },
        { channelId: "C-PRIV-SUB", principalId: "U-member" },
        { channelId: "C0EXTPRV1", principalId: "U-member" },
      ],
    );
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("answers a current-conversation pull with the plugin's messages, passing the token's opaque target", async () => {
    const asking = post("/v1/surface-context", { count: 5, match: "Deploy" }, { "x-agent-capability": await cap() });
    const query = await fulfillNext(() => ({
      messages: [{ ts: "1699.0001", author: "Alice", text: "deploy went out" }],
      hasMore: true,
      nextBefore: "1699.0001",
      selfTs: ["1699.0001", 7],
      liveSearch: "unconnected",
    }));
    assert.equal(
      query.conversationTarget,
      "C9:1700.0001",
      "the surface-authored target rides through, never agent-authored",
    );
    assert.equal(query.count, 5);
    assert.equal(query.match, "Deploy");
    const res = await asking;
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body.messages[0].text, "deploy went out");
    assert.equal(body.hasMore, true);
    assert.equal(body.nextBefore, "1699.0001");
    assert.deepEqual(body.selfTs, ["1699.0001"]);
    assert.equal(body.liveSearch, "unconnected");
    const pending = await (await signedGet(pendingPath())).json();
    assert.deepEqual((pending as any).requests, []);
  });

  it("passes an explicit live read through the authorized context route", async () => {
    const asking = post("/v1/surface-context", { live: true }, { "x-agent-capability": await cap() });
    const query = await fulfillNext(() => ({ messages: [] }));
    assert.equal(query.live, true);
    assert.equal(query.conversationTarget, "C9:1700.0001");
    assert.equal((await asking).status, 200);
  });

  it("only capabilities carrying a person's authority supply the original requester target, ignoring body overrides", async () => {
    for (const path of ["/v1/surface-context", "/v1/surface-file"]) {
      for (const personAuthority of [true, false]) {
        const asking = post(
          path,
          {
            channel: "#eng",
            ts: "1700.1",
            rateLimitRecipient: { target: "SECRET", user: "OTHER" },
          },
          { "x-agent-capability": await cap({ internalAudience: true, personAuthority }) },
        );
        const query = await fulfillNext(() => ({ messages: [] }));
        assert.deepEqual(
          query.rateLimitRecipient,
          personAuthority ? { target: "C9:1700.0001", user: "U1" } : undefined,
        );
        await asking;
      }
    }
  });

  it("resolves a public channel by name through the directory", async () => {
    const asking = post("/v1/surface-context", { channel: "#eng" }, { "x-agent-capability": await cap() });
    const query = await fulfillNext(() => ({ messages: [] }));
    assert.equal(query.channelId, "C-ENG");
    assert.equal(query.channelName, "eng");
    assert.equal(query.count, 100, "default count");
    const res = await asking;
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as any).channel, "#eng");
  });

  it("passes a raw channel id straight to the plugin (a public channel the actor can see), skipping the (possibly stale) directory", async () => {
    const asking = post("/v1/surface-context", { channel: "CPUBLIC01" }, { "x-agent-capability": await cap() });
    const query = await fulfillNext(() => ({ messages: [] }));
    assert.equal(query.channelId, "CPUBLIC01");
    assert.equal(query.channelName, undefined, "no name claimed — the plugin verifies the id surface-side");
    assert.equal((await asking).status, 200);
  });

  it("refuses a raw channel id the actor can't be confirmed to see (fail-closed)", async () => {
    const res = await post("/v1/surface-context", { channel: "C0RAWID99" }, { "x-agent-capability": await cap() });
    assert.equal(res.status, 403, "an unverifiable raw id fails closed rather than dumping unknown history");
    const pending = await (await signedGet(pendingPath())).json();
    assert.deepEqual((pending as any).requests, [], "nothing was parked");
  });

  it("relays a plugin-side failure as 502", async () => {
    const asking = post("/v1/surface-context", { channel: "eng" }, { "x-agent-capability": await cap() });
    await fulfillNext(() => ({ error: "I'm not a member of that channel" }));
    const res = await asking;
    assert.equal(res.status, 502);
    assert.match(((await res.json()) as any).message, /not a member/);
  });

  it("refuses a private channel the asking actor isn't a member of — never parks it", async () => {
    const res = await post("/v1/surface-context", { channel: "warroom" }, { "x-agent-capability": await cap() });
    assert.equal(res.status, 403, "a non-member can't read a private channel's history");
    assert.equal(((await res.json()) as any).error, "not_visible");
    const pending = await (await signedGet(pendingPath())).json();
    assert.deepEqual((pending as any).requests, [], "nothing was parked for the surface to read");
  });

  it("tells an actor not in the directory to link Slack, rather than implying exclusion", async () => {
    const res = await post(
      "/v1/surface-context",
      { channel: "warroom" },
      {
        "x-agent-capability": await cap({
          actorId: "U-ghost",
          scopeId: "personal:U-ghost",
          audienceScopeId: "personal:U-ghost",
          destination: undefined,
        }),
      },
    );
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as any).error, "identity_unverified");
  });

  it("reads a private channel in a DM or superset private room, and refuses it in a public or wider room", async () => {
    const denied = await post(
      "/v1/surface-context",
      { channel: "warroom" },
      { "x-agent-capability": await cap({ actorId: "U-member" }) },
    );
    assert.equal(denied.status, 403);
    assert.equal(((await denied.json()) as any).error, "not_visible");
    assert.deepEqual(((await (await signedGet(pendingPath())).json()) as any).requests, []);

    const dmCap = await cap({
      actorId: "U-member",
      scopeId: scopeId("personal", "U-member"),
      audienceScopeId: scopeId("personal", "U-member"),
      destination: undefined,
    });
    const asking = post("/v1/surface-context", { channel: "warroom" }, { "x-agent-capability": dmCap });
    const query = await fulfillNext(() => ({ messages: [{ ts: "1699.9", author: "Bob", text: "in the warroom" }] }));
    assert.equal(query.channelId, "C-SECRET");
    assert.equal(query.channelName, "warroom");
    const res = await asking;
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as any).messages[0].text, "in the warroom");

    const privCap = await cap({
      actorId: "U-member",
      scopeId: scopeId("channel", "C-PRIV-SUB"),
      audienceScopeId: scopeId("channel", "C-PRIV-SUB"),
      destination: { type: "slack", target: "C-PRIV-SUB:1.1", audienceScopeId: scopeId("channel", "C-PRIV-SUB") },
      members: [{ id: "U-member", type: "internal" }],
    });
    const privAsking = post("/v1/surface-context", { channel: "warroom" }, { "x-agent-capability": privCap });
    const privQuery = await fulfillNext(() => ({ messages: [] }));
    assert.equal(privQuery.channelId, "C-SECRET");
    assert.equal(privQuery.searchRoom?.kind, "private");
    assert.equal((await privAsking).status, 200);
  });

  it("refuses a raw private-channel id the asking actor or room can't see, and allows it in the actor's own DM", async () => {
    const res = await post("/v1/surface-context", { channel: "C-SECRET" }, { "x-agent-capability": await cap() });
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as any).error, "not_visible");

    const roomDenied = await post(
      "/v1/surface-context",
      { channel: "C-SECRET" },
      { "x-agent-capability": await cap({ actorId: "U-member" }) },
    );
    assert.equal(roomDenied.status, 403);
    assert.equal(((await roomDenied.json()) as any).error, "not_visible");

    const asking = post(
      "/v1/surface-context",
      { channel: "C-SECRET" },
      {
        "x-agent-capability": await cap({
          actorId: "U-member",
          scopeId: scopeId("personal", "U-member"),
          audienceScopeId: scopeId("personal", "U-member"),
          destination: undefined,
        }),
      },
    );
    const query = await fulfillNext(() => ({ messages: [] }));
    assert.equal(query.channelId, "C-SECRET");
    assert.equal((await asking).status, 200);
  });

  it("refuses an unknown channel and a token with no slack destination", async () => {
    const unknown = await post("/v1/surface-context", { channel: "nope" }, { "x-agent-capability": await cap() });
    assert.equal(unknown.status, 404);

    const noDest = await post(
      "/v1/surface-context",
      {},
      { "x-agent-capability": await cap({ destination: undefined }) },
    );
    assert.equal(noDest.status, 400);
    assert.equal(((await noDest.json()) as any).error, "no_conversation");
  });

  it("requires auth: no capability and no source signature → rejected", async () => {
    const res = await post("/v1/surface-context", { channel: "eng" });
    assert.notEqual(res.status, 200);
    const pending = await signedGet(pendingPath());
    assert.deepEqual(((await pending.json()) as any).requests, [], "nothing was parked");
  });

  it("hanging pending-poll returns the moment a request is parked, not after a poll tick", async () => {
    const t0 = Date.now();
    const hanging = signedGet(`/v1/surface-context/pending?source=slack&waitMs=10000&t=${pollSeq++}`);
    setTimeout(async () => {
      void post("/v1/surface-context", { count: 1 }, { "x-agent-capability": await cap() });
    }, 300);
    const { requests } = (await (await hanging).json()) as { requests: Array<{ id: string }> };
    const elapsed = Date.now() - t0;
    assert.equal(requests.length, 1, "the hanging poll surfaced the parked request");
    assert.ok(
      elapsed < 5000,
      `returned in ${elapsed}ms — should be shortly after the request landed, not at the wait cap`,
    );
    await signedPost(`/v1/surface-context/${requests[0]!.id}/result`, { messages: [] });
  });

  it("404s a result for an expired/unknown request id", async () => {
    const res = await signedPost("/v1/surface-context/nonexistent/result", { messages: [] });
    assert.equal(res.status, 404);
  });

  it("answers a file pull with metadata plus a download token pinned to exactly that blob", async () => {
    const asking = post(
      "/v1/surface-file",
      { channel: "#eng", ts: "1699.5", name: "wave.png" },
      {
        "x-agent-capability": await cap({
          botActor: true,
          internalAudience: true,
          personAuthority: true,
          members: [{ id: "U1", type: "internal" }],
        }),
      },
    );
    const query = await fulfillNext(() => ({
      attachments: [{ blobId: "blob-42", name: "wave.png", sizeBytes: 3, mimetype: "image/png", author: "Alice" }],
    }));
    assert.equal(query.channelId, "C-ENG");
    assert.deepEqual(query.file, { ts: "1699.5", name: "wave.png" });
    const res = await asking;
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.deepEqual(body.file, { name: "wave.png", sizeBytes: 3, mimetype: "image/png", author: "Alice" });
    assert.equal(body.download.path, "/v1/blobs/blob-42");
    assert.equal(body.download.header, "x-agent-capability");
    const token = await verifyCapabilityToken(body.download.token, SECRET);
    assert.ok(token, "the download token verifies against the core secret");
    assert.equal(token!.aud, "blob-transfer");
    assert.deepEqual(token!.blob, { dir: "read", id: "blob-42" }, "the token moves this one blob, read-only");
    assert.equal(token!.botActor, true);
    assert.equal(token!.personAuthority, true);
    assert.deepEqual(token!.members, [{ id: "U1", type: "internal" }]);
  });

  it("a current-conversation file pull rides the token's opaque target and passes threadTs through", async () => {
    const asking = post(
      "/v1/surface-file",
      { ts: "1700.2", threadTs: "1700.0001" },
      { "x-agent-capability": await cap() },
    );
    const query = await fulfillNext(() => ({ attachments: [{ blobId: "b2", name: "notes.txt", sizeBytes: 9 }] }));
    assert.equal(query.conversationTarget, "C9:1700.0001");
    assert.deepEqual(query.file, { ts: "1700.2", threadTs: "1700.0001" });
    assert.equal((await asking).status, 200);
  });

  it("gates a file pull on the ASKER's visibility — a private channel's file is refused to a non-member, served to a member", async () => {
    const refused = await post(
      "/v1/surface-file",
      { channel: "warroom", ts: "1.0" },
      { "x-agent-capability": await cap() },
    );
    assert.equal(refused.status, 403);
    assert.equal(((await refused.json()) as any).error, "not_visible");
    assert.deepEqual(((await (await signedGet(pendingPath())).json()) as any).requests, [], "nothing was parked");

    const roomRefused = await post(
      "/v1/surface-file",
      { channel: "warroom", ts: "1.0" },
      { "x-agent-capability": await cap({ actorId: "U-member" }) },
    );
    assert.equal(roomRefused.status, 403);
    assert.equal(((await roomRefused.json()) as any).error, "not_visible");

    const asking = post(
      "/v1/surface-file",
      { channel: "warroom", ts: "1.0" },
      {
        "x-agent-capability": await cap({
          actorId: "U-member",
          scopeId: scopeId("personal", "U-member"),
          audienceScopeId: scopeId("personal", "U-member"),
          destination: undefined,
        }),
      },
    );
    const query = await fulfillNext(() => ({ attachments: [{ blobId: "b3", name: "secret.pdf", sizeBytes: 1 }] }));
    assert.equal(query.channelId, "C-SECRET");
    assert.equal((await asking).status, 200);
  });

  it("rejects a file pull without ts, and relays a plugin-side failure as 502", async () => {
    const noTs = await post("/v1/surface-file", { channel: "#eng" }, { "x-agent-capability": await cap() });
    assert.equal(noTs.status, 400);

    const asking = post("/v1/surface-file", { channel: "#eng", ts: "9.9" }, { "x-agent-capability": await cap() });
    await fulfillNext(() => ({ error: "that message has no files attached" }));
    const res = await asking;
    assert.equal(res.status, 502);
    assert.match(((await res.json()) as any).message, /no files/);
  });

  it("a done answer that carries no file is a surface error, not a success", async () => {
    const asking = post("/v1/surface-file", { channel: "#eng", ts: "9.9" }, { "x-agent-capability": await cap() });
    await fulfillNext(() => ({ messages: [] }));
    assert.equal((await asking).status, 502);
  });

  it("keeps the viewer's search token out of the durable row but hands it to the fulfiller, and drops it on fulfill", async () => {
    const r = await built.app.createContextRequest("slack", {
      conversationTarget: "C9:1.1",
      count: 10,
      viewer: "U1",
      searchAll: "hubble",
      viewerToken: "xoxp-secret",
    });
    const stored = await built.app.getContextRequest(r.id);
    assert.equal((stored as any)?.query?.viewerToken, undefined, "the stored row never carries the token");
    const pending = await built.app.pendingContextRequests("slack");
    const mine = pending.find((p) => p.id === r.id);
    assert.equal((mine?.query as any)?.viewerToken, "xoxp-secret", "the fulfiller-facing view re-attaches it");
    await built.app.fulfillContextRequest(r.id, { result: { messages: [] } });
    const done = await built.app.getContextRequest(r.id);
    assert.equal((done as any)?.query?.viewerToken, undefined, "a fulfilled row still carries no token");
    await built.app.deleteContextRequest(r.id);
  });

  it("refuses external channels, external accounts, and non-internal cross-channel or cross-scope pulls", async () => {
    const extDest = { type: "slack", target: "D1", account: { id: "partner" } };
    const otherDest = { type: "partner-chat", target: "R1", account: { id: "partner" } };
    const ext = { internalAudience: undefined };
    const extM = { actorId: "U-member", internalAudience: undefined };
    const otherScope = { ...ext, destination: { type: "slack", target: "C-ENG:1", audienceScopeId: "channel:C-ENG" } };
    const noScope = { ...ext, destination: { type: "slack", target: "C9:1" } };
    const aud = "internal_audience_required";
    for (const [p, b, overrides, status, err] of [
      ["/v1/surface-context", { channel: "#partner-pub" }, { actorId: "U1" }, 403, "external_channel"],
      ["/v1/surface-context", { channel: "C0EXTPUB1" }, { actorId: "U1" }, 403, "external_channel"],
      ["/v1/surface-file", { channel: "C0EXTPUB1", ts: "1.0" }, { actorId: "U1" }, 403, "external_channel"],
      ["/v1/surface-context", { channel: "C0EXTPRV1" }, { actorId: "U1" }, 403, "not_visible"],
      ["/v1/surface-context", { channel: "C0EXTPRV1" }, { actorId: "U-member" }, 403, "external_channel"],
      ["/v1/surface-context", {}, { destination: extDest }, 403, "external_account"],
      ["/v1/surface-file", { ts: "1.0" }, { destination: extDest }, 403, "external_account"],
      ["/v1/surface-context", {}, { destination: otherDest }, 400, "no_conversation"],
      ["/v1/surface-context", { channel: "#eng" }, ext, 403, aud],
      ["/v1/surface-context", { channel: "C-SECRET" }, extM, 403, aud],
      ["/v1/surface-context", { channel: "#missing" }, { internalAudience: false }, 403, aud],
      ["/v1/surface-file", { channel: "C-SECRET", ts: "1.0" }, extM, 403, aud],
      ["/v1/surface-context", {}, otherScope, 403, aud],
      ["/v1/surface-file", { ts: "1.0" }, noScope, 403, aud],
      ["/v1/surface-context", { channel: "#eng" }, { audienceScopeId: undefined }, 403, aud],
    ] as const) {
      const res = await post(p, b, { "x-agent-capability": await cap(overrides) });
      assert.deepEqual([res.status, ((await res.json()) as any).error], [status, err]);
    }
    assert.deepEqual(((await (await signedGet(pendingPath())).json()) as any).requests, []);
    const own = post("/v1/surface-context", {}, { "x-agent-capability": await cap(ext) });
    assert.equal((await fulfillNext(() => ({ messages: [] }))).conversationTarget, "C9:1700.0001");
    assert.equal((await own).status, 200);
    const stale = await cap();
    const members = ["U1", "U-member", "U-guest"];
    await built.app.upsertDirectory(
      members.map((id) => ({ principalId: id, displayName: id, type: id === "U-guest" ? "guest" : "internal" })),
    );
    await built.app.upsertChannels(
      [{ channelId: "C9", name: "current" }],
      members.map((principalId) => ({ channelId: "C9", principalId })),
      Date.now(),
      ["C9"],
      [],
      true,
    );
    for (const [p, b] of [
      ["/v1/surface-context", { channel: "#eng" }],
      ["/v1/surface-file", { channel: "#eng", ts: "1.0" }],
    ] as const) {
      const denied = await post(p, b, { "x-agent-capability": stale });
      assert.deepEqual([denied.status, ((await denied.json()) as any).error], [403, aud]);
    }
    const ownAfter = post("/v1/surface-context", {}, { "x-agent-capability": stale });
    assert.equal((await fulfillNext(() => ({ messages: [] }))).conversationTarget, "C9:1700.0001");
    assert.equal((await ownAfter).status, 200);
  });

  it("treats a project linked to a public Slack channel as public for reads without weakening membershipControlsScope", async () => {
    await built.app.upsertChannels(
      [{ channelId: "C-ENG", name: "eng" }],
      [{ channelId: "C-ENG", principalId: "U-member" }],
      Date.now(),
      ["C-ENG"],
      [],
      true,
    );
    const pubProj = await built.projects.create({ name: "PubLinked", ownerId: "U-member" });
    await built.projects.setSlackChannel(pubProj.id, "U-member", { channelId: "C-ENG", channelName: "eng" });
    const privProj = await built.projects.create({ name: "PrivLinked", ownerId: "U-member" });
    await built.projects.setSlackChannel(privProj.id, "U-member", { channelId: "C-SECRET", channelName: "warroom" });
    const pubRef = projectGroupRef(pubProj.id);
    const privRef = projectGroupRef(privProj.id);
    const pubScope = projectScopeId(pubProj.id);
    const privScope = projectScopeId(privProj.id);
    assert.equal(await built.app.membershipControlsScope(pubScope), true);
    assert.equal(await built.app.membershipControlsScope(privScope), true);
    const blocked = await post(
      "/v1/surface-context",
      { channel: "warroom" },
      {
        "x-agent-capability": await cap({
          ...liveRunBinding("U-member"),
          actorId: "U-member",
          scopeId: pubScope,
          audienceScopeId: pubScope,
          scopeVersion: await built.projects.version(pubRef),
          members: [{ id: "U-member", type: "internal" }],
          destination: { type: "slack", target: "C-ENG:1.0", audienceScopeId: pubScope },
        }),
      },
    );
    assert.deepEqual([blocked.status, ((await blocked.json()) as any).error], [403, "not_visible"]);
    const allowed = post(
      "/v1/surface-context",
      { channel: "warroom" },
      {
        "x-agent-capability": await cap({
          ...liveRunBinding("U-member"),
          actorId: "U-member",
          scopeId: privScope,
          audienceScopeId: privScope,
          scopeVersion: await built.projects.version(privRef),
          members: [{ id: "U-member", type: "internal" }],
          destination: { type: "slack", target: "C-SECRET:1.0", audienceScopeId: privScope },
        }),
      },
    );
    const query = await fulfillNext(() => ({ messages: [{ ts: "1.0", text: "ok" }] }));
    assert.equal(query.channelId, "C-SECRET");
    assert.equal(query.searchRoom?.kind, "private");
    assert.equal(query.searchRoom?.callerChannelId, "C-SECRET");
    assert.equal((await allowed).status, 200);

    const webPriv = post(
      "/v1/surface-context",
      { channel: "warroom" },
      {
        "x-agent-capability": await cap({
          ...liveRunBinding("U-member"),
          actorId: "U-member",
          scopeId: privScope,
          audienceScopeId: privScope,
          scopeVersion: await built.projects.version(privRef),
          members: [{ id: "U-member", type: "internal" }],
          destination: { type: "web", target: "web:t1", audienceScopeId: privScope },
        }),
      },
    );
    const webQuery = await fulfillNext(() => ({ messages: [] }));
    assert.equal(webQuery.searchRoom?.callerChannelId, "C-SECRET");
    assert.equal((await webPriv).status, 200);

    const emptyGroupClaims = (await verifyCapabilityToken(
      await cap({
        ...liveRunBinding("U-member"),
        actorId: "U-member",
        scopeId: scopeId("group", "G-EMPTY"),
        audienceScopeId: scopeId("group", "G-EMPTY"),
        members: [{ id: "U-member", type: "internal" }],
        destination: { type: "group", target: "G-EMPTY:1.0", audienceScopeId: scopeId("group", "G-EMPTY") },
      }),
      SECRET,
    ))!;
    assert.equal((await built.app.roomAudience(emptyGroupClaims)).publicRoom, true);

    await built.app.ingestSurfaceEvents([
      { container: "C-SECRET", ts: "2.0", text: "warroom-only-mirror-token", kind: "channel" },
    ]);
    const pubToken = await cap({
      ...liveRunBinding("U-member"),
      actorId: "U-member",
      scopeId: pubScope,
      audienceScopeId: pubScope,
      scopeVersion: await built.projects.version(pubRef),
      members: [{ id: "U-member", type: "internal" }],
      destination: { type: "slack", target: "C-ENG:1.0", audienceScopeId: pubScope },
    });
    const pubClaims = (await verifyCapabilityToken(pubToken, SECRET))!;
    assert.equal((await built.app.roomAudience(pubClaims)).publicRoom, true);
    const pubHits = await built.app.search({
      query: "warroom-only-mirror-token",
      principals: [{ id: "U-member", type: "internal" }],
      capability: pubClaims,
    });
    assert.equal(pubHits.hits.length, 0);
  });

  it("re-checks live room audience before minting and redeeming cross-room surface blob grants", async () => {
    const { Readable } = await import("node:stream");
    const stage = async (text: string) => (await built.blobTransfer.put(Readable.from([Buffer.from(text)]))).blobId;
    const [bCross, bWait, bSame] = await Promise.all([stage("cross"), stage("wait"), stage("same")]);
    const room = scopeId("channel", "C-BLOB");
    const setMembers = async (ids: string[]) => {
      await built.app.upsertDirectory(
        ids.map((id) => ({ principalId: id, displayName: id, type: id === "U-guest" ? "guest" : "internal" })),
      );
      await built.app.upsertChannels(
        [{ channelId: "C-BLOB", name: "blob-room", isPrivate: true }],
        ids.map((principalId) => ({ channelId: "C-BLOB", principalId })),
        Date.now(),
        ["C-BLOB"],
        [],
        true,
      );
    };
    const blobCap = () =>
      cap({
        scopeId: room,
        audienceScopeId: room,
        members: [
          { id: "U1", type: "internal" },
          { id: "U-member", type: "internal" },
        ],
        destination: { type: "slack", target: "C-BLOB:1.0", audienceScopeId: room },
      });
    const fetchDl = (dl: { path: string; header: string; token: string }) =>
      fetch(`${base}${dl.path}`, { headers: { [dl.header]: dl.token } });
    await setMembers(["U1", "U-member"]);
    const crossAsk = post(
      "/v1/surface-file",
      { channel: "#eng", ts: "1.0" },
      { "x-agent-capability": await blobCap() },
    );
    await fulfillNext(() => ({ attachments: [{ blobId: bCross, name: "x.txt", sizeBytes: 5 }] }));
    const { download } = (await (await crossAsk).json()) as {
      download: { path: string; header: string; token: string };
    };
    assert.equal((await fetchDl(download)).status, 200);
    await setMembers(["U1", "U-member", "U-guest"]);
    const denied = await fetchDl(download);
    assert.deepEqual([denied.status, ((await denied.json()) as any).error], [403, "internal_audience_required"]);
    const sameAsk = post("/v1/surface-file", { ts: "1.0" }, { "x-agent-capability": await blobCap() });
    await fulfillNext(() => ({ attachments: [{ blobId: bSame, name: "s.txt", sizeBytes: 4 }] }));
    const sameRes = await sameAsk;
    assert.equal(sameRes.status, 200);
    assert.equal((await fetchDl(((await sameRes.json()) as any).download)).status, 200);
    await setMembers(["U1", "U-member"]);
    const raceAsk = post("/v1/surface-file", { channel: "#eng", ts: "2.0" }, { "x-agent-capability": await blobCap() });
    for (let i = 0; i < 40; i++) {
      const reqs = ((await (await signedGet(pendingPath())).json()) as { requests: Array<{ id: string }> }).requests;
      if (!reqs.length) {
        await new Promise((r) => setTimeout(r, 25));
        continue;
      }
      await setMembers(["U1", "U-member", "U-guest"]);
      await signedPost(`/v1/surface-context/${reqs[0]!.id}/result`, {
        attachments: [{ blobId: bWait, name: "w.txt", sizeBytes: 4 }],
      });
      break;
    }
    const raceRes = await raceAsk;
    assert.deepEqual([raceRes.status, ((await raceRes.json()) as any).error], [403, "internal_audience_required"]);
    const bPriv = await stage("priv");
    await setMembers(["U1", "U-member"]);
    await built.app.upsertChannels(
      [{ channelId: "C-PRIV-DL", name: "priv-dl", isPrivate: true }],
      [
        { channelId: "C-PRIV-DL", principalId: "U1" },
        { channelId: "C-PRIV-DL", principalId: "U-member" },
      ],
      Date.now(),
      ["C-PRIV-DL"],
      [],
      true,
    );
    const privAsk = post(
      "/v1/surface-file",
      { channel: "#priv-dl", ts: "3.0" },
      { "x-agent-capability": await blobCap() },
    );
    await fulfillNext(() => ({ attachments: [{ blobId: bPriv, name: "p.txt", sizeBytes: 4 }] }));
    const privDl = ((await (await privAsk).json()) as any).download;
    assert.equal((await fetchDl(privDl)).status, 200);
    await setMembers(["U1", "U-member", "U-outsider"]);
    const privDenied = await fetchDl(privDl);
    assert.deepEqual([privDenied.status, ((await privDenied.json()) as any).error], [403, "not_visible"]);
    await setMembers(["U1", "U-member"]);
    const errRace = post("/v1/surface-file", { channel: "#eng", ts: "4.0" }, { "x-agent-capability": await blobCap() });
    for (let i = 0; i < 40; i++) {
      const reqs = ((await (await signedGet(pendingPath())).json()) as { requests: Array<{ id: string }> }).requests;
      if (!reqs.length) {
        await new Promise((r) => setTimeout(r, 25));
        continue;
      }
      await setMembers(["U1", "U-member", "U-guest"]);
      await signedPost(`/v1/surface-context/${reqs[0]!.id}/result`, { error: "pick one: secret-plan.pdf" });
      break;
    }
    const errRaceRes = await errRace;
    assert.deepEqual(
      [errRaceRes.status, ((await errRaceRes.json()) as any).error],
      [403, "internal_audience_required"],
    );
    await setMembers(["U1", "U-member"]);
    const removedAsk = post("/v1/surface-context", { count: 2 }, { "x-agent-capability": await blobCap() });
    for (let i = 0; i < 40; i++) {
      const reqs = ((await (await signedGet(pendingPath())).json()) as { requests: Array<{ id: string }> }).requests;
      if (!reqs.length) {
        await new Promise((r) => setTimeout(r, 25));
        continue;
      }
      await setMembers(["U-member"]);
      await signedPost(`/v1/surface-context/${reqs[0]!.id}/result`, { messages: [{ ts: "1.0", text: "hi" }] });
      break;
    }
    const removedRes = await removedAsk;
    assert.deepEqual([removedRes.status, ((await removedRes.json()) as any).error], [403, "forbidden"]);
  });
});
