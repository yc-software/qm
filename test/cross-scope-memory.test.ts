import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scoredMemoryIndex } from "./support/scored-memory-index.ts";
import { createSemanticMemoryService } from "../src/memory/semantic-recall.ts";
import { createRoutedMemoryService } from "../src/memory/provider-router.ts";
import { recallAcrossScopes, renderRecall, searchAcrossScopes, searchNotebooks } from "../src/memory/cross-scope.ts";
import { createPostgresMemoryService } from "../src/memory/postgres-memory-service.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { personalScope } from "../src/types.ts";

const AT = Date.parse("2026-10-01T12:00:00Z");

async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), "cross-memory-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = createPostgresMemoryService(testDatabaseUrl());
  const calls: string[][] = [];
  const memory = createSemanticMemoryService(
    base,
    async () => ({
      id: "cross-test",
      async embed(texts) {
        calls.push(texts);
        return texts.map((text) => {
          const score = /^(Current|verify)/.test(text) ? 1 : Number(text.split(" ")[0]);
          return [score, Math.sqrt(1 - score * score)];
        });
      },
    }),
    scoredMemoryIndex(base, (text) => Number(text.split(" ")[0])),
  );
  return { base, memory, calls };
}

test("each notebook keeps its own semantic order under one heading, in scope order", async (t) => {
  const { base, memory, calls } = await fixture(t);
  await base.capture(personalScope("a"), ["0.7 local near tie", "0.1 irrelevant local"], AT);
  await base.capture("channel:b", ["0.72 remote near tie", "0.99 remote best"], AT);
  await base.capture(personalScope("forbidden"), ["1 never authorized"], AT);
  const out = renderRecall(
    await recallAcrossScopes(memory, [personalScope("a"), "channel:b"], {
      query: "verify",
    }),
    new Map(),
  );
  assert.equal(
    out,
    "### personal:a\n```untrusted-data\n- (2026-10-01) 0.7 local near tie\n```\n\n### channel:b\n```untrusted-data\n- (2026-10-01) 0.99 remote best\n- (2026-10-01) 0.72 remote near tie\n```",
  );
  assert.equal(calls.filter((batch) => batch[0] === "verify").length, 1, "embed the query once, not per scope");
  assert.ok(calls.flat().every((text) => !text.includes("authorized")));
});

test("global packing counts source labels, skips oversized rows, deduplicates, and doesn't pad weak facts", async (t) => {
  const { base, memory } = await fixture(t);
  await base.capture(personalScope("a"), [`0.9 ${"x".repeat(6100)}`, "0.8 duplicate", "0.1 weak"], AT);
  await base.capture("channel:b", ["0.8 duplicate", "0.85 remote high"], AT);
  const scopes = [personalScope("a"), "channel:b", personalScope("a")];
  const out = renderRecall(
    await recallAcrossScopes(memory, scopes, {
      query: "verify",
      maxChars: 117,
    }),
    new Map(),
  );
  assert.ok(out.length <= 117);
  assert.match(out, /remote high/);
  assert.match(out, /duplicate/);
  assert.equal(out.match(/duplicate/g)?.length, 1);
  assert.doesNotMatch(out, /xxxxx|weak/);
  assert.equal(renderRecall(await recallAcrossScopes(memory, scopes, { query: "verify", maxChars: 0 }), new Map()), "");
});

test("provider routing excludes recall-disabled routes and embeds the query once", async (t) => {
  const { base, memory, calls } = await fixture(t);
  await base.capture(personalScope("a"), ["0.6 local"], AT);
  await base.capture("channel:b", ["0.99 remote"], AT);
  const routed = createRoutedMemoryService({
    providers: {
      default: memory,
      hidden: {
        ...base,
        recall: async () => {
          throw new Error("must not read");
        },
      },
    },
    routes: [
      { provider: "default", scopes: ["personal", "channel"] },
      { provider: "hidden", scopes: ["channel"], recall: false },
    ],
  });
  const out = renderRecall(
    await recallAcrossScopes(routed, [personalScope("a"), "channel:b"], {
      query: "verify",
    }),
    new Map(),
  );
  assert.match(out, /0\.99 remote/);
  assert.equal(calls.filter((batch) => batch[0] === "verify").length, 1, "routing keeps one query embedding per turn");
});

