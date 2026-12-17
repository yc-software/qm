import { test } from "node:test";
import assert from "node:assert/strict";
import { captureBotTopics } from "../src/personas/bot-memory.ts";
import type { MemoryFact } from "../src/memory/facts.ts";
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
      for (const { id, text } of edits)
        Object.assign(
          facts.find((f) => f.id === id)!,
          { text, updatedAt: 3 },
        );
    },
    delete: async (_scope, ids) => void facts.splice(0, facts.length, ...facts.filter((f) => !ids.includes(f.id))),
  };
  return { facts, memory };
}

const input = { scope: bot, actorId: "U1", speaker: "Jo", message: "Orientation moved", conversationScopeId: bot };

test("an editor's capture never rewrites a topic body it was not shown, nor one changed meanwhile, and still adds", async () => {
  const { facts, memory } = notebook([
    "Orientation — when it runs || Tuesdays, Pier room, host Sam",
    "Badges — pickup || desk",
  ]);
  const agent = {
    oneShot: async (system: string) => {
      if (system.startsWith("You choose")) return '["2"]';
      facts[1]!.updatedAt = 9;
      return JSON.stringify([
        { op: "update", id: "1", topic: "Orientation — when it runs", body: "Wednesdays" },
        { op: "update", id: "2", topic: "Badges — pickup", body: "lobby" },
        { op: "add", topic: "Parking — where to park", body: "Lot B" },
      ]);
    },
  };
  await captureBotTopics({ agent, memory }, input);
  assert.deepEqual(
    facts.map((f) => f.text),
    [
      "Orientation — when it runs || Tuesdays, Pier room, host Sam",
      "Badges — pickup || desk",
      "Parking — where to park || Lot B (Jo, " + new Date().toISOString().slice(0, 10) + ")",
    ],
  );
});
