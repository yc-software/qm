# Retiring idle subagent computers

We self-host QM with the `e2b` backend against an E2B-compatible API. Each computer has its
own disk, and our hosting puts a cap on how many there can be.

## The problem

A subagent opened with `isolation: "sandbox"` gets its own computer, with the child's session ID
as its ID. Nothing retires it afterwards. The tool text asks the agent to retire it once its work
is saved, and agents rarely do. `createJobComputerSweep` covers job-only computers only. With
`autoPause`, every finished subagent leaves a paused sandbox and its disk behind for good.

A deployment with a busy bot can leave a hundred or more paused computers a day. Once the cap is
reached, every new computer, background jobs included, is refused with "sandbox limit reached".
On E2B cloud the same leak shows up as storage you pay for.

## What this PR does

A sweep retires a subagent's own computer once it has been idle for `SUBAGENT_COMPUTER_IDLE_MS`.
The default is 12 hours, and `0` turns it off. It runs every five minutes under a leader lease,
next to the deep-idle sweep.

- **What counts.** A record whose session has `isolation.mode === "sandbox"` with that
  `sandboxId` and is not `persistent`. That includes a child that was later detached. Swarm
  computers, job computers, computers made with the `sandbox` tool, scope defaults, and providers
  that cannot retire a computer are never touched.
- **Idle.** Both the computer and the subagent are idle. The computer: its last hold or release,
  kept in a new `usedAt` field on the record, so children that share it and `sandbox_id` turns
  from other sessions count too. A computer never held counts from `createdAt`. The subagent: its
  last activity.
- **Not idle.** A holder run that is still running (the same rule `release` uses), a pending or
  running run of the subagent, or a live background job on the computer.
- **Retire.** It checks again under the computer's exclusive `sandbox-resource` lock (then the
  scope's default lock, the same order as `retire`, which now shares that code). Then it destroys
  the computer and deletes the record, as `retireJobComputer` does. A destroy that fails or was
  cut off leaves the record retired; the next sweep finishes it. A cleanly retired record is
  deleted once the limit has passed.
- **The race.** `ensureChildSandbox` now holds a ready computer for the turn under the shared
  lock before the turn starts it (`hold` takes the shared lock and stamps `usedAt`). So either
  the turn holds it first and the sweep keeps it, or the sweep retires it first and the turn
  finds no record and makes a new one. A subagent's turn can no longer resume a computer that is
  being destroyed under it. A turn from another session that names the computer with
  `sandbox_id` still holds it after it starts it. In that window it fails with "sandbox has been
  retired" or "not found", not halfway through a command.

A subagent that runs again after the limit gets a new, empty computer under the same ID, not the
"has been retired" error. Its brief already tells it to fetch what it needs from git or Files,
and SPEC says no sandbox is precious. In the few minutes between a failed destroy and the retry,
it still gets "has been retired".

## Alternatives

- **A reaper outside QM.** We run one now: an hourly job that marks idle subagent computers
  `jobOnly` so that `createJobComputerSweep` retires them. It works, but it writes QM's tables
  from outside, has to be checked again on every schema change, and has a race: a subagent that
  resumes in the minutes between the mark and the retire loses its computer mid-turn, because
  the job sweep looks at processes, not turns.
- **Retire when the subagent finishes.** The parent often reads the child's files with
  `sandbox_id` after the result comes back, and a finished subagent can be given more work. An
  idle limit keeps both working.
- **Discourage `isolation: "sandbox"`.** The tool text recommends it under resource pressure,
  which is when it matters. A prompt change would also leave the computers that already exist.
- **A mark on the record at creation** (like `jobOnly`) instead of matching the session. Every
  existing computer would need a migration to get it, and the session is still needed for the
  subagent's activity and runs.
- **No new setting.** We would rather have none, but the right limit differs between
  deployments: a cap on computers, paid storage, or neither (Docker on a laptop). 12 hours keeps
  an overnight follow-up working.

## Consequences

- One new setting, `SUBAGENT_COMPUTER_IDLE_MS` (default 12 hours, `0` = off).
- One new optional field on sandbox records, `usedAt` (ISO time). No migration: a computer never
  held has none.
- `hold` now takes the computer's shared lock and fails for a retired or deleted record, instead
  of silently doing nothing.
- On the first sweep after the upgrade, every subagent computer idle past the limit is retired.
- Not covered: workers of a finished swarm, and subagents of a chat that was turned into a shared
  chat (their `isolation` is dropped, so the sweep cannot see them).
