import assert from "node:assert/strict";
import { test } from "node:test";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { editSideChatSource, shiftedAnchor } from "../src/core/side-chat-edit.ts";
import { sideChatContext } from "../src/core/side-chat-context.ts";
import { currentVersions } from "../src/sessions/message-revisions.ts";
import { createTranscriptSource } from "../src/sessions/transcript-source.ts";
import { windowedTranscript } from "../src/sessions/session-store.ts";
import { reconstructMessagesFromHistory } from "../src/agent/replay.ts";
import { personalScope } from "../src/types.ts";

test("anchors keep their passage when an edit lands before, after, or across it", () => {
  const text = "alpha beta gamma beta delta";
  const edit = (start: number, removed: number, inserted: string, quote: string, occurrence = 0) =>
    shiftedAnchor(text, { start, removed, inserted }, { quote, occurrence });
  assert.deepEqual(edit(0, 5, "beta", "delta"), { quote: "delta", occurrence: 0 });
  assert.deepEqual(edit(0, 5, "beta", "beta", 1), { quote: "beta", occurrence: 2 });
  assert.deepEqual(edit(11, 5, "GAMMA RAY", "beta gamma"), { quote: "beta GAMMA RAY", occurrence: 0 });
});

test("a side chat edits its anchored reply in place, and every reader sees the current text", async () => {
  const store = createPostgresSessionStore(testDatabaseUrl());
  const idle = { inFlightForThread: async () => [] };
  const parent = await store.getOrCreateByThread("web:alice:parent", "dm", personalScope("alice"), undefined, "web");
  await store.addParticipant(parent.id, "alice");
  const turnId = "00000000-0000-4000-8000-000000000001";
  await store.append({ sessionId: parent.id }, { kind: "UserMessage", text: "Draft it" });
  const call = await store.append(
    { sessionId: parent.id },
    { kind: "ToolCall", callId: "c1", tool: "execute", turnId, body: {} },
  );
  const reply = await store.append(
    { sessionId: parent.id },
    { kind: "AgentMessage", turnId, text: "Ship on Friday. Tell the team Friday." },
  );
  await store.append({ sessionId: parent.id }, { kind: "UserMessage", text: "Thanks" });
  const sideChat = async (thread: string, quote: string, entrySeq: number) => {
    const chat = await store.getOrCreateByThread(thread, "dm", parent.scopeId, undefined, "web");
    await store.addParticipant(chat.id, "alice");
    await store.append({ sessionId: chat.id }, { kind: "UserMessage", text: "copied" });
    await store.updateForkProvenance(chat.id, {
      forkedFrom: { sessionId: parent.id },
      forkBoundarySeq: 0,
      sideChat: { entrySeq, quote, occurrence: 0, expanded: false },
    });
    await store.append(
      { sessionId: chat.id },
      { kind: "UserMessage", text: "change it", body: { speakerId: "alice" } },
    );
    return chat.id;
  };
  const editor = await sideChat("web:alice:side-a", "Ship on Friday", call.seq);
  const other = await sideChat("web:alice:side-b", "Tell the team Friday", reply.seq);
  const edit = (old: string, next: string, runs = idle) =>
    editSideChatSource({ sessions: store, runs }, editor, "alice", old, next);
  assert.match((await edit("Friday", "Monday")).message, /more than once/);
  assert.match((await edit("Tuesday", "Monday")).message, /does not appear[\s\S]*Ship on Friday/);
  const busy = { inFlightForThread: async () => [{ status: "running" }] as never };
  assert.equal((await edit("Ship on Friday", "Ship on Monday", busy)).ok, false);
  assert.equal((await edit("Ship on Friday", "Ship on Monday")).ok, true);
  assert.equal((await edit("Tell the team Friday.", "Tell the team Monday.")).ok, true);

  assert.equal(
    (await currentVersions(store, parent.id, [reply])).get(reply.seq)!.text,
    "Ship on Monday. Tell the team Monday.",
  );
  assert.equal((await store.getItem(parent.id, reply.seq))!.text, "Ship on Friday. Tell the team Friday.");
  const [first, second] = await store.getItems(parent.id, { targetSeqs: [reply.seq] });
  assert.equal(first!.body.replaces, reply.seq);
  assert.equal(second!.body.replaces, first!.seq);
  assert.equal(
    await store.appendEdit(
      { sessionId: parent.id },
      { kind: "Retraction", targetSeq: reply.seq, body: { action: "edited", text: "stale" } },
      reply.seq,
    ),
    null,
  );
  assert.deepEqual((await store.get(editor))!.sideChat, {
    entrySeq: call.seq,
    quote: "Ship on Monday",
    occurrence: 0,
    expanded: false,
  });
  assert.equal((await store.get(other))!.sideChat!.entrySeq, reply.seq);

  const replayed = JSON.stringify(reconstructMessagesFromHistory(await store.getItems(parent.id)));
  assert.match(replayed, /Ship on Friday\. Tell the team Friday\./);
  assert.ok(
    replayed.includes(
      `<message-edited seq=\\"${reply.seq}\\" from=\\"agent\\" side-chat=\\"${editor}\\">Ship on Monday. Tell`,
    ),
  );

  const context = await sideChatContext(store, parent, ["alice"], 10000);
  assert.match(context, /"passage":"Ship on Monday"/);
  assert.match(context, new RegExp(`"editedMessageSeq":${reply.seq}`));

  const window = { beforeSeq: reply.seq + 1 };
  const earlier = windowedTranscript((await createTranscriptSource(store).forRender(parent.id, window)).items, window);
  assert.deepEqual(
    earlier.items.map((item) => item.targetSeq),
    [null, null, null, reply.seq, reply.seq],
  );

  const fork = await store.getOrCreateByThread("web:alice:fork", "dm", parent.scopeId, undefined, "web");
  const copied = await store.appendCopies({ sessionId: fork.id }, (await store.getItems(parent.id)).slice(2));
  assert.deepEqual(
    copied.map((item) => [item.seq, item.targetSeq]),
    [
      [0, null],
      [1, null],
      [2, 0],
      [3, 0],
    ],
  );
});
