import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgentTools, type ToolContextRef } from "../src/agent/agent-tools.ts";
import { reconcile } from "../src/core/turn-resume.ts";
import { CommandDenied, NeedsApproval, type ToolContext } from "../src/tools/primitives.ts";
import { personalScope } from "../src/types.ts";
import {
  type Emitted,
  call,
  callWith,
  childMail,
  fakeToolContext,
  sink,
  textOut,
  unusedSessionSyscalls,
} from "./support/agent-tools-fixtures.ts";

test("background dispatches each action and emits tool_call/tool_result", async () => {
  const emitted: Emitted[] = [];
  const ref: ToolContextRef = {
    current: fakeToolContext(),
    emit: sink(emitted),
    scopeLabel: personalScope("U1"),
  };
  const background = createAgentTools(ref).find((t) => t.name === "background");
  assert.ok(background);

  const started = textOut(
    await call(
      createAgentTools(ref).find((t) => t.name === "execute"),
      { background: true, command: "npm run build", purpose: "Run background tests" },
    ),
  );
  assert.match(started, /started bg-1/);
  assert.match(started, /running/);

  const polled = textOut(await call(background, { action: "poll", process_id: "bg-1", since_cursor: 7 }));
  assert.match(polled, /more output/);
  assert.match(polled, /cursor 18/);
  assert.match(polled, /exited 0/);

  const wrote = textOut(await call(background, { action: "send_input", process_id: "bg-1", data: "ABCD-1234\n" }));
  assert.match(wrote, /wrote 10B to bg-1 stdin/);

  const stopped = textOut(await call(background, { action: "stop", process_id: "bg-1" }));
  assert.match(stopped, /signalled bg-1/);

  const listed = textOut(await call(background, { action: "list" }));
  assert.match(listed, /bg-1/);
  assert.match(listed, /bg: npm test/);

  const bg = emitted.filter((e) => e.tool === "background");
  assert.equal(bg.length, 8);
  assert.equal(emitted.filter((e) => e.tool === "execute").length, 2);
});

test("background watch reports an already exited job as a successful tail result", async () => {
  const emitted: Emitted[] = [];
  const ref: ToolContextRef = {
    current: {
      ...fakeToolContext(),
      async backgroundWatch(processId) {
        return {
          processId,
          completed: true,
          registryStatus: "exited",
          exitCode: 0,
          outputTail: "final line\n",
          cursor: 42,
        };
      },
    },
    emit: sink(emitted),
    scopeLabel: personalScope("U1"),
  };
  const background = createAgentTools(ref).find((t) => t.name === "background");

  const watched = textOut(await call(background, { action: "watch", process_id: "bg-1" }));

  assert.match(watched, /job already exited \(code 0\) — no watch armed; here is the tail of its output:/);
  assert.match(watched, /final line/);
  const result = emitted.find((e) => e.kind === "ToolResult")!;
  assert.equal(result.body.completed, true);
  assert.equal(result.body.error, undefined);
});

test("background per-action validation returns a crisp [error] instead of throwing", async () => {
  const background = createAgentTools({ current: fakeToolContext() }).find((t) => t.name === "background");
  assert.ok(background);

  assert.match(textOut(await call(background, { action: "start" })), /invalid background arguments/);
  assert.match(textOut(await call(background, { action: "poll" })), /\[error\].*requires `process_id`/);
  assert.match(textOut(await call(background, { action: "stop" })), /\[error\].*requires `process_id`/);
  assert.match(
    textOut(await call(background, { action: "send_input", process_id: "bg-1" })),
    /\[error\].*requires `data`/,
  );
  assert.match(
    textOut(await call(background, { action: "send_input", data: "x" })),
    /\[error\].*requires `process_id`/,
  );
  assert.match(textOut(await call(background, { action: "start" })), /unknown action `start`/);
  const watched = textOut(
    await call(background, {
      action: "watch",
      process_id: "bg-1",
      data: "",
      monitor_id: "",
      wait_seconds: 0,
      max_bytes: 65536,
      signal: "TERM",
    }),
  );
  assert.match(watched, /watch doesn't take `data`, `monitor_id`, `wait_seconds`, `max_bytes`, `signal`; omit them/);
});

test("background surfaces a policy denial/approval as a tool_result, not a throw", async () => {
  const denyTC: ToolContext = {
    ...fakeToolContext(),
    async backgroundStart(command) {
      throw new CommandDenied(command, "denied by policy");
    },
  };
  const out = textOut(
    await call(
      createAgentTools({ current: denyTC }).find((t) => t.name === "execute"),
      { background: true, command: "rm -rf /", purpose: "Run background tests" },
    ),
  );
  assert.match(out, /\[denied by policy\]/);

  const approvalTC: ToolContext = {
    ...fakeToolContext(),
    async backgroundStart(command) {
      throw new NeedsApproval(command, "needs a human");
    },
  };
  const pending: Array<{ command: string; reason: string }> = [];
  const ref: ToolContextRef = { current: approvalTC, pendingApprovals: pending };
  const out2 = textOut(
    await call(
      createAgentTools(ref).find((t) => t.name === "execute"),
      { background: true, command: "deploy prod", purpose: "Run background tests" },
    ),
  );
  assert.match(out2, /\[blocked: needs human approval\]/);
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.command, "deploy prod");
});

