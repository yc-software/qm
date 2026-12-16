import "./support/auto-fake-sprites.ts";

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { reconstructMessagesFromHistory } from "../src/agent/replay.ts";
import { currentVersions } from "../src/sessions/message-revisions.ts";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";

test("a person edits and sends a reply's draft, and the agent reads both on its next turn", async () => {
  const { app, sessions } = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "ap-draft-")) }));
  const turn = await app.turn({
    surface: "web",
    actor: { externalId: "U1" },
    conversation: { kind: "dm", threadRef: "web:U1:draft" },
    text: "Draft a note to Ada",
  });
  const sid = turn.sessionId!;
  const block = "```draft to Ada on Slack\nShip on Friday.\n```";
  const reply = await sessions.append({ sessionId: sid }, { kind: "AgentMessage", text: `Here you go:\n\n${block}` });
  const current = async () => (await currentVersions(sessions, sid, [reply])).get(reply.seq)!.text;
  const edit = (from: string, text: string, send = false, who = "U1") =>
    app.editReplyDraft(who, sid, reply.seq, { block: from, text, send }, "Una");

  assert.equal(await edit(block, "Ship on Monday.", false, "stranger"), null);
  assert.equal(await edit("Here you go:", "Anything"), null);
  assert.equal((await edit("```draft to Ada on Slack\nShip never.\n```", "Ship on Monday."))!.ok, false);

  assert.equal((await edit(block, "Ship on Monday.\n```\nNot a draft\n```"))!.ok, true);
  const fenced = "````draft to Ada on Slack\nShip on Monday.\n```\nNot a draft\n```\n````";
  assert.equal(await current(), `Here you go:\n\n${fenced}`);

  assert.equal((await edit(fenced, "Ship on Monday.", true))!.ok, true);
  const sent = "```draft sent to Ada on Slack\nShip on Monday.\n```";
  assert.equal(await current(), `Here you go:\n\n${sent}`);
  assert.equal(await edit(sent, "Ship on Tuesday."), null);

  const replayed = JSON.stringify(reconstructMessagesFromHistory(await sessions.getItems(sid)));
  assert.ok(
    replayed.includes(
      `<message-edited seq=\\"${reply.seq}\\" from=\\"agent\\" edited-by=\\"Una\\">Here you go:\\n\\n\`\`\`draft sent to Ada`,
    ),
  );
});
