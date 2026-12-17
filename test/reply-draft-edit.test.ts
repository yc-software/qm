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
  await sessions.append(writer, {
    kind: "ToolResult",
    tool: "prepare_send",
    callId: "prepared",
    text: "Prepared.",
    body: {
      prepared: {
        to: "Ada  on slack",
        tool: "api_request",
        input: { method: "POST", path: "/v1/reach", body: { recipient: "Ada" } },
        textAt: ["body", "text"],
      },
    },
  });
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
        callMcpTool: async () => "",
        mcpToolNeedsApproval: async () => false,
      },
      record: (item) => sessions.append({ sessionId: session.id, turnId: runId }, item),
    });
  return { ...core, session, reply, current, requests, send, fail: () => (status = 404) };
}

test("a person edits a reply's drafts while a turn runs, and the agent reads the latest text once", async () => {
  const { app, sessions, session, reply, current } = await drafted();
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
  const replayed = JSON.stringify(reconstructMessagesFromHistory(await sessions.getItems(session.id)));
  assert.equal(replayed.split("<message-edited").length, 2);
  assert.ok(replayed.includes(`<message-edited seq=\\"${reply.seq}\\" from=\\"agent\\" edited-by=\\"Una\\">`));
});

test("Send runs the prepared call with the card's text and marks the draft sent only when it succeeds", async () => {
  const { sessions, session, current, requests, send, fail } = await drafted();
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

  const repeat = await send(0, "Ship on Monday.", "Ship on Monday.", run);
  assert.equal(repeat.status, "refused");
  assert.equal(requests.length, 1);
});

test("a sent draft reads as sent, cannot change, and is not sent twice", async () => {
  const { app, session, reply, current, requests, send } = await drafted();
  assert.equal((await send(0, "Ship on Friday.", "Ship on Monday.")).status, "silent");
  assert.deepEqual(requests, [
    { method: "POST", path: "/v1/reach", body: { recipient: "Ada", text: "Ship on Monday." } },
  ]);
  assert.equal(
    await current(),
    REPLY.replace("draft to Ada on Slack\nShip on Friday.", "draft sent to Ada on Slack\nShip on Monday."),
  );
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