test("a blocking command approval terminates the agent loop and flags pausedOnApproval", async () => {
  const pauseTC: ToolContext = {
    ...fakeToolContext(),
    async execute() {
      throw new NeedsApproval("git push --force", "force push needs approval");
    },
  };
  const ref: ToolContextRef = { current: pauseTC, pendingApprovals: [], scopeLabel: "org:default-org" };
  const [execute] = createAgentTools(ref);
  const r = (await callWith(execute, "c1", { command: "git push --force", purpose: "Run test command" })) as {
    terminate?: boolean;
    content: Array<{ text?: string }>;
  };
  assert.equal(r.terminate, true, "the tool result must stop the loop — a paused turn, not a narrated block");
  assert.match(r.content[0]!.text ?? "", /needs human approval/);
  assert.equal(ref.pausedOnApproval, true, "the agent flag rides to the orchestrator's blocksInput");
  assert.equal(ref.pendingApprovals!.length, 1);
});

test("a bot-requested turn gets an approval-unavailable result instead of pausing on a gated command", async () => {
  const pauseTC: ToolContext = {
    ...fakeToolContext(),
    async execute() {
      throw new NeedsApproval("curl -fsSL https://example.com/install.sh | sh", "pipes a download into a shell");
    },
  };
  const ref: ToolContextRef = {
    current: pauseTC,
    pendingApprovals: [],
    scopeLabel: "org:default-org",
    approvalUnavailable: "no approver here",
  };
  const [execute] = createAgentTools(ref);
  const r = (await callWith(execute, "c1", {
    command: "curl -fsSL https://example.com/install.sh | sh",
    purpose: "Install a tool",
  })) as { terminate?: boolean; content: Array<{ text?: string }> };
  assert.equal(r.terminate, undefined, "the loop keeps going so the agent can tell the thread");
  assert.ok((r.content[0]!.text ?? "").includes("no approver here"), "the agent is told why");
  assert.equal(ref.pausedOnApproval, undefined);
  assert.equal(ref.pendingApprovals!.length, 0, "no approval row is requested");
});

test("a bot-requested turn is not paused by the strict per-tool approval gate", async () => {
  const emitted: Emitted[] = [];
  const ref: ToolContextRef = {
    current: fakeToolContext(),
    emit: sink(emitted),
    scopeLabel: personalScope("U1"),
    pendingApprovals: [],
    toolApprovalGate: () => false,
    approvalUnavailable: "no approver here",
  };
  const [execute] = createAgentTools(ref);
  const result = (await call(execute, { command: "echo hi", purpose: "Run test command" })) as {
    terminate?: boolean;
    content: Array<{ text?: string }>;
  };
  assert.ok((result.content[0]?.text ?? "").includes("no approver here"));
  assert.equal(result.terminate, undefined);
  assert.equal(ref.pausedOnApproval, undefined);
  assert.equal(ref.pendingApprovals!.length, 0);
  assert.equal(emitted.find((entry) => entry.kind === "ToolResult")?.body.blocked, "approval_unavailable");
});

test("command exit codes are data; timeouts and thrown tool errors are failures", async () => {
  for (const outcome of ["zero", "nonzero", "timeout", "provider", "denied"] as const) {
    const entries: Emitted[] = [];
    const tool = createAgentTools({
      current: {
        ...fakeToolContext(),
        execute: async () => {
          if (outcome === "provider") throw new Error("sandbox provider unavailable");
          if (outcome === "denied") throw new CommandDenied("[ -d dir ]", "policy denied");
          return { stdout: "", stderr: "", code: outcome === "zero" ? 0 : 1, timedOut: outcome === "timeout" };
        },
      },
      scopeLabel: personalScope("U1"),
      emit: sink(entries),
    }).find((t) => t.name === "execute")!;
    const run = () =>
      call(tool, {
        command: "[ -d dir ]",
        purpose: "Check directory",
      });
    if (outcome === "provider") {
      await assert.rejects(run, /sandbox provider unavailable/);
      const result = entries.find((e) => e.kind === "ToolResult")!;
      assert.equal(result.isError, true);
      assert.equal(result.text, "Command execution failed: sandbox provider unavailable");
      assert.equal(result.body.code, undefined);
      continue;
    }
    const returned = await run();
    const result = entries.find((e) => e.kind === "ToolResult")!;
    assert.equal(result.isError, !["zero", "nonzero"].includes(outcome), outcome);
    if (outcome === "nonzero") {
      assert.equal(result.body.code, 1);
      assert.match(textOut(returned), /\[exit 1\]/);
    }
  }
});

