# src/processes: registry, reaper and cleanup for background jobs on sandbox computers

Covers: `src/processes/`

A process session is a long-running command on a sandbox computer, tracked by a row in `process_sessions` so it outlives the turn that started it. This directory holds the row store (`ProcessRegistry`), the reaper that kills jobs past `expires_at` and bot-started jobs whose bot may not use the computer, the reconciliation that marks rows `exited` once the sandbox stops running them, the sweep that keeps computers with live jobs from suspending, and the sweep that retires job computers (sandbox records marked `jobOnly`, created for one background job by `src/core/orchestrator/sandboxes.ts#provisionJobComputer`). Nothing here starts a process: the background-job broker does, and registers the row (`src/connectors/background-exec-broker.ts#deps.registry.register`). Wiring builds the registry, and with it the reaper, only when the sandbox router supports process sessions (`src/wiring.ts#supportsProcessSessions(sandbox)`).

## Entry points

- `src/processes/process-registry.ts#createPostgresProcessRegistry`: built once in wiring and passed around as `processes`. Besides the broker, callers include turn-end teardown (`src/core/orchestrator/sandboxes.ts#hasLiveJob`), session activity (`src/sessions/session-work.ts#liveByScope`, `src/api/app-sessions.ts#sessionBackground`) and the monitor poller, which also marks rows `exited` (`src/monitors/monitor-poller.ts#deps.processes.markStatus`).
- `src/processes/process-reaper.ts#createProcessReaper`: built in `src/wiring.ts#createProcessReaper(processHost.processes`. `start()` runs with the other periodic work (`src/wiring.ts#periodicWorkers`), only when background work is enabled (`src/wiring.ts#if (!config.backgroundWorkEnabled) return;`). Interval is `processReaperIntervalMs`, default 30,000 ms, env `PROCESS_REAPER_INTERVAL_MS` (`src/config.ts#PROCESS_REAPER_INTERVAL_MS`); the first sweep is one interval after start. `sweepNow` is also called directly when a bot is cut off from a swarm (`src/swarms/swarm-service.ts#deps.sweepProcesses`).
- `src/processes/process-reaper.ts#createReaperKillHook`: the reaper's `kill` option. Wiring passes only `onExit`, the credential write-back `src/credentials/execute-files.ts#finishProcessCredentials`.
- `src/processes/job-computers.ts#claimBarredBotJobs`: the reaper's `claimOwed` option.
- `src/processes/job-computers.ts#createJobComputerSweep`: the reaper's `afterSweep` option.
- `src/processes/job-computers.ts#createJobWarmSweep`: its own periodic worker (`src/wiring.ts#jobWarmSweeper`), built only when some backend suspends idle computers, on the reaper's interval or half the shortest contact interval if that is less, under leader lease `processes:warm`.
- `src/processes/reconcile.ts#reconcileProcesses`: called when a turn provisions its scoped computer (`src/core/orchestrator/sandboxes.ts#await reconcileProcesses(`; a failure there is recorded, not thrown) and by the job-computer sweep.

## Can and can't

