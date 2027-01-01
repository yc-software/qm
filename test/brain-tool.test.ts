import {
  channelPair,
  privateRoom,
  publicRoom,
  storeChannels,
  storeMembers,
  testMember,
} from "./support/directory-fixtures.ts";
import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { zeroUsage } from "../src/model/model-runtime.ts";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ToolCall } from "@earendil-works/pi-ai";
import type { Agent, AgentTurnInput } from "../src/agent/agent.ts";
import { createAgentTools } from "../src/agent/agent-tools.ts";
import { openTurnPrompt, turnToolRef } from "../src/agent/turn-open.ts";
import { createGrindMeter } from "../src/agent/goal.ts";
import { createStepRecorder, recordingTools } from "../src/agent/step-recorder.ts";
import { reconstructMessagesFromHistory } from "../src/agent/replay.ts";
import { createInsecureTestServer } from "../src/api/server.ts";
import { NonRetryableTurnError } from "../src/core/turn-error.ts";
import { turnAuthority } from "../src/memory/memory-service.ts";
import { hashId } from "../src/util/crypto.ts";
import type { Config } from "../src/config.ts";
import { sleep } from "../src/util/async.ts";
import type { AddressFetch } from "../src/util/network.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { contract, contractListing } from "./support/gbrain-contract.ts";
import { routedTo, startMcpTestServer } from "./support/mcp-test-server.ts";
import { connectorTool } from "../src/mcp/mcp-tool-service.ts";
import { withBrainTools } from "../src/resolution/turn-context.ts";
import { createMockAgent } from "./support/mock-agent.ts";
import { TEST_CAPABILITY_SECRET, testConfig } from "./support/test-config.ts";
import { personalScope } from "../src/types.ts";
import { testTenant } from "./support/test-tenant.ts";
import { mintCapabilityToken } from "../src/auth/capability-token.ts";
import { createPostgresEnvironmentStore } from "../src/environments/environment-store.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { createPostgresSurfaceCache } from "../src/surface-cache/surface-cache.ts";
import { previouslyShown } from "../src/memory/recall-delta.ts";
import type { TurnExtra } from "./support/turn-extra.ts";
import { SCOPE_READ_LOOKUPS } from "../src/memory/mcp-memory-provider.ts";

type Row = Record<string, unknown>;
type Step =
  | ((turn: AgentTurnInput) => Promise<void>)
  | { search: string }
  | { memory: string }
  | { call: { server?: string; tool: string; args?: Row; purpose?: string } }
  | "revoke"
  | "crash";
interface Call {
  tool: string;
  args: Row;
  actor?: string;
}

const HOT_MEMORY = "Alice prefers morning meetings before 10am.";
const LOOKUPS = contract.personal_tools.tools
  .filter(({ mutating, name }) => !mutating && name !== "get_write_request")
  .map(({ name }) => name);
const PRIYA = { slug: "people/priya-raman", source_id: "default", title: "Priya Raman", type: "person" };
const PAGE = {
  slug: "companies/widget-co",
  source_id: "default",
  display: "Widget Co",
  confidence: 0.9,
  rationale: "named",
};

function gbrainAnswer(structured: Row): CallToolResult {
  return {
    structuredContent: structured,
    content: [
      { type: "text", text: JSON.stringify(structured) },
      { type: "text", text: "[gbrain degraded: embed_unavailable] partial" },
    ],
    _meta: { brain_hot_memory: HOT_MEMORY },
  };
}

async function gbrain(t: { after(fn: () => Promise<void>): void }) {
  const calls: Call[] = [];
  const failures = new Map<string, CallToolResult | number>();
  const pages: Row[] = [];
  const facts = new Map<string, string>();
  const access: Row = { member: null, groups: [], audience: null, relaxation: "none" };
  const serverInfo = { name: "gbrain", version: "0.60.704.0" };
  const server = await startMcpTestServer(t, {
    tools: contractListing,
    serverInfo,
    clients: { qm: "brain-secret" },
    call: async (tool, args, _authorization, actor) => {
      calls.push({ tool, args, ...(actor ? { actor } : {}) });
      if (tool === "memory_recall") {
        const text = facts.get(String(args.source_id ?? "dm"));
        return {
          ...gbrainAnswer({ facts: text ? [{ id: "1", text, arm: "ranked", own_page: false }] : [] }),
          _meta: { access },
        };
      }
      const failure = failures.get(String(args.query ?? tool));
      if (typeof failure === "number") await sleep(failure);
      else if (failure) return failure;
      const prior = String(args.prior_context);
      const sources = args.source_ids as string[] | undefined;
      const volunteered = pages.filter(
        ({ slug, source_id }) => !prior.includes(String(slug)) && (!sources || sources.includes(String(source_id))),
      );
      const answer =
        tool === "volunteer_context"
          ? gbrainAnswer({ pages: volunteered, count: volunteered.length, window_turns: 1 })
          : gbrainAnswer({
              tool,
              args,
              results: [{ ...PRIYA, source_id: args.source_id ?? sources?.[0] ?? "default" }],
            });
      return args.source_id || sources ? { ...answer, _meta: { ...answer._meta, access } } : answer;
    },
  });
  return Object.assign(server, { calls, failures, pages, facts, serverInfo, access });
}

