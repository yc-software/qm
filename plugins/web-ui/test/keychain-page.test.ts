import assert from "node:assert/strict";
import test, { after, beforeEach } from "node:test";
import { browserEnv } from "./browser-env.ts";

const providers = {
  notion: { available: true, hosts: [{ host: "api.notion.com" }] },
  dropbox: { available: true, hosts: [{ host: "api.dropboxapi.com" }] },
  google: {
    connected: true,
    available: true,
    hosts: [{ host: "gmail.googleapis.com" }, { host: "www.googleapis.com" }],
  },
  slack: { connected: true, needsReconnect: true, refreshError: "invalid_grant", hosts: [{ host: "slack.com" }] },
  doordash: { mcpLabel: "DoorDash", connected: true, available: true, hosts: [{ host: "openapi.doordash.com" }] },
};

const overview = () => ({
  credentials: [
    { id: "k-stripe", service: "stripe", kind: "env", envKey: "STRIPE_API_KEY", credentialHandle: "stripe:k-stripe" },
    {
      id: "k-github",
      service: "github",
      kind: "env",
      envKey: "GITHUB_TOKEN",
      accountLabel: "octo",
      expiresAt: Date.UTC(2020, 5, 15, 12),
    },
  ],
  connectorCredentials: [
    { credentialId: "c-gmail", host: "gmail.googleapis.com", accountType: "default" },
    { credentialId: "c-drive", host: "www.googleapis.com", accountType: "company" },
    { credentialId: "c-box", host: "api.dropboxapi.com", accountType: "company" },
  ],
  grants: [
    {
      id: "g1",
      credentialId: "k-stripe",
      audienceScopeId: "channel:C1",
      mode: "standing",
      purpose: "Refunds",
      status: "active",
    },
    {
      id: "g2",
      credentialId: "k-stripe",
      audienceScopeId: "personal:ada",
      mode: "once",
      purpose: "Audit",
      status: "active",
    },
    {
      id: "g3",
      credentialId: "k-stripe",
      audienceScopeId: "channel:C2",
      mode: "standing",
      purpose: "Old",
      status: "revoked",
    },
    {
      id: "g4",
      credentialId: "c-drive",
      audienceScopeId: "channel:C1",
      mode: "standing",
      purpose: "Read docs",
      status: "active",
    },
  ],
  asks: [
    {
      id: "a2",
      credentialId: "c-box",
      requesterScopeId: "channel:C1",
      purpose: "Backups",
      expiresAt: Date.UTC(2090, 2, 14, 12),
    },
    {
      id: "a1",
      credentialId: "k-stripe",
      requesterScopeId: "channel:C3",
      purpose: "Payouts",
      requestedMode: "once",
      expiresAt: Date.UTC(2090, 2, 14, 12),
    },
  ],
  scopeNames: { "channel:C1": "#billing", "channel:C3": "#finance" },
});

let calls: Array<{ method: string; path: string }> = [];

const { vite, dom, close } = await browserEnv({
  dom: { url: "http://localhost/keychain" },
  fetch: (input, init) => {
    const path = String(input);
    calls.push({ method: init?.method ?? "GET", path });
    if (path === "/api/connectors") return Promise.resolve(Response.json({ providers }));
    if (path === "/api/keychain/overview") return Promise.resolve(Response.json(overview()));
    return Promise.resolve(Response.json({ ok: true }));
  },
});
dom.window.HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
  this.open = true;
};
dom.window.HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
  this.open = false;
};
after(close);

const text = (element: Element | null | undefined) => element?.textContent?.replace(/\s+/g, " ").trim() ?? "";

async function mount(prepare: (keychain: Record<string, (...args: string[]) => void>) => void = () => {}) {
  document.body.innerHTML = '<div id="app"></div><main></main>';
  const main = document.querySelector("main")!;
  const { appState } = await vite.ssrLoadModule("/src/shell.ts");
  const keychain = await vite.ssrLoadModule("/src/keychain.ts");
  keychain.resetKeychainState();
  appState.currentView = "keychain";
  appState.mainEl = main;
  appState.me = { user: "tester", personalScope: "personal:tester", org: "test" };
  prepare(keychain);
  await keychain.renderKeychain();
  return main;
}

beforeEach(() => {
  calls = [];
});

test("the index puts what needs fixing first and names a returning MCP connector by its label", async () => {
  const main = await mount((keychain) => keychain.noteConnectorResult("doordash", "connected"));
  assert.deepEqual(
    [...main.querySelectorAll(".kc-row")].map((row) => text(row)),
    [
      "Slack Channels & messages Reconnect needed",
      "DoorDash openapi.doordash.com Connected",
      "Google Workspace Gmail, Calendar, Drive, Sheets #billing Connected",
      "Dropbox Files & folders 1 request Connect",
      "Notion Pages & databases Connect",
      "github octo · GITHUB_TOKEN Expired Jun 15, 2020",
      "stripe STRIPE_API_KEY #billing · ada 1 request",
    ],
  );
  assert.equal(text(main.querySelector(".action-toast")), "DoorDash connected");
  assert.equal(main.querySelector('[data-kc-item="notion"] a'), null);
});

test("search finds a credential by who can use it", async () => {
  const main = await mount();
  const search = main.querySelector<HTMLInputElement>(".list-search input")!;
  search.value = "#finance";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  assert.deepEqual(
    [...main.querySelectorAll(".kc-row .list-row-title")].map((title) => text(title)),
    ["stripe"],
  );
});

test("a credential page lists its access and revoking one grant asks first", async () => {
  const main = await mount((keychain) => keychain.openKeychainItemById("k-stripe"));
  assert.equal(location.pathname, "/keychain/k-stripe");
  assert.deepEqual(
    [...main.querySelectorAll(".kc-access")].map((row) => text(row)),
    [
      "#finance Payouts One-time · Request expires Mar 14, 2090",
      "#billing Refunds Revoke",
      "ada Audit One-time Revoke",
    ],
  );
  main.querySelectorAll<HTMLButtonElement>(".kc-access button")[0]!.click();
  assert.equal(text(main.querySelector("dialog h2")), "Revoke access for #billing?");
  assert.equal(
    calls.some((call) => call.method === "POST"),
    false,
  );
  main.querySelector<HTMLButtonElement>("dialog .btn.danger")!.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(
    calls.filter((call) => call.method === "POST"),
    [{ method: "POST", path: "/api/keychain/grants/g1/revoke" }],
  );
  assert.equal(main.querySelector("dialog"), null);
  assert.equal(text(main.querySelector(".action-toast")), "Access revoked");
});

test("a link to an account that is not connected stays on the index", async () => {
  const main = await mount((keychain) => keychain.openKeychainItemById("notion"));
  assert.equal(location.pathname, "/keychain");
  assert.ok(main.querySelector('[data-kc-item="notion"]')?.classList.contains("kc-flash"));
});

test("an account that is not connected keeps a page while it has requests", async () => {
  const main = await mount((keychain) => keychain.openKeychainItemById("dropbox"));
  assert.equal(location.pathname, "/keychain/dropbox");
  assert.match(main.textContent ?? "", /Awaiting approval\s*#billing\s*Backups/);
});
