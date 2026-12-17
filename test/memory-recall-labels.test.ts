import { test } from "node:test";
import assert from "node:assert/strict";
import { memoryRecallLabels } from "../src/memory/recall-labels.ts";
import { personalScope } from "../src/types.ts";

test("recall headings use stored names, and name the members of an unnamed group DM", async () => {
  const labels = await memoryRecallLabels(
    [
      personalScope("alice"),
      personalScope("bob@example.com"),
      "org:acme",
      "channel:C1",
      "group:G1",
      "group:C2",
      "group:C3",
      "channel:unknown",
    ],
    {
      get: async (id) => {
        return id === "alice" ? { principalId: id, type: "internal", displayName: "Alice" } : null;
      },
      getMany: async (ids) =>
        new Map(ids.slice(0, 2).map((id) => [id, { principalId: id, type: "internal", displayName: id }])),
      rosterPrincipalIds: async (_kind, id) => (id === "C3" ? ["Ann", "Ben", "carol"] : []),
      resolveChannel: async (id) => {
        return {
          kind: "one",
          channel: id === "C2" ? { channelId: "C2", name: "Alice, Bob" } : { channelId: "C1", name: "engineering" },
        };
      },
    },
  );
  assert.equal(labels.get(personalScope("alice")), "Alice");
  assert.equal(labels.get(personalScope("bob@example.com")), "bob@example.com");
  assert.equal(labels.get("org:acme"), "Organization");
  assert.equal(labels.get("channel:C1"), "#engineering");
  assert.equal(labels.get("group:G1"), "group:G1");
  assert.equal(labels.get("group:C2"), "Alice, Bob");
  assert.equal(labels.get("group:C3"), "Group DM with Ann, Ben, carol");
  assert.equal(labels.get("channel:unknown"), "channel:unknown");
});
