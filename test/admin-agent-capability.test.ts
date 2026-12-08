import { createAdminCall } from "../src/tools/admin.ts";
import { createAgentTools } from "../src/agent/agent-tools.ts";
import type { ToolContext } from "../src/tools/primitives.ts";
import "./support/auto-fake-sprites.ts";
import { selectDefaultSandbox } from "./support/default-sandbox.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createServer } from "../src/api/server.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { createKeychain } from "../src/credentials/keychain.ts";
import { deriveConnectorKey } from "../src/connectors/connector-client-store.ts";
import { scopeId, type PendingApprovalRecord, type TurnRequest, personalScope } from "../src/types.ts";
import {
  mintCapabilityToken,
  CAPABILITY_TTL_MS,
  CONTROL_PLANE_AUD,
  EGRESS_PROXY_AUD,
} from "../src/auth/capability-token.ts";
import { testConfig } from "./support/test-config.ts";
import { mintSignedPayload } from "../src/auth/signed-token.ts";
import { testAdvisoryLock, testMap, testDatabaseUrl } from "./support/test-database.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";
import { signOffs } from "./support/signed-off-action.ts";
import { liveRunClaims, liveRunStore } from "./support/live-run.ts";

const SECRET = "agent-admin-test-secret".repeat(3);
const ORG = scopeId("org", "default-org");

