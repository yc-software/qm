# src/monitors: watches that wake a conversation when a background job has news

Covers: `src/monitors/`

A monitor (the model calls it a watch) ties one running background job to one conversation thread. The model arms it with the `background` tool's `watch` action, and the turn's broker stores a `Monitor` row. A poller then reads the job's output past the row's cursor on a timer and starts a turn in that thread, through `src/triggers/run-trigger.ts#runTrigger` with surface `monitor`, when there is new output, the job exited, the watch expired, the job is gone, or nothing has happened for a while. Example: the model starts a long build and watches it with pattern `ERROR|^done`. Each poll keeps only the lines that match; the wake carries those lines and the `instructions` the model gave when it armed the watch. This directory does not start or stop jobs; `src/connectors/background-exec-broker.ts#createBackgroundBroker` does.

## Entry points

- Model tool: the `background` tool's `watch` and `unwatch` actions (`src/agent/agent-tools/computer.ts#tc.backgroundWatch`) call `src/tools/primitives.ts#backgroundWatch`, which calls the turn's broker.
- `src/monitors/monitor-broker.ts#createMonitorBroker`: built once per turn in `src/core/orchestrator/turn-tools.ts#createMonitorBroker`, only when the turn has a monitor store, a process registry and a sandbox with process sessions (`src/sandbox/sandbox.ts#supportsProcessSessions`). Without a broker both actions fail with `src/tools/primitives.ts#WATCH_UNAVAILABLE_MESSAGE`.
- `src/monitors/monitor-poller.ts#createMonitorPoller`: built in `src/wiring.ts#createMonitorPoller` under the same process-registry and process-session conditions, started at `MONITOR_POLL_MS` (default 10 s, `src/config.ts#MONITOR_POLL_MS`). `tick(now?)` is one pass over all enabled monitors; tests call it directly.
- `src/monitors/monitor-store.ts#createMonitorStore`: built in `src/wiring.ts#createMonitorStore` over the table `monitors`.
- `src/monitors/monitor-store.ts#deleteDefunct`: run when background work starts and every 24 h by `src/wiring.ts#monitorRetentionSweeper`, under the lease `monitor:retention:sweep`.
- `src/monitors/monitor-store.ts#armedWatches`: the enabled, unexpired watches of a set of threads. Called by `src/sessions/session-work.ts#armedWatches` and `src/sessions/subagent-mail.ts#pendingWork`.
- `src/monitors/monitor-store.ts#finalWakeMonitorId`: returns the monitor id when a fire key is a watch's last wake (`exit`, `expired`, `lost`). Called by `src/sessions/subagent-mail.ts#finalWakeMonitorId`.
- Other readers of the store: `src/core/orchestrator/turn-prompt.ts#deps.monitors?.ownedBy(scopeId)` (live watches listed in the turn prompt) and `src/api/app-sessions.ts#deps.monitors?.enabled()` (per-session watch counts and the session background view).

## Can and can't

