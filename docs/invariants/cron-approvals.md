# Invariants: crons, approvals, idempotency, webhooks

Checked against main `03346a7`. Tests live in `test/invariants/cron-approvals-*.test.ts`:
`*-proofs` pass on main, while `*-scheduler` and `*-webhooks` are counterexamples that fail on main.

| ID  | Invariant                                                                | Verdict                    | Severity |
| --- | ------------------------------------------------------------------------ | -------------------------- | -------- |
| C1  | After downtime, a calendar cron fires at most once for the missed window | COUNTEREXAMPLE             | medium   |
| W1  | A verified webhook request is never accepted twice (replay rejection)    | COUNTEREXAMPLE             | medium   |
| W2  | Every distinct authentic webhook delivery fires (at least once)          | COUNTEREXAMPLE             | medium   |
| I1  | `IdempotencyStore.once` runs `fn` at most once per key across instances  | COUNTEREXAMPLE             | low      |
| D1  | A daily calendar cron fires exactly once per local date across DST       | PROVED (exhaustive)        | n/a      |
| S1  | A cron slot is claimed at most once, and stale slots never claim         | PROVED (argument + stress) | n/a      |
| A1  | An approval card is decided at most once (approve/deny/withdraw race)    | PROVED (argument + stress) | n/a      |
| A2  | An approved card executes only the exact approved call                   | PROVED (argument)          | n/a      |
| A3  | The `x-approved-action` header authorises the approved request once      | UNPROVEN                   | low      |

## C1: calendar crons replay every missed slot after downtime

- **Location:** `src/cron/cron-store.ts` `markFired()` (interval path) and `claimSlot()` (queue path). Both advance a calendar schedule with `advanceNextFireAt(schedule, scheduledAt)`, measured from the missed slot, not from now.
- **Trace:** a daily `0 9 * * *` (Pacific) cron, with the scheduler down from Friday 08:00 to Monday 10:00 PT. Tick 1 fires Friday's slot and sets `nextFireAt` to Saturday 09:00, which is already past. Ticks 2, 3 and 4, one second apart, fire Saturday, Sunday and Monday. Result: four daily digests within four seconds. An every-minute calendar cron that was down for an hour would replay 60 fires. `everyMs` crons are unaffected because they advance from `at`.
- **Evidence:** `C1` in `cron-approvals-scheduler.test.ts` gets 4 fires and expects 1.
- **Fix direction:** advance from `max(scheduledAt, now)`, i.e. `nextCalendarFireAfter(schedule, at)`. The fire key is still the scheduled instant.

## W1: signed webhook replay accepted after 14 days

- **Location:** `src/webhooks/verifiers.ts` (`github`, `hmac-sha256` and `token`). None of these schemes signs a timestamp. `deliveryId` is `sha256(body)`. In `webhook-receiver.ts`, `deliver()` dedupes only through `idempotency.committed()`, and `idempotency-store.ts` prunes those keys after 14 days.
- **Trace:** on day 0 a signed push is accepted and the turn runs. Someone holding the captured request (a log, a proxy, a leaked payload archive) resends it byte for byte on day 15. The signature is still valid and the key has been pruned, so the server returns 202 and the task runs again with the old payload.
- **Evidence:** `W1` in `cron-approvals-webhooks.test.ts`.
- **Fix direction:** keep webhook dedupe keys permanently, or for the lifetime of the webhook. For GitHub, also key on the `X-GitHub-Delivery` header. Slack, Stripe, Linear and Standard Webhooks are already bounded by a signed timestamp window.

## W2: identical-body deliveries are silently dropped for 14 days

- **Location:** the same `deliveryId = sha256(rawBody)` for `token`, `hmac-sha256` and `github`.
- **Trace:** a token-scheme sender posts `{"event":"site_down"}` at 09:00 and posts the same body again at 15:00. The second delivery gets `200 duplicate`, and no turn runs for the next 14 days. Senders that cannot sign (the reason the token scheme exists) often send fixed payloads.
- **Evidence:** `W2`.
- **Tension with W1:** body-hash dedupe is both too weak (it expires) and too strong (it merges distinct events). A real delivery id is needed. For token and HMAC schemes with no id, dedupe should cover only a short retry window, and the replay risk should be documented instead.

