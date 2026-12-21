# Private Gmail watches

Ask in a private chat, for example: “Watch my work inbox and flag messages that need a decision.” The agent uses an existing connection. The approval names the mailbox and task. A watch does not grant permission to send mail. No Loop or scheduled task is required.

## Operator setup

Create a wrapped push subscription to `https://QM_HOST/v1/gmail/push`. Set `GMAIL_PUBSUB_AUDIENCE` to its exact OIDC audience and `GMAIL_PUBSUB_SERVICE_ACCOUNT` to its push identity. Use a dedicated identity and audience. Without both, push is off. Only trusted publishers should have access to the topic. See [authenticated push](https://cloud.google.com/pubsub/docs/authenticate-push-subscriptions).

- **An existing feed:** Add a separate subscription on the publisher's topic. It must already cover this inbox. Omit `topic` in the request. QM will not register, change, renew or stop the upstream watch, even if the server also supports registration.
- **A new feed:** Give `gmail-api-push@system.gserviceaccount.com` publish permission. Set `GMAIL_PUBSUB_TOPIC` to `projects/PROJECT/topics/TOPIC` in the OAuth client's project. Include that exact `topic` in the request for QM to register Inbox and Sent and renew before expiry. Registration may replace an existing watch. An app connection whose OAuth client belongs to a different project needs a compatible feed or OAuth client. See [Gmail push prerequisites](https://developers.google.com/workspace/gmail/api/guides/push).

Apply the database migration and deploy core, the portal and workers before routing events. Existing Loop endpoints, watches and settings are unchanged. A managed watch never changes topics on its own. To switch, disable the old watch and approve a replacement for the same address. This keeps the saved history cursor.

## Failed checks

A successful check clears `lastError`. The [watch checker](../src/triggers/gmail.ts) still keeps a redacted copy in the owner's error log. It reuses the provider library's `MAX_PROVIDER_ERROR_BODY_CHARS` (4,000) to limit how much one recurring failure can add to an error page. Truncation is marked with the number of omitted characters.

Sizing test, not a typical response: with external reporting off, we serialized 200 copies of the same error row as JSON. For a synthetic 503 with 62,899 bytes of diagnostic data, the page was 12,769,012 bytes without the limit and 839,212 bytes with it.

## Agent API

- `GET /v1/gmail/watches` returns `{configured,topic?,watches}`. Use `?accounts=1` to explicitly fetch `{accounts:[{accountId,email}],errors:[{accountId?,message,status?}]}`. Check for errors even when there are matches.
- `POST /v1/gmail/watches` with `{accountId,email,tasks:string[],topic?}` uses the owner's `default`, `personal` or active app connection. The complete list replaces the approved tasks on that watch without re-registering it. Connection and address must still match on every sync.
- `POST /v1/gmail/watches/:id/disable` disables the watch. Use the creation endpoint to resume with the exact approved settings. Already queued turns can finish. Disabling stops local processing, not upstream delivery to other subscribers. Changes require approval and return `{watch}`.

Notifications prompt a history read, not an agent turn by themselves. Each new inbound message queues a private background turn with the task, account, mailbox, thread and message IDs. Replay uses the queue's delivery key. A ten-minute history check covers dropped notifications. `lastCheckedAt` is not proof of delivery: check `lastReceivedAt` for push and `lastError` for failures. If the history cursor expires, QM checks the Inbox since the last successful check or watch creation and queues missed messages through the same deduplication path. One watch per person and address handles all the approved tasks in a single wake per email.
