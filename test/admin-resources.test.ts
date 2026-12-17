import "./support/auto-fake-sprites.ts";
import { testTenant } from "./support/test-tenant.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createInsecureTestServer } from "../src/api/server.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { personalScope } from "../src/types.ts";
import { ADMIN_RESOURCE_BY_ID } from "../src/api/routes/admin-resources.ts";
import type { ApiCtx } from "../src/api/routes/route.ts";

const ADMIN = { "content-type": "application/json", "x-admin-actor": "admin-alice@default-org" };
const ORG = "org:default-org";

function credentialLayer(): string {
  const dir = mkdtempSync(join(tmpdir(), "admin-res-layer-"));
  mkdirSync(join(dir, "tools/acmecli"), { recursive: true });
  writeFileSync(
    join(dir, "tools/acmecli/tool.json"),
    JSON.stringify({
      id: "acmecli",
      auth: {
        check: "acmecli me",
        reauth: "acmecli login --use-device-code",
        credentialPaths: [{ path: ".acmecli", kind: "directory" }],
      },
    }),
  );
  return dir;
}

function start() {
  const built = buildApp(
    testConfig({ dataDir: mkdtempSync(join(tmpdir(), "admin-res-")), deploymentLayerDir: credentialLayer() }),
  );
  const server = createInsecureTestServer(built.app, testCore(built));
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const put = (scope: string, resource: string, body: unknown, headers: Record<string, string> = ADMIN) =>
    fetch(`${base}/v1/admin/scopes/${scope}/${resource}`, { method: "PUT", headers, body: JSON.stringify(body) });
  const read = async (scope: string, query = ""): Promise<any> =>
    (await fetch(`${base}/v1/admin/scopes/${scope}${query}`, { headers: ADMIN })).json();
  return { base, built, put, read, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test("security flags are visible to an org admin", async () => {
  const srv = start();
  try {
    srv.built.auditLog.record(testTenant, {
      at: 123,
      principalId: "U1",
      action: "security_posture.flagged",
      resource: "slack",
      scopeLabel: "channel:C1",
      status: "pending_approval",
      detail: JSON.stringify({ cause: "strict-verdict", source: ["overheard"] }),
    });
    const flags = await fetch(`${srv.base}/v1/admin/security/flags?limit=1`, { headers: ADMIN });
    assert.equal(flags.status, 200);
    assert.deepEqual((await flags.json()) as unknown, {
      flags: [
        {
          at: 123,
          principal: "U1",
          scope: "channel:C1",
          surface: "slack",
          detail: '{"cause":"strict-verdict","source":["overheard"]}',
        },
      ],
    });
  } finally {
    await srv.close();
  }
});

test("security flags include quarantines and survive a busy audit log (#868)", async () => {
  const srv = start();
  try {
    const rec = (at: number, action: string) =>
      srv.built.auditLog.record(testTenant, {
        at,
        principalId: "U1",
        action,
        resource: "slack",
        scopeLabel: "channel:C1",
      });
    rec(1, "security_posture.flagged");
    rec(2, "security_posture.tool_result_quarantine");
    for (let i = 0; i < 201; i++) rec(10 + i, "tool.call");
    const r = await fetch(`${srv.base}/v1/admin/security/flags`, { headers: ADMIN });
    const body = (await r.json()) as { flags: { at: number }[] };
    assert.deepEqual(
      body.flags.map((f) => f.at),
      [2, 1],
    );
  } finally {
    await srv.close();
  }
});

test("GET /v1/admin/resources returns a manifest entry for every registered resource", async () => {
  const srv = start();
  try {
    const r = await fetch(`${srv.base}/v1/admin/resources`, { headers: ADMIN });
    assert.equal(r.status, 200);
    const body = (await r.json()) as {
      resources: { id: string; kind: string; target?: string; secret?: boolean; enumValues?: unknown[] }[];
    };
    const byId = new Map(body.resources.map((x) => [x.id, x]));
    assert.equal(byId.get("base-model")?.kind, "enum");
    assert.equal(byId.get("base-model")?.target, "any");
    assert.ok((byId.get("base-model")?.enumValues?.length ?? 0) > 0);
    assert.deepEqual(byId.get("security-posture")?.enumValues, ["dangerous", "auto", "strict"]);
    assert.deepEqual(byId.get("sharing-posture")?.enumValues, ["isolated", "open"]);
    assert.equal(byId.get("service-credentials")?.target, "org");
    assert.equal(byId.get("service-credentials")?.secret, true);
    assert.equal(byId.has("import"), false);
  } finally {
    await srv.close();
  }
});

test("branding governance validates, round-trips through surface-config, clears, and is org-admin-only", async () => {
  const srv = start();
  const brand = (body: unknown, scope = ORG, headers = ADMIN) => srv.put(scope, "branding", body, headers);
  const surfaceBranding = async () =>
    (
      (await (await fetch(`${srv.base}/v1/surface-config`)).json()) as {
        branding?: { accent?: string; mark?: string; selfLabel?: string };
      }
    ).branding;
  try {
    assert.equal(
      (await brand({ accent: "#6366f1" }, ORG, { ...ADMIN, "x-admin-actor": "nobody@default-org" })).status,
      403,
    );
    assert.equal((await brand({ accent: "#6366f1" }, "channel:C1")).status, 400);
    assert.equal((await brand({ accent: "#abcde" })).status, 400);
    assert.equal((await brand({ accent: "#aabbccddee" })).status, 400);
    assert.equal(
      (await brand({ accent: "#6366f1", mark: "Q", selfLabel: "{{qm}}", orgName: "Acme Corp" })).status,
      200,
    );
    const readBack = (await srv.read(ORG)).branding;
    assert.equal(readBack?.accent, "#6366f1");
    assert.equal(readBack?.orgName, "Acme Corp");
    assert.deepEqual(await surfaceBranding(), { orgName: "Acme Corp", accent: "#6366f1", mark: "Q", selfLabel: "qm" });
    assert.equal((await brand({ mark: "<b>xy" })).status, 200);
    assert.equal((await surfaceBranding())?.mark, "bx");
    assert.equal((await brand({ accent: "", mark: "", selfLabel: "" })).status, 200);
    assert.equal(await surfaceBranding(), undefined);
  } finally {
    await srv.close();
  }
});

test("runtime-config lets a person set, keep, and inherit an approved personal runtime", async () => {
  const srv = start();
  try {
    await srv.built.modelCredentials.set("openai", "test-openai-key", "admin");
    await srv.built.config.setWebuiModels(ORG, ["claude-sonnet-4-6", "claude-opus-4-8", "gpt-5.5"]);
    await srv.built.config.setRuntimeSelection(ORG, { modelId: "claude-opus-4-8" });
    const url = `${srv.base}/v1/runtime-config?principalId=alice&scopeId=personal:alice`;
    const setRuntime = (change: object) =>
      fetch(`${srv.base}/v1/runtime-config`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ principalId: "alice", scopeId: personalScope("alice"), ...change }),
      });

    const initial = (await fetch(url).then((r) => r.json())) as {
      effective: { modelId: string };
      scopeOverride: unknown;
      models: string[];
    };
    assert.equal(initial.effective.modelId, "claude-opus-4-8");
    assert.equal(initial.scopeOverride, null);
    assert.deepEqual(initial.models, ["claude-sonnet-4-6", "claude-opus-4-8", "gpt-5.5"]);

    const set = await setRuntime({ modelId: "gpt-5.5", effortLevel: "low", fastMode: true });
    assert.equal(set.status, 200);
    const selected = (await set.json()) as {
      effective: { modelId: string; effortLevel: string; fastMode: boolean };
    };
    assert.deepEqual(selected.effective, {
      modelId: "gpt-5.5",
      effortLevel: "low",
      fastMode: false,
    });

    await srv.built.config.setRuntimeSelection(ORG, { modelId: "claude-sonnet-4-6" });
    assert.equal(((await fetch(url).then((r) => r.json())) as { upgradeAvailable: boolean }).upgradeAvailable, true);

    const keep = await setRuntime({ keep: true });
    assert.equal(((await keep.json()) as { upgradeAvailable: boolean }).upgradeAvailable, false);

    const inherit = await setRuntime({ inherit: true });
    const inherited = (await inherit.json()) as { effective: { modelId: string }; scopeOverride: unknown };
    assert.equal(inherited.effective.modelId, "claude-sonnet-4-6");
    assert.equal(inherited.scopeOverride, null);

    await srv.built.config.setBaseModel(personalScope("alice"), "claude-sonnet-4-6");
    assert.equal(((await fetch(url).then((r) => r.json())) as { upgradeAvailable: boolean }).upgradeAvailable, true);
    const keepLegacy = await setRuntime({ keep: true });
    const keptLegacy = (await keepLegacy.json()) as {
      upgradeAvailable: boolean;
      scopeOverride: { modelId: string };
    };
    assert.equal(keptLegacy.upgradeAvailable, false);
    assert.deepEqual(keptLegacy.scopeOverride, { modelId: "claude-sonnet-4-6", orgRevision: 2 });

    await srv.built.config.setRuntimeSelection(personalScope("alice"), null);
    await srv.built.config.setBaseModel(personalScope("alice"), "claude-sonnet-4-6");
    const config = srv.built.config;
    const picker = config.getWebuiModelsDurable;
    config.getWebuiModelsDurable = async (id) => {
      config.getWebuiModelsDurable = picker;
      await config.setRuntimeSelection(personalScope("alice"), { modelId: "gpt-5.5" });
      return picker(id);
    };
    const racedKeep = await setRuntime({ keep: true });
    assert.equal(((await racedKeep.json()) as { scopeOverride: { modelId: string } }).scopeOverride.modelId, "gpt-5.5");
  } finally {
    await srv.close();
  }
});