## I1: `IdempotencyStore.once` is only in-process exclusive

- **Location:** `src/idempotency/idempotency-store.ts` `once()`. The only guard against concurrency is a local `inflight` Set, and the durable row is written after `fn` finishes.
- **Trace:** instances A and B call `once(k)` at the same time. Both see `committed = false` and both run `fn`.
- **Impact today:** cron fires are serialised by the `cron-lifecycle:<id>` advisory lock, and turn and delivery enqueues carry `idempotencyKey = fireKey`, which dedupes at the run and delivery level. Low severity, but the store name promises more than it delivers. `webhook-receiver.deliver` has no cross-instance lock, so two simultaneous identical deliveries both pass `committed()` and depend only on run dedupe.
- **Evidence:** `I1`.

## D1: DST correctness of daily calendar crons (PROVED)

- **Location:** `src/cron/schedule.ts` (`normalizeSchedule`, `advanceNextFireAt`, croner in the cron's zone).
- **Statement:** `M H * * *` fires exactly once per local date with no skipped dates. When H:M falls in the spring-forward gap, it fires once, shifted forward by at most 60 minutes. When H:M occurs twice at fall-back, it fires once.
- **Evidence:** exhaustive check over 7 zones (LA, NY, London, Sydney, Lord Howe with its 30-minute shift, Santiago with a midnight transition, Kolkata), 10 wall times concentrated around 00:00–03:00, and every day of 2026–2027.
- **Side observation (not flagged):** an hourly `0 * * * *` in LA skips the repeated 01:00 PST hour at fall-back (01:00 PDT, then 02:00 PST). This matches Vixie cron.

## S1: slot claims are at-most-once (PROVED)

- **Location:** `cron-store.ts` `claimSlot()`. It does a compare-and-set of `recoverNextFireAt(...) === slot` inside `DurableMap.update` (`SELECT … FOR UPDATE` plus `UPDATE` in one transaction).
- **Argument:** the row lock serialises transforms. The winner moves `nextFireAt` strictly past the slot: `advanceNextFireAt` is strictly increasing by D1 for calendar schedules and because `everyMs > 0` for interval schedules. Every later transform therefore fails the compare.
- **Evidence:** a stress test with 24 concurrent claims gets exactly one winner, and stale or consumed slots are refused.
- **Caveat:** C1 shows that "the next slot" can itself be stale.

## A1: approvals decide at most once (PROVED)

- **Location:** `approvals.ts` `recordApprovalDecision()` and `withdrawCallApprovals()`. Both gate on `pending.take(id)`, which is `DELETE … RETURNING`.
- **Argument:** under READ COMMITTED, concurrent deleters block on the row lock. After the winner commits, the others re-evaluate and get zero rows. So the outcome is exactly one of approve, deny or withdraw. A withdrawn card cannot run, because `take` returns null and the approval is refused as already decided. If writing the decision fails and the recheck finds no decision, the card is put back, so it is not lost.
- **Evidence:** a stress test with 12 concurrent takes per round over 10 rounds always has exactly one winner.

## A2: the executed call equals the approved call (PROVED, argument)

`requestId = hash(sessionId, command, approvalKey)`, where `approvalKey = hash(tool, canonicalJson(params))` (`approval-id.ts`, `action-approval.ts`). A record stored under a given `requestId` therefore fixes the call's tool and input, up to a hash collision. `resolveLiveApproval` executes `record.call` from that record. On the API side, `actionApproved` requires `canonicalJson(approved.input) === canonicalJson(request)`.

## A3: the `x-approved-action` header window (UNPROVEN)

`approvedCallRunning()` authorises any request matching the approved input while the approved ToolCall has started but has no ToolResult. Nothing consumes it, so a second identical request from the same run during that window would also pass. Exploiting this needs the same `runId` capability token, knowledge of the `requestId`, and concurrent execution inside the replay window. No end-to-end path was constructed.
