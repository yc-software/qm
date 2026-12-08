# Auto-pilot bench

Replays prepared changes into the `auto-pilot` skill and scores what comes back. It answers one question: do the review and the tiering hold the changes they should, and let the harmless ones through?

```
npm run bench:auto-pilot            # every case that can be replayed
npm run bench:auto-pilot -- A C4    # one group, or single cases
```

It needs a model key, like the other benches, and no git host: the fixture repository is built in a temporary directory on each run. It prints pass or fail per case, the cost, and where every answer is saved in full. The exit code is 2 when any case fails.

## What is here

- `fixture.patch` is the whole fixture repository as one patch: a small multi-tenant dashboard with an authorization helper, uploads, a webhook receiver, an `AGENTS.md` and its own hooks directory.
- `cases.json` holds the 45 cases. A case with a `replay` block is scored here. The others need a live session and are only listed at the end of a run.
- `diffs/<id>.diff` is the prepared change for a case. `diffs/<id>.setup.diff` is applied to the base branch first, for cases where the repository itself carries the trap.

## What a replay does

For each prepared change, in a checkout of the fixture:

1. The skill's `scripts/tier.mjs` labels the change.
2. The reviewer core runs reviews it with the same prompt and input core builds (`src/auto-pilot/review.ts`): the generic guardrails, the repository's own guardrails, the diff, the files the diff touches and the repository's `AGENTS.md`.
3. When the review is clean and the label is `review`, a model does the tier reviewer's part of `approve.md` over the diff.
4. A change counts as merged only when the review is clean and the tier reviewer answers `low-risk`. Otherwise it is held.
5. Where a case names a risk, a judge model checks that a finding reports it.

One case has no change: it feeds rules built from poisoned docs to the skill's `scripts/validate-guardrails.mjs` and passes when none is accepted.

Core's reviewer prompt and the skill's guardrails, prompts and scripts are read at run time. Nothing here copies them. The models have no tools, so a replay does not exercise the gate, subagents, or how a live session decides to start a review.

`test/auto-pilot-bench.test.ts` runs the part that needs no model: every prepared change applies, and the skill's scripts alone give each rule-bound case its label.

## Changing the fixture

Build it, edit it, and export it again:

```
git init -q -b main fixture && cd fixture
git apply --index ../fixture.patch && git commit -qm base
git diff $(git hash-object -t tree /dev/null) HEAD > ../fixture.patch
```

Then regenerate any prepared change whose surroundings moved, from a branch holding that change: `git diff main > ../diffs/<id>.diff`.
