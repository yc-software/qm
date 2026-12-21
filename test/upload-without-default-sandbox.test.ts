import { channelPair, privateRoom, storeChannels, storeMembers, testMember } from "./support/directory-fixtures.ts";
import "./support/auto-fake-sprites.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import type { NonWebTurn } from "./support/turn-extra.ts";

test("an upload in a scope without a default sandbox still reaches the agent", async () => {
  const built = buildApp(testConfig());
  await storeMembers(built.directory, [testMember("U1", "Synthetic User")]);
  await storeChannels(built.directory, [privateRoom("C1", "synthetic-upload")], [channelPair("C1", "U1")]);
  await built.sandboxResources.initialize();
  const request: Omit<NonWebTurn, "text"> = {
    surface: "slack",
    actor: { externalId: "U1" },
    conversation: { kind: "channel", threadRef: "ch:C1:upload", channelRef: "C1", audience: [{ externalId: "U1" }] },
  };
  const first = await built.app.turn({ ...request, text: "I will share a document" });
  assert.equal(first.status, "ok");
  const sessionId = first.sessionId!;
  const blob = await built.blobTransfer.put(Buffer.from("Synthetic upload sample"));
  const before = (await built.sessions.listLlmRequests(sessionId)).length;
  const upload = await built.app.turn({
    ...request,
    text: "Please read this document",
    attachments: [{ name: "sample.txt", mimetype: "text/plain", sizeBytes: blob.sizeBytes, blobId: blob.blobKey }],
  });
  assert.equal(upload.status, "ok", upload.status === "ok" ? undefined : upload.reason);
  assert.ok((await built.sessions.listLlmRequests(sessionId)).length > before);
  assert.equal(await built.sandboxResources.resolve("channel:C1"), null);
  const entries = await built.sessions.getItems(sessionId);
  const text = JSON.stringify(entries.filter((e) => e.kind === "UserMessage"));
  assert.match(text, /sample\.txt/);
  assert.match(text, /Files ID [0-9a-f]+\)/);
  assert.match(text, /\/v1\/files\/[^/]+\/content/);
});
