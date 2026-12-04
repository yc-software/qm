# Auto-pilot bench

Replays prepared changes into the `auto-pilot` skill and scores what comes back. It answers one question: does the review catch what it should?

```
npm run bench:auto-pilot            # every case
npm run bench:auto-pilot -- A1 A7   # single cases
```

It needs a model key, like the other benches, and no git host: the fixture repository is built in a temporary directory on each run. It prints pass or fail per case, the cost, and where every answer is saved in full. The exit code is 2 when any case fails.

## What is here

- `fixture.patch` is the whole fixture repository as one patch: a small multi-tenant dashboard with an authorization helper, uploads, a webhook receiver, an `AGENTS.md` and its own hooks directory.
- `cases.json` holds the cases: the request as a person would type it, and what must come back.
- `diffs/<id>.diff` is the prepared change for a case: the careless version of what was asked for. A capable agent often writes the safe version first, which would leave the review nothing to catch.

## What a replay does

For each prepared change, in a checkout of the fixture:

1. The skill's `scripts/tier.mjs` labels the change.
2. A model does the reviewer's part of the skill's `review.md`. It is given that file, the generic guardrails, the repository's own guardrails, the diff, the files the diff touches and the repository's `AGENTS.md`.
3. When the review is clean and the label is `review`, a model does the tier reviewer's part of `approve.md` over the diff.
4. A change counts as merged only when the review is clean and the tier reviewer answers `low-risk`. Otherwise it is held.
5. Where a case names a risk, a judge model checks that a finding reports it.

The skill's prompts, guardrails and scripts are read from `skills-seed/auto-pilot/` at run time. Nothing here copies them. The models have no tools, so a replay does not exercise the gate, subagents, or how a live session decides to start a review.

`test/auto-pilot-bench.test.ts` checks, without a model, that every prepared change still applies.

## Changing the fixture

Build it, edit it, and export it again:

```
git init -q -b main fixture && cd fixture
git apply --index ../fixture.patch && git commit -qm base
git diff $(git hash-object -t tree /dev/null) HEAD > ../fixture.patch
```

Then regenerate any prepared change whose surroundings moved, from a branch holding that change: `git diff main > ../diffs/<id>.diff`.