- Can: watch with optional `instructions` (replayed in every wake), `pattern` and `sinceCursor` (`src/monitors/monitor-broker.ts#MonitorBroker`).
- Can't watch a process that the registry does not have, whose `scopeId` differs from the broker's, or whose kind is not `background` (`src/monitors/monitor-broker.ts#no such background job to watch`). The turn passes its memory scope as the broker's `scopeId` and its own scope as `ownerScopeId` (`src/core/orchestrator/turn-tools.ts#scopeId: memoryScopeId`).
- In a bot actor's turn, `watch` refuses a job on a computer the bot may not use (`src/monitors/monitor-broker.ts#assertComputerUsable`, supplied as `src/core/orchestrator/sandboxes.ts#assertDefaultUsable`). A person's turn has no such check.
- A job the registry no longer lists as `running` gets no monitor: `watch` returns its status, exit code and the last 4 KiB of output (`src/monitors/monitor-broker.ts#WATCH_COMPLETED_TAIL_BYTES`).
- A pattern is not a regular expression. It is 1 to 256 characters of literal alternatives separated by `|`; each may start with `^` and end with `$`. Any of `\ [ ] ( ) { } * + ?` or a backquote is rejected; `.` is a literal. Matching is per line and case-sensitive: substring, or prefix, suffix or whole line when anchored (`src/monitors/monitor-broker.ts#compileMonitorPattern`).
- Watching the same job again from the same thread, by the same owner and the same person-or-bot status, updates the existing enabled monitor with only the options passed and returns `reattached: true`; `expiresAt` is not extended (`src/monitors/monitor-broker.ts#reattached: true`). Another person, or a bot versus a person, gets a separate monitor, and each wakes the thread.
- `unwatch` answers `removed: false` for an unknown monitor or one in another owner scope. Inside the scope, a person's turn removes a monitor they own or one owned by a system actor (`src/types.ts#isSystemActor`); a bot actor's turn removes only a bot-armed monitor with the same owner; anything else is `notYours` (`src/monitors/monitor-broker.ts#notYours`, `src/auth/capability-token.ts#personOrOwningBot`).
- A watch expires 5 minutes after the job's `expiresAt` at the time it was armed (`src/monitors/monitor-broker.ts#EXPIRY_GRACE_MS`). Exit, expiry and loss each send one last wake and disable the monitor.
- Polling runs only in a process with background work on (`BACKGROUND_WORK_ENABLED`, default on, `src/wiring.ts#backgroundWorkEnabled`), and a tick does nothing unless it wins the lease `monitor:poller:tick` (`src/monitors/monitor-poller.ts#TICK_LEASE_KEY`, `src/persistence/leader-lease.ts#pg_try_advisory_lock`). A tick that starts while the previous one still runs in the same process is also a no-op (`src/persistence/leader-lease.ts#held.has(key)`). The broker does not check that a poller is running.
- Output wakes come at most once per 60 s per monitor; output held back stays behind the cursor and rides the next wake. Exit and expiry wakes are not delayed (`src/monitors/monitor-poller.ts#DEFAULT_MIN_FIRE_INTERVAL_MS`).
- One tick fires at most 20 wakes across all tenants, oldest monitor first; the rest are not polled until the next tick (`src/monitors/monitor-poller.ts#maxFiresPerTick`).
- Each poll is one read of at most 64 KiB (`src/monitors/monitor-poller.ts#MAX_READ_BYTES`). The output in a wake is the tail that fits 16,000 characters after XML escaping, marked `…[truncated]` when cut (`src/monitors/monitor-poller.ts#MAX_EVENT_CHARS`, `src/wake/wake-envelope.ts#capForEscaping`).
- With nothing to report for `MONITOR_HEARTBEAT_SEC` (default 180, `src/config.ts#MONITOR_HEARTBEAT_SEC`) since the last wake or since arming, the poller sends a `quiet` wake that tells the model to finish silently unless something matters. It carries the last 4,096 characters read in that poll, unfiltered by the pattern. A value of 0 or less turns it off (`src/monitors/monitor-poller.ts#heartbeatMs > 0`).
- A bot-armed monitor is polled only while that bot may still use the job's computer; otherwise it is disabled with the reason in `lastError` (`src/monitors/monitor-poller.ts#assertBotMayUseComputer`).
- No wake runs when `runTrigger` refuses the owner, for example `src/triggers/run-trigger.ts#owner is no longer an internal principal`; the monitor is disabled and `lastError` is not written (`src/monitors/monitor-poller.ts#authzFailed`).
- The tests are the only callers that set `graceMs` and `minFireIntervalMs`, and nothing sets `maxFiresPerTick` or `now` (grep of `src`, `scripts`, `test`, `plugins`, `cli`): a built app always uses 5 min, 60 s and 20.

## State

