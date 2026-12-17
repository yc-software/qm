import assert from "node:assert/strict";
import test from "node:test";

import { slackMessageContent } from "../src/slack/message-content.ts";
import { createUnfurlWaiter } from "../src/slack/unfurl-wait.ts";

const url = "https://example.slack.com/archives/C1/p1700000000000100?thread_ts=1700000000.000001&cid=C1";
const posted = {
  channel: "C1",
  ts: "1700000001.000200",
  thread_ts: "1700000000.000001",
  text: `same issue: <${url}>`,
  blocks: [
    {
      type: "rich_text",
      elements: [
        {
          type: "rich_text_section",
          elements: [{ type: "message_mention", channel_id: "C1", message_ts: "1700000000.000100", url }],
        },
      ],
    },
  ],
};
const unfurl = { is_msg_unfurl: true, from_url: url, author_subname: "sam", text: "run the backfill job" };

test("a linked Slack message reaches the turn once Slack's unfurl edit lands", async () => {
  const waiter = createUnfurlWaiter({ waitMs: 5_000 });
  const pending = waiter.withUnfurls({}, posted, performance.now());
  waiter.delivered("C1", { ts: posted.ts, attachments: [unfurl] });
  assert.match(slackMessageContent(await pending).text, /\[forwarded message from sam\] run the backfill job/);
});

test("without an unfurl edit the message is re-read from Slack", async () => {
  const calls: unknown[] = [];
  const client = {
    conversations: {
      replies: async (args: unknown) => {
        calls.push(args);
        return { messages: [{ ts: posted.thread_ts }, { ...posted, attachments: [unfurl] }] };
      },
    },
  };
  const result = await createUnfurlWaiter({ waitMs: 60_000 }).withUnfurls(client, posted, performance.now() - 60_000);
  assert.equal(calls.length, 1);
  assert.match(slackMessageContent(result).text, /run the backfill job/);
});

test("messages without unresolved Slack links pass straight through", async () => {
  const waiter = createUnfurlWaiter({ waitMs: 60_000 });
  const plain = { ...posted, blocks: [] };
  assert.equal(await waiter.withUnfurls({}, plain, performance.now()), plain);
  const unfurled = { ...posted, attachments: [unfurl] };
  assert.equal(await waiter.withUnfurls({}, unfurled, performance.now()), unfurled);
});

test("an unfurl edit that lands before the turn waits is still used", async () => {
  const waiter = createUnfurlWaiter({ waitMs: 60_000 });
  waiter.delivered("C1", { ts: posted.ts, attachments: [unfurl] });
  assert.match(
    slackMessageContent(await waiter.withUnfurls({}, posted, performance.now())).text,
    /run the backfill job/,
  );
});