async function brainApp(t: { after(fn: () => Promise<void>): void }, config = testConfig()) {
  const [acme, beta] = await Promise.all([gbrain(t), gbrain(t)]);
  const script: Step[] = [];
  const runs: Array<{ prompt: string; environment: string; history: string; texts: string[] }> = [];
  const mock = createMockAgent();
  const agent: Agent = {
    ...mock,
    async runTurn(input) {
      const ref = turnToolRef(input);
      const writes: Promise<unknown>[] = [];
      const recorder = createStepRecorder(input, (write) => {
        writes.push(write());
      });
      ref.emit = recorder.emit;
      const tools = recordingTools(
        createAgentTools(ref, { controlTools: true, ...(input.mcpTools?.length ? { mcpTools: input.mcpTools } : {}) }),
        () => recorder,
      );
      const { modelPrompt } = await openTurnPrompt({
        entry: { ref: turnToolRef(input) },
        turn: input,
        continueTurn: true,
        grindMeter: createGrindMeter(),
      });
      const run = {
        prompt: input.systemPrompt,
        environment: modelPrompt,
        history: JSON.stringify(reconstructMessagesFromHistory(input.history)),
        texts: [] as string[],
      };
      runs.push(run);
      if (script[0] === "crash") throw new NonRetryableTurnError(String(script.shift()));
      if (!script.length) return mock.runTurn(input);
      await input.emit({ kind: "UserMessage", text: input.input, author: input.runtimeActorId ?? null, body: {} });
      for (const step of script.splice(0)) {
        if (typeof step === "function") {
          await step(input);
          continue;
        }
        if (typeof step === "string") {
          await admin("DELETE", "/v1/admin/memory-registry/bindings/acme");
          continue;
        }
        let name: string;
        let params: Row;
        if ("memory" in step) {
          name = "memory";
          params = { action: "search", query: step.memory };
        } else if ("search" in step) {
          name = "tool_search";
          params = { query: step.search };
        } else {
          name = "mcp_call";
          params = step.call;
        }
        const tool = tools.find((candidate) => candidate.name === name);
        if (!tool) {
          run.texts.push("[no connector tools]");
          continue;
        }
        const id = randomUUID();
        if ("memory" in step || "call" in step)
          recorder.assistant({
            role: "assistant",
            content: [{ type: "toolCall", id, name: tool.name, arguments: params as ToolCall["arguments"] }],
            api: "anthropic-messages",
            model: "test",
            provider: "anthropic",
            usage: zeroUsage(),
            stopReason: "toolUse",
            timestamp: Date.now(),
          });
        const result = await tool.execute(id, params as never, undefined, undefined, {} as never);
        await Promise.all(writes);
        run.texts.push(result.content.map((block) => ("text" in block ? block.text : "")).join("\n"));
      }
      await input.emit({ kind: "AgentMessage", text: "done" });
      return { reply: "done", modelCalls: 1 };
    },
  };
  const memoryRegistryFetch: AddressFetch = (url, init) =>
    routedTo(new URL(url).host === "brain.beta.example" ? beta.url : acme.url)(url, init);
  const built = buildApp(config, { memoryRegistryFetch, agent });
  const server = createInsecureTestServer(built.app, { ...testCore(built), capabilitySecret: TEST_CAPABILITY_SECRET });
  server.listen(0);
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const admin = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://localhost:${(server.address() as AddressInfo).port}${path}`, {
      method,
      headers: { "x-admin-actor": "admin-alice@default-org", ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    assert.equal(res.status, 200, await res.text());
  };
  const bind = async (id: string, label: string, binding: Row = {}, timeoutMs = 30_000) => {
    await admin("PUT", `/v1/admin/memory-registry/brains/${id}`, {
      preset: "gbrain-v1",
      url: `https://brain.${id}.example/mcp`,
      clientId: "qm",
      clientSecret: "brain-secret",
      label,
      timeoutMs,
    });
    await admin("PUT", `/v1/admin/memory-registry/bindings/${id}`, {
      brain: id,
      scope: "personal",
      capture: "explicit",
      ...binding,
    });
  };
  const scopeBrain = async (sources: string[][]) => {
    await admin("PUT", "/v1/admin/memory-registry/brains/beta", {
      preset: "gbrain-scope-v5",
      url: "https://brain.beta.example/mcp",
      clientId: "qm",
      clientSecret: "brain-secret",
      label: "Shared",
    });
    for (const [id, scope] of sources)
      await admin("PUT", `/v1/admin/memory-registry/bindings/${id}`, { brain: "beta", scope, sourceId: id });
  };
  await bind("acme", "Acme brain");
  const turn = async (steps: Step[], request: TurnExtra = {}) => {
    script.splice(0, script.length, ...steps);
    const before = runs.length;
    await built.app.turn({
      surface: "test",
      actor: { externalId: "U1" },
      conversation: { kind: "dm", threadRef: `dm:U1:${randomUUID()}` },
      text: "Prep me for Priya.",
      origin: { kind: "human" },
      ...request,
    });
    return runs.length > before ? runs.at(-1)! : undefined;
  };
  return {
    built,
    acme,
    beta,
    admin,
    bind,
    scopeBrain,
    turn,
    base: `http://localhost:${(server.address() as AddressInfo).port}`,
  };
}

const lookups = (brain: { calls: Call[] }) => {
  const recalled = new Set(asks(brain, "memory_recall").map(({ args }) => args.query));
  return brain.calls.filter(
    ({ tool, args }) => tool !== "memory_recall" && !(tool === "query" && recalled.has(args.query)),
  );
};
const listings = (brain: { requests: Array<{ rpc?: string }> }) =>
  brain.requests.filter(({ rpc }) => rpc === "tools/list").length;