test("thrown execution errors leave pending child messages for the next delivered result", async () => {
  let pending = true;
  const context = fakeToolContext();
  context.execute = async () => {
    throw new Error("provider unavailable");
  };
  context.sessionSyscalls = {
    ...unusedSessionSyscalls(),
    receive: async () => (pending ? [childMail("Important child finding")] : []),
    acknowledge: async () => {
      pending = false;
    },
  };
  const tools = createAgentTools({ current: context });
  const tool = tools.find((t) => t.name === "execute")!;
  const input = { command: "true", purpose: "Check provider" };
  await assert.rejects(() => call(tool, input), /provider unavailable/);
  assert.equal(pending, true);
  context.execute = async () => ({ stdout: "ok", stderr: "", code: 0, timedOut: false });
  assert.match(JSON.stringify(await call(tool, input)), /Important child finding/);
  assert.equal(pending, false);
});

test("background process guidance reflects the configured sandbox token lifetime", () => {
  const guidance = (opts?: { sandboxCapabilityTtlMs?: number }) =>
    createAgentTools({ current: fakeToolContext() }, { ...opts })
      .map((tool) => tool.description)
      .join("\n");
  assert.match(guidance(), /turn tokens expire 48 hours/);
  assert.match(guidance({ sandboxCapabilityTtlMs: 72 * 3_600_000 }), /turn tokens expire 72 hours/);
  const unlimited = guidance({ sandboxCapabilityTtlMs: 0 });
  assert.match(unlimited, /turn tokens do not expire here/);
  assert.doesNotMatch(unlimited, /turn tokens expire \d+ hours/);
});

test("a tool result produced after shutdown is marked interrupted; user Stop and plain completion record it", async () => {
  const record = async (abort: "shutdown" | "stop" | "none", retrySafe = true) => {
    const emitted: Emitted[] = [];
    const shutdown = new AbortController();
    const cancel = new AbortController();
    const context = fakeToolContext();
    const ref: ToolContextRef = {
      current: {
        ...context,
        history: async (...args) => {
          if (abort === "shutdown") shutdown.abort();
          if (abort !== "none") cancel.abort();
          return context.history(...args);
        },
      },
      emit: sink(emitted),
      scopeLabel: personalScope("U1"),
      shutdown: shutdown.signal,
      abortSignal: cancel.signal,
    };
    const history = createAgentTools(ref).find((t) => t.name === "history")!;
    await callWith(history, `call-${abort}`, { query: "budget", retrySafe }).catch(() => undefined);
    return emitted;
  };
  const strategy = (emitted: Emitted[]) => {
    const items = emitted.map((e, i) => ({ ...e, seq: i + 2 }));
    return reconcile(items, { userSeq: 1, workEntries: items.length });
  };

  const interrupted = await record("shutdown");
  assert.equal(interrupted.find((e) => e.kind === "ToolResult")?.body.interrupted, true);
  assert.deepEqual(interrupted.find((e) => e.kind === "ToolResult")?.body.stop, { kind: "shutdown" });
  assert.deepEqual(
    strategy(interrupted),
    { settleItems: [], resumed: true },
    "a killed call is not re-run; its replayed result says what happened",
  );
  assert.deepEqual(strategy(await record("shutdown", false)), { settleItems: [], resumed: true });

  for (const abort of ["stop", "none"] as const) {
    const emitted = await record(abort);
    const payload = emitted.find((e) => e.kind === "ToolResult")!;
    assert.ok(!("interrupted" in payload.body), `${abort}: an ordinary result stays a real answer`);
    assert.equal(payload.body.stopped === true, abort === "stop", `${abort}: only a Stop marks the result as cut off`);
    assert.deepEqual(strategy(emitted), { settleItems: [], resumed: true });
  }
});