test("PUT to an unknown resource is a 404", async () => {
  const srv = start();
  try {
    assert.equal((await srv.put(ORG, "not-a-resource", {})).status, 404);
  } finally {
    await srv.close();
  }
});

test("a generic resource round-trips through the registry dispatch + read loop", async () => {
  const srv = start();
  try {
    assert.equal((await srv.put(ORG, "soul", { content: "be excellent", expectedVersion: 1 })).status, 200);
    const body = await srv.read(ORG);
    assert.equal(body.soul, "be excellent");
    assert.equal(body.soulVersion, 2);
    assert.equal(body.soulHistory[0]?.content, "be excellent");
    assert.equal(body.soulHistory[0]?.updatedBy, "admin-alice");
    assert.ok(body.soulHistory[0]?.updatedAt);

    const stale = await srv.put(ORG, "soul", { content: "overwrite", expectedVersion: 1 });
    assert.equal(stale.status, 409);
    assert.match(await stale.text(), /changed after this draft was loaded/);
  } finally {
    await srv.close();
  }
});

test("a feature-flag sign-off says which feature, which way and for whom", async () => {
  const members = new Map([["ann@example.com", { principalId: "ann@example.com", displayName: "Ann Lee" }]]);
  const ask = (body: unknown) =>
    ADMIN_RESOURCE_BY_ID.get("feature-flags")!.signOff!(
      {
        body,
        tenant: testTenant,
        app: { directoryMembersFor: async () => members },
        deps: {
          identity: { refresh: async () => {} },
          teams: { namesByIds: async () => new Map([["pilot", "Pilot team"]]) },
        },
      } as unknown as ApiCtx,
      ORG,
    );
  assert.equal(
    await ask({ featureName: "bot-first", scopeId: "personal:ann@example.com", on: true }),
    "Turn on Bot-first sidebar for Ann Lee",
  );
  assert.equal(await ask({ featureName: "inbox_loops", scopeId: "team:pilot" }), "Turn off Inbox Loops for Pilot team");
  assert.equal(
    await ask({ featureName: "team_scopes", scopeId: ORG, on: true }),
    "Turn on Team scopes for the whole organization",
  );
  assert.equal(
    await ask({ featureName: "inbox_loops", scopeId: "personal:nobody", on: true }),
    "Turn on Inbox Loops for personal:nobody",
  );
  assert.equal(await ask({ featureName: "nope", scopeId: ORG }), undefined, "the route's general sentence stands");
});

