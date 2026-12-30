import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemoryDeliveryStore } from "../src/delivery/delivery-store.ts";
import { recentPrincipalDeliveryNote } from "../src/core/orchestrator/turn-helpers.ts";
import type { DeliveryProvenance } from "../src/types.ts";
import { personalScope } from "../src/types.ts";

async function deliveredNote(
  texts: string[],
  since?: number,
  provenance?: DeliveryProvenance,
  onBehalfOf = "U-carol",
): Promise<string> {
  const store = createMemoryDeliveryStore();
  for (const [i, text] of texts.entries()) {
    const d = await store.enqueue({
      destination: { type: "principal", target: "U-alice", onBehalfOf },
      text,
      idempotencyKey: `k-${i}`,
      provenance,
    });
    await store.recordRecipientThread(d.id, "dm:D-alice", 1_700_000_000_000 + i);
  }
  return recentPrincipalDeliveryNote(store, "dm:D-alice", since);
}

test("a long delivery keeps its start and its closing question, with timestamp and sender", async () => {
  const long = "legal-cycle report: " + "clause ".repeat(1000) + "Keep it, move it or cancel?";
  const note = await deliveredNote([long]);
  const item = note.split("\n").find((l) => l.startsWith("- "));
  assert.ok(item, "note contains a delivery item");
  assert.match(item!, /^- \d{4}-\d{2}-\d{2}T[\d:.]+Z from U-carol: /);
  const body = item!.split(" from U-carol: ")[1]!;
  assert.equal(body.length, 201);
  assert.ok(body.startsWith("legal-cycle report: clause") && body.endsWith("Keep it, move it or cancel?"));
});

test("a short delivery stays verbatim and includes provenance", async () => {
  const note = await deliveredNote(["deploy digest ready"], undefined, {
    trigger: "cron",
    surface: "cron",
    fireKey: "cron:c1:1",
    sourceScopeId: personalScope("U-alice"),
    sourceThreadRef: "cron:c1:1",
    sourceId: "c1",
    sourceTitle: "Digest",
    sourceSessionId: "s1",
  });
  assert.match(note, /\[cron id=c1 title="Digest" session=s1 fire=cron:c1:1\] from U-carol: deploy digest ready$/m);
  assert.doesNotMatch(note, /…/);
});

test("QM's own post to a person is not attributed to that person", async () => {
  assert.doesNotMatch(await deliveredNote(["Keep it or cancel?"], undefined, undefined, "U-alice"), /U-alice/);
});

test("the note lists at most five deliveries", async () => {
  const note = await deliveredNote(Array.from({ length: 8 }, (_, i) => `delivery number ${i}`));
  const items = note.split("\n").filter((l) => l.startsWith("- "));
  assert.equal(items.length, 5);
  assert.match(note, /delivery number 7/);
  assert.doesNotMatch(note, /delivery number 2\b/);
});

test("only deliveries after the user's previous message are listed", async () => {
  const note = await deliveredNote(["before reply", "after reply"], 1_700_000_000_000);
  assert.match(note, /after reply/);
  assert.doesNotMatch(note, /before reply/);
  assert.equal(await deliveredNote(["already seen"], 1_700_000_000_000), "");
});
