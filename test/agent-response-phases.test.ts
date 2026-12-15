import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { createAgent } from "../src/agent/agent-run.ts";
import { answersBeforeRecordedSteers } from "../src/agent/step-recorder.ts";
import type { AgentTurnInput } from "../src/agent/agent.ts";
import { completeChatRequest } from "../src/model/chat-completion.ts";
import { createModelRoutes } from "../src/model/model-route.ts";
import { storedItem } from "../src/sessions/items.ts";
import { replayRecordedSurfaceAnswer } from "../src/surfaces/surface-tools.ts";
import { turnPostKeys } from "../src/core/orchestrator/turn-helpers.ts";
import { createMockAgent } from "./support/mock-agent.ts";
import { buildApp, dm, noDefaultSandbox } from "./support/orchestrator-app.ts";
import { testConfig } from "./support/test-config.ts";

type Body = { input?: Array<Record<string, unknown>> };
type Output = Record<string, unknown>;
type Phase = "commentary" | "final_answer";
const out = (text: string) => [{ type: "output_text", text, annotations: [] }];
const msg = (id: string, text: string, phase?: Phase): Output => ({
  type: "message",
  id,
  role: "assistant",
  status: "completed",
  ...(phase ? { phase } : {}),
  content: out(text),
});
function sse(items: Output[]): Response {
  const ev: Output[] = [{ type: "response.created", response: { id: "resp" } }];
  items.forEach((item, i) => {
    const isMsg = item.type === "message";
    const stub = isMsg ? { ...item, content: [] } : { ...item, arguments: "" };
    ev.push({ type: "response.output_item.added", output_index: i, item: stub });
    if (isMsg) {
      const delta = (item.content as Array<{ text: string }>)[0]!.text;
      ev.push({ type: "response.content_part.added", output_index: i, content_index: 0, part: out("")[0] });
      ev.push({ type: "response.output_text.delta", output_index: i, content_index: 0, delta });
    }
    ev.push({ type: "response.output_item.done", output_index: i, item });
  });
  const usage = { input_tokens: 5, output_tokens: 3, total_tokens: 8 };
  ev.push({ type: "response.completed", response: { id: "resp", status: "completed", output: items, usage } });
  const body = ev.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}
async function withResponses<T>(replies: Output[][], fn: (bodies: Body[]) => Promise<T>): Promise<T> {
  const bodies: Body[] = [];
  const stub = mock.method(globalThis, "fetch", async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const parsed = new URL(url instanceof Request ? url.url : String(url));
    assert.equal(parsed.protocol, "https:");
    assert.equal(parsed.hostname, "api.openai.com");
    bodies.push(JSON.parse(String(init?.body ?? "{}")) as Body);
    return sse(replies[bodies.length - 1]!);
  });
  try {
    return await fn(bodies);
  } finally {
    stub.mock.restore();
  }
}

