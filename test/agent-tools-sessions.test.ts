import { test } from "node:test";
import { PEER_TASK_BANNER } from "../src/sessions/session-mailbox.ts";
import assert from "node:assert/strict";
import { Check } from "typebox/value";
import { fromJSONSchema, z, type ZodObject } from "zod";
import { createAgentTools, type ToolContextRef } from "../src/agent/agent-tools.ts";
import { type ChildIsolation, personalScope } from "../src/types.ts";
import {
  type Emitted,
  call,
  childMail,
  fakeToolContext,
  sink,
  textOut,
  unusedSessionSyscalls,
} from "./support/agent-tools-fixtures.ts";

test("agent mail is screened separately, logged privately, and delivered once across parallel tools", async () => {
  const tc = fakeToolContext();
  const message = childMail("child finding");
  let pending = true;
  const emitted: Emitted[] = [];
  const screens: Array<{ provenance: string; result: string; unscreenable: boolean }> = [];
  tc.sessionSyscalls = {
    ...unusedSessionSyscalls(),
    receive: async () => (pending ? [message] : []),
    acknowledge: async () => {
      pending = false;
    },
  };
  tc.read = async () => ({ content: "workspace data", sourceScopeId: "org:default-org" });
  const ref: ToolContextRef = {
    current: tc,
    scopeLabel: personalScope("U1"),
    orgScopeId: "org:default-org",
    emit: sink(emitted),
    screenToolResult: async (input) => {
      screens.push(input);
      return { outcome: "allow" };
    },
  };
  const read = createAgentTools(ref).find((tool) => tool.name === "files");
  const results = await Promise.all([
    call(read, { action: "read", path: "a.txt" }),
    call(read, { action: "read", path: "b.txt" }),
  ]);
  assert.equal(results.filter((result) => JSON.stringify(result).includes("child finding")).length, 1);
  assert.ok(
    screens.some((input) => input.result === "child finding" && input.provenance === "external" && !input.unscreenable),
  );
  assert.equal(
    emitted.filter((entry) => entry.kind === "ToolResult" && String(entry.text).includes("child finding")).length,
    1,
  );
});

test("a peer task arrives mid-turn as handed-off work while other mail keeps the routine banner", async () => {
  const tc = fakeToolContext();
  const mail = (id: string, text: string, peerDepth?: number) => ({
    id,
    senderId: "other",
    recipientId: "here",
    actor: { id: "U1", type: "internal" as const },
    audience: [],
    text,
    createdAt: 1,
    ...(peerDepth === undefined ? {} : { peerDepth }),
  });
  let pending = [mail("task", "please migrate the table", 1), mail("fyi", "build is green")];
  tc.sessionSyscalls = {
    ...unusedSessionSyscalls(),
    receive: async () => pending,
    acknowledge: async () => {
      pending = [];
    },
  };
  tc.read = async () => ({ content: "workspace data", sourceScopeId: "org:default-org" });
  const ref: ToolContextRef = {
    current: tc,
    scopeLabel: personalScope("U1"),
    orgScopeId: "org:default-org",
    emit: sink([]),
    screenToolResult: async () => ({ outcome: "allow" }),
  };
  const read = createAgentTools(ref).find((tool) => tool.name === "files");
  const result = (await call(read, { action: "read", path: "a.txt" })) as { content: Array<{ text?: string }> };
  const out = result.content.map((part) => part.text ?? "").join("\n");
  assert.ok(out.includes(`${PEER_TASK_BANNER}\nplease migrate the table`));
  assert.ok(out.includes("do not acknowledge routine completions):\nbuild is green"));
  assert.ok(!out.includes("do not acknowledge routine completions):\nplease migrate the table"));
});