test("feature flag table changes one scope live without restart", async () => {
  const srv = start();
  try {
    const flag = (featureName: string, on: boolean) =>
      srv.put(ORG, "feature-flags", { featureName, scopeId: "channel:C1", on });
    assert.equal((await flag("inbox_loops", true)).status, 400);
    await srv.built.featureFlags.setEnabled("inbox_loops", "channel:C1", true, "admin-alice");
    assert.equal((await flag("inbox_loops", false)).status, 200);
    assert.equal(await srv.built.featureFlags.enabled("inbox_loops", "channel:C1"), false);
    assert.equal((await flag("external_app_sharing", true)).status, 200);
    assert.equal(await srv.built.featureFlags.enabled("external_app_sharing", "channel:C1"), true);
    assert.equal(await srv.built.featureFlags.enabled("external_app_sharing", "channel:C2"), false);
    const flags: Array<{ featureName: string; personalOnly?: boolean; enabledScopes: string[] }> = (await srv.read(ORG))
      .featureFlags;
    assert.deepEqual(flags.find((flag) => flag.featureName === "external_app_sharing")?.enabledScopes, ["channel:C1"]);
    const canvas = flags.find((flag) => flag.featureName === "ui_canvas");
    assert.equal(canvas?.personalOnly, true);
    assert.deepEqual(canvas?.enabledScopes, []);
  } finally {
    await srv.close();
  }
});

