import "./support/auto-fake-sprites.ts";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { reconstructMessagesFromHistory } from "../src/agent/replay.ts";
import { sendDraft } from "../src/core/draft-send.ts";
import { currentVersions } from "../src/sessions/message-revisions.ts";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";

const REPLY =
  "Here you go:\n\n```draft to Ada on Slack\nShip on Friday.\n```\n\n- Or:\n  ```draft\n  Nested\n  ```\n\n```draft\nA tweet\n```";

async function drafted() {
  const core = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "ap-draft-")) }));
  const { app, sessions, runs } = core;
  const turn = await app.turn({
    surface: "web",
    actor: { externalId: "U1" },
    conversation: { kind: "dm", threadRef: "web:U1:draft" },
    text: "Draft a note to Ada",
  });
  const session = (await sessions.get(turn.sessionId!))!;
  const writer = { sessionId: session.id, turnId: randomUUID() };
  const prepare = (to: string, recipient: string) =>
    sessions.append(writer, {
      kind: "ToolResult",
      tool: "prepare_send",
      callId: randomUUID(),
      text: "Prepared.",
      body: { prepared: { to, method: "POST", path: "/v1/reach", body: { recipient }, textAt: ["text"] } },
    });
  await prepare("Ada  on slack", "ada@example.com");
  const reply = await sessions.append(writer, { kind: "AgentMessage", text: REPLY });
  const current = async () => (await currentVersions(sessions, session.id, [reply])).get(reply.seq)!.text;
  const requests: unknown[] = [];
  let status = 200;
  const send = (index: number, base: string, text: string, runId = randomUUID()) =>
    sendDraft({
      deps: { sessions, runs },
      session,
      actor: { id: "U1", displayName: "Una" },
      send: { seq: reply.seq, index, base, text },
      runId,
      tools: {
        selfApi: async (method, path, body) => {
          requests.push({ method, path, body });
          return {
            status,
            body: status < 400 ? { ok: true } : { error: "not_found", message: "No one is named Ada." },
          };
        },
      },
      record: (item) => sessions.append({ sessionId: session.id, turnId: runId }, item),
    });
  const replayed = async () => JSON.stringify(reconstructMessagesFromHistory(await sessions.getItems(session.id)));
  return { ...core, session, writer, reply, prepare, current, requests, send, replayed, fail: () => (status = 404) };
}

test("a person edits a reply's drafts while a turn runs, and the agent reads the latest text once that turn ends", async () => {
  const { app, sessions, session, writer, reply, current, replayed } = await drafted();
  const edit = (index: number, base: string, text: string, who = "U1") =>
    app.editReplyDraft(who, session.id, reply.seq, { index, base, text }, "Una");
  const refusal = async (...change: Parameters<typeof edit>) => {
    const refused = await edit(...change);
    return refused && !refused.ok ? refused.reason : refused;
  };

  assert.equal(await refusal(0, "Ship on Friday.", "Ship on Monday.", "stranger"), null);
  assert.equal(await refusal(0, "Ship never.", "Ship on Monday."), "conflict");
  assert.equal(await refusal(1, "Nested", "Changed"), "missing");
  assert.equal(await refusal(3, "", "Anything"), "missing");
  assert.equal(await current(), REPLY);

  assert.equal((await edit(2, "A tweet", "A better tweet"))!.ok, true);
  assert.equal((await edit(0, "Ship on Friday.", "Ship on Monday.\n```\nNot a draft\n```"))!.ok, true);
  const recorded = (await sessions.getItems(session.id)).length;
  assert.equal((await edit(2, "A tweet", "A better tweet"))!.ok, true);
  assert.equal((await sessions.getItems(session.id)).length, recorded);
  assert.equal(
    await current(),
    REPLY.replace("A tweet", "A better tweet").replace(
      "```draft to Ada on Slack\nShip on Friday.\n```",
      "````draft to Ada on Slack\nShip on Monday.\n```\nNot a draft\n```\n````",
    ),
  );
  await sessions.append(writer, { kind: "AgentMessage", text: "Still working" });
  const shown = await replayed();
  assert.equal(shown.split("<message-edited").length, 2);
  assert.ok(shown.indexOf("Still working") < shown.indexOf("<message-edited"));
  assert.ok(shown.includes(`<message-edited seq=\\"${reply.seq}\\" from=\\"agent\\" edited-by=\\"Una\\">`));
});

test("Send makes the prepared request with the card's text and marks the draft sent only when it succeeds", async () => {
  const { sessions, session, prepare, current, requests, send, fail } = await drafted();
  const results = async () =>
    (await sessions.getItems(session.id)).filter((item) => item.kind === "ToolResult" && item.tool === "send_draft");

  assert.equal((await send(2, "A tweet", "A tweet")).status, "refused");
  assert.equal(
    (await send(0, "Ship never.", "Ship on Monday.")).reason,
    "This draft has changed. Check it and try again.",
  );
  assert.deepEqual(requests, []);

  fail();
  const run = randomUUID();
  const failed = await send(0, "Ship on Friday.", "Ship on Monday.", run);
  assert.deepEqual([failed.status, failed.reason], ["refused", "No one is named Ada."]);
  assert.equal(await current(), REPLY.replace("Ship on Friday.", "Ship on Monday."));
  assert.equal((await results()).at(-1)!.isError, true);
  assert.equal((await send(0, "Ship on Monday.", "Ship on Monday.", run)).status, "refused");
  assert.equal(requests.length, 1);

  await prepare("Ada on Slack", "someone-else@example.com");
  assert.equal((await send(0, "Ship on Monday.", "Ship on Monday.")).status, "refused");
  assert.equal(requests.length, 1);
});

test("a sent draft reads as sent, cannot change, is not sent twice, and reaches the agent as the request made", async () => {
  const { app, session, reply, current, requests, send, replayed } = await drafted();
  assert.equal((await send(0, "Ship on Friday.", "Ship on Monday.")).status, "silent");
  assert.deepEqual(requests, [
    { method: "POST", path: "/v1/reach", body: { recipient: "ada@example.com", text: "Ship on Monday." } },
  ]);
  assert.equal(
    await current(),
    REPLY.replace("draft to Ada on Slack\nShip on Friday.", "draft sent to Ada on Slack\nShip on Monday."),
  );
  const shown = await replayed();
  assert.ok(shown.includes('"name":"send_draft"') && shown.includes('"text":"Ship on Monday."'));
  assert.ok(!shown.includes("<message-edited"));
  assert.equal((await send(0, "Ship on Monday.", "Ship on Monday.")).status, "silent");
  assert.equal((await send(0, "Ship on Monday.", "Ship on Tuesday.")).status, "refused");
  assert.equal(requests.length, 1);
  const edit = await app.editReplyDraft(
    "U1",
    session.id,
    reply.seq,
    { index: 0, base: "Ship on Monday.", text: "Later" },
    "Una",
  );
  assert.equal(edit && !edit.ok && edit.reason, "conflict");
});

test("a send whose Sent mark cannot be saved says the message went", async () => {
  const { sessions, requests, send } = await drafted();
  sessions.appendEdit = async () => null;
  const result = await send(0, "Ship on Friday.", "Ship on Monday.");
  assert.match(result.reason ?? "", /^The message was sent, but this card could not be marked sent/);
  assert.equal(requests.length, 1);
});