- One sweep (`src/processes/process-reaper.ts#async function sweep`): take ids from `claimExpired` plus `claimOwed` (a failing `claimOwed` is logged and counts as none); for each id in turn, bound to its tenant, load the row and skip it unless `running`; call `kill`; mark `reaped`; call `onReaped` if set; finally `afterSweep`. If `kill` throws, including when the computer cannot be provisioned, the row stays `running` and is claimed again next sweep.
- Only one sweep runs at a time: `sweepNow` holds leader lease `processes:reaper` and returns `null` when the lease is taken (`src/persistence/leader-lease.ts#pg_try_advisory_lock`). `sweep` is the same work without the lease; only tests call it.
- Kill (`src/processes/process-reaper.ts#createReaperKillHook`): provision the row's computer, TERM, wait up to 5 s, KILL, wait up to 2 s, throw `process survived TERM+KILL` if still alive. `ProcessSessionGoneError` counts as already dead. Then `onExit`; its failure is logged, not thrown. The computer is torn down with `keepWarm: true`. A row with no `sandboxId` gets no signal and is still marked `reaped`.
- Barred bot jobs (`src/processes/job-computers.ts#claimBarredBotJobs`): for each live job with a `botActor`, calls `src/sandbox/sandbox-resources.ts#assertBotMayUseComputer` with the rule from `src/sandbox/sandbox-resources.ts#botMayUseComputers`. A `SandboxAccessError` (refused, or the computer record is missing) puts the job on the stop list; any other error rejects the whole call. Checks are memoized per (scope, computer, bot actor) within one tenant's batch.
- Job-computer sweep, per `jobOnly` computer (`src/processes/job-computers.ts#createJobComputerSweep`): still `provisioning` 15 minutes after `createdAt`: retired. `retired` or carrying an `error`: retired again. No registry rows: retired after a 2-minute grace counted from the first sweep that saw it empty. Live rows (status `running`, or credentials pending): provisioned, reconciled, torn down warm, and kept only if a row is still live. Rows but none live: retired. An error for one computer goes to `onError` and the sweep continues.
- The sweep makes at most one attempt per computer per 5 minutes (`src/processes/job-computers.ts#RETRY_EVERY_MS`) for the stuck-provisioning retire, the retired-or-errored retire, and the provision-and-reconcile. The retire of an empty or finished computer is not throttled; once a destroy has failed the record is `retired` with an `error`, so later retries are.
- Keeping jobs awake (`src/processes/job-computers.ts#createJobWarmSweep`): a backend whose profile sets `suspendsAfterIdleMs` (only AWS) suspends a computer that gets no inbound traffic, which freezes its jobs. Once a third of that time has passed since the later of its last contact and its newest job's start (`src/wiring.ts#const warmEveryMs`), the sweep lists the computer's processes through `src/sandbox/sandbox.ts#peekProcesses`, which counts as traffic. A live row whose process is gone or has exited is marked `exited`, so contact stops (AWS records `computer_gone` when the MicroVM itself is gone); with credentials pending it stays `running` until a reconcile or the reaper writes them back. One computer's or tenant's failure does not stop the rest, and a slow contact holds them up by at most that third.
- Reconcile (`src/processes/reconcile.ts#reconcileProcesses`): among the scope's rows on the handle's computer, a `running` row the sandbox no longer lists, or lists as exited, is marked `exited`. `onExit` then runs for those and for finished rows with credentials still pending; failures are collected into one `AggregateError`. It does not look at `expires_at`.
- Kinds: `register` rejects any kind other than `build`, `dev-server`, `background` (`src/processes/process-registry.ts#process kind not declared`). The only non-test `register` call passes `background` (`src/connectors/background-exec-broker.ts#kind: "background"`); `build` and `dev-server` rows are created only by tests.
- Expiry is fixed at `register` (`expiresAt = now + ttlMs`). Nothing extends it: no registry method and no other code updates `expires_at`.
- "Live" has two meanings. `listLive` and `liveByScope` mean `running` and not expired. The job-computer sweep means `running` or credentials pending, expired or not (`src/processes/job-computers.ts#const live`).

## State

- Table `process_sessions` (`db/schema.sql#CREATE TABLE public.process_sessions`), durable: one row per job, primary key `(tenant_id, process_id)`. `status` is `running`, `exited` or `reaped`. `register` writes no `tenant_id`; it relies on the bound tenant (see tenant scoping in `src/persistence/INDEX.md`).
- `credential_files` is JSON kept until credential write-back finishes; `credentialsPending` is true while it is non-null (`src/processes/process-registry.ts#credentialsPending: true`).
- `bot_actor` is not written by `register`. `claimLiveBotJobs` fills it first: the SQL function sets it from the row's run to the actor id for a bot's run and to `''` otherwise (`db/schema.sql#fill_process_session_bot_actors`). A record has no `botActor` before that.
- SQL functions `claim_expired_process_sessions` and `claim_live_bot_process_sessions` (`db/schema.sql#claim_expired_process_sessions`): return `(tenant_id, process_id)` across tenants, skipping tenants whose settings say `serving: false` (`db/schema.sql#qm_serving_tenants`).
- In memory, per process, lost on restart: the job-computer sweep's `attemptedAt` and `emptySince` maps and the warm sweep's `contactedAt` (each replica keeps its own, so losing it or changing lease holder only makes a contact come sooner; a restart restarts the 2-minute grace and clears the 5-minute throttle), and the reaper's interval timer.

## Already here, don't rebuild

- Listing jobs: `listLive`, `liveByScope`; for a session's job list `backgroundJobsFor` (running background jobs in the scope plus any background job of that `sessionRef`, running first, newest first).
- Finding a job to reattach to: `runningJobStartedBy` matches scope, computer, command and the starting run's actor id and bot flag (`src/connectors/background-exec-broker.ts#runningJobStartedBy` is the caller).
- TERM then KILL exists twice. The reaper's `src/processes/process-reaper.ts#createReaperKillHook` (5 s, 2 s) handles expiry and barred bots. A turn stopping a job goes through the broker's own `stop` (2 s, 1 s; `src/connectors/background-exec-broker.ts#DEFAULT_TERM_GRACE_MS`).
- Marking vanished jobs exited: `src/processes/reconcile.ts#markEnded` from a process listing, `src/processes/reconcile.ts#reconcileProcesses` from an open computer.
- Claim across tenants, then work inside each: see `src/tenants/INDEX.md` (Already here).
- `src/runs/reaper.ts#createReaper` is a different reaper: it works on runs (`reapExpired`), not processes.

