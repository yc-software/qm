# src/wake: routing a message that meets a live turn, the wake envelope, the engaged-session sweep

Covers: `src/wake/`

Three independent pieces. (1) `routeIncoming` is a pure decision for a message that arrives while a run is live in its conversation: give it its own turn (a new run is enqueued), steer it (it goes to the running turn as a `steer` signal), abort the live work, or drop it. Its `LiveTurn` argument describes one live run, or has `kind: "descendants"` when only subagent runs under the session are live. The callers find the live runs and act on the answer; nothing here touches a store. (2) The wake envelope is the `<wake …>` text given to the agent as turn input when a channel message, a webhook, a background-job monitor or a new connection wakes it. (3) The engaged registry is an in-memory set of (tenant, thread) pairs, and the wake sweep is a leased timer that visits each pair inside its tenant. Example: a second person writes in a channel thread while the agent works there on someone's request, both on the `company` model account, no Queue preference; `routeIncoming` returns `{ kind: "steer" }` and intake sends the live run a `steer` signal.

## Entry points

- `src/wake/route-incoming.ts#routeIncoming`. Three callers: turn intake, once per candidate from `src/api/app-turn.ts#liveTurnsFor` (`src/api/app-turn.ts#routeIncoming(incoming, candidate.turn, prefs)`); a signal posted to a run (`src/api/app-turn.ts#async signalRun(`), always with `midTurn: "steer"`; an ambient batch looking for a live ambient worker run to join (`src/api/app-ambient.ts#steerIntoLiveAmbientRun`), with origin `ambient`, account `company` and `midTurn: "steer"`.
- `src/wake/route-incoming.ts#liveTurnOf` builds the `LiveTurn` for a `Run`. Intake also calls `mayMeetLiveTurn` and `stopsLiveWork` directly: to decide whether to look for live work at all, to let a stop past the unshared-app refusal, and to decide whether to look for live subagents.
- `src/wake/wake-envelope.ts#buildWakeEnvelope`: channel wakes. `reason: "ambient"` from `src/api/app-ambient.ts#startAmbientWorker`, `reason: "addressed"` from `src/api/app-ambient.ts#addressedWakeText`.
- `src/wake/wake-envelope.ts#buildEventWakeEnvelope`: the generic builder under the other two. Direct callers: `src/monitors/monitor-poller.ts#renderEvent` (`reason="monitor"`) and `src/connectors/connection-wake.ts#connectionWakeText` (`reason="connection"`).
- `src/wake/wake-envelope.ts#buildWebhookWakeEnvelope`: called by `src/webhooks/webhook-receiver.ts#buildEvent`.
- `src/wake/wake-envelope.ts#recentMessagesBlock`: used inside `buildWakeEnvelope`, and in the ambient judge's prompt (`src/surface-cache/ambient-judge.ts#renderAmbientPrompt`).
- `src/wake/sweep.ts#createWakeSweep`: built at `src/wiring.ts#createWakeSweep(`, started in `src/wiring.ts#startBackground`.
- `src/wake/engaged-registry.ts#createEngagedRegistry`: built at `src/wiring.ts#createEngagedRegistry()` and handed to the app as the optional dependency `src/api/app-types.ts#engaged?: EngagedRegistry`. `engage` runs at `src/api/app-turn.ts#deps.engaged?.engage`, after a run is enqueued for a turn that is `src/api/app-turn.ts#const spineRouted`: not an approval, not an external-audience request, and accepted by `src/api/app-ambient.ts#shouldRouteToSpine` (surface other than `web`, not a DM, origin `human` or `ambient`). `settle` runs when a run ends and its thread has no other pending or running run (`src/wiring.ts#wake: settle on terminal`), and in the sweep.

## Can and can't

`src/wake/route-incoming.ts#routeIncoming` applies these in order; the first match wins:

1. `routed`, or an origin other than `human` or `ambient`: own turn, `not-mid-turn` (`src/wake/route-incoming.ts#mayMeetLiveTurn`). Intake sets `routed` for approvals, spawned requests and replays (`src/api/app-turn.ts#routed: Boolean(req.approval || req.spawned || replay)`).
2. No live turn: own turn, `nothing-live`. Same non-empty `dedupKey` as the live run: own turn, `duplicate`.
3. Stop: `abort`. A stop is the whole text `stop`, any case, optionally ending in `.` or `!`, optionally after `@<selfHandle>` and whitespace (`src/wake/route-incoming.ts#isHalt`). A `human` stop always aborts. An `ambient` (overheard) stop aborts only when its sender started the live work, compared with `samePerson` (`src/wake/route-incoming.ts#stopsLiveWork`). A bot's stop aborts only a live run that is itself a bot's (`src/wake/route-incoming.ts#botIntoPersonsWork`).
4. Only descendants live: own turn, `only-subagents-live`.
5. Blank text and no files: `drop`.
6. A person's message into a bot's run: own turn, `bot-turn`, unless that run already handles this message.
7. Different model account: own turn, `account`. Steering needs a defined `modelAccount` equal to the live run's, and either that account is `company` or the sender's `actorId` equals the run's (`src/wake/route-incoming.ts#sameAccount`). `liveTurnOf` reads a run with no `modelAccount` as `company`.
8. A bot's message into a run that is not a bot's: own turn, `bot-message`.
9. Unless the live run already handles this message (`handlesThisMessage`): a person's message into a live `automation` run is its own turn unless `prefs.midTurn` is `"steer"` (`automation-live`); a `human` message into a live run of origin `ambient` is its own turn whatever `midTurn` says (`unprompted-live`); `midTurn: "queue"` is its own turn (`queue-preference`).
10. Otherwise `steer`.