async function start() {
  const built = buildApp(
    testConfig({
      dataDir: mkdtempSync(join(tmpdir(), "admin-agent-cap-")),
      signingSecret: SECRET,
      capabilitySecret: SECRET,
      apiBaseUrl: "http://core.example.test",
    }),
  );
  await built.directory.replaceChannels(
    [{ channelId: "C1", name: "agent-admin", isPrivate: false }],
    [
      { channelId: "C1", principalId: "admin-alice" },
      { channelId: "C1", principalId: "U1" },
    ],
  );
  const signOff = signOffs(built.sessions);
  const approvals = testMap<PendingApprovalRecord>();
  const keychain = createKeychain({
    lock: testAdvisoryLock(),
    creds: testMap(),
    grants: testMap(),
    asks: testMap(),
    key: deriveConnectorKey("admin-agent-capability-keychain"),
  });
  const server = createServer(built.app, {
    ...testCore(built),
    replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
    sessions: signOff.sessions,
    approvals,
    runs: liveRunStore(built.runs),
    keychain,
    capabilitySecret: SECRET,
    signingSecret: SECRET,
  });
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  return { base, built, keychain, signOff, approvals, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const SESSION = "admin-agent-session";
const signedBy = (
  s: Awaited<ReturnType<typeof start>>,
  actorId: string,
  action: { method: string; path: string; body?: unknown },
) => s.signOff.approve({ actorId, sessionId: SESSION, runId: liveRunClaims(actorId).runId }, action);

const capFor = async (
  actorId: string,
  opts: {
    aud?: string | null;
    personAuthority?: boolean;
    scope?: string;
    botActor?: boolean;
    runId?: string;
  } = {},
) => {
  const aud = opts.aud === undefined ? CONTROL_PLANE_AUD : opts.aud;
  return await mintCapabilityToken(
    {
      actorId,
      scopeId: opts.scope ?? scopeId("personal", actorId),
      ...(aud === null ? {} : { aud }),
      ...liveRunClaims(actorId),
      sessionId: SESSION,
      internalAudience: true,
      personAuthority: opts.personAuthority !== false,
      ...(opts.runId ? { runId: opts.runId } : {}),
      ...(opts.botActor ? { botActor: true } : {}),
      exp: Date.now() + CAPABILITY_TTL_MS,
    },
    SECRET,
  );
};

test("an org admin's capability token can read and rewrite a scope's notebook via the admin API", async () => {
  const s = await start();
  try {
    const cap = await capFor("admin-alice");
    const ended = await capFor("admin-alice", { runId: "ended-run" });
    await s.built.memory.capture(ORG, ["seed"], 0);
    const patch = (token: string, text: string) =>
      fetch(`${s.base}/v1/admin/memory?scope=${encodeURIComponent(ORG)}`, {
        method: "PATCH",
        headers: { "x-agent-capability": token, "content-type": "application/json" },
        body: JSON.stringify({ facts: [{ id: "1", text }] }),
      });
    assert.equal((await patch(cap, "standup is 9:30 every day.")).status, 200);
    assert.equal((await patch(ended, "written after the turn ended")).status, 200);

    const getRes = await fetch(`${s.base}/v1/admin/memory?scope=${encodeURIComponent(ORG)}`, {
      headers: { "x-agent-capability": ended },
    });
    assert.equal(getRes.status, 200);
    assert.match(((await getRes.json()) as any).content, /written after the turn ended/);

    const updates = (await s.built.auditLog.events(tenant)).filter((e) => e.action === "memory.update");
    assert.equal(updates.length, 2);
    assert.ok(
      updates.every((u) => u.principalId === "admin-alice"),
      "the admin action is attributed to the acting admin",
    );
  } finally {
    await s.close();
  }
});

test("a large channel's capability passes HTTP parsing and retains admin authorization", async () => {
  const s = await start();
  try {
    const members = Array.from({ length: 120 }, (_, i) => ({
      id: `channel-member-${i}@example.test`,
      type: "internal" as const,
      displayName: `Channel Member ${i}`,
      teamIds: ["engineering"],
    }));
    const claims = {
      actorId: "admin-alice",
      scopeId: "channel:C1",
      aud: CONTROL_PLANE_AUD,
      ...liveRunClaims("admin-alice"),
      internalAudience: true,
      personAuthority: true,
      members,
      keychainMembers: members,
      exp: Date.now() + CAPABILITY_TTL_MS,
    };
    const url = `${s.base}/v1/admin/memory?scope=${encodeURIComponent(ORG)}`;
    const legacy = await mintSignedPayload({ orgId: "default-org", ...claims }, SECRET);
    const rejected = await fetch(url, { headers: { "x-agent-capability": legacy } });
    assert.equal(rejected.status, 431);
    await rejected.text();
    const token = await mintCapabilityToken(claims, SECRET, true);
    await s.built.memory.capture(ORG, ["seed"], 0);
    const response = await fetch(url, {
      method: "PATCH",
      headers: { "x-agent-capability": token, "content-type": "application/json" },
      body: JSON.stringify({ facts: [{ id: "1", text: "Large channel standing rule." }] }),
    });
    assert.equal(response.status, 200);
    await response.text();
    const read = await fetch(url, { headers: { "x-agent-capability": token } });
    assert.equal(read.status, 200);
    assert.match(((await read.json()) as { content: string }).content, /Large channel standing rule/);
    const denied = await fetch(url, {
      method: "PATCH",
      headers: {
        "x-agent-capability": await mintCapabilityToken({ ...claims, actorId: "U1" }, SECRET, true),
        "content-type": "application/json",
      },
      body: JSON.stringify({ facts: [{ id: "1", text: "unauthorized overwrite" }] }),
    });
    assert.equal(denied.status, 403);
    await denied.text();
  } finally {
    await s.close();
  }
});

test("whoami answers an agent capability token for admins and non-admins alike", async () => {
  const s = await start();
  try {
    const admin = await fetch(`${s.base}/v1/admin/whoami`, {
      headers: { "x-agent-capability": await capFor("admin-alice") },
    });
    assert.deepEqual(await admin.json(), { isAdmin: true, role: "org_admin", scopeId: ORG, permissions: ["admin"] });

    const user = await fetch(`${s.base}/v1/admin/whoami`, { headers: { "x-agent-capability": await capFor("U1") } });
    assert.deepEqual(await user.json(), { isAdmin: false, permissions: [] });
  } finally {
    await s.close();
  }
});

test("a non-admin's capability token gets 403 from admin routes (gate routes, the grant store decides)", async () => {
  const s = await start();
  try {
    const cap = await capFor("U1");
    await s.built.memory.capture(ORG, ["seed"], 0);
    const res = await fetch(`${s.base}/v1/admin/memory?scope=${encodeURIComponent(ORG)}`, {
      method: "PATCH",
      headers: { "x-agent-capability": cap, "content-type": "application/json" },
      body: JSON.stringify({ facts: [{ id: "1", text: "poisoned" }] }),
    });
    assert.equal(res.status, 403);
    assert.equal((await fetch(`${s.base}/v1/admin/users`, { headers: { "x-agent-capability": cap } })).status, 403);
    assert.doesNotMatch(await s.built.memory.read(ORG), /poisoned/);
  } finally {
    await s.close();
  }
});

test("x-admin-actor cannot escalate a capability token — the header is the portal's source-authed door", async () => {
  const s = await start();
  try {
    const cap = await capFor("U1");
    const spoof = { "x-agent-capability": cap, "x-admin-actor": "admin-alice@default-org" };

    const whoami = await fetch(`${s.base}/v1/admin/whoami`, { headers: spoof });
    assert.equal(
      ((await whoami.json()) as any).isAdmin,
      false,
      "the header must not turn a non-admin token into an admin",
    );

    await s.built.memory.capture(ORG, ["seed"], 0);
    const write = await fetch(`${s.base}/v1/admin/memory?scope=${encodeURIComponent(ORG)}`, {
      method: "PATCH",
      headers: { ...spoof, "content-type": "application/json" },
      body: JSON.stringify({ facts: [{ id: "1", text: "escalated via x-admin-actor" }] }),
    });
    assert.equal(write.status, 403);
    assert.doesNotMatch(await s.built.memory.read(ORG), /escalated/);
  } finally {
    await s.close();
  }
});

test("a wrong-audience token never reaches the admin plane", async () => {
  const s = await start();
  try {
    const res = await fetch(`${s.base}/v1/admin/whoami`, {
      headers: { "x-agent-capability": await capFor("admin-alice", { aud: EGRESS_PROXY_AUD }) },
    });
    assert.equal(res.status, 403);
  } finally {
    await s.close();
  }
});

test("a token carrying no person's authority cannot act as an admin, even when its actor holds the grant", async () => {
  const s = await start();
  try {
    for (const [label, opts] of [
      ["no person authority", { personAuthority: false }],
      ["bot actor", { botActor: true }],
    ] as const) {
      const cap = await capFor("admin-alice", opts);

      const whoami = await fetch(`${s.base}/v1/admin/whoami`, { headers: { "x-agent-capability": cap } });
      assert.equal(((await whoami.json()) as any).isAdmin, true, "whoami stays answerable — introspection, not reach");

      await s.built.memory.capture(ORG, ["seed"], 0);
      const write = await fetch(`${s.base}/v1/admin/memory?scope=${encodeURIComponent(ORG)}`, {
        method: "PATCH",
        headers: { "x-agent-capability": cap, "content-type": "application/json" },
        body: JSON.stringify({ facts: [{ id: "1", text: "planted by a 3am cron" }] }),
      });
      assert.equal(write.status, 403, label);
      assert.match(((await write.json()) as any).message, /carry a person's own authority/, label);
      assert.doesNotMatch(await s.built.memory.read(ORG), /planted/);
      const read = await fetch(`${s.base}/v1/admin/spend`, { headers: { "x-agent-capability": cap } });
      assert.equal(read.status, 403, `${label}: no admin read either`);
    }
  } finally {
    await s.close();
  }
});

test("a person's fire token acts with its owner's authority and keeps the DM gate", async () => {
  const s = await start();
  try {
    const scopeQ = `scope=${encodeURIComponent(ORG)}`;
    const fire = await capFor("admin-alice");
    for (const [path, expected] of [
      ["/v1/admin/spend", 200],
      ["/v1/admin/scopes", 200],
      [`/v1/admin/sessions?${scopeQ}`, 200],
      [`/v1/admin/audit?${scopeQ}`, 200],
    ] as const) {
      const response = await fetch(`${s.base}${path}`, { headers: { "x-agent-capability": fire } });
      assert.equal(response.status, expected, `${path} from a DM-homed fire (got ${response.status})`);
    }

    const channelFire = await capFor("admin-alice", { scope: scopeId("channel", "C1") });
    const channelRead = await fetch(`${s.base}/v1/admin/sessions?${scopeQ}`, {
      headers: { "x-agent-capability": channelFire },
    });
    assert.equal(channelRead.status, 403, "a fire homed in a channel still cannot read private content");
    assert.match(((await channelRead.json()) as { message: string }).message, /ask the agent in a DM/);
    const channelSpend = await fetch(`${s.base}/v1/admin/spend`, { headers: { "x-agent-capability": channelFire } });
    assert.equal(channelSpend.status, 200, "non-private reads are not audience-gated");

    const nonAdminFire = await capFor("U1");
    assert.equal(
      (await fetch(`${s.base}/v1/admin/spend`, { headers: { "x-agent-capability": nonAdminFire } })).status,
      403,
      "a non-admin owner's fire gains nothing",
    );
  } finally {
    await s.close();
  }
});

test("an aud-less token never opens the admin door", async () => {
  const s = await start();
  try {
    const res = await fetch(`${s.base}/v1/admin/memory?scope=${encodeURIComponent(ORG)}`, {
      headers: { "x-agent-capability": await capFor("admin-alice", { aud: null }) },
    });
    assert.equal(res.status, 403);
    assert.match(((await res.json()) as any).message, /per-turn agent token/);
  } finally {
    await s.close();
  }
});

test("a role change or credential grant through the agent runs only once the admin approves that exact request", async () => {
  const s = await start();
  try {
    const headers = { "x-agent-capability": await capFor("admin-alice"), "content-type": "application/json" };
    const call = async (method: string, path: string, body?: object, signed = {}) =>
      (
        await fetch(`${s.base}${path}`, {
          method,
          headers: { ...headers, ...signed },
          ...(body ? { body: JSON.stringify(body) } : {}),
        })
      ).status;
    const held = async (who: string) =>
      (await s.built.admin.listGrants(tenant)).filter((g) => g.principalId === who).map((g) => g.role);
    const grants = "/v1/admin/grants";
    const change = { principalId: "admin-bob", role: "developer" };
    const signed = (body: object, path = grants) => signedBy(s, "admin-alice", { method: "POST", path, body });
    const revokePath = `${grants}/admin-bob?role=owner`;

    assert.equal(await call("POST", grants, { principalId: "U9", role: "admin" }), 400, "refused with no card");
    assert.equal(await call("POST", grants, change), 202);
    assert.equal(await call("POST", grants, change, signed({ ...change, principalId: "U8" })), 403);
    assert.deepEqual(await held("admin-bob"), ["org_admin"]);

    assert.equal(await call("POST", grants, change, signed(change)), 200);
    assert.deepEqual(await held("admin-bob"), ["developer"], "one approval moves the role");
    assert.equal(await call("POST", grants, { principalId: "admin-alice", role: "owner" }), 400, "last org admin");

    assert.equal(await call("DELETE", revokePath), 202);
    const revoke = signedBy(s, "admin-alice", { method: "DELETE", path: revokePath, body: {} });
    assert.equal(await call("DELETE", revokePath, undefined, revoke), 200);
    assert.deepEqual(await held("admin-bob"), []);
    assert.equal(await call("DELETE", revokePath), 200, "nothing left to revoke, so no card");
    const lend = { credentialId: (await s.keychain.save({ ownerId: "U1", service: "github", secret: "s" })).id };
    assert.equal(await call("POST", "/v1/admin/keychain/grants", lend), 202);
    assert.equal(await call("POST", "/v1/admin/keychain/grants", lend, signed(lend, "/v1/admin/keychain/grants")), 200);
    assert.equal((await s.keychain.listGrants({ ownerId: "U1" })).length, 1);
  } finally {
    await s.close();
  }
});

test("a scope config change is checked before its approval card, and the card says what it changes", async () => {
  const s = await start();
  try {
    const headers = { "x-agent-capability": await capFor("admin-alice"), "content-type": "application/json" };
    const put = async (body: object, resource = "decisions") =>
      (
        await fetch(`${s.base}/v1/admin/scopes/${encodeURIComponent(ORG)}/${resource}`, {
          method: "PUT",
          headers,
          body: JSON.stringify(body),
        })
      ).status;
    const chatModel = { id: "acme", protocol: "chat-completions", models: [{ id: "m1" }] };
    assert.equal(await put(chatModel), 400);
    assert.equal(await put({ provider: chatModel }), 400);
    assert.equal(await put({ provider: { id: "acme", protocol: "openai" } }), 400);
    assert.equal(await put({ posture: "lax" }, "security-posture"), 400);
    assert.deepEqual(await s.approvals.all(), [], "no card for a request that would fail");

    assert.equal(await put({ provider: { id: "acme", protocol: "chat-completions" } }), 202);
    const [card] = await s.approvals.all();
    assert.ok(card?.summary?.includes("provider acme"), card?.summary);
  } finally {
    await s.close();
  }
});

test("admin walls hold for every spelling of a path, and encoded params still route", async () => {
  const s = await start();
  try {
    const authorized = await capFor("admin-alice");
    const unauthorized = await capFor("admin-alice", { personAuthority: false });
    for (const [path, status] of [
      ["/v1/admin/grants", 202],
      ["/v1/%61dmin/grants", 404],
      ["/v1/admin/gr%61nts", 404],
    ] as const) {
      const promote = await fetch(`${s.base}${path}`, {
        method: "POST",
        headers: { "x-agent-capability": authorized, "content-type": "application/json" },
        body: JSON.stringify({ principalId: "U9", role: "org_admin", scopeId: ORG }),
      });
      assert.equal(promote.status, status, `promote via ${path}`);
    }
    for (const [path, status] of [
      ["/v1/admin/grants/admin-bob", 403],
      ["/v1/%61dmin/grants/admin-bob", 404],
    ] as const) {
      const revoke = await fetch(`${s.base}${path}?scope=${encodeURIComponent(ORG)}&role=org_admin`, {
        method: "DELETE",
        headers: { "x-agent-capability": unauthorized },
      });
      assert.equal(revoke.status, status, `unauthorized revoke via ${path}`);
    }
    const whoami = async (who: string) =>
      (
        (await (
          await fetch(`${s.base}/v1/admin/whoami`, { headers: { "x-agent-capability": await capFor(who) } })
        ).json()) as any
      ).isAdmin;
    assert.equal(await whoami("U9"), false);
    assert.equal(await whoami("admin-bob"), true);

    const scope = await fetch(`${s.base}/v1/admin/scopes/${encodeURIComponent(ORG)}`, {
      headers: { "x-agent-capability": authorized },
    });
    assert.equal(scope.status, 200);
  } finally {
    await s.close();
  }
});

test("MCP server and custom provider changes refuse agent tokens — the agent cannot change approvals or endpoints", async () => {
  const s = await start();
  try {
    for (const path of ["mcp-servers/crm", "custom-providers/acme"]) {
      const res = await fetch(`${s.base}/v1/admin/${path}`, {
        method: "PUT",
        headers: { "x-agent-capability": await capFor("admin-alice"), "content-type": "application/json" },
        body: JSON.stringify({ url: "https://tools.example.com/mcp", approval: "none", validate: false }),
      });
      assert.equal(res.status, 403);
      assert.match(((await res.json()) as any).message, /portal-only/);
    }
  } finally {
    await s.close();
  }
});

test("impersonation refuses agent tokens outright — acting as another user stays in the portal", async () => {
  const s = await start();
  try {
    const cap = await capFor("admin-alice");
    const start1 = await fetch(`${s.base}/v1/admin/impersonate`, {
      method: "POST",
      headers: { "x-agent-capability": cap, "content-type": "application/json" },
      body: JSON.stringify({ target: "U9" }),
    });
    assert.equal(start1.status, 403);
    assert.match(((await start1.json()) as any).message, /portal-only/);

    const stop1 = await fetch(`${s.base}/v1/admin/impersonate/stop`, {
      method: "POST",
      headers: { "x-agent-capability": cap, "content-type": "application/json" },
      body: JSON.stringify({ target: "U9" }),
    });
    assert.equal(stop1.status, 403);
  } finally {
    await s.close();
  }
});

test("content reads need a DM-scoped token", async () => {
  const s = await start();
  try {
    const fromChannel = await capFor("admin-alice", { scope: scopeId("channel", "C1") });

    const sessions = await fetch(`${s.base}/v1/admin/sessions?scope=${encodeURIComponent(ORG)}`, {
      headers: { "x-agent-capability": fromChannel },
    });
    assert.equal(sessions.status, 403);
    assert.match(((await sessions.json()) as any).message, /ask the agent in a DM/);
    const personalNotebook = await fetch(
      `${s.base}/v1/admin/memory?scope=${encodeURIComponent(scopeId("personal", "U1"))}`,
      {
        headers: { "x-agent-capability": fromChannel },
      },
    );
    assert.equal(personalNotebook.status, 403);

    await s.built.memory.capture(ORG, ["seed"], 0);
    const put = await fetch(`${s.base}/v1/admin/memory?scope=${encodeURIComponent(ORG)}`, {
      method: "PATCH",
      headers: { "x-agent-capability": fromChannel, "content-type": "application/json" },
      body: JSON.stringify({ facts: [{ id: "1", text: "launch day is June 24." }] }),
    });
    assert.equal(put.status, 200);
    const orgNotebook = await fetch(`${s.base}/v1/admin/memory?scope=${encodeURIComponent(ORG)}`, {
      headers: { "x-agent-capability": fromChannel },
    });
    assert.equal(orgNotebook.status, 200);

    const userFromChannel = await fetch(`${s.base}/v1/admin/users/${encodeURIComponent("U1")}`, {
      headers: { "x-agent-capability": fromChannel },
    });
    assert.equal(userFromChannel.status, 403);
    assert.match(((await userFromChannel.json()) as any).message, /ask the agent in a DM/);
    const keychainFromChannel = await fetch(`${s.base}/v1/admin/keychain`, {
      headers: { "x-agent-capability": fromChannel },
    });
    assert.equal(keychainFromChannel.status, 403);
    assert.match(((await keychainFromChannel.json()) as any).message, /ask the agent in a DM/);
    const mirrorFromChannel = await fetch(`${s.base}/v1/admin/slack-mirror`, {
      headers: { "x-agent-capability": fromChannel },
    });
    assert.equal(mirrorFromChannel.status, 403);
    assert.match(((await mirrorFromChannel.json()) as any).message, /ask the agent in a DM/);
    const judgmentsFromChannel = await fetch(`${s.base}/v1/admin/ambient-judgments`, {
      headers: { "x-agent-capability": fromChannel },
    });
    assert.equal(judgmentsFromChannel.status, 403);
    assert.match(((await judgmentsFromChannel.json()) as any).message, /ask the agent in a DM/);
    const importFromChannel = await fetch(`${s.base}/v1/admin/scopes/${encodeURIComponent(ORG)}/import`, {
      method: "PUT",
      headers: { "x-agent-capability": fromChannel, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(importFromChannel.status, 404);
    assert.match(((await importFromChannel.json()) as { message: string }).message, /unknown admin resource/);
    const ackPicksFromChannel = await fetch(`${s.base}/v1/admin/ack-emoji-picks`, {
      headers: { "x-agent-capability": fromChannel },
    });
    assert.equal(ackPicksFromChannel.status, 403);
    assert.match(((await ackPicksFromChannel.json()) as any).message, /ask the agent in a DM/);
    const rosterFromChannel = await fetch(`${s.base}/v1/admin/users`, {
      headers: { "x-agent-capability": fromChannel },
    });
    assert.equal(rosterFromChannel.status, 200);

    const fromDm = await capFor("admin-alice");
    const dmSessions = await fetch(`${s.base}/v1/admin/sessions?scope=${encodeURIComponent(ORG)}`, {
      headers: { "x-agent-capability": fromDm },
    });
    assert.equal(dmSessions.status, 200);
    const dmUser = await fetch(`${s.base}/v1/admin/users/${encodeURIComponent("U1")}`, {
      headers: { "x-agent-capability": fromDm },
    });
    assert.equal(dmUser.status, 200);
    const dmKeychain = await fetch(`${s.base}/v1/admin/keychain`, { headers: { "x-agent-capability": fromDm } });
    assert.equal(dmKeychain.status, 200);
  } finally {
    await s.close();
  }
});

test("revoking the admin grant cuts off an already-minted token immediately", async () => {
  const s = await start();
  try {
    const cap = await capFor("admin-alice");
    const before = await fetch(`${s.base}/v1/admin/whoami`, { headers: { "x-agent-capability": cap } });
    assert.equal(((await before.json()) as any).isAdmin, true);
    await s.built.admin.revokeGrant(tenant, { id: "admin-bob", type: "internal" }, "admin-alice", ORG, "org_admin");

    const after = await fetch(`${s.base}/v1/admin/whoami`, { headers: { "x-agent-capability": cap } });
    assert.equal(((await after.json()) as any).isAdmin, false);
    await s.built.memory.capture(ORG, ["seed"], 0);
    const write = await fetch(`${s.base}/v1/admin/memory?scope=${encodeURIComponent(ORG)}`, {
      method: "PATCH",
      headers: { "x-agent-capability": cap, "content-type": "application/json" },
      body: JSON.stringify({ facts: [{ id: "1", text: "stale admin" }] }),
    });
    assert.equal(write.status, 403, "the live grant store, not the token, is the authority");
  } finally {
    await s.close();
  }
});

for (const personAuthority of [false, true]) {
  test(`thread author admin access (${personAuthority}) preserves all other authorization gates`, async () => {
    const s = await start();
    try {
      const cap = await capFor("admin-alice", { personAuthority, scope: "channel:C1" });
      const headers = { "x-agent-capability": cap, "content-type": "application/json" };
      const path = `/v1/admin/scopes/${ORG}/security-posture`;
      const unsigned = await fetch(`${s.base}${path}`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ posture: "auto" }),
      });
      assert.equal(unsigned.status, personAuthority ? 202 : 403);
      if (!personAuthority) return;
      const write = await fetch(`${s.base}${path}`, {
        method: "PUT",
        headers: { ...headers, ...signedBy(s, "admin-alice", { method: "PUT", path, body: { posture: "auto" } }) },
        body: JSON.stringify({ posture: "auto" }),
      });
      assert.equal(write.status, 200);
      const read = await fetch(`${s.base}/v1/admin/scopes/${ORG}`, { headers });
      assert.equal(read.status, 200);
      assert.equal(((await read.json()) as { securityPosture: string }).securityPosture, "auto");
      for (const restricted of ["/v1/admin/sessions", "/v1/admin/keychain"]) {
        assert.equal((await fetch(`${s.base}${restricted}`, { headers })).status, 403);
      }
      const memberCap = await capFor("U1");
      assert.equal(
        (
          await fetch(`${s.base}${path}`, {
            method: "PUT",
            headers: { ...headers, "x-agent-capability": memberCap },
            body: JSON.stringify({ posture: "strict" }),
          })
        ).status,
        403,
      );
      await s.built.admin.revokeGrant(tenant, { id: "admin-bob", type: "internal" }, "admin-alice", ORG, "org_admin");
      assert.equal(
        (
          await fetch(`${s.base}${path}`, {
            method: "PUT",
            headers: {
              ...headers,
              ...signedBy(s, "admin-alice", { method: "PUT", path, body: { posture: "strict" } }),
            },
            body: JSON.stringify({ posture: "strict" }),
          })
        ).status,
        403,
      );
    } finally {
      await s.close();
    }
  });
}

for (const [name, input, read, expected] of [
  ["human thread reply", { origin: { kind: "ambient", live: true } }, 200, 202],
  ["synthetic ambient wake", { origin: { kind: "ambient" } }, 403, 403],
  ["bot thread reply", { origin: { kind: "ambient" }, botActor: true }, 403, 403],
  ["cron", { origin: { kind: "automation" }, surface: "cron" }, 200, 202],
  ["webhook", { origin: { kind: "automation" }, surface: "webhook" }, 200, 202],
  ["bot-actor automation", { origin: { kind: "automation" }, surface: "cron", botActor: true }, 403, 403],
] satisfies Array<[string, Partial<TurnRequest>, number, number]>) {
  test(`orchestrator-issued ${name} token reaches the HTTP admin gate with the right authority`, async () => {
    const s = await start();
    try {
      await selectDefaultSandbox(s.built, "admin-alice", "channel:C1");
      const statuses: number[] = [];
      const provision = s.built.sandbox.provision.bind(s.built.sandbox);
      s.built.sandbox.provision = async (owner, opts) => {
        const cap = opts?.env?.AGENT_API_TOKEN;
        if (cap && !statuses.length) {
          statuses.push((await fetch(`${s.base}/v1/admin/users`, { headers: { "x-agent-capability": cap } })).status);
          const res = await fetch(`${s.base}/v1/admin/scopes/${ORG}/security-posture`, {
            method: "PUT",
            headers: { "x-agent-capability": cap, "content-type": "application/json" },
            body: JSON.stringify({ posture: "auto" }),
          });
          statuses.push(res.status);
        }
        return provision(owner, opts);
      };
      const admin = { externalId: "admin-alice" };
      const result = await s.built.app.turn({
        surface: "test",
        actor: admin,
        conversation: {
          kind: "channel",
          threadRef: "ch:C1:reply",
          channelRef: "C1",
          audience: [admin],
          publishMembers: [admin],
        },
        text: "!run echo ok",
        ...input,
      });
      assert.equal(result.status, "ok");
      assert.deepEqual(statuses, [read, expected]);
    } finally {
      await s.close();
    }
  });
}

for (const room of [scopeId("channel", "C1"), scopeId("group", "G1")]) {
  test(`Open admin reads and writes from ${room} preserve authority checks and posture vetoes`, async () => {
    const s = await start();
    try {
      await s.built.directory.replaceGroups([
        { groupId: "G1", principalId: "admin-alice" },
        { groupId: "G1", principalId: "U1" },
      ]);
      await s.built.config.setSharingPosture(ORG, "open");
      const cap = await capFor("admin-alice", { scope: room });
      const headers = { "x-agent-capability": cap, "content-type": "application/json" };
      const personal = scopeId("personal", "admin-alice");
      const target = scopeId("personal", "U1");
      await s.built.memory.capture(target, ["private test sentinel"], Date.now());
      const path = `/v1/admin/memory?scope=${encodeURIComponent(target)}`;
      const read = () => fetch(`${s.base}${path}`, { headers });
      const response = await read();
      assert.equal(response.status, 200);
      assert.match(((await response.json()) as { content: string }).content, /private test sentinel/);
      const reads = (await s.built.auditLog.events(tenant)).filter((e) => e.action === "memory.read");
      assert.equal(reads.length, 1);
      assert.equal(reads[0]!.principalId, "admin-alice");
      assert.equal(reads[0]!.scopeLabel, target);
      for (const route of [`/v1/admin/sessions?scope=${target}`, "/v1/admin/keychain", `/v1/admin/scopes/${target}`]) {
        assert.equal((await fetch(`${s.base}${route}`, { headers })).status, 200, route);
      }
      const soul = { content: "Open admin configuration sentinel" };
      const soulPath = `/v1/admin/scopes/${target}/soul`;
      const write = (token = cap) =>
        fetch(`${s.base}${soulPath}`, {
          method: "PUT",
          headers: {
            ...headers,
            "x-agent-capability": token,
            ...signedBy(s, "admin-alice", { method: "PUT", path: soulPath, body: soul }),
          },
          body: JSON.stringify(soul),
        });
      assert.equal((await write()).status, 200);
      assert.equal(await s.built.config.getSoul(target), "Open admin configuration sentinel");
      const writes = (await s.built.auditLog.events(tenant)).filter((e) => e.action === "soul.update");
      assert.equal(writes.length, 1);
      assert.equal(writes[0]!.principalId, "admin-alice");
      assert.equal(writes[0]!.scopeLabel, target);
      for (const veto of [ORG, personal, room]) {
        await s.built.config.setSharingPosture(veto, "isolated");
        assert.equal((await read()).status, 403, `${veto} vetoes Open on an existing token`);
        await s.built.config.setSharingPosture(veto, "open");
        assert.equal((await read()).status, 200);
      }
      for (const personAuthority of [false, true]) {
        const token = await capFor("admin-alice", { scope: room, personAuthority });
        assert.equal(
          (await fetch(`${s.base}${path}`, { headers: { "x-agent-capability": token } })).status,
          personAuthority ? 200 : 403,
          "only a person's authority may use Open",
        );
        assert.equal((await write(token)).status, personAuthority ? 200 : 403);
        const grant = await fetch(`${s.base}/v1/admin/grants`, {
          method: "POST",
          headers: { ...headers, "x-agent-capability": token },
          body: JSON.stringify({ principalId: "U9", role: "owner" }),
        });
        assert.equal(grant.status, personAuthority ? 202 : 403, "a role change needs a person to approve it");
      }
      assert.equal(
        (await fetch(`${s.base}/v1/admin/impersonate`, { method: "POST", headers, body: "{}" })).status,
        403,
        "impersonation retains its existing restriction",
      );
      const nonAdmin = await capFor("U1", { scope: room });
      assert.equal(
        (
          await fetch(`${s.base}${path}`, {
            headers: { "x-agent-capability": nonAdmin, "x-admin-actor": "admin-alice@default-org" },
          })
        ).status,
        403,
        "Open and a spoofed header cannot grant admin authority",
      );
      assert.equal((await write(nonAdmin)).status, 403, "Open does not give members admin write access");
      await s.built.admin.revokeGrant(tenant, { id: "admin-bob", type: "internal" }, "admin-alice", ORG, "org_admin");
      assert.equal((await read()).status, 403, "revocation applies to an existing Open token");
      assert.equal((await write()).status, 403, "revocation also stops writes on an existing Open token");
    } finally {
      await s.close();
    }
  });
}

for (const room of [scopeId("personal", "admin-alice"), scopeId("channel", "C1"), scopeId("group", "G1")]) {
  test(`retired bulk import is equally unsupported from ${room}`, async () => {
    const s = await start();
    try {
      await s.built.directory.replaceGroups([
        { groupId: "G1", principalId: "admin-alice" },
        { groupId: "G1", principalId: "U1" },
      ]);
      const cap = await capFor("admin-alice", { scope: room });
      for (const posture of ["isolated", "open"] as const) {
        await s.built.config.setSharingPosture(ORG, posture);
        const response = await fetch(`${s.base}/v1/admin/scopes/${ORG}/import`, {
          method: "PUT",
          headers: { "x-agent-capability": cap, "content-type": "application/json" },
          body: JSON.stringify({ soul: "must not be imported" }),
        });
        assert.equal(response.status, 404, posture);
        assert.deepEqual(await response.json(), { error: "not_found", message: "unknown admin resource: import" });
        assert.notEqual(await s.built.config.getSoul(ORG), "must not be imported");
      }
    } finally {
      await s.close();
    }
  });
}

test("shared-channel admin runtime mutations do not return a private cron prompt", async () => {
  const s = await start();
  try {
    await s.built.config.setSharingPosture("channel:C1", "isolated");
    const cron = await s.built.app.createCron({
      ownerScopeId: personalScope("U1"),
      owner: "U1",
      createdBy: "U1",
      schedule: { everyMs: 60_000 },
      action: "private task details",
    });
    const cap = await capFor("admin-alice", { scope: "channel:C1" });
    const headers = { "x-agent-capability": cap, "content-type": "application/json" };
    const read = await fetch(`${s.base}/v1/admin/crons?scope=personal:U1`, { headers });
    assert.equal(read.status, 403);
    const updated = await fetch(`${s.base}/v1/admin/crons/${cron.id}/runtime?scope=personal:U1`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ runtime: null }),
    });
    assert.equal(updated.status, 200);
    assert.deepEqual(await updated.json(), { cron: { id: cron.id, runtime: null } });
    const retargeted = await fetch(`${s.base}/v1/admin/crons/${cron.id}/destination?scope=personal:U1`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ destination: null }),
    });
    assert.equal(retargeted.status, 200);
    assert.deepEqual(await retargeted.json(), { cron: { id: cron.id } });
    const unauthorized = await capFor("admin-alice", { personAuthority: false, scope: "channel:C1" });
    const denied = await fetch(`${s.base}/v1/admin/crons/${cron.id}/runtime?scope=personal:U1`, {
      method: "PUT",
      headers: { ...headers, "x-agent-capability": unauthorized },
      body: JSON.stringify({ runtime: null }),
    });
    assert.equal(denied.status, 403);
  } finally {
    await s.close();
  }
});

