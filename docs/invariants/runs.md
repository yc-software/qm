# Invariants: turns, runs and sessions

Area: `src/runs` (run store, worker, reaper), the run-signal path in `src/api/app-helpers.ts`, and the transcript
fence in `src/sessions/session-items.ts`. Checked against main at 03346a7.

Tests: `test/invariants/runs-proofs.test.ts` (passes on main) and `test/invariants/runs-counterexamples.test.ts`
(each test fails on main). Run with
`DATABASE_URL=... node scripts/run-pg-tests.mjs test/invariants/runs-*.test.ts`. The repo's lint rule forbids
code comments, so each invariant's statement and violating trace live here rather than in the test files.

| ID     | Invariant                                      | Verdict                                                | Severity |
| ------ | ---------------------------------------------- | ------------------------------------------------------ | -------- |
| RUNS-1 | Exactly one claimable head per session         | PROVED (exhaustive, n ≤ 6)                             | —        |
| RUNS-2 | TS and SQL copies of the claim predicate agree | PROVED for n = 3 on Postgres                           | —        |
| RUNS-3 | Run lifecycle safety under concurrency         | Fuzz-checked on Postgres; argued from the write guards | —        |
| RUNS-4 | An orphaned steer is replayed at least once    | COUNTEREXAMPLE                                         | medium   |
| RUNS-5 | Per-session FIFO by enqueue order              | COUNTEREXAMPLE                                         | low      |
| RUNS-6 | At most one executor per run                   | COUNTEREXAMPLE (accepted trade-off today)              | medium   |

## RUNS-1: exactly one claimable head per session

**Statement.** For any session with no running run and no pending run in retry backoff, the claim predicate
(`claimable()` in `src/runs/postgres-run-store.ts`, and the same SQL in the `claim_runs` function in
`db/schema.sql`) admits exactly one pending run. At most one keeps turns in a session serial; at least one means the
ordering can never contain a cycle that leaves a session stuck forever.

**Why it is not obvious.** The ordering `before(sibling, candidate)` is not one fixed key. When neither run is a
parked background run it compares `(created_at, seq)`; otherwise it compares
`(turnOrder, created_at, seq)`, where `turnOrder` of a person run depends on whether some _other_ unparked
background run is ahead of it (`turnOrder` in `src/runs/run-rows.ts`). A comparator that changes with the pair being
compared can be non-transitive, and a 3-cycle would leave no claimable run.

**Evidence.** A pure model of the SQL comparator is checked against every configuration of 1–6 pending runs
(priority 0/1/2 × parked or not; 55,986 configurations): each has exactly one head. The proof is not vacuous:
removing the `EXISTS (... ahead ...)` clause from `turnOrder` produces 8 three-run configurations with no head
(e.g. parked background, unparked background, person run), i.e. a permanently stuck session. That clause is
load-bearing for liveness, not just priority.

Argument (why it holds in general): a cycle needs a pair ordered by creation time (X before Y, both unparked) and a
pair ordered by turn order (Y before a parked run Z, which is before X). That forces X to be an unparked background
run older than Y, and Y a person run with turnOrder 0, but X is exactly the "ahead" run that gives Y turnOrder 1.
Every tournament with a cycle has a 3-cycle, so there is none.

## RUNS-2: the two copies of the predicate agree

**Statement.** `claim()` goes through the SQL function `claim_runs`; `claimById()` and `personWaitingIn()` use the
TypeScript `claimable()` string. Both must select the same head.

**Evidence.** For all 216 three-run configurations, inserted into real Postgres: `claimById` refuses every
non-head, and `claim_runs` returns exactly the model's head.

## RUNS-3: run lifecycle safety

**Statement.** (a) A run in `done`/`failed` never changes status again. (b) `lease_token IS NOT NULL` exactly when
`status = 'running'`; `complete()` has no `status = 'running'` guard and relies on this. (c) `attempts` never
decreases. (d) A run reaches a terminal state exactly once, and only from `running`. (e) At most one running run per
session (this one is enforced by the unique index `idx_runs_one_running_per_session`).

**Evidence.** Every statement that writes `runs.status` or `runs.lease_token` was checked: claim (`pending →
running`, fresh token), heartbeat (token and `running` guard), `releaseLease` and `retire` (token and `running`
guard, token cleared), reaper fence (token, `running` and expiry guard, new token), `complete` (token guard; token
is only set while running), and `withdraw`/`deleteByThread` (deletes only). The fuzz test installs a Postgres trigger
that raises on any write violating (a)–(d), then runs for 6 s: an enqueuer, three workers that randomly
complete/fail/release/abandon claims, a zombie replaying stale tokens, two reapers (one with `maxAgeMs`), and a
withdrawer. No violation; every run is logged terminal at most once. The trigger is shown to be live by a deliberate
resurrection that it rejects.