- Table `monitors` (`db/schema.sql#CREATE TABLE public.monitors`), durable, one JSON `Monitor` per watch and tenant (`src/triggers/types.ts#Monitor`): owner, `ownerScopeId`, `botActor`, `destination`, `threadRef`, `processId`, `command`, `purpose`, `instructions`, `pattern`, `cursor` (the output offset `readProcess` last returned), `tail` (a held-back partial line), `expiresAt`, `enabled`, `lastFiredAt`, `lastError`. The broker creates, updates and deletes rows. The poller advances `cursor` and `tail`, sets `lastFiredAt`, records errors and disables.
- Retention deletes a disabled row 7 days after the latest of its `expiresAt`, `lastFiredAt` and `createdAt` (`src/monitors/monitor-store.ts#DEFUNCT_MONITOR_GRACE_MS`, `src/monitors/monitor-store.ts#lastActivityAt`). It never deletes an enabled row.
- Fire keys given to `runTrigger`: `monitor:<id>:<cursor>` for output, and `monitor:<id>:exit`, `:expired`, `:lost`, `:quiet:<since>` (`src/monitors/monitor-poller.ts#fireKey`). A key runs once (`src/idempotency/idempotency-store.ts#once`); the repeat of a finished key only advances the monitor, and a key still running elsewhere leaves it untouched until the next tick.
- In memory, per tick only: one sandbox handle per tenant and computer, torn down with `keepWarm` when the tick ends (`src/monitors/monitor-poller.ts#keepWarm`).

## Already here, don't rebuild

- Safe literal line matcher for user-supplied patterns: `src/monitors/monitor-broker.ts#compileMonitorPattern`.
- Reading a job's output to its end while keeping only the last N bytes: `src/monitors/monitor-broker.ts#readBackgroundOutputTail`.
- "Does this thread still have a live watch": `src/monitors/monitor-store.ts#armedWatches`.
- Lookalikes on the store: `list()` returns every monitor of the current tenant, enabled or not; `enabled()` only the enabled ones; `src/monitors/monitor-store.ts#claimEnabled` the enabled ones of every tenant that `db/schema.sql#claim_monitors_tenants` returns, each tagged with `tenantId`. The poller uses `claimEnabled`.
- Lookalike brokers: the monitor broker only arms and removes watches; `src/connectors/background-exec-broker.ts#createBackgroundBroker` starts, polls and stops the jobs.
- The wake text is built with `src/wake/wake-envelope.ts#buildEventWakeEnvelope`, which XML-escapes the job output; the same output is passed to `runTrigger` as `securityScreenData` (`src/monitors/monitor-poller.ts#renderEvent`).
- Shared trigger fields and the owner-must-be-creator rule come from `src/triggers/trigger-store.ts#buildTriggerBase` and `src/triggers/trigger-store.ts#assertNoEscalation`.

## Files