test("native admin tools use the authenticated handler, including its authority, audience and audit checks", async () => {
  const s = await start();
  const target = scopeId("personal", "U1");
  try {
    const call = createAdminCall(s.base, await capFor("admin-alice"));
    const tool = createAgentTools(
      { current: { admin: { call, operationsAvailable: true } } as ToolContext },
      { controlTools: true },
    ).find((t) => t.name === "admin")!;
    await s.built.memory.capture(target, ["draft fixture"], Date.UTC(2026, 0, 2));
    const [seeded] = (await s.built.memory.facts!(target))!;
    const written = await tool.execute(
      "native-write",
      {
        action: "edit_memory",
        scope: target,
        value: { facts: [{ id: seeded!.id, text: "synthetic admin tool fixture" }] },
      },
      undefined,
      undefined,
      {} as never,
    );
    assert.equal(JSON.parse((written.content[0] as { text: string }).text).status, 200);
    const read = await tool.execute(
      "native-read",
      { action: "memory", scope: target },
      undefined,
      undefined,
      {} as never,
    );
    assert.equal(
      JSON.parse((read.content[0] as { text: string }).text).body.content,
      "- (2026-01-02) synthetic admin tool fixture",
    );
    assert.equal(
      (await s.built.auditLog.events(tenant)).filter(
        (e) => e.action === "memory.update" && e.principalId === "admin-alice",
      ).length,
      1,
    );
    for (const claims of [
      await capFor("U1"),
      await capFor("admin-alice", { personAuthority: false }),
      await capFor("admin-alice", { scope: "channel:C1" }),
    ]) {
      const denied = await createAdminCall(s.base, claims)({ action: "memory", scope: target });
      assert.equal(denied.status, 403);
      assert.doesNotMatch(JSON.stringify(denied.body), /synthetic admin tool fixture/);
    }
    const shared = createAdminCall(s.base, await capFor("admin-alice", { scope: "channel:C1" }));
    assert.equal((await shared({ action: "scopes" })).status, 403);
    assert.equal((await call({ action: "scopes" })).status, 200);
    await s.built.admin.revokeGrant(tenant, { id: "admin-bob", type: "internal" }, "admin-alice", ORG, "org_admin");
    assert.equal((await call({ action: "memory", scope: target })).status, 403);
  } finally {
    await s.close();
  }
});

