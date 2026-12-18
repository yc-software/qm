import { test } from "node:test";
import assert from "node:assert/strict";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Errors } from "typebox/value";
import { installPrincipalLinks } from "../src/directory/person.ts";
import { queryFacts, type MemoryProviderOutcome, type MemoryService } from "../src/memory/memory-service.ts";
import type { MemoryFact } from "../src/memory/facts.ts";
import { parseMemoryProviderConfig } from "../src/memory/provider-config.ts";
import { createRegistryMemoryService } from "../src/memory/registry-memory.ts";
import { forgetFacts, withProviders, writeFacts } from "../src/memory/provider-outcome.ts";
import { EMPTY_MEMORY_REGISTRY, putBinding, putBrain, type MemoryRegistry } from "../src/memory/registry.ts";
import { createPerTurnStrategy } from "../src/memory/strategies/per-turn.ts";
import { recallAcrossScopes, searchNotebooks } from "../src/memory/cross-scope.ts";
import { memoryRecallQuery } from "../src/memory/semantic-recall.ts";
import { type NewItem, storedItem } from "../src/sessions/items.ts";
import { contract, contractListing, contractTools } from "./support/gbrain-contract.ts";
import { routedTo, startMcpTestServer } from "./support/mcp-test-server.ts";
import { emptyMemoryRegistry } from "./support/memory-registry.ts";

const recipe: { providers: Array<Record<string, unknown>>; routes: unknown[] } = {
  providers: [
    {
      id: "gbrain",
      type: "mcp",
      url: "https://gbrain.acme.example",
      attestActor: true,
      timeoutMs: 3000,
      read: {
        tool: "memory_recall",
        clientIdEnv: "GBRAIN_RO_CLIENT_ID",
        clientSecretEnv: "GBRAIN_RO_CLIENT_SECRET",
        maxCharsArg: "max_chars",
      },
      write: {
        tool: "memory_write",
        clientIdEnv: "GBRAIN_RW_CLIENT_ID",
        clientSecretEnv: "GBRAIN_RW_CLIENT_SECRET",
        factsArg: "facts",
        idempotencyArg: "idempotency_key",
      },
    },
  ],
  routes: [
    {
      provider: "default",
      scopes: ["personal", "channel", "group", "team", "org", "persona"],
      capture: "automatic",
    },
    { provider: "gbrain", scopes: ["personal"], capture: "explicit", manage: false, failOpen: true, label: "gbrain" },
  ],
};

const SECRETS = {
  GBRAIN_RO_CLIENT_ID: "ro",
  GBRAIN_RO_CLIENT_SECRET: "x",
  GBRAIN_RW_CLIENT_ID: "rw",
  GBRAIN_RW_CLIENT_SECRET: "y",
};
const JORDAN = "personal:U0JORDAN";

interface Call {
  name: string;
  args: Record<string, unknown>;
  actor?: string;
}

async function gbrain(
  t: { after(fn: () => Promise<void>): void },
  answer: (name: string, args: Record<string, unknown>) => CallToolResult,
  routes = recipe.routes,
  record: MemoryRegistry | null = null,
) {
  installPrincipalLinks({
    canonical: (key) => (key === "jordan@acme.example" || key === "U0JORDAN" ? "U0JORDAN" : undefined),
    aliases: () => [],
    userId: () => undefined,
    claim: () => {},
  });
  t.after(async () => installPrincipalLinks(null));
  const calls: Call[] = [];
  const server = await startMcpTestServer(t, {
    tools: contractListing,
    clients: { ro: "x", rw: "y" },
    stateless: true,
    json: true,
    call: (name, args, _authorization, actor) => {
      calls.push({ name, args, ...(actor ? { actor } : {}) });
      return answer(name, args);
    },
  });
  const notebookWrites: string[] = [];
  const stored = new Map<string, MemoryFact[]>();
  const notebook: MemoryService = {
    async recall() {
      return [{ text: "notebook fact" }];
    },
    async capture(scope, facts) {
      notebookWrites.push(...facts);
      const list = stored.get(scope) ?? [];
      for (const text of facts)
        list.push({
          id: String(list.length + 1),
          text,
          createdAt: 1,
          updatedAt: 1,
          sensitivity: "ordinary",
          sources: [],
          sourceUnknown: false,
        });
      stored.set(scope, list);
      return facts.length;
    },
    async query(scope, q, limit = 20) {
      return queryFacts(stored.get(scope) ?? [], q, limit);
    },
    async read() {
      return "";
    },
    async facts() {
      return [];
    },
  };
  const memory = createRegistryMemoryService({
    registry: { ...emptyMemoryRegistry, current: async () => ({ version: "1", record }) },
    registryFetch: routedTo(server.url),
    defaultMemory: notebook,
    overlay: parseMemoryProviderConfig(
      JSON.stringify({ ...recipe, routes, providers: [{ ...recipe.providers[0], url: server.url }] }),
      SECRETS,
    ),
    onError: () => {},
  });
  return { server, calls, memory, notebookWrites };
}