| File                             | What it is                                                                                                                                                                                |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/monitors/monitor-broker.ts` | Per-turn `watch` and `unwatch`, the pattern compiler and the output-tail reader. Exports `createMonitorBroker`, `compileMonitorPattern`, `readBackgroundOutputTail` and the result types. |
| `src/monitors/monitor-poller.ts` | The polling loop: reads output, picks the event, renders the wake, fires the trigger, then advances or disables the monitor. Exports `createMonitorPoller`.                               |
| `src/monitors/monitor-store.ts`  | `Monitor` rows over a durable map, retention delete, and the helpers `armedWatches` and `finalWakeMonitorId`. Exports `createMonitorStore`.                                               |

## Tests

- Run with `npm test`, or one file with `node scripts/run-pg-tests.mjs test/monitor-poller.test.ts`. They need a real Postgres (`scripts/run-pg-tests.mjs#QM_TEST_TEMPLATE_DATABASE`) and nothing else: the sandbox is a fake, `run` is stubbed, and time is passed as `tick(now)`.
- `test/monitor-poller.test.ts`: one `monitor` turn per output, exit, expiry or loss; pattern filtering and held-back lines; heartbeat; debounce; dedupe by fire key; unwatch races; a non-leader does not poll; a deactivated owner disarms the watch.
- `test/monitor-broker.test.ts`: a watch inherits owner, scope, thread and destination; reattach; separate monitors for other people and bots; exited jobs return a tail unarmed; unsafe patterns are rejected; who may unwatch.
- `test/monitor-store.test.ts`: `advance`, `setEnabled`, `recordError`; `deleteDefunct` removes only disabled monitors past seven days and spares one re-enabled mid-scan.
- `test/tenant-background-loops.test.ts`: with two tenants, claims, polls and sandbox teardown bind the owning tenant.
- `test/bot-trigger-turns.test.ts` and `test/swarm-bot-computers.test.ts`: a watch armed in a bot's turn fires as bot work, and the bot loses a swarm's watches once a person uses its computers.
- `test/monitor-poller.test.ts` asserts on wake wording (`watching background job`, `exited with code`, `watch on it expired`, `no longer on your computer`, the `<wake reason="monitor" surface="monitor" process-id=` opening) and on fire-key strings. Rewording `src/monitors/monitor-poller.ts#describeEvent` or changing the key format fails it.
- `scripts/monitor-smoke.ts` (`npm run smoke:monitor`) drives a real job on a Sprites sandbox and needs `DATABASE_URL` and `SPRITES_TOKEN`. No workflow runs it (grep of `.github`).
- Every test that builds a poller uses a no-op or stubbed lease (`test/support/single-process.ts#createNoopLeaderLease`), so `tick` under the Postgres lease has no test; the lease itself is covered by `test/leader-lease.test.ts`.

## Traps

- With a pattern, an unfinished last line is held in `tail` (its last 4,096 characters) and matched only when its newline arrives, or at exit or expiry (`src/monitors/monitor-poller.ts#MAX_TAIL_CHARS`).
- Output that does not match the pattern is consumed: the cursor moves past it and no later wake carries it.
- A stored pattern that no longer compiles filters nothing: the output goes through whole (`src/monitors/monitor-poller.ts#filterLines`).
- The exit and expiry wakes come from that tick's single read; the poller does not read on to the end. `src/sandbox/exec-process-session.ts#readProcess` reports `exited` as soon as the exit code exists, so a job that ends with more than 64 KiB unread gets a last wake without its final lines. `readBackgroundOutputTail` is the reader that goes to the end.
- An expired watch says nothing about the job, which may still be running (`src/monitors/monitor-poller.ts#the job may still be running`).
- The exit path does more than wake: it marks the process registry `exited` and calls `onProcessExit` (`src/monitors/monitor-poller.ts#markStatus`), which the app wires to `src/wiring.ts#onProcessExit: finishCredentials`. It does so even if the watch was removed during the wake turn.
- A monitor whose process record is missing or has no sandbox id, or whose process session is gone from the computer, is reported as lost and disabled (`src/monitors/monitor-poller.ts#reportLost`).
- The monitor stores the turn's destination only when the watch does not return to a parent session (`src/monitors/monitor-broker.ts#returnsToParent`). With a destination the owner can still reach, `runTrigger` runs the wake turn with `surfaceTools` and `addressed` set and enqueues no reply of its own (`src/triggers/run-trigger.ts#liveDelivery`).
- Authority for the wake comes from `src/cron/authority.ts#cronTriggerAuthority`, despite the name; it copies `owner`, `ownerScopeId` and `botActor` from the monitor.
- The store is not the only writer of the table: `src/triggers/trigger-store.ts#markBotWork` sets `botActor` on monitor rows with raw SQL.
- `finalWakeMonitorId` parses fire keys by splitting on `:`; the key format in the poller and that parser must change together.
- `start` is ignored while an earlier `stop` is still draining (`src/util/sweeper.ts#if (timer || stopping) return`); the app starts the poller again after the drain (`src/wiring.ts#monitorDrained`).
