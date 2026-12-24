import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { testViteServer } from "./vite-server.ts";

test("AI access", async (t) => {
  const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost/settings", pretendToBeVisual: true });
  Object.defineProperty(dom.window, "matchMedia", {
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    history: dom.window.history,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    customElements: dom.window.customElements,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: clearTimeout,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  }))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const vite = await testViteServer({ root: fileURLToPath(new URL("..", import.meta.url)) });
  await vite.ssrLoadModule("/src/model-connect.ts");
  const { appState } = await vite.ssrLoadModule("/src/shell-state.ts");
  appState.me = { user: "alice", personalScope: "personal:alice", org: "acme" };
  const doc = dom.window.document;
  type Connection = { provider: string; kind: string };
  let account = "company";
  let required = false;
  let connections: Connection[] = [];
  let expiresAt = 0;
  let shared: string[] = [];
  let orgKeys: string[] = [];
  let writes: { name: string; body: unknown }[] = [];
  const status = () => ({
    account,
    required,
    individualModelAuth: required || account !== "company",
    connections,
    shared,
  });
  const server = async (path: string, init?: RequestInit): Promise<Response> => {
    if (path.includes("/model-providers/")) {
      const { apiKey } = JSON.parse(String(init!.body)) as { apiKey?: string };
      if (apiKey) orgKeys.push(apiKey);
      else shared.push(path.split("/model-providers/")[1]!);
      return Response.json({ ok: true });
    }
    const name = path.split("/user-model-auth/")[1]!;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (init?.method === "POST") writes.push({ name, body });
    if (name === "status") return Response.json(status());
    if (name === "account") account = body.provider ?? body.account;
    if (name === "account") return Response.json(status());
    if (name === "api-key") connections.push({ provider: body.provider, kind: "apikey" });
    if (name === "api-key") return Response.json({ ok: true });
    if (name === "disconnect") {
      connections = connections.filter((c) => c.provider !== body.provider);
      if (account === body.provider) account = "company";
      return Response.json(status());
    }
    if (name === "chatgpt/poll") return Response.json({ status: "pending" });
    if (name === "claude/start")
      return Response.json({ authorizeUrl: "https://example.test/claude", verifier: "test-verifier" });
    if (name === "chatgpt/start")
      return Response.json({
        deviceAuthId: "test-login",
        userCode: "TEST-CODE",
        verificationUrl: "https://example.test/device",
        expiresAt,
        intervalMs: 60_000,
      });
    throw new Error(`Unexpected request ${path}`);
  };
  let fetcher = server;
  globalThis.fetch = async (input, init) => fetcher(String(input), init);
  const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
  const mount = async (state: {
    account?: string;
    required?: boolean;
    connections?: Connection[];
    shared?: string[];
    gate?: boolean;
    card?: boolean;
    respond?: typeof server;
  }) => {
    doc.querySelector("qm-model-connect")?.remove();
    account = state.account ?? "company";
    required = state.required ?? false;
    connections = state.connections ?? [];
    shared = state.shared ?? [];
    orgKeys = [];
    expiresAt = Date.now() + 600_000;
    writes = [];
    fetcher = state.respond ?? server;
    const el = Object.assign(doc.createElement("qm-model-connect"), {
      gate: state.gate ?? false,
      card: state.card ?? false,
    });
    doc.body.append(el);
    await tick();
    return el;
  };
  const row = (id: string) => doc.querySelector<HTMLElement>(`[data-source="${id}"]`)!;
  const pick = (id: string) => row(id).querySelector<HTMLButtonElement>(".mc-pick")!;
  const press = async (label: string) => {
    const found = [...doc.querySelectorAll<HTMLButtonElement>("qm-model-connect button")].find(
      (b) => b.textContent?.trim() === label,
    );
    assert.ok(found, `button ${label} exists`);
    found.click();
    await tick();
  };
  const keyField = async (id: string) => {
    pick(id).click();
    await tick();
    await press("Use an API key instead");
    return doc.querySelector<HTMLInputElement>(".mc-field input")!;
  };
  const paste = async (input: HTMLInputElement, text: string) => {
    const event = new dom.window.Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { getData: () => text } });
    input.dispatchEvent(event);
    await tick();
  };
  const returnToTab = async () => {
    doc.dispatchEvent(new dom.window.Event("visibilitychange"));
    await tick();
  };
  const oauth = (provider: string) => ({ provider, kind: "oauth" });
  t.after(async () => {
    doc.querySelector("qm-model-connect")?.remove();
    await vite.close();
    dom.window.close();
  });

  await t.test("a failed first load shows no sources until a retry succeeds", async () => {
    await mount({ respond: async () => Response.json({ error: "Status unavailable" }, { status: 503 }) });
    assert.equal(doc.querySelector("[data-source]"), null);
    assert.match(doc.querySelector('[role="alert"]')!.textContent!, /Status unavailable/);
    fetcher = server;
    await press("Retry");
    assert.equal(pick("company").getAttribute("aria-checked"), "true");
  });

  await t.test("connecting with an API key makes that account the active one", async () => {
    await mount({});
    let changed = 0;
    const count = () => changed++;
    window.addEventListener("model-account-changed", count);
    const input = await keyField("openai");
    assert.equal(pick("openai").getAttribute("aria-expanded"), "true");
    input.value = "test-only-key";
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await tick();
    await press("Connect");
    window.removeEventListener("model-account-changed", count);
    assert.deepEqual(writes.slice(-2), [
      { name: "api-key", body: { provider: "openai", apiKey: "test-only-key" } },
      { name: "account", body: { account: "personal", provider: "openai" } },
    ]);
    assert.equal(pick("openai").getAttribute("aria-checked"), "true");
    assert.equal(pick("company").getAttribute("aria-checked"), "false");
    assert.equal(appState.me.modelAuthConnected, true);
    assert.equal(changed, 1);
  });

  await t.test("a rejected key keeps the field focused after clicking Connect", async () => {
    await mount({});
    const input = await keyField("anthropic");
    fetcher = async (path, init) =>
      path.endsWith("/api-key") ? Response.json({ error: "invalid_api_key" }, { status: 400 }) : server(path, init);
    input.value = "sk-ant-rejected";
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await tick();
    doc.querySelector<HTMLButtonElement>(".mc-field button")!.focus();
    await press("Connect");
    assert.match(row("anthropic").querySelector('[role="alert"]')!.textContent!, /rejected/);
    assert.equal(doc.activeElement, doc.querySelector(".mc-field input"));
  });

  await t.test("leaving Settings while a key is saving still makes it the active account", async () => {
    const el = await mount({});
    let release!: () => void;
    const saved = new Promise<void>((resolve) => (release = resolve));
    fetcher = async (path, init) => {
      if (path.endsWith("/api-key")) await saved;
      return server(path, init);
    };
    await paste(await keyField("openai"), "sk-ant-test-only");
    assert.equal(writes.at(-1)?.name, "chatgpt/start");
    await paste(doc.querySelector<HTMLInputElement>(".mc-field input")!, "sk-test-only");
    el.remove();
    release();
    await tick();
    assert.equal(account, "openai");
  });

  await t.test("an approval that lands after switching to an API key is ignored", async () => {
    await mount({});
    let approve!: (response: Response) => void;
    fetcher = (path, init) =>
      path.endsWith("/chatgpt/poll") ? new Promise((resolve) => (approve = resolve)) : server(path, init);
    pick("openai").click();
    await tick();
    assert.match(row("openai").textContent!, /TEST-CODE/);
    await returnToTab();
    await press("Use an API key instead");
    approve(Response.json({ status: "connected" }));
    await tick();
    assert.ok(doc.querySelector(".mc-field input"));
    assert.equal(
      writes.some((w) => w.name === "account"),
      false,
    );
  });

  await t.test("choosing a connected account switches once and locks the list until it is saved", async () => {
    await mount({ account: "anthropic", connections: [oauth("anthropic"), oauth("openai")] });
    let release!: () => void;
    const saved = new Promise<void>((resolve) => (release = resolve));
    fetcher = async (path, init) => {
      if (path.endsWith("/account")) await saved;
      return server(path, init);
    };
    pick("openai").click();
    pick("company").click();
    await tick();
    assert.equal(pick("openai").getAttribute("aria-checked"), "true");
    assert.equal(pick("company").disabled, true);
    release();
    await tick();
    assert.deepEqual(writes, [{ name: "account", body: { account: "personal", provider: "openai" } }]);
    assert.equal(pick("company").disabled, false);
  });

  await t.test("disconnecting asks twice, then falls back to company access", async () => {
    await mount({ account: "anthropic", connections: [oauth("anthropic")] });
    await press("Disconnect");
    assert.equal(connections.length, 1);
    await press("Yes, disconnect");
    assert.equal(connections.length, 0);
    assert.equal(account, "company");
    assert.equal(pick("company").getAttribute("aria-checked"), "true");
    assert.equal(pick("anthropic").getAttribute("aria-expanded"), "false");
  });

  await t.test("the gate requires a personal account and opens the app once one is connected", async () => {
    const el = await mount({ account: "personal", required: true, gate: true });
    let ready = 0;
    el.addEventListener("model-connect-ready", () => ready++);
    assert.equal(doc.querySelector('[data-source="company"]'), null);
    const input = await keyField("anthropic");
    await paste(input, "not a key");
    assert.deepEqual(
      writes.filter((w) => w.name === "api-key"),
      [],
    );
    await paste(input, "sk-ant-test-only");
    assert.equal(account, "anthropic");
    assert.equal(ready, 1);
  });

  await t.test("the in-chat card lists only personal accounts and tells the chat once one is connected", async () => {
    const el = await mount({ card: true });
    let ready = 0;
    el.addEventListener("model-connect-ready", () => ready++);
    assert.equal(doc.querySelector('[data-source="company"]'), null);
    await paste(await keyField("openai"), "sk-test-only");
    assert.equal(account, "openai");
    assert.equal(ready, 1);
  });

  await t.test(
    "an owner's card saves a pasted API key as the team's key by default; Settings offers the same box unchecked to share a connected subscription",
    async () => {
      appState.me.permissions = ["owner"];
      const el = await mount({ card: true });
      let ready = 0;
      el.addEventListener("model-connect-ready", () => ready++);
      assert.equal(doc.querySelector<HTMLInputElement>(".mc-share input")!.checked, true);
      await paste(await keyField("anthropic"), "sk-ant-test-only");
      assert.deepEqual([orgKeys, connections, shared, account, ready], [["sk-ant-test-only"], [], [], "company", 1]);
      await mount({ connections: [{ provider: "anthropic", kind: "oauth" }] });
      const box = doc.querySelector<HTMLInputElement>(".mc-share input")!;
      assert.equal(box.checked, false);
      box.click();
      pick("anthropic").click();
      await tick();
      assert.deepEqual(shared, ["anthropic"], "a connected subscription is shared when the box is checked");
      delete appState.me.permissions;
    },
  );

  await t.test("an expired device code offers a fresh sign-in instead of polling forever", async () => {
    await mount({});
    expiresAt = Date.now() - 1;
    pick("openai").click();
    await tick();
    await returnToTab();
    assert.match(row("openai").querySelector('[role="alert"]')!.textContent!, /expired/);
    assert.equal(
      writes.some((w) => w.name === "chatgpt/poll"),
      false,
    );
    expiresAt = Date.now() + 600_000;
    await press("Try again");
    assert.match(row("openai").textContent!, /TEST-CODE/);
  });
});