Envelope:

- `src/wake/wake-envelope.ts#buildEventWakeEnvelope` escapes `reason`, `surface`, attribute values, `why`, the standing orders, the event note and payload, and `instructions`. `sections` lines are inserted as given, so the caller escapes them; `recentMessagesBlock` output is already escaped.
- Extra attribute keys must match `^[a-z][a-z0-9-]*$` and can't be `reason`, `surface` or `at`; otherwise it throws (`src/wake/wake-envelope.ts#invalid wake attribute key`).
- `buildWakeEnvelope` types `reason` as `"ambient"` or `"addressed"` only (`src/wake/wake-envelope.ts#WakeEnvelopeOpts`); other reasons go through `buildEventWakeEnvelope`. It omits `<standing-orders>` when `orders` is blank and `<addressed-messages>` when none are passed; `<recent-messages>` is always present, with `<none/>` when empty.

Sweep:

- A timer pass runs inside `leaderLease.hold("wake:sweep", …)` (`src/wake/sweep.ts#runPass`) and calls `source.sweepSession` for each engaged session inside `withTenant(tenantId, …)`. A pass yields `{ swept, fresh }`: sessions visited, and the sum of what `sweepSession` returned.
- What a visit does is the caller's choice. In `src/wiring.ts#sweepSession`, a session with no pending or running run gets `src/wiring.ts#pokeReaper()` and is settled; a session that has one is left engaged.

## State

- The engaged map (`src/wake/engaged-registry.ts#createEngagedRegistry`): in memory, one per built app, keyed by tenant and thread. Not durable: empty after a restart and not shared between processes.
- One timer per `createWakeSweep` (`src/util/sweeper.ts#createSweeper`, label `wake-sweep`). Wiring sets the interval to `config.reaperIntervalMs` (`src/config.ts#REAPER_INTERVAL_MS`) and starts it only in `startBackground`, which is skipped when background work is off (`src/wiring.ts#if (!config.backgroundWorkEnabled) return`).
- Lease key `wake:sweep` (`src/wake/sweep.ts#SWEEP_LEASE_KEY`). In wiring the lease is a Postgres advisory lock (`src/persistence/leader-lease.ts#pg_try_advisory_lock`).
- `src/wake/route-incoming.ts` and `src/wake/wake-envelope.ts` hold no state. Nothing here reads an env var or owns a table.

## Already here, don't rebuild

- A new wake source: call `buildEventWakeEnvelope` with its own `reason`, `attrs`, `orders` and `event`. `buildWebhookWakeEnvelope` and `src/monitors/monitor-poller.ts#renderEvent` are examples.
- Capping untrusted text before it goes into an envelope: `src/wake/wake-envelope.ts#capForEscaping` returns a head or tail slice whose escaped length is at most `maxChars`. Used with `src/monitors/monitor-poller.ts#MAX_EVENT_CHARS` (tail) and `src/webhooks/webhook-receiver.ts#MAX_EVENT_CHARS` (head).
- A block of overheard messages: `recentMessagesBlock`. The `<message …>` tags and their escaping come from `src/util/message-tag.ts#messageTag`.
- Lookalike: the subagent-mail wake is not built here. `src/sessions/subagent-mail.ts#renderSubagentMail` writes its own `<wake reason="subagent" …>` text, with a `sessionId` attribute that `buildEventWakeEnvelope` would reject, and the web UI matches that form (`plugins/web-ui/src/core-bridge.ts#SUBAGENT_MAIL_RE`).
- Lookalike: `plugins/web-ui/src/working-dot.ts#liveTurnOf` is an unrelated browser function with the same name as `src/wake/route-incoming.ts#liveTurnOf`.

## Files

