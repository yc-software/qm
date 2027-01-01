import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, it } from "node:test";
import type { App as BoltApp } from "@slack/bolt";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { createSlackInstallationStore, type StoredSlackInstallation } from "../src/surfaces/slack-installation.ts";
import { buildSlackAppManifest } from "../src/surfaces/slack-manifest.ts";
import { createEncryptedSecretStore } from "../src/credentials/secret-store.ts";
import { slackOAuthCallback } from "../src/api/routes/admin/slack-installation.ts";
import type { ApiCtx } from "../src/api/routes/route.ts";
import { withTenant } from "../src/tenants/context.ts";
import { tenantMap } from "./support/tenant-map.ts";

function mockReq(opts: { method?: string; headers?: Record<string, string>; body: string }): IncomingMessage {
  const req = new EventEmitter() as unknown as IncomingMessage;
  req.method = opts.method ?? "POST";
  req.headers = opts.headers ?? {};
  (req as unknown as Record<symbol, unknown>)[Symbol.asyncIterator] = async function* () {
    yield Buffer.from(opts.body, "utf8");
  };
  return req;
}

const smallEmojiPng = createCanvas(128, 96).encode("png");
const iconsSet: string[] = [];

async function iconImages(input: string | URL | Request, init?: RequestInit): Promise<Response | undefined> {
  const url = String(input);
  if (url.startsWith("https://cdn.example.com/"))
    return url.includes("gone") ? new Response("", { status: 404 }) : new Response(await smallEmojiPng);
  if (!url.endsWith("/apps.icon.set")) return undefined;
  const form = init?.body as FormData;
  const icon = await loadImage(Buffer.from(await (form.get("file") as Blob).arrayBuffer()));
  iconsSet.push(`${String(form.get("app_id"))} ${icon.width}x${icon.height}`);
  return Response.json({ ok: true });
}

function mockRes() {
  let status = 200;
  let body = "";
  const headers: Record<string, string> = {};
  const res = {
    writeHead(code: number, hdrs?: Record<string, string>) {
      status = code;
      if (hdrs) Object.assign(headers, hdrs);
      return this;
    },
    getHeader(k: string) {
      return headers[k.toLowerCase()];
    },
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = v;
    },
    end(chunk?: string | Buffer) {
      if (chunk) body += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    },
  } as unknown as ServerResponse;
  return {
    res,
    get status() {
      return status;
    },
    get body() {
      return body;
    },
    json() {
      return JSON.parse(body) as Record<string, unknown>;
    },
  };
}

