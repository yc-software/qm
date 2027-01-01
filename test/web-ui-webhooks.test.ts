import { seedMembers, testMember } from "./support/directory-fixtures.ts";
import "./support/auto-fake-sprites.ts";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createServer } from "../src/api/server.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";
import { sharedChatScope } from "../src/sessions/shared-chat.ts";
import { personalScope } from "../src/types.ts";
import { testTenant } from "./support/test-tenant.ts";

const SECRET = "core-signing-secret".repeat(3);
const PUBLIC = "https://core.public.example";

const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "webui-wh-")) }));
const core = createServer(built.app, {
  ...testCore(built),
  ...browserSessionDeps,
  replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
  signingSecret: SECRET,
  publicUrl: PUBLIC,
});
core.listen(0);
const coreBase = `http://localhost:${(core.address() as AddressInfo).port}`;

after(async () => {
  await new Promise<void>((r) => core.close(() => r()));
});

function asUser(user: string, init: RequestInit = {}): RequestInit {
  return {
    ...init,
    headers: {
      "content-type": "application/json",
      cookie: browserSessionCookie(user),
      origin: browserSessionDeps.portalUrl,
      ...init.headers,
    },
  };
}

const incoming = (id: string) => `${PUBLIC}/v1/webhooks/incoming/${id}`;

test("create scopes the webhook to the user; list, disable, and re-enable are owner-gated", async () => {
  const createRes = await fetch(
    `${coreBase}/api/webhooks`,
    asUser("alice", {
      method: "POST",
      body: JSON.stringify({ action: "triage issues", verification: { scheme: "github" } }),
    }),
  );
  assert.equal(createRes.status, 200);
  const created = (await createRes.json()) as {
    webhook: { id: string; owner: string; createdBy: string; ownerScopeId: string; verification: { secret?: string } };
    url: string;
  };
  assert.equal(created.webhook.owner, "alice");
  assert.equal(created.webhook.createdBy, "alice");
  assert.equal(created.webhook.ownerScopeId, personalScope("alice"));
  assert.equal(created.url, incoming(created.webhook.id));
  assert.match(created.webhook.verification.secret ?? "", /^[0-9a-f]{64}$/);

  const id = created.webhook.id;
  assert.ok(await built.app.isOrgAdmin("admin-alice"));
  const adminEdit = await fetch(
    `${coreBase}/api/webhooks/${id}/update`,
    asUser("admin-alice", {
      method: "POST",
      body: JSON.stringify({ action: "revised task", filters: [{ path: "kind", in: ["push"] }] }),
    }),
  );
  assert.equal(adminEdit.status, 403);
  const stored = await built.app.getWebhook(id);
  assert.deepEqual([stored?.owner, stored?.action, stored?.filters], ["alice", "triage issues", undefined]);

  const aliceList = (await (await fetch(`${coreBase}/api/webhooks`, asUser("alice"))).json()) as {
    webhooks: Array<{ id: string; url: string; enabled: boolean; verification: { secret?: string } }>;
  };
  assert.equal(aliceList.webhooks.length, 1);
  assert.equal(aliceList.webhooks[0]?.id, id);
  assert.equal(aliceList.webhooks[0]?.url, incoming(id));
  assert.equal(aliceList.webhooks[0]?.verification.secret, "***");

  const bobList = (await (await fetch(`${coreBase}/api/webhooks`, asUser("bob"))).json()) as { webhooks: unknown[] };
  assert.equal(bobList.webhooks.length, 0);
  const bobDisable = await fetch(`${coreBase}/api/webhooks/${id}/disable`, asUser("bob", { method: "POST" }));
  assert.equal(bobDisable.status, 404);

  const stillEnabled = (await (await fetch(`${coreBase}/api/webhooks`, asUser("alice"))).json()) as {
    webhooks: Array<{ enabled: boolean }>;
  };
  assert.equal(stillEnabled.webhooks[0]?.enabled, true);

  const aliceDisable = await fetch(`${coreBase}/api/webhooks/${id}/disable`, asUser("alice", { method: "POST" }));
  assert.equal(aliceDisable.status, 200);
  const afterDisable = (await (await fetch(`${coreBase}/api/webhooks`, asUser("alice"))).json()) as {
    webhooks: Array<{ enabled: boolean }>;
  };
  assert.equal(afterDisable.webhooks[0]?.enabled, false);
  const aliceEnable = await fetch(`${coreBase}/api/webhooks/${id}/enable`, asUser("alice", { method: "POST" }));
  assert.equal(aliceEnable.status, 200);
  const afterEnable = (await (await fetch(`${coreBase}/api/webhooks`, asUser("alice"))).json()) as {
    webhooks: Array<{ enabled: boolean }>;
  };
  assert.equal(afterEnable.webhooks[0]?.enabled, true);
});

