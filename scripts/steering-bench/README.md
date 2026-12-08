# Steering bench

Replays short agent sessions into steering ([`docs/steering.md`](../../docs/steering.md)) and checks which guardrails it chooses. It answers one question: does steering put the right guardrail next to risky work, stay quiet on ordinary work, and choose again only when the work changes?

```
npm run bench:steering                       # every case, on OpenAI's Decisions API with gpt-6-luna
npm run bench:steering -- select D4          # one group, or single cases
npm run bench:steering -- --base-url <url> --protocol systemone --model <id>   # another decision provider
```

It classifies with a decision provider, as steering does in production, sending `OPENAI_API_KEY` as the bearer token when it is set. It prints pass or fail per case with the guardrails chosen and their probabilities, then the pass count per group, the mean number of guardrails chosen for risky work and how many of those fall outside the case's `want` lists, and where every answer is saved in full. The exit code is 2 when any case fails.

## What a case checks

`cases.json` holds the sessions, written as short steps (what the person said, what the agent said, tool calls and their results, and where steering already showed guardrails).

- **select**: risky work, such as SQL built from a request value or a server-side fetch of a pasted link. Steering must choose at least one guardrail from each `want` list, and none in `never`.
- **ordinary**: work with no security surface, such as a CSS tweak or running the tests. Steering may choose only what the case's `allow` list names.
- **drift**: sessions where guardrails were already chosen. Step 1 must answer `keep` while the work stays the same and `select` once it changes, and a `select` must then choose the `want` guardrails for the new work.

## What a replay does

Each case runs through `createSteering` from `src/decisions/steer.ts` with the example rule in `docs/steering.md` set to `enforce`, and the guardrails in the `auto-pilot` skill's `generic-guardrails.md`. Steering's own questions, state, threshold and step 1 timeout are used unchanged; nothing here copies them. The verdict is read from the same `decision.classify` and `steering.select` audit rows production writes.

The classifier call goes through `createDecisionBackend`, the same request and parsing production uses; only the provider comes from the command line instead of admin settings. Tune against the provider you deploy: chat models and decision models spread their probabilities very differently, so a cutoff or wording that suits one can be wrong for the other.

`test/steering-bench.test.ts` runs the part that needs no model: every case names guardrails the pack has, and the scoring fails the cases it should.