function violations({ name, args }: Call): string[] {
  const tool = contractTools.find((entry) => entry.name === name);
  if (!tool) return [`${name} is not a contract tool`];
  const undeclared = tool.mutating ? Object.keys(args).filter((key) => !(key in tool.input_schema.properties)) : [];
  return [
    ...[...Errors(tool.input_schema, args)].map(({ instancePath, message }) => `${name}${instancePath} ${message}`),
    ...undeclared.map((key) => `${name}/${key} is not declared, and gbrain refuses unknown arguments to a write`),
  ];
}

const gbrainOutcomes = (outcomes: readonly MemoryProviderOutcome[]) =>
  outcomes
    .filter(({ provider }) => provider === "gbrain")
    .map(({ outcome, code }) => (code ? `${outcome}:${code}` : outcome));
const recallLines = (facts: Array<{ text: string; date: string; kind: string }>) =>
  facts.map(({ text, date, kind }) => `- ${text} (${date}; ${kind})`).join("\n");
const committed = (n: number, requestId: string): CallToolResult => ({
  content: [{ type: "text", text: contract.memory_write.committed.content.replace("<N>", String(n)) }],
  structuredContent: { status: "committed", request_id: requestId, fact_ids: ["43"] },
});
const refusal = (code: string, reason?: string): CallToolResult => {
  const { summary } = contract.errors.codes.find((entry) => entry.code === code) ?? { summary: "" };
  const error = { code, message: summary, ...(reason ? { reason } : {}) };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ ...error, suggestion: "" }) }],
    structuredContent: { error },
  };
};

test("the gbrain recipe keeps the notebook first everywhere and sends only personal turns to gbrain", async (t) => {
  const facts = [{ id: "41", text: "Prefers aisle seats", date: "2026-10-30", kind: "preference" }];
  const { calls, memory, notebookWrites } = await gbrain(t, (name) =>
    name === "memory_recall"
      ? { content: [{ type: "text", text: recallLines(facts) }], structuredContent: { facts, truncated: false } }
      : committed(1, "8c1f7a0e-0000-5000-8000-000000000001"),
  );

  const answered: Record<string, string[]> = {};
  for (const scope of ["personal:U0JORDAN", "channel:C0ROOM", "group:G0CREW", "team:T0ACME", "org:acme"]) {
    const { outcomes } = await withProviders("search", (report) =>
      memory.recall(scope, { query: "seats", actorId: "U0JORDAN", audienceScopeId: scope, maxChars: 6000, report }),
    );
    answered[scope] = outcomes.map(({ provider, scope: answeredScope }) => `${provider}@${answeredScope}`).sort();
  }
  assert.deepEqual(answered, {
    "personal:U0JORDAN": ["default@personal:U0JORDAN", "gbrain@personal:U0JORDAN"],
    "channel:C0ROOM": ["default@channel:C0ROOM"],
    "group:G0CREW": ["default@group:G0CREW"],
    "team:T0ACME": ["default@team:T0ACME"],
    "org:acme": ["default@org:acme"],
  });

  await memory.capture(
    JORDAN,
    ["Prefers window seats"],
    1,
    { actorId: "U0JORDAN", context: "conversation" },
    { mode: "automatic", audienceScopeId: JORDAN },
  );
  assert.deepEqual(notebookWrites, ["Prefers window seats"]);
  assert.deepEqual(
    calls.map(({ name }) => name),
    ["memory_recall"],
  );
});

