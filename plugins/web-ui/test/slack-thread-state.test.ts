import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Attachment } from "@earendil-works/pi-web-ui";
import { SlackOutbox } from "../src/slack-outbox.ts";
import { collectReactions, continuedSpeakers } from "../src/slack-view.ts";
import { until } from "./until.ts";

const said = (speaker: string, content: string, ts?: string) =>
  ({ role: "user", speaker, content, ts, timestamp: 0 }) as AgentMessage;
const text = (m: AgentMessage) => (m as { content: string }).content;

test("Slack replies post in order, clear on their own Slack message, and a rejected one waits for a retry", async () => {
  const posted: string[] = [];
  const shot = { id: "f1", fileName: "shot.png" } as Attachment;
  let reject = true;
  const outbox = new SlackOutbox(() => {});
  const reply = (words: string) => {
    const send = async () => {
      await Promise.resolve();
      if (words === "first" && reject) throw new Error("Slack said no");
      const ts = `${posted.push(words)}.0`;
      return words === "file" ? undefined : ts;
    };
    const draft = { text: words, staged: words.endsWith("file") ? [shot] : [] };
    outbox.post({ sessionId: "s", draft, text: words, speaker: "Ann", speakerId: "ann", send }, () => {});
  };
  reply("first");
  reply("second");
  assert.deepEqual(outbox.pending("s").map(text), ["first", "second"]);
  await until(() => posted.length === 1);
  const [first] = outbox.pending("s");
  assert.equal((first as { sendFailure?: string }).sendFailure, "Slack said no");
  outbox.confirm("s", [said("Bob", "second", "0.9")]);
  assert.equal(outbox.pending("s").length, 2);
  outbox.confirm("s", [said("Ann", "second", "1.0")]);
  assert.deepEqual(outbox.pending("s"), [first]);
  reject = false;
  assert.equal(outbox.retry(first!), true);
  assert.equal((first as { sendFailure?: string }).sendFailure, undefined);
  await until(() => posted.length === 2);
  outbox.confirm("s", [said("Ann", "first", "2.0")]);
  assert.equal(outbox.pending("s").length, 0);
  reply("third");
  assert.equal(outbox.take(outbox.pending("s")[0]!)?.text, "third");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual([posted.length, outbox.pending("s").length], [2, 0]);
  reply("file");
  assert.deepEqual((outbox.pending("s")[0] as { attachments?: Attachment[] }).attachments, [shot]);
  await until(() => outbox.pending("s").length === 1 && !outbox.unsent());
  outbox.confirm("s", []);
  assert.equal(outbox.pending("s").length, 0);
  reply("text and file");
  await until(() => !outbox.unsent());
  const receipt = said("Ann", "text and file", "4.0") as AgentMessage & { attachments?: Attachment[] };
  outbox.confirm("s", [receipt]);
  assert.deepEqual([outbox.pending("s").length, receipt.attachments], [0, [shot]]);
});

test("a reaction lands on the message its full quote names", () => {
  const shared = "Deploy finished for service alpha in region us-east-1";
  const first = said("Bob", `${shared}, all green`);
  const second = said("Bob", `${shared}, two failures`);
  const reaction = said("Ann", `[Slack reaction] Ann reacted with :eyes: on Bob's message: "${shared}, all green".`);
  const { onMessage } = collectReactions([first, second, reaction], text);
  assert.deepEqual([...(onMessage.get(first) ?? [])], [["eyes", ["Ann"]]]);
  assert.equal(onMessage.get(second), undefined);
});

test("attachment rows from different people stay separate speakers", () => {
  const rows = [
    { role: "user-with-attachments", speakerId: "U1", content: "a" },
    { role: "user-with-attachments", speakerId: "U2", content: "b" },
    { role: "user-with-attachments", speakerId: "U2", content: "c" },
  ] as unknown as AgentMessage[];
  assert.deepEqual([...continuedSpeakers(true, rows)], [rows[2]]);
});