test("security posture round-trips through durable scoped governance", async () => {
  const srv = start();
  try {
    assert.equal((await srv.read(ORG)).securityPosture, "auto");
    assert.equal((await srv.put(ORG, "security-posture", { posture: "strict" })).status, 200);
    assert.equal((await srv.read(ORG)).securityPosture, "strict");
    assert.equal((await srv.put(ORG, "security-posture", { posture: "YOLO" })).status, 400);
  } finally {
    await srv.close();
  }
});

test("sharing posture round-trips through scoped governance with organization and room vetoes", async () => {
  const srv = start();
  try {
    const [org, personal, room] = [ORG, personalScope("U1"), "channel:C1"];
    const put = (scope: string, posture: string) => srv.put(scope, "sharing-posture", { posture });

    assert.equal((await srv.read(org)).sharingPosture, "isolated");
    assert.equal((await put(org, "open")).status, 200);
    assert.equal((await srv.read(room)).sharingPosture, "open");
    assert.equal((await put(personal, "isolated")).status, 200);
    assert.equal((await srv.read(personal)).sharingPosture, "isolated");
    assert.equal((await put(room, "isolated")).status, 200);
    assert.equal((await srv.read(room)).sharingPosture, "isolated");
    assert.equal((await put(org, "isolated")).status, 200);
    assert.equal((await put(room, "open")).status, 200);
    assert.equal((await srv.read(room)).sharingPosture, "isolated");
    assert.equal((await put(org, "invalid")).status, 400);
    assert.equal((await srv.put(room, "sharing-posture", { inherit: true })).status, 200);
    assert.equal(await srv.built.config.getSharingPostureOwnDurable(room), null);
    assert.equal((await put(org, "open")).status, 200);
    assert.equal((await srv.read(room)).sharingPosture, "open");
  } finally {
    await srv.close();
  }
});

test("approval grant modes round-trip, validate, and compose tighten-only across scopes", async () => {
  const srv = start();
  try {
    assert.deepEqual((await srv.read(ORG)).approvalGrantModes, { session: true, always: true });
    assert.equal((await srv.put(ORG, "approval-grant-modes", { session: true, always: false })).status, 200);
    assert.deepEqual((await srv.read(ORG)).approvalGrantModes, { session: true, always: false });
    assert.equal((await srv.put("channel:C1", "approval-grant-modes", { session: false, always: true })).status, 200);
    assert.deepEqual((await srv.read("channel:C1")).approvalGrantModes, { session: false, always: false });
    assert.equal((await srv.put(ORG, "approval-grant-modes", { session: "yes" })).status, 400);
  } finally {
    await srv.close();
  }
});

test("base-model is a sparse per-scope override: a channel pins its own model, empty clears back to inherit", async () => {
  const srv = start();
  try {
    assert.equal((await srv.read("channel:C1")).baseModel, null);
    const unknown = await srv.put("channel:C1", "base-model", { modelId: "not-a-model" });
    assert.equal(unknown.status, 400);
    assert.match(((await unknown.json()) as { message: string }).message, /unknown model id/);
    assert.equal((await srv.put("channel:C1", "base-model", { modelId: "claude-opus-4-8" })).status, 200);
    assert.equal((await srv.read("channel:C1")).baseModel, "claude-opus-4-8");
    assert.equal((await srv.put("channel:C1", "base-model", { modelId: "" })).status, 200);
    assert.equal((await srv.read("channel:C1")).baseModel, null);
  } finally {
    await srv.close();
  }
});