const whois = { call: { server: "brain.acme", tool: "whois", args: { query: "Priya Raman" } } };
const VOLUNTEER = { tool: "volunteer_context", args: { window: "Prep me for Priya." }, actor: "U1" };
const cards = (run?: { environment?: string }) =>
  run?.environment?.match(/### Brain cards\n([\s\S]*?)\n```/)?.[1]!.split("\n") ?? [];
const MENTION = { text: "Lunch with <@U2>?" };
const U2 = [{ principalId: "U2", displayName: "Priya Raman", type: "internal" as const }];
const WIDGET = "acme:default:companies/widget-co — Widget Co";
const asks = (brain: { calls: Call[] }, tool: string) => brain.calls.filter((call) => call.tool === tool);

test("a captionless personal turn keeps the earlier conversation out of automatic MCP reads", async (t) => {
  const { acme, turn } = await brainApp(t);
  const conversation = { kind: "dm" as const, threadRef: "dm:U1:captionless" };
  await turn([], { conversation, text: "Remember the previous fixture message" });
  const before = acme.calls.length;
  await turn([], { conversation, text: "Attachment envelope", envelopeWrapped: true, displayText: "" });
  assert.deepEqual(
    acme.calls.slice(before).filter(({ tool }) => tool === "query" || tool === "memory_recall"),
    [],
  );
});

test("the same member recalls only the room and company sources in an internal channel turn", async (t) => {
  const config = testConfig({ memoryCard: "off" });
  const { acme, beta, turn, admin, scopeBrain, built, base } = await brainApp(t, config);
  acme.facts.set("dm", "Private train ticket");
  beta.facts.set("atlas", "Atlas room milestone");
  beta.facts.set("company", "Company picnic timetable");
  await scopeBrain([
    ["atlas", "channel:C1"],
    ["company", "org"],
  ]);
  assert.match((await turn([]))!.environment!, /Private train ticket/);
  assert.equal(beta.calls.length, 0);
  const dmCalls = acme.calls.length;
  const members = [{ externalId: "U1" }, { externalId: "U2" }];
  const room = { kind: "channel" as const, channelRef: "C1", audience: members, publishMembers: members };
  const unknown = await turn([], { conversation: { ...room, threadRef: "unconfirmed-room" } });
  assert.doesNotMatch(unknown!.environment ?? "", /Atlas room milestone|Company picnic timetable/);
  assert.equal(beta.calls.length, 0);
  await storeMembers(
    built.directory,
    members.map(({ externalId: id }) => testMember(id, id)),
  );
  const syncRoom = (isPrivate: boolean) =>
    storeChannels(
      built.directory,
      [{ channelId: "C1", name: "atlas", isPrivate }, privateRoom("C2", "other")],
      ["C1", "C2"].flatMap((channelId) => members.map(({ externalId }) => channelPair(channelId, externalId))),
      undefined,
      ["C1", "C2"],
    );
  await syncRoom(false);
  const visible = (await turn([], { conversation: { ...room, threadRef: "internal-room" } }))!.environment!;
  assert.match(visible, /Atlas room milestone/);
  assert.match(visible, /Company picnic timetable/);
  assert.doesNotMatch(visible, /Private train ticket/);
  assert.deepEqual(beta.calls.map(({ tool, args, actor }) => [tool, args.source_id, actor]).sort(), [
    ["memory_recall", "atlas", "U1"],
    ["memory_recall", "company", "U1"],
  ]);
  const guest = {
    ...room,
    threadRef: "guest-room",
    publishMembers: [...members, { externalId: "V1", isExternalGuest: true }],
  };
  assert.doesNotMatch(
    (await turn([], { conversation: guest }))!.environment ?? "",
    /Private train ticket|Atlas room milestone|Company picnic timetable/,
  );
  assert.equal(beta.calls.length, 2);
  assert.equal(acme.calls.length, dmCalls);
  beta.serverInfo.version = "0.60.703.0";
  const older = await turn([], { conversation: { ...room, threadRef: "before-scope-contract" } });
  assert.doesNotMatch(older!.environment ?? "", /Atlas room milestone|Company picnic timetable/);
  assert.equal(beta.calls.length, 2);
  beta.serverInfo.version = "0.60.704.0";
  beta.access.member = "linked-member";
  const asMember = await turn([], { conversation: { ...room, threadRef: "wrong-client" } });
  assert.doesNotMatch(asMember!.environment ?? "", /Atlas room milestone|Company picnic timetable/);
  assert.equal(beta.calls.length, 4);
  beta.access.member = null;
  await built.featureFlags.setEnabled("team_scopes", "org:default-org", true, "admin");
  await built.teams!.apply(testTenant, { id: "eng", addMembers: ["U1", "U2"] }, "admin");
  await admin("PUT", "/v1/admin/memory-registry/bindings/eng", { brain: "beta", scope: "team:eng", sourceId: "eng" });
  beta.facts.set("eng", "Engineering team handbook");
  const teamRoom = { ...room, audience: [members[0]!], threadRef: "team-room" };
  const token = await mintCapabilityToken(
    {
      actorId: "U1",
      scopeId: "channel:C1",
      audienceScopeId: "channel:C1",
      exp: Date.now() + 60_000,
      internalAudience: true,
      personAuthority: true,
      memory: { read: ["team:eng", "team:ops", "channel:C1"] },
      members: members.map(({ externalId }) => ({ id: externalId, type: "internal", teamIds: ["eng"] })),
    },
    TEST_CAPABILITY_SECRET,
  );
  const search = async () => {
    const searched = await fetch(`${base}/v1/memory/search`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-capability": token },
      body: JSON.stringify({ query: "handbook" }),
    });
    const response = await searched.text();
    assert.equal(searched.status, 200, response);
    return response;
  };
  await built.memory.capture(
    "channel:C1",
    ["Local room handbook"],
    Date.now(),
    { actorId: "U1", context: "conversation" },
    { mode: "explicit" },
  );
  for (const isPrivate of [false, true]) {
    await syncRoom(isPrivate);
    const automatic = await turn([], { conversation: { ...teamRoom, isPrivate, threadRef: `team-${isPrivate}` } });
    assert.equal(automatic!.environment.includes("Engineering team handbook"), isPrivate);
    const calls: number = beta.calls.length;
    const response = await search();
    assert.match(response, /Local room handbook/);
    assert.doesNotMatch(response, /Engineering team handbook|Atlas room milestone/);
    assert.equal(beta.calls.length, calls);
  }
  const outsider = {
    ...teamRoom,
    isPrivate: true,
    threadRef: "not-all-engineers",
    publishMembers: [...members, { externalId: "U3" }],
  };
  assert.doesNotMatch((await turn([], { conversation: outsider }))!.environment!, /Engineering team handbook/);
  await built.teams!.apply(testTenant, { id: "ops", addMembers: ["U1", "U2"] }, "admin");
  await admin("PUT", "/v1/admin/memory-registry/bindings/ops", { brain: "beta", scope: "team:ops", sourceId: "ops" });
  const reads: unknown[] = [];
  await turn(
    [
      async ({ tools }) => {
        const rosters = t.mock.method(built.directory, "conversationMembers");
        const teamReads = t.mock.method(built.teams!, "forTurn");
        const modelSearch = async () => (await tools.memorySearch("handbook"))!.hits.join("\n");
        reads.push(await modelSearch());
        await built.teams!.apply(testTenant, { id: "eng", drop: ["U2"] }, "admin");
        reads.push(await modelSearch(), rosters.mock.callCount(), teamReads.mock.callCount());
        teamReads.mock.restore();
        rosters.mock.restore();
        const unavailable = t.mock.method(built.teams!, "forTurn", async () => {
          throw new Error("team store unavailable");
        });
        reads.push(await modelSearch());
        unavailable.mock.restore();
      },
    ],
    { conversation: { ...teamRoom, isPrivate: true, threadRef: "model-team-search" } },
  );
  assert.match(String(reads[0]), /Engineering team handbook/);
  assert.doesNotMatch(String(reads[1]), /Engineering team handbook/);
  assert.deepEqual(reads.slice(2, 4), [2, 2]);
  assert.match(String(reads[4]), /Atlas room milestone/);
  await built.memory.capture(
    "channel:C1",
    ["Atlas notebook milestone"],
    Date.now(),
    { actorId: "U1", context: "conversation" },
    { mode: "explicit" },
  );
  const explicit = (await turn([{ memory: "milestone" }], {
    conversation: { ...room, threadRef: "internal-room" },
    text: "milestone",
  }))!;
  assert.match(explicit.texts.join("\n"), /Atlas room milestone/);
  assert.match(explicit.texts.join("\n"), /Atlas notebook milestone/);
  assert.equal(explicit.environment.split("## What you remember").length - 1, 1);
  const session = (await built.sessions.getByThread("internal-room"))!;
  const screens = (await built.sessions.listLlmRequests(session.id)).filter((rec) => rec.model === "mock-security");
  assert.ok(screens.some((rec) => rec.promptHash === null));
  assert.doesNotMatch(JSON.stringify(screens), /Atlas room milestone/);
  await t.test("a member's DM recalls the room notebook and messages without its bound brain", async () => {
    const roomItems = await built.sessions.getItems(session.id);
    assert.ok(previouslyShown(roomItems).some((row) => row.scope === "channel:C1" && row.id));
    assert.ok(previouslyShown(roomItems).every((row) => !row.provider));
    assert.ok(roomItems.every((item) => item.body.roomSources === undefined));
    const cache = createPostgresSurfaceCache(config.databaseUrl!);
    try {
      await cache.ingest([{ container: "C1", ts: "100.1", text: "Atlas message milestone", createdAt: Date.now() }]);
    } finally {
      await cache.close();
    }
    const before = beta.calls.length;
    const threadRef = "dm:U1:atlas";
    const dm = (await turn([{ memory: "milestone" }], { conversation: { kind: "dm", threadRef }, text: "milestone" }))!;
    for (const output of [dm.environment, dm.texts.join("\n")]) {
      assert.match(output, /Atlas notebook milestone/);
      assert.match(output, /Atlas message milestone/);
      assert.doesNotMatch(output, /Atlas room milestone|Company picnic timetable/);
    }
    assert.equal(beta.calls.length, before);
    const dmItems = await built.sessions.getItems((await built.sessions.getByThread(threadRef))!.id);
    assert.deepEqual(dmItems.find((item) => item.kind === "UserMessage")?.body.roomSources, ["channel:C1"]);
    const shown = previouslyShown(dmItems).filter((row) => row.scope === "channel:C1");
    assert.ok(shown.some((row) => row.id) && shown.some((row) => row.ts === "100.1"));
    assert.ok(shown.every((row) => !row.provider));
  });
  await admin("PUT", "/v1/admin/memory-registry/bindings/atlas", {
    brain: "beta",
    scope: "channel:C1",
    sourceId: "replacement",
  });
  beta.facts.set("replacement", "Revised room milestone");
  const rebound = (await turn([], { conversation: { ...room, threadRef: "internal-room" } }))!;
  assert.match(rebound.environment, /Revised room milestone/);
  assert.match(rebound.history, /Prep me for Priya/);
  const searches = JSON.parse(rebound.history).filter((message: { role: string }) => message.role === "toolResult");
  assert.match(JSON.stringify(searches), /Atlas notebook milestone/);
  assert.doesNotMatch(rebound.history + rebound.environment, /Atlas room milestone/);
  const environments = createPostgresEnvironmentStore(testDatabaseUrl());
  await environments.create({ id: "channel:C2" });
  await environments.attach("channel:C1", "channel:C2", "admin");
  await admin("PUT", "/v1/admin/memory-registry/bindings/foreign", {
    brain: "beta",
    scope: "channel:C2",
    sourceId: "foreign",
  });
  beta.facts.set("foreign", "Other room handbook");
  const foreign = await turn([], { conversation: { ...teamRoom, threadRef: "attached-room" } });
  assert.doesNotMatch(foreign!.environment ?? "", /Other room handbook/);
  const before = beta.calls.length;
  const blob = await built.blobTransfer.put(Buffer.from("Attached notes"));
  const attachmentOnly = await turn([], {
    conversation: { ...room, threadRef: "wrapped-empty" },
    text: "",
    attachments: [{ name: "notes.txt", mimetype: "text/plain", blobId: blob.blobId, sizeBytes: blob.sizeBytes }],
  });
  assert.ok(attachmentOnly);
  assert.equal(beta.calls.length, before);
});