## RUNS-4: orphaned steers are dropped on a transient replay failure (COUNTEREXAMPLE, medium)

**Statement.** A steer accepted for a run that then finishes is eventually replayed as its own turn; a transient
failure while replaying must leave it for the next orphaned-signal sweep.

**Location.** `replayOrphanedRunSignals` in `src/api/app-helpers.ts`, non-subagent branch. It calls
`signals.takePending(runId)`, which marks every pending signal consumed, and only then calls `app.turn()` or
`runs.enqueue()`. If that throws, the code logs `orphaned steer ... could not be replayed — dropped` and the signal
is gone: the orphaned-signal sweeper only looks for `consumed_at IS NULL`. The subagent branch gets this right: it
reads with `pending()`, enqueues with a dedup key under an advisory lock, and acknowledges afterwards.

**Trace (test `RUNS-4`).** Run R; a person steers into R; R completes while the database blips; the on-terminal
replay (`runs.onTerminal` in `src/wiring.ts`) takes the steer and fails to enqueue; the next sweep after the blip
finds nothing. The person's message never becomes a turn.

**Fix direction.** Use the subagent branch's pattern for every session: `pending()`, dedup-keyed replay
(`steer-replay:<run>:<ts>` already exists), then `acknowledge()`.

## RUNS-5: per-session order depends on wall clocks (COUNTEREXAMPLE, low)

**Statement.** Within a session, turns of equal priority are claimed in the order they were enqueued.

**Location.** `enqueue()` in `src/runs/postgres-run-store.ts` stamps `created_at` with the enqueuing process's
`Date.now()`, and the claim order compares `(created_at, seq)`: wall clock first, the database sequence only as a
tie-break.

**Trace (test `RUNS-5`).** Instance A, its clock 5 s ahead, enqueues M1 and commits; afterwards instance B enqueues
M2 in the same session. `claim()` returns M2 first. With several ingress processes, or across a rolling deploy, two
quick messages can be answered out of order. Clock skew is normally well under 5 s, so the window is small.

**Fix direction.** Order by `seq` (a single database sequence, monotone in commit order for non-overlapping
enqueues) or stamp `created_at` from the database clock.

## RUNS-6: a worker cut off from the database keeps running a reclaimed run (COUNTEREXAMPLE, medium)

**Statement.** Once the reaper has requeued a run and another worker has claimed it, the original worker's turn has
been cancelled: a run has at most one executor.

**Location.** The heartbeat handler in `attemptRun`, `src/runs/worker.ts`. Only heartbeats that return `false`
count toward `LEASE_LOST_CONSECUTIVE`; a heartbeat that throws resets the counter and is ignored, without limit
(the existing test "a thrown heartbeat (a DB blip) never cancels the turn" pins this). A worker that cannot reach
the database never learns its lease lapsed, while other instances fence and requeue the run.

**Trace (test `RUNS-6`).** W1 claims R (lease 300 ms); W1's heartbeats throw; the reaper requeues R; W2 claims it;
three lease lengths later W1's turn is still running uncancelled. Transcript writes from W1 are refused (the lease
fence in `withSessionLock`, `src/sessions/session-items.ts`), but its tool side effects (sandbox commands, outbound
posts) can run twice, concurrently with W2.

**Fix direction.** Cancel once no heartbeat has _succeeded_ for a full lease TTL, regardless of whether the failures
were `false` or thrown. A short blip (less than one TTL) still never cancels.

## Considered and not counterexamples

- Two claimers racing on one session: the unique index turns the loser's statement into a unique violation, which
  `claim()` swallows (the whole batch, including other sessions' runs, rolls back and is retried). Safe; only a
  throughput cost.
- Reaper vs a late heartbeat: the fence requires `lease_expires_at <= now` and the old token, so a heartbeat that
  lands first wins and the reap is skipped.
- Concurrent orphaned-signal sweeps on several instances (the sweeper has no leader lease): `takePending` is a
  single `UPDATE ... RETURNING`, so each signal is handed to one sweeper.
- `steerQueued` moving a queued run into a different session: the route checks that both runs share a thread first
  (`signalRun` in `src/api/app-turn.ts`).