test("admin runtime saves reasoning level and fast mode with the default model", async () => {
  const srv = start();
  const runtime = (body: unknown) => srv.put(ORG, "runtime", body);
  try {
    assert.equal((await runtime({ modelId: "claude-opus-5", effortLevel: "high", fastMode: true })).status, 200);
    assert.deepEqual(await srv.built.config.getRuntimeSelectionDurable(ORG), {
      modelId: "claude-opus-5",
      effortLevel: "high",
      fastMode: true,
      orgRevision: 1,
      revision: 1,
    });

    assert.equal((await srv.put(ORG, "base-model", { modelId: "claude-fable-5" })).status, 200);
    assert.deepEqual(await srv.built.config.getRuntimeSelectionDurable(ORG), {
      modelId: "claude-fable-5",
      effortLevel: "high",
      fastMode: false,
      orgRevision: 2,
      revision: 2,
    });

    assert.equal((await runtime({ modelId: "claude-fable-5", effortLevel: "low", fastMode: true })).status, 200);
    assert.equal((await srv.built.config.getRuntimeSelectionDurable(ORG))?.fastMode, false);

    for (const body of [
      { modelId: "claude-opus-5", effortLevel: "extreme", fastMode: true },
      { modelId: "claude-opus-5", effortLevel: "high", fastMode: "yes" },
    ]) {
      assert.equal((await runtime(body)).status, 400);
    }
  } finally {
    await srv.close();
  }
});

test("ambient-policy edits a channel's standing order and trigger bots through the registry", async () => {
  const srv = start();
  try {
    const policy = (scope: string, body: unknown) => srv.put(scope, "ambient-policy", body);
    assert.equal("ambientPolicy" in (await srv.read(ORG)), false);
    assert.deepEqual((await srv.read("channel:C1")).ambientPolicy, {
      orders: "",
      bots: {},
      otherBots: [],
      ambientEnabled: null,
      updatedAt: 0,
    });
    assert.equal((await policy(ORG, { orders: "x", bots: {} })).status, 400);
    const byName = await policy("channel:C1", { orders: "", bots: { "GitHub App": {} } });
    assert.equal(byName.status, 400);
    assert.match(((await byName.json()) as { message: string }).message, /bot IDs .*not names/);
    assert.equal((await policy("channel:C1", { orders: "", bots: { B01GH: { name: 7 } } })).status, 400);

    await srv.built.surfaceCache.ingest([
      { container: "C1", ts: "1.0", bot: true, botId: "B02LIN", authorName: "Linear", text: "issue moved" },
    ]);
    const orders = "flag anything about the Q3 launch";
    assert.equal((await policy("channel:C1", { orders, bots: { B01GH: { name: "GitHub" }, U03BOT: {} } })).status, 200);
    const got = await srv.read("channel:C1");
    const stored = await srv.built.channelPolicy.get("C1");
    assert.equal(got.ambientPolicy.orders, "flag anything about the Q3 launch");
    assert.deepEqual(got.ambientPolicy.bots, { B01GH: { name: "GitHub" }, U03BOT: {} });
    assert.deepEqual(got.ambientPolicy.otherBots, [{ id: "B02LIN", name: "Linear" }]);
    assert.equal(got.ambientPolicy.updatedAt, stored?.updatedAt);
    assert.equal(stored?.setBy, "admin-alice");
    const revs = await srv.built.channelPolicy.history("C1");
    assert.deepEqual(Object.keys(revs[0]?.bots ?? {}).sort(), ["B01GH", "U03BOT"]);

    assert.equal((await policy("channel:C1", { orders: "overwrite", bots: {}, baseUpdatedAt: 1 })).status, 409);
    assert.equal((await srv.built.channelPolicy.get("C1"))?.orders, orders);
    const fresh = await policy("channel:C1", { orders: "updated", bots: {}, baseUpdatedAt: stored?.updatedAt });
    assert.equal(fresh.status, 200);
    assert.equal((await srv.built.channelPolicy.get("C1"))?.orders, "updated");
  } finally {
    await srv.close();
  }
});

