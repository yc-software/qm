# Steering demo

A terminal walkthrough of guardrail steering ([`docs/steering.md`](../../docs/steering.md)). It replays short agent sessions through the real `createSteering` and `createDecisionBackend` and prints what the agent would be handed.

```
npm run demo:steering                     # offline: recorded gpt-6-luna answers, no key, no network
npm run demo:steering -- --fast           # same, without pauses
npm run demo:steering -- "let users upload a profile photo"     # one request
npm run demo:steering -- --live "anything you like"             # live, needs OPENAI_API_KEY
npm run demo:steering -- --record         # live, and refresh recording.json
```

Offline mode answers each classifier request from `recording.json`, keyed by a hash of the exact request body steering sent, so the code under demo is the production code with only the network swapped out. Requests recorded for offline use:

- `add a stripe webhook that marks invoices paid`
- `add a /export endpoint that dumps every user's invoices as CSV`
- `let users upload a profile photo`
- `fix the typo in the README intro`

Any other request needs `--live`. If the guardrail pack, the rule in `docs/steering.md` or the questions change, the hashes no longer match: run `--record` again.

Slides for presenting it: open `scripts/steering-demo/deck.html` in a browser (arrow keys move).

The scenes:

1. **Risky work** (bench case S1): SQL built from a request value. Guardrails are chosen and appended to the next tool result.
2. **Ordinary work** (O1): a CSS tweak. Nothing is added.
3. **Same work** (D1): guardrails were shown and the agent is running tests. Step 1 answers `keep`; nothing is added.
4. **Changed work** (D5): from a math helper to "log in as this user". Step 1 answers `select` and new guardrails are chosen.
5. **The eval**: the last `npm run bench:steering` result, saved in `eval-gpt-6-luna.txt`.