test("QM's gbrain requests satisfy the vendored contract's tools and actor rules", async (t) => {
  const { server, calls, memory } = await gbrain(t, (name) =>
    name === "memory_recall"
      ? { content: [{ type: "text", text: "" }], structuredContent: { facts: [], truncated: false } }
      : committed(1, "8c1f7a0e-0000-5000-8000-000000000002"),
  );
  const by = { actorId: "jordan@acme.example", context: "conversation" as const };
  const context = { mode: "explicit" as const, audienceScopeId: JORDAN, conversationScopeId: JORDAN };
  await withProviders("search", (report) =>
    memory.recall(JORDAN, {
      query: "seats",
      actorId: "jordan@acme.example",
      audienceScopeId: JORDAN,
      maxChars: 6000,
      report,
    }),
  );
  await writeFacts(memory, JORDAN, ["Prefers aisle seats", "Takes notes by hand"], by, context, "run-1");
  await writeFacts(memory, JORDAN, ["Prefers aisle seats", "Takes notes by hand"], by, context, "run-1");
  await writeFacts(memory, JORDAN, ["Prefers aisle seats", "Takes notes by hand"], by, context, undefined);

  const [recall, ...writes] = calls;
  assert.deepEqual(calls.flatMap(violations), []);
  assert.equal(recall?.name, "memory_recall");
  const maxChars = Number(recall?.args.max_chars);
  const { min, max } = contract.memory_recall.limits.max_chars;
  assert.ok(maxChars >= min && maxChars <= max, `max_chars ${maxChars} is outside ${min}-${max}`);

  assert.deepEqual(
    calls.map(({ actor, args }) => [actor, args[contract.actor.argument]]),
    Array(4).fill(["U0JORDAN", "U0JORDAN"]),
  );
  const sent = server.requests.filter(({ rpc }) => rpc).map(({ actor }) => actor);
  assert.deepEqual(new Set(sent), new Set(["U0JORDAN"]));
  for (const actor of sent) assert.match(String(actor), new RegExp(contract.actor.actor_id.pattern));
  assert.deepEqual(
    server.requests.filter(({ method }) => method === "DELETE"),
    [],
  );

  const { limits } = contract.memory_write;
  const keys = writes.map(({ args }) => String(args.idempotency_key));
  for (const key of keys) assert.match(key, new RegExp(limits.idempotency_key.pattern));
  assert.equal(keys[1], keys[0]);
  assert.notEqual(keys[2], keys[0]);
  for (const { args } of writes) {
    const facts = args.facts as Array<{ fact: string; provenance: string }>;
    assert.ok(facts.length >= limits.facts.min && facts.length <= limits.facts.max);
    assert.deepEqual(
      facts.map(({ fact }) => fact),
      ["Prefers aisle seats", "Takes notes by hand"],
    );
    for (const { provenance } of facts) {
      assert.ok(provenance.length >= 1 && provenance.length <= limits.provenance_chars);
      assert.doesNotMatch(provenance, /[\u0000-\u001f\u007f-\u009f\u2028\u2029]|^qm:/i);
    }
  }
});

test("gbrain's answers and refusals become the outcomes the contract classes them as", async (t) => {
  const facts = [
    { id: "41", text: "Prefers aisle seats", date: "2026-10-30", kind: "preference", arm: "own", own_page: true },
    { id: "42", text: "Takes notes by hand", date: "2026-10-31", kind: "commitment", arm: "ranked", own_page: false },
  ];
  let answer: CallToolResult = { content: [] };
  const { memory } = await gbrain(t, () => answer);
  const recall = async (result: CallToolResult) => {
    answer = result;
    const { value, outcomes } = await withProviders("search", (report) =>
      memory.recall(JORDAN, { query: "seats", actorId: "U0JORDAN", audienceScopeId: JORDAN, maxChars: 6000, report }),
    );
    const rows = (value ?? []).filter(({ source }) => source?.provider === "gbrain").map(({ text }) => text);
    return { outcome: gbrainOutcomes(outcomes).join(","), rows };
  };

  assert.deepEqual(
    await recall({
      content: [{ type: "text", text: recallLines(facts) }],
      structuredContent: { facts, truncated: false },
    }),
    { outcome: "ok", rows: facts.map(({ text, date, kind }) => `- (${date}; ${kind}) ${text}`) },
  );
  assert.deepEqual(
    await recall({ content: [{ type: "text", text: "" }], structuredContent: { facts: [], truncated: false } }),
    { outcome: "empty", rows: [] },
  );
  assert.deepEqual(await recall(contract.unlinked_recall), { outcome: "empty:actor_unlinked", rows: [] });

  const expected = (code: string, cls: string) => `${cls === "host_only" ? "denied" : "failed"}:${code}`;
  for (const { code, class: cls, reasons } of contract.errors.codes)
    for (const reason of reasons?.map((entry) => entry.reason) ?? [undefined])
      assert.deepEqual(
        await recall(refusal(code, reason)),
        { outcome: expected(code, cls), rows: [] },
        `${code}/${reason}`,
      );

  const write = async (result: CallToolResult) => {
    answer = result;
    const { outcomes } = await writeFacts(
      memory,
      JORDAN,
      ["Prefers aisle seats"],
      { actorId: "U0JORDAN", context: "conversation" },
      {
        mode: "explicit",
        audienceScopeId: JORDAN,
      },
      "run-1",
    );
    return gbrainOutcomes(outcomes).join(",");
  };
  assert.equal(await write(committed(1, "8c1f7a0e-0000-5000-8000-000000000003")), "committed");
  assert.equal(
    await write({
      content: [{ type: "text", text: contract.memory_write.pending.content.replace("<N>", "1").replace("<M>", "1") }],
      structuredContent: {
        status: "pending",
        request_id: "8c1f7a0e-0000-5000-8000-000000000004",
        fact_ids: [],
        pending_request_ids: ["8c1f7a0e-0000-5000-8000-000000000005"],
      },
    }),
    "pending",
  );
  for (const { code, class: cls } of contract.errors.codes)
    assert.equal(await write(refusal(code)), expected(code, cls), code);
});