test("webui-models is an org-wide string-list read back via admin GET and surface-config", async () => {
  const srv = start();
  try {
    const models = (ids: string[], scope = ORG) => srv.put(scope, "webui-models", { ids });
    const bad = await models(["claude-opus-4-8"], "personal:U1");
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as { message: string }).message, /org-wide/);
    const unknown = await models(["not-a-model"]);
    assert.equal(unknown.status, 400);
    assert.match(((await unknown.json()) as { message: string }).message, /unknown model id/);
    assert.equal((await models(["claude-sonnet-4-6", "claude-opus-4-8", "claude-sonnet-4-6"])).status, 200);
    assert.deepEqual((await srv.read(ORG)).webuiModels, ["claude-sonnet-4-6", "claude-opus-4-8"]);
    const surf = await fetch(`${srv.base}/v1/surface-config`);
    assert.deepEqual(((await surf.json()) as { webuiModels: string[] }).webuiModels, [
      "claude-sonnet-4-6",
      "claude-opus-4-8",
    ]);

    const before = await fetch(`${srv.base}/v1/surface-config`);
    assert.equal(((await before.json()) as { baseModel: string }).baseModel, "claude-opus-5");
    assert.equal((await srv.put(ORG, "base-model", { modelId: "claude-sonnet-4-6" })).status, 200);
    const after = await fetch(`${srv.base}/v1/surface-config`);
    assert.equal(((await after.json()) as { baseModel: string }).baseModel, "claude-sonnet-4-6");

    assert.equal((await models([])).status, 200);
    assert.equal((await srv.read(ORG)).webuiModels, null);
  } finally {
    await srv.close();
  }
});

test("GET /v1/admin/slack-emoji surfaces 404 without a token, and serves the plugin-published catalog once one exists", async () => {
  const srv = start();
  try {
    let r = await fetch(`${srv.base}/v1/admin/slack-emoji`, { headers: ADMIN });
    assert.equal(r.status, 404);
    assert.equal(((await r.json()) as { error?: string }).error, "not_configured");

    await srv.built.slackCore.publishEmojiCatalog({
      galaxy_brain: "https://emoji.slack-edge.com/T0/galaxy_brain/abc.png",
    });
    r = await fetch(`${srv.base}/v1/admin/slack-emoji`, { headers: ADMIN });
    assert.equal(r.status, 200);
    const body = (await r.json()) as { emoji: Record<string, string>; standard: unknown[] };
    assert.equal(body.emoji.galaxy_brain, "https://emoji.slack-edge.com/T0/galaxy_brain/abc.png");
    assert.ok(body.standard.length > 1000);
  } finally {
    await srv.close();
  }
});

test("org purpose runtimes round-trip, validate, and clear independently", async () => {
  const srv = start();
  const get = () => srv.read(ORG, "?view=models");
  const put = (resource: string, body: unknown, scope = ORG, headers = ADMIN) =>
    srv.put(scope, resource, body, headers);
  try {
    assert.equal((await get()).cronRuntime, null);
    assert.equal((await get()).subagentRuntime, null);
    for (const purpose of ["cron", "subagent", "fallback"] as const) {
      const resource = `${purpose}-runtime`;
      const choice = { modelId: "claude-opus-5", effortLevel: "low", fastMode: false };
      assert.equal((await put(resource, choice, ORG, { ...ADMIN, "x-admin-actor": "nobody@default-org" })).status, 403);
      assert.equal((await put(resource, choice, personalScope("alice"))).status, 400);
      for (const bad of [
        { ...choice, modelId: "invalid" },
        { ...choice, effortLevel: "invalid" },
        { ...choice, fastMode: "yes" },
        { ...choice, modelId: "claude-fable-5", fastMode: true },
      ])
        assert.equal((await put(resource, bad)).status, 400);
      assert.equal((await put(resource, choice)).status, 200);
      assert.deepEqual((await get())[`${purpose}Runtime`], choice);
      assert.equal((await put(resource, { modelId: choice.modelId })).status, 200);
      assert.deepEqual((await get())[`${purpose}Runtime`], { modelId: choice.modelId });
      assert.equal((await put(resource, { inherit: true })).status, 200);
      assert.equal((await get())[`${purpose}Runtime`], null);
      assert.equal((await put(resource, choice)).status, 200);
      assert.equal((await put(resource, null)).status, 200);
      assert.equal((await get())[`${purpose}Runtime`], null);
    }
    assert.equal((await get()).runtime, null);
  } finally {
    await srv.close();
  }
});
