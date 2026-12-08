# Steering

Steering puts the guardrails that fit an agent's current work next to that work, instead of
relying on the agent to remember every rule it read at the start. It only ever adds context: it
never blocks, approves or changes a tool call, and any failure adds nothing.

## Turning it on

Steering runs for everyone with the `auto_pilot` feature flag on (Settings → Feature flags). With
no rule saved at the `steer` hook, QM uses the built-in rule below, asking the deployment's utility
model through the model gateway with the `chat-json` protocol (an ordinary chat model answering in
JSON mode); a deployment without a gateway needs a saved rule. An org admin can
replace it by saving a rule at the `steer` hook (Settings → Decision rules, or the `decisions` admin
resource), for example to use another classifier. The rule asks whether the work has changed
since guardrails were last chosen; its `keep` option means no, its `select` option means yes,
and `onError` must name the `keep` option.

```json
{
  "id": "steer-guardrails",
  "hook": "steer",
  "question": "Has the work changed since guardrails were last chosen, so that rules not yet in the agent's context may apply?",
  "options": {
    "same": {
      "action": "keep",
      "description": "The same work, or routine steps within it such as reading files or running tests"
    },
    "changed": {
      "action": "select",
      "description": "The person changed the goal, or the agent moved to a different kind of work or part of the system"
    }
  },
  "model": { "provider": "<decision provider>", "model": "<classifier>" },
  "mode": "enforce",
  "onError": "same"
}
```

- `enforce` adds the chosen guardrails to the agent's context. Steering only adds context, so a
  steer rule cannot be set to `observe`.
- The flag is the off switch: a saved steer rule set to `off` falls back to the built-in rule.

## What it does

The guardrails are the rules in the `auto-pilot` skill's `generic-guardrails.md`, so a turn that
cannot see that skill is never steered.

When a turn starts, when a message the person sends mid-turn arrives, and each time a tool call
starts, QM checks the session in
the background, one check at a time:

1. If no guardrails have been chosen in the agent's current context (a new session, a subagent's
   brief, or after compaction dropped them), it goes straight to step 2. Otherwise it asks the
   rule's question about the work since the last choice, and stops on `keep`.
2. It asks the same classifier, once per guardrail not already in context, whether the agent
   needs that guardrail for the work it is doing now or is about to do, and keeps those with a
   probability of at least 0.9. Decision models answer these questions with confident
   probabilities, so a lower cutoff lets in guardrails that only loosely fit; `npm run
bench:steering` measures the trade-off.

The chosen guardrails are appended to the next tool result that finishes, after a header naming
the skill file they came from. A tool result waits up to 15 seconds for guardrails that are being
chosen, so they usually reach the agent right after the call that started the work; past that it
goes out without them and they ride on a later result. A check that answers `keep` never delays
a tool. Each guardrail shown is recorded on that tool result, so it is not shown again
while it is still in context, and is offered again once compaction removes it. A choice that
fails is recorded in the audit log and treated as made, so an outage costs one step 1 question
per check rather than a full choice per tool call.

## Seeing what it did

- `decision.classify` audit rows with hook `steer`: the answer to step 1.
- `steering.select` audit rows: the trigger (`first` or `changed`), how many guardrails were
  offered, the ones chosen with their probabilities, how long the call took, and any error.
- The session transcript shows the block the agent received.
