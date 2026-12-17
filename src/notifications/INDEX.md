# src/notifications: reply, approval and mention notices, sent as a bus event and as Apple push

Covers: `src/notifications/`

A notice is a title and body telling one person that a conversation needs them: the agent replied after long work, a turn is waiting for approval, or someone mentioned them. This directory decides when to raise a notice and sends it two ways: as a `notify` event on the session-state bus (the browser client shows it, `plugins/web-ui/src/notifications.ts#showReplyNotice`) and as an Apple push (APNs) to the person's registered devices. Example: a run ends and the bus carries `idle` for the session; `src/notifications/reply-notifications.ts#watchReplyNotices` asks the session store which participants are owed a notice (`src/sessions/session-participants.ts#claimReplyNotifications`), and the sender from `src/notifications/reply-notifications.ts#createNoticeSender` emits the bus event and calls `send` of `src/notifications/apns.ts#createApnsPush`.

## Entry points

- `src/notifications/reply-notifications.ts#watchReplyNotices`: subscribed to the session-state bus in every `buildApp` (`src/wiring.ts#watchReplyNotices`). It handles each `idle` and `awaiting_approval` event that carries a `sessionId`, whichever code emitted it (run end is `src/wiring.ts#awaiting_approval`). In a built app the bus is Postgres LISTEN/NOTIFY (`src/runs/postgres-session-state-bus.ts#createPostgresSessionStateBus`), so the watcher of every server process sees every event; the claim query is what lets only one of them send.
- `src/notifications/reply-notifications.ts#withMentionNotices`: wraps the session store (`src/wiring.ts#withMentionNotices`). After `appendMany` returns it notifies the participants named in an appended item's `body.mentions`.
- `src/notifications/reply-notifications.ts#createNoticeSender`: built once (`src/wiring.ts#createNoticeSender`); returns the `SendNotices` function both paths above call. The built sender is a local of `buildApp` (`src/wiring.ts#sendNotices`), not a field of the app deps.
- `src/notifications/apns.ts#createApnsPush`: built in `src/wiring.ts#createApnsPush` only when `config.apns` is set, which needs `APNS_KEY_ID`, `APNS_TEAM_ID` and `APNS_PRIVATE_KEY`; config loading throws when only some are set (`src/config.ts#APNS_KEY_ID`). Routes reach it as `src/api/deps.ts#apns`.
  - `register`, `unregister`, `markWebActive`: called by `PUT` and `DELETE /v1/web/push/device` and `POST /v1/web/push/active` (`src/api/routes/push-devices.ts#pushDeviceRoutes`).
  - `send`: the `push` of the notice sender.
  - `releaseDue`: called every 60 s by `src/wiring.ts#heldPushSweeper`, once per tenant that has held rows (`src/tenants/claim.ts#claimThenBind`), under the advisory lock `held-pushes`. The sweeper exists only with APNs configured and starts only when background work is on (`src/config.ts#BACKGROUND_WORK_ENABLED`, on by default).
- `src/notifications/reply-notifications.ts#webNotificationsOn`: called by `GET /v1/web/me` to grant the `notifications` permission (`src/api/routes/web-me.ts#webNotificationsOn`).

## Can and can't

- A reply notice is claimed per participant by `src/sessions/session-participants.ts#claimReplyNotifications`. On `idle` the watcher requires the latest agent reply to come at least 30 minutes after the last visible user message that has a speaker (`src/notifications/reply-notifications.ts#LONG_WORK_MS`); a session with no such message always passes, which is the case for a cron reply delivered into a web chat. On `awaiting_approval` it requires no gap. The query also requires a top-level session with `surface = 'web'` that is not an unexpanded side chat, not that person's app-edit thread and not a fire-and-forget session they archived, and a latest agent reply newer than their `read_at` and `notified_at`.
- So an approval raises no notice when the person has already read or been notified of the latest agent reply, or when the session has no agent reply. The body of an approval notice is the latest agent reply, not the approval request.
- A mention notice goes to each session participant whose person key is in an appended item's `body.mentions`. None is sent for a session that has a parent (`src/notifications/reply-notifications.ts#parentSessionId`). This code does not check the surface; `body.mentions` is written only for web sessions (`src/core/orchestrator.ts#mentionedPeople`). Mention notices are not deduplicated.
- The bus event is emitted only for people who have the `web_notifications` feature flag, by their personal scope or by the org scope (`src/feature-flags.ts#enabledPeople`, wired in `src/wiring.ts#web_notifications`). Push gets every notice, flag or not (`src/notifications/reply-notifications.ts#createNoticeSender`).
- Push reaches only people with a row in `apns_devices`. If the person was marked web-active in the last 10 minutes (`src/notifications/apns.ts#WEB_ACTIVE_QUIET_MS`), a `highSignal` notice (approval or mention) is stored in `held_pushes` and any other notice is dropped (`src/notifications/apns.ts#highSignal`). `releaseDue` pushes a held notice once the person has been quiet for 10 minutes, and only if the session is still unread for them (the `unread` dep, wired in `src/wiring.ts#getForParticipants`). It does not check that an approval is still pending.
- Sizes: the bus notice is cut to 7,500 − 1,024 bytes of JSON (`src/notifications/reply-notifications.ts#REPLY_NOTICE_MAX_BYTES`, from `src/persistence/postgres-notify-bus.ts#MAX_NOTIFY_PAYLOAD_BYTES`); the APNs payload is cut to 4,096 bytes (`src/notifications/apns.ts#APNS_PAYLOAD_LIMIT_BYTES`). Only `body` is shortened, never `title`.
- A device row is deleted when APNs answers with `Errors.badDeviceToken`, `Errors.deviceTokenNotForTopic` or `Errors.unregistered` (`src/notifications/apns.ts#DEAD_TOKEN_REASONS`). `unregister` deletes a token only if the caller owns it.
- `register` validates nothing. The route requires a lowercase-hex token, a non-empty topic and an environment from `APNS_ENVIRONMENTS`, and refuses while impersonating (`src/api/routes/push-devices.ts#registerDevice`).