## Files

| File                                | What it is                                                                                                                                                                                                            |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/processes/process-registry.ts` | `ProcessRegistry` over `process_sessions` (`createPostgresProcessRegistry`); types `ProcessRecord`, `ProcessKind`, `ProcessStatus`, `JobStarter`; `isDeclaredKind`.                                                   |
| `src/processes/process-reaper.ts`   | `createProcessReaper` (leased periodic sweep) and `createReaperKillHook` (TERM, KILL, `onExit`).                                                                                                                      |
| `src/processes/job-computers.ts`    | `claimBarredBotJobs` (bot jobs whose bot lost the computer), `createJobWarmSweep` (contact computers with live jobs before they suspend) and `createJobComputerSweep` (retire idle, finished or stuck job computers). |
| `src/processes/reconcile.ts`        | `markEnded`: mark rows exited when the sandbox no longer runs them. `reconcileProcesses`: do that on an open computer, then run `onExit`.                                                                             |

## Tests

- Runner and Postgres needs: root `INDEX.md` (Tests). The sandbox is a fake, except in `test/execute-file-credentials.test.ts`, which runs real child processes on the host.
- `test/process-reaper.test.ts`: a row is marked `reaped` only after a confirmed kill; TERM then KILL; a failed kill is retried next sweep; only the lease holder's timer sweeps. Uses short real sleeps.
- `test/process-registry.test.ts`: expiry stamp, undeclared kinds rejected, `claimExpired` leaves status alone, credential files persist across a new registry until cleared, bot-run jobs are claimed as bot jobs.
- `test/job-computers.test.ts`: retire only after jobs exit and write back; the grace period; the 15-minute provisioning limit; the 5-minute retry; a computer that suspends when idle is contacted only while a job is live on it.
- `test/swarm-bot-computers.test.ts`: a bot's jobs are stopped once a person uses or directs its computers (`claimBarredBotJobs` through the reaper).
- `test/durable-process-sessions.test.ts`: a live row keeps the computer warm at turn end; an exited or vanished one is reconciled. `test/execute-file-credentials.test.ts`: credential write-back at exit, and retry of a failed save.
- `test/tenant-background-sweeps.test.ts`, `test/tenant-background-serving.test.ts`: the sweeps work each row under its own tenant; claims skip a tenant with `serving: false`.

## Traps

- Do not keep a computer awake by provisioning it: on AWS that can replace a MicroVM older than `rotateAfterSeconds` (`src/sandbox/aws-sandbox.ts#rotateAfterMs`), which stops the job.
- The claim functions do not lock rows or change `status`. Exclusivity comes only from the leader lease around `sweepNow`. `claimLiveBotJobs` does write: it fills `bot_actor`.
- `markStatus` updates by `process_id` with no check of the current status, so it returns true whenever the row exists (`src/processes/process-registry.ts#async markStatus`). The reaper's `running` check is a separate earlier read.
- `get`, `listByScope`, `liveByScope`, `listLive`, `markStatus`, `delete`, `credentialFiles` and `setCredentialFiles` have no `tenant_id` predicate; see tenant scoping in `src/persistence/INDEX.md`. Only `backgroundJobsFor`, `runningJobStartedBy` and `getMany` take a `Tenant`.
- In `sweep`, only `claimOwed`, `kill` and `onReaped` failures are contained. A throw from `claimExpired`, `get` or `markStatus` ends the sweep before `afterSweep` runs.
- `ProcessReaperOptions.onReaped` exists but wiring does not pass it; only tests do.
- `isDeclaredKind` is exported but has no importer outside tests. `ProcessRegistry.close` is optional and the Postgres registry does not define it.
- A job computer with live rows is re-provisioned to reconcile it, at most every 5 minutes: a sandbox call, not only a database read.
- The job-computer sweep retires through `src/sandbox/sandbox-resources.ts#retireJobComputer`, which skips the live-job check that guards an ordinary retire (`src/wiring.ts#stop this sandbox's background jobs before retiring it`); the sweep's own row check is what protects running jobs.