const jordanRegistry = () => {
  const change = { actor: "admin", now: 1, overlayIds: new Set<string>(), key: emptyMemoryRegistry.key };
  const brain = { preset: "gbrain-v1", url: "https://brain.acme.example/mcp", clientId: "rw", clientSecret: "y" };
  return putBinding(
    putBrain(EMPTY_MEMORY_REGISTRY, "jordan-brain", { ...brain, label: "Jordan's brain" }, change),
    "jordan",
    { brain: "jordan-brain", scope: JORDAN, capture: "explicit" },
    change,
  );
};

test("a registry gbrain brain forgets a member's fact with the contract's forget_fact, and an unfinished one is pending", async (t) => {
  const record = jordanRegistry();
  const { calls, memory } = await gbrain(
    t,
    (_name, args) => ({
      content: [],
      structuredContent: { id: args.id, request_id: args.request_id, state: args.id === 41 ? "committed" : "running" },
    }),
    [],
    record,
  );
  const forgot = await forgetFacts(
    memory,
    JORDAN,
    ["jordan-brain:41", "jordan-brain:42"],
    { actorId: "U0JORDAN", context: "conversation", personAuthority: true },
    { audienceScopeId: JORDAN },
    "session:call",
  );
  assert.deepEqual(
    forgot.outcomes.map(({ ref, outcome, code }) => `${ref} ${outcome}${code ? ` ${code}` : ""}`),
    ["jordan-brain:41 committed", "jordan-brain:42 pending running"],
  );
  assert.deepEqual(
    calls.map(({ name }) => name),
    ["forget_fact", "forget_fact"],
  );
  assert.deepEqual(calls.flatMap(violations), []);
  assert.ok(calls.every(({ actor }) => actor === "U0JORDAN"));
});

test("a registry gbrain brain recalls the conversation page that answers a member when no saved fact does", async (t) => {
  const record = jordanRegistry();
  const page = { source_id: "default", slug: "conversations/sessions/billing", title: "Billing outage", score: 0.8 };
  const results = [
    { result_type: "fact", fact_id: "9", source_id: "default", title: "", chunk_text: "Likes tea", score: 0.9 },
    { ...page, chunk_text: "Pool sizing:\nWe settled on a pool max of 37 for billing-sync." },
  ];
  let pages: CallToolResult = { content: [], structuredContent: { results } };
  const facts = {
    content: [],
    structuredContent: { facts: [{ id: "1", text: "Prefers short replies" }], truncated: false },
  };
  const { calls, memory } = await gbrain(t, (name) => (name === "query" ? pages : facts), [], record);
  const message = "What pool max did we settle on for billing-sync?";
  const recall = (audienceScopeId: string, maxChars = 6000) =>
    recallAcrossScopes(memory, [JORDAN], {
      query: message,
      input: message,
      actorId: "U0JORDAN",
      audienceScopeId,
      maxChars,
    });
  const brainRows = async (maxChars?: number) =>
    (await recall(JORDAN, maxChars))
      .filter(({ source }) => source?.provider === "jordan-brain")
      .map(({ text }) => text);
  assert.deepEqual(await brainRows(), [
    "- Prefers short replies",
    "- default:conversations/sessions/billing — Pool sizing: We settled on a pool max of 37 for billing-sync.",
  ]);
  await recall("channel:C0ROOM");
  assert.deepEqual(calls.map(({ name, args, actor }) => [name, args.query, actor]).sort(), [
    ["memory_recall", message, "U0JORDAN"],
    ["query", message, "U0JORDAN"],
  ]);
  assert.deepEqual(calls.find(({ name }) => name === "query")?.args, { query: message, return_unit: "chunk" });
  assert.deepEqual(calls.flatMap(violations), []);
  assert.deepEqual(await brainRows(160), ["- Prefers short replies"]);
  pages = refusal("actor_not_attested");
  assert.deepEqual(await brainRows(), ["- Prefers short replies"]);
});

