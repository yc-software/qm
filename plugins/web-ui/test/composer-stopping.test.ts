import assert from "node:assert/strict";
import test from "node:test";
import type { Agent } from "@earendil-works/pi-agent-core";
import { JSDOM } from "jsdom";
import { testViteServer } from "./vite-server.ts";
import type { ComposerSurface, ConvCtx } from "../src/conv-types.ts";

test("stopping holds a disabled Stopping… button beside Send and queues every submit path without interrupting the live run", async (t) => {
  const dom = new JSDOM('<!doctype html><div id="app"></div><div id="composer"></div>', {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  Object.defineProperty(dom.window, "matchMedia", {
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  const requests: string[] = [];
  const bodies: string[] = [];
  let respond = async (): Promise<Response> => Response.json({ runId: "queued-test", sessions: [] });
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
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(String(input));
      bodies.push(String(init?.body));
      return respond();
    },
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
    const host = document.querySelector<HTMLElement>("#composer")!;
    let stopping = false;
    let prompts = 0;
    let stops = 0;
    const agentState = { isStreaming: true, model, messages: [] };
    const agent = {
      state: agentState,
      prompt: async () => {
        prompts++;
      },
    } as unknown as Agent;
    const draw = (): void => render(composer!.composerForm(ctx.chat.state.agent!), host);
    const ctx = {
      pane: false,
      chat: {
        state: {
          agent,
          host,
          threadRef: "web:tester:stopping",
          sessionId: "test-session",
          scopeId: null,
          resolvingApprovals: new Set<string>(),
        },
        activePendingApprovals: () => [],
        currentTurnOptions: () => ({ channelName: ctx.chat.state.threadRef }),
        turnRuntime: () => null,
        isStopping: () => stopping,
        hasLiveRun: () => true,
        drawActiveChat: draw,
        stopLiveRun: async () => {
          stops++;
          stopping = true;
          draw();
        },
        notePendingSessionOnSend() {},
        scrollToBottom() {},
      },
    } as unknown as ConvCtx;
    composer = createComposerSurface(ctx);
    ctx.composer = composer!;
    const button = (selector: string): HTMLButtonElement => host.querySelector<HTMLButtonElement>(selector)!;
    const type = (value: string): void => {
      const input = host.querySelector<HTMLTextAreaElement>("textarea")!;
      input.value = value;
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    };
    composer!.state.draft = "Keep this draft";
    draw();
    await t.test("mounted composer focuses immediately with the caret at the end", () => {
      const input = host.querySelector<HTMLTextAreaElement>("textarea")!;
      input.blur();
      composer!.focusComposerEnd();
      assert.equal(dom.window.document.activeElement, input);
      assert.equal(input.selectionStart, input.value.length);
      assert.equal(input.selectionEnd, input.value.length);
    });
    assert.equal(button(".send-btn").disabled, false);
    button(".stop-btn").click();
    assert.equal(stops, 1);
    assert.equal(button(".stop-btn").disabled, true);
    assert.equal(button(".stop-btn").getAttribute("aria-label"), "Stopping…");
    button(".stop-btn").click();
    assert.equal(stops, 1);
    assert.equal(button(".send-btn").getAttribute("aria-label"), "Send");
    assert.equal(button(".send-btn").disabled, false);
    assert.equal(composer!.state.draft, "Keep this draft");
    assert.equal(agentState.isStreaming, true);
    for (const submit of ["enter", "ctrl-enter", "meta-enter", "form"]) {
      await t.test(`${submit} queues while stopping`, async () => {
        type(`Next instruction via ${submit}`);
        assert.equal(button(".send-btn").disabled, false);
        assert.equal(host.querySelector<HTMLTextAreaElement>("textarea")!.disabled, false);
        const before = requests.length;
        if (submit === "form") {
          host
            .querySelector("form")!
            .dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
        } else {
          host.querySelector("textarea")!.dispatchEvent(
            new dom.window.KeyboardEvent("keydown", {
              key: "Enter",
              bubbles: true,
              cancelable: true,
              ctrlKey: submit === "ctrl-enter",
              metaKey: submit === "meta-enter",
            }),
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.deepEqual(requests.slice(before), ["/api/turn"]);
        assert.equal(prompts, 0);
        assert.equal(composer!.state.draft, "");
        assert.equal(agentState.isStreaming, true);
        assert.equal(stopping, true);
      });
    }
    const attachment = {
      id: "test-file",
      type: "document" as const,
      fileName: "draft.txt",
      mimeType: "text/plain",
      size: 1,
      content: "eA==",
    };
    composer!.state.attachments = [attachment];
    draw();
    assert.equal(button(".send-btn").disabled, false, "attachments can be queued while stopping");
    assert.deepEqual(composer!.state.attachments, [attachment]);
    composer!.state.attachments = [];
    stopping = false;
    agentState.isStreaming = false;
    composer!.state.draft = "Resume sending";
    draw();
    assert.equal(button(".send-btn").disabled, false, "sending recovers after stop completes");
    const arrow = button(".send-btn").innerHTML;
    (ctx.chat.state as { ephemeral?: boolean }).ephemeral = true;
    draw();
    assert.notEqual(button(".send-btn").innerHTML, arrow);
    (ctx.chat.state as { ephemeral?: boolean }).ephemeral = false;
    host.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(prompts, 1, "normal submission still works");
    agentState.isStreaming = true;
    composer!.state.draft = "Queue normally";
    draw();
    assert.equal(button(".send-btn").disabled, false);
    host.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(requests, Array(5).fill("/api/turn"), "normal queue submission still works");
    composer!.state.draft = "Preparing attachment";
    composer!.state.processingFiles = true;
    draw();
    assert.equal(button(".send-btn").disabled, true, "queue shares file-processing guard");
    const { newChatDraftKey, storedDraft } = await vite.ssrLoadModule("/src/drafts.ts");
    const { personasState } = await vite.ssrLoadModule("/src/shell-state.ts");
    const { sessionsState } = await vite.ssrLoadModule("/src/sessions.ts");
    const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));
    const open = (threadRef: string, sessionId: string | null = "test-session", isStreaming = true): void => {
      composer!.resetComposer();
      const next = { state: { isStreaming, model, messages: [] } } as unknown as Agent;
      Object.assign(ctx.chat.state, { agent: next, threadRef, sessionId });
      composer!.state.draft = storedDraft(threadRef);
      draw();
    };
    const submit = (): boolean =>
      host.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    const failLater = (): (() => void) => {
      const held: Array<(error: Error) => void> = [];
      respond = () => new Promise((_, reject) => held.push(reject));
      return async () => {
        respond = () => Promise.reject(new Error("Service unavailable"));
        for (const reject of held) reject(new Error("Service unavailable"));
        await settle();
      };
    };
    const send = async (text: string, files: (typeof attachment)[] = []): Promise<void> => {
      composer!.state.attachments = files;
      type(text);
      submit();
      await settle();
    };
    await t.test("a failed follow-up comes back only while its chat is on screen", async () => {
      open("web:tester:alpha");
      let fail = failLater();
      await send("Follow up on Alpha");
      await fail();
      assert.equal(storedDraft("web:tester:alpha"), "Follow up on Alpha", "a restored follow-up is saved");
      fail = failLater();
      submit();
      await settle();
      open("web:tester:beta");
      type("For Beta");
      await fail();
      assert.equal(composer!.state.draft, "For Beta");
      open("web:tester:alpha");
      assert.equal(host.querySelector<HTMLTextAreaElement>("textarea")!.value, "", "it may have been sent already");
      const dropped = JSON.parse(bodies.at(-1)!).idempotencyKey;
      await send("Follow up on Alpha");
      assert.notEqual(JSON.parse(bodies.at(-1)!).idempotencyKey, dropped, "the same words typed later are a new send");
      composer!.state.attachments = [attachment];
      submit();
      open("web:tester:beta");
      open("web:tester:alpha");
      await settle();
      assert.deepEqual(composer!.state.attachments, [attachment], "its files return once the person is back in it");
    });
    await t.test("an unchanged retry after the chat went idle reuses the first request's key", async () => {
      open("web:tester:gamma");
      await send("Retry me");
      const sent: { idempotencyKey?: string }[] = [];
      const first = JSON.parse(bodies.at(-1)!).idempotencyKey;
      open("web:tester:gamma", "test-session", false);
      const idle = ctx.chat.state.agent!;
      let finish!: () => void;
      idle.prompt = async (message: unknown) => {
        sent.push(message as { idempotencyKey?: string });
        if (sent.length === 1) throw new Error("lost");
        if (sent.length === 2) idle.state.messages.push({ role: "assistant", sendFailed: "attachments" } as never);
        else await new Promise<void>((resolve) => (finish = resolve));
      };
      for (let attempt = 0; attempt < 3; attempt++) {
        submit();
        await settle();
      }
      assert.ok(sent.length === 3 && sent.every((message) => message.idempotencyKey === first));
      (idle.state as { isStreaming: boolean }).isStreaming = true;
      respond = async () => Response.json({ runId: "queued-test" });
      await send("Retry me");
      assert.notEqual(JSON.parse(bodies.at(-1)!).idempotencyKey, first);
      finish();
    });
    await t.test("a message the chat refuses outright comes back with its error", async () => {
      open("web:tester:alpha", "test-session", false);
      ctx.chat.state.agent!.prompt = () => Promise.reject(new Error("Agent is already processing a prompt."));
      await send("Not accepted");
      assert.equal(composer!.state.draft, "Not accepted");
      assert.equal(composer!.state.error, "Agent is already processing a prompt.");
    });
    await t.test("a queued message keeps the turn options of the chat it was sent from", async () => {
      open("web:tester:alpha");
      let resume!: () => void;
      respond = () => new Promise((resolve) => (resume = () => resolve(Response.json({ runId: "queued-test" }))));
      await send("With a file", [attachment]);
      open("web:tester:beta");
      respond = async () => Response.json({ runId: "queued-test" });
      resume();
      await settle();
      assert.equal(JSON.parse(bodies.at(-1)!).channelName, "web:tester:alpha");
    });
    await t.test("a bot chat that fails to start keeps its message out of the new chat opened meanwhile", async () => {
      personasState.list = [{ id: "p1", name: "Bo", description: "", icon: { kind: "emoji", value: "🤖" } }];
      open("web:tester:new", null, false);
      button(".route-bot").click();
      [...host.querySelectorAll<HTMLButtonElement>(".route-menu .menu-option")].at(-1)!.click();
      const fail = failLater();
      await send("For Bo only");
      open("web:tester:newer", null, false);
      type("Second idea");
      await fail();
      assert.deepEqual([composer!.state.draft, storedDraft(newChatDraftKey("tester"))], ["Second idea", "Second idea"]);
      assert.equal(storedDraft("web:tester:new"), "For Bo only");
      assert.ok(sessionsState.list.some((session: { threadRef: string }) => session.threadRef === "web:tester:new"));
    });
    await t.test("a fire-and-forget send leaves the draft of the chat opened right after it alone", async () => {
      open("web:tester:new", null, false);
      ctx.chat.state.fireAndForget = true;
      type("Fire this");
      submit();
      open("web:tester:beta");
      await settle();
      assert.equal(storedDraft("web:tester:beta"), "For Beta");
    });
    await t.test("a file still loading when the person switches chats is not attached to the next chat", async () => {
      open("web:tester:alpha");
      let loaded!: (bytes: ArrayBuffer) => void;
      const file = { name: "a.txt", type: "text/plain", size: 1, arrayBuffer: () => new Promise((r) => (loaded = r)) };
      const picker = host.querySelector<HTMLInputElement>(".file-input")!;
      Object.defineProperty(picker, "files", { configurable: true, value: [file] });
      picker.dispatchEvent(new dom.window.Event("change"));
      await settle();
      open("web:tester:beta");
      composer!.state.processingFiles = true;
      loaded(new ArrayBuffer(1));
      await settle();
      assert.deepEqual(composer!.state.attachments, []);
      assert.equal(composer!.state.processingFiles, true, "the next chat's own file load is still in progress");
    });
    await t.test("a failed send skips a composer that left the page for the pane showing its chat", async () => {
      open("web:tester:alpha");
      const fail = failLater();
      await send("Sent before the split");
      const first = JSON.parse(bodies.at(-1)!);
      const paneChat = { ...ctx.chat, state: { ...ctx.chat.state }, drawActiveChat() {} };
      const pane = createComposerSurface({ ...ctx, chat: paneChat } as unknown as ConvCtx);
      ctx.chat.state.host = null;
      await fail();
      ctx.chat.state.host = host;
      open("web:tester:beta");
      respond = async () => Response.json({ runId: "queued-test" });
      await send("From Beta");
      await Promise.all([pane.submit(), settle()]);
      const retry = JSON.parse(bodies.at(-1)!);
      assert.deepEqual([retry.text, retry.idempotencyKey], ["Sent before the split", first.idempotencyKey]);
      pane.dispose();
    });
    await t.test("a possibly sent follow-up stays out of what was typed after its chat was reopened", async () => {
      open("web:tester:alpha");
      const fail = failLater();
      await send("Maybe sent");
      open("web:tester:beta");
      open("web:tester:alpha");
      type("Newer note");
      await fail();
      assert.equal(composer!.state.draft, "Newer note");
      const stay = failLater();
      submit();
      await settle();
      type("Typed while waiting");
      await stay();
      assert.equal(composer!.state.draft, "Typed while waiting");
      assert.deepEqual([composer!.state.unsent.at(-1)?.text, composer!.state.attachments], ["Newer note", []]);
      const more = failLater();
      submit();
      await settle();
      composer!.state.attachments = [attachment];
      await more();
      assert.deepEqual([composer!.state.draft, composer!.state.attachments], ["", [attachment]]);
      assert.deepEqual(composer!.state.unsent.at(-1)?.text, "Typed while waiting");
    });
    await t.test("a composer closed while its send was in flight hands its text and files to its owner", async () => {
      open("web:tester:alpha");
      const fail = failLater();
      const kept: unknown[] = [];
      const ownChat = { ...ctx.chat, state: { ...ctx.chat.state }, drawActiveChat() {} };
      const owned = createComposerSurface({ ...ctx, chat: ownChat } as unknown as ConvCtx, {
        keepUnsent: (text: string, files: unknown) => kept.push(text, files),
      });
      owned.state.draft = "Closed while sending";
      void owned.submit();
      await settle();
      Object.assign(owned.state, { draft: "Typed in the panel", attachments: [attachment] });
      await fail();
      assert.deepEqual(
        [owned.state.draft, owned.state.unsent[0]?.text],
        ["Typed in the panel", "Closed while sending"],
      );
      const closed = failLater();
      void owned.submit();
      await settle();
      owned.dispose();
      open("web:tester:beta");
      await closed();
      assert.deepEqual(kept, ["Typed in the panel", [attachment]]);
    });
  } finally {
    composer?.dispose();
    await vite.close();
    dom.window.close();
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});
