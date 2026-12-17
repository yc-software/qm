import assert from "node:assert/strict";
import test from "node:test";
import type { Agent } from "@earendil-works/pi-agent-core";
import { JSDOM } from "jsdom";
import { testViteServer } from "./vite-server.ts";
import type { ComposerSurface, ConvCtx } from "../src/conv-types.ts";
import { efforts } from "./model-metadata.ts";

test("a steered queued message shows in the transcript as waiting until model intake or the run ends", async (t) => {
  const dom = new JSDOM('<!doctype html><div id="app"></div><div id="composer"></div>', {
    url: "http://localhost/",
    pretendToBeVisual: true,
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
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    customElements: dom.window.customElements,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    fetch: async () => Response.json({ sessions: [] }),
  };
  const descriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(globals)) {
    descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const vite = await testViteServer();
  let composer: ComposerSurface | undefined;
  try {
    const { appState } = await vite.ssrLoadModule("/src/shell-state.ts");
    const { createComposerSurface } = await vite.ssrLoadModule("/src/composer.ts");
    const { seedRuntimeConfig } = await vite.ssrLoadModule("/src/runtime-config-store.ts");
    const { render } = await vite.ssrLoadModule("lit");
    appState.me = { user: "tester", personalScope: "personal:tester", org: "test" };
    const model = {
      id: "alpha",
      name: "Alpha",
      label: "Alpha",
      buttonLabel: "Alpha",
      provider: "openai",
      api: "openai-responses",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100_000,
      maxTokens: 4096,
      ...efforts(),
    };
    seedRuntimeConfig("personal:tester", {
      scopeId: "personal:tester",
      models: ["alpha"],
      modelCatalog: { alpha: model },
      orgDefault: { modelId: "alpha", revision: 1 },
      effective: { modelId: "alpha" },
      scopeOverride: null,
      upgradeAvailable: false,
    });
    const threadRef = "web:tester:steering";
    const host = document.querySelector<HTMLElement>("#composer")!;
    const agentState = { isStreaming: true, model, messages: [] as unknown[] };
    const agent = { state: agentState } as unknown as Agent;
    let live = true;
    const signalled: string[] = [];
    const draw = (): void => render(composer!.queuedStrip(agent), host);
    const ctx = {
      pane: false,
      chat: {
        state: { agent, host, threadRef, sessionId: "s", scopeId: "personal:tester", resolvingApprovals: new Set() },
        isStopping: () => false,
        hasLiveRun: () => live,
        signalLiveRun: async (_kind: string, _text: string, queuedRunId: string) => {
          signalled.push(queuedRunId);
          return { ok: true };
        },
        drawActiveChat: draw,
        resumeIfIdle() {},
      },
    } as unknown as ConvCtx;
    composer = createComposerSurface(ctx);
    ctx.composer = composer!;
    const waiting = () => composer!.waitingSteers(agent).map((q) => q.text);
    const steer = async (runId: string): Promise<void> => {
      composer!.setQueuedRuns(threadRef, [{ runId, text: "same text" }]);
      draw();
      host.querySelector<HTMLButtonElement>(".queued-steer")!.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(signalled.includes(runId));
      draw();
    };
    const intake = (runId: string, entrySeq: number): void => {
      agentState.messages.push({
        role: "user",
        content: "same text",
        steered: true,
        entrySeq,
        ts: `queued-steer:${threadRef}:${runId}`,
      });
    };

    await t.test("accepting a steer leaves the queue strip and fabricates no transcript entry", async () => {
      await steer("q1");
      assert.deepEqual(composer!.queuedRunsFor(threadRef), []);
      assert.deepEqual(waiting(), ["same text"]);
      assert.equal(host.querySelector(".queued-chip"), null);
      assert.equal(agentState.messages.length, 0);
    });

    await t.test("repeated text settles only the steer whose intake ts arrived", async () => {
      await steer("q2");
      assert.deepEqual(waiting(), ["same text", "same text"]);
      intake("q2", 4);
      draw();
      assert.deepEqual(waiting(), ["same text"]);
      intake("q1", 5);
      draw();
      assert.deepEqual(waiting(), []);
    });

    await t.test("an unrelated steered message with the same text does not settle the waiting steer", async () => {
      await steer("q3");
      agentState.messages.push({ role: "user", content: "same text", steered: true, entrySeq: 6, ts: "other" });
      draw();
      assert.deepEqual(waiting(), ["same text"]);
    });

    await t.test("a file steered directly or from the queue shows in its waiting row before intake", async () => {
      const { setAlwaysSteer } = await vite.ssrLoadModule("/src/core-bridge.ts");
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/blobs")) return Response.json({ blobId: "b1", sizeBytes: 3 });
        const queued = String(init?.body).includes('"midTurn":"queue"');
        if (url.includes("/api/turn"))
          return Response.json(queued ? { runId: "qf" } : { steered: true, steerTs: "steer:file" });
        return Response.json({});
      }) as typeof fetch;
      const file = { id: "a1", type: "image", fileName: "shot.png", mimeType: "image/png", size: 3, content: "AAAA" };
      const send = async (text: string): Promise<void> => {
        composer!.state.draft = text;
        composer!.state.attachments = [file] as never;
        await composer!.submit();
        assert.equal(composer!.state.error, "");
      };
      const files = (text: string) =>
        composer!
          .waitingSteers(agent)
          .find((q) => q.text === text)
          ?.attachments?.map((a) => a.fileName);
      try {
        await send("queued look");
        composer!.setQueuedRuns(threadRef, [{ runId: "qf", text: "queued look", hasAttachments: true }]);
        draw();
        host.querySelector<HTMLButtonElement>(".queued-steer")!.click();
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.deepEqual(files("queued look"), ["shot.png"]);
        intake("qf", 8);
        setAlwaysSteer(true);
        await send("look at this");
        assert.deepEqual(files("look at this"), ["shot.png"]);
        agentState.messages.push({
          role: "user",
          content: "look at this",
          steered: true,
          entrySeq: 7,
          ts: "steer:file",
        });
        assert.deepEqual(
          composer!.waitingSteers(agent).map((q) => q.text),
          ["same text"],
        );
      } finally {
        setAlwaysSteer(false);
        globalThis.fetch = realFetch;
      }
    });

    await t.test("the waiting steer goes when the run ends without intake", async () => {
      agentState.isStreaming = false;
      live = false;
      draw();
      assert.deepEqual(waiting(), []);
      agentState.isStreaming = true;
      live = true;
      draw();
      assert.deepEqual(waiting(), []);
    });
  } finally {
    composer?.dispose?.();
    await vite.close();
    dom.window.close();
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});
