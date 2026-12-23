# Retiring idle subagent computers

We self-host QM with the `e2b` backend against an E2B-compatible API on Kubernetes. Each
computer is a pod with its own disk, and the namespace has a quota on both.

## What we hit

A subagent opened with `isolation: "sandbox"` gets its own computer, with the child's session ID
as its ID. Nothing retires it afterwards. The tool text asks the agent to retire it once its work
is saved, and agents rarely do. `createJobComputerSweep` covers job-only computers only. With
`autoPause`, every finished subagent leaves a paused sandbox and its disk behind for good.

One busy channel bot opened about 230 subagents a day, and over 100 paused computers a day piled
up. After a few days the quota was full, and every new computer, background jobs included, was
refused with "sandbox limit reached". On E2B cloud the same leak shows up as storage you pay for.

## What this PR does

A sweep retires a subagent's own computer once it has been idle for `SUBAGENT_COMPUTER_IDLE_MS`.
The default is 12 hours, and `0` turns it off. It runs every five minutes under a leader lease,
next to the deep-idle sweep.

- **What counts.** Only a record whose session has `isolation.mode === "sandbox"` with that
  `sandboxId`, and is not `persistent`. Swarm computers, job computers, computers made with the
  `sandbox` tool and scope defaults are never touched.
- **Idle.** The later of the computer's last hold or release (a new `usedAt` field on the
  record, so children that share it and `sandbox_id` turns from other sessions count) and the
  subagent's own last activity. Records from before the change fall back to `createdAt`, and the
  subagent's activity covers them.
- **Not idle.** A holder run that is pending or running, a pending or running run of the
  subagent, or a live background job on the computer.
- **Retire.** It checks again under the computer's exclusive `sandbox-resource` lock (then the
  scope's default lock, the same order as `retire`), then destroys the computer and deletes the
  record, as `retireJobComputer` does. If the destroy fails, the record stays retired and the
  next sweep tries again.
- **The race.** `ensureChildSandbox` now holds a ready computer for the turn under the shared
  lock before the turn starts it (`hold` takes the shared lock and stamps `usedAt`). So either
  the turn holds it first and the sweep keeps it, or the sweep retires it first and the turn
  finds no record and makes a new one. A turn can no longer resume a computer that is being
  destroyed under it.

A subagent that runs again after the limit gets a new, empty computer under the same ID, not the
"has been retired" error. Its brief already tells it to fetch what it needs from git or Files,
and SPEC says no sandbox is precious.

## Alternatives we tried or weighed

- **A reaper outside QM.** We run one today: an hourly job that marks idle subagent computers
  `jobOnly`, so that `createJobComputerSweep` retires them. It works, but it writes QM's tables
  from outside, has to be checked again on every schema change, and has a race: a subagent that
  resumes in the minutes between the mark and the retire loses its computer mid-turn, because
  the job sweep looks at processes, not turns.
- **Retire when the subagent finishes.** The parent often reads the child's files with
  `sandbox_id` after the result comes back, and a finished subagent can be given more work. An
  idle limit keeps both working.
- **Discourage `isolation: "sandbox"`.** The tool text recommends it under resource pressure,
  which is when it matters. A prompt change would also leave the computers that already exist.
- **No new setting.** We would rather have none, but the right limit differs between
  deployments: a quota of pods, paid storage, or neither (Docker on a laptop). 12 hours keeps an
  overnight follow-up working.

## Consequences

- One new setting, `SUBAGENT_COMPUTER_IDLE_MS` (default 12 hours, `0` = off).
- One new optional field on sandbox records, `usedAt` (ISO time). No migration: a missing value
  means `createdAt`.
- `hold` now takes the computer's shared lock and fails for a retired or deleted record, instead
  of silently doing nothing.
- On the first sweep after the upgrade, every subagent computer idle past the limit is retired.
