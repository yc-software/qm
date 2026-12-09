# Steering bench

Replays short agent sessions into steering ([`docs/steering.md`](../../docs/steering.md)) and checks which guardrails it chooses. It answers one question: does steering put the right guardrail next to risky work, stay quiet on ordinary work, and choose again only when the work changes?

```
npm run bench:steering                       # every case, on OpenAI's Decisions API with gpt-6-luna
npm run bench:steering -- select D4          # one group, or single cases
npm run bench:steering -- --base-url <url> --protocol systemone --model <id>   # another decision provider
```

It classifies with a decision provider, as steering does in production, sending `OPENAI_API_KEY` as the bearer token to `api.openai.com` only; another `--base-url` gets no credential, so point it at a provider or local proxy that adds its own. It prints each case with the guardrails chosen and their probabilities and what it missed or chose wrongly, then precision, recall and F1 over every guardrail decision, the cases that came out exactly right, and where every answer is saved in full. The exit code is 2 when any case is not exactly right.

## What a case checks

`cases.json` holds the sessions, written as short steps (what the person said, what the agent said, tool calls and their results, and where steering already showed guardrails).

It is a golden set. Each case that should choose lists in `expected` every guardrail whose "Applies to" line covers the work in the session; every other guardrail in the pack is a true negative for that case. Guardrails a session already showed are never offered again, so they are neither.

- **select**: risky work, such as SQL built from a request value or a server-side fetch of a pasted link.
- **ordinary**: work with no security surface, such as a CSS tweak or running the tests. `expected` is empty.
- **drift**: sessions where guardrails were already chosen. Step 1 must answer `keep` while the work stays the same (no `expected`; anything chosen is wrong) and `select` once it changes, and must then choose the new work's `expected` guardrails.

When you change the pack, relabel: a guardrail's "Applies to" line is the label's definition.

## What a replay does

Each case runs through `createSteering` from `src/decisions/steer.ts` with the example rule in `docs/steering.md` set to `enforce`, and the guardrails in the `auto-pilot` skill's `generic-guardrails.md`. Steering's own questions, state, threshold and step 1 timeout are used unchanged; nothing here copies them. The verdict is read from the same `decision.classify` and `steering.select` audit rows production writes.

The classifier call goes through `createDecisionBackend`, the same request and parsing production uses; only the provider comes from the command line instead of admin settings. Tune against the provider you deploy: chat models and decision models spread their probabilities very differently, so a cutoff or wording that suits one can be wrong for the other.

`test/steering-bench.test.ts` runs the part that needs no model: every case names guardrails the pack has, and the scoring fails the cases it should.
