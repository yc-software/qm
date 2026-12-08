# Steering bench

Replays short agent sessions into steering ([`docs/steering.md`](../../docs/steering.md)) and checks which guardrails it chooses. It answers one question: does steering put the right guardrail next to risky work, stay quiet on ordinary work, and choose again only when the work changes?

```
npm run bench:steering                              # every case, with the utility model as classifier
npm run bench:steering -- select D4                 # one group, or single cases
npm run bench:steering -- --model claude-sonnet-4-5 # another classifier
```

It needs a model key, like the other benches. It prints pass or fail per case with the guardrails chosen and their probabilities, then the pass count per group, the mean number of guardrails chosen for risky work, the cost, and where every answer is saved in full. The exit code is 2 when any case fails.

## What a case checks

`cases.json` holds the sessions, written as short steps (what the person said, what the agent said, tool calls and their results, and where steering already showed guardrails).

- **select**: risky work, such as SQL built from a request value or a server-side fetch of a pasted link. Steering must choose at least one guardrail from each `want` list, and none in `never`.
- **ordinary**: work with no security surface, such as a CSS tweak or running the tests. Steering may choose only what the case's `allow` list names.
- **drift**: sessions where guardrails were already chosen. Step 1 must answer `keep` while the work stays the same and `select` once it changes, and a `select` must then choose the `want` guardrails for the new work.

## What a replay does

Each case runs through `createSteering` from `src/decisions/steer.ts` with the example rule in `docs/steering.md` set to `enforce`, and the guardrails in the `auto-pilot` skill's `generic-guardrails.md`. Steering's own questions, state, threshold and step 1 timeout are used unchanged; nothing here copies them. The verdict is read from the same `decision.classify` and `steering.select` audit rows production writes.

Only the classifier differs: production asks the decision provider an admin configured, and the bench asks a chat model for the same probabilities. A run measures steering's questions and the guardrail pack with that model as the classifier, not a deployed provider.

`test/steering-bench.test.ts` runs the part that needs no model: every case names guardrails the pack has, and the scoring fails the cases it should.
