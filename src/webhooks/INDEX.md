# src/webhooks: inbound webhooks that wake the agent

Covers: `src/webhooks/`

A webhook is a stored trigger (`src/triggers/types.ts#export interface Webhook`): an owner, an `action` (the owner's standing instructions), a verification scheme with a secret, optional payload filters and an optional destination for the reply. An external system POSTs to the webhook's URL; the receiver verifies the request, answers provider handshakes, applies the filters, drops duplicates, records the event and starts an agent turn as the owner. Example: GitHub posts a push event to `/v1/webhooks/incoming/<id>`. `deliver` checks `x-hub-signature-256` against the stored secret, finds no committed fire for `webhook:<id>:<sha256 of body>`, writes a pending event to history and returns 202. In the background it calls `src/triggers/run-trigger.ts#export async function runTrigger` with the wake envelope from `src/wake/wake-envelope.ts#buildWebhookWakeEnvelope`.

## Entry points

- `POST /v1/webhooks/incoming/:id` (`src/api/routes/webhooks.ts#/v1/webhooks/incoming/:id`), a public route whose tenant comes from the webhook id, calls `src/webhooks/webhook-receiver.ts#async deliver(id, req)` with the raw body, the headers and a presented token: the bearer header, else `?token=` (`src/api/routes/webhooks.ts#presentedToken`).
- `src/webhooks/webhook-receiver.ts#createWebhookReceiver`: built once in `src/wiring.ts#createWebhookReceiver(` with the shared trigger deps, the advisory lock and admitted work.
- `src/webhooks/webhook-receiver.ts#async redriveHandedOff`: run every 60 s under the advisory lock `webhook-redrive-sweep` (`src/wiring.ts#webhook-redrive-sweep`). The sweeper starts only in a process with background work enabled (`src/wiring.ts#if (!config.backgroundWorkEnabled) return;`).
- `src/webhooks/webhook-store.ts#createWebhookStore`: built in `src/wiring.ts#createWebhookStore(`. Its callers are the app's webhook methods (`src/api/app-messaging.ts#deps.webhooks.create`), the prompt builder, which lists a scope's enabled webhooks (`src/core/orchestrator/turn-prompt.ts#deps.webhooks?.ownedBy(scopeId)`), and the receiver.
- `src/webhooks/verifiers.ts#getVerifier`: also used by loop ingress (`src/loops/ingress.ts#getVerifier`).
- `src/webhooks/verifiers.ts#WEBHOOK_SCHEMES`: the list the HTTP routes validate against (`src/api/routes/webhooks.ts#isWebhookVerification`) and the agent's webhook tool schema enumerates (`src/agent/agent-tools/control.ts#WEBHOOK_SCHEMES`).
- `src/webhooks/verifiers.ts#hmacHex`: also used by `src/surfaces/generic-chat/protocol.ts#hmacHex`.
- `src/webhooks/webhook-store.ts#invalidWebhookFilters`: also used by `src/api/control-service.ts#validateWebhookPatch`.

## Can and can't

- Seven schemes (`src/webhooks/verifiers.ts#const VERIFIERS`). Every verifier fails without a stored secret.
  - `github`: `x-hub-signature-256` equals `sha256=` plus HMAC-SHA256 of the raw body. An `x-github-event: ping` is answered `pong`.
  - `slack`: `x-slack-signature` over `v0:<timestamp>:<body>`, timestamp within 5 minutes either way. A `url_verification` body is answered with its challenge.
  - `stripe`: `stripe-signature` `t` and any one `v1` over `<t>.<body>`, `t` within 5 minutes either way (`src/webhooks/verifiers.ts#UNIX_TS_TOLERANCE_SECONDS`).
  - `linear`: `linear-signature` is the HMAC of the body, and the body's numeric `webhookTimestamp` is within 60 s either way (`src/webhooks/verifiers.ts#LINEAR_TS_TOLERANCE_MS`).
  - `hmac-sha256`: `x-signature`, hex HMAC of the body, with or without a `sha256=` prefix.
  - `token`: the presented token equals the secret. A bearer header, when present, is the token; `?token=` is read only without one.
  - `standard-webhooks`: the `standardwebhooks` library over the `webhook-id`, `webhook-timestamp` and `webhook-signature` headers.
- `deliver` answers 404 for an unknown or disabled webhook (or a stored scheme with no verifier), 401 when verification fails, 200 with the handshake text, 200 `skipped` when a filter does not match, 200 `duplicate` when the fire key is already committed, otherwise 202 before the turn has run. It never answers 413; the route does, above `src/api/http.ts#MAX_BODY_BYTES`.
- Handshakes are answered only after verification passes, so a GitHub ping or a Slack challenge must be signed.
- One turn per webhook and delivery id. The fire key is `webhook:<id>:<deliveryId>` and `runTrigger` runs it under `src/triggers/run-trigger.ts#deps.idempotency.once(spec.fireKey`. The delivery id is the body's `event_id` for Slack and the body's `id` for Stripe (`src/webhooks/verifiers.ts#signedBodyId`, which falls back to the body hash), the `webhook-id` header for standard-webhooks, and the sha256 of the raw body for the rest, GitHub included. So on those schemes two byte-identical bodies are one delivery: the second is answered `duplicate` while the committed key is retained (`src/idempotency/idempotency-store.ts#DEFAULT_RETENTION_MS`, 14 days; the wiring passes no override).
- Redelivering the same payload cannot re-run a turn that ran and ended with a failed status: that still commits the key. The key is released only when the trigger callback throws.
- Filters are ANDed. Each takes a dotted `path` into the parsed body and passes when the value, as a string, is one of `in`; a missing or null value fails (`src/webhooks/webhook-receiver.ts#passesFilters`). The body is parsed as JSON; a form-encoded body uses its `payload` field as JSON when present, else its fields; anything unparseable is the raw string (`src/webhooks/webhook-receiver.ts#parseBody`).
- The payload shown to the agent and to the security screen is the pretty-printed body, cut so that its XML-escaped form fits 16,000 characters, plus a `…[truncated]` line when cut (`src/webhooks/webhook-receiver.ts#MAX_EVENT_CHARS`, `src/wake/wake-envelope.ts#capForEscaping`).
- The turn runs as the webhook's owner on surface `webhook`, wearing a persona when the owner scope is a persona scope (`src/triggers/run-trigger.ts#export function ownerPersona`). When `runTrigger` reports `authzFailed` (for example `src/triggers/run-trigger.ts#owner is no longer an internal principal`), the receiver disables the webhook and records the reason (`src/webhooks/webhook-receiver.ts#setEnabled(wh.id, false)`).
- When `runTrigger` classes the outcome as a failure it posts `⚠️ Webhook did not complete: …` to the destination, only if there is one and the owner can still deliver there (`src/webhooks/webhook-receiver.ts#errorNotice`, `src/triggers/run-trigger.ts#const sendErrorNotice`).
- A turn that comes back still queued (`src/triggers/run-trigger.ts#res.status === "queued"`), or a dispatch refused because the process has paused admitted work, leaves the event pending (`src/webhooks/webhook-receiver.ts#e instanceof TransientTurnFailure || e instanceof WorkAdmissionClosed`). `redriveHandedOff` takes pending events between 60 s and 24 h old (`src/webhooks/webhook-receiver.ts#REDRIVE_GRACE_MS`, `src/webhooks/webhook-receiver.ts#REDRIVE_MAX_AGE_MS`). It settles one whose fire key is committed or whose webhook is gone or disabled, and dispatches the rest again from the stored payload with the webhook's current `action`. Older pending events are not retried, and neither is one that has dropped out of the 50-event history.
- `create` requires the owner to be the creator (`src/triggers/trigger-store.ts#a trigger's owner must be the person who creates it`), a known scheme with a non-empty secret (`src/webhooks/webhook-store.ts#webhook verification requires a supported scheme and secret`), and filters with a non-empty path and at least one non-empty value (`src/webhooks/webhook-store.ts#every webhook filter requires a path and at least one value`).
- `update` changes only `title`, `action` and `filters` (`src/webhooks/webhook-store.ts#export interface WebhookPatch`); an empty `filters` array removes the filters. The store has no method that changes the scheme, secret, owner or destination, and none that deletes a webhook: it can only be disabled (`src/webhooks/webhook-store.ts#export interface WebhookStore`; a grep of `src`, `plugins`, `cli` and `scripts` finds no other writer of the table and no webhook delete).
- History keeps the 50 newest events per webhook, each payload cut to 16,100 characters (`src/webhooks/webhook-store.ts#.slice(0, 50)`).

## State

- Table `webhooks` (`src/wiring.ts#artifactMap<Webhook>("webhooks"`), a durable Postgres map: one row per webhook, including the secret in clear, `enabled`, `lastFiredAt`, `lastDeliveryId`, `lastError`. Written only through the store; the receiver calls `recordFire` and `setEnabled`.
- Table `webhook_history` (`src/wiring.ts#artifactMap<WebhookHistory>("webhook_history")`): per webhook id, a list of `{ deliveryId, receivedAt, payload, pending? }`. `recordEvent` adds an event, `settleEvent` clears `pending`, `listPendingEvents` feeds the redrive.
- Idempotency keys `webhook:<id>:<deliveryId>` in the shared idempotency store passed in as `deps.idempotency`.
- Advisory locks: `webhook-fire:<fireKey>` around each dispatch (`src/webhooks/webhook-receiver.ts#webhook-fire:`) and `webhook-redrive-sweep` around each redrive pass.
- This directory reads no env vars or settings and keeps no in-process state between calls.

## Already here, don't rebuild

- Signature checks for GitHub, Slack, Stripe, Linear, Standard Webhooks, plain HMAC and a shared token: `src/webhooks/verifiers.ts#getVerifier`. A new scheme is one `Verifier` in `VERIFIERS` plus the union in `src/triggers/types.ts#interface WebhookVerification`; the route check and the tool schema follow from `WEBHOOK_SCHEMES`. The web UI keeps its own copy of the list with labels and guidance text (`plugins/web-ui/src/webhooks.ts#const WEBHOOK_SCHEMES`).
- HMAC-SHA256 hex: `src/webhooks/verifiers.ts#hmacHex`. Constant-time compare: `src/util/crypto.ts#constantTimeEqual`.
- Running a turn as a trigger's owner with authorization, idempotency and reply delivery: `src/triggers/run-trigger.ts#export async function runTrigger`. The receiver adds only verification, filtering, history and redrive.
- Content-addressed creation shared with other triggers: `src/triggers/trigger-store.ts#createDeduped`, `src/triggers/trigger-store.ts#buildTriggerBase`.
- Lookalike: Loop event sources have their own inbound receiver, `src/loops/ingress.ts#async receive(`. It reuses the `slack` and `hmac-sha256` verifiers but not this receiver, store or history.
- Who may create, edit, enable or read a webhook is decided outside this directory (`src/api/control-service.ts#administersWebhook`, `src/api/control-service.ts#applyWebhookEdit`). Redaction of the secret for API responses is `src/api/routes/webhooks.ts#redactWebhook`.

## Files

| File                               | What it is                                                                                                                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/webhooks/verifiers.ts`        | One `Verifier` per scheme (`verify`, `deliveryId`, optional `handshake`). Exports `getVerifier`, `WEBHOOK_SCHEMES`, `hmacHex`, types `Verifier`, `VerifierInput`, `WebhookScheme`.          |
| `src/webhooks/webhook-receiver.ts` | `createWebhookReceiver`: `deliver` (verify, handshake, filter, dedup, record, dispatch) and `redriveHandedOff`. Exports types `WebhookReceiver`, `WebhookReceiverDeps`, `DeliverResult`.    |
| `src/webhooks/webhook-store.ts`    | `createWebhookStore` over the `webhooks` and `webhook_history` maps; `invalidWebhookFilters`; types `WebhookStore`, `CreateWebhookInput`, `WebhookPatch`, `WebhookEvent`, `WebhookHistory`. |

## Tests

- `npm test` runs the root tests against a real Postgres (`scripts/run-pg-tests.mjs#QM_TEST_TEMPLATE_DATABASE`). The store and receiver tests build their stores over Postgres-backed maps (`test/support/test-database.ts#export function testMap`); the verifier tests are pure unit.
- `test/webhook-verifiers.test.ts`: signature rules and replay windows for github, slack, stripe, hmac-sha256 and linear. It pins that delivery ids come from the signed body and ignore sender headers such as `x-github-delivery`.
- `token` and `standard-webhooks` have no verifier unit test; they are covered through the HTTP route in `test/webhook-routes.test.ts`, which also pins the 413 and the 401 reason text.
- `test/webhook-receiver.test.ts`: 202 and one turn as the owner; 401, 404; handshakes, filtered and duplicate deliveries answer 200 with no turn; a deactivated owner disables the webhook; a handed-off run is redriven once. A type-level assertion keeps 413 out of `DeliverResult` (`test/webhook-receiver.test.ts#AssertNo413`).
- `test/webhook-store.test.ts`: an identical `create` returns the same record, re-enabled, with fire state intact; filters are validated; history keeps 50 events with capped payloads.
- `test/webhook-edit.test.ts`: `update` keeps the id and secret. `test/trigger-store.test.ts`: an owner other than `createdBy` is rejected.

## Traps

- `deliver` does not await the turn (`src/webhooks/webhook-receiver.ts#void dispatch(wh, event, deliveryId, fireKey)`). A 202 means recorded, not handled, and not always a new turn: an identical delivery that arrives while the first is still running gets 202, then stops at the fire lock or the idempotency claim.
- A webhook's id is a hash of owner, scope, action, verification (secret included), filters, destination and title at creation (`src/webhooks/webhook-store.ts#const contentId`). An identical `create` returns the existing row and re-enables it if disabled. `update` keeps the id, so after an edit the id no longer matches the content.
- `Verifier.verify` returns `true`, `false` or a reason string; only `true` passes. `token` and `standard-webhooks` return reasons, which the route puts in the 401 body.
- `verify` can throw: the `standard-webhooks` verifier builds the library object from the secret outside its `try` and rethrows anything that is not a `WebhookVerificationError`. `create` calls `verify` once with an empty request and turns a throw into `<scheme> cannot use this secret` (`src/webhooks/webhook-store.ts#cannot use this secret`).
- `update` validates nothing; the checks on a patch are in `src/api/control-service.ts#validateWebhookPatch` and the route.
- `lastError` is not only errors: the receiver stores any note `runTrigger` returns (`src/webhooks/webhook-receiver.ts#outcome.note ? { error: outcome.note }`), including `src/triggers/run-trigger.ts#produced no reply` and the waiting-on-approval note. A fire with no note clears it.
- The fire key is also the turn's thread ref (`src/triggers/run-trigger.ts#spec.threadRef ?? spec.fireKey`), and the app rebuilds that string by hand to link history events to sessions (`src/api/app-messaging.ts#const threadRef = (deliveryId: string)`). Changing the key format breaks that link.
- Handshakes, filtered-out deliveries, duplicates and failed verifications are not written to history; only deliveries that will fire are.
- `recordEvent` ignores an event whose `deliveryId` is already in history, keeping the first payload, timestamp and `pending` state (`src/webhooks/webhook-store.ts#value.events.some((e) => e.deliveryId === event.deliveryId)`).
- When `runTrigger` returns neither `ran` nor `authzFailed` (another holder has the fire key), or the fire lock is taken, the event stays pending; a later redrive settles it once the key is committed (`src/webhooks/webhook-receiver.ts#if (!outcome.ran && !outcome.authzFailed) return`).
- `redriveHandedOff` runs once per tenant that has history rows (`src/webhooks/webhook-store.ts#claimHistoryTenants`) and reads every history row of that tenant (`src/webhooks/webhook-store.ts#history.entries()`). Its return value counts dispatches started, not turns finished.
- The web UI's guidance text restates the Slack and Linear time windows (`plugins/web-ui/src/webhooks.ts#const WEBHOOK_SCHEMES`); changing the constants here does not change that text.
