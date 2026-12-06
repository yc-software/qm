import { item } from "./item-fixture.ts";
import { metadata } from "./model-metadata.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { testViteServer } from "./vite-server.ts";
import type { Conversation } from "../src/conv-types.ts";
import type { AssistantWork, PendingApproval } from "../src/core-bridge.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

function deferredRun() {
  const completion = deferred<Response>();
  let initial = true;
  return {
    resolve: completion.resolve,
    response() {
      if (initial) {
        initial = false;
        return Promise.resolve(Response.json({ status: "running", result: null }));
      }
      return completion.promise;
    },
  };
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("condition did not settle");
}

test("approval handoff unlocks queue and steer without losing pending decisions", async (t) => {
  const dom = new JSDOM('<!doctype html><div id="app"></div><main id="main"></main>', {
    url: "http://localhost/",
  });
  Object.defineProperty(dom.window, "matchMedia", {
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    history: dom.window.history,
    localStorage: dom.window.localStorage,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    customElements: dom.window.customElements,
    Node: dom.window.Node,
    Event: dom.window.Event,
    InputEvent: dom.window.InputEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: clearTimeout,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    EventSource: undefined,
  };
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });

  const approval: PendingApproval = { requestId: "a1", command: "echo test", reason: "requires approval" };
  const row = { id: "s1", threadRef: "web:owner:test", scopeId: "personal:owner", title: "Test" };
  const items = [item("UserMessage", { seq: 1, createdAt: Date.now(), text: "run the command" })];
  let selectedModelId = "gpt-5.6-sol";
  let modelDeleted = false;
  let pending = [approval];
  let decision = deferred<Response>();
  let continuation = deferredRun();
  const handoff = deferred<void>();
  let stopAck = deferred<Response>();
  let refreshGate: ReturnType<typeof deferred<void>> | undefined;
  let submitted = false;
  const requests: Array<{ path: string; body?: Record<string, unknown> }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const path = String(input);
    requests.push({ path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (path.includes("runtime-config")) {
      if (init?.method === "PUT") selectedModelId = JSON.parse(String(init.body)).modelId;
      return Response.json({
        scopeId: row.scopeId,
        models: modelDeleted ? ["replacement-api"] : ["gpt-5.6-sol"],
        modelCatalog: modelDeleted
          ? { "replacement-api": metadata("replacement-api", "Replacement API") }
          : { "gpt-5.6-sol": metadata("gpt-5.6-sol", "GPT-5.6 Sol") },
        orgDefault: { modelId: "gpt-5.6-sol", revision: 0 },
        effective: { modelId: selectedModelId },
        scopeOverride: modelDeleted ? { modelId: selectedModelId } : null,
        ...(modelDeleted && selectedModelId === "deleted-overlay"
          ? { unavailableReason: "Model has been deleted; select another model" }
          : {}),
      });
    }
    if (path.startsWith("/api/approvals/")) {
      submitted = true;
      return decision.promise;
    }
    if (path.includes("/api/runs/active")) return Response.json({ runId: null, queued: [] });
    if (path === "/api/runs/r1") return continuation.response();
    if (path === "/api/runs/q1") return Response.json({ status: "done", result: { status: "ok", reply: "done" } });
    if (path === "/api/turn") return Response.json({ runId: "q1" });
    if (path === "/api/runs/q1/withdraw") return Response.json({ withdrawn: true });
    if (path === "/api/runs/r1/signal")
      return JSON.parse(String(init?.body)).kind === "abort" ? stopAck.promise : Response.json({ accepted: true });
    if (path.endsWith("/approvals")) return Response.json({ approvals: pending });
    if (path.startsWith("/api/sessions/s1")) {
      if (submitted) await handoff.promise;
      await refreshGate?.promise;
      return Response.json({ session: row, items, earlierItems: 0 });
    }
    if (path.startsWith("/api/sessions?")) return Response.json({ sessions: [row] });
    if (path === "/api/contexts") return Response.json({ contexts: [] });
    throw new Error(`Unexpected request: ${path}`);
  };
  const vite = await testViteServer();
  let conv: Conversation | undefined;
  try {
    await vite.ssrLoadModule("/src/shell.ts");
    const { appState } = await vite.ssrLoadModule("/src/shell-state.ts");
    const { sessionsState } = await vite.ssrLoadModule("/src/sessions.ts");
    const { createConversation, approveFromPage } = await vite.ssrLoadModule("/src/conversations.ts");
    document.addEventListener("keydown", approveFromPage);
    const { itemsToMessages, attachPendingApprovals } = await vite.ssrLoadModule("/src/core-bridge.ts");
    const { transcriptModel } = await vite.ssrLoadModule("/src/model-options.ts");
    const { seedRuntimeConfig } = await vite.ssrLoadModule("/src/runtime-config-store.ts");
    seedRuntimeConfig(row.scopeId, await (await fetch("/api/runtime-config")).json());
    appState.me = { user: "owner", personalScope: "personal:owner", org: "test" };
    appState.currentView = "chats";
    sessionsState.list = [row];
    const host = document.querySelector<HTMLElement>("#main")!;
    appState.mainEl = host;
    conv = createConversation({
      pane: true,
      ownsUrl: false,
      container: () => host,
      claimContainer: () => host,
      visible: () => true,
      density: () => "full",
      onDensityChange() {},
      ensureDeliveryStream() {},
    }) as Conversation;
    const chat = conv;
    function mount() {
      const messages = itemsToMessages(items, transcriptModel());
      attachPendingApprovals(messages, pending, transcriptModel());
      chat.mountContinuable(row.threadRef, row.id, row.scopeId, messages);
    }
    function click(label: string) {
      const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
        (candidate) => candidate.getAttribute("aria-label") === label || candidate.textContent?.trim() === label,
      );
      assert.ok(button, `missing ${label} button`);
      button.click();
    }
    mount();
    await until(() => !!chat.composer.currentModelOption() && !!host.querySelector(".ac-card"));

    await t.test("submission and handoff suppress duplicate clicks and stale cards", async () => {
      click("Approve");
      chat.resolveCommandApproval({ requestId: "a1", approved: true });
      assert.equal(requests.filter((r) => r.path === "/api/approvals/a1").length, 1);
      assert.equal(host.querySelector<HTMLTextAreaElement>("textarea")?.disabled, true);
      decision.resolve(Response.json({ runId: "r1" }, { status: 202 }));
      await until(() => requests.some((r) => r.path === "/api/sessions/s1?asStored=1"));
      assert.equal(chat.state.resolvingApprovals.size, 1);
      assert.equal(host.querySelector(".ac-card"), null);
      handoff.resolve();
      await until(() => chat.state.agent!.state.isStreaming && chat.hasLiveRun());
    });

    await t.test("running continuation allows queueing and steering", async () => {
      await until(() => host.querySelector<HTMLTextAreaElement>("textarea")?.disabled === false);
      assert.equal(chat.state.resolvingApprovals.size, 0);
      assert.equal(host.querySelector<HTMLButtonElement>('[aria-label="Attach files"]')?.disabled, false);
      const input = host.querySelector<HTMLTextAreaElement>("textarea")!;
      input.value = "use the smaller change";
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await until(() => !!host.querySelector(".queued-steer"));
      click("Steer");
      await until(() => requests.some((r) => r.path === "/api/runs/r1/signal"));
      assert.deepEqual(requests.find((r) => r.path === "/api/runs/r1/signal")?.body, {
        kind: "steer",
        text: "use the smaller change",
        queuedRunId: "q1",
        threadRef: row.threadRef,
        scopeId: row.scopeId,
      });
      assert.equal(chat.state.agent!.state.isStreaming, true);
    });

    await t.test("Stop restores Send and queues during a stalled acknowledgment, then recovers for retry", async () => {
      const streaming = chat.state.agent!.state.streamingMessage as AssistantWork;
      const originalContent = streaming.content;
      const originalWork = streaming.work;
      streaming.content = [
        { type: "text", text: "Investigating the command" },
        { type: "thinking", thinking: "Checking the output" },
      ];
      streaming.work = {
        status: "working",
        activity: [
          { item: item("ToolCall", { seq: 1, createdAt: Date.now(), tool: "exec", body: { command: "sleep 5" } }) },
        ],
      };
      chat.drawActiveChat();
      assert.ok(host.querySelector(".thinking-sheen"));
      assert.ok(host.querySelector(".live-stream"));
      const input = host.querySelector<HTMLTextAreaElement>("textarea")!;
      input.value = "my next instruction";
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      host.querySelector<HTMLButtonElement>('[aria-label="Stop"]')!.click();
      assert.equal(host.querySelector('[aria-label="Stop"]'), null);
      assert.equal(host.querySelector<HTMLButtonElement>('[aria-label="Send"]')?.disabled, false);
      assert.equal(host.querySelector<HTMLButtonElement>('[aria-label="Stopping…"]')?.disabled, true);
      assert.deepEqual(
        [...host.querySelectorAll(".stopped-head")].map((head) => head.textContent?.trim()),
        ["Stopping…"],
      );
      assert.equal(host.querySelector(".live-work-status"), null);
      assert.equal(host.querySelector(".thinking-sheen"), null);
      assert.equal(host.querySelector(".live-stream"), null);
      streaming.work.activity.push({
        marker: "text_start",
        seq: 2,
        createdAt: Date.now(),
        phase: "final_answer",
        streamOffset: 0,
      });
      chat.drawActiveChat();
      assert.equal(
        host.querySelector<HTMLElement & { content: string; isStreaming: boolean }>(
          ".assistant-body > .streaming-text qm-markdown",
        )?.content,
        "Investigating the command",
      );
      assert.ok(
        [...host.querySelectorAll<HTMLElement & { isStreaming: boolean }>("qm-markdown")].every(
          (element) => !element.isStreaming,
        ),
      );
      assert.equal(host.querySelector(".thinking-sheen"), null);
      assert.equal(host.querySelector(".live-stream"), null);
      await until(() => document.activeElement === input);
      assert.equal(input.value, "my next instruction");
      assert.equal(chat.state.agent!.state.isStreaming, true);
      const queuedBefore = requests.filter((r) => r.path === "/api/turn").length;
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await until(() => requests.filter((r) => r.path === "/api/turn").length === queuedBefore + 1);
      await until(() => !!host.querySelector(".queued-steer"));
      assert.equal(host.querySelector<HTMLButtonElement>(".queued-steer")?.disabled, true);
      assert.equal(chat.state.agent!.state.isStreaming, true);
      assert.equal(chat.isStopping(), true);
      stopAck.resolve(Response.json({ error: "unavailable" }, { status: 503 }));
      await until(() => !!host.querySelector('[aria-label="Stop"]'));
      assert.match(chat.composer.state.error, /Could not request stop/);
      assert.equal(host.querySelector<HTMLButtonElement>('[aria-label="Stop"]')?.disabled, false);
      stopAck = deferred<Response>();
      host.querySelector<HTMLButtonElement>('[aria-label="Stop"]')!.click();
      assert.equal(chat.composer.state.error, "");
      assert.equal(host.querySelector('[aria-label="Stop"]'), null);
      stopAck.resolve(Response.json({ accepted: true }));
      await until(
        () => requests.filter((r) => r.path === "/api/runs/r1/signal" && r.body?.kind === "abort").length === 2,
      );
      assert.equal(chat.isStopping(), true);
      assert.equal(chat.state.agent!.state.isStreaming, true);
      streaming.content = originalContent;
      streaming.work = originalWork;
      input.value = "";
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    });

    await t.test("a subsequent pause still requires and accepts another decision", async () => {
      pending = [{ ...approval, requestId: "a2" }];
      continuation.resolve(
        Response.json({ status: "done", result: { status: "pending_approval", pendingApprovals: pending } }),
      );
      await until(() => !chat.state.agent!.state.isStreaming && !!host.querySelector(".ac-card"));
      assert.equal(host.querySelector("textarea")?.placeholder, "Or say what to change");
      decision = deferred<Response>();
      click("Decline");
      await until(() => requests.some((r) => r.path === "/api/approvals/a2"));
      pending = [];
      continuation = deferredRun();
      continuation.resolve(
        Response.json({
          status: "done",
          result: { status: "refused", refusalKind: "approval_denied", reason: "approval declined" },
        }),
      );
      decision.resolve(Response.json({ runId: "r1" }));
      await until(() => !chat.state.agent!.state.isStreaming && chat.state.resolvingApprovals.size === 0);
    });

    await t.test("submission errors restore the approval for retry", async () => {
      submitted = false;
      pending = [approval];
      decision = deferred<Response>();
      mount();
      click("Approve");
      decision.resolve(Response.json({ error: "unavailable" }, { status: 503 }));
      await until(() => chat.state.resolvingApprovals.size === 0 && !!host.querySelector(".ac-card"));
      assert.match(chat.composer.state.error, /unavailable/i);
    });
    await t.test("command-enter approves from anywhere on the page, but not from another field", async () => {
      pending = [{ ...approval, requestId: "k1" }];
      decision = deferred<Response>();
      mount();
      await until(() => !!host.querySelector(".ac-card"));
      const other = document.createElement("input");
      document.body.append(other);
      const press = (target: Element) =>
        target.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
      press(other);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(
        requests.some((r) => r.path === "/api/approvals/k1"),
        false,
      );
      other.remove();
      press(document.body);
      await until(() => requests.some((r) => r.path === "/api/approvals/k1"));
      assert.deepEqual(requests.find((r) => r.path === "/api/approvals/k1")?.body, { approved: true, scope: "once" });
      decision.resolve(Response.json({ error: "unavailable" }, { status: 503 }));
      await until(() => chat.state.resolvingApprovals.size === 0);
    });
    await t.test("one call on a card holding several can be approved on its own", async () => {
      pending = ["b1", "b2"].map((requestId) => ({ ...approval, requestId }));
      decision = deferred<Response>();
      mount();
      click("Approve this one");
      decision.resolve(Response.json({ error: "unavailable" }, { status: 503 }));
      await until(() => chat.state.resolvingApprovals.size === 0);
      assert.deepEqual(requests.find((r) => r.path === "/api/approvals/b1")?.body, { approved: true, scope: "once" });
    });
    await t.test("approving a whole card sends one decision that names every call on it", async () => {
      const call = { ...approval, sessionId: "s1", executesOnApprove: true };
      pending = ["c1", "c2", "c3"].map((requestId) => ({ ...call, requestId }));
      decision = deferred<Response>();
      mount();
      await until(() => host.querySelectorAll(".ac-item").length === 3);
      (host.querySelector<HTMLButtonElement>(".ac-confirm, .ac-approve") as HTMLButtonElement).click();
      decision.resolve(Response.json({ error: "unavailable" }, { status: 503 }));
      await until(() => chat.state.resolvingApprovals.size === 0);
      assert.deepEqual(
        requests.filter((r) => /approvals\/c\d$/.test(r.path)),
        [{ path: "/api/approvals/c1", body: { approved: true, scope: "once", also: ["c2", "c3"] } }],
      );
    });
    await t.test("a conversation that is read-only here still sends each call on its own", async () => {
      chat.mountReadOnly(row as never, []);
      await until(() => host.querySelectorAll(".ac-item").length === 3);
      requests.length = 0;
      (host.querySelector<HTMLButtonElement>(".ac-confirm, .ac-approve") as HTMLButtonElement).click();
      await until(() => requests.some((r) => r.path === "/api/approvals/c3"));
      assert.ok(requests.every((r) => !r.body?.also));
    });
    await t.test("a failed continuation does not leave the composer locked", async () => {
      submitted = false;
      pending = [approval];
      decision = deferred<Response>();
      continuation = deferredRun();
      mount();
      click("Approve");
      decision.resolve(Response.json({ runId: "r1" }));
      await until(() => chat.state.agent!.state.isStreaming && chat.hasLiveRun());
      pending = [];
      continuation.resolve(Response.json({ status: "failed", result: { status: "refused", reason: "run failed" } }));
      await until(() => !chat.state.agent!.state.isStreaming);
      assert.equal(chat.state.resolvingApprovals.size, 0);
      await until(() => host.querySelector<HTMLTextAreaElement>("textarea")?.disabled === false);
    });

    await t.test("settling a previous run cannot clear a repeated approval's submission", async () => {
      submitted = false;
      pending = [{ ...approval, blocksInput: false, executesOnApprove: true }];
      items.push(item("AgentMessage", { seq: 2, turnId: "r0", text: "asking first" }));
      decision = deferred<Response>();
      continuation = deferredRun();
      mount();
      click("Approve");
      decision.resolve(Response.json({ runId: "r1" }));
      await until(() => chat.state.agent!.state.isStreaming && chat.hasLiveRun());
      assert.equal(host.querySelector(".ac-card"), null, "the call just approved is not drawn again while it runs");
      refreshGate = deferred<void>();
      continuation.resolve(
        Response.json({ status: "done", result: { status: "pending_approval", pendingApprovals: pending } }),
      );
      await until(() => !chat.state.agent!.state.isStreaming && !!host.querySelector(".ac-card"));
      decision = deferred<Response>();
      click("Approve");
      assert.equal(chat.state.resolvingApprovals.size, 1);
      refreshGate.resolve();
      refreshGate = undefined;
      await new Promise((resolve) => setTimeout(resolve, 100));
      try {
        assert.equal(chat.state.resolvingApprovals.size, 1);
        assert.equal(host.querySelector<HTMLTextAreaElement>("textarea")?.disabled, true);
      } finally {
        decision.resolve(Response.json({ error: "new request failed" }, { status: 503 }));
        await until(() => chat.state.resolvingApprovals.size === 0);
      }
    });

    await t.test("a late response cannot clear a new pane's pending submission", async () => {
      submitted = false;
      pending = [approval];
      decision = deferred<Response>();
      mount();
      click("Approve");
      const oldDecision = decision;
      decision = deferred<Response>();
      mount();
      click("Approve");
      oldDecision.resolve(Response.json({ error: "old request failed" }, { status: 503 }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(chat.state.resolvingApprovals.size, 1);
      assert.equal(chat.composer.state.error, "");
      assert.equal(host.querySelector<HTMLTextAreaElement>("textarea")?.disabled, true);
      decision.resolve(Response.json({ error: "new request failed" }, { status: 503 }));
      await until(() => chat.state.resolvingApprovals.size === 0);
    });
    await t.test("deleted selection blocks sends, renders transcript and offers explicit replacement", async () => {
      submitted = false;
      pending = [];
      selectedModelId = "deleted-overlay";
      modelDeleted = true;
      mount();
      await chat.composer.refreshRuntimeSelection(row.scopeId, chat.state.agent!, true);
      await until(() => !!host.querySelector('select[aria-label="Replacement model"]'));
      assert.equal(chat.composer.currentModelOption(), undefined);
      assert.match(host.textContent ?? "", /deleted-overlay/);
      assert.match(host.textContent ?? "", /run the command/);
      assert.equal(host.querySelector("textarea"), null);
      assert.equal(host.querySelector("button.send-btn"), null);
      const replacement = host.querySelector<HTMLSelectElement>('select[aria-label="Replacement model"]')!;
      assert.ok([...replacement.options].some((option) => option.value === "replacement-api"));
      const writes = requests.filter((request) => request.path === "/api/turn").length;
      replacement.value = "replacement-api";
      replacement.dispatchEvent(new Event("change", { bubbles: true }));
      await until(() => chat.composer.currentModelOption()?.model.id === "replacement-api");
      assert.equal(selectedModelId, "replacement-api");
      await until(() => !!host.querySelector("textarea"));
      assert.equal(requests.filter((request) => request.path === "/api/turn").length, writes);
      const input = host.querySelector<HTMLTextAreaElement>("textarea")!;
      input.value = "Continue with my chosen replacement";
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      await until(() => host.querySelector<HTMLButtonElement>("button.send-btn")?.disabled === false);
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await until(() => requests.filter((request) => request.path === "/api/turn").length === writes + 1);
      assert.equal(requests.filter((request) => request.path === "/api/turn").at(-1)?.body?.model, "replacement-api");
    });
  } finally {
    handoff.resolve();
    refreshGate?.resolve();
    decision.resolve(Response.json({ error: "test complete" }, { status: 503 }));
    continuation.resolve(Response.json({ status: "done", result: { status: "ok", reply: "done" } }));
    conv?.state.agent?.abort();
    await conv?.state.agent?.waitForIdle();
    conv?.composer.dispose();
    conv?.dispose();
    await vite.close();
    globalThis.fetch = originalFetch;
    dom.window.close();
  }
});
