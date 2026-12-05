# Trace replay

Re-run one past QM turn with a different model or a different system prompt, and see what it does differently.

Nothing real happens during a replay. The model being tested calls tools as usual, but every tool call is
answered by a **simulated world**, never by a real sandbox, inbox, CLI or API. So a replay can never send
an email, post a message or change data.

## Two commands

**1. Save a turn as a trace file.**

```sh
node scripts/trace-replay/fetch-trace.ts --session <session id>
node scripts/trace-replay/fetch-trace.ts --session <session id> --turn 0 --out /tmp/trace.json
```

The first command lists the turns of the conversation with their numbers. The second saves one of them.
Add `--scope <scope id>` when the conversation is not in your own scope.
It needs `AGENT_API_URL` and `AGENT_API_TOKEN` from an org admin (it reads `/v1/admin/sessions`), and
the deployment must capture model requests (the turn's system prompt and tools come from that capture).

A trace holds a real conversation. Keep it in `/tmp`. Never commit it, attach it or post it.

**2. Replay it.**

```sh
node scripts/trace-replay/replay.ts --trace /tmp/trace.json --model gateway/bedrock/claude-haiku-4-5,claude-sonnet-5-5 --out /tmp/replay
```

It prints each step as it happens, then a summary table and a judge's list of mistakes per model.
Use model ids exactly as `GET $MODEL_GATEWAY_URL/v1/models` lists them, for example
`gateway/bedrock/claude-haiku-4-5`. A short id such as `claude-haiku-4-5` may be routed to a newer model,
so use the full listed id to pin an exact model. When one model is listed under several providers, any of
them works; `gateway/router/...` ids fall back between providers.
Models run at the same time, against the same simulated world.
Run `--help` for every option.

## What you get

| File           | What it is                                                        |
| -------------- | ----------------------------------------------------------------- |
| `original.md`  | the real turn: every tool call, its real result, the reply        |
| `<model>.md`   | the replay: every step, tool call and simulated result, the reply |
| `<model>.json` | the same replay as data, with full tool outputs                   |
| `world.json`   | every simulated call and answer, for `--reuse-world`              |
| `summary.md`   | one row per model, and the judge's mistakes list per model        |

In file names, `/` in a model id becomes `_` (`gateway/router/gpt-6-luna` becomes `gateway_router_gpt-6-luna.md`).

A **step** is one model call. The last step is usually the reply, so a run that calls tools in 3 model calls and then replies has 4 steps.
One step can make several tool calls.
The markdown cuts long tool outputs to keep it readable; the JSON keeps them whole.

Each tool result is labeled:

- **recorded**: the call matched a real past call exactly, so the real output was returned.
- **simulated**: the simulator model invented the output.
- **unknown-tool**: the model called a tool that does not exist.

## How the simulated world works

When the tested model calls a tool:

1. If the exact same call (tool name and arguments) happened in the trace, the real recorded output is returned.
2. Otherwise a simulator model writes the output. It sees the tool's description and schema, the most
   similar real calls of that tool from the trace with their real outputs, everything it already
   simulated in this run, and the agent's own system prompt. It copies the real output's shape: same
   format, same field names, made-up but realistic values.
3. Calls that send, post, write or delete "succeed" in the tool's normal success format. Bad calls get
   the error the tool would print.

The same call always gets the same answer within one replay, across all models, so models are compared on
the same world.

Expect most results to be **simulated**: a different model rarely repeats a call word for word. So a
replay shows how a model behaves, not whether its facts are true. The judge knows this. It sees only the
request, the original turn and the replay (with full outputs), and is told not to count invented data as a
mistake. Treat its verdict as a lead to read, not a score.

To shape the world, write notes in a file and pass `--world notes.txt`, for example
`The user's inbox has 3 unread emails, one from a customer asking about a refund.`

## Changing the harness

- `--model` tries other models.
- `--system-append file` adds text to the end of the system prompt (try a new instruction).
- `--system file` replaces the whole system prompt.
- `--thinking low` turns on reasoning.

To compare two system prompts on the same world, run the first replay, then pass its `world.json` to the
second with `--reuse-world /tmp/replay-a/world.json`. Calls the first run already simulated get the same
answers again.

To replay many saved turns, loop in the shell:

```sh
for t in /tmp/traces/*.json; do
  node scripts/trace-replay/replay.ts --trace "$t" --model gateway/bedrock/claude-haiku-4-5 --out "/tmp/replay/$(basename "$t" .json)"
done
```

The summary's token counts cover only the tested model's calls, not the simulator or judge.

## Files

| File             | Job                                                                     |
| ---------------- | ----------------------------------------------------------------------- |
| `fetch-trace.ts` | save a turn from the admin API as a trace file                          |
| `trace.ts`       | read a trace; split it into "before the turn" and "the original turn"   |
| `world.ts`       | the simulated world that answers tool calls                             |
| `run.ts`         | the replay loop: call model, answer tool calls, repeat until it replies |
| `judge.ts`       | ask a model to list the replay's mistakes against the original          |
| `report.ts`      | write the markdown files                                                |
| `replay.ts`      | the command line                                                        |

## Limits

- Images in the conversation are replaced with the text `[image omitted from replay]`.
- The replay calls the model directly with the recorded system prompt and tools. It does not run QM's own
  turn machinery (steering, approvals, goal checks). The history starts from the latest compaction summary,
  as the live turn did, but a long replay is never compacted mid-turn.
- The judge sees the request, the original turn and the replay, not the earlier conversation.
