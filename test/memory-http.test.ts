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

test("resource search finds facts in the person's own notebook only", async () => {
  const s = start();
  try {
    await s.built.memory.capture(scopeId("personal", "U1"), ["Prefers oolong tea", "Works in ET"], Date.now());
    await s.built.memory.capture(scopeId("personal", "U2"), ["Also likes oolong"], Date.now());
    const found = async (who: string) =>
      (await json(await fetch(`${s.base}/v1/resources/search?principalId=${who}&q=oolong`))).hits
        .filter((hit: { kind: string }) => hit.kind === "memory")
        .map((hit: { title: string }) => hit.title);
    assert.deepEqual(await found("U1"), ["Prefers oolong tea"]);
    assert.deepEqual(await found("U3"), []);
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

test("a Bot's memory pages are read by its members and changed by its editors only through prompt edits", async () => {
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
    const edit = (who: string, text: unknown) =>
      send(s.base, `/v1/memory/edits?${q}`, "POST", { principalId: who, text });
    assert.equal((await list("U_OWNER")).status, 404, "off until the flag is on");
    await s.built.featureFlags.setEnabled("bot_memory", bot, true, "U_OWNER");
    const pages = s.built.memoryPages.forTenant(testTenant);
    const by = { actorId: "U_OWNER", source: "tool" as const };
    await pages.create(bot, { name: "Orientation", description: "When it runs", type: "project", body: "Monday" }, by);
    await pages.write(
      bot,
      "orientation",
      { name: "Orientation", description: "When it runs", type: "project", body: "Tuesday" },
      by,
    );

    const listed = await json(await list("U_READER"));
    assert.deepEqual(
      [listed.pages[0].slug, listed.pages[0].description, listed.omitted],
      ["orientation", "When it runs", 0],
    );
    assert.deepEqual([listed.writable, listed.pages[0].body, listed.edits], [false, undefined, []]);
    assert.equal((await json(await list("U_OWNER"))).writable, true);
    assert.equal((await list("U_STRANGER")).status, 404);
    const opened = await json(await fetch(`${s.base}/v1/memory/pages/orientation?${q}&principalId=U_READER&version=1`));
    assert.deepEqual(
      [opened.page.body, opened.revisions.map((r: any) => [r.version, r.op, r.source])],
      [
        "Monday",
        [
          [2, "edit", "tool"],
          [1, "create", "tool"],
        ],
      ],
    );

    assert.equal((await edit("U_READER", "Forget orientation")).status, 403);
    assert.equal((await json(await edit("U_OWNER", "   "))).error, "bad_request");
    const failed = await edit("U_OWNER", "Forget orientation");
    assert.deepEqual([failed.status, (await json(failed)).error], [502, "edit_failed"]);
    const { edit: stored } = await pages.commitEdit(bot, {
      text: "Orientation is always on Tuesday",
      authorId: "U_OWNER",
      pages: await pages.list(bot),
      edits: [],
      changes: [],
      forget: false,
    });
    assert.deepEqual((await json(await list("U_READER"))).edits, []);
    assert.deepEqual(
      (await json(await list("U_OWNER"))).edits.map((e: any) => e.text),
      ["Orientation is always on Tuesday"],
    );
    const remove = (who: string) =>
      fetch(`${s.base}/v1/memory/edits/${stored.id}?${q}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ principalId: who }),
      });
    assert.equal((await remove("U_READER")).status, 403);
    assert.equal((await remove("U_OWNER")).status, 204);
    assert.deepEqual(await pages.edits(bot), []);
  } finally {
    await s.close();
  }
});