test("quarantined mail remains pending for release and mailbox failures are logged beside carrier output", async (t) => {
  const tc = fakeToolContext();
  let pending = true;
  let release = false;
  tc.sessionSyscalls = {
    ...unusedSessionSyscalls(),
    receive: async () => (pending ? [childMail("held finding")] : []),
    acknowledge: async () => {
      pending = false;
    },
  };
  const ref: ToolContextRef = {
    current: tc,
    scopeLabel: personalScope("U1"),
    pendingApprovals: [],
    emit: async () => undefined,
    screenToolResult: async (input) => ({
      outcome: input.source === "session-delegation" && !release ? "quarantine" : "allow",
    }),
  };
  const first = await call(
    createAgentTools(ref).find((tool) => tool.name === "files"),
    { action: "read", path: "a.txt" },
  );
  assert.ok(JSON.stringify(first).includes("data"));
  assert.ok(!JSON.stringify(first).includes("held finding"));
  assert.equal(pending, true);
  assert.equal(ref.pausedOnApproval, true);
  release = true;
  const second = await call(
    createAgentTools(ref).find((tool) => tool.name === "files"),
    { action: "read", path: "a.txt" },
  );
  assert.ok(JSON.stringify(second).includes("held finding"));
  assert.equal(pending, false);
  tc.sessionSyscalls.receive = async () => {
    throw new Error("flag disabled");
  };
  const logged = t.mock.method(console, "error", () => undefined);
  const third = await call(
    createAgentTools(ref).find((tool) => tool.name === "files"),
    { action: "read", path: "a.txt" },
  );
  assert.ok(JSON.stringify(third).includes("data"));
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /receive session mail: .*flag disabled/);
});

test("conversation coordinators cannot execute commands through any command tool", async () => {
  for (const options of [{ surfaceTools: true, delegateWork: true }, { delegateWork: true }]) {
    const ref: ToolContextRef = { current: fakeToolContext() };
    const tools = createAgentTools(ref, options);
    for (const name of ["execute", "background"]) assert.ok(!tools.some((tool) => tool.name === name));
    const sandbox = tools.find((tool) => tool.name === "sandbox")!;
    assert.match(
      textOut(await call(sandbox, { action: "exec", command: "echo forbidden" })),
      /invalid sandbox arguments/,
    );
    assert.match(
      textOut(
        await call(sandbox, { action: "start_process", command: "echo forbidden", purpose: "Run background tests" }),
      ),
      /invalid sandbox arguments/,
    );
    assert.ok(tools.some((tool) => tool.name === "subagents"));
  }
  assert.ok(
    createAgentTools({ current: fakeToolContext() }, { delegateWork: false }).some((tool) => tool.name === "execute"),
  );
});

test("subagents open exposes noComputer and preserves the internal restriction", async () => {
  const opened: Array<{ readOnly?: boolean }> = [];
  const tc = fakeToolContext();
  tc.sessionSyscalls = {
    ...unusedSessionSyscalls(),
    open: async (input) => {
      opened.push(input);
      return { ok: true, sessionId: "child", title: "child" };
    },
  };
  const session = createAgentTools({ current: tc }).find((tool) => tool.name === "subagents")!;
  const properties = (session.parameters as { properties: Record<string, { description?: string }> }).properties;
  assert.ok(properties.noComputer);
  assert.equal(properties.readOnly, undefined);
  const shape = (fromJSONSchema(session.parameters as Parameters<typeof fromJSONSchema>[0]) as ZodObject).shape;
  assert.ok(!Check(session.parameters, { action: "open", task: "test", noComputer: "true" }));
  for (const noComputer of [undefined, false, true]) {
    const params = { action: "open", task: "test", ...(noComputer === undefined ? {} : { noComputer }) };
    assert.ok(Check(session.parameters, params));
    await call(session, z.object(shape).parse(params));
    assert.equal(opened.at(-1)!.readOnly, noComputer);
  }
  assert.equal(opened.length, 3);
});