test("removed shared-chat members cannot list or disable their former shared-chat webhook", async () => {
  await seedMembers(built.app, [
    testMember("chat-owner", "Chat Owner"),
    testMember("hook-owner", "Hook Owner"),
    testMember("chat-teammate", "Chat Teammate"),
  ]);
  const chat = (await built.app.spawnSession("chat-owner", { scopeId: personalScope("chat-owner") }))!.session;
  assert.equal(
    (
      await built.app.addSessionParticipants(
        testTenant,
        chat.id,
        "chat-owner",
        ["hook-owner", "chat-teammate"],
        ["hook-owner", "chat-teammate"],
      )
    ).status,
    "ok",
  );
  const webhook = await built.app.createWebhook({
    ownerScopeId: sharedChatScope(chat.threadRef),
    owner: "hook-owner",
    createdBy: "hook-owner",
    action: "shared-chat hook",
    verification: { scheme: "github", secret: "shared-chat-secret" },
  });

  const before = (await (await fetch(`${coreBase}/api/webhooks`, asUser("hook-owner"))).json()) as {
    webhooks: Array<{ id: string }>;
  };
  assert.ok(before.webhooks.some((candidate) => candidate.id === webhook.id));
  const teammateList = (await (await fetch(`${coreBase}/api/webhooks`, asUser("chat-teammate"))).json()) as {
    webhooks: Array<{ id: string }>;
  };
  assert.ok(teammateList.webhooks.some((candidate) => candidate.id === webhook.id));

  assert.equal(
    (await built.app.removeSessionParticipant(testTenant, chat.id, "chat-owner", "hook-owner")).status,
    "ok",
  );
  const after = (await (await fetch(`${coreBase}/api/webhooks`, asUser("hook-owner"))).json()) as {
    webhooks: Array<{ id: string }>;
  };
  assert.ok(!after.webhooks.some((candidate) => candidate.id === webhook.id));
  assert.equal(
    (await fetch(`${coreBase}/api/webhooks/${webhook.id}/disable`, asUser("hook-owner", { method: "POST" }))).status,
    404,
  );
  assert.equal((await built.app.listWebhooks()).find((candidate) => candidate.id === webhook.id)?.enabled, true);
  assert.equal(
    (await fetch(`${coreBase}/api/webhooks/${webhook.id}/disable`, asUser("chat-teammate", { method: "POST" }))).status,
    200,
  );
  assert.equal((await built.app.listWebhooks()).find((candidate) => candidate.id === webhook.id)?.enabled, false);
});

test("a provided secret is passed through verbatim (no auto-generation)", async () => {
  const createRes = await fetch(
    `${coreBase}/api/webhooks`,
    asUser("carol", {
      method: "POST",
      body: JSON.stringify({ action: "notify", verification: { scheme: "hmac-sha256", secret: "my-own-secret" } }),
    }),
  );
  assert.equal(createRes.status, 200);
  const created = (await createRes.json()) as { webhook: { verification: { secret?: string } } };
  assert.equal(created.webhook.verification.secret, "my-own-secret");
});

test("webhook routes require a signed-in principal (401 without a cookie)", async () => {
  assert.equal((await fetch(`${coreBase}/api/webhooks`)).status, 401);
  const create = await fetch(`${coreBase}/api/webhooks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "x", verification: { scheme: "hmac-sha256" } }),
  });
  assert.equal(create.status, 401);
});

test("create requires an action (400)", async () => {
  const res = await fetch(
    `${coreBase}/api/webhooks`,
    asUser("alice", { method: "POST", body: JSON.stringify({ verification: { scheme: "hmac-sha256" } }) }),
  );
  assert.equal(res.status, 400);
});

test("public web creation rejects unauthenticated verification and malformed filters or destinations", async () => {
  const none = await fetch(
    `${coreBase}/api/webhooks`,
    asUser("alice", { method: "POST", body: JSON.stringify({ action: "unsafe", verification: { scheme: "none" } }) }),
  );
  assert.equal(none.status, 400);
  const nonStringScheme = await fetch(
    `${coreBase}/api/webhooks`,
    asUser("alice", {
      method: "POST",
      body: JSON.stringify({ action: "x", verification: { scheme: null, secret: "my-github-secret" } }),
    }),
  );
  assert.equal(nonStringScheme.status, 400);
  assert.match(await nonStringScheme.text(), /verification requires a scheme/);
  const filters = await fetch(
    `${coreBase}/api/webhooks`,
    asUser("alice", {
      method: "POST",
      body: JSON.stringify({
        action: "weakened",
        verification: { scheme: "github" },
        filters: [{ path: "action", in: [] }],
      }),
    }),
  );
  assert.equal(filters.status, 400);
  const destination = await fetch(
    `${coreBase}/api/webhooks`,
    asUser("alice", {
      method: "POST",
      body: JSON.stringify({ action: "partial", verification: { scheme: "github" }, destination: { type: "slack" } }),
    }),
  );
  assert.equal(destination.status, 400);
});

test("webhook history is served for the signed-in viewer, not a query-string impersonation", async () => {
  const res = await fetch(
    `${coreBase}/api/webhooks`,
    asUser("history-owner", {
      method: "POST",
      body: JSON.stringify({ action: "history test", verification: { scheme: "github" } }),
    }),
  );
  const { webhook } = (await res.json()) as { webhook: { id: string } };
  const path = `${coreBase}/api/webhooks/${webhook.id}/events`;
  const owner = await fetch(path, asUser("history-owner"));
  assert.equal(owner.status, 200);
  assert.deepEqual(await owner.json(), { events: [] });
  assert.equal((await fetch(path, asUser("stranger"))).status, 404);
  assert.equal((await fetch(`${path}?viewer=history-owner`, asUser("stranger"))).status, 403);
});

test("create accepts every scheme core verifies, including Linear, and core rejects unknown schemes", async () => {
  const create = (scheme: string) =>
    fetch(
      `${coreBase}/api/webhooks`,
      asUser("linear-user", {
        method: "POST",
        body: JSON.stringify({ action: "triage Linear issues", verification: { scheme } }),
      }),
    );
  const linear = await create("linear");
  assert.equal(linear.status, 200);
  const created = (await linear.json()) as { webhook: { verification: { scheme: string } } };
  assert.equal(created.webhook.verification.scheme, "linear");
  assert.equal((await create("bitbucket")).status, 400);
});
