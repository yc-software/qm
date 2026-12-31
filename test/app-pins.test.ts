import assert from "node:assert/strict";
import { test } from "node:test";
import { AppPinError, createAppPins, type AppPinAccess, type AppPinsDoc } from "../src/deploy/app-pins.ts";
import type { DurableMap } from "../src/persistence/durable-map.ts";
import type { AdvisoryLock } from "../src/persistence/advisory-lock.ts";
import type { PublishedApp } from "../src/deploy/deploy-store.ts";

const ORIGIN = "https://qm.example.com";

function fixture(defaultSeeds: string[] = []) {
  const docs = new Map<string, AppPinsDoc>();
  const store = {
    get: async (id: string) => structuredClone(docs.get(id) ?? null),
    put: async (id: string, value: AppPinsDoc) => void docs.set(id, structuredClone(value)),
  } as unknown as DurableMap<AppPinsDoc>;
  let tail = Promise.resolve();
  const lock = {
    withLock: <T>(_key: string, fn: () => Promise<T>) => {
      const run = tail.then(fn);
      tail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  } as unknown as AdvisoryLock;
  const apps = new Map<string, PublishedApp>();
  const readers = new Map<string, Set<string>>();
  const add = (id: string, owner: string, extra: Partial<PublishedApp> = {}) => {
    apps.set(id, { id, createdBy: owner, displayName: id.toUpperCase(), status: "running", ...extra } as PublishedApp);
    readers.set(id, new Set([owner]));
  };
  const access = (person: string): AppPinAccess => ({
    app: async (id) => apps.get(id) ?? null,
    permission: async (app) => {
      if (app.createdBy === person) return "write";
      return readers.get(app.id)?.has(person) ? "read" : null;
    },
    canManage: async (app) => app.createdBy === person,
    seeded: async (seed) => [...apps.values()].find((a) => a.seed === seed && a.createdBy === person) ?? null,
    allowEmbedding: async (app, embedAncestors) => void Object.assign(app, { embedAncestors }),
  });
  const withSeeds = (seeds: string[]) => createAppPins({ store, lock, origins: [ORIGIN], defaultSeeds: seeds });
  return { docs, pins: withSeeds(defaultSeeds), withSeeds, apps, readers, add, access };
}

test("Calendar is pinned once by default, resolves to the seeded app, and unpinning sticks", async () => {
  const { pins, docs, add, access } = fixture(["calendar"]);
  const ada = access("ada@example.com");
  for (const persist of [false, true]) {
    assert.equal(docs.size, 0);
    assert.deepEqual(
      (await pins.list("Ada@example.com", ada, persist)).map((p) => [p.id, p.state]),
      [["seed:calendar", "seed_pending"]],
    );
  }
  add("cal-1", "ada@example.com", { seed: "calendar", embedAncestors: [ORIGIN] });
  const [cal] = await pins.list("ada@example.com", ada);
  assert.deepEqual([cal!.id, cal!.seed, cal!.state, cal!.embeddable], ["cal-1", "calendar", "ok", true]);
  assert.deepEqual(await pins.unpin("ada@example.com", "cal-1", ada), []);
  assert.deepEqual(await pins.list("ada@example.com", ada), []);
});

test("a default pin added below existing ones can be moved up, and the order sticks", async () => {
  const { pins, withSeeds, add, access } = fixture(["calendar"]);
  const ada = access("ada@example.com");
  add("board", "ada@example.com");
  add("todo-1", "ada@example.com", { seed: "todos" });
  await pins.list("ada@example.com", ada);
  await pins.pin("ada@example.com", "board", ada);
  const later = withSeeds(["todos", "calendar"]);
  assert.deepEqual(
    (await later.list("ada@example.com", ada)).map((p) => p.id),
    ["seed:calendar", "board", "todo-1"],
  );
  assert.deepEqual(
    (await later.reorder("ada@example.com", ["todo-1", "seed:calendar", "ghost"], ada)).map((p) => [p.id, p.position]),
    [
      ["todo-1", 0],
      ["seed:calendar", 1],
      ["board", 2],
    ],
  );
  add("cal-1", "ada@example.com", { seed: "calendar" });
  assert.deepEqual(
    (await later.list("ada@example.com", ada)).map((p) => p.id),
    ["todo-1", "cal-1", "board"],
  );
});

test("pins are personal, capped at four, and idempotent; archived and unreadable apps are refused", async () => {
  const { pins, add, readers, access } = fixture();
  for (const id of ["a", "b", "c", "d", "old"]) add(id, "ada@example.com");
  add("team", "bo@example.com");
  readers.get("team")!.add("ada@example.com");
  const ada = access("ada@example.com");
  await pins.pin("ada@example.com", "team", ada);
  await pins.pin("ada@example.com", "a", ada);
  assert.deepEqual(
    (await pins.pin("ada@example.com", "a", ada)).map((p) => [p.id, p.position, p.title]),
    [
      ["team", 0, "TEAM"],
      ["a", 1, "A"],
    ],
  );
  await pins.pin("ada@example.com", "b", ada);
  await pins.pin("ada@example.com", "c", ada);
  await assert.rejects(pins.pin("ada@example.com", "d", ada), (e: AppPinError) => e.code === "pin_limit");
  assert.deepEqual(await pins.list("bo@example.com", access("bo@example.com")), []);
  await pins.unpin("ada@example.com", "team", ada);
  await assert.rejects(
    pins.pin("cy@example.com", "a", access("cy@example.com")),
    (e: AppPinError) => e.code === "not_found",
  );
  const archived = fixture();
  archived.add("old", "ada@example.com", { status: "archived" });
  await assert.rejects(
    archived.pins.pin("ada@example.com", "old", archived.access("ada@example.com")),
    (e: AppPinError) => e.code === "archived",
  );
  const racing = fixture();
  for (const id of ["v", "w", "x", "y", "z"]) racing.add(id, "ada@example.com");
  const results = await Promise.allSettled(
    ["v", "w", "x", "y", "z"].map((id) => racing.pins.pin("ada@example.com", id, racing.access("ada@example.com"))),
  );
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 4);
});

test("pins grey out without leaking, and pinning opens framing only for apps the person manages", async () => {
  const { pins, apps, readers, add, access } = fixture();
  add("mine", "ada@example.com");
  add("theirs", "bo@example.com");
  readers.get("theirs")!.add("ada@example.com");
  const ada = access("ada@example.com");
  await pins.pin("ada@example.com", "mine", ada);
  await pins.pin("ada@example.com", "theirs", ada);
  assert.deepEqual(apps.get("mine")!.embedAncestors, [ORIGIN]);
  assert.equal(apps.get("theirs")!.embedAncestors, undefined);
  apps.get("mine")!.status = "archived";
  apps.get("theirs")!.displayName = "Renamed";
  readers.get("theirs")!.delete("ada@example.com");
  const [mine, theirs] = await pins.list("ada@example.com", ada);
  assert.deepEqual([mine!.state, mine!.manage], ["archived", true]);
  assert.deepEqual(
    [theirs!.state, theirs!.title, theirs!.app, theirs!.embeddable],
    ["no_access", "THEIRS", undefined, false],
  );
});
