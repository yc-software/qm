# Private connector watches

Ask in a private chat, for example “Watch my work inbox for invoices” or “Flag release blockers in #releases.” Each new message queues one private turn with all the tasks you approved for that resource. The agent gets the message reference, not its contents. It uses your existing access to read the message. A watch grants no permission to send or reply. It doesn't need a Loop.

## Slack channels

Use an installed workspace where both you and QM are channel members. The existing Slack receiver supplies new human channel messages and thread replies. The workspace and channel must match. QM checks your membership against the synchronized directory at setup and before each wake. No second bot, signing secret, message subscription or per-channel polling job is needed.

Watches cover messages the app can mirror, not DMs, bot messages, edits, deletions or history imports. They start with new events when enabled. A message timestamp identifies a single post within the channel, not its whole thread. Replaying the same event doesn't start another turn.

## Gmail setup

Create a wrapped push subscription to `https://QM_HOST/v1/gmail/push`. Set `GMAIL_PUBSUB_AUDIENCE` to its exact OIDC audience and `GMAIL_PUBSUB_SERVICE_ACCOUNT` to its push identity. Use a dedicated identity and audience. Without both, mail push is off. Only trusted publishers should have access to the topic. See [authenticated push](https://cloud.google.com/pubsub/docs/authenticate-push-subscriptions).

- **Existing feed:** Add a separate subscription on the publisher's topic. It must already cover this inbox. Omit `source.topic`. QM won't register, change, renew or stop the upstream watch, even if the server also supports registration.
- **New feed:** Give `gmail-api-push@system.gserviceaccount.com` publish permission. Set `GMAIL_PUBSUB_TOPIC` to `projects/PROJECT/topics/TOPIC` in the OAuth client's project. Include that exact `source.topic` to register Inbox and Sent and renew before expiry. Registration may replace an existing watch. An app connection whose OAuth client belongs to a different project needs a compatible feed or OAuth client. See [Gmail push prerequisites](https://developers.google.com/workspace/gmail/api/guides/push).

A notification prompts a history read, not a turn by itself. The latest received cursor is separate from the processed cursor. Each new incoming message queues a private turn with account, mailbox, thread and message IDs. A ten-minute history check covers missed notifications. If the cursor expires, QM checks the Inbox since the last successful check or watch creation and queues missed messages through the same deduplication path.

## Agent API

- `GET /v1/watchers` returns `{gmail:{configured,topic?},watches}`. Add `?accounts=gmail` to fetch `{accounts:[{accountId,email}],errors:[{accountId?,message,status?}]}` instead. Check for errors even when there are matches. `?accounts=slack` returns `{teamId}` or `{teamId:null}` if unavailable.
- `POST /v1/watchers` takes `{source,tasks:string[]}`. Use `{kind:"slack",teamId,channelId}` or `{kind:"gmail",accountId,email,topic?}` for `source`. The mail account is `default`, `personal` or the exact active app connection. The complete task list replaces the previous list without restarting the feed.
- `POST /v1/watchers/:id/disable` stops new wakes. Already queued turns can finish. Submit the full setup to resume. Mail retains its saved cursor. Disable before switching connections or feeds. Both changes require approval and return `{watch}`.

Apply the database migration and deploy core, workers and the portal before routing events. Existing Loop endpoints, watches and settings are unchanged.

## Failed checks

`lastCheckedAt` is not proof of push delivery. Check `lastReceivedAt` and `lastError`. A successful check clears `lastError`. The [watch checker](../src/triggers/watchers.ts) keeps a redacted copy in the owner's error log. It reuses the provider library's `MAX_PROVIDER_ERROR_BODY_CHARS` (4,000) to limit how much one recurring failure can add to an error page. Truncation is marked with the number of omitted characters.

Sizing test, not a typical response: with external reporting off, we serialized 200 copies of the same error row as JSON. For a synthetic 503 with 62,899 bytes of diagnostic data, the page was 12,769,012 bytes without the limit and 839,212 bytes with it.
