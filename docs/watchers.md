# Connector watches

Ask in a private chat: “Flag release blockers in #releases.” New messages for the same watch share a turn. The agent gets a list of references and reads each message on the specified connection. A watch doesn't require a Loop or grant permission to send.

In an internal group DM, the mailbox owner can approve a standing Gmail grant through Keychain. Another member can then watch that inbox in the same group. This uses an existing feed and a direct connection, never a one-time grant or another person's private app connection. The watch runs as its creator with the group's access. The creator manages the instruction. QM checks group membership and the exact grant again at delivery. Revocation or expiry disables the watch on the next check. A queued turn checks the same grant before it runs, even if another grant for that account is available.

Admin → Customize → Feature flags → Allow private watches without an approval card (`watch_without_approval`) is off by default. An org admin can enable it for individual people or everyone. It skips the extra card for private watches on existing feeds. Shared watches, registration and changing the connection or feed still require sign-off. Strict posture still blocks writes.

Slack uses the installed receiver for human posts and replies in internal channels. Both the owner and QM must belong to the channel. QM checks membership against the synchronized roster at setup, batch delivery and execution. The receiver admits ordinary messages, file shares and thread broadcasts. It marks other subtypes (including joins, leaves and channel changes) and its own messages handled. Edits, deletions, bots, DMs, history imports and partial copies from turn preparation don't trigger a watch.

## Gmail push

For a Composio-managed account, configure a [V3 project subscription](https://docs.composio.dev/docs/setting-up-triggers/subscribing-to-events) for `composio.trigger.message` at `https://QM_HOST/v1/composio/push`. Use the public web URL (or public API URL if unset). Set `COMPOSIO_WEBHOOK_SECRET` on core to the subscription signing secret. Without it, app registration is off. Use a dedicated project with no per-trigger delivery overrides. The backend must be able to read the project subscription. With `webhook:true`, QM verifies the subscription and requests `GMAIL_NEW_GMAIL_MESSAGE` with `type:webhook` for the verified account. A polling response isn't accepted. The provider handles its own watch. No Google Cloud setup on managed OAuth. Signed events may contain message bodies. Only the signed user, account and trigger IDs route a history check. Pausing stops local checks, not the shared upstream trigger. Disable unused triggers in the provider console.

For direct push, create a wrapped push subscription to `https://QM_HOST/v1/gmail/push`. Set `GMAIL_PUBSUB_AUDIENCE` to its exact OIDC audience and `GMAIL_PUBSUB_SERVICE_ACCOUNT` to the push identity. Both are required. Use a dedicated identity and restrict publishers. See [authenticated push](https://cloud.google.com/pubsub/docs/authenticate-push-subscriptions).

- Existing feed: add a separate subscription on the existing topic. If another integration or a Loop already renews this mailbox, leave it in charge. Omit `source.topic`. QM never registers, renews or stops the upstream watch.
- New feed: let `gmail-api-push@system.gserviceaccount.com` publish and set `GMAIL_PUBSUB_TOPIC` to `projects/PROJECT/topics/TOPIC` in the OAuth client's project. Include the exact topic to register Inbox and Sent and renew before expiry. This can replace an existing feed. See [Gmail push prerequisites](https://developers.google.com/workspace/gmail/api/guides/push).

Both push paths request a history check. An expired cursor triggers an Inbox scan since the last successful check or creation. The checkpoint advances only after durable handoff. Every ten minutes a repair pass checks due inboxes and pending channel deliveries.

## Batches

Mail and channels use the same pg-boss `watch-check` queue. A check collects pending channel posts or inbox changes across history pages. A single post doesn't wait for a timer. Larger batches split at the same input budget as ambient turns. The normal security screen handles chunking. The worker checks the original source and access again before running the model.

A channel post, its files and the `watch_receipts` rows for all matching watches commit together. Each receipt identifies the watch and message. The worker reads the author and parent from `channel_messages` and skips deleted posts. The queue gets the watch ID after commit. If that step fails, the repair pass finds the pending receipts.

The queue deduplicates pending checks, not individual messages. If an inbox scan returns A and B after a turn already handled A, the receipt key admits only B. A pending mail receipt also holds the thread ID until handoff. The `claimed` bit freezes the batch for retries. Handoff links each receipt to the run. Deleting the run or watch removes its receipts.

## Agent API

`GET /v1/watchers` returns `{gmail:{configured,topic?,webhook?},watches}` for the caller in this scope. In private, use `?accounts=slack` for the workspace ID. `POST /v1/watchers` takes `{source,instruction,runtime?}` and returns `{watch}` or 202 for approval. In private, use `{kind:"slack",teamId,channelId}`, `{kind:"gmail",accountId,email,topic?}` for direct accounts or `{kind:"gmail",accountId,email,webhook?:true}` for app accounts. Omit both options to use an existing Google feed. In a group DM use `{kind:"gmail",grantId,email}` with the exact ID from `GET /v1/keychain/grants`.

Use the exact source and `instruction:null` to pause. Queued turns may finish. One instruction per creator, scope and resource. Replacing a private connection keeps the verified mailbox checkpoint. A different grant starts at the current position. Set `runtime:{modelId,effortLevel?,fastMode?}` to pin a model. Omit it to keep the pin or pass `null` to clear it. If the model becomes unavailable the turn gets the default model and a note. The pin stays in place.

To add a source, declare its schema, routing key and reference lookup in `connectors/watch-sources.ts`. A receiver records receipts in the same transaction as its messages. A feed can instead open a `Subscription` with `start` and `sync` for registration, renewal and checkpointing. The watcher owns locking and turn delivery.

`lastReceivedAt` indicates push processing. `lastCheckedAt` also includes scheduled checks. Inspect `lastError` and the owner's error log for failures. Apply the migration and deploy core, workers and portal before routing push. Existing Loop endpoints don't change.