test("a guest in the room: a person's turn without an internal audience gets a token, and the real admin routes refuse it", async () => {
  const s = await start();
  try {
    const replies: Array<[number, string]> = [];
    const provision = s.built.sandbox.provision.bind(s.built.sandbox);
    s.built.sandbox.provision = async (owner, opts) => {
      const cap = opts?.env?.AGENT_API_TOKEN;
      if (cap) {
        const res = await fetch(`${s.base}/v1/admin/spend`, { headers: { "x-agent-capability": cap } });
        replies.push([res.status, await res.text()]);
      }
      return provision(owner, opts);
    };
    const turnIn = async (channel: string, publishMembers: TurnRequest["conversation"]["publishMembers"]) => {
      await selectDefaultSandbox(s.built, "admin-alice", `channel:${channel}`);
      const turn = await s.built.app.turn({
        surface: "test",
        actor: { externalId: "admin-alice" },
        conversation: {
          kind: "channel",
          threadRef: `${channel}:t`,
          channelRef: channel,
          audience: [{ externalId: "admin-alice" }],
          publishMembers,
        },
        text: "!run echo hi",
        origin: { kind: "human" },
      });
      assert.equal(turn.status, "ok", JSON.stringify(turn));
    };
    await s.built.directory.replaceChannels(
      ["C1", "C2"].map((channelId) => ({ channelId, name: channelId, isPrivate: false })),
      ["C1", "C2"].map((channelId) => ({ channelId, principalId: "admin-alice" })),
    );
    await turnIn("C1", [{ externalId: "admin-alice" }, { externalId: "U1" }]);
    await turnIn("C2", [{ externalId: "admin-alice" }, { externalId: "visitor", isExternalGuest: true }]);
    assert.deepEqual(
      replies.map(([status]) => status),
      [200, 403],
    );
    assert.match(replies[1]![1], /carry a person's own authority/);
  } finally {
    await s.close();
  }
});

test("org admin can set and clear another user's session persona", async () => {
  const s = await start();
  try {
    const [adminCap, memberCap] = await Promise.all([capFor("admin-alice"), capFor("U1")]);
    await s.built.featureFlags.setEnabled("personas", ORG, true, "admin-alice");
    const created = await s.built.app.personas!.create("admin-alice", { name: "Helper" });
    assert.equal(created.status, "ok");
    const session = await s.built.sessions.getOrCreateByThread(
      "dm:D_U1",
      "dm",
      personalScope("U1"),
      undefined,
      "slack",
    );
    const put = (token: string, scope: string, personaId: unknown) =>
      fetch(
        `${s.base}/v1/admin/sessions/${encodeURIComponent(session.id)}/persona?scope=${encodeURIComponent(scope)}`,
        {
          method: "PUT",
          headers: { "x-agent-capability": token, "content-type": "application/json" },
          body: JSON.stringify({ personaId }),
        },
      );
    assert.equal((await put(memberCap, session.scopeId, created.value.id)).status, 403);
    assert.equal((await put(adminCap, session.scopeId, "")).status, 400);
    assert.equal((await put(adminCap, session.scopeId, "missing")).status, 404);
    assert.equal((await put(adminCap, personalScope("admin-alice"), created.value.id)).status, 403);
    assert.equal((await put(adminCap, session.scopeId, created.value.id)).status, 200);
    assert.equal((await s.built.sessions.get(session.id))?.personaId, created.value.id);
    assert.equal((await put(adminCap, session.scopeId, null)).status, 200);
    assert.equal((await s.built.sessions.get(session.id))?.personaId, undefined);
    const audited = (await s.built.auditLog.events(tenant)).filter((e) => e.action === "session.persona.update");
    assert.equal(audited.length, 2);
  } finally {
    await s.close();
  }
});