## State

- Table `apns_devices` (`db/migrations/0011-apns-devices.sql#apns_devices`): one row per device token, holding an `ApnsDeviceRecord` (principal, topic, environment). Registering a token again replaces its owner.
- Table `web_activity` (`db/migrations/0017-web-activity.sql#web_activity`): last web activity time per person key, written by `markWebActive`.
- Table `held_pushes` (`db/migrations/0030-held-pushes.sql#held_pushes`): `highSignal` notices waiting for the person to go quiet. Only `releaseDue` deletes rows.
- The three tables are tenant-scoped JSON maps (`src/persistence/durable-map.ts#DurableMap`) created in `src/wiring.ts#held_pushes` and the lines after it. All are durable.
- `participants.notified_at`: set by the claim query; it is what stops a second notice for the same reply.
- In memory: one APNs client for `development` and one for `production`, built when `createApnsPush` is called and chosen per device by its `environment` (`src/notifications/apns.ts#senders`).

## Already here, don't rebuild

- Cutting a notice body to a byte budget, counting JSON-escaped bytes: `src/notifications/reply-notifications.ts#fitReplyNotice`.
- One fan-out for the bus event and push: `SendNotices` from `src/notifications/reply-notifications.ts#createNoticeSender`. A new notice source passes it `AddressedReplyNotice` values, as `withMentionNotices` does; set `highSignal` so push is held, not dropped, while the person is on the web.
- Person keys: `src/notifications/apns.ts#personKey` is a private helper that does the same job as the shared `src/directory/person.ts#personKey`, which `reply-notifications.ts` imports.
- `ReplyNotice` is declared twice: `src/notifications/reply-notifications.ts#ReplyNotice` for the server and `plugins/web-ui/src/notifications.ts#ReplyNotice` for the browser.

## Files

| File                                       | What it is                                                                                                                                                                                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/notifications/reply-notifications.ts` | When to notify (reply after long work, approval, mention) and the sender that emits the `notify` bus event and calls push. Exports `watchReplyNotices`, `withMentionNotices`, `createNoticeSender`, `fitReplyNotice`, `webNotificationsOn`. |
| `src/notifications/apns.ts`                | APNs delivery: device registry, web-activity suppression, held notices, dead-token cleanup. Exports `createApnsPush`, `APNS_ENVIRONMENTS`, `WEB_ACTIVE_QUIET_MS`.                                                                           |

## Tests

- `test/reply-notifications.test.ts` is the only test of this directory. It needs a Postgres 16+ server at `DATABASE_URL` on which the runner may create databases (`scripts/run-pg-tests.mjs#DATABASE_URL`): run `node scripts/run-pg-tests.mjs test/reply-notifications.test.ts`, or `npm test` for all root tests (`package.json#run-pg-tests.mjs`). It uses the Postgres session store, an in-memory bus, injected APNs `senders` and `now`, and real sleeps.
- It pins: one notice per unread participant with two watchers subscribed; no notice for a read reply, an app-edit chat or an archived fire-and-forget chat; a quick reply stays quiet while an approval and a long run notify; the mention notice shape (title, `seq`, `highSignal`); a dead token is dropped on a 410 `Unregistered`; while web-active a plain notice skips push and a `highSignal` notice is held, then released after the quiet period unless read.
- It asserts the exact APNs payload (`aps.alert`, `sound`, `thread-id`, `sessionId`, `threadRef`); changing the payload fails it.
- Not exercised: the test passes a fixed `desktop` list, so `src/feature-flags.ts#enabledPeople` is not run; it calls `releaseDue` directly, so the sweeper wiring is not run. No test under `test/` or `plugins/*/test` calls the push routes (grep of the checkout for `push/device`, `push/active` and `apns`).

## Traps

- `watchReplyNotices` claims before it sends: `notified_at` is already set when `send` runs, so a failure after the claim is only reported (`src/notifications/reply-notifications.ts#notifications: claim reply notices`) and that notice is not retried.
- `withMentionNotices` replaces only `appendMany`. `append` without a transaction client reaches it through `src/sessions/session-items.ts#this.appendMany`; `append` with a client, `appendDelivery`, `appendCopies` and `appendEdit` insert directly and send no mention notice. The notice is sent after the append returns, is not awaited, and its failure is reported, not thrown (`src/notifications/reply-notifications.ts#notifications: mention`).
- `createNoticeSender` reports and swallows push failures (`src/notifications/reply-notifications.ts#notifications: push notices`), although `send` throws an `AggregateError` when any delivery fails (`src/notifications/apns.ts#AggregateError`).
- `releaseDue` deletes the due held rows even when delivery throws (`src/notifications/apns.ts#deleteMany`). The throw also stops `claimThenBind` before the remaining tenants of that sweep; they wait for the next tick.
- `POST /v1/web/push/active` answers ok without recording anything when APNs is not configured or the caller is impersonating (`src/api/routes/push-devices.ts#markWebActive`). The device routes answer 404 without APNs.
- The iOS app reads `sessionId` and `threadRef` from the push payload (`ios/QM/PushNotifications.swift#threadRef`).