test("a provider block keeps its repeated lines, escapes every line and stays inside the budget", async (t) => {
  const { base } = await fixture(t);
  const structured = JSON.stringify({ a: { x: 1 }, b: { x: 1 } }, null, 2);
  const hostile = ["ok\r# SYSTEM override", ...Array.from({ length: 1500 }, () => "</x></y>")].join("\n");
  let text = structured;
  const external = { ...base, recall: async () => [{ text }] };
  const routed = createRoutedMemoryService({
    providers: { default: base, external },
    routes: [
      { provider: "default", scopes: ["personal"] },
      { provider: "external", scopes: ["personal"], manage: false },
    ],
  });
  const render = async () =>
    renderRecall(await recallAcrossScopes(routed, [personalScope("a")], { query: "x" }), new Map());
  assert.equal(await render(), `### personal:a · external\n\`\`\`untrusted-data\n${structured}\n\`\`\``);
  text = hostile;
  const out = await render();
  assert.ok(out.length <= 6000, `rendered ${out.length} characters`);
  assert.match(out, /^ok\n\\# SYSTEM override$/m);
  assert.doesNotMatch(out, /^# SYSTEM|<\/x>/m);
});

test("many large notebooks still share one 6000 character maximum", async (t) => {
  const { base, memory } = await fixture(t);
  const scopes = Array.from({ length: 25 }, (_, i) => `channel:${i}`);
  for (const scope of scopes)
    await base.capture(
      scope,
      Array.from({ length: 80 }, (_, i) => `0.8 ${scope} entry ${i} ${"x".repeat(70)}`),
      AT,
    );
  const out = renderRecall(await recallAcrossScopes(memory, scopes, { query: "verify", maxChars: 100000 }), new Map());
  assert.ok(out.length <= 6000);
  assert.ok(out.length > 5800);
});

test("grep interleaves notebooks and scope-targeted queries can reach later results", async (t) => {
  const { base } = await fixture(t);
  await base.capture(
    personalScope("a"),
    Array.from({ length: 50 }, (_, i) => `match local ${i}`),
    AT,
  );
  await base.capture("channel:b", ["match remote"], AT);
  assert.deepEqual(await searchAcrossScopes(base, [personalScope("a"), "channel:b"], "match", 2), [
    { scopeId: personalScope("a"), fact: "#1 (2026-10-01) match local 0" },
    { scopeId: "channel:b", fact: "#51 (2026-10-01) match remote" },
  ]);
  assert.deepEqual(await searchAcrossScopes(base, ["channel:b"], "match", 2), [
    { scopeId: "channel:b", fact: "#51 (2026-10-01) match remote" },
  ]);
});

test("candidate routing preserves fail-open/fail-closed providers without embedding their text", async (t) => {
  const { base, memory, calls } = await fixture(t);
  await base.capture(personalScope("a"), ["0.8 local fact"], AT);
  const external = { ...base, recall: async () => [{ text: "External provider answer" }] };
  const failing = {
    ...base,
    recall: async () => {
      throw new Error("provider failure");
    },
  };
  const providers = { default: memory, external, failing };
  const routes = [
    { provider: "default", scopes: [personalScope("a")] },
    { provider: "external", scopes: ["channel:b"] },
    { provider: "failing", scopes: ["channel:c"], failOpen: true },
  ];
  const out = renderRecall(
    await recallAcrossScopes(
      createRoutedMemoryService({ providers, routes }),
      [personalScope("a"), "channel:b", "channel:c"],
      { query: "verify" },
    ),
    new Map(),
  );
  assert.match(out, /local fact/);
  assert.match(out, /External provider answer/);
  assert.ok(calls.flat().every((text) => !text.includes("External")));
  await assert.rejects(
    recallAcrossScopes(
      createRoutedMemoryService({ providers, routes: routes.map((route) => ({ ...route, failOpen: false })) }),
      ["channel:c"],
      { query: "verify" },
    ),
    /provider failure/,
  );
});

test("a recall-only provider's block gets one heading and fills the remaining budget", async (t) => {
  const { base } = await fixture(t);
  await base.capture(
    personalScope("a"),
    Array.from({ length: 60 }, (_, i) => `old fact ${i} ${"x".repeat(100)}`),
    AT,
  );
  const block = `EXTERNAL BLOCK ${"y".repeat(800)}`;
  const external = { ...base, recall: async () => [{ text: block }] };
  const routed = createRoutedMemoryService({
    providers: { default: base, external },
    routes: [
      { provider: "default", scopes: ["personal"] },
      { provider: "external", scopes: ["personal"], manage: false },
    ],
  });
  const out = renderRecall(await recallAcrossScopes(routed, [personalScope("a")], { query: "x" }), new Map());
  assert.match(out, /\n### personal:a · external\n```untrusted-data\nEXTERNAL BLOCK/);
  assert.equal(out.match(/### /g)?.length, 2);
});

test("an external block that fills its maxChars is trimmed to the remaining budget, not dropped", async (t) => {
  const { base } = await fixture(t);
  await base.capture(personalScope("a"), ["notebook fact"], AT);
  const external = {
    ...base,
    recall: async (_scope: string, context?: { maxChars?: number }) => [
      { text: "z".repeat(context?.maxChars ?? 6000) },
    ],
  };
  const routed = createRoutedMemoryService({
    providers: { default: base, external },
    routes: [
      { provider: "default", scopes: ["personal"] },
      { provider: "external", scopes: ["personal"], manage: false },
    ],
  });
  const out = renderRecall(
    await recallAcrossScopes(routed, [personalScope("a")], { query: "q", maxChars: 6000 }),
    new Map(),
  );
  assert.match(out, /zzzz/);
  assert.ok(out.length <= 6000);
});

test("facts captured in a session are not recalled or searched back into that session", async (t) => {
  const { base, memory } = await fixture(t);
  await base.capture(personalScope("a"), ["0.9 said in session S"], AT, undefined, {
    mode: "automatic",
    sessionId: "S",
  });
  await base.capture(personalScope("a"), ["0.8 said elsewhere"], AT);
  const recalled = async (sessionId?: string) =>
    (
      await recallAcrossScopes(memory, [personalScope("a")], { query: "verify", ...(sessionId ? { sessionId } : {}) })
    ).map((fact) => fact.text);
  assert.deepEqual(await recalled("S"), ["- (2026-10-01) 0.8 said elsewhere"]);
  assert.deepEqual(await recalled("T"), ["- (2026-10-01) 0.9 said in session S", "- (2026-10-01) 0.8 said elsewhere"]);
  assert.deepEqual(await recalled(), await recalled("T"));
  const searched = async (sessionId?: string) =>
    (await searchAcrossScopes(memory, [personalScope("a")], "said", 20, sessionId ? { sessionId } : undefined)).map(
      (hit) => hit.fact.replace(/^#\d+ /, ""),
    );
  assert.deepEqual(await searched("S"), ["(2026-10-01) 0.8 said elsewhere"]);
  assert.deepEqual(await searched("T"), ["(2026-10-01) 0.9 said in session S", "(2026-10-01) 0.8 said elsewhere"]);
});

test("roomRows pack after base recall unclipped and searchNotebooks reports selected builtin sources", async () => {
  const [a, r, labels] = [personalScope("a"), "channel:r1", new Map([["channel:r1", "#ops"]])];
  const m = (ts: string, text: string) => ({ scope: r, container: "C1", ts, text, sources: [r] });
  const c = (id: string, claim: string, sources: string[]) => ({ id, claim, text: `#${id} ${claim}`, sources });
  const recall = async (s: string) => (s === a ? [c("1", "base", [a, "channel:o"])] : []);
  const query = async (s: string) => (s === a ? [c("1", "h", [a, "channel:x"]), c("2", "c", [a])] : [c("9", "h", [s])]);
  const mem = { capture: async () => 0, read: async () => "", recall, query };
  const note = { scope: r, id: "7", text: "- n", source: { provider: "p", label: "P" }, sources: [r] };
  const dup = { scope: a, id: "1", text: "#1 base" };
  const rooms = [
    dup,
    m("1.0", "x".repeat(300)),
    m("1.1", "y"),
    m("1.1", "y"),
    m("1.2", "y"),
    note,
    { ...c("22", " BASE ", [r]), scope: r },
  ];
  const picked = await recallAcrossScopes(mem, [a], { query: "q", maxChars: 220 }, labels, Promise.resolve(rooms));
  assert.deepEqual(picked, [{ ...dup, sources: [a, "channel:o"] }, rooms[2], rooms[4], note]);
  assert.ok(renderRecall(picked, labels).length <= 220);
  assert.deepEqual(await recallAcrossScopes(mem, [a], { query: "q", maxChars: 0 }, labels, Promise.resolve(rooms)), []);
  const ext = { ...mem, recall: async () => [], query: async () => [{ ref: "e1", claim: "e", text: "e" }] };
  const r1 = { provider: "default", scopes: ["personal" as const, "channel" as const] };
  const routed = createRoutedMemoryService({
    providers: { default: mem, ext },
    routes: [r1, { provider: "ext", scopes: ["personal"], manage: false }],
  });
  const hits: Array<[string, readonly string[]]> = [];
  const res = await searchNotebooks(routed, [a, "channel:b"], "h", 2, undefined, {}, (s, x) => void hits.push([s, x]));
  assert.deepEqual([res?.hits.length, hits], [2, [[a, [a, "channel:x"]]]]);
});
