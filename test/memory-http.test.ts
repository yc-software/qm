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
import { scopeId, personalScope } from "../src/types.ts";
import { testConfig } from "./support/test-config.ts";

function start() {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "memory-http-")) }));
  const server = createInsecureTestServer(built.app, testCore(built));
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  return { base, built, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const ALICE_ADMIN = { "x-admin-actor": "admin-alice@default-org" };
const json = async (r: Response): Promise<any> => r.json();

const send = (base: string, path: string, method: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

test("a user edits and forgets facts in their OWN personal notebook only", async () => {
  const s = start();
  try {
    const mine = scopeId("personal", "U1");
    await s.built.memory.capture(mine, ["Prefers terse replies", "Works in ET"], Date.parse("2026-05-31"));
    const [terse, tz] = (await json(await fetch(`${s.base}/v1/memory?principalId=U1`))).facts;
    assert.equal(terse.text, "Prefers terse replies");

    const edited = await send(s.base, "/v1/memory", "PATCH", {
      principalId: "U1",
      facts: [{ id: tz.id, text: "Works in PT" }],
    });
    assert.equal(edited.status, 200);
    assert.equal(await s.built.memory.read(mine), "- (2026-05-31) Prefers terse replies\n- (2026-05-31) Works in PT");
    assert.equal((await send(s.base, "/v1/memory", "DELETE", { principalId: "U1", ids: [terse.id] })).status, 200);
    assert.equal(await s.built.memory.read(mine), "- (2026-05-31) Works in PT");

    assert.equal(
      (await send(s.base, "/v1/memory", "PATCH", { principalId: "U2", facts: [{ id: tz.id, text: "hijack" }] })).status,
      404,
      "ids are per notebook, so another user's ids are missing in yours",
    );
    assert.equal((await send(s.base, "/v1/memory", "PATCH", { principalId: "U1", facts: [] })).status, 400);
    assert.equal((await fetch(`${s.base}/v1/memory`)).status, 400, "GET needs principalId");

    const actions = (await s.built.auditLog.events(testTenant))
      .filter((e) => e.principalId === "U1")
      .map((e) => e.action);
    assert.ok(actions.includes("memory.self.read") && actions.includes("memory.self.update"));
  } finally {
    await s.close();
  }
});

test("an admin edits any scope's facts by id; non-admins are refused without a write", async () => {
  const s = start();
  try {
    const scope = "channel:C9";
    const path = `/v1/admin/memory?scope=${encodeURIComponent(scope)}`;
    await s.built.memory.capture(scope, ["The standup is at 10am"], Date.parse("2026-05-31"));
    const [fact] = (await json(await fetch(`${s.base}${path}`, { headers: ALICE_ADMIN }))).facts;

    const nobody = { "x-admin-actor": "nobody@default-org" };
    assert.equal((await fetch(`${s.base}${path}`, { headers: nobody })).status, 403);
    assert.equal((await send(s.base, path, "PATCH", { facts: [{ id: fact.id, text: "evil" }] }, nobody)).status, 403);
    assert.equal((await fetch(`${s.base}/v1/admin/memory`, { headers: ALICE_ADMIN })).status, 400);

    const added = await send(s.base, path, "POST", { facts: ["Retro is on Fridays"] }, ALICE_ADMIN);
    assert.match((await json(added)).content, /Retro is on Fridays/);
    const edited = await send(
      s.base,
      path,
      "PATCH",
      { facts: [{ id: fact.id, text: "Standup moved to 9:30" }] },
      ALICE_ADMIN,
    );
    assert.match((await json(edited)).content, /^- \(2026-05-31\) Standup moved to 9:30\n/);
    assert.equal(
      (await json(await send(s.base, path, "DELETE", { ids: [fact.id] }, ALICE_ADMIN))).content,
      `- (${new Date().toISOString().slice(0, 10)}) Retro is on Fridays`,
    );

    const actions = (await s.built.auditLog.events(testTenant)).map((e) => e.action);
    assert.ok(actions.includes("memory.read") && actions.includes("memory.update"), "admin memory access is audited");
  } finally {
    await s.close();
  }
});

test("the admin memory directory lists every known scope, notebooks-first (powers the picker)", async () => {
  const s = start();
  try {
    const session = await s.built.sessions.getOrCreateByThread("T1", "channel", "channel:C9", "eng");
    await s.built.sessions.addParticipant(session.id, "U1");
    await s.built.memory.capture("channel:C9", ["The standup is at 10am"], Date.parse("2026-05-31"));

    const r = await fetch(`${s.base}/v1/admin/memory/scopes`, { headers: ALICE_ADMIN });
    assert.equal(r.status, 200);
    const d = await json(r);
    const byId = new Map(d.scopes.map((row: any) => [row.scopeId, row]));

    assert.ok(byId.has("org:default-org"), "the org scope is always listed");
    assert.ok(byId.has("channel:C9"), "session scopes are listed");
    assert.ok(byId.has(personalScope("U1")), "every participant gets a personal-scope row, even with no memory yet");
    assert.ok(byId.has(personalScope("admin-alice")), "grant holders are listed even if they never spoke");

    const c9: any = byId.get("channel:C9");
    assert.equal(c9.hasMemory, true);
    assert.equal(c9.label, "#eng", "channel rows carry the human channel name");
    assert.ok(c9.bytes > 0);
    const u1: any = byId.get(personalScope("U1"));
    assert.equal(u1.hasMemory, false);
    assert.equal(d.scopes[0].hasMemory, true, "scopes with notebooks sort first");

    assert.equal(
      (await fetch(`${s.base}/v1/admin/memory/scopes`, { headers: { "x-admin-actor": "nobody@default-org" } })).status,
      403,
      "org_admin-only",
    );
    assert.ok(
      (await s.built.auditLog.events(testTenant)).some((e) => e.action === "memory.scopes.read"),
      "the directory read is audited",
    );
  } finally {
    await s.close();
  }
});

test("a Bot's notebook is listed and opened only by people who hold a role on it, and changed only by its editors", async () => {
  const s = start();
  try {
    const made = await s.built.app.personas!.create("U_OWNER", {
      name: "Onboarder",
      access: [{ scopeId: personalScope("U_READER"), role: "read" }],
    });
    assert.equal(made.status, "ok");
    const bot = scopeId("persona", made.status === "ok" ? made.value.id : "");
    const topic = "Badges — where to get one || Front desk, floor 1.";
    await s.built.memory.capture(bot, [topic], Date.parse("2026-05-31"));
    const path = `/v1/memory?scope=${encodeURIComponent(bot)}`;
    const notebooks = async (who: string) =>
      (await json(await fetch(`${s.base}/v1/memory/notebooks?principalId=${who}`))).notebooks.map((n: any) => [
        n.bot?.name ?? n.scopeId,
        n.canEdit,
      ]);
    assert.deepEqual(await notebooks("U_OWNER"), [
      [personalScope("U_OWNER"), true],
      ["Onboarder", true],
    ]);
    assert.deepEqual(await notebooks("U_READER"), [
      [personalScope("U_READER"), true],
      ["Onboarder", false],
    ]);
    assert.deepEqual(await notebooks("U_STRANGER"), [[personalScope("U_STRANGER"), true]]);

    const [fact] = (await json(await fetch(`${s.base}${path}&principalId=U_READER`))).facts;
    assert.equal(fact.text, topic);
    assert.equal((await fetch(`${s.base}${path}&principalId=U_STRANGER`)).status, 404);
    const edit = (principalId: string) =>
      send(s.base, path, "PATCH", { principalId, facts: [{ id: fact.id, text: "Badges || Floor 2." }] });
    assert.equal((await edit("U_STRANGER")).status, 404);
    assert.equal((await edit("U_READER")).status, 403);
    assert.equal((await edit("U_OWNER")).status, 200);
    const added = await send(s.base, path, "POST", { principalId: "U_OWNER", facts: ["Parking || Security desk."] });
    assert.deepEqual(
      (await json(added)).facts.map((f: any) => f.text),
      ["Badges || Floor 2.", "Parking || Security desk."],
    );

    const directory = await json(await fetch(`${s.base}/v1/admin/memory/scopes`, { headers: ALICE_ADMIN }));
    const row = directory.scopes.find((scope: any) => scope.scopeId === bot);
    assert.equal(row?.label, "Onboarder", "a Bot's notebook is listed by the Bot's name without any session in it");
  } finally {
    await s.close();
  }
});

test("a Bot's memory pages are read by its members, changed only by its editors and admins, and refuse stale saves", async () => {
  const s = start();
  try {
    const made = await s.built.app.personas!.create("U_OWNER", {
      name: "Onboarder",
      access: [{ scopeId: personalScope("U_READER"), role: "read" }],
    });
    assert.equal(made.status, "ok");
    const bot = scopeId("persona", made.status === "ok" ? made.value.id : "");
    const q = `scope=${encodeURIComponent(bot)}`;
    const list = (who: string) => fetch(`${s.base}/v1/memory/pages?${q}&principalId=${who}`);
    assert.equal((await list("U_OWNER")).status, 404, "off until the flag is on");
    await s.built.featureFlags.setEnabled("bot_memory", bot, true, "U_OWNER");
    const page = {
      name: "Orientation",
      description: "When orientation runs",
      type: "project",
      body: "Monday, see [[badges]]",
    };
    assert.equal(
      (await send(s.base, `/v1/memory/pages?${q}`, "POST", { principalId: "U_READER", ...page })).status,
      403,
    );
    assert.equal(
      (await send(s.base, `/v1/memory/pages?${q}`, "POST", { principalId: "U_STRANGER", ...page })).status,
      404,
    );
    const created = (
      await json(await send(s.base, `/v1/memory/pages?${q}`, "POST", { principalId: "U_OWNER", ...page }))
    ).page;
    assert.equal(created.slug, "orientation");

    const listed = await json(await list("U_READER"));
    assert.equal(listed.index, "- [Orientation](orientation.md) — When orientation runs");
    assert.deepEqual([listed.writable, listed.pages[0].links, listed.pages[0].body], [false, ["badges"], undefined]);
    assert.equal((await list("U_STRANGER")).status, 404);

    const put = (ifVersion: number | null, body: string) =>
      send(s.base, `/v1/memory/pages/orientation?${q}`, "PUT", { principalId: "U_OWNER", ...page, body, ifVersion });
    assert.equal((await json(await put(1, "Tuesday"))).page.version, 2);
    const stale = await put(1, "Monday again");
    assert.deepEqual([stale.status, (await json(stale)).current.body], [409, "Tuesday"]);
    assert.equal((await json(await put(null, "x"))).error, "exists");

    const opened = await json(await fetch(`${s.base}/v1/memory/pages/orientation?${q}&principalId=U_READER`));
    assert.deepEqual(
      opened.revisions.map((r: any) => [r.version, r.op, r.source]),
      [
        [2, "edit", "web"],
        [1, "create", "web"],
      ],
    );
    const admin = await json(await fetch(`${s.base}/v1/admin/memory/pages/orientation?${q}`, { headers: ALICE_ADMIN }));
    assert.equal(admin.page.body, "Tuesday");

    const forget = await fetch(`${s.base}/v1/memory/pages/orientation?${q}&ifVersion=2`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ principalId: "U_OWNER" }),
    });
    assert.equal(forget.status, 204);
    assert.equal((await json(await put(2, "Tuesday, edited late"))).error, "forgotten");
    assert.deepEqual((await json(await list("U_OWNER"))).pages, []);
  } finally {
    await s.close();
  }
});