test("explicit gbrain search puts ranked query facts and pages first, dedupes by fact ID, and keeps recall unchanged", async (t) => {
  const row = (id: string, text: string, arm: "own" | "ranked", date?: string) => ({
    id,
    text,
    arm,
    own_page: arm === "own",
    ...(date ? { date, kind: "fact" } : {}),
  });
  const recents = Array.from({ length: 20 }, (_, i) => row(String(100 + i), `Recent ${i + 1}`, "own"));
  const ranked = [row("401", "Orchid launch", "ranked", "2026-11-10"), row("402", "Canary ramp", "ranked")];
  const queryRows = [
    { result_type: "fact", fact_id: "401", source_id: "default", title: "", chunk_text: "Orchid launch", score: 0.95 },
    { result_type: "fact", fact_id: "401", source_id: "default", title: "", chunk_text: "Orchid dup", score: 0.92 },
    { source_id: "default", slug: "s/orchid", title: "Orchid", chunk_text: "Orchid plan", score: 0.9 },
    { result_type: "fact", fact_id: "50", source_id: "default", title: "", chunk_text: "Beta rollout", score: 0.85 },
  ];
  let queryReply: CallToolResult = { content: [], structuredContent: { results: queryRows } };
  let facts = [...recents];
  const { calls, memory } = await gbrain(
    t,
    (name) => (name === "query" ? queryReply : { content: [], structuredContent: { facts, truncated: false } }),
    recipe.routes.slice(0, 1),
    jordanRegistry(),
  );
  await memory.capture("org:acme", ["Orchid org milestone", "Orchid org checklist"], 1, {
    actorId: "U0JORDAN",
    context: "conversation",
  });
  const ctx = { actorId: "U0JORDAN", audienceScopeId: JORDAN };
  const search = async (limit?: number, q = "Orchid", scopes: readonly (typeof JORDAN | "org:acme")[] = [JORDAN]) => {
    const { value, problems } = await withProviders("search", (report) =>
      searchNotebooks(memory, scopes, q, limit, undefined, { ...ctx, report }),
    );
    return { hits: value?.hits ?? [], problems: problems.map(({ code, provider }) => `${provider}:${code}`) };
  };
  const hits = async (limit?: number, q = "Orchid", scopes: readonly (typeof JORDAN | "org:acme")[] = [JORDAN]) =>
    (await search(limit, q, scopes)).hits;
  const p1 = "default:s/orchid — Orchid plan";
  assert.deepEqual(await hits(1), ["jordan-brain:401 Orchid launch"]);
  assert.equal(calls.find(({ name }) => name === "query")?.args.limit, 1);
  assert.deepEqual(await hits(), ["jordan-brain:401 Orchid launch", p1, "jordan-brain:50 Beta rollout"]);
  facts = [row("50", "Beta rollout", "own", "2026-12-12"), ...recents, ...ranked];
  const stamped401 = "jordan-brain:401 (2026-11-10; fact) Orchid launch";
  const stamped50 = "jordan-brain:50 (2026-12-12; fact) Beta rollout";
  assert.deepEqual(await hits(), [stamped401, p1, stamped50, "jordan-brain:402 Canary ramp"]);
  assert.deepEqual(await hits(3, "Orchid", [JORDAN, "org:acme"]), [
    `[${JORDAN}] ${stamped401}`,
    "[org:acme] #1 (1970-01-01) Orchid org milestone",
    `[${JORDAN}] ${p1}`,
  ]);
  queryReply = refusal("actor_not_attested");
  facts = [recents[0]!, row("51", "Orchid newest", "own"), recents[1]!, row("52", "Orchid older", "own"), ranked[0]!];
  const own1 = "jordan-brain:51 Orchid newest";
  const own2 = "jordan-brain:52 Orchid older";
  assert.deepEqual(await search(), { hits: [own1, own2, stamped401], problems: [] });
  assert.deepEqual([await hits(1), await hits(1, "Orchid older")], [[own1], [own2]]);
  facts = [...recents, ranked[0]!];
  assert.deepEqual(await hits(3, "Orchid", [JORDAN, "org:acme"]), [
    `[${JORDAN}] ${stamped401}`,
    "[org:acme] #1 (1970-01-01) Orchid org milestone",
    "[org:acme] #2 (1970-01-01) Orchid org checklist",
  ]);
  facts = [...recents];
  assert.deepEqual(await search(20, "Orchid"), { hits: [], problems: ["jordan-brain:memory_provider_denied"] });
  queryReply = { content: [], structuredContent: { results: [] } };
  assert.deepEqual(await search(20, "Missing"), { hits: [], problems: [] });
  queryReply = { content: [], structuredContent: { results: queryRows } };
  facts = [recents[0]!, row("51", "Orchid newest", "own")];
  const recalled = await recallAcrossScopes(memory, [JORDAN], { query: "Orchid", input: "Orchid", ...ctx });
  const brain = recalled.filter(({ source }) => source?.provider === "jordan-brain").map(({ text }) => text);
  assert.deepEqual(brain, ["- Recent 1", "- Orchid newest", `- ${p1}`]);
  const recallOnly = await gbrain(t, () => ({
    content: [],
    structuredContent: { facts: [row("61", "Paid time off is 20 days", "own")], truncated: false },
  }));
  const semantic = await withProviders("search", (report) =>
    searchNotebooks(recallOnly.memory, [JORDAN], "vacation allowance", 20, undefined, { ...ctx, report }),
  );
  assert.deepEqual(
    { hits: semantic.value?.hits, problems: semantic.problems },
    { hits: ["Paid time off is 20 days"], problems: [] },
  );
  assert.deepEqual(calls.flatMap(violations), []);
});