test("Responses phases separate commentary from final_answer using existing textSignature shapes", async () => {
  const routes = createModelRoutes({ modelId: "gpt-5.4", openaiApiKey: "sk-openai" });
  const real = createAgent({ routes });
  const started: Array<string | undefined> = [];
  const drafts: string[] = [];
  const cfgOpts = { anthropicApiKey: undefined, openaiApiKey: "sk-openai", modelId: "gpt-5.4" };
  const cfg = testConfig({ ...cfgOpts, securityScreen: "off", memoryCapture: "off", memoryRecall: "off" });
  const runTurn = (turn: AgentTurnInput) =>
    real.runTurn({
      ...turn,
      onTextBlockStart: async (p) => (started.push(p), await turn.onTextBlockStart?.(p)),
      checkReply: async (draft) => (drafts.push(draft), undefined),
    });
  const built = buildApp(cfg, { agent: { ...createMockAgent(), runTurn } });
  noDefaultSandbox.add(built);
  const ask = (items: Output[][], id: string, slack = false) => {
    const conv = { kind: "dm" as const, threadRef: `dm:U1:${id}` };
    const base = { ...dm(id), conversation: conv };
    const req = slack ? { ...base, surface: "slack" as const, clientSurface: undefined, liveReplies: true } : base;
    return withResponses(items, async (bodies) => ({ res: await built.app.turn(req), bodies }));
  };
  const pair = [msg("m1", "Checking.", "commentary"), msg("m2", "All clear.", "final_answer")];
  const a = (await ask([pair], "p")).res;
  assert.deepEqual([started, drafts, a.reply], [[undefined, undefined], ["All clear."], "All clear."]);
  const run = (await built.runs.list()).find((r) => r.request.text === "p");
  const act = (await built.app.getRun(run!.id))?.activity ?? [];
  assert.deepEqual(
    act.flatMap((e) => ("marker" in e ? [e.phase, e.streamOffset] : [])),
    [undefined, 0, undefined, 11],
  );
  const stored = (await built.app.getSession(a.sessionId!))!.items.filter((e) => e.kind === "AgentMessage");
  const partsLen = (e: { body: Record<string, unknown> }) => (Array.isArray(e.body.parts) ? e.body.parts.length : 0);
  assert.deepEqual(
    stored.map((e) => [e.variant, e.text, e.body.phase, partsLen(e)]),
    [[null, "All clear.", undefined, 2]],
  );
  const b = await ask([[msg("m3", "Confirmed.", "final_answer")]], "p");
  const replayed = (b.bodies[0]!.input ?? [])
    .filter((m) => m.type === "message" && m.role === "assistant")
    .flatMap((m) => [m.id, m.phase, (m.content as Array<{ text: string }>)[0]?.text]);
  assert.deepEqual(replayed, ["m1", "commentary", "Checking.", "m2", "final_answer", "All clear."]);
  const s = (await ask([[msg("m4", "All clear.", "final_answer")]], "s")).res;
  const hasNar = (await built.app.getSession(s.sessionId!))!.items.some((e) => e.variant === "narration");
  const u = (await ask([[msg("m5", "  Plain.  ")]], "u")).res;
  assert.deepEqual([s.reply, hasNar, u.reply], ["All clear.", false, "Plain."]);
  const onlyC = await ask([[msg("m6", "Working.", "commentary")], [msg("m7", "Done.", "final_answer")]], "c");
  const cNar = (await built.app.getSession(onlyC.res.sessionId!))!.items.find((e) => e.variant === "narration");
  assert.deepEqual([onlyC.bodies.length, onlyC.res.reply, cNar?.body.phase], [2, "Done.", undefined]);
  const fn: Output = { type: "function_call", id: "fc_1", call_id: "call_1", name: "history", arguments: "{}" };
  const ackTurn = (x: Output, y: Output, id: string) => ask([[x, fn], [y]], id, true).then((r) => r.res.reply);
  const c8 = msg("m8", "Checking.", "commentary");
  const r1 = await ackTurn(c8, msg("m9", "Checking. All clear.", "final_answer"), "r");
  const r2 = await ackTurn(msg("m10", "Checking.", "commentary"), msg("m11", "Checking.", "final_answer"), "i");
  const r3 = await ackTurn(msg("m12", "On it."), msg("m13", "On it.\n\nAll clear."), "x");
  assert.deepEqual([r1, r2, r3], ["Checking. All clear.", "Checking.", "All clear."]);
  const route = await routes.route("gpt-5.4");
  const chatReq = { messages: [{ role: "user", content: "hi" }] };
  const chat = (items: Output[]) =>
    withResponses([items], () => completeChatRequest(route, chatReq, new AbortController().signal, "browser")).then(
      (r) => (r.choices[0]!.message as { content: string }).content,
    );
  assert.equal(await chat(pair), "All clear.");
  assert.equal(await chat([msg("m14", "Only final.", "final_answer")]), "Only final.");
  assert.equal(await chat([msg("m15", "Plain.")]), "Plain.");
  const runId = "00000000-0000-4000-8000-000000000099";
  const row = (seq: number, init: Parameters<typeof storedItem>[0]) =>
    storedItem(init, { sessionId: "s", seq, createdAt: seq + 1, turnId: runId });
  const sig = (id: string, phase: Phase) => JSON.stringify({ v: 1, id, phase });
  const cBody = { textSignature: sig("m0", "commentary") };
  const steer = [
    row(0, { kind: "AgentMessage", variant: "narration", text: "Checking.", body: cBody }),
    row(1, { kind: "AgentMessage", variant: "narration", text: "First answer.", body: {} }),
    row(2, { kind: "SteeringMessage", text: "Also B", body: {} }),
  ];
  assert.deepEqual(answersBeforeRecordedSteers(steer, runId), ["First answer."]);
  const ack = { id: "d0", idempotencyKey: turnPostKeys(runId).ackKey, text: "Checking.", deliveredAt: 1 };
  const replay = async (body: Record<string, unknown>, text: string) => {
    const posted: string[] = [];
    const deliveries = {
      listBySourceSession: async () => [ack],
      listByKeys: async () => [],
      get: async () => null,
      enqueue: async (i: { text: string }) => (posted.push(i.text), { id: "d1", ...i }),
    };
    const dest = { type: "slack" as const, target: "C1:1.1" };
    await replayRecordedSurfaceAnswer({
      deps: { deliveries: deliveries as never },
      input: { addressed: true, runId },
      session: { id: "S1", threadRef: "ch:C1:t1" },
      defaultDestination: dest,
      surfaceName: "slack",
      turnItems: [row(1, { kind: "AgentMessage", text, body })],
      userSeq: 0,
      text,
      postProvenance: () => ({}) as never,
    });
    return posted;
  };
  const marked = { textBlock: { type: "text", text: "Checking.", textSignature: sig("m1", "final_answer") } };
  assert.deepEqual(await replay(marked, "Checking."), ["Checking."]);
  assert.deepEqual(await replay({}, "Checking.\n\nAll clear."), ["All clear."]);
});