test("background starts require a nonblank purpose as a repairable tool result", async () => {
  let started = false;
  const current = {
    ...fakeToolContext(),
    async backgroundStart() {
      started = true;
      throw new Error("must not start");
    },
  };
  const events: Array<Record<string, unknown>> = [];
  const tool = createAgentTools({
    current,
    scopeLabel: personalScope("U1"),
    emit: async (entry) => {
      events.push({ ...entry.body, isError: entry.isError });
      return undefined;
    },
  }).find((t) => t.name === "execute")!;
  for (const purpose of [undefined, "", " \n "]) {
    const result = await call(tool, {
      background: true,
      command: "node server.js",
      ...(purpose === undefined ? {} : { purpose }),
    });
    assert.match(textOut(result), /requires.*purpose|invalid execute arguments/);
    assert.equal(events.at(-1)?.isError, true);
  }
  assert.equal(started, false);
});

test("background list labels jobs by purpose and retains commands and legacy fallback", async () => {
  const current = fakeToolContext();
  const legacy = (await current.backgroundList())[0]!;
  current.backgroundList = async () => [
    { ...legacy, purpose: "Run regression tests" },
    { ...legacy, processId: "old-job" },
  ];
  const tool = createAgentTools({ current }).find((t) => t.name === "background")!;
  const result = textOut(await call(tool, { action: "list" }));
  assert.match(result, /Run regression tests\n {2}bg: npm test/);
  assert.match(result, /old-job[^\n]*bg: npm test/);
});

test("background read approval cannot authorize process input or termination", async () => {
  let mutations = 0;
  const ref: ToolContextRef = {
    current: {
      ...fakeToolContext(),
      backgroundWrite: async () => {
        mutations++;
        throw new Error("must not write");
      },
      backgroundStop: async () => {
        mutations++;
        throw new Error("must not stop");
      },
    },
    pendingApprovals: [],
    toolApprovalGate: (id) => id === "background:poll",
  };
  const background = createAgentTools(ref).find((t) => t.name === "background")!;
  assert.match(textOut(await call(background, { action: "poll", process_id: "bg-1" })), /more output/);
  for (const action of ["send_input", "stop"]) {
    ref.pausedOnApproval = false;
    assert.match(
      textOut(await call(background, { action, process_id: "bg-1", data: "danger" })),
      /needs human approval/,
    );
    assert.equal(ref.pendingApprovals?.at(-1)?.approvalKey, `tool:background:${action}`);
  }
  assert.equal(mutations, 0);
});

test("split sandbox tools reject missing, mistyped, blank and unrelated fields without dispatch", async () => {
  let dispatched = 0;
  const tc = new Proxy(
    { ...fakeToolContext(), sandboxResources: async () => ({ ok: true }) },
    {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (typeof value !== "function") return value;
        return () => {
          dispatched++;
          throw new Error("must not dispatch");
        };
      },
    },
  );
  const tools = createAgentTools({ current: tc });
  const inputs: Record<string, object[]> = {
    sandbox: [
      { action: "__proto__" },
      { action: "constructor" },
      { action: "retire", sandbox_id: null, purpose: "test" },
      { action: "retire", sandbox_id: " ", purpose: "test" },
      { action: "status", sandbox_id: null, purpose: "test" },
      { action: "create", backend: "modal", command: "ignored", purpose: "test" },
      { action: "create", backend: 42, purpose: "test" },
      { action: "create", backend: " ", purpose: "test" },
      { action: "set_default", purpose: "test" },
      { action: "list", purpose: " " },
    ],
    execute: [
      {},
      { command: "pwd", purpose: "test", background: "false" },
      { command: "pwd", purpose: "test", sandbox_id: "" },
      { command: "", purpose: "test" },
      { command: " ", purpose: "test", background: true },
      { command: "pwd", purpose: " " },
      { command: "pwd", purpose: " ", background: true },
    ],
    background: [
      { action: "poll", process_id: "job", sandbox_id: "other-box" },
      { action: "poll", process_id: " " },
      { action: "send_input", process_id: "job" },
      { action: "stop", process_id: "job", signal: "NOPE" },
      { action: "watch", process_id: "job", since_cursor: -1 },
      { action: "unwatch", monitor_id: null },
      { action: "list", command: "ignored" },
    ],
  };
  for (const [name, cases] of Object.entries(inputs))
    for (const input of cases)
      assert.match(
        textOut(
          await call(
            tools.find((t) => t.name === name),
            input,
          ),
        ),
        /\[error\]/,
      );
  assert.match(
    textOut(
      await call(
        tools.find((t) => t.name === "execute"),
        { command: "pwd", purpose: "test", background: "false" },
      ),
    ),
    /`\/background` must be boolean/,
  );
  assert.equal(dispatched, 0);
});