test("an attested gbrain write never speaks for anyone but the turn's member", async (t) => {
  const { calls, memory, notebookWrites } = await gbrain(t, () => committed(1, "8c1f7a0e-0000-5000-8000-000000000006"));
  const { outcomes } = await writeFacts(
    memory,
    "personal:U0ALICE",
    ["Onboarding: completed v1"],
    { actorId: "U0ADMIN", context: "admin" },
    { mode: "explicit" },
    undefined,
  );
  const system = await writeFacts(
    memory,
    "personal:U0ALICE",
    ["Channel history was missing"],
    { actorId: "system:channel:C0ROOM", context: "maintenance" },
    { mode: "explicit" },
    "run-2",
  );
  assert.deepEqual(calls, []);
  assert.deepEqual(notebookWrites, ["Onboarding: completed v1", "Channel history was missing"]);
  assert.deepEqual(gbrainOutcomes(outcomes), []);
  assert.deepEqual(gbrainOutcomes(system.outcomes), []);
});

test("a gbrain write's provenance stays within the contract's limit for a long sign-in", async (t) => {
  const { calls, memory } = await gbrain(t, () => committed(1, "8c1f7a0e-0000-5000-8000-000000000007"));
  const signIn = `${"x".repeat(250)}@acme.example`;
  installPrincipalLinks({
    canonical: (key) => (key === signIn || key === "U0JORDAN" ? "U0JORDAN" : undefined),
    aliases: () => [],
    userId: () => undefined,
    claim: () => {},
  });
  const scope = `personal:${signIn}` as const;
  const { outcomes } = await writeFacts(
    memory,
    scope,
    ["Prefers aisle seats"],
    { actorId: "U0JORDAN", context: "conversation" },
    { mode: "explicit", audienceScopeId: scope, conversationScopeId: scope },
    "run-3",
  );
  assert.deepEqual(gbrainOutcomes(outcomes), ["committed"]);
  assert.deepEqual(calls.flatMap(violations), []);
  const [fact] = calls[0]!.args.facts as Array<{ provenance: string }>;
  assert.equal(fact?.provenance, scope.slice(0, contract.memory_write.limits.provenance_chars));
});

