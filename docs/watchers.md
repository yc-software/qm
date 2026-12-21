# Private connector watches

Ask in a private chat: “Flag release blockers in #releases.” QM attaches one approved instruction to the channel or inbox. A new message queues a private turn with the message reference. The agent reads it on the specified connection. No Loop or send permission is involved.

Slack uses the installed receiver for human posts and replies in internal channels. Both the owner and QM must belong to the channel. QM checks membership against the synchronized roster at setup and delivery. Edits, bots, DMs and history imports don't trigger a watch.

## Gmail push

Create a wrapped push subscription to `https://QM_HOST/v1/gmail/push`. Set `GMAIL_PUBSUB_AUDIENCE` to its exact OIDC audience and `GMAIL_PUBSUB_SERVICE_ACCOUNT` to the push identity. Both are required. Use a dedicated identity and restrict publishers. See [authenticated push](https://cloud.google.com/pubsub/docs/authenticate-push-subscriptions).

- Existing feed: add a separate subscription on the existing topic. Omit `source.topic`. QM never registers, renews or stops the upstream watch.
- New feed: let `gmail-api-push@system.gserviceaccount.com` publish and set `GMAIL_PUBSUB_TOPIC` to `projects/PROJECT/topics/TOPIC` in the OAuth client's project. Include the exact topic to register Inbox and Sent and renew before expiry. This can replace an existing feed. See [Gmail push prerequisites](https://developers.google.com/workspace/gmail/api/guides/push).

Push requests a history check. Several requests can share a check, but each new incoming message gets its own turn. The checkpoint advances only after durable handoff. Every ten minutes a repair pass checks due inboxes. An expired cursor triggers an Inbox scan since the last successful check or creation.

## Agent API

`GET /v1/watchers` returns `{gmail:{configured,topic?},watches}`. Use `?accounts=slack` for the workspace ID. `POST /v1/watchers` takes `{source,instruction}` and returns `{watch}` after approval. Use `{kind:"slack",teamId,channelId}` or `{kind:"gmail",accountId,email,topic?}`. Use the exact source and `instruction:null` to pause. A new instruction replaces the existing one and resumes from the saved mail cursor. Pause before changing connections or feeds. Queued turns may finish.

`lastReceivedAt` indicates push processing. `lastCheckedAt` also includes scheduled checks. Inspect `lastError` and the owner's error log for failures. Apply the migration and deploy core, workers and portal before routing push. Existing Loop endpoints don't change.
