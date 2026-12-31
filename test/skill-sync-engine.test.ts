import { test } from "node:test";
import assert from "node:assert/strict";
import { createSkillPackStore, type NewSkillPack } from "../src/skills/skill-pack-store.ts";
import { createSkillSyncEngine } from "../src/skills/skill-sync-engine.ts";
import { McpSkillLimitError } from "../src/mcp/mcp-client.ts";
import type { SkillPackFetcher } from "../src/skills/pack-fetcher.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { testMap } from "./support/test-database.ts";

const base: NewSkillPack = {
  kind: "git",
  url: "u",
  ref: "main",
  syncMode: "tracked",
  trustTier: "internal",
  targetScopeId: "org:acme",
  subset: "all",
  createdBy: "u",
};

function fakeFetcher(headBySource: Record<string, string>): SkillPackFetcher {
  return {
    fetch: () => {
      throw new Error("the engine must not full-clone directly");
    },
    resolveRef: async (s) => {
      const h = headBySource[s.id];
      if (h === undefined) throw new Error(`no head for ${s.id}`);
      return h;
    },
  };
}

test("tracked pack: fast-path skips reconcile when HEAD == last good commit", async () => {
  const packs = createSkillPackStore({ backing: testMap() });
  const s = await packs.create(base);
  await packs.recordImport(s.id, { at: 0, commit: "c1", status: "ok" });
  const calls: string[] = [];
  const engine = createSkillSyncEngine({
    ...singleProcessDeps(),
    packs,
    fetcher: fakeFetcher({ [s.id]: "c1" }),
    reconcile: async (id) => void calls.push(id),
  });
  await engine.tick();
  assert.deepEqual(calls, [], "an unchanged tracked pack is not reconciled (no full clone)");
});

test("tracked pack: reconciles when HEAD has advanced", async () => {
  const packs = createSkillPackStore({ backing: testMap() });
  const s = await packs.create(base);
  await packs.recordImport(s.id, { at: 0, commit: "c1", status: "ok" });
  const calls: string[] = [];
  const engine = createSkillSyncEngine({
    ...singleProcessDeps(),
    packs,
    fetcher: fakeFetcher({ [s.id]: "c2" }),
    reconcile: async (id) => void calls.push(id),
  });
  await engine.tick();
  assert.deepEqual(calls, [s.id], "an advanced tracked pack is reconciled");
});

test("pinned pack: sets updateAvailable when the line advanced past the pinned commit", async () => {
  const packs = createSkillPackStore({ backing: testMap() });
  const s = await packs.create({ ...base, syncMode: "pinned", ref: "c1" });
  await packs.recordImport(s.id, { at: 0, commit: "c1", status: "ok" });
  const calls: string[] = [];
  const engine = createSkillSyncEngine({
    ...singleProcessDeps(),
    packs,
    fetcher: fakeFetcher({ [s.id]: "c2" }),
    reconcile: async (id) => void calls.push(id),
  });
  await engine.tick();
  assert.equal((await packs.get(s.id))?.updateAvailable, true, "pinned + advanced ⇒ update available");
  assert.deepEqual(calls, [], "a pinned pack is never auto-reconciled");
});

test("pinned pack: clears a stale updateAvailable when HEAD == pinned commit", async () => {
  const packs = createSkillPackStore({ backing: testMap() });
  const s = await packs.create({ ...base, syncMode: "pinned", ref: "c1" });
  await packs.recordImport(s.id, { at: 0, commit: "c1", status: "ok" });
  await packs.updateStatus(s.id, { updateAvailable: true, available: 3 });
  const engine = createSkillSyncEngine({
    ...singleProcessDeps(),
    packs,
    fetcher: fakeFetcher({ [s.id]: "c1" }),
    reconcile: async () => {},
  });
  await engine.tick();
  assert.equal((await packs.get(s.id))?.updateAvailable, false, "no advance ⇒ flag cleared");
  assert.equal((await packs.get(s.id))?.available, 3);
});

test("one failing pack never aborts the tick", async () => {
  const packs = createSkillPackStore({ backing: testMap() });
  const pinned = await packs.create({ ...base, kind: "mcp", syncMode: "pinned" });
  await packs.recordImport(pinned.id, { at: 0, commit: "c1", status: "ok" });
  const offline = await packs.create({ ...base, kind: "mcp" });
  await packs.recordImport(offline.id, { at: 0, commit: "c1", status: "ok" });
  const bad = await packs.create({ ...base, kind: "mcp" });
  await packs.recordImport(bad.id, { at: 0, commit: "c1", status: "ok" });
  const good = await packs.create(base);
  await packs.recordImport(good.id, { at: 0, commit: "c1", status: "ok" });
  const calls: string[] = [];
  const engine = createSkillSyncEngine({
    ...singleProcessDeps(),
    packs,
    fetcher: {
      ...fakeFetcher({}),
      async resolveRef(pack) {
        if (pack.id === offline.id) throw new Error("offline");
        if (pack.id === good.id) return "c2";
        throw new McpSkillLimitError("over budget");
      },
    },
    reconcile: async (id) => void calls.push(id),
  });
  await engine.tick();
  assert.equal((await packs.get(offline.id))?.lastImport?.status, "ok");
  assert.equal((await packs.get(pinned.id))?.lastImport?.status, "ok");
  const failure = (await packs.get(bad.id))?.lastImport;
  assert.equal(failure?.status, "error");
  assert.deepEqual(calls, [good.id], "the healthy pack is still reconciled despite the failing one");
  await engine.tick();
  assert.deepEqual((await packs.get(bad.id))?.lastImport, failure);
});
