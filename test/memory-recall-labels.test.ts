import { test } from "node:test";
import assert from "node:assert/strict";
import { memoryRecallLabels } from "../src/memory/recall-labels.ts";
import { personalScope } from "../src/types.ts";

test("recall headings use stored names, and name the members of an unnamed group DM", async () => {
  const lookups: string[] = [];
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
        lookups.push(`person:${id}`);
        return id === "alice" ? { principalId: id, type: "internal", displayName: "Alice" } : null;
      },
      getMany: async (ids) =>
        new Map(
          ids
            .filter((id) => id !== "carol")
            .map((id) => [id, { principalId: id, type: "internal" as const, displayName: id.toUpperCase() }]),
        ),
      rosterPrincipalIds: async (kind, id) => {
        lookups.push(`roster:${kind}:${id}`);
        return id === "C3" ? ["alice", "bob", "carol"] : [];
      },
      resolveChannel: async (id) => {
        lookups.push(`channel:${id}`);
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
  assert.equal(labels.get("group:C3"), "Group DM with ALICE, BOB, carol");
  assert.equal(labels.get("channel:unknown"), "channel:unknown");
  assert.deepEqual(
    lookups.sort(),
    [
      "channel:C1",
      "channel:C2",
      "channel:C3",
      "channel:G1",
      "channel:unknown",
      "person:alice",
      "person:bob@example.com",
      "roster:group:C3",
      "roster:group:G1",
    ].sort(),
  );
});