function signedHeaders(secret: string, body: string, ts = Math.floor(Date.now() / 1000)) {
  const sig = `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;
  return {
    "content-type": "application/json",
    "x-slack-request-timestamp": String(ts),
    "x-slack-signature": sig,
  };
}

describe("unified slackInstallationStore provisioning", () => {
  it("builds an HTTP Events manifest with name, callback, and optional orgDeploy", () => {
    const manifest = buildSlackAppManifest({
      name: "Bosun",
      description: "Fleet ops",
      eventsUrl: "https://qm.example.com/slack/events/app/p-1",
      redirectUrl: "https://qm.example.com/v1/slack/oauth/callback",
      orgDeploy: true,
    }) as {
      display_information: { name: string; description: string };
      oauth_config: { redirect_urls: string[] };
      settings: {
        socket_mode_enabled: boolean;
        org_deploy_enabled: boolean;
        event_subscriptions: { request_url: string };
      };
    };
    assert.equal(manifest.display_information.name, "Bosun");
    assert.equal(manifest.display_information.description, "Fleet ops");
    assert.equal(manifest.settings.socket_mode_enabled, false);
    assert.equal(manifest.settings.org_deploy_enabled, true);
    assert.equal(manifest.settings.event_subscriptions.request_url, "https://qm.example.com/slack/events/app/p-1");
    assert.deepEqual(manifest.oauth_config.redirect_urls, ["https://qm.example.com/v1/slack/oauth/callback"]);
  });

  it("provisions the base app and binds persona provisioning to the explicitly authorized workspace", (t) =>
    withTenant("00000000-0000-0000-0000-000000000001", async (tenant) => {
      const map = tenantMap<StoredSlackInstallation>();
      const calls: Array<{ url: string; body?: string }> = [];
      let nextAppNum = 1;
      let throttleAuth: string | undefined;
      let throttleExchange = false;

      const fetchImpl: typeof fetch = async (input, init) => {
        const url = String(input);
        const bodyStr = typeof init?.body === "string" ? init.body : undefined;
        const icon = await iconImages(input, init);
        if (icon) return icon;
        calls.push({ url, body: bodyStr });
        if (url.endsWith("/tooling.tokens.rotate")) {
          return Response.json({
            ok: true,
            token: "xoxe.xoxp-rotated-access",
            refresh_token: "xoxe-1-rotated-refresh",
            exp: Math.floor(Date.now() / 1000) + 43200,
          });
        }
        if (url.endsWith("/apps.manifest.create")) {
          const parsed = JSON.parse(bodyStr ?? "{}") as { manifest: string };
          const m = JSON.parse(parsed.manifest) as { settings: { event_subscriptions: { request_url: string } } };
          const target = m.settings.event_subscriptions.request_url.split("/").pop()!;
          const vRes = mockRes();
          await store.handleHttpEvent(
            target,
            mockReq({
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ type: "url_verification", challenge: `chal-${target}` }),
            }),
            vRes.res,
          );
          assert.equal(vRes.status, 200);
          assert.equal(vRes.json().challenge, `chal-${target}`);
          const num = nextAppNum++;
          return Response.json({
            ok: true,
            app_id: `A0APP${num}`,
            credentials: {
              client_id: `C0CLIENT${num}`,
              client_secret: `secret-${num}`,
              signing_secret: `sign-${num}`,
            },
          });
        }
        if (url.endsWith("/auth.test")) {
          assert.match(new Headers(init?.headers).get("authorization")!, /^Bearer (xoxb-|xoxe\.xoxp-)/);
          if (throttleAuth) return new Response(throttleAuth, { status: 429, headers: { "retry-after": "3" } });
          return Response.json({
            ok: true,
            team_id: "T0TEAM",
            enterprise_id: new Headers(init?.headers).get("authorization") === "Bearer xoxb-grid" ? "E1" : undefined,
          });
        }
        if (url.endsWith("/oauth.v2.access")) {
          if (throttleExchange) return new Response("busy", { status: 429, headers: { "retry-after": "7" } });
          return Response.json({
            ok: true,
            access_token: `xoxb-token-${nextAppNum}`,
            team: { id: bodyStr?.includes("wrong-team") ? "T2" : "T0TEAM", name: "Acme" },
          });
        }
        if (url.endsWith("/apps.manifest.delete")) {
          return Response.json({ ok: true });
        }
        throw new Error(`unexpected fetch: ${url}`);
      };

      const store = createSlackInstallationStore("org-1", map, "test-key", {
        publicUrl: "https://qm.example.com",
        fetchImpl,
      });

      const cfg = await store.setConfigToken({ refreshToken: "xoxe-1-initial", updatedBy: "admin-1" });
      assert.equal(cfg.configured, true);
      assert.equal(cfg.hasRefreshToken, true);

      const baseCreated = await store.createApp({ name: "QM", updatedBy: "admin-1" });
      assert.equal(baseCreated.appId, "A0APP1");
      assert.equal(baseCreated.status.status, "pending_install");
      assert.equal(await store.get(), null);
      const baseState = new URL(baseCreated.oauthAuthorizeUrl).searchParams.get("state")!;
      const errors = t.mock.method(console, "error", () => {});
      const landing = async (state: string) => {
        const callback = mockRes();
        await slackOAuthCallback({
          url: new URL(`https://qm.example.com/callback?code=busy&state=${encodeURIComponent(state)}`),
          res: callback.res,
          tenant,
          deps: { slackInstallation: store, publicUrl: "https://qm.example.com" },
        } as unknown as ApiCtx);
        const { pathname, searchParams } = new URL(String(callback.res.getHeader("location")));
        return [pathname, searchParams.get("slack_error")];
      };
      throttleExchange = true;
      assert.deepEqual(await landing(baseState), ["/settings/slack-settings", "ratelimited"]);
      throttleExchange = false;
      assert.match((await landing(`${baseState}0`))[1]!, /state mismatch/);
      assert.equal(errors.mock.callCount(), 1);
      const baseDone = await store.completeOAuth({ code: "code-base", state: baseState });
      assert.equal(baseDone.personaId, undefined);
      assert.equal((await store.get())?.signingSecret, "sign-1");

      const workspace = { tenant };
      const create = () => store.createApp({ workspace, personaId: "p-1", name: "Bosun", updatedBy: "owner-1" });
      const manifestCalls = () => calls.filter(({ url }) => url.endsWith("/apps.manifest.create")).length;
      assert.equal((await store.appStatus("p-1", undefined, workspace)).hasOrgConfigToken, false);
      await assert.rejects(create(), /configuration token/i);
      assert.equal(manifestCalls(), 1);
      await store.setConfigToken({ workspace, refreshToken: "xoxe-1-replacement", updatedBy: "admin-1" });
      assert.equal((await store.appStatus("p-1", undefined, workspace)).hasOrgConfigToken, true);
      const personaCreated = await store.createApp({
        workspace,
        personaId: "p-1",
        name: "Bosun",
        iconUrl: "https://cdn.example.com/bosun.png",
        updatedBy: "owner-1",
      });
      assert.equal(iconsSet.at(-1), "A0APP2 512x512");
      const setIcon = (name: string, personaId = "p-1") =>
        store.setAppIcon({
          workspace,
          personaId,
          iconUrl: `https://cdn.example.com/${name}.png`,
          updatedBy: "owner-1",
        });
      assert.deepEqual(await setIcon("bosun-v2"), { ok: true });
      assert.deepEqual(await setIcon("gone"), {
        ok: false,
        error: "Slack app icon not set (icon image https://cdn.example.com/gone.png returned HTTP 404).",
      });
      assert.equal(await setIcon("bosun", "missing"), null);
      assert.equal(personaCreated.appId, "A0APP2");
      assert.equal(new URL(personaCreated.oauthAuthorizeUrl).searchParams.get("team"), "T0TEAM");
      const cold = createSlackInstallationStore("org-1", map, "test-key", {
        fetchImpl: async () => {
          throw new Error("offline");
        },
      });
      assert.equal(await cold.hasPersonaApp("p-1", workspace), false);
      const personaState = new URL(personaCreated.oauthAuthorizeUrl).searchParams.get("state")!;
      const key = "org-1:persona:p-1";
      const pending = await map.get(key);
      assert.ok(pending && pending.kind !== "config-token" && !pending.disabled);
      const unbound = { ...pending };
      Reflect.deleteProperty(unbound, "personaWorkspace");
      await map.put(key, unbound);
      await assert.rejects(store.completeOAuth({ code: "unused", state: personaState }), /Re-create/);
      await map.put(key, pending);
      for (throttleAuth of ["busy", '{"ok":false}'])
        assert.deepEqual(await landing(personaState), ["/bots/p-1/manage", "ratelimited"]);
      assert.equal(errors.mock.callCount(), 3);
      errors.mock.restore();
      throttleAuth = undefined;
      await assert.rejects(store.completeOAuth({ workspace, code: "wrong-team", state: personaState }), {
        code: "wrong_workspace",
      });
      assert.deepEqual(await store.listPersonaApps(workspace), []);
      const personaDone = await store.completeOAuth({ workspace, code: "code-p1", state: personaState });
      assert.equal(personaDone.personaId, "p-1");
      const listed = await store.listPersonaApps(workspace);
      assert.equal(listed.length, 1);
      assert.equal(listed[0]!.personaId, "p-1");

      let receivedEvent: Record<string, unknown> | undefined;
      const worker = createSlackInstallationStore("org-1", map, "test-key", { fetchImpl });
      const recv = worker.receiver("p-1", "sign-2", undefined, listed[0]!.version);
      recv.init({
        processEvent: async (ev: { body: Record<string, unknown>; ack: () => Promise<void> }) => {
          receivedEvent = ev.body;
          await ev.ack();
        },
      } as unknown as BoltApp);
      await recv.start();

      const eventBody = JSON.stringify({
        type: "event_callback",
        team_id: "T0TEAM",
        event: { type: "app_mention", user: "U2", text: "hi" },
      });
      const send = async (body: string, type = "application/json") => {
        const result = mockRes();
        const headers = { ...signedHeaders("sign-2", body), "content-type": type };
        await worker.handleHttpEvent("p-1", mockReq({ headers, body }), result.res, { tenant });
        return result.status;
      };
      const before = calls.length;
      assert.equal(await send(eventBody), 503);
      await worker.listPersonaApps(workspace);
      assert.equal(calls.length, before + 1);
      assert.equal(await send(eventBody.replace("T0TEAM", "T2")), 403);
      assert.equal(receivedEvent, undefined);
      const badRes = mockRes();
      await worker.handleHttpEvent(
        "p-1",
        mockReq({ headers: signedHeaders("wrong", eventBody), body: eventBody }),
        badRes.res,
      );
      assert.equal(badRes.status, 401);

      assert.equal(await send(eventBody), 200);
      assert.equal((receivedEvent as Record<string, unknown> | undefined)?.type, "event_callback");
      const form = "application/x-www-form-urlencoded";
      const action = (team: string, enterprise?: string) =>
        new URLSearchParams({
          payload: JSON.stringify({
            type: "block_actions",
            team: { id: team },
            enterprise: enterprise ? { id: enterprise } : null,
          }),
        }).toString();
      assert.equal(await send(action("T0TEAM"), form), 200);
      assert.equal(await send(action("T2"), form), 403);
      assert.equal(await send(action("T0TEAM", "E1"), form), 403);
      assert.equal(await send("command=%2Ftest&team_id=T0TEAM", form), 200);
      assert.equal(await send("command=%2Ftest&team_id=T0TEAM&enterprise_id=E1", form), 403);
      assert.equal(await send("command=%2Ftest", form), 403);
      const rotated = createSlackInstallationStore("org-1", map, "test-key", { fetchImpl });
      await rotated.set({ botToken: "xoxb-rotated", teamId: "T0TEAM", updatedBy: "admin-1" });
      assert.equal(await send(eventBody), 503);
      await worker.listPersonaApps(workspace);
      assert.equal(await send(eventBody), 200);
      const legacy = await map.get(key);
      assert.ok(legacy && legacy.kind !== "config-token" && !legacy.disabled && legacy.personaId === "p-1");
      const offlineIcon = () =>
        cold.setAppIcon({
          workspace,
          personaId: "p-1",
          iconUrl: "https://cdn.example.com/a.png",
          updatedBy: "owner-1",
        });
      const config = await map.take("org-1:config-token");
      assert.ok(config);
      assert.equal(await offlineIcon(), null);
      await map.put("org-1:config-token", config);
      const withoutId = { ...legacy };
      delete withoutId.appId;
      await map.put(key, withoutId);
      assert.equal(await offlineIcon(), null);
      await map.put(key, legacy);
      assert.equal((await store.appStatus("p-1", undefined, workspace)).hasOrgConfigToken, true);
      await rotated.set({ botToken: "xoxb-grid", teamId: "T0TEAM", updatedBy: "admin-1" });
      assert.equal((await store.appStatus("p-1", undefined, workspace)).hasOrgConfigToken, false);
      await assert.rejects(create(), /configuration token/i);
      assert.equal(manifestCalls(), 2);
      await map.put(key, { ...legacy, personaWorkspace: { teamId: "T0TEAM", enterpriseId: "E1" } });
      const mismatch = await setIcon("bosun");
      assert.ok(mismatch && !mismatch.ok && mismatch.error.includes("workspace"));
      assert.deepEqual(await offlineIcon(), mismatch);
      await worker.listPersonaApps(workspace);
      const grid = (team: string, id: string, top?: string) =>
        JSON.stringify({
          ...JSON.parse(eventBody),
          enterprise_id: top,
          authorizations: [{ team_id: team, enterprise_id: id }],
        });
      assert.equal(await send(grid("T0TEAM", "E1")), 200);
      const shared = (installed: string, enterprise: string) =>
        JSON.stringify({
          ...JSON.parse(grid(installed, enterprise, "E2")),
          team_id: "T2",
          context_team_id: "T3",
          context_enterprise_id: "E3",
        });
      assert.equal(await send(shared("T0TEAM", "E1")), 200);
      assert.equal(await send(shared("T0TEAM", "E2")), 403);
      assert.equal(await send(shared("T2", "E1")), 403);
      for (const type of ["view_submission", "view_closed", "block_actions"]) {
        const view = (installed: string) =>
          JSON.stringify({
            type,
            team: { id: "T0TEAM", enterprise_id: "E1" },
            view: { app_installed_team_id: installed },
          });
        assert.equal(await send(view("T0TEAM")), 200);
        assert.equal(await send(view("T2")), 403);
      }
      receivedEvent = undefined;
      assert.equal(await send(grid("T2", "E1")), 403);
      assert.equal(await send(grid("T0TEAM", "E2")), 403);
      assert.equal(await send(grid("T0TEAM", "E2", "E1")), 403);
      assert.equal(await send(eventBody), 403);
      assert.equal(receivedEvent, undefined);
      Reflect.deleteProperty(legacy, "personaWorkspace");
      await map.put(key, legacy);
      assert.equal(await cold.hasPersonaApp("p-1", workspace), false);
      assert.deepEqual(await cold.listPersonaApps(workspace), []);
      assert.deepEqual(await store.listPersonaApps(workspace), []);
      assert.equal(await store.hasPersonaApp("p-1", workspace), false);
      assert.equal(await send(eventBody), 403);
      assert.equal(receivedEvent, undefined);
      await recv.stop();

      assert.equal((await store.appStatus("p-1", undefined, workspace)).inactive, true);
      const beforeIcon = iconsSet.length;
      assert.equal(await setIcon("bosun"), null);
      assert.equal(iconsSet.length, beforeIcon);
      await assert.rejects(store.deleteApp({ personaId: "p-1", updatedBy: "owner-1", deleteRemote: true }), /inactive/);
      assert.ok(!calls.some((c) => c.url.endsWith("/apps.manifest.delete")));
      await store.deleteApp({ personaId: "p-1", updatedBy: "owner-1" });
      assert.equal((await store.appStatus("p-1", undefined, workspace)).inactive, undefined);
    }));

  it("only accepts manual apps in the approved workspace and rechecks stored bindings on base rotation", (t) =>
    withTenant("00000000-0000-0000-0000-000000000001", async (tenant) => {
      const workspace = { tenant, envBotToken: "xoxb-base" };
      let baseLookups = 0;
      let failures = 0;
      let outageCalls = 0;
      const map = tenantMap<StoredSlackInstallation>();
      const { get, getMany } = map;
      let baseReads = 0;
      map.get = (id) => {
        if (id === "org-1") baseReads++;
        return get(id);
      };
      map.getMany = (ids) => {
        if (ids.includes("org-1")) baseReads++;
        return getMany(ids);
      };
      const store = createSlackInstallationStore("org-1", map, "test-key", {
        publicUrl: "https://qm.example.com",
        fetchImpl: async (_, init) => {
          const token = new Headers(init?.headers).get("authorization");
          if (token === "Bearer xoxb-down" && ++failures === 1) throw new Error("unavailable");
          if (token === "Bearer xoxb-outage" && ++outageCalls < 3) throw new Error("still unavailable");
          if (token === "Bearer xoxb-base" && ++baseLookups === 1)
            return new Response("too many requests", { status: 429, headers: { "retry-after": "15" } });
          return Response.json({
            ok: true,
            team_id: token === "Bearer xoxb-other" ? "T2" : "T0BYO",
            enterprise_id: token === "Bearer xoxb-grid" ? "E1" : undefined,
            team: "BYO Corp",
            app_id: "A0BYO",
          });
        },
      });
      const manual = { personaId: "p-2", botToken: "xoxb-manual", signingSecret: "sec-manual", updatedBy: "admin" };
      await assert.rejects(store.attachHttpApp(manual), /workspace/);
      const statusFor = () => store.appStatus(manual.personaId, undefined, workspace);
      assert.equal((await store.appStatus(manual.personaId)).workspaceRequired, true);
      const now = t.mock.method(Date, "now", () => 1_800_000_000_000);
      await assert.rejects(statusFor(), { code: "ratelimited", retryAfter: 15 });
      now.mock.mockImplementation(() => 1_800_000_014_000);
      await assert.rejects(statusFor(), { code: "ratelimited", retryAfter: 15 });
      assert.equal(baseLookups, 1);
      now.mock.mockImplementation(() => 1_800_000_016_000);
      baseReads = 0;
      const statuses = await Promise.all([statusFor(), statusFor(), store.appStatus("p-3", undefined, workspace)]);
      assert.equal(baseReads, 3);
      assert.ok(statuses.every((s) => !s.workspaceRequired));
      assert.equal(baseLookups, 2);
      await store.attachHttpApp({ ...manual, workspace });
      assert.equal(await store.hasPersonaApp(manual.personaId, workspace), true);
      assert.equal(await store.hasPersonaApp(manual.personaId, { ...workspace }), true);
      assert.equal(baseLookups, 2);
      const vault = createSlackInstallationStore("org-1", map, "test-key", {
        secrets: (key) => {
          const real = createEncryptedSecretStore(key);
          let down = true;
          return {
            ...real,
            async get(ref) {
              if (!down) return real.get(ref);
              down = false;
              throw new Error("secret store unavailable");
            },
          };
        },
        fetchImpl: async () => Response.json({ ok: true, team_id: "T0BYO" }),
      });
      await vault.set({ botToken: "xoxb-stored", teamId: "T0BYO", updatedBy: "admin" });
      await assert.rejects(vault.hasPersonaApp(manual.personaId, workspace), /secret store unavailable/);
      assert.equal(await vault.hasPersonaApp(manual.personaId, workspace), true);
      await store.set({ botToken: "xoxb-down", teamId: "T0BYO", updatedBy: "admin" });
      await assert.rejects(store.hasPersonaApp(manual.personaId, workspace), /unavailable/);
      assert.equal(failures, 1);
      now.mock.mockImplementation(() => 1_800_000_016_999);
      const recovered = await Promise.all([statusFor(), statusFor(), statusFor()]);
      assert.ok(recovered.every((s) => s.status === "connected"));
      assert.equal(failures, 2);
      await store.set({ botToken: "xoxb-outage", teamId: "T0BYO", updatedBy: "admin" });
      await assert.rejects(statusFor(), /still unavailable/);
      await assert.rejects(statusFor(), /still unavailable/);
      const retry = Promise.all([statusFor(), statusFor()]);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(outageCalls, 2);
      assert.ok((await retry).every((s) => s.status === "connected"));
      assert.equal(outageCalls, 3);
      await store.set({ botToken: "xoxb-other", teamId: "T2", updatedBy: "admin" });
      await assert.rejects(store.attachHttpApp({ ...manual, workspace }), /workspace/);
      assert.deepEqual(await store.listPersonaApps(workspace), []);
      await store.set({ botToken: "xoxb-base", teamId: "T0BYO", updatedBy: "admin" });
      const status = await store.attachHttpApp({ ...manual, workspace });
      assert.equal(status.status, "connected");
      assert.equal(status.teamId, "T0BYO");
      assert.equal(status.appId, "A0BYO");
      await store.set({ botToken: "xoxb-rotated", teamId: "T0BYO", updatedBy: "admin" });
      assert.equal((await store.listPersonaApps(workspace)).length, 1);
      await store.set({ botToken: "xoxb-grid", teamId: "T0BYO", updatedBy: "admin" });
      assert.deepEqual(await store.listPersonaApps(workspace), []);
      assert.equal(await store.hasPersonaApp(manual.personaId, workspace), false);
      assert.equal((await statusFor()).status, "unconnected");
      await assert.rejects(store.attachHttpApp({ ...manual, workspace }), /workspace/);
    }));
  it("aims the org config token at the app Slack reports for the persona's bot token, not one the caller names", () =>
    withTenant("00000000-0000-0000-0000-000000000001", async (tenant) => {
      const orgTokenCalls: string[] = [];
      let rotateOk = true;
      let duringRotation: (() => Promise<unknown>) | undefined;
      let configOwner: Record<string, unknown> | undefined;
      const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
        const method = String(input).split("/").pop()!;
        if (method === "auth.test") {
          const bearer = new Headers(init?.headers).get("authorization")!;
          if (configOwner && bearer.startsWith("Bearer xoxe.")) return Response.json(configOwner);
          const enterprise_id = bearer.endsWith("-grid") ? "E1" : undefined;
          return Response.json({ ok: true, team_id: "T0BYO", bot_id: "B0BYO", enterprise_id });
        }
        if (method === "bots.info") return Response.json({ ok: true, bot: { app_id: "A0BYO" } });
        if (method === "tooling.tokens.rotate") {
          await duringRotation?.();
          return rotateOk
            ? Response.json({ ok: true, token: "xoxe.xoxp-a", refresh_token: "xoxe-1-b", exp: Date.now() / 1000 })
            : Response.json({ ok: false, error: "invalid_refresh_token" });
        }
        const icon = await iconImages(input, init);
        if (icon) return icon;
        orgTokenCalls.push(`${method} ${String(init?.body)}`);
        return Response.json({ ok: true });
      };
      const store = createSlackInstallationStore("org-1", tenantMap<StoredSlackInstallation>(), "test-key", {
        publicUrl: "https://qm.example.com",
        fetchImpl: fetchImpl as typeof fetch,
      });
      await store.set({ botToken: "xoxb-base", teamId: "T0BYO", updatedBy: "admin" });
      await store.setConfigToken({ workspace: { tenant }, refreshToken: "xoxe-1-initial", updatedBy: "admin-1" });
      const input = {
        workspace: { tenant },
        personaId: "p-9",
        botToken: "xoxb-owner",
        signingSecret: "sec",
        updatedBy: "admin",
      };
      assert.equal((await store.attachHttpApp({ ...input, appId: "A0MAINQM" } as typeof input)).appId, "A0BYO");
      assert.deepEqual(await store.setAppIcon({ ...input, iconUrl: "https://cdn.example.com/x.png" }), { ok: true });
      assert.equal(iconsSet.at(-1), "A0BYO 512x512");
      rotateOk = false;
      const failed = await store.setAppIcon({ ...input, iconUrl: "https://cdn.example.com/gone.png" });
      assert.match(failed!.ok ? "" : failed!.error, /^Slack app icon not set \(.*invalid_refresh_token/);
      rotateOk = true;
      await store.deleteApp({ ...input, deleteRemote: true });
      const enroll = { workspace: { tenant }, updatedBy: "admin-1" };
      const create = () => store.createApp({ ...enroll, name: "Team", personaId: "p-2" });
      duringRotation = () => store.setConfigToken({ ...enroll, accessToken: "xoxe.xoxp-new" });
      await assert.rejects(create(), /changed during rotation/);
      assert.equal((await store.configTokenStatus()).hasRefreshToken, false);
      duringRotation = undefined;
      await store.setConfigToken({ ...enroll, refreshToken: "xoxe-1-another" });
      duringRotation = () => store.deleteConfigToken();
      await assert.rejects(create(), /changed during rotation/);
      assert.equal((await store.configTokenStatus()).configured, false);
      assert.deepEqual(orgTokenCalls, ['apps.manifest.delete {"app_id":"A0BYO"}']);
      duringRotation = undefined;
      const save = async (owner: Record<string, unknown>, token: object = { refreshToken: "xoxe-1-next" }) => {
        configOwner = owner;
        const { warning } = await store.setConfigToken({ ...enroll, ...token });
        assert.equal((await store.configTokenStatus()).configured, true);
        const usable = (await store.appStatus("p-2", undefined, enroll.workspace)).hasOrgConfigToken;
        assert.equal(usable, !warning);
        return warning;
      };
      assert.match((await save({ ok: true, team_id: "T2" }))!, /different Slack workspace/);
      assert.match((await save({ ok: true, team_id: "T2" }, { accessToken: "xoxe.xoxp-x" }))!, /different Slack/);
      assert.match((await save({ ok: true, team_id: "T0BYO", enterprise_id: "E1" }))!, /different Slack workspace/);
      assert.match((await save({ ok: false, error: "fatal_error" }))!, /didn't confirm/);
      assert.equal(await save({ ok: true, team_id: "T0BYO" }), undefined);
      await store.set({ botToken: "xoxb-grid", teamId: "T0BYO", updatedBy: "admin" });
      assert.equal(await save({ ok: true, team_id: "T0BYO", enterprise_id: "E1" }), undefined);
      assert.match((await save({ ok: true, team_id: "T0BYO" }))!, /different Slack workspace/);
    }));
});
