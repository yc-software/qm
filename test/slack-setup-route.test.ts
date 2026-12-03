import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { getSlackInstallation, startSlackInstallation } from "../src/api/routes/admin/slack-installation.ts";
import type { ApiCtx } from "../src/api/routes/route.ts";
import { createSlackInstallationStore } from "../src/surfaces/slack-installation.ts";
import { createManagedSlack } from "../src/surfaces/slack-managed.ts";
import { testMap } from "./support/test-database.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";
import { testCore } from "./support/build-app.ts";

type SlackSetupStatus = {
  configured: boolean;
  source: string;
  setupUnavailable?: boolean;
  installAvailable?: boolean;
  installUrl?: string;
  setup?: {
    tokenUrl: string;
    submitUrl: string;
    installUrl: string;
    connected: boolean;
  };
};

async function fixture(t: test.TestContext, withToken = true) {
  const map = testMap();
  const store = createSlackInstallationStore(
    "test",
    map as Parameters<typeof createSlackInstallationStore>[1],
    "test-key",
  );
  const calls: Array<{ path: string; body?: string }> = [];
  let remote = Response.json({ companyOwned: true, appReady: false, connected: false });
  const managedSlack = createManagedSlack({
    serviceUrl: "https://bridge.example",
    ...(withToken ? { token: "SENTINEL-bridge" } : {}),
    store,
    fetchImpl: (async (url: URL, init: RequestInit) => {
      calls.push({ path: url.pathname, body: init.body as string | undefined });
      return url.pathname === "/install/start"
        ? Response.json({ url: "https://bridge.example/install/launch?ticket=opaque" })
        : remote.clone();
    }) as typeof fetch,
  });
  const deps = {
    ...testCore(),
    slackInstallation: store,
    managedSlack,
    portalUrl: "https://agent.example",
    slackEnvironmentState: "none",
    admin: {
      listGrants: async () => [{ principalId: "admin", role: "org_admin", scopeId: "org:test" }],
      resolveActor: (id: string) => ({ id, type: "internal" }),
    },
  };
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const url = new URL(req.url ?? "/", "http://localhost");
    const ctx = { req, res, deps, tenant, url, body: raw ? JSON.parse(raw) : {} } as unknown as ApiCtx;
    await (req.method === "GET" ? getSlackInstallation : startSlackInstallation)(ctx);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert(address && typeof address === "object");
  return {
    store,
    deps,
    calls,
    remote: (response: Response) => {
      remote = response;
    },
    request: (method = "GET", body?: object, actor = "admin") =>
      fetch(`http://127.0.0.1:${address.port}/`, {
        method,
        headers: { "x-admin-actor": actor, "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
  };
}

test("admin status supplies stable links before creation without enabling installation", async (t) => {
  const f = await fixture(t);
  const first = (await (await f.request()).json()) as SlackSetupStatus;
  const second = (await (await f.request()).json()) as SlackSetupStatus;
  assert.ok(first.setup);
  assert.ok(second.setup);
  assert.deepEqual(first.setup, second.setup);
  assert.equal(first.setup.submitUrl, "https://agent.example/settings/slack-settings?slack=setup");
  assert.equal(first.setup.installUrl, "https://agent.example/settings/slack-settings?slack=install");
  assert.equal(first.setup.tokenUrl, "https://api.slack.com/apps");
  assert.equal(first.setup.connected, false);
  assert.equal((await f.store.status()).managed, false);
  assert.ok(!JSON.stringify(first).includes("SENTINEL"));
  assert.equal((await f.request("GET", undefined, "member")).status, 403);
  assert.equal(f.calls.length, 2);
});

test("environment-backed bot skips service lookup and missing service status remains unknown", async (t) => {
  const f = await fixture(t);
  f.deps.slackEnvironmentState = "configured";
  const installed = (await (await f.request()).json()) as SlackSetupStatus;
  assert.equal(installed.configured, true);
  assert.equal(installed.source, "environment");
  assert.equal(installed.setup, undefined);
  assert.equal(f.calls.length, 0);
  f.deps.slackEnvironmentState = "none";
  f.remote(new Response("", { status: 503 }));
  const failed = (await (await f.request()).json()) as SlackSetupStatus;
  assert.equal(failed.setupUnavailable, true);
  assert.equal(failed.setup, undefined);
  f.remote(new Response("", { status: 404 }));
  const legacy = (await (await f.request()).json()) as SlackSetupStatus;
  assert.equal(legacy.setup, undefined);
  assert.equal(legacy.installAvailable, true);
});

test("shared app status links the settings Add to Slack page only while setup status is readable", async (t) => {
  const f = await fixture(t);
  const installUrl = "https://agent.example/settings/slack-settings?slack=install";
  for (const [code, available] of [
    [404, true],
    [503, false],
  ] as const) {
    f.remote(new Response("", { status: code }));
    const status = (await (await f.request()).json()) as SlackSetupStatus;
    assert.equal(status.setup, undefined);
    assert.equal(status.installAvailable, available);
    assert.equal(status.installUrl, available ? installUrl : undefined);
  }
  f.remote(Response.json({ companyOwned: true, appReady: false, connected: false }));
  const owned = (await (await f.request()).json()) as SlackSetupStatus;
  assert.equal(owned.installUrl, installUrl);
  assert.equal(owned.setup?.installUrl, installUrl);
});

test("a workspace without a Slack service credential is reported unavailable and start explains why", async (t) => {
  const f = await fixture(t, false);
  const status = (await (await f.request()).json()) as SlackSetupStatus;
  assert.equal(status.installAvailable, false);
  const start = await f.request("POST", { step: "install" });
  assert.equal(start.status, 502);
  assert.deepEqual(await start.json(), {
    error: "slack_installation_unavailable",
    message: "Slack installation isn't enabled for this workspace yet.",
  });
  assert.equal(f.calls.length, 0);
});

test("explicit browser start selects setup or installation and rejects arbitrary steps", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request("POST", { step: "setup" }, "member")).status, 403);
  assert.equal((await f.request("POST", { step: "other" })).status, 400);
  assert.equal(f.calls.length, 0);
  for (const step of ["setup", "install"]) {
    assert.equal((await f.request("POST", { step })).status, 200);
    assert.equal(JSON.parse(String(f.calls.at(-1)?.body)).step, step);
  }
});

test("start forwards only a same-origin page path as the post-install return", async (t) => {
  const f = await fixture(t);
  const sent = async (returnTo: unknown) => {
    assert.equal((await f.request("POST", { step: "install", returnTo })).status, 200);
    return JSON.parse(String(f.calls.at(-1)?.body)).returnTo;
  };
  assert.equal(await sent("/onboard"), "/onboard");
  for (const unsafe of ["//attacker.example", "https://attacker.example", "/\\attacker.example", "onboard", 7])
    assert.equal(await sent(unsafe), undefined);
});
