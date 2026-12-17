import { test } from "node:test";
import assert from "node:assert/strict";
import { captureBotTopics } from "../src/personas/bot-memory.ts";
import { MemoryFactChanged, MemoryFactsMissing, type MemoryFact } from "../src/memory/facts.ts";
import type { MemoryService } from "../src/memory/memory-service.ts";
import { scopeId } from "../src/types.ts";

const bot = scopeId("persona", "ada");

function notebook(texts: string[]) {
  const facts: MemoryFact[] = texts.map((text, i) => ({
    id: String(i + 1),
    text,
    sensitivity: "ordinary",
    sources: [bot],
    sourceUnknown: false,
    createdAt: 1,
    updatedAt: 1,
  }));
  const memory: MemoryService = {
    recall: async () => [],
    query: async () => [],
    read: async () => facts.map((f) => f.text).join("\n"),
    facts: async () => facts.map((f) => ({ ...f })),
    capture: async (_scope, added) => {
      for (const text of added) facts.push({ ...facts[0]!, id: String(facts.length + 1), text, updatedAt: 2 });
      return added.length;
    },
    edit: async (_scope, edits) => {
      for (const { id, text, ifUpdatedAt } of edits) {
        const fact = facts.find((f) => f.id === id);
        if (!fact) throw new MemoryFactsMissing([id]);
        if (ifUpdatedAt !== undefined && ifUpdatedAt !== fact.updatedAt) throw new MemoryFactChanged(id);
        Object.assign(fact, { text, updatedAt: fact.updatedAt + 100 });
      }
    },
    delete: async (_scope, ids) => void facts.splice(0, facts.length, ...facts.filter((f) => !ids.includes(f.id))),
  };
  return { facts, memory };
}

const input = { scope: bot, actorId: "U1", speaker: "Jo", message: "Orientation moved", conversationScopeId: bot };

const today = `(Jo, ${new Date().toISOString().slice(0, 10)})`;

const merge = (prompt: string) => {
  const [, topic, changes] = /^Topic:\n([\s\S]*)\n\nChanges:\n([\s\S]*)$/.exec(prompt)!;
  return `${topic} [merged ${changes}]`;
};

test("an editor's correction to a topic it was not shown, or that changed meanwhile, is merged into the fresh text, not replaced or lost", async () => {
  const { facts, memory } = notebook([
    "Orientation — when it runs || Tuesdays, Pier room, host Sam",
    "Badges — pickup || desk",
  ]);
  let merges = 0;
  const agent = {
    oneShot: async (system: string, prompt: string) => {
      if (system.startsWith("You choose")) return '["2"]';
      if (system.startsWith("You maintain one topic")) {
        if (merges++ === 0) Object.assign(facts[0]!, { text: `${facts[0]!.text}, snacks by Kim`, updatedAt: 20 });
        return merge(prompt);
      }
      facts[1]!.updatedAt = 9;
      return JSON.stringify([
        { op: "update", id: "1", topic: "Orientation — when it runs", body: "Wednesdays" },
        { op: "update", id: "2", topic: "Badges — pickup", body: "lobby" },
        { op: "add", topic: "Parking — where to park", body: "Lot B" },
        { op: "add", topic: "Parking — where to park", body: "Lot B2" },
      ]);
    },
  };
  await captureBotTopics({ agent, memory }, input);
  assert.deepEqual(
    facts.map((f) => f.text),
    [
      `Orientation — when it runs || Tuesdays, Pier room, host Sam, snacks by Kim [merged Wednesdays ${today}]`,
      `Badges — pickup || desk [merged lobby ${today}]`,
      `Parking — where to park || Lot B ${today}`,
    ],
  );
});

test("an editor's explicit forget is honored even when the topic changed during capture", async () => {
  const { facts, memory } = notebook(["Orientation — when it runs || Tuesdays", "Badges — pickup || desk"]);
  const agent = {
    oneShot: async (system: string) => {
      if (system.startsWith("You choose")) return "[]";
      facts[0]!.updatedAt = 9;
      return JSON.stringify([{ op: "delete", id: "1" }]);
    },
  };
  await captureBotTopics({ agent, memory }, input);
  assert.deepEqual(
    facts.map((f) => f.text),
    ["Badges — pickup || desk"],
  );
});

test("an editor's capture appends to a same-named topic, skips what this turn already saved, and survives a topic deleted meanwhile", async () => {
  const { facts, memory } = notebook([
    "Orientation — when it runs || Tuesdays",
    "Lunch — what the team orders || Tacos on Friday",
    "Parking — where to park || Lot B",
  ]);
  facts[1]!.updatedAt = 50;
  const agent = {
    oneShot: async (system: string) => {
      if (system.startsWith("You choose")) return '["3"]';
      return JSON.stringify([
        { op: "add", topic: "Orientation — schedule", body: "Host is Sam" },
        { op: "add", topic: "Lunch — what the team orders", body: "Tacos on Friday" },
        { op: "update", id: "3", topic: "Parking — where to park", body: "Lot C" },
        { op: "add", topic: "Badges — pickup", body: "desk" },
      ]);
    },
  };
  const deleting = {
    ...memory,
    edit: async (...args: Parameters<NonNullable<typeof memory.edit>>) => {
      await memory.delete!(bot, facts.some((f) => f.id === "3") ? ["3"] : []);
      return memory.edit!(...args);
    },
  };
  await captureBotTopics({ agent, memory: deleting }, { ...input, since: 50 });
  assert.deepEqual(
    facts.map((f) => f.text),
    [
      `Orientation — when it runs || Tuesdays Host is Sam ${today}`,
      "Lunch — what the team orders || Tacos on Friday",
      `Badges — pickup || desk ${today}`,
    ],
  );
});
