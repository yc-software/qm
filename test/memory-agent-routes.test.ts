import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Core } from "../src/wiring.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { createServer } from "../src/api/server.ts";
import { scopeId, type ScopeId, personalScope } from "../src/types.ts";
import { mintCapabilityToken, CAPABILITY_TTL_MS, CREDENTIAL_BROKER_AUD } from "../src/auth/capability-token.ts";
import { testConfig } from "./support/test-config.ts";
import type { MemoryService } from "../src/memory/memory-service.ts";
import { createRoutedMemoryService } from "../src/memory/provider-router.ts";
import { McpCallError } from "../src/mcp/mcp-client.ts";
import { TimeoutError } from "../src/util/async.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { liveRunClaims, liveRunStore } from "./support/live-run.ts";

const SECRET = "memory-route-test-secret".repeat(3);

describe("agent memory self-API (/v1/memory/self|search|facts)", () => {
  let server: Server;
  let base: string;
  let built: Core;

  const capFor = async (actorId: string, memory?: { write?: ScopeId; orgWrite?: ScopeId; read: ScopeId[] }, run = {}) =>
    await mintCapabilityToken(
      {
        actorId,
        scopeId: scopeId("personal", actorId),
        exp: Date.now() + CAPABILITY_TTL_MS,
        ...(memory ? { memory } : {}),
        ...run,
      },
      SECRET,
    );

  before(async () => {
    built = buildApp(
      testConfig({
        dataDir: mkdtempSync(join(tmpdir(), "memory-routes-")),
        signingSecret: SECRET,
      }),
    );
    server = createServer(built.app, {
      ...testCore(built),
      replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
      signingSecret: SECRET,
      runs: liveRunStore(built.runs),
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const send = (method: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => send("POST", path, body, headers);
  const get = (path: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { headers });

  const U1 = scopeId("personal", "U1");
  const ORG = scopeId("org", "default-org");

  it("reads and searches another authorized notebook but never writes it", async () => {
    await built.memory.capture(ORG, ["other scope fact"], Date.parse("2026-10-01T12:00:00Z"));
    const headers = { "x-agent-capability": await capFor("U1", { read: [U1, ORG] }) };
    const read = await get(`/v1/memory/self?scope=${ORG}`, headers);
    assert.equal(read.status, 200);
    assert.deepEqual(
      ((await read.json()) as { facts: Array<{ text: string }> }).facts.map((fact) => fact.text),
      ["other scope fact"],
    );
    const search = await post("/v1/memory/search", { query: "other scope", scope: ORG }, headers);
    assert.match(JSON.stringify(await search.json()), /other scope fact/);
    assert.equal((await get("/v1/memory/self?scope=personal:U2", headers)).status, 403);
    assert.equal((await post("/v1/memory/search", { query: "x", scope: personalScope("U2") }, headers)).status, 403);
    assert.equal((await post("/v1/memory/search", { query: "x", scope: [ORG] }, headers)).status, 400);
    assert.equal((await post("/v1/memory/facts", { facts: ["stolen"], scope: "org" }, headers)).status, 403);
    assert.doesNotMatch(await built.memory.read(ORG), /stolen/);
  });

  it("appends facts to the token's writable scope and reads them back", async () => {
    const cap = await capFor("U1", { write: U1, read: [U1] });
    const res = await post(
      "/v1/memory/facts",
      { facts: ["Hsiao is building speaker attribution."] },
      { "x-agent-capability": cap },
    );
    assert.equal(res.status, 200);
    const out = (await res.json()) as any;
    assert.equal(out.added, 1);
    assert.equal(out.scopeId, U1);

    const self = (await (await get("/v1/memory/self", { "x-agent-capability": cap })).json()) as any;
    assert.equal(self.scopeId, U1);
    assert.match(self.facts[0].text, /speaker attribution/);
  });

  it("derives capture provenance from the capability rather than request metadata", async () => {
    const source = scopeId("personal", "provenance-user");
    const cap = await mintCapabilityToken(
      {
        actorId: "provenance-user",
        scopeId: source,
        sessionId: "trusted-session",
        exp: Date.now() + CAPABILITY_TTL_MS,
        memory: { write: source, orgWrite: ORG, read: [source, ORG] },
      },
      SECRET,
    );
    const capture = built.memory.capture;
    let context: Parameters<typeof capture>[4];
    built.memory.capture = async (scope, facts, at, author, metadata) => {
      context = metadata;
      return capture(scope, facts, at, author, metadata);
    };
    try {
      const res = await post(
        "/v1/memory/facts",
        {
          facts: ["synthetic provenance"],
          scope: "org",
          conversationScopeId: "group:forged",
          sessionId: "forged",
          sensitivities: ["ordinary"],
        },
        { "x-agent-capability": cap },
      );
      assert.equal(res.status, 200);
      assert.equal(context?.conversationScopeId, source);
      assert.equal(context?.sessionId, "trusted-session");
      assert.equal(context?.sensitivities, undefined);
    } finally {
      built.memory.capture = capture;
    }
  });

  it("dedupes repeated facts server-side", async () => {
    const cap = await capFor("U1", { write: U1, read: [U1] });
    const res = await post(
      "/v1/memory/facts",
      { facts: ["Hsiao is building speaker attribution."] },
      { "x-agent-capability": cap },
    );
    assert.equal(((await res.json()) as any).added, 0);
  });

  it("searches across every readable scope, labeling hits by scope", async () => {
    await built.memory.capture(ORG, ["The org all-hands is on Fridays."], Date.now());
    const cap = await capFor("U1", { write: U1, read: [U1, ORG] });
    const res = await post("/v1/memory/search", { query: "all-hands" }, { "x-agent-capability": cap });
    assert.equal(res.status, 200);
    const { results } = (await res.json()) as any;
    assert.equal(results.length, 1);
    assert.equal(results[0].scopeId, ORG);
    assert.match(results[0].fact, /Fridays/);
  });

  it("cannot search a scope the token does not carry", async () => {
    await built.memory.capture(scopeId("personal", "U2"), ["U2's private fact about kumquats."], Date.now());
    const cap = await capFor("U1", { write: U1, read: [U1, ORG] });
    const res = await post("/v1/memory/search", { query: "kumquats" }, { "x-agent-capability": cap });
    const { results } = (await res.json()) as any;
    assert.equal(results.length, 0, "a scope outside the token's read claim must be invisible");
  });

  it("ignores forged scope hints in the body — the token decides", async () => {
    const cap = await capFor("U1", { write: U1, read: [U1] });
    const res = await post(
      "/v1/memory/facts",
      { facts: ["forged-scope fact"], scopeId: scopeId("personal", "U2"), principalId: "U2" },
      { "x-agent-capability": cap },
    );
    assert.equal(((await res.json()) as any).scopeId, U1);
    assert.equal(await built.memory.read(scopeId("personal", "U2")).then((c) => c.includes("forged-scope")), false);
  });

  it("edits and deletes facts by id; an unknown id changes nothing", async () => {
    const cap = await capFor("U1", { write: U1, read: [U1] });
    const headers = { "x-agent-capability": cap };
    const self = async () => ((await (await get("/v1/memory/self", headers)).json()) as any).facts as any[];
    await post("/v1/memory/facts", { facts: ["Edit target fact."] }, headers);
    const fact = (await self()).find((f) => f.text.includes("Edit target"));
    const bad = await send(
      "PATCH",
      "/v1/memory/facts",
      {
        facts: [
          { id: fact.id, text: "curated." },
          { id: "404", text: "x" },
        ],
      },
      headers,
    );
    assert.equal(bad.status, 404);
    assert.match(((await bad.json()) as any).message, /#404/);
    const text = async () => (await self()).find((f) => f.id === fact.id)?.text;
    assert.match((await text())!, /Edit target/);

    assert.equal(
      (await send("PATCH", "/v1/memory/facts", { facts: [{ id: fact.id, text: "curated." }] }, headers)).status,
      200,
    );
    assert.match((await text())!, /curated\./);
    assert.equal((await send("DELETE", "/v1/memory/facts", { ids: [fact.id] }, headers)).status, 200);
    assert.equal(await text(), undefined);
  });

  it('scope:"org" writes the org notebook when the token carries orgWrite (admin turn)', async () => {
    const admin = { write: scopeId("personal", "A1"), orgWrite: ORG, read: [ORG] };
    const cap = await capFor("A1", admin, liveRunClaims("A1"));
    const res = await post(
      "/v1/memory/facts",
      { facts: ["Quarterly planning moved to Mondays."], scope: "org" },
      { "x-agent-capability": cap },
    );
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as any).scopeId, ORG);
    assert.match(await built.memory.read(ORG), /Quarterly planning/);
    assert.doesNotMatch(await built.memory.read(scopeId("personal", "A1")), /Quarterly planning/);

    const self = (await (await get("/v1/memory/self?scope=org", { "x-agent-capability": cap })).json()) as any;
    assert.equal(self.scopeId, ORG);
    const planning = self.facts.find((f: any) => /Quarterly planning/.test(f.text));
    const edited = await send(
      "PATCH",
      "/v1/memory/facts",
      { facts: [{ id: planning.id, text: "org notebook curated." }], scope: "org" },
      { "x-agent-capability": cap },
    );
    assert.equal(edited.status, 200);
    const ended = { "x-agent-capability": await capFor("A1", admin, { ...liveRunClaims("A1"), runId: "ended-run" }) };
    assert.equal((await send("DELETE", "/v1/memory/facts", { ids: [planning.id], scope: "org" }, ended)).status, 200);
    assert.doesNotMatch(await built.memory.read(ORG), /org notebook curated/);
  });

  it('without scope:"org", an admin token still writes the turn\'s own notebook', async () => {
    const A1 = scopeId("personal", "A1");
    const cap = await capFor("A1", { write: A1, orgWrite: ORG, read: [A1] });
    const res = await post("/v1/memory/facts", { facts: ["A1 prefers terse updates."] }, { "x-agent-capability": cap });
    assert.equal(((await res.json()) as any).scopeId, A1);
    assert.doesNotMatch(await built.memory.read(ORG), /terse updates/);
  });

  it('403s scope:"org" when the token carries no orgWrite (non-admin)', async () => {
    const cap = await capFor("U1", { write: U1, read: [U1] });
    const res = await post(
      "/v1/memory/facts",
      { facts: ["forged org fact"], scope: "org" },
      { "x-agent-capability": cap },
    );
    assert.equal(res.status, 403);
    assert.match(((await res.json()) as any).message, /org admin/);
    assert.equal((await get("/v1/memory/self?scope=org", { "x-agent-capability": cap })).status, 403);
    assert.equal(
      (await send("DELETE", "/v1/memory/facts", { ids: ["1"], scope: "org" }, { "x-agent-capability": cap })).status,
      403,
    );
    assert.doesNotMatch(await built.memory.read(ORG), /forged org fact/);
  });

  it("400s an unknown scope selector", async () => {
    const cap = await capFor("U1", { write: U1, orgWrite: ORG, read: [U1] });
    assert.equal(
      (await post("/v1/memory/facts", { facts: ["x"], scope: personalScope("U2") }, { "x-agent-capability": cap }))
        .status,
      400,
    );
    assert.equal((await get("/v1/memory/self?scope=team", { "x-agent-capability": cap })).status, 403);
  });

  it("scope:persona:<id> writes for write/owner holders and 403s readers", async () => {
    const pid = ((await built.app.personas!.create("U1", { name: "Ada" })) as { value: { id: string } }).value.id;
    const access = [
      { scopeId: personalScope("U1"), role: "owner" },
      { scopeId: personalScope("U2"), role: "write" },
      { scopeId: personalScope("U3"), role: "read" },
    ];
    await built.app.personas!.setAccess("U1", pid, access);
    const hdr = async (who: string) => ({
      "x-agent-capability": await capFor(
        who,
        { write: scopeId("personal", who), read: [] },
        { ...liveRunClaims(who), internalAudience: true, personAuthority: true },
      ),
    });
    const body = { facts: ["persona note"], scope: `persona:${pid}` };
    assert.equal((await post("/v1/memory/facts", body, await hdr("U2"))).status, 200);
    assert.match(await built.memory.read(`persona:${pid}`), /persona note/);
    assert.equal((await post("/v1/memory/facts", body, await hdr("U3"))).status, 403);
  });

  it("403s search when the token carries no read scopes (recall off)", async () => {
    const cap = await capFor("U1", { write: U1, read: [] });
    assert.equal((await post("/v1/memory/search", { query: "anything" }, { "x-agent-capability": cap })).status, 403);
  });

  it("403s writes when the token carries no write scope (capture off)", async () => {
    const cap = await capFor("U1", { read: [U1] });
    assert.equal((await post("/v1/memory/facts", { facts: ["x"] }, { "x-agent-capability": cap })).status, 403);
    assert.equal((await get("/v1/memory/self", { "x-agent-capability": cap })).status, 200);
    assert.equal((await send("DELETE", "/v1/memory/facts", { ids: ["1"] }, { "x-agent-capability": cap })).status, 403);
  });

  it("rejects a memoryless or wrong-audience token", async () => {
    const noClaim = await capFor("U1");
    assert.equal((await post("/v1/memory/search", { query: "x" }, { "x-agent-capability": noClaim })).status, 403);
    const wrongAud = await mintCapabilityToken(
      {
        actorId: "U1",
        scopeId: U1,
        aud: CREDENTIAL_BROKER_AUD,
        exp: Date.now() + CAPABILITY_TTL_MS,
        memory: { write: U1, read: [U1] },
      },
      SECRET,
    );
    assert.equal((await post("/v1/memory/search", { query: "x" }, { "x-agent-capability": wrongAud })).status, 403);
  });

  it("the Auto-pilot broker's policy scopes grant no access to memory routes", async () => {
    const token = await mintCapabilityToken(
      {
        actorId: "U1",
        scopeId: U1,
        autoPilot: true,
        aud: CREDENTIAL_BROKER_AUD,
        exp: Date.now() + CAPABILITY_TTL_MS,
        memory: { read: [U1, ORG] },
      },
      SECRET,
    );
    const headers = { "x-agent-capability": token };
    for (const [method, path] of [
      ["GET", "self"],
      ["GET", `self?scope=${ORG}`],
      ["POST", "search"],
      ["POST", "facts"],
      ["PATCH", "facts"],
      ["DELETE", "facts"],
      ["GET", "brain"],
      ["PUT", "brain"],
      ["DELETE", "brain"],
    ] as const) {
      const url = `/v1/memory/${path}`;
      const response = await send(method, url, method === "GET" ? undefined : { query: "example" }, headers);
      assert.equal(response.status, 403, `${method} ${path}`);
      assert.match(await response.text(), /audience/);
    }
  });

  it("rejects an unauthenticated call outright", async () => {
    const res = await post("/v1/memory/facts", { facts: ["x"] });
    assert.notEqual(res.status, 200);
  });

  it("400s malformed input", async () => {
    const cap = await capFor("U1", { write: U1, read: [U1] });
    assert.equal((await post("/v1/memory/search", { query: "   " }, { "x-agent-capability": cap })).status, 400);
    assert.equal((await post("/v1/memory/facts", { facts: [] }, { "x-agent-capability": cap })).status, 400);
    assert.equal(
      (
        await post(
          "/v1/memory/facts",
          { facts: Array.from({ length: 21 }, (_, i) => `f${i}`) },
          { "x-agent-capability": cap },
        )
      ).status,
      400,
    );
    assert.equal((await send("PATCH", "/v1/memory/facts", { facts: 42 }, { "x-agent-capability": cap })).status, 400);
    assert.equal(
      (await post("/v1/memory/facts", { channel: "eng", facts: ["x"] }, { "x-agent-capability": cap })).status,
      400,
    );
    assert.equal(
      (await post("/v1/memory/facts", { participants: ["U2"], facts: ["x"] }, { "x-agent-capability": cap })).status,
      400,
    );
    assert.equal(
      (await post("/v1/memory/facts", { recipient: "U2", facts: ["x"] }, { "x-agent-capability": cap })).status,
      400,
    );
  });

  it("binds durable exact-turn roomSources to POST and PATCH /v1/memory/facts without cross-turn bleed or read expansion", async () => {
    const UP = scopeId("personal", "U-prov");
    const ENG = scopeId("channel", "C-ENG");
    const OPS = scopeId("group", "G-OPS");
    await built.memory.capture(UP, ["Baseline personal note"], Date.parse("2026-10-01T12:00:00Z"));
    const baselineId = (await built.memory.facts!(UP))[0]!.id;
    const session = await built.sessions.getOrCreateByThread("web:U-prov:turn-bound", "dm", UP);
    const [turn1, turn2] = [randomUUID(), randomUUID()];
    await built.sessions.appendMany({ sessionId: session.id, turnId: turn1 }, [
      { kind: "UserMessage", text: "What did eng say?", body: { roomSources: [ENG] } },
      { kind: "ToolResult", tool: "memory", callId: "c1", text: "ops note", body: { roomSources: [OPS] } },
    ]);
    await built.sessions.append({ sessionId: session.id, turnId: turn2 }, { kind: "UserMessage", text: "Save coffee" });
    const hdr = async (runId: string) => ({
      "x-agent-capability": await capFor("U-prov", { write: UP, read: [UP] }, { sessionId: session.id, runId }),
    });
    const h1 = await hdr(turn1);
    assert.equal(
      (
        await post(
          "/v1/memory/facts",
          { facts: ["Launch moved to Friday"], sources: ["channel:ignored"], roomSources: [] },
          h1,
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await send(
          "PATCH",
          "/v1/memory/facts",
          { facts: [{ id: baselineId, text: "Baseline updated" }], sources: [] },
          h1,
        )
      ).status,
      200,
    );
    const afterTurn1 = await built.memory.facts!(UP);
    assert.deepEqual(
      new Set(afterTurn1.find((f) => f.text === "Launch moved to Friday")?.sources),
      new Set([UP, ENG, OPS]),
    );
    assert.deepEqual(new Set(afterTurn1.find((f) => f.id === baselineId)?.sources), new Set([UP, ENG, OPS]));
    assert.equal((await get(`/v1/memory/self?scope=${ENG}`, h1)).status, 403);
    assert.equal((await post("/v1/memory/search", { query: "launch", scope: ENG }, h1)).status, 403);

    const h2 = await hdr(turn2);
    assert.equal(
      (await post("/v1/memory/facts", { facts: ["Prefers pour-over coffee"], sources: [ENG] }, h2)).status,
      200,
    );
    const coffee = (await built.memory.facts!(UP)).find((f) => f.text === "Prefers pour-over coffee")!;
    assert.deepEqual(coffee.sources, [UP]);
    assert.equal(
      (
        await send(
          "PATCH",
          "/v1/memory/facts",
          { facts: [{ id: coffee.id, text: "Prefers black pour-over" }], sources: [ENG] },
          h2,
        )
      ).status,
      200,
    );
    assert.deepEqual((await built.memory.facts!(UP)).find((f) => f.id === coffee.id)?.sources, [UP]);
  });

  it("signed Open DM reads return only facts from native sources", async (t) => {
    const actor = "U-native";
    const home = personalScope(actor);
    t.mock.method(built.identity, "classify", () => ({ id: actor, type: "internal", teamIds: ["design"] }));
    await built.directory.replaceGroups([{ groupId: "G-native", principalId: actor }]);
    await built.config.setSharingPosture(ORG, "open");
    t.after(() => built.config.clearSharingPosture(ORG));
    const scopes = [home, ORG, "team:design"];
    for (const scope of scopes) await built.memory.capture(scope, [`sample native ${scope}`], Date.now());
    await built.memory.capture(home, ["sample restricted"], Date.now(), undefined, {
      mode: "explicit",
      sources: ["group:G-native"],
    });
    const headers = {
      "x-agent-capability": await capFor(actor, { write: home, read: scopes }, { personAuthority: true }),
    };
    for (const scope of scopes) {
      const res = await get(`/v1/memory/self?scope=${scope}`, headers);
      assert.equal(res.status, 200);
      const { facts } = (await res.json()) as { facts: { text: string }[] };
      assert.deepEqual(
        facts.map((f) => f.text).filter((text) => text.startsWith("sample ")),
        [`sample native ${scope}`],
      );
    }
    const res = await post("/v1/memory/search", { query: "sample" }, headers);
    assert.equal(res.status, 200);
    const { results } = (await res.json()) as { results: { scopeId: string }[] };
    assert.deepEqual(results.map((r) => r.scopeId).sort(), [...scopes].sort());
  });
});

describe("agent memory: cross-conversation writes are refused", () => {
  let server: Server;
  let base: string;
  let built: Core;

  const CH_PUBLIC = "C-eng";
  const CH_PRIVATE = "C-secret";
  const GROUP = "G-jrs";

  const capFor = async (actorId: string, memory?: { write?: ScopeId; read: ScopeId[] }) =>
    await mintCapabilityToken(
      {
        actorId,
        scopeId: scopeId("personal", actorId),
        exp: Date.now() + CAPABILITY_TTL_MS,
        ...(memory ? { memory } : {}),
      },
      SECRET,
    );

  before(async () => {
    built = buildApp(
      testConfig({
        dataDir: mkdtempSync(join(tmpdir(), "memory-room-")),
        signingSecret: SECRET,
      }),
    );
    await built.directory.replace([
      { principalId: "U1", displayName: "Una", type: "internal" },
      { principalId: "U-carol", displayName: "Carol", type: "internal" },
      { principalId: "U-sam", displayName: "Sam", type: "internal" },
    ]);
    await built.directory.replaceChannels(
      [
        { channelId: CH_PUBLIC, name: "eng", isPrivate: false },
        { channelId: CH_PRIVATE, name: "secret", isPrivate: true },
      ],
      [{ channelId: CH_PRIVATE, principalId: "U-carol" }],
    );
    await built.directory.replaceGroups([
      { groupId: GROUP, principalId: "U-carol" },
      { groupId: GROUP, principalId: "U-sam" },
    ]);
    server = createServer(built.app, {
      ...testCore(built),
      replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
      signingSecret: SECRET,
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const post = (body: unknown, cap: string) =>
    fetch(`${base}/v1/memory/facts`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-capability": cap },
      body: JSON.stringify(body),
    });

  it("does not let an internal non-member plant a public channel notebook", async () => {
    const cap = await capFor("U1", { write: scopeId("personal", "U1"), read: [scopeId("personal", "U1")] });
    const res = await post({ channel: "eng", facts: ["#eng coordinates the ystack launch."] }, cap);
    assert.equal(res.status, 400);
    assert.doesNotMatch(await built.memory.read(scopeId("channel", CH_PUBLIC)), /ystack launch/);
    assert.doesNotMatch(await built.memory.read(scopeId("personal", "U1")), /ystack launch/);
  });

  it("requires private-channel memory changes to originate in that conversation", async () => {
    const member = await capFor("U-carol", {
      write: scopeId("personal", "U-carol"),
      read: [scopeId("personal", "U-carol")],
    });
    const ok = await post({ channel: "secret", facts: ["private channel note."] }, member);
    assert.equal(ok.status, 400);
    assert.doesNotMatch(await built.memory.read(scopeId("channel", CH_PRIVATE)), /private channel note/);

    const outsider = await capFor("U1", { write: scopeId("personal", "U1"), read: [scopeId("personal", "U1")] });
    const denied = await post({ channel: "secret", facts: ["sneaky note."] }, outsider);
    assert.equal(denied.status, 400);
    assert.doesNotMatch(await built.memory.read(scopeId("channel", CH_PRIVATE)), /sneaky note/);
  });

  it("requires group memory changes to originate in that conversation", async () => {
    const member = await capFor("U-carol", {
      write: scopeId("personal", "U-carol"),
      read: [scopeId("personal", "U-carol")],
    });
    const ok = await post({ participants: ["U-sam"], facts: ["group DM note."] }, member);
    assert.equal(ok.status, 400);
    assert.doesNotMatch(await built.memory.read(scopeId("group", GROUP)), /group DM note/);

    const outsider = await capFor("U1", { write: scopeId("personal", "U1"), read: [scopeId("personal", "U1")] });
    assert.equal((await post({ participants: ["U-sam", "U-carol"], facts: ["x"] }, outsider)).status, 400);
  });

  it("refuses even ambiguous named targets before resolution", async () => {
    await built.directory.replaceChannels(
      [
        { channelId: CH_PUBLIC, name: "eng", isPrivate: false },
        { channelId: CH_PRIVATE, name: "secret", isPrivate: true },
        { channelId: "C-dup1", name: "dup", isPrivate: false },
        { channelId: "C-dup2", name: "dup", isPrivate: false },
      ],
      [{ channelId: CH_PRIVATE, principalId: "U-carol" }],
    );
    const cap = await capFor("U1", { write: scopeId("personal", "U1"), read: [scopeId("personal", "U1")] });
    const res = await post({ channel: "dup", facts: ["x"] }, cap);
    assert.equal(res.status, 400);
  });

  it("refuses unknown named targets without resolving them", async () => {
    const cap = await capFor("U1", { write: scopeId("personal", "U1"), read: [scopeId("personal", "U1")] });
    assert.equal((await post({ channel: "nope-nope", facts: ["x"] }, cap)).status, 400);
  });

  it("403s when memory capture is off for the conversation, even for a member", async () => {
    const noWrite = await capFor("U-carol", { read: [scopeId("personal", "U-carol")] });
    const res = await post({ channel: "eng", facts: ["x"] }, noWrite);
    assert.equal(res.status, 400);
  });

  it("400s a channel target on a non-facts memory verb", async () => {
    const cap = await capFor("U1", { write: scopeId("personal", "U1"), read: [scopeId("personal", "U1")] });
    const res = await fetch(`${base}/v1/memory/facts`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-agent-capability": cap },
      body: JSON.stringify({ channel: "eng", facts: [{ id: "1", text: "hijack" }] }),
    });
    assert.equal(res.status, 400);
    assert.doesNotMatch(await built.memory.read(scopeId("channel", CH_PUBLIC)), /hijack/);
  });

  it("refuses a recipient (teammate personal notebook) rather than silently writing own notebook", async () => {
    const cap = await capFor("U1", { write: scopeId("personal", "U1"), read: [scopeId("personal", "U1")] });
    const res = await post({ recipient: "Carol", facts: ["about carol"] }, cap);
    assert.equal(res.status, 400);
    assert.doesNotMatch(await built.memory.read(scopeId("personal", "U-carol")), /about carol/);
    assert.doesNotMatch(await built.memory.read(scopeId("personal", "U1")), /about carol/);
  });

  it("still validates the facts array on the channel path", async () => {
    const cap = await capFor("U1", { write: scopeId("personal", "U1"), read: [scopeId("personal", "U1")] });
    assert.equal((await post({ channel: "eng", facts: [] }, cap)).status, 400);
    assert.equal(
      (await post({ channel: "eng", facts: Array.from({ length: 21 }, (_, i) => `f${i}`) }, cap)).status,
      400,
    );
  });

  it("400s a present-but-blank channel/participants instead of silently writing the own notebook", async () => {
    const cap = await capFor("U1", { write: scopeId("personal", "U1"), read: [scopeId("personal", "U1")] });
    const blank = await post({ channel: "   ", facts: ["should not land anywhere"] }, cap);
    assert.equal(blank.status, 400);
    assert.doesNotMatch(await built.memory.read(scopeId("personal", "U1")), /should not land/);
    assert.equal((await post({ participants: [], facts: ["x"] }, cap)).status, 400);
    assert.equal((await post({ channel: 42, facts: ["x"] }, cap)).status, 400);
  });
});

describe("agent memory routes report provider failures as problem+json", () => {
  it("answers 502 with stable codes, partial search results and the write's outcomes", async () => {
    const built = buildApp(
      testConfig({ dataDir: mkdtempSync(join(tmpdir(), "memory-routes-problem-")), signingSecret: SECRET }),
    );
    const failing: MemoryService = {
      async recall() {
        return [];
      },
      async query() {
        throw new McpCallError("mcp tools/call failed (HTTP 503)", { status: 503 });
      },
      async capture() {
        throw new TimeoutError("memory provider timed out after 3000ms");
      },
      async read() {
        return "";
      },
    };
    const memory = createRoutedMemoryService({
      providers: { default: built.memory, knowledge: failing },
      routes: [
        { provider: "default", scopes: ["personal"], capture: "automatic" },
        { provider: "knowledge", scopes: ["personal"], capture: "explicit", manage: false, failOpen: true },
      ],
    });
    const server = createServer(built.app, {
      ...testCore(built),
      replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
      signingSecret: SECRET,
      memory,
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const url = `http://localhost:${(server.address() as AddressInfo).port}`;
    const U1 = scopeId("personal", "U1");
    await built.memory.capture(U1, ["launch checklist lives in docs/launch.md"], Date.parse("2026-10-01T12:00:00Z"));
    const headers = {
      "content-type": "application/json",
      "x-agent-capability": await mintCapabilityToken(
        { actorId: "U1", scopeId: U1, exp: Date.now() + CAPABILITY_TTL_MS, memory: { write: U1, read: [U1] } },
        SECRET,
      ),
    };

    const search = await fetch(`${url}/v1/memory/search`, {
      method: "POST",
      headers,
      body: JSON.stringify({ query: "launch" }),
    });
    assert.equal(search.status, 502);
    assert.equal(search.headers.get("content-type"), "application/problem+json");
    const found = (await search.json()) as {
      status: number;
      problems: Array<{ code: string; provider: string }>;
      results: Array<{ fact: string }>;
    };
    assert.equal(found.status, 502);
    assert.deepEqual(
      found.problems.map(({ code, provider }) => ({ code, provider })),
      [{ code: "memory_provider_failed", provider: "knowledge" }],
    );
    assert.match(found.results.map((result) => result.fact).join("\n"), /launch checklist/);

    const write = await fetch(`${url}/v1/memory/facts`, {
      method: "POST",
      headers,
      body: JSON.stringify({ facts: ["prefers terse replies"] }),
    });
    assert.equal(write.status, 502);
    assert.equal(write.headers.get("content-type"), "application/problem+json");
    const written = (await write.json()) as {
      added: number;
      problems: Array<{ code: string; detail: string; fix: string }>;
      outcomes: Array<{ provider: string; outcome: string }>;
    };
    assert.equal(written.added, 1);
    assert.deepEqual(
      written.problems.map(({ code }) => code),
      ["memory_provider_unknown"],
    );
    assert.match(written.problems[0]?.detail ?? "", /whether it stored the facts is unknown; QM did not retry/);
    assert.deepEqual(
      written.outcomes
        .map(({ provider, outcome }) => ({ provider, outcome }))
        .sort((a, b) => a.provider.localeCompare(b.provider)),
      [
        { provider: "default", outcome: "committed" },
        { provider: "knowledge", outcome: "unknown" },
      ],
    );
    assert.match(await built.memory.read(U1), /prefers terse replies/);
  });
});