test("an internal room reads its own and the company's sources as scope reads that stay out of the transcript, and a DM, another room, a guest or a person-mode client gets nothing", async (t) => {
  const { acme, beta, turn, scopeBrain, built } = await brainApp(t);
  acme.facts.set("dm", "Private train ticket");
  acme.pages.push(PAGE);
  beta.pages.push(
    { ...PAGE, source_id: "atlas" },
    { ...PAGE, source_id: "company", slug: "handbook/travel" },
    { ...PAGE, source_id: "foreign", slug: "projects/borealis" },
  );
  await scopeBrain([
    ["atlas", "channel:C1"],
    ["company", "org"],
    ["foreign", "channel:C2"],
  ]);
  const members = [{ externalId: "U1" }, { externalId: "U2" }];
  const sync = async (guests: string[] = []) => {
    await storeMembers(built.directory, [
      ...members.map(({ externalId: id }) => ({ principalId: id, displayName: id, type: "internal" as const })),
      ...guests.map((id) => ({ principalId: id, displayName: id, type: "guest" as const })),
    ]);
    await storeChannels(
      built.directory,
      ["C1", "C2"].map((channelId) => publicRoom(channelId, channelId)),
      ["C1", "C2"].flatMap((channelId) =>
        [...members.map(({ externalId }) => externalId), ...guests].map((principalId) =>
          channelPair(channelId, principalId),
        ),
      ),
      undefined,
      ["C1", "C2"],
    );
  };
  await sync();
  const room = (channelRef: string, threadRef: string) => ({
    conversation: { kind: "channel" as const, channelRef, threadRef, audience: members, publishMembers: members },
  });
  const page = (server: string, args: Row = {}) => ({
    call: { server, tool: "get_page", args: { slug: PRIYA.slug, ...args } },
  });
  const sent = () => lookups(beta).map(({ tool, args, actor }) => [tool, args.source_id ?? args.source_ids, actor]);
  const servers = (run: { prompt: string }) => [...run.prompt.matchAll(/\[(brain\.[\w.-]+)\] \(/g)].map(([, id]) => id);

  const dm = (await turn([page("brain.beta.atlas")]))!;
  assert.deepEqual(servers(dm), ["brain.acme"]);
  assert.match(dm.texts[0]!, /unknown tool/);
  assert.equal(beta.calls.length, 0);

  const dmCalls = acme.calls.length;
  beta.failures.set("Broken", { isError: true, content: [{ type: "text", text: "borealis index is rebuilding" }] });
  const atlas = (await turn(
    [
      { search: "whois" },
      page("brain.beta.atlas", {
        source_id: "foreign",
        all_sources: true,
        session_id: "s1",
        prefer_source_id: "foreign",
      }),
      {
        call: {
          server: "brain.beta.company",
          tool: "context_pack",
          args: { entity_refs: [{ slug: PRIYA.slug, source_id: "foreign" }], session_id: "s1" },
        },
      },
      {
        call: {
          server: "brain.beta.company",
          tool: "find_experts",
          args: { topic: "travel", source_ids: ["foreign"] },
        },
      },
      whois,
      { call: { server: "brain.beta.atlas", tool: "query", args: { query: "Broken" } } },
    ],
    room("C1", "atlas-room"),
  ))!;
  assert.deepEqual(servers(atlas), ["brain.beta.atlas", "brain.beta.company"]);
  assert.equal(atlas.prompt.split("the same tools as [brain.beta.atlas]").length, 2);
  const found = JSON.parse(atlas.texts[0]!.split("\n\n")[0]!) as { parameters: { properties: Row } };
  assert.deepEqual(Object.keys(found.parameters.properties), ["query", "types"]);
  assert.match(atlas.texts[0]!.split("\n\n")[1]!, /"sameAs":"brain.beta.atlas"/);
  assert.deepEqual(sent().slice(0, 2).toSorted(), [
    ["volunteer_context", ["atlas"], "U1"],
    ["volunteer_context", ["company"], "U1"],
  ]);
  assert.deepEqual(sent().slice(2), [
    ["get_page", "atlas", "U1"],
    ["context_pack", "company", "U1"],
    ["find_experts", ["company"], "U1"],
    ["query", "atlas", "U1"],
  ]);
  assert.deepEqual(
    lookups(beta)
      .slice(2, 5)
      .map(({ args }) => [args.all_sources, args.session_id, args.prefer_source_id, args.entity_refs]),
    [
      [undefined, undefined, undefined, undefined],
      [undefined, undefined, undefined, undefined],
      [undefined, undefined, undefined, undefined],
    ],
  );
  assert.match(atlas.texts[1]!, /"slug":"people\/priya-raman"/);
  assert.match(atlas.texts[4]!, /unknown tool/);
  assert.match(atlas.texts[5]!, /^\[error\] \[memory_provider_failed\] Memory provider beta failed/);
  assert.deepEqual(cards(atlas), [
    "beta:atlas:companies/widget-co — Widget Co",
    "beta:company:handbook/travel — Widget Co",
  ]);
  assert.doesNotMatch(
    atlas.prompt + atlas.environment + atlas.texts.join("\n"),
    /Private train ticket|acme:default|borealis/,
  );
  assert.equal(acme.calls.length, dmCalls);

  const rosterReads: string[] = [];
  const roster = built.directory.conversationMembers!.bind(built.directory);
  built.directory.conversationMembers = (kind, ref) => (rosterReads.push(ref), roster(kind, ref));
  const next = (await turn([], room("C1", "atlas-room")))!;
  assert.deepEqual(rosterReads, ["C1"]);
  assert.equal(next.history.match(/room brain lookup result not retained/g)?.length, 3);
  assert.match(next.history, /room brain lookup failed; its answer was not retained/);
  assert.doesNotMatch(next.history, /Priya Raman\W+type|widget-co|handbook.{0,2}travel|borealis/);
  assert.equal(cards(next).length, 2);
  assert.equal(beta.calls.at(-1)!.args.prior_context, undefined);

  const other = (await turn([page("brain.beta.atlas")], room("C2", "other-room")))!;
  assert.deepEqual(servers(other), ["brain.beta.company", "brain.beta.foreign"]);
  assert.match(other.texts[0]!, /unknown tool/);
  assert.doesNotMatch(other.environment, /beta:atlas/);

  const before = sent().length;
  const refused: string[] = [];
  await turn(
    [
      async ({ tools }) => {
        const lookup = (scope: string, sourceId = "atlas", endpoint = hashId(["https://brain.beta.example/mcp"])) =>
          tools
            .lookupBrain("beta", "get_page", { slug: PRIYA.slug }, undefined, {
              scope: scope as never,
              sourceId,
              endpoint,
            })
            .catch(String);
        refused.push(await lookup("channel:C2"));
        refused.push(await lookup("channel:C1", "company"));
        refused.push(await lookup("channel:C1", "atlas", "moved"));
        await sync(["V1"]);
        refused.push(await lookup("channel:C1"));
        await sync();
        beta.access.member = "linked-member";
        refused.push(await lookup("channel:C1"));
        beta.access.member = null;
        const foreign = gbrainAnswer({ results: [{ ...PRIYA, source_id: "foreign" }] });
        beta.failures.set("get_page", { ...foreign, _meta: { access: beta.access } });
        refused.push(await lookup("channel:C1"));
        const own = { results: [{ slug: "people/ok", source_id: "atlas" }] };
        const mixed = { content: [{ type: "text" as const, text: "projects/borealis" }], _meta: foreign._meta };
        beta.failures.set("get_page", { ...mixed, _meta: { access: beta.access } });
        refused.push(await lookup("channel:C1"));
        beta.failures.set("get_page", { ...mixed, structuredContent: own, _meta: { access: beta.access } });
        refused.push(await lookup("channel:C1"));
        beta.failures.clear();
      },
    ],
    room("C1", "atlas-room"),
  );
  assert.match(refused[0]!, /No brain is connected/);
  for (const moved of refused.slice(1, 3)) assert.match(moved, /isn't a tool of a brain connected/);
  assert.match(refused[3]!, /A room's brain answers only a member/);
  for (const unconfirmed of refused.slice(4, 7)) assert.match(unconfirmed, /invalid_scope_read/);
  assert.equal(refused[7], JSON.stringify({ results: [{ slug: "people/ok", source_id: "atlas" }] }));
  assert.doesNotMatch(refused.join("\n"), /priya-raman/);
  assert.deepEqual(sent().slice(before + 2), Array(4).fill(["get_page", "atlas", "U1"]));
  assert.deepEqual(
    [...new Set(beta.calls.map(({ tool }) => tool))].filter((tool) => !SCOPE_READ_LOOKUPS.has(tool)),
    ["memory_recall"],
  );

  const quiet = beta.calls.length;
  const guests = { publishMembers: [...members, { externalId: "V1", isExternalGuest: true }] };
  for (const request of [
    { conversation: { ...room("C1", "guest-room").conversation, ...guests } },
    { ...room("C1", "bot-room"), botActor: true },
    { ...room("C1", "ambient-room"), actor: { externalId: "system:ambient:default-org" } },
  ]) {
    const run = (await turn([page("brain.beta.atlas")], request))!;
    assert.deepEqual([servers(run), cards(run)], [[], []], JSON.stringify(request));
  }
  assert.equal(beta.calls.length, quiet);
});

test("the room lookups QM offers are exactly the tools the contract marks as scope reads, each with the source argument it declares", () => {
  const marked = (contract.personal_tools.tools as Array<{ name: string; scope_read?: boolean; input_schema: Row }>)
    .filter((tool) => tool.scope_read)
    .map(({ name, input_schema }) => [
      name,
      "source_id" in (input_schema.properties as Row) ? "source_id" : "source_ids",
    ]);
  assert.deepEqual([...SCOPE_READ_LOOKUPS].toSorted(), marked.toSorted());
});

test("the person's own DM gets each brain's read-only tools through the connector bridge, called as them with the arguments as sent and acting_user pinned to them", async (t) => {
  const { acme, turn } = await brainApp(t);
  const run = (await turn([
    { search: "whois" },
    {
      call: {
        server: "brain.acme",
        tool: "get_page",
        args: { slug: PRIYA.slug, include_deleted: true, acting_user: "U2" },
      },
    },
  ]))!;
  const listed = [...run.prompt.matchAll(/^ {2}- (\w+)/gm)].map(([, name]) => name);
  assert.deepEqual(listed.toSorted(), LOOKUPS.toSorted());
  assert.match(run.prompt, /^- Acme brain \[brain\.acme\] /m);
  const found = JSON.parse(run.texts[0]!.split("\n\n")[0]!) as Row;
  assert.deepEqual(
    { server: found.server, tool: found.tool, parameters: found.parameters },
    {
      server: "brain.acme",
      tool: "whois",
      parameters: contract.personal_tools.tools.find(({ name }) => name === "whois")!.input_schema,
    },
  );
  assert.deepEqual(lookups(acme), [
    VOLUNTEER,
    { tool: "get_page", args: { slug: PRIYA.slug, include_deleted: true, acting_user: "U1" }, actor: "U1" },
  ]);
  assert.match(run.texts[1]!, /"include_deleted":true[\s\S]*\[gbrain degraded: embed_unavailable\] partial/);
  assert.doesNotMatch(run.texts[1]!, /morning meetings/);
});

test("turns without the person's authority in their own DM, and app-drawer chats, never list, find or call the brain's tools", async (t) => {
  const { acme, turn } = await brainApp(t);
  const others: Array<TurnExtra> = [
    { origin: { kind: "automation" }, botActor: true },
    {
      conversation: {
        kind: "group",
        threadRef: "G1",
        channelRef: "G1",
        isMpim: true,
        audience: [{ externalId: "U1" }, { externalId: "U2" }],
      },
    },
    { conversation: { kind: "channel", threadRef: "C1", channelRef: "C1" } },
    { actor: { externalId: "system:ambient:default-org" } },
    { botActor: true },
    { conversation: { kind: "dm", threadRef: "web:U1:app-edit:notes" } },
  ];
  for (const request of others) {
    const run = (await turn([{ search: "*" }, whois], request))!;
    assert.doesNotMatch(run.prompt, /\[brain\.acme\]/, JSON.stringify(request));
    assert.deepEqual(run.texts, ["[no connector tools]", "[no connector tools]"], JSON.stringify(request));
  }
  assert.equal(listings(acme), 0);
  assert.deepEqual(lookups(acme), []);
  assert.match((await turn([]))!.prompt, /\[brain\.acme\]/);
  assert.match((await turn([], { origin: { kind: "automation" } }))!.prompt, /\[brain\.acme\]/);
  assert.equal(listings(acme), 1);
});

test("with recall off, the person's own DM offers no brain tools and never asks the brain for them", async (t) => {
  const { acme, turn } = await brainApp(t, testConfig({ memoryRecall: "off" }));
  assert.deepEqual((await turn([{ search: "*" }, whois]))!.texts, ["[no connector tools]", "[no connector tools]"]);
  assert.equal(listings(acme), 0);
});

test("a brain sharing a connector's id is listed beside it, a tool whose cleaned name repeats is dropped, only the first brain carries the guidance, and optional intent is dropped", () => {
  const whoisTool = {
    name: "whois",
    description: "Who someone is",
    inputSchema: { type: "object", properties: { query: {}, intent: {} }, required: ["query"] },
  };
  const connector = connectorTool({ id: "acme", name: "Acme", readOnly: false }, {}, { ...whoisTool, name: "search" });
  const brains = ["acme", "team", "mine"].map((id) => ({
    id,
    scope: personalScope("U1"),
    endpoint: id,
    label: id,
    tools: [whoisTool, { ...whoisTool, name: "who.is" }, { ...whoisTool, name: "who_is" }],
  }));
  const listed = withBrainTools([connector], brains)!.map(({ name, serverAbout, inputSchema, brain }) => ({
    name,
    guided: Boolean(serverAbout),
    params: Object.keys(inputSchema.properties as Row),
    brain: Boolean(brain),
  }));
  assert.deepEqual(listed, [
    { name: "acme_search", guided: false, params: ["query"], brain: false },
    { name: "brain_acme_whois", guided: true, params: ["query"], brain: true },
    { name: "brain_acme_who_is", guided: true, params: ["query"], brain: true },
    { name: "brain_team_whois", guided: false, params: ["query"], brain: true },
    { name: "brain_team_who_is", guided: false, params: ["query"], brain: true },
    { name: "brain_mine_whois", guided: false, params: ["query"], brain: true },
    { name: "brain_mine_who_is", guided: false, params: ["query"], brain: true },
  ]);
});

test("a lookup checks the person, the live binding and the brain's read-only tools when it runs, and sends nothing otherwise", async (t) => {
  const { built, acme, beta, bind, turn } = await brainApp(t);
  const lookup = (tool: string, personAuthority?: boolean) =>
    built.memory.lookup!(personalScope("U1"), tool, {}, turnAuthority("U1", undefined, personAuthority), {
      audienceScopeId: personalScope("U1"),
    });
  await assert.rejects(lookup("acme:whois"), /^Error: \[brain_refused\] Only the person/);
  await assert.rejects(
    lookup("acme:memory_write", true),
    /^Error: \[brain_refused\] memory_write isn't a read-only tool/,
  );
  await bind("beta", "Beta brain");
  const run = (await turn(["revoke", whois, { call: { ...whois.call, server: "brain.beta" } }]))!;
  assert.match(run.texts[0]!, /^\[error\] \[brain_refused\] acme:whois isn't a tool of a brain connected/);
  assert.match(run.texts[1]!, /"tool":"whois"/);
  assert.deepEqual([lookups(acme), asks(beta, "whois").length], [[VOLUNTEER], 1]);
});

test("a lookup outlasts recall's timeout, and a refusal or failure answers with what to do next and the brain's own words", async (t) => {
  const { acme, bind, turn } = await brainApp(t);
  await bind("acme", "Acme brain", {}, 1_000);
  const refusal = (code: string) => ({
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify({ code, message: `refused with ${code}` }) }],
  });
  acme.failures.set("slow", 1_100);
  acme.failures.set("Nobody", refusal("actor_unlinked"));
  acme.failures.set("Unlisted", refusal("actor_not_attested"));
  acme.failures.set("Broken", { isError: true, content: [{ type: "text", text: "search index is rebuilding" }] });
  acme.failures.set("Malformed", refusal("invalid_params"));
  acme.failures.set("Withheld", {
    ...refusal("scope_denied"),
    isError: false,
    structuredContent: { code: "scope_denied" },
  });
  const warned = { _meta: { warnings: [{ code: "unknown_param", param: "colour" }], brain_hot_memory: HOT_MEMORY } };
  acme.failures.set("Warned", { content: [{ type: "text", text: "nothing found" }], ...warned });
  acme.failures.set("Unknown", { isError: true, content: [{ type: "text", text: "query needs words" }], ...warned });
  const ask = (query: string) => ({ call: { server: "brain.acme", tool: "query", args: { query } } });
  const asked = ["slow", "Nobody", "Unlisted", "Broken", "Malformed", "Withheld", "Warned", "Unknown"];
  const { texts } = (await turn(asked.map(ask)))!;
  assert.match(texts[0]!, /"query":"slow"/);
  assert.match(
    texts[1]!,
    /^\[error\] \[memory_provider_denied\] .*Link this member's QM principal id[\s\S]*refused with actor_unlinked/,
  );
  assert.match(
    texts[2]!,
    /^\[error\] \[memory_provider_denied\] Memory provider acme refused query \(actor_not_attested\).*attest query with --attest-ops[\s\S]*refused with actor_not_attested/,
  );
  assert.match(texts[3]!, /^\[error\] \[memory_provider_failed\][\s\S]*search index is rebuilding/);
  assert.match(
    texts[4]!,
    /Fix: Read acme's answer below: if it names the arguments, correct the call \(tool_search shows query's parameters\)[\s\S]*refused with invalid_params/,
  );
  assert.match(texts[5]!, /^\[error\] \[memory_provider_denied\] Memory provider acme refused query \(scope_denied\)/);
  assert.equal(texts[6], 'nothing found\nwarning: {"code":"unknown_param","param":"colour"}');
  assert.match(texts[7]!, /query needs words[\s\S]*\nwarning: \{"code":"unknown_param","param":"colour"\}\n```$/);
  for (const text of texts.slice(1, 6)) assert.equal(text.match(/refused with|rebuilding/g)?.length, 1, text);
});

test("strict posture holds a brain lookup for approval, and dangerous runs it", async (t) => {
  const { built, acme, turn } = await brainApp(t);
  await built.config.setSecurityPosture(personalScope("U1"), "strict");
  assert.match((await turn([whois]))!.texts[0]!, /Call again with `purpose`/, "a held call asks in the agent's words");
  const asked = { call: { ...whois.call, purpose: "Can I look up Priya Raman?" } };
  assert.match((await turn([asked]))!.texts[0]!, /needs human approval/);
  assert.deepEqual(lookups(acme), [VOLUNTEER, VOLUNTEER]);
  await built.config.setSecurityPosture(personalScope("U1"), "dangerous");
  assert.match((await turn([whois]))!.texts[0]!, /"query":"Priya Raman"/);
});

test("a brain card needs its switch and the binding's recall, and a revoked binding gets no call", async (t) => {
  const cases: Array<[Partial<Config>, Row | "revoke" | undefined, boolean, boolean]> = [
    [{ memoryCard: "off" }, undefined, true, true],
    [{}, { recall: false }, false, false],
    [{}, "revoke", false, false],
  ];
  for (const [config, change, recalled, offered] of cases) {
    const { acme, admin, bind, built, turn } = await brainApp(t, testConfig(config));
    if (change === "revoke") await admin("DELETE", "/v1/admin/memory-registry/bindings/acme");
    else if (change) await bind("acme", "Acme brain", change);
    await storeMembers(built.directory, U2);
    acme.pages.push(PAGE);
    const run = (await turn([], MENTION))!;
    assert.deepEqual(lookups(acme), [], JSON.stringify(config));
    assert.deepEqual([asks(acme, "memory_recall").length > 0, /\[brain\.acme\]/.test(run.prompt)], [recalled, offered]);
  }
});

test("a Slack mention reaches volunteer_context as the member's name in recall's 2,000 characters, and a brain that is late or answers malformed leaves the other brain's cards", async (t) => {
  const { acme, beta, bind, built, turn } = await brainApp(t);
  await bind("beta", "Beta brain", {}, 1_000);
  await storeMembers(built.directory, U2);
  acme.pages.push(PAGE);
  beta.pages.push(PAGE);
  beta.failures.set("volunteer_context", 1_100);
  const text = `${MENTION.text} ${"x".repeat(2_100)}`;
  assert.deepEqual(cards(await turn([], { text })), [WIDGET]);
  const { window } = asks(acme, "volunteer_context")[0]!.args;
  assert.deepEqual([String(window).length, String(window).startsWith("Lunch with @Priya Raman? x")], [2_000, true]);
  beta.failures.delete("volunteer_context");
  await bind("beta", "Beta brain");
  acme.failures.set("volunteer_context", gbrainAnswer({ pages: [{ slug: PAGE.slug }] }));
  assert.deepEqual(cards(await turn([], MENTION)), [WIDGET.replace("acme", "beta")]);
});

test("a card shows once per retained context, again after an interrupted turn, compaction or a re-pointed brain, and is taken back with its binding", async (t) => {
  const { acme, admin, built, turn } = await brainApp(t);
  acme.pages.push(PAGE);
  const ask = { conversation: { kind: "dm" as const, threadRef: "dm:U1:cards" } };
  assert.deepEqual(cards(await turn(["crash"], ask)), [WIDGET]);
  assert.deepEqual(cards(await turn([], ask)), [WIDGET]);
  acme.pages.push({ ...PAGE, slug: "companies/acme" });
  assert.deepEqual(cards(await turn([], ask)), ["acme:default:companies/acme — Widget Co"]);
  const { id } = (await built.sessions.getByThread(ask.conversation.threadRef))!;
  const throughSeq = (await built.sessions.getItems(id)).at(-1)!.seq;
  await built.sessions.append({ sessionId: id }, { kind: "ContextCompaction", throughSeq, text: "recap" });
  assert.equal(cards(await turn([], ask)).length, 2);
  await admin("PUT", "/v1/admin/memory-registry/brains/acme", {
    url: "https://brain.moved.example/mcp",
    clientSecret: "brain-secret",
  });
  assert.equal(cards(await turn([], ask)).length, 2);
  assert.deepEqual(
    asks(acme, "volunteer_context").map(({ args }) => args.prior_context),
    [undefined, undefined, WIDGET.split(" ")[0], undefined, undefined],
  );
  await admin("DELETE", "/v1/admin/memory-registry/bindings/acme");
  assert.match((await turn([], ask))!.environment!, /no longer included/);
});

test("the same page in two brains gives two cards in one 1,200-character block, and each brain hears only its own refs", async (t) => {
  const { acme, beta, bind, turn } = await brainApp(t);
  await bind("beta", "Beta brain");
  const long = (slug: string) => ({ ...PAGE, slug, display: "d".repeat(300) });
  acme.pages.push(long("notes/a"), long("notes/b"));
  beta.pages.push(long("notes/a"), long("notes/b"));
  const conversation = { kind: "dm" as const, threadRef: "dm:U1:two" };
  const run = await turn([], { conversation });
  const block = run!.environment!.match(/## What you remember\n[\s\S]*?(### Brain cards\n[\s\S]*?\n```)$/m)![1]!;
  assert.ok(block.length <= 1_200, `${block.length} characters`);
  assert.deepEqual(
    cards(run).map((card) => card.split(" — ")[0]),
    ["acme:default:notes/a", "acme:default:notes/b", "beta:default:notes/a"],
  );
  await turn([], { conversation });
  assert.deepEqual(
    [acme, beta].map((brain) => asks(brain, "volunteer_context").at(-1)!.args.prior_context),
    ["acme:default:notes/a\nacme:default:notes/b", "beta:default:notes/a"],
  );
});