| File                           | What it is                                                                                                                                                                               |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/wake/engaged-registry.ts` | In-memory set of engaged (tenant, thread) pairs. Exports `createEngagedRegistry`, types `EngagedRegistry`, `EngagedSession`.                                                             |
| `src/wake/route-incoming.ts`   | The mid-turn routing decision. Exports `routeIncoming`, `liveTurnOf`, `mayMeetLiveTurn`, `stopsLiveWork`, `isHalt`, types `Incoming`, `LiveTurn`, `IncomingPrefs`, `IncomingRoute`.      |
| `src/wake/sweep.ts`            | Leased periodic pass over engaged sessions. Exports `createWakeSweep`, types `SweepSource`, `WakeSweep`, `WakeSweepOptions`.                                                             |
| `src/wake/wake-envelope.ts`    | Builders for the `<wake>` turn input. Exports `buildEventWakeEnvelope`, `buildWakeEnvelope`, `buildWebhookWakeEnvelope`, `recentMessagesBlock`, `capForEscaping` and their option types. |

## Tests

- `npm test` runs `node scripts/run-pg-tests.mjs test/*.test.ts` and needs a Postgres server it may create databases on (`scripts/run-pg-tests.mjs#DATABASE_URL`). The same script takes single files as arguments.
- `test/route-incoming.test.ts`: no database. Pins the route and reason for each rule above, and what `isHalt` accepts.
- `test/wake-envelope.test.ts`: no database. Compares the whole ambient and webhook envelope text, so a change to wording, attribute order or indentation fails it; also pins escaping and the trigger marker.
- `test/wake-sweep.test.ts`: each engaged session is swept inside its own tenant; `{ swept, fresh }`; the registry. It calls only `sweep()`; `start()` and the leased `runPass` have no direct test (grep of `test/` for `createWakeSweep`). It needs the database only because `test/support/single-process.ts#singleProcessDeps` creates Postgres-backed maps.
- `test/tenant-caches.test.ts`: the registry keeps the same thread apart per tenant.
- `test/wake-steering.test.ts`: the routing end to end through the app's `turn` and `signalRun` (`test/support/build-app.ts#buildApp`).
- Envelope text is also asserted by the callers' tests: `test/webhook-receiver.test.ts`, `test/monitor-poller.test.ts`, `test/connection-wake.test.ts`, `test/surface-spine-routing.test.ts`.

## Traps

- `routeIncoming` does not deduplicate. For a repeated `dedupKey` it answers own turn with reason `duplicate`, and the enqueue does the dedup.
- The stop check runs after rule 1 and before the empty, bot and account rules. A stop from another model account still aborts; a `routed` stop, or one with origin `automation` or `direct`, is an ordinary own turn.
- Intake builds the `descendants` candidate only for a stop-shaped message when no run is live in the thread (`src/api/app-turn.ts#liveTurnsFor`), so there `only-subagents-live` is reached only by a stop that did not qualify to abort.
- Only intake passes `selfHandle` (from `gatewayContext.botHandle`); `signalRun` and the ambient caller do not, so `@name stop` is not a stop there.
- The starter test for an overheard stop uses `samePerson` (folded, link-aware ids). The owner test for a personal model account in `sameAccount` is a plain `===` on `actorId`.
- The ambient judge's worker run has origin `automation`, not `ambient` (`src/api/app-ambient.ts#kind: "automation"`). Origin `ambient` is an unprompted surface turn (`src/surfaces/turn-driver.ts#turnOrigin`). A person's message into the worker therefore meets `automation-live`, not `unprompted-live`.
- In `addressedMessages` only the last message gets `trigger="true"`; the messages' own `trigger` flags are ignored there. Recent messages keep theirs.
- The text of `recentMessagesBlock` is also part of the ambient judge's prompt, so editing its note changes that prompt.
- `sweep()` has no per-session catch. One rejected `sweepSession`, or a `tenantId` that is not a lowercase uuid (`withTenant` throws), rejects the pass and skips the remaining sessions. On the timer path the sweeper reports it and the timer keeps running (`src/util/sweeper.ts#sweep failed`). `test/wake-sweep.test.ts` asserts the rejection under a title that says the error is caught.
- `WakeSweep.sweep` is the bare pass without the lease. Only tests call it; `src/wiring.ts` calls only `start` and `stop` (grep of the whole checkout for `wakeSweep` and `createWakeSweep`).
- The lease is shared across processes but the registry is not. A process that does not win `wake:sweep` skips its pass over its own registry for that tick (`src/persistence/leader-lease.ts#if (!won) return null`).
- `settle` on run end fires only in the process whose run store made the run terminal (`src/runs/postgres-run-store.ts#terminalListeners`). A session engaged by intake in another process leaves that process's registry only through that process's own sweep, which never starts where background work is off.
- `isHalt` is exported, but its only callers are `stopsLiveWork` in the same file and `test/route-incoming.test.ts` (grep of the whole checkout).
