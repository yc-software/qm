import { storeMembers, testMember } from "./support/directory-fixtures.ts";
import { testTenant } from "./support/test-tenant.ts";
import "./support/auto-fake-sprites.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createServer } from "../src/api/server.ts";
import type { ServerDeps } from "../src/api/deps.ts";
import { autoPilotMode } from "../src/auto-pilot/full-autonomy.ts";
import { webMeConfig } from "../src/api/routes/web-me.ts";
import { ADMIN_RESOURCES } from "../src/api/routes/admin-resources.ts";
import { orgId, orgScope } from "../src/config.ts";
import { scopeId, type ScopeId, personalScope } from "../src/types.ts";
import type { NewItem } from "../src/sessions/items.ts";
import { buildApp, stopAtEnd } from "./support/build-app.ts";
import { TEST_TENANT } from "./support/test-tenant-id.ts";
import { testConfig } from "./support/test-config.ts";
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
  await built.app.setDirectoryWorkspace(testTenant, {
    workspaceUrl: "https://acme.slack.com",
    appIconUrl: "https://avatars.slack-edge.com/app_72.png",
  });
  await built.config.setBranding(orgScope() as ScopeId, {
    orgName: " Acme ",
    greeting: " Welcome back ",
    markUrl: "https://acme.example/logo",
    supportSlackUrl: " https://acme.slack.com/archives/C1 ",
  });
  const body = await me(browserSessionCookie("bob@example.com", { name: " Bob " }));
  assert.deepEqual(body, {
    user: "bob@example.com",
    personalScope: personalScope("bob@example.com"),
    org: orgId(),
    companyName: "Acme",
    greeting: "Welcome back",
    companyLogoUrl: "https://acme.example/logo",
    workspace: null,
    analytics: { module: "https://cdn.example.com/analytics.js", options: { key: "public" } },
    browserErrors: { dsn: "https://public@sentry.example.com/1", release: "release-1" },
    mode: "portal",
    slackWorkspaceUrl: "https://acme.slack.com",
    slackAppIconUrl: "https://avatars.slack-edge.com/app_72.png",
    chatSurfaces: [
      { kind: "slack", label: "Slack" },
      { kind: "discord", label: "Discord" },
      { kind: "ando", label: "Ando" },
      { kind: "teams", label: "Microsoft Teams" },
    ],
    individualModelAuth: false,
    modelAuthConnected: false,
    impersonatedBy: null,
    displayName: "Bob",
    hasSentWebMessage: false,
    supportSlackUrl: "https://acme.slack.com/archives/C1",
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

test("the bot-first sidebar is off by default and follows the selected person", async () => {
  const dana = browserSessionCookie("dana@example.com");
  const scope = personalScope("dana@example.com");
  assert.deepEqual((await me(dana)).permissions, []);
  await built.featureFlags.setEnabled("bot-first", scope, true, "test");
  try {
    assert.deepEqual((await me(dana)).permissions, ["bot-first"]);
    assert.deepEqual((await me(browserSessionCookie("bob@example.com"))).permissions, []);
  } finally {
    await built.featureFlags.setEnabled("bot-first", scope, false, "test");
  }
  assert.deepEqual((await me(dana)).permissions, []);
});

test("the voice permission needs the person's web_voice flag, the instance's OpenAI key and no impersonation", async () => {
  const voiced = await serve({ openaiApiKey: "voice-test-key" });
  const dana = browserSessionCookie("dana@example.com");
  assert.deepEqual((await me(dana, voiced)).permissions, []);
  await built.featureFlags.setEnabled("web_voice", scopeId("personal", "dana@example.com"), true, "test");
  assert.deepEqual((await me(dana, voiced)).permissions, ["voice"]);
  assert.deepEqual((await me(dana)).permissions, []);
  const impersonating = `${browserSessionCookie("admin-alice")}; ${browserImpersonationCookie("admin-alice", "dana@example.com")}`;
  assert.deepEqual((await me(impersonating, voiced)).permissions, []);
  await built.featureFlags.setEnabled("web_voice", scopeId("personal", "dana@example.com"), false, "test");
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

test("/me names another person in the directory as the teammate, skipping the asker, bots and guests", async () => {
  const cookie = browserSessionCookie("bob@example.com", { name: "Bob" });
  await storeMembers(built.directory, [
    testMember("bob@example.com", "Bob"),
    { principalId: "BOT", displayName: "Abe Bot", type: "internal", isBot: true },
    { principalId: "guest@example.com", displayName: "Ada Guest", type: "guest" },
  ]);
  assert.equal((await me(cookie)).teammate, undefined);
  await storeMembers(built.directory, [
    testMember("bob@example.com", "Bob"),
    testMember("zoe@example.com", "Zoe Park"),
    testMember("cy@example.com", " Cy Lin "),
  ]);
  assert.equal((await me(cookie)).teammate, "Cy Lin");
  await storeMembers(built.directory, []);
});

test("/me says whether the person ever typed in a web chat, not on other chat hosts or in prompts QM wrote", async () => {
  const user = "dana@example.com";
  const sent = async () => (await me(browserSessionCookie(user))).hasSentWebMessage;
  const say = async (threadRef: string, surface: string, item: Partial<NewItem> = {}) => {
    const session = await built.sessions.getOrCreateByThread(threadRef, "dm", personalScope(user), undefined, surface);
    await built.sessions.addParticipant(session.id, user);
    await built.sessions.append({ sessionId: session.id }, {
      kind: "UserMessage",
      text: "hi",
      author: user,
      body: { speakerId: user },
      ...item,
    } as NewItem);
  };
  await say("chathost:dana", "generic-chat");
  await say("slack:dana", "slack");
  await say(`web:${user}:connected`, "web", { body: {} });
  await say(`web:${user}:resumed`, "web", { hidden: true });
  assert.equal(await sent(), false);
  await say(`web:${user}:typed`, "web");
  assert.equal(await sent(), true);
});

test("/me sets slackConnected only when a Slack workspace bot token is configured", async () => {
  const cookie = browserSessionCookie("bob@example.com");
  assert.equal((await me(cookie)).slackConnected, undefined);
  const withSlack = await serve({ slackEnvBotToken: "synthetic-slack-bot-token", slackEnvTenant: TEST_TENANT });
  assert.equal((await me(cookie, withSlack)).slackConnected, true);
  const disabledManaged = await serve({
    slackEnvBotToken: "synthetic-slack-bot-token",
    slackEnvTenant: TEST_TENANT,
    slackInstallation: {
      ...built.slackInstallation,
      get: async () => null,
      status: async () => ({ configured: false, managed: true }),
    },
  });
  assert.equal((await me(cookie, disabledManaged)).slackConnected, undefined);
  const multiTenantSlack = await serve({
    slackEnvBotToken: "synthetic-slack-bot-token",
  });
  assert.equal((await me(cookie, multiTenantSlack)).slackConnected, undefined);
  const otherTenantSlack = await serve({
    slackEnvBotToken: "synthetic-slack-bot-token",
    slackEnvTenant: "00000000-0000-4000-8000-0000000000bb",
  });
  assert.equal((await me(cookie, otherTenantSlack)).slackConnected, undefined);
});

test("/me sets appConnections only when the organization has a usable Composio key", async () => {
  const cookie = browserSessionCookie("bob@example.com");
  assert.equal((await me(cookie)).appConnections, undefined);
  const key = { slug: "composio", enabled: true, hasSecret: true, delivery: "env", envKey: "COMPOSIO_API_KEY" };
  const withKey = (record: object) =>
    serve({ serviceCreds: { ...built.serviceCreds, listServiceCredentials: async () => [record] } as never });
  assert.equal((await me(cookie, await withKey(key))).appConnections, true);
  assert.equal((await me(cookie, await withKey({ ...key, enabled: false }))).appConnections, undefined);
});

test("only a person with Auto-pilot can turn on full autonomy, and only for themselves", async () => {
  const send = async (cookie: string, init: RequestInit = {}) => {
    const headers = { cookie, "content-type": "application/json", origin: browserSessionDeps.portalUrl };
    const response = await fetch(`${base}/api/full-autonomy`, { headers, ...init });
    const answer = (await response.json()) as { on?: boolean; error?: string };
    return [response.status, answer.on ?? answer.error];
  };
  const turnOn = { method: "PUT", body: JSON.stringify({ on: true }) };
  const forBob = { method: "PUT", body: JSON.stringify({ on: true, principalId: "bob@example.com" }) };
  const alice = browserSessionCookie("alice@example.com");
  assert.deepEqual(await send(alice), [200, false]);
  assert.deepEqual(await send(alice, turnOn), [403, "auto_pilot_required"]);
  for (const person of ["alice@example.com", "bob@example.com"])
    await built.featureFlags.setEnabled("auto_pilot", personalScope(person), true, "admin");
  assert.ok(((await me(alice)).permissions as string[]).includes("auto-pilot"));
  assert.deepEqual(await send(alice), [200, false]);
  assert.deepEqual(await send(alice, { method: "PUT", body: "{}" }), [400, "bad_request"]);
  assert.deepEqual(await send(alice, forBob), [403, "forbidden"]);
  assert.deepEqual(await send(alice, turnOn), [200, true]);
  assert.equal(await autoPilotMode(built, "alice@example.com"), "full");
  assert.equal(await autoPilotMode(built, "bob@example.com"), "reviewed");
  await built.featureFlags.setEnabled("auto_pilot", personalScope("alice@example.com"), false, "admin");
  assert.equal(await autoPilotMode(built, "alice@example.com"), "off");
});
