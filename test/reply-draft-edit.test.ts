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

test("a person edits and sends a reply's drafts, and the agent reads the latest state once", async () => {
  const { app, sessions } = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "ap-draft-")) }));
  const turn = await app.turn({
    surface: "web",
    actor: { externalId: "U1" },
    conversation: { kind: "dm", threadRef: "web:U1:draft" },
    text: "Draft a note to Ada",
  });
  const sid = turn.sessionId!;
  const text =
    "Here you go:\n\n```draft to Ada on Slack\nShip on Friday.\n```\n\n- Or:\n  ```draft\n  Nested\n  ```\n\n```draft\nA tweet\n```";
  const reply = await sessions.append({ sessionId: sid }, { kind: "AgentMessage", text });
  const current = async () => (await currentVersions(sessions, sid, [reply])).get(reply.seq)!.text;
  const edit = (index: number, base: string, next: string, send = false, who = "U1") =>
    app.editReplyDraft(who, sid, reply.seq, { index, base, text: next, send }, "Una");
  const refusal = async (...change: Parameters<typeof edit>) => {
    const refused = await edit(...change);
    return refused && !refused.ok ? refused.reason : refused;
  };

  assert.equal(await refusal(0, "Ship on Friday.", "Ship on Monday.", false, "stranger"), null);
  assert.equal(await refusal(0, "Ship never.", "Ship on Monday."), "conflict");
  assert.equal(await refusal(1, "Nested", "Changed"), "missing");
  assert.equal(await refusal(2, "A tweet", "A tweet", true), "missing");
  assert.equal(await refusal(3, "", "Anything"), "missing");
  assert.equal(await current(), text);

  assert.equal((await edit(2, "A tweet", "A better tweet"))!.ok, true);
  assert.equal((await edit(0, "Ship on Friday.", "Ship on Monday.\n```\nNot a draft\n```"))!.ok, true);
  assert.equal(
    await current(),
    text
      .replace("A tweet", "A better tweet")
      .replace(
        "```draft to Ada on Slack\nShip on Friday.\n```",
        "````draft to Ada on Slack\nShip on Monday.\n```\nNot a draft\n```\n````",
      ),
  );

  assert.equal((await edit(0, "Ship on Friday.", "Ship on Monday.", true))!.ok, false);
  assert.equal((await edit(0, "Ship on Monday.\n```\nNot a draft\n```", "Ship on Monday.", true))!.ok, true);
  const sent = text
    .replace("A tweet", "A better tweet")
    .replace("draft to Ada on Slack\nShip on Friday.", "draft sent to Ada on Slack\nShip on Monday.");
  assert.equal(await current(), sent);
  const recorded = (await sessions.getItems(sid)).length;
  assert.equal((await edit(0, "Ship on Friday.", "Ship on Monday.", true))!.ok, true);
  assert.equal((await sessions.getItems(sid)).length, recorded);
  assert.equal(await refusal(0, "Ship on Monday.", "Ship on Tuesday."), "conflict");

  const replayed = JSON.stringify(reconstructMessagesFromHistory(await sessions.getItems(sid)));
  assert.equal(replayed.split("<message-edited").length, 2);
  assert.ok(
    replayed.includes(
      `<message-edited seq=\\"${reply.seq}\\" from=\\"agent\\" edited-by=\\"Una\\">Here you go:\\n\\n\`\`\`draft sent to Ada`,
    ),
  );
});
