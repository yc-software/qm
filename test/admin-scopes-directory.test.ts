import "./support/auto-fake-sprites.ts";
import { testTenant } from "./support/test-tenant.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createInsecureTestServer } from "../src/api/server.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { personalScope } from "../src/types.ts";

function start() {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "admin-scopes-")) }));
  const server = createInsecureTestServer(built.app, testCore(built));
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  return { base, built, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const ALICE_ADMIN = { "x-admin-actor": "admin-alice@default-org" };
const json = async (r: Response): Promise<any> => r.json();

test("the scope directory starts independent resource reads together", async () => {
  const s = start();
  const gate = Promise.withResolvers<void>();
  const started = new Set<string>();
  const ready = Promise.withResolvers<void>();
  const hold =
    <T>(name: string, read: () => Promise<T>) =>
    async () => {
      started.add(name);
      ready.resolve();
      await gate.promise;
      return read();
    };
  const app = s.built.app;
  app.listCrons = hold("crons", app.listCrons.bind(app));
  app.listApps = hold("deployments", app.listApps.bind(app));
  app.listSkills = hold("skills", app.listSkills.bind(app));
  app.listEnvironments = hold("environments", app.listEnvironments.bind(app));
  const request = fetch(`${s.base}/v1/admin/scopes`, { headers: ALICE_ADMIN });
  try {
    await ready.promise;
    assert.deepEqual([...started].sort(), ["crons", "deployments", "environments", "skills"]);
  } finally {
    gate.resolve();
    await request;
    await s.close();
  }
});

test("the admin scope directory lists every known scope with labels and counts (powers the picker)", async () => {
  const s = start();
  try {
    const session = await s.built.sessions.getOrCreateByThread("T1", "channel", "channel:C9", "eng");
    await s.built.sessions.addParticipant(session.id, "U1");
    const writer = { sessionId: session.id };
    await s.built.sessions.append(writer, { kind: "UserMessage", text: "ship the board deck" });
    await s.built.app.createCron({
      ownerScopeId: "channel:GONE",
      owner: "U1",
      createdBy: "U1",
      schedule: { everyMs: 60_000 },
      action: "ping",
    });

    const r = await fetch(`${s.base}/v1/admin/scopes`, { headers: ALICE_ADMIN });
    assert.equal(r.status, 200);
    const first = await json(r);
    assert.equal(first.activityAsOf, undefined, "the first read does not wait for session counts");
    assert.equal(first.scopes.find((row: any) => row.scopeId === "channel:C9").sessions, undefined);
    let d = first;
    for (let i = 0; i < 50 && d.activityAsOf === undefined; i++) {
      await new Promise((r) => setTimeout(r, 10));
      d = await json(await fetch(`${s.base}/v1/admin/scopes`, { headers: ALICE_ADMIN }));
    }
    assert.equal(typeof d.activityAsOf, "number", "a later read serves the counts the background refresh computed");
    const byId = new Map(d.scopes.map((row: any) => [row.scopeId, row]));

    assert.ok(byId.has("org:default-org"), "the org scope is always listed");
    assert.ok(byId.has("channel:C9"), "session scopes are listed");
    assert.ok(byId.has(personalScope("U1")), "every participant gets a personal-scope row");
    assert.ok(byId.has(personalScope("admin-alice")), "grant holders are listed even if they never spoke");
    assert.ok(byId.has("channel:GONE"), "artifact owners are listed even with no session");

    const c9: any = byId.get("channel:C9");
    assert.equal(c9.label, "#eng", "channel rows carry the human channel name");
    assert.equal(c9.sessions, 1);
    assert.equal(c9.lastMessage, undefined, "the directory carries no message previews");
    const gone: any = byId.get("channel:GONE");
    assert.equal(gone.crons, 1, "rows carry artifact counts");
    assert.equal(gone.sessions, 0);
    assert.equal(d.scopes[0].scopeId, "channel:C9", "most-active scopes sort first");

    assert.equal(
      (await fetch(`${s.base}/v1/admin/scopes`, { headers: { "x-admin-actor": "nobody@default-org" } })).status,
      403,
      "org_admin-only",
    );
    assert.ok(
      (await s.built.auditLog.events(testTenant)).some((e) => e.action === "scopes.read"),
      "the directory read is audited",
    );
  } finally {
    await s.close();
  }
});

test("the picker view searches scopes, skips rooms that only hold automation runs, and labels requested scopes", async () => {
  const s = start();
  try {
    for (const [thread, scope, name] of [
      ["T1", "channel:C1", "eng"],
      ["T2", "channel:C2", "design"],
      ["T3", "group:G1", undefined],
      ["cron:c1:fire:abc", "group:cron:c1:fire:abc", undefined],
      ["webhook:w1:d1", "group:webhook:w1:d1", undefined],
    ] as const)
      await s.built.sessions.getOrCreateByThread(thread, "channel", scope, name);
    const read = async (query: string) =>
      json(await fetch(`${s.base}/v1/admin/scopes?${query}`, { headers: ALICE_ADMIN }));
    for (let i = 0; i < 50 && (await read("")).activityAsOf === undefined; i++)
      await new Promise((r) => setTimeout(r, 10));

    assert.deepEqual(await read("view=picker&scope=channel:C2&scope=channel:NONE"), {
      labels: { "channel:C2": "#design" },
    });
    const ids = (await read("view=picker&q=")).matches.map((row: { scopeId: string }) => row.scopeId);
    assert.deepEqual(ids.filter((id: string) => !id.startsWith("personal:")).sort(), [
      "channel:C1",
      "channel:C2",
      "group:G1",
    ]);
    assert.deepEqual(await read("view=picker&q=DES"), {
      labels: {},
      matches: [{ scopeId: "channel:C2", label: "#design" }],
      more: false,
    });
  } finally {
    await s.close();
  }
});

test("scopes without a session label fall back to the org directory (people's names, channel names)", async () => {
  const s = start();
  try {
    await s.built.app.upsertDirectory([{ principalId: "U1", displayName: "Uma Ada", type: "internal" }]);
    await s.built.app.upsertChannels([
      { channelId: "C7", name: "random" },
      { channelId: "C8", name: "quiet" },
    ]);
    const session = await s.built.sessions.getOrCreateByThread("T7", "channel", "channel:C7");
    await s.built.sessions.addParticipant(session.id, "U1");
    await s.built.app.createCron({
      ownerScopeId: "channel:C8",
      owner: "U1",
      createdBy: "U1",
      schedule: { everyMs: 60_000 },
      action: "ping",
    });

    const d = await json(await fetch(`${s.base}/v1/admin/scopes`, { headers: ALICE_ADMIN }));
    const byId = new Map(d.scopes.map((row: any) => [row.scopeId, row]));
    assert.equal(
      (byId.get("channel:C7") as any).label,
      "#random",
      "channel labels fall back to the directory channel name",
    );
    assert.equal(
      (byId.get(personalScope("U1")) as any).label,
      "Uma Ada",
      "personal scopes are labelled with the person's display name",
    );
    assert.equal(
      (byId.get("channel:C8") as any).label,
      "#quiet",
      "artifact-only owner scopes get the directory fallback too",
    );
  } finally {
    await s.close();
  }
});

test("the admin scope directory exposes named environments and attached scopes", async () => {
  const s = start();
  try {
    await s.built.app.upsertChannels([
      { channelId: "A", name: "source" },
      { channelId: "B", name: "attached" },
    ]);
    await s.built.app.createEnvironment({ scopeId: "channel:A", name: "A-permanent", actorId: "U1" });
    await s.built.app.attachScope({ scopeId: "channel:B", environmentId: "channel:A", actorId: "U1" });

    const directory = await json(await fetch(`${s.base}/v1/admin/scopes`, { headers: ALICE_ADMIN }));
    const byId = new Map(directory.scopes.map((row: any) => [row.scopeId, row]));
    assert.deepEqual(directory.environments, [
      { id: "channel:A", name: "A-permanent", ownerActorId: "U1", attachedScopes: ["channel:B"] },
    ]);
    assert.equal((byId.get("channel:A") as any).environmentName, "A-permanent");
    assert.deepEqual((byId.get("channel:B") as any).environmentAttachment, {
      environmentId: "channel:A",
      environmentName: "A-permanent",
    });

    const flagTargets = await json(
      await fetch(`${s.base}/v1/admin/scopes?view=flag-targets`, { headers: ALICE_ADMIN }),
    );
    assert.deepEqual(
      flagTargets.scopes
        .filter((row: { scopeId: string }) => row.scopeId.startsWith("channel:"))
        .sort((a: { scopeId: string }, b: { scopeId: string }) => a.scopeId.localeCompare(b.scopeId)),
      [
        { scopeId: "channel:A", label: "#source" },
        { scopeId: "channel:B", label: "#attached" },
      ],
    );
    const attached = await json(await fetch(`${s.base}/v1/admin/scopes/channel:B`, { headers: ALICE_ADMIN }));
    assert.deepEqual(attached.environmentAttachment, {
      environmentId: "channel:A",
      environmentName: "A-permanent",
    });
  } finally {
    await s.close();
  }
});