test("automatic capture of more than 20 facts reaches gbrain as writes within the contract, each with its own key", async (t) => {
  const [notebookRoute, gbrainRoute] = recipe.routes as Array<Record<string, unknown>>;
  const { calls, memory, notebookWrites } = await gbrain(
    t,
    () => committed(20, "8c1f7a0e-0000-5000-8000-000000000008"),
    [notebookRoute, { ...gbrainRoute, capture: "automatic" }],
  );
  const facts = Array.from({ length: 45 }, (_, i) => `Prefers seat ${i + 1}`);
  const strategy = createPerTurnStrategy({
    agent: { oneShot: async () => JSON.stringify(facts.map((text) => ({ text, sensitivity: "ordinary" }))) },
    memory,
  });
  await strategy.onTurnEnd!({
    scopeId: JORDAN,
    actorId: "U0JORDAN",
    audienceScopeId: JORDAN,
    idempotencyKey: "run-4",
    input: "My seats",
    reply: "Noted",
  });

  const { limits } = contract.memory_write;
  assert.deepEqual(calls.flatMap(violations), []);
  const writes = calls.map(({ args }) => ({
    facts: (args.facts as Array<{ fact: string }>).map(({ fact }) => fact),
    key: String(args.idempotency_key),
  }));
  for (const write of writes) {
    assert.ok(write.facts.length >= limits.facts.min && write.facts.length <= limits.facts.max);
    assert.match(write.key, new RegExp(limits.idempotency_key.pattern));
  }
  assert.deepEqual(
    writes.flatMap((write) => write.facts),
    facts,
  );
  assert.equal(new Set(writes.map(({ key }) => key)).size, writes.length);
  assert.deepEqual(notebookWrites, facts);
});

test("a strict gbrain route that refuses a later batch still leaves every automatic fact in the notebook", async (t) => {
  const [notebookRoute, gbrainRoute] = recipe.routes as Array<Record<string, unknown>>;
  let writes = 0;
  const { memory, notebookWrites } = await gbrain(
    t,
    () => (++writes > 1 ? refusal("invalid_params") : committed(20, "8c1f7a0e-0000-5000-8000-000000000009")),
    [notebookRoute, { ...gbrainRoute, capture: "automatic", failOpen: false }],
  );
  const facts = Array.from({ length: 45 }, (_, i) => `Prefers seat ${i + 1}`);
  const strategy = createPerTurnStrategy({
    agent: { oneShot: async () => JSON.stringify(facts.map((text) => ({ text, sensitivity: "ordinary" }))) },
    memory,
  });
  await assert.rejects(
    strategy.onTurnEnd!({
      scopeId: JORDAN,
      actorId: "U0JORDAN",
      audienceScopeId: JORDAN,
      idempotencyKey: "run-5",
      input: "My seats",
      reply: "Noted",
    }),
    /invalid_params/,
  );
  assert.deepEqual(notebookWrites, facts);
});

test("a long conversation's recall asks gbrain with the member's message, within gbrain's question limit", async (t) => {
  const quartet = [{ id: "7", text: "Plays viola in a string quartet", date: "2026-11-02", kind: "fact" }];
  const { calls, memory } = await gbrain(t, (_name, args) => {
    const facts = String(args.query).trim().slice(0, 2000).includes("quartet") ? quartet : [];
    return { content: [{ type: "text", text: recallLines(facts) }], structuredContent: { facts, truncated: false } };
  });
  const entry = (item: NewItem) => storedItem(item, { sessionId: "s", seq: 1, createdAt: 1 });
  const dialogue = "We went through the quarterly plan, the hiring loop and the vendor renewal in detail. ".repeat(12);
  const history = [
    entry({ kind: "UserMessage", text: dialogue }),
    entry({ kind: "AgentMessage", text: dialogue }),
    entry({ kind: "UserMessage", text: dialogue }),
    entry({ kind: "AgentMessage", text: dialogue }),
  ];
  const message = "Which instrument do I play in my string quartet?";
  const recalled = await recallAcrossScopes(memory, [JORDAN], {
    query: memoryRecallQuery(message, history),
    input: message,
    actorId: "U0JORDAN",
    audienceScopeId: JORDAN,
    maxChars: 6000,
  });

  assert.deepEqual(
    calls.map(({ args }) => args.query),
    [message],
  );
  assert.ok(recalled.some(({ text }) => text.includes("Plays viola in a string quartet")));
});
