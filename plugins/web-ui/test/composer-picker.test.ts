import assert from "node:assert/strict";
import test from "node:test";
import type { Agent } from "@earendil-works/pi-agent-core";
import { JSDOM } from "jsdom";
import { testViteServer } from "./vite-server.ts";
import type { ComposerSurface, ConvCtx } from "../src/conv-types.ts";
import type { RuntimeConfig } from "../src/runtime-config-cache.ts";
import type { ModelMetadata } from "../src/pi-models.ts";
import type { LoadoutEntry } from "../src/composer-loadout.ts";

function model(id: string, label: string, provider = "anthropic"): ModelMetadata {
  return {
    id,
    name: label,
    label,
    buttonLabel: label,
    provider,
    api: provider === "openai" ? "openai-responses" : "anthropic-messages",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 4096,
    fastMode: true,
  };
}

test("the personal-account picker preserves composer choices and saves context defaults", async () => {
  const dom = new JSDOM('<!doctype html><div id="app"></div><div id="composer"></div>', {
    url: "http://localhost/web-ui/",
    pretendToBeVisual: true,
  });
  Object.defineProperty(dom.window, "matchMedia", {
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, "offsetParent", {
    configurable: true,
    get() {
      return this.hidden ? null : dom.window.document.body;
    },
  });
  dom.window.HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  dom.window.HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
    this.dispatchEvent(new dom.window.Event("close"));
  };
  const updates: Record<string, unknown>[] = [];
  let failNextGet = true;
  let runtimeReads = 0;
  let failNextPut = false;
  let deferNextPut = false;
  let pendingPut: Promise<void> | undefined;
  const extraComposers: ComposerSurface[] = [];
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
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    customElements: dom.window.customElements,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("/api/runtime-config") && init?.method !== "PUT") {
        runtimeReads++;
        if (failNextGet) {
          failNextGet = false;
          return Response.json({ error: "initial load failed" }, { status: 500 });
        }
        return Response.json(config);
      }
      if (String(input) !== "/api/runtime-config" || init?.method !== "PUT")
        throw new Error(`Unexpected request: ${String(input)}`);
      if (failNextPut) {
        failNextPut = false;
        return Response.json({ error: "default save failed" }, { status: 500 });
      }
      const change = JSON.parse(String(init.body));
      updates.push(change);
      if (deferNextPut) {
        deferNextPut = false;
        await pendingPut;
      }
      if (change.inherit) return Response.json({ ...config, effective: config.orgDefault, scopeOverride: null });
      const effective = {
        modelId: change.modelId,
        effortLevel: change.effortLevel,
        fastMode: change.fastMode,
      };
      return new Response(
        JSON.stringify({
          ...config,
          scopeId: change.scopeId,
          effective,
          scopeOverride: { ...effective, orgRevision: 1 },
        }),
        {
          headers: { "content-type": "application/json" },
        },
      );
    },
  };
  const descriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(globals)) {
    descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const config: RuntimeConfig = {
    scopeId: "personal:tester",
    models: ["alpha", "beta", "gamma", "delta", "epsilon"],
    modelCatalog: {
      alpha: model("alpha", "Alpha"),
      beta: model("beta", "Beta", "openai"),
      gamma: model("gamma", "Gamma", "openai"),
      delta: model("delta", "Delta"),
      epsilon: model("epsilon", "Epsilon"),
    },
    orgDefault: { modelId: "alpha", revision: 1 },
    effective: { modelId: "alpha" },
    scopeOverride: null,
    upgradeAvailable: false,
    fastModeModelIds: ["alpha", "beta"],
  };
  localStorage.setItem(
    "web-ui:loadout",
    JSON.stringify([
      { value: "pi:beta", effort: "xhigh", fast: false },
      { value: "claude:alpha", effort: "high", fast: true },
      { value: "gamma", effort: "medium", fast: false },
    ]),
  );
  localStorage.setItem("web-ui:model-picks", JSON.stringify([["web:tester:picker-test", "pi:alpha"]]));
  const vite = await testViteServer();
  let composer: ComposerSurface | undefined;
  let siblingComposer: ComposerSurface | undefined;
  let resetContext: (() => void) | undefined;
  try {
    const { appState } = await vite.ssrLoadModule("/src/shell-state.ts");
    const { createComposerSurface } = await vite.ssrLoadModule("/src/composer.ts");
    const { render } = await vite.ssrLoadModule("lit");
    appState.me = {
      user: "tester",
      personalScope: "personal:tester",
      org: "test",
      individualModelAuth: true,
      modelAuthConnected: true,
    };
    const host = document.querySelector<HTMLElement>("#composer")!;
    const agent = { state: { isStreaming: false, messages: [] } } as unknown as Agent;
    const draw = (): void => render(composer!.composerForm(agent), host);
    const ctx = {
      pane: false,
      chat: {
        state: {
          agent,
          host,
          threadRef: "web:tester:picker-test",
          sessionId: null,
          scopeId: null,
          resolvingApprovals: new Set<string>(),
        },
        activePendingApprovals: () => [],
        turnRuntime: () => null,
        hasLiveRun: () => false,
        drawActiveChat: draw,
      },
    } as unknown as ConvCtx;
    const mount = async (): Promise<void> => {
      composer?.dispose();
      composer = createComposerSurface(ctx);
      ctx.composer = composer!;
      await composer!.refreshRuntimeSelection(null, agent);
    };
    const tick = async (): Promise<void> => {
      await new Promise<void>((resolve) => dom.window.requestAnimationFrame(() => resolve()));
    };
    const button = (selector: string): HTMLButtonElement => {
      if (selector !== ".loadout-button" && !host.querySelector(".loadout-popover"))
        host.querySelector<HTMLButtonElement>(".loadout-button")!.click();
      const target = host.querySelector<HTMLButtonElement>(selector);
      assert.ok(target, `button exists: ${selector}`);
      return target;
    };
    const pick = (label: string): HTMLButtonElement => {
      if (!host.querySelector(".loadout-popover")) button(".loadout-button").click();
      const target = [...host.querySelectorAll<HTMLButtonElement>(".loadout-pick")].find(
        (row) => row.querySelector(".loadout-name")?.textContent === label,
      );
      assert.ok(target, `saved model exists: ${label}`);
      return target;
    };
    const saved = (): LoadoutEntry[] => JSON.parse(localStorage.getItem("web-ui:loadout") ?? "[]");
    const names = (): Array<string | null> =>
      [...host.querySelectorAll(".loadout-pick .loadout-name")].map((row) => row.textContent);

    await mount();
    assert.match(composer!.state.error, /Could not load runtime settings/);
    await composer!.refreshRuntimeSelection(null, agent);
    assert.equal(composer!.state.error, "", "a successful retry clears the runtime-load notice");
    assert.equal(agent.state.model.id, "alpha", "saved prefixed selection resolves against the current catalog");
    assert.deepEqual(JSON.parse(localStorage.getItem("web-ui:model-picks")!), [["web:tester:picker-test", "alpha"]]);
    assert.deepEqual(saved(), [
      { value: "beta", effort: "xhigh", fast: false },
      { value: "alpha", effort: "high", fast: true },
      { value: "gamma", effort: "medium", fast: false },
    ]);
    composer!.state.error = "Couldn't attach the files, so the message wasn't sent. Try again.";
    await composer!.refreshRuntimeSelection(null, agent, true);
    assert.match(
      composer!.state.error,
      /wasn't sent/,
      "the end-of-turn runtime refresh leaves unrelated notices (a held send) on screen",
    );
    composer!.state.error = "";
    assert.equal(composer!.state.effortLevel, "high", "retry restores saved preset effort");
    assert.equal(composer!.state.fastMode, true, "retry restores saved preset Fast");
    await composer!.refreshRuntimeSelection(null, agent, true);
    assert.equal(composer!.state.effortLevel, "high", "identical refresh preserves restored effort");
    assert.equal(composer!.state.fastMode, true, "identical refresh preserves restored Fast");
    const modelTrigger = button(".loadout-button");
    const modelLabel = modelTrigger.querySelector<HTMLElement>(".menu-label")!;
    let visibleLabel = false;
    modelLabel.getClientRects = () => ({ length: visibleLabel ? 1 : 0 }) as DOMRectList;
    const hoverModel = () => {
      modelTrigger.dispatchEvent(new dom.window.MouseEvent("mouseenter"));
      return modelTrigger.hasAttribute("data-qm-tooltip-anchor");
    };
    assert.equal(hoverModel(), false, "ordinary composers retain their original empty tooltip");
    host.className = "split-canvas single-pane";
    assert.equal(hoverModel(), false, "single-pane canvases retain the ordinary tooltip");
    host.classList.remove("single-pane");
    assert.equal(hoverModel(), true, "the compact split picker identifies its hidden model label");
    visibleLabel = true;
    assert.equal(hoverModel(), false, "visible split model labels need no tooltip");
    host.className = "";
    assert.equal(hoverModel(), false, "leaving split view restores the ordinary tooltip");
    Reflect.deleteProperty(modelLabel, "getClientRects");
    const readsBeforeWake = runtimeReads;
    failNextGet = true;
    document.dispatchEvent(new dom.window.Event("visibilitychange"));
    await tick();
    assert.equal(runtimeReads, readsBeforeWake + 1, "waking revalidates runtime settings");
    assert.equal(composer!.state.error, "", "a failed wake revalidation keeps the cached settings quietly");
    assert.equal(composer!.state.effortLevel, "high", "a failed wake revalidation keeps the selection");
    window.dispatchEvent(new dom.window.Event("online"));
    await tick();
    assert.equal(runtimeReads, readsBeforeWake + 2, "coming back online retries the revalidation");
    assert.equal(composer!.state.error, "");
    const readsBeforeAccountChange = runtimeReads;
    appState.me.individualModelAuth = false;
    window.dispatchEvent(new dom.window.CustomEvent("model-account-changed"));
    await tick();
    assert.equal(runtimeReads, readsBeforeAccountChange + 1);
    assert.ok(host.querySelector(".loadout-button"));
    appState.me.individualModelAuth = true;
    draw();
    const siblingHost = document.createElement("section");
    document.body.append(siblingHost);
    const siblingAgent = { state: { isStreaming: false, messages: [] } } as unknown as Agent;
    const siblingCtx = {
      ...ctx,
      chat: {
        ...ctx.chat,
        state: { ...ctx.chat.state, host: siblingHost, agent: siblingAgent, threadRef: "web:tester:sibling" },
        drawActiveChat: () => render(siblingComposer!.composerForm(siblingAgent), siblingHost),
      },
    } as unknown as ConvCtx;
    siblingComposer = createComposerSurface(siblingCtx);
    await siblingComposer!.refreshRuntimeSelection(null, siblingAgent);
    siblingHost.querySelector<HTMLButtonElement>(".loadout-button")!.click();
    failNextPut = true;
    siblingHost.querySelector<HTMLButtonElement>('[aria-label="Make Beta default"]')!.click();
    await tick();
    assert.match(siblingComposer!.state.error, /default save failed/);
    assert.equal(siblingComposer!.currentModelOption()?.value, "alpha");
    assert.equal(siblingComposer!.state.effortLevel, "high");
    assert.equal(siblingComposer!.state.fastMode, true);
    assert.ok(!new Map(JSON.parse(localStorage.getItem("web-ui:model-picks") ?? "[]")).has("web:tester:sibling"));
    assert.equal(host.querySelectorAll('.composer-toolbar [aria-haspopup="menu"]').length, 1);
    button(".loadout-button").click();
    await tick();
    assert.deepEqual(names(), ["Beta", "Alpha", "Gamma"]);
    assert.ok(pick("Beta").querySelector('[aria-label="OpenAI"]'));
    assert.ok(pick("Gamma").querySelector('[aria-label="OpenAI"]'));
    assert.equal(host.querySelectorAll(".loadout-default").length, 1);
    assert.equal(pick("Alpha").querySelector(".loadout-default")?.textContent, "my default");
    pick("Beta").click();
    assert.equal(pick("Beta").getAttribute("aria-checked"), "true");
    assert.equal(pick("Beta").querySelector(".loadout-default"), null);
    assert.equal(pick("Alpha").querySelector(".loadout-default")?.textContent, "my default");
    pick("Alpha").click();
    assert.equal(composer!.currentModelOption()?.value, "alpha");
    assert.equal(agent.state.model.id, "alpha");
    assert.deepEqual(saved(), [
      { value: "beta", effort: "xhigh", fast: false },
      { value: "alpha", effort: "high", fast: true },
      { value: "gamma", effort: "medium", fast: false },
    ]);

    button('[data-loadout-section="add"]').click();
    await tick();
    const catalog = [...host.querySelectorAll(".loadout-submenu .menu-option")].map((item) =>
      item.getAttribute("aria-label"),
    );
    assert.ok(catalog.includes("Use Beta"), "presets stay findable in the full model list");
    assert.ok(catalog.includes("Add Delta to presets"));
    button('[aria-label="Use Beta"]').click();
    assert.equal(composer!.currentModelOption()?.value, "beta");
    assert.equal(composer!.state.effortLevel, "xhigh");
    button(".loadout-button").click();

    pick("Beta").click();
    assert.equal(composer!.currentModelOption()?.value, "beta");
    pick("Alpha").click();
    assert.equal(composer!.currentModelOption()?.value, "alpha");
    assert.equal(composer!.state.effortLevel, "high");
    assert.equal(composer!.state.fastMode, true);

    await mount();
    assert.equal(composer!.currentModelOption()?.value, "alpha");
    assert.equal(composer!.state.effortLevel, "high");
    assert.equal(composer!.state.fastMode, true);
    button(".loadout-button").click();
    assert.deepEqual(names(), ["Beta", "Alpha", "Gamma"]);
    await tick();

    ctx.chat.state.threadRef = "web:tester:picker-new-thread";
    await mount();
    assert.equal(composer!.currentModelOption()?.value, "alpha");
    assert.equal(agent.state.model.id, "alpha");
    assert.equal(composer!.state.effortLevel, "high");
    assert.equal(composer!.state.fastMode, true);
    button(".loadout-button").click();
    assert.deepEqual(names(), ["Beta", "Alpha", "Gamma"]);

    const fast = button('[aria-label="Fast"][role="menuitemcheckbox"]');
    assert.equal(fast.disabled, false);
    assert.equal(fast.getAttribute("aria-checked"), "true");
    fast.click();
    assert.equal(composer!.state.fastMode, false);
    assert.equal(composer!.state.effortLevel, "high");
    assert.deepEqual(names(), ["Beta", "Alpha", "Gamma"]);
    assert.equal(button('[aria-label="Fast"][role="menuitemcheckbox"]').disabled, false);
    pick("Gamma").click();
    button(".loadout-button").click();
    assert.equal(
      button('[aria-label="Fast"][role="menuitemcheckbox"]').querySelector(".loadout-shortcut")?.textContent,
      "Not supported by this model",
    );
    assert.equal(button('[aria-label="Fast"][role="menuitemcheckbox"]').disabled, true);
    assert.equal(button('[aria-label="Fast"][role="menuitemcheckbox"]').getAttribute("aria-checked"), "false");
    pick("Alpha").click();
    button(".loadout-button").click();
    assert.equal(button('[aria-label="Fast"][role="menuitemcheckbox"]').disabled, false);
    await tick();

    button('[data-loadout-section="effort"]').click();
    await tick();
    assert.ok(host.querySelector(".loadout-submenu"));
    assert.equal(composer!.closeMenus(), true);
    draw();
    assert.equal(host.querySelector(".loadout-popover"), null);
    button(".loadout-button").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await tick();
    assert.ok(host.querySelector(".loadout-popover"));
    assert.equal(host.querySelector(".loadout-submenu"), null);
    assert.equal(document.activeElement?.matches(".loadout-pick"), true);
    const shown: boolean[] = [];
    dom.window.HTMLElement.prototype.showPopover = function () {
      shown.push(this.isConnected);
    };
    host.remove();
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    await tick();
    document.body.append(host);
    draw();
    await tick();
    assert.deepEqual([...new Set(shown)], [true]);
    assert.equal(host.querySelector(".model-settings-trigger"), null);
    assert.equal(document.querySelector(".model-settings-modal"), null);
    pick("Alpha").click();
    const current = {
      value: composer!.currentModelOption()?.value,
      effort: composer!.state.effortLevel,
      fast: composer!.state.fastMode,
    };
    const betaDefault = pick("Beta")
      .closest(".loadout-row")!
      .querySelector<HTMLButtonElement>(".loadout-make-default")!;
    betaDefault.click();
    await tick();
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0], {
      modelId: "beta",
      effortLevel: "xhigh",
      fastMode: false,
      scopeId: config.scopeId,
    });
    assert.deepEqual(
      {
        value: composer!.currentModelOption()?.value,
        effort: composer!.state.effortLevel,
        fast: composer!.state.fastMode,
      },
      current,
    );
    assert.equal(siblingComposer!.currentModelOption()?.value, "beta", "failed save did not pin an untouched sibling");
    assert.equal(siblingComposer!.state.effortLevel, "xhigh", "sibling follows the new default effort");
    assert.equal(siblingComposer!.state.fastMode, false, "sibling follows the new default Fast setting");
    assert.equal(siblingAgent.state.model.id, "beta");
    assert.equal(pick("Beta").querySelector(".loadout-default")?.textContent, "my default");
    assert.equal(pick("Beta").querySelector(".loadout-default svg"), null);
    assert.ok(pick("Beta").closest(".loadout-row")!.querySelector(".loadout-default-star svg"));
    assert.equal(pick("Beta").closest(".loadout-row")!.querySelector(".loadout-make-default"), null);
    assert.equal(pick("Alpha").getAttribute("aria-checked"), "true");
    button('[data-loadout-section="add"]').click();
    await tick();
    button(".loadout-back").hidden = true;
    const search = host.querySelector<HTMLInputElement>(".loadout-search input")!;
    const results = [...host.querySelectorAll<HTMLButtonElement>(".loadout-submenu .menu-option")];
    assert.equal(results.length, 5);
    search.focus();
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    assert.equal(document.activeElement, results.at(-1));
    search.focus();
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    assert.equal(document.activeElement, results[0]);
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await tick();
    assert.equal(document.activeElement, button('[data-loadout-section="add"]'));
    pick("Gamma").click();
    assert.equal(updates.length, 1);
    await tick();
    for (const field of ["effortLevel", "fastMode"] as const) {
      const pendingHost = document.createElement("section");
      document.body.append(pendingHost);
      const pendingAgent = { state: { isStreaming: false, messages: [] } } as unknown as Agent;
      const pendingCtx = {
        ...ctx,
        chat: {
          ...ctx.chat,
          state: {
            ...ctx.chat.state,
            host: pendingHost,
            agent: pendingAgent,
            threadRef: `web:tester:pending-${field}`,
          },
          drawActiveChat: () => render(pendingComposer.composerForm(pendingAgent), pendingHost),
        },
      } as unknown as ConvCtx;
      const pendingComposer = createComposerSurface(pendingCtx) as ComposerSurface;
      extraComposers.push(pendingComposer);
      await pendingComposer.refreshRuntimeSelection(null, pendingAgent);
      const selectedBefore = pendingComposer.currentModelOption()!;
      const effortBefore = pendingComposer.state.effortLevel;
      const fastBefore = pendingComposer.state.fastMode;
      pendingHost.querySelector<HTMLButtonElement>(".loadout-button")!.click();
      const target = [...pendingHost.querySelectorAll<HTMLButtonElement>(".loadout-make-default")].find(
        (button) => button.getAttribute("aria-label") !== `Make ${selectedBefore.label} default`,
      );
      assert.ok(target);
      deferNextPut = true;
      const gate = Promise.withResolvers<void>();
      pendingPut = gate.promise;
      target.click();
      await tick();
      assert.equal(deferNextPut, false, "default save is pending");
      if (field === "effortLevel") pendingComposer.state.effortLevel = "high";
      else pendingComposer.state.fastMode = !fastBefore;
      gate.resolve();
      await tick();
      assert.equal(
        pendingComposer.currentModelOption()?.value,
        selectedBefore.value,
        `${field} edit does not change the selected model during a default save`,
      );
      assert.equal(pendingComposer.state.effortLevel, field === "effortLevel" ? "high" : effortBefore);
      assert.equal(pendingComposer.state.fastMode, field === "fastMode" ? !fastBefore : fastBefore);
      pendingComposer.dispose();
    }

    const context = await vite.ssrLoadModule("/src/context-model.ts");
    resetContext = context.resetContextModel;
    const contextHost = document.createElement("section");
    document.body.append(contextHost);
    const { replaceChildrenPreservingFocus } = await vite.ssrLoadModule("/src/pane-focus.ts");
    const drawContext = () => {
      const next = document.createElement("div");
      render(context.contextModelSection(config.scopeId), next);
      replaceChildrenPreservingFocus(contextHost, next);
    };
    await context.loadContextModel(config.scopeId, drawContext);
    const contextButton = (selector: string): HTMLButtonElement => {
      const result = contextHost.querySelector<HTMLButtonElement>(selector);
      assert.ok(result, `context button exists: ${selector}`);
      return result;
    };
    contextButton(".loadout-button").click();
    assert.ok(contextHost.querySelector('[role="menu"][aria-label="Model settings"]'));
    assert.equal(contextHost.querySelector("select"), null);
    assert.equal(contextHost.querySelector(".loadout-make-default"), null);
    assert.ok(contextHost.querySelector(".loadout-row:not(.active) .loadout-remove"));
    assert.equal(contextHost.querySelector(".loadout-row.active .loadout-remove"), null);
    const betaPreset = [...contextHost.querySelectorAll<HTMLButtonElement>(".loadout-pick")].find((item) =>
      item.textContent?.includes("Beta"),
    );
    assert.ok(betaPreset);
    betaPreset.click();
    await tick();
    assert.equal(context.contextModelState.config.effective.modelId, "beta");
    assert.equal(contextHost.querySelector(".loadout-popover"), null);
    contextButton(".loadout-button").click();
    contextButton('[data-loadout-section="effort"]').click();
    const high = [...contextHost.querySelectorAll<HTMLButtonElement>(".loadout-effort")].find(
      (item) => item.textContent?.trim() === "High",
    );
    assert.ok(high);
    const gate = Promise.withResolvers<void>();
    pendingPut = gate.promise;
    deferNextPut = true;
    high.click();
    assert.equal(contextButton(".loadout-button").disabled, true);
    assert.match(contextButton(".loadout-button").getAttribute("aria-label") ?? "", /High effort/);
    await tick();
    gate.resolve();
    await tick();
    assert.equal(context.contextModelState.config.effective.effortLevel, "high");
    assert.equal(contextButton(".loadout-button").disabled, false);
    contextButton('[aria-label="Fast"][role="menuitemcheckbox"]').click();
    await tick();
    assert.equal(context.contextModelState.config.effective.fastMode, true);
    assert.equal(updates.at(-1)?.effortLevel, "high");
    failNextPut = true;
    contextButton('[aria-label="Fast"][role="menuitemcheckbox"]').click();
    await tick();
    assert.match(contextHost.textContent ?? "", /default save failed/);
    assert.equal(context.contextModelState.config.effective.fastMode, true);
    assert.equal(contextButton('[aria-label="Fast"][role="menuitemcheckbox"]').getAttribute("aria-checked"), "true");
    contextButton(".loadout-button").dispatchEvent(
      new KeyboardEvent("keydown", { code: "KeyE", metaKey: true, shiftKey: true, bubbles: true, cancelable: true }),
    );
    await tick();
    assert.equal(context.contextModelState.config.effective.fastMode, false);
    contextButton(".loadout-foot-btn").click();
    await tick();
    assert.equal(context.contextModelState.config.scopeOverride, null);
    assert.doesNotMatch(contextHost.textContent ?? "", /Following the org default/);
    assert.equal(contextHost.querySelector(".loadout-foot-btn"), null);
    contextButton(".loadout-popover").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await tick();
    assert.equal(contextHost.querySelector(".loadout-popover"), null);
    assert.equal(document.activeElement, contextButton(".loadout-button"));
    contextButton(".loadout-button").click();
    document.body.click();
    assert.equal(contextHost.querySelector(".loadout-popover"), null);
    contextButton(".loadout-button").click();
    contextButton('[data-loadout-section="add"]').click();
    for (const query of ["D", "De", "Del"]) {
      const input = contextHost.querySelector<HTMLInputElement>(".loadout-search input")!;
      input.focus();
      input.value = query;
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      const focused = contextHost.querySelector<HTMLInputElement>(".loadout-search input");
      assert.equal(document.activeElement, focused);
      assert.equal(focused?.value, query);
    }
    contextButton('[aria-label="Add Delta to presets"]').click();
    await tick();
    assert.equal(contextHost.querySelector(".loadout-popover"), null);
    assert.equal(context.contextModelState.config.effective.modelId, "delta");
    context.resetContextModel();
    drawContext();
    assert.equal(contextHost.querySelector(".context-model"), null);
    const { seedRuntimeConfig } = await vite.ssrLoadModule("/src/runtime-config-store.ts");
    const staleScope = "personal:stale-default";
    seedRuntimeConfig(staleScope, {
      ...config,
      scopeId: staleScope,
      effective: { modelId: "retired" },
      orgDefault: { modelId: "retired", revision: 1 },
      scopeOverride: null,
    });
    localStorage.removeItem("web-ui:loadout");
    const drawStale = () => {
      const next = document.createElement("div");
      render(context.contextModelSection(staleScope), next);
      replaceChildrenPreservingFocus(contextHost, next);
    };
    await context.loadContextModel(staleScope, drawStale);
    assert.match(contextHost.textContent ?? "", /retired.*no longer offered/);
    contextButton(".loadout-button").click();
    contextButton('[data-loadout-section="add"]').click();
    contextButton('[aria-label="Add Beta to presets"]').click();
    await tick();
    assert.deepEqual(updates.at(-1), {
      scopeId: staleScope,
      modelId: "beta",
      effortLevel: "auto",
      fastMode: false,
    });
    assert.equal(context.contextModelState.config.effective.modelId, "beta");
    config.modelCatalog!.alpha!.effortLevels = ["auto", "adaptive", "default", "low", "high"];
    config.effective = { modelId: "alpha", effortLevel: "auto" };
    ctx.chat.state.threadRef = "web:tester:native-auto";
    localStorage.removeItem("web-ui:loadout");
    await composer!.refreshRuntimeSelection(null, agent, true);
    await mount();
    button('[data-loadout-section="effort"]').click();
    const effortChoices = (root: ParentNode = host) => [...root.querySelectorAll<HTMLButtonElement>(".loadout-effort")];
    const chooseEffort = (label: string, root?: ParentNode) => {
      const item = effortChoices(root).find((choice) => choice.textContent?.trim() === label);
      item!.click();
    };
    assert.deepEqual(
      effortChoices().map((item) => item.textContent?.trim()),
      ["Default", "Auto", "Provider default", "Low", "High"],
    );
    chooseEffort("Auto");
    assert.equal(composer!.state.effortLevel, "adaptive");
    assert.equal(saved().find(({ value }) => value === "alpha")?.effort, "adaptive");
    button('[data-loadout-section="effort"]').click();
    chooseEffort("Default");
    assert.equal(composer!.state.effortLevel, "auto");
    assert.equal(saved().find(({ value }) => value === "alpha")?.effort, "auto");
    button('[data-loadout-section="effort"]').click();
    chooseEffort("Provider default");
    assert.equal(composer!.state.effortLevel, "default");
    context.resetContextModel();
    seedRuntimeConfig(config.scopeId, { ...config });
    await context.loadContextModel(config.scopeId, drawContext);
    contextButton(".loadout-button").click();
    contextButton('[data-loadout-section="effort"]').click();
    chooseEffort("Auto", contextHost);
    await tick();
    assert.equal(updates.at(-1)?.effortLevel, "adaptive");
    assert.equal(context.contextModelState.config.effective.effortLevel, "adaptive");
    for (const [modelId, label] of [
      ["gpt-6-astra", "Astra"],
      ["gpt-6.1-sol", "Sol 6.1"],
      ["gpt-6.2-sol", "Sol 6.2"],
      ["gpt-6.2-astra", "Astra 6.2"],
    ]) {
      config.models.push(modelId, `${modelId}-ultrafast`);
      config.modelCatalog![modelId] = model(modelId, label, "openai");
      config.modelCatalog![`${modelId}-ultrafast`] = model(`${modelId}-ultrafast`, `${label} Ultrafast`, "openai");
      config.fastModeModelIds!.push(modelId);
      config.effective = { modelId: modelId, effortLevel: "high", fastMode: true };
      ctx.chat.state.threadRef = `web:tester:${modelId}-ultrafast`;
      localStorage.removeItem("web-ui:loadout");
      await composer!.refreshRuntimeSelection(null, agent, true);
      await mount();
      button('[aria-label="Ultrafast"]').click();
      const ultrafastTrigger = button(".loadout-button");
      assert.equal(ultrafastTrigger.getAttribute("aria-label"), `Model: ${label}, High effort, Ultrafast`);
      assert.equal(ultrafastTrigger.textContent?.replace(/\s+/g, " ").trim(), `${label} High`);
      assert.ok(ultrafastTrigger.querySelector(".loadout-ultrafast-badge svg"), "the chip marks Ultrafast with a bolt");
      ultrafastTrigger.dispatchEvent(new dom.window.MouseEvent("mouseenter"));
      assert.equal(document.querySelector(".qm-tooltip")?.textContent, "Ultrafast");
      ultrafastTrigger.dispatchEvent(new dom.window.MouseEvent("mouseleave"));
      assert.equal(button('button[aria-label="Fast"]').getAttribute("aria-checked"), "false");
      assert.equal(button('[aria-label="Ultrafast"]').getAttribute("aria-checked"), "true");
      assert.deepEqual(
        saved().filter(({ value }) => value.startsWith(modelId)),
        [{ value: `${modelId}-ultrafast`, effort: "high", fast: false }],
      );
      ctx.chat.state.threadRef = `web:tester:${modelId}-ultrafast-new-thread`;
      await mount();
      assert.match(button(".loadout-button").getAttribute("aria-label")!, /High effort, Ultrafast/);
      button('[data-loadout-section="add"]').click();
      assert.equal(host.querySelector(`[aria-label="Add ${label} Ultrafast to presets"]`), null);
      button('button[aria-label="Fast"]').click();
      assert.equal(button('button[aria-label="Fast"]').getAttribute("aria-checked"), "true");
      assert.equal(button('[aria-label="Ultrafast"]').getAttribute("aria-checked"), "false");
      button('[aria-label="Ultrafast"]').click();
      button('[aria-label="Ultrafast"]').click();
      assert.equal(button('button[aria-label="Fast"]').getAttribute("aria-checked"), "false");
      assert.equal(button('[aria-label="Ultrafast"]').getAttribute("aria-checked"), "false");
      assert.equal(composer!.state.effortLevel, "high");
    }
    config.effective = { modelId: "gamma" };
    localStorage.removeItem("web-ui:loadout");
    ctx.chat.state.threadRef = "web:tester:server-default";
    await composer!.refreshRuntimeSelection(null, agent, true);
    await mount();
    assert.equal(composer!.followsDefault(), true, "a chat on the default leaves the model to the server");
    const routed = { modelId: "beta", label: "Beta", change: { rule: "hard-task" } };
    (ctx.chat as unknown as { turnRuntime: () => unknown }).turnRuntime = () => routed;
    draw();
    assert.equal(host.querySelector(".loadout-button .menu-label")?.textContent?.trim(), "Beta");
    const routedTrigger = button(".loadout-button");
    const routedLabel = routedTrigger.querySelector<HTMLElement>(".menu-label")!;
    routedLabel.getClientRects = () => ({ length: 1 }) as DOMRectList;
    for (const surface of ["", "split-canvas single-pane"]) {
      host.className = surface;
      routedTrigger.dispatchEvent(new dom.window.MouseEvent("mouseenter"));
      assert.equal(
        document.querySelector(".qm-tooltip")?.textContent,
        "The hard-task rule ran this turn on Beta. Your setting is Gamma.",
      );
      assert.equal(routedTrigger.hasAttribute("data-qm-tooltip-anchor"), true);
    }
    host.className = "split-canvas";
    routedTrigger.dispatchEvent(new dom.window.MouseEvent("mouseenter"));
    assert.equal(routedTrigger.hasAttribute("data-qm-tooltip-anchor"), false);
    host.className = "";
    Reflect.deleteProperty(routedLabel, "getClientRects");

    assert.equal(
      button(".loadout-button").getAttribute("aria-label"),
      "Model: Beta, routed by hard-task for this turn; your setting is Gamma",
    );
    localStorage.setItem("web-ui:model-picks", JSON.stringify([["web:tester:picked", "beta"]]));
    window.dispatchEvent(new dom.window.StorageEvent("storage", { key: "web-ui:model-picks" }));
    ctx.chat.state.threadRef = "web:tester:picked";
    await mount();
    assert.equal(composer!.followsDefault(), false, "an explicit pick is sent with each message");
    assert.match(button(".loadout-button").getAttribute("aria-label")!, /^Model: Beta, /);
    ctx.chat.state.threadRef = "web:tester:server-default";
    await mount();
    (ctx.chat as unknown as { turnRuntime: () => unknown }).turnRuntime = () => ({
      modelId: "beta",
      change: { agent: "task" },
    });
    draw();
    assert.equal(
      button(".loadout-button").getAttribute("aria-label"),
      "Model: Beta, switched for this request; your setting is Gamma",
    );
    (ctx.chat as unknown as { turnRuntime: () => unknown }).turnRuntime = () => ({
      modelId: "beta",
      change: { agent: "scope" },
    });
    draw();
    assert.match(button(".loadout-button").getAttribute("aria-label")!, /^Model: Gamma, /);
    (ctx.chat as unknown as { turnRuntime: () => unknown }).turnRuntime = () => null;
    const beta = { value: "beta", effort: "high", fast: true };
    const alpha = { value: "alpha", effort: "low", fast: false };
    const gamma = { value: "gamma", effort: "medium", fast: false };
    localStorage.setItem("web-ui:loadout", JSON.stringify([beta, gamma, alpha]));
    ctx.chat.state.threadRef = "web:tester:remove-selected";
    await mount();
    const remove = (label: string): HTMLButtonElement | null =>
      pick(label).closest(".loadout-row")!.querySelector<HTMLButtonElement>(".loadout-remove");
    assert.equal(pick("Gamma").getAttribute("aria-checked"), "true");
    remove("Gamma")!.click();
    await tick();
    assert.deepEqual(names(), ["Beta", "Alpha"], "removing the selected preset keeps the menu open without it");
    assert.equal(pick("Alpha").getAttribute("aria-checked"), "true", "the preset that takes its place is selected");
    assert.equal(document.activeElement, pick("Alpha"));
    assert.equal(agent.state.model.id, "alpha");
    assert.equal(composer!.state.effortLevel, "low");
    assert.deepEqual(saved(), [beta, alpha]);
    remove("Alpha")!.click();
    await tick();
    assert.deepEqual(names(), ["Beta"], "removing the last row selects the one above it");
    assert.equal(pick("Beta").getAttribute("aria-checked"), "true");
    assert.equal(document.activeElement, pick("Beta"));
    assert.equal(agent.state.model.id, "beta");
    assert.equal(composer!.state.effortLevel, "high");
    assert.equal(composer!.state.fastMode, true);
    assert.deepEqual(saved(), [beta]);
    assert.equal(remove("Beta"), null, "the only preset cannot be removed");
  } finally {
    resetContext?.();
    composer?.dispose();
    siblingComposer?.dispose();
    for (const extra of extraComposers) extra.dispose();
    await vite.close();
    dom.window.close();
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});
