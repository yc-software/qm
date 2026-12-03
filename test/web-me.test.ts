import "./support/auto-fake-sprites.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createServer } from "../src/api/server.ts";
import type { ServerDeps } from "../src/api/deps.ts";
import { webMeConfig } from "../src/api/routes/web-me.ts";
import { ADMIN_RESOURCES } from "../src/api/routes/admin-resources.ts";
import { orgId, orgScope } from "../src/config.ts";
import { scopeId, type ScopeId, personalScope } from "../src/types.ts";
import { buildApp, stopAtEnd } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { testTenant } from "./support/test-tenant.ts";
import { browserImpersonationCookie, browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";

const config = testConfig({ signingSecret: "web-me-signing-secret-0123456789abcdef" });
const built = stopAtEnd(buildApp(config));
const activities = [{ id: "app", title: "Build a home", prompt: "Build a project tracker.", icon: "app" }];
const webMe = webMeConfig({
  WEB_UI_ANALYTICS: JSON.stringify({
    module: "https://cdn.example.com/analytics.js",
    connect: ["https://events.example.com"],
    options: { key: "public" },
  }),
  SENTRY_BROWSER_DSN: "https://public@sentry.example.com/1",
  SENTRY_RELEASE: "release-1",
  WEB_UI_SUGGESTED_ACTIVITIES: JSON.stringify(activities),
});

async function serve(deps: Partial<ServerDeps> = {}): Promise<string> {
  const server = createServer(built.app, {
    ...built,
    ...browserSessionDeps,
    web: { events: {} as never, me: webMe, shell: { release: async () => undefined } as never },
    suggestedActivities: undefined,
    ...deps,
  } as ServerDeps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const base = await serve();

async function me(cookie: string, at = base): Promise<Record<string, unknown>> {
  const response = await fetch(`${at}/me`, { headers: { cookie } });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as Record<string, unknown>;
}

test("/me describes the signed-in person, the company and the web app's settings, in the relay's shape", async () => {
  await built.app.setDirectoryWorkspace({
    workspaceUrl: "https://acme.slack.com",
    appIconUrl: "https://avatars.slack-edge.com/app_72.png",
  });
  await built.config.setBranding(orgScope() as ScopeId, { orgName: " Acme " });
  const body = await me(browserSessionCookie("bob@example.com", { name: " Bob " }));
  assert.deepEqual(body, {
    user: "bob@example.com",
    personalScope: personalScope("bob@example.com"),
    org: orgId(),
    companyName: "Acme",
    workspace: null,
    analytics: { module: "https://cdn.example.com/analytics.js", options: { key: "public" } },
    browserErrors: { dsn: "https://public@sentry.example.com/1", release: "release-1" },
    mode: "portal",
    slackWorkspaceUrl: "https://acme.slack.com",
    slackAppIconUrl: "https://avatars.slack-edge.com/app_72.png",
    chatSurfaces: [{ kind: "slack", label: "Slack" }],
    individualModelAuth: false,
    modelAuthConnected: false,
    impersonatedBy: null,
    displayName: "Bob",
    suggestedActivities: activities,
    permissions: [],
  });
  assert.equal((await fetch(`${base}/me`)).status, 401);
});

test("an impersonating admin sees the target's /me, marked as impersonated and without analytics or error reporting", async () => {
  const body = await me(
    `${browserSessionCookie("admin-alice", { name: "Admin" })}; ${browserImpersonationCookie("admin-alice", "carol@example.com")}`,
  );
  assert.equal(body.user, "carol@example.com");
  assert.equal(body.impersonatedBy, "admin-alice");
  assert.equal(body.displayName, null);
  assert.equal(body.analytics, undefined);
  assert.equal(body.browserErrors, undefined);
  assert.deepEqual(body.permissions, []);
  assert.deepEqual((await me(browserSessionCookie("admin-alice"))).permissions, ["admin"]);
});

test("an admin impersonating another admin gets no admin pages, since every admin route refuses impersonation", async () => {
  const cookie = `${browserSessionCookie("admin-alice")}; ${browserImpersonationCookie("admin-alice", "admin-bob")}`;
  const body = await me(cookie);
  assert.equal(body.user, "admin-bob");
  assert.deepEqual(body.permissions, []);
  assert.deepEqual((await me(browserSessionCookie("admin-bob"))).permissions, ["admin"]);
  assert.equal((await fetch(`${base}/api/admin/users`, { headers: { cookie } })).status, 403);
});

test("loops and inbox permissions follow the person's inbox_loops flag", async () => {
  const flag = (user: string, on: boolean) =>
    built.featureFlags.setEnabled("inbox_loops", scopeId("personal", user), on, "test");
  assert.deepEqual((await me(browserSessionCookie("alice@example.com"))).permissions, []);
  await flag("alice@example.com", true);
  assert.deepEqual((await me(browserSessionCookie("alice@example.com"))).permissions, ["loops", "inbox"]);
  assert.deepEqual((await me(browserSessionCookie("bob@example.com"))).permissions, []);
  await flag("alice@example.com", false);
});

test("with suggestion generation on, /me leaves the fallback suggestions to the generation request", async () => {
  const generating = await serve({ suggestedActivities: built.suggestedActivities ?? ({} as never) });
  const body = await me(browserSessionCookie("bob@example.com"), generating);
  assert.equal(body.suggestedActivitiesGeneration, true);
  assert.equal(body.suggestedActivities, undefined);
});

test("/me carries the activity seeds set on the organization, and a rejected write names the entry", async () => {
  const cookie = browserSessionCookie("bob@example.com");
  const before = await me(cookie);
  assert.equal("welcome" in before, false);
  assert.deepEqual(before.suggestedActivities, activities);
  const idea = { id: "crm", icon: "📇", title: "Track the harbor pilots", prompt: "Track the harbor pilots" };
  const seeds = {
    activities: [{ ...idea, source: "from your goals" }],
    apps: {
      gmail: [{ id: "g1", icon: "📥", title: "Find replies I owe", prompt: "Find replies I owe", replaces: "crm" }],
    },
  };
  const resource = ADMIN_RESOURCES.find((entry) => entry.id === "activity-seeds")!;
  const write = (body: unknown, scope: string = orgScope()) =>
    resource.apply({ body, deps: { config: built.config } } as never, { id: "admin" }, scope);
  assert.deepEqual(await write({ seeds }), { ok: true });
  const seeded = await me(cookie);
  assert.deepEqual(seeded.welcome, seeds);
  assert.deepEqual(seeded.suggestedActivities, seeds.activities);
  assert.match(
    JSON.stringify(await write({ seeds: { activities: [idea, { id: "bare", title: "No icon", prompt: "No icon" }] } })),
    /seeds\.activities\.1\.icon: /,
  );
  assert.match(
    JSON.stringify(await write({ seeds: { activities: [{ ...idea, replaces: "crm" }] } })),
    /activities\.0: .*replaces/,
  );
  assert.match(JSON.stringify(await write({ seeds }, personalScope("bob@example.com"))), /org-wide/);
  assert.deepEqual((await me(cookie)).welcome, seeds);
  assert.deepEqual(await write({ seeds: null }), { ok: true });
  assert.equal("welcome" in (await me(cookie)), false);
});

test("the reworked welcome flag gives /me the permission and the seeds' page, and saves a chat platform request", async () => {
  const cookie = browserSessionCookie("maya@example.com");
  const page = {
    jobs: [
      {
        icon: "🔔",
        title: "Ping me when a retail buyer replies",
        trigger: "On new email",
        needs: ["gmail"],
        prompt: "When a retail buyer replies about our pilot, ping me in Slack.",
        source: "from your goals",
      },
    ],
    bots: [
      {
        name: "Closer",
        emoji: "🛍️",
        mandate: "Turn the retail pilots into signed contracts.",
        owns: ["Drafts replies to buyers", "Preps every buyer call", "Chases quiet threads"],
        prompt: "You are Closer. You own turning Harbor Line's retail pilots into signed contracts.",
      },
    ],
    apps: [
      {
        title: "Pilot tracker",
        description: "Stage, next step and owner for each retail pilot.",
        kind: "tracker",
        prompt: "Build a QM app for Harbor Line: a pilot tracker behind team sign-in.",
      },
    ],
    code: { title: "Fix the flaky signup test", prompt: "Fix the flaky signup test and open a PR." },
  };
  const resource = ADMIN_RESOURCES.find((entry) => entry.id === "activity-seeds")!;
  const write = (seeds: unknown) =>
    resource.apply({ body: { seeds }, deps: { config: built.config } } as never, { id: "admin" }, orgScope());
  const rejected = await write({ activities: [], page: { ...page, apps: [{ ...page.apps[0], kind: "game" }] } });
  assert.ok((rejected as { error: string }).error.startsWith("seeds.page.apps.0.kind: "));
  assert.deepEqual(await write({ activities: [], page }), { ok: true });
  const send = (platform: string) =>
    fetch(`${base}/api/chat-platform-requests`, {
      method: "POST",
      headers: { cookie, origin: browserSessionDeps.portalUrl, "content-type": "application/json" },
      body: JSON.stringify({ platform }),
    });
  assert.deepEqual((await me(cookie)).permissions, []);
  await built.featureFlags.setEnabled("welcome_rework", orgScope() as ScopeId, true, "test");
  const body = await me(cookie);
  assert.deepEqual(body.permissions, ["welcome_rework"]);
  assert.deepEqual(body.welcome, { activities: [], apps: {}, page });
  assert.deepEqual(body.suggestedActivities, activities);
  assert.equal((await send("  ")).status, 400);
  assert.equal((await send(" Discord ")).status, 201);
  const [saved] = (await built.auditLog.events(testTenant)).filter((e) => e.action === "chat_platform.requested");
  assert.deepEqual(
    [saved!.principalId, saved!.resource, saved!.scopeLabel],
    ["maya@example.com", "Discord", personalScope("maya@example.com")],
  );
  assert.ok(Math.abs(Date.now() - saved!.at) < 60_000);
  await built.featureFlags.setEnabled("welcome_rework", orgScope() as ScopeId, false, "test");
  assert.deepEqual(await write(null), { ok: true });
});

test("/me names another person in the directory as the teammate, skipping the asker, bots and guests", async () => {
  const cookie = browserSessionCookie("bob@example.com", { name: "Bob" });
  await built.directory.replace([
    { principalId: "bob@example.com", displayName: "Bob", type: "internal" },
    { principalId: "BOT", displayName: "Abe Bot", type: "internal", isBot: true },
    { principalId: "guest@example.com", displayName: "Ada Guest", type: "guest" },
  ]);
  assert.equal((await me(cookie)).teammate, undefined);
  await built.directory.replace([
    { principalId: "bob@example.com", displayName: "Bob", type: "internal" },
    { principalId: "zoe@example.com", displayName: "Zoe Park", type: "internal" },
    { principalId: "cy@example.com", displayName: " Cy Lin ", type: "internal" },
  ]);
  assert.equal((await me(cookie)).teammate, "Cy Lin");
  await built.directory.replace([]);
});