test("subagents open forwards isolation and reports where the child works", async () => {
  const opened: Array<{ isolation?: string }> = [];
  const placement: ChildIsolation = { mode: "worktree", workdir: "subagents/fix-1", branch: "subagent/fix-1" };
  const tc = fakeToolContext();
  tc.sessionSyscalls = {
    ...unusedSessionSyscalls(),
    open: async (input) => {
      opened.push(input);
      return { ok: true, sessionId: "child", title: "child", ...(input.isolation ? { isolation: placement } : {}) };
    },
    read: async () => ({
      ok: true,
      mode: "children",
      children: [
        {
          sessionId: "child",
          title: "child",
          status: "idle",
          activity: { status: "idle", unread: 0 },
          isolation: placement,
        },
        { sessionId: "other", title: "other", status: "idle", activity: { status: "idle", unread: 0 } },
      ],
    }),
  };
  const session = createAgentTools({ current: tc }).find((tool) => tool.name === "subagents");
  assert.ok(session);
  assert.ok(!Check(session.parameters, { action: "open", task: "test", isolation: "container" }));
  assert.doesNotMatch(textOut(await call(session, { action: "open", task: "test" })), /subagents\/fix-1/);
  assert.equal(opened.at(-1)?.isolation, undefined);
  const out = textOut(await call(session, { action: "open", task: "test", isolation: "worktree" }));
  assert.equal(opened.at(-1)?.isolation, "worktree");
  assert.ok(out.includes("subagents/fix-1") && out.includes("subagent/fix-1"));
  const [child, other] = textOut(await call(session, { action: "read" })).split("\n");
  assert.ok(child?.includes("subagents/fix-1"));
  assert.equal(other, "- other (other) — idle");
});

test("subagents open schema and dispatch preserve an explicit false fast mode", async () => {
  const tc = fakeToolContext();
  tc.sessionSyscalls = {
    ...unusedSessionSyscalls(),
    open: async (input) => {
      assert.equal(input.fastMode, false);
      return { ok: true, sessionId: "child", title: "child" };
    },
  };
  const session = createAgentTools({ current: tc }).find((tool) => tool.name === "subagents")!;
  assert.ok(Check(session.parameters, { action: "open", task: "test", fastMode: false }));
  assert.ok(!Check(session.parameters, { action: "open", task: "test", fastMode: "false" }));
  assert.match(textOut(await call(session, { action: "open", task: "test", fastMode: false })), /child/);
});

test("subagents send_message wakes by default and says what happened", async () => {
  const writes: Array<{ wake?: boolean; text?: string; interrupt?: boolean }> = [];
  const tc = fakeToolContext();
  const replies: Array<Awaited<ReturnType<NonNullable<typeof tc.sessionSyscalls>["write"]>>> = [
    { ok: true, sessionId: "child", title: "child", delivered: "queued_turn", busy: false },
    { ok: true, sessionId: "child", title: "child", delivered: "queued_turn", busy: true },
    { ok: true, sessionId: "child", title: "child", delivered: "steered", busy: true },
    { ok: true, sessionId: "child", title: "child", delivered: "queued_message", busy: false },
    { ok: true, sessionId: "child", title: "child", delivered: "queued_message", busy: true },
    {
      ok: true,
      sessionId: "root",
      title: "root",
      delivered: "queued_message",
      busy: false,
      notWoken: "a message cannot start a turn in a top-level conversation",
    },
    { ok: true, sessionId: "child", title: "child", delivered: "interrupted" },
    { ok: true, sessionId: "child", title: "child", delivered: "interrupted" },
  ];
  tc.sessionSyscalls = {
    ...unusedSessionSyscalls(),
    write: async (input) => {
      writes.push(input);
      return replies.shift()!;
    },
  };
  const session = createAgentTools({ current: tc }).find((tool) => tool.name === "subagents")!;
  assert.ok(!Check(session.parameters, { action: "followup_task", target: "child", task: "next" }));
  const send = async (extra: object) =>
    textOut(await call(session, { action: "send_message", target: "child", text: "hi", ...extra }));
  assert.equal(await send({}), 'Woke "child"; it is working on this now.');
  assert.match(
    await send({ wake: true }),
    /^Queued for "child": it is busy and starts on this when its current turn ends/,
  );
  assert.equal(
    await send({}),
    `Delivered into "child"'s running turn; it sees this at its next step. Don't re-send it.`,
  );
  assert.equal(
    await send({ wake: false }),
    `Left in "child"'s mailbox. It is idle and won't see this until something wakes it.`,
  );
  assert.equal(
    await send({ wake: false }),
    `Left in "child"'s mailbox. It has work running or queued and sees this at its next step.`,
  );
  assert.match(await send({}), /^Left in "root"'s mailbox without waking it: a message cannot start a turn/);
  assert.match(await send({ interrupt: true }), /^Stopped "child"'s current run; it starts on this message next/);
  assert.match(await send({ interrupt: true, text: undefined }), /^Stopped "child"'s current run; it is idle/);
  assert.deepEqual(
    writes.map(({ wake, interrupt }) => [wake, interrupt]),
    [
      [true, undefined],
      [true, undefined],
      [true, undefined],
      [false, undefined],
      [false, undefined],
      [true, undefined],
      [true, true],
      [true, true],
    ],
  );
});

test("conversation coordinator mailbox checks never block on children", async () => {
  const waits: number[] = [];
  const tc = fakeToolContext();
  tc.sessionSyscalls = {
    receive: async (timeout = 0) => {
      waits.push(timeout);
      return [];
    },
    ...unusedSessionSyscalls(),
  };
  const session = createAgentTools({ current: tc }, { delegateWork: true }).find((tool) => tool.name === "subagents")!;
  await call(session, { action: "wait", timeoutMs: 60000 });
  assert.ok(waits.length > 0);
  assert.ok(waits.every((timeout) => timeout === 0));
});

test("subagents read renders each child's liveness compactly", async () => {
  const tc = fakeToolContext();
  tc.sessionSyscalls = {
    ...unusedSessionSyscalls(),
    read: async (input) =>
      input.target
        ? {
            ok: true,
            mode: "transcript",
            sessionId: "s1",
            title: "builder",
            status: "idle",
            activity: { status: "idle", outcome: "final_answer", unread: 0 },
            rendered: "AgentMessage#4 done",
          }
        : {
            ok: true,
            mode: "children",
            children: [
              {
                sessionId: "s1",
                title: "builder",
                activity: {
                  status: "running",
                  stepAgoMs: 42_000,
                  tool: "execute",
                  purpose: "Running\n  tests",
                  outcome: "final_answer",

                  unread: 1,
                },
                lastSaid: "on it",
              },
              {
                sessionId: "s2",
                title: "fresh",
                activity: { status: "running", startedAgoMs: 5_000, unread: 0 },
              },
              {
                sessionId: "s3",
                title: "reviewer",
                activity: {
                  status: "idle",
                  stepAgoMs: 7_200_000,
                  tool: "files",
                  outcome: "errored",

                  unread: 0,
                },
              },
              {
                sessionId: "s4",
                title: "quiet",
                activity: { status: "idle", stepAgoMs: 5_000, tool: "", unread: 2 },
              },
            ],
          },
  };
  const subagents = createAgentTools({ current: tc }).find((tool) => tool.name === "subagents");
  assert.ok(subagents);
  assert.equal(
    textOut(await call(subagents, { action: "read" })),
    [
      "- builder (s1) — running; last step execute 42s ago; working on: Running tests; 1 message it has not read yet — last said: on it",
      "- fresh (s2) — running; started 5s ago, no tool step yet",
      "- reviewer (s3) — idle; last turn errored; last step files 2h ago",
      "- quiet (s4) — idle; last step 5s ago; 2 messages it has not read yet",
    ].join("\n"),
  );
  assert.equal(
    textOut(await call(subagents, { action: "read", target: "builder" })),
    '"builder" — idle; last turn final_answer\nAgentMessage#4 done',
  );
});

test("subagents and sessions are separate tools with one noun each", async () => {
  const writes: Array<{ wake?: boolean; target: string; text?: string }> = [];
  const starts: Array<{ fork: boolean; text?: string; title?: string }> = [];
  const tc = fakeToolContext();
  tc.sessionSyscalls = {
    ...unusedSessionSyscalls(),
    write: async (input) => {
      writes.push(input);
      return { ok: true, sessionId: "peer", title: "peer", delivered: "queued_message" };
    },
    read: async () => ({ ok: true, mode: "children", children: [] }),
    list: async () => ({
      ok: true,
      sessions: [{ sessionId: "peer", title: "peer", status: "idle", current: false }],
    }),
    start: async (input) => {
      starts.push(input);
      return { ok: true, sessionId: "made", title: "made" };
    },
  };
  const tools = createAgentTools({ current: tc }, { surfaceName: "web" });
  const subagents = tools.find((tool) => tool.name === "subagents")!;
  const sessions = tools.find((tool) => tool.name === "sessions")!;
  for (const action of ["open", "wait"])
    assert.ok(!Check(sessions.parameters, { action }), `sessions has no ${action}`);
  for (const action of ["list", "new", "fork"])
    assert.ok(!Check(subagents.parameters, { action }), `subagents has no ${action}`);
  assert.match(textOut(await call(sessions, { action: "list" })), /peer \(peer\) — idle/);
  assert.match(textOut(await call(sessions, { action: "new", text: "hi", title: "t" })), /Started session "made"/);
  assert.match(textOut(await call(sessions, { action: "fork" })), /Forked this conversation into session "made"/);
  assert.match(
    textOut(await call(sessions, { action: "send_message", target: "peer", text: "fyi" })),
    /Left in "peer"'s mailbox/,
  );
  await call(sessions, { action: "send_message", target: "peer", text: "later", wake: false });
  assert.match(textOut(await call(sessions, { action: "read" })), /requires `target`/);
  assert.deepEqual(starts, [{ fork: false, text: "hi", title: "t" }, { fork: true }]);
  assert.deepEqual(
    writes.map(({ wake, target, text }) => ({ wake, target, text })),
    [
      { wake: true, target: "peer", text: "fyi" },
      { wake: false, target: "peer", text: "later" },
    ],
  );
});

test("subagents and sessions are available on every surface and omitted without session syscalls", () => {
  for (const surfaceName of ["web", "slack", "cron", undefined]) {
    const tools = createAgentTools({ current: fakeToolContext() }, surfaceName ? { surfaceName } : undefined);
    assert.ok(tools.some((tool) => tool.name === "subagents"));
    assert.ok(tools.some((tool) => tool.name === "sessions"));
  }
  const without = createAgentTools({ current: fakeToolContext() }, { sessionTools: false });
  assert.ok(!without.some((tool) => ["sessions", "subagents"].includes(tool.name)));
});

test("sessions search forwards a bounded query and preserves source references and failures", async () => {
  const tc = fakeToolContext();
  const seen: unknown[] = [];
  tc.sessionSyscalls = {
    ...unusedSessionSyscalls(),
    search: async (input) => {
      seen.push(input);
      return {
        hits: [
          {
            id: "source:7",
            type: "conversation",
            backend: "conversations",
            snippet: "memo",
            metadata: { sessionId: "source", seq: 7 },
          },
        ],
        failedBackends: ["conversations"],
      };
    },
  };
  const tool = createAgentTools({ current: tc }, { surfaceName: "web" }).find((t) => t.name === "sessions")!;
  assert.match(textOut(await call(tool, { action: "search" })), /requires `query`/);
  assert.deepEqual(seen, []);
  const output = JSON.parse(textOut(await call(tool, { action: "search", query: "memo", limit: 3 })));
  assert.deepEqual(seen, [{ query: "memo", limit: 3 }]);
  assert.deepEqual(output.hits[0].metadata, { sessionId: "source", seq: 7 });
  assert.deepEqual(output.failedBackends, ["conversations"]);
});
