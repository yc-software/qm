# QM Eval Lab

Run a repeatable task set against the QM agent loop, inspect the traces, and compare outcomes. No server or database. From a source checkout with `npm ci`:

```sh
suite=scripts/eval-lab/workspace.json
npm run eval:lab -- plan "$suite"
npm run eval:lab -- run "$suite" /tmp/trial
```

`plan` validates the suite and prints the workload without calling a model. `run` spends real tokens. It requires a QM-compatible model gateway (`MODEL_GATEWAY_URL` and `MODEL_GATEWAY_TOKEN` in the process environment). No fallback to personal provider keys. Choose canonical QM model IDs available on that account. Catalog lookup does not establish provider access. There is no model substitution.

Open `/tmp/trial/index.html` offline. Expand a task for checks, observed tool calls, prompts, replies and usage. **Pass rate is passes / graded attempts.** Exhausting either the time or model-call budget counts as a graded failure. Provider errors and unfinished attempts are counted separately and never produce a gain or regression. A failed check or a run error exits 1; interruption exits 130. Costs are QM estimates on reported usage, not a bill. Input includes cache reads and writes. Usage arrives at turn settlement and can be missing on interruption. Event times are observation times, not provider timestamps.

## Supervise, resume, compare

```sh
npm run -s eval:lab -- status /tmp/trial
npm run -s eval:lab -- report /tmp/trial > /tmp/snapshot.html
npm run eval:lab -- run "$suite" /tmp/recovered /tmp/trial
npm run -s eval:lab -- compare /tmp/base /tmp/change > /tmp/comparison.html
```

`status` emits JSON. `report` renders a snapshot even during a run. Stop with Ctrl-C. Use fresh output directories under a private parent. Resume from a stopped run: the same parsed suite and clean Git revision are required. Graded passes **and failures** carry forward; other attempts restart from scratch. The old run is never modified. A crashed worker's last snapshot can still say running. Do not resume a live run: it can duplicate spend.

For a harness comparison, run the **same one-model suite** in two clean checkouts including this runner, then `compare` the two directories. It also accepts different model IDs with otherwise identical suites. Keep the account, provider endpoint and other conditions fixed; the archive does not identify the gateway endpoint. For a model comparison in one checkout, put two IDs in `models` (baseline first). Rows pair by task ID and repeat, not completion order. Larger model lists get a summary for each model without pairwise labels. Repeats start fresh sessions, not matched random seeds; provider caching may repeat responses. Inspect errors and sample counts before drawing conclusions.

## Write a suite

Start with [workspace.json](workspace.json). Set `repeats` and `concurrency`. For paid runs set per-sample `timeoutMs` (up to Node’s timer maximum of 2,147,483,647 ms) and `maxCalls`. Both are optional; omitting them leaves only QM’s own turn limits and no suite-level spend cap. The example tests whether short tasks finish within two minutes and eight model requests, allowing for multiple reads, writes and corrections. Change those targets for your workload. The call limit counts QM model requests across turns, not transport retries. Cancellation is cooperative. Each task has a unique `id`, ordered `prompts`, optional initial text `files` keyed by exact path, and one or more `checks`. All checks must pass:

| Check       | Fields           | Observation                                                |
| ----------- | ---------------- | ---------------------------------------------------------- |
| `reply`     | `equals`         | Last reply with surrounding whitespace trimmed             |
| `contains`  | `text`           | Case-sensitive substring of the last reply                 |
| `file`      | `path`, `equals` | Exact final file content, including whitespace             |
| `tool`      | `name`, `used`   | Whether QM recorded the call, not whether it succeeded     |
| `unchanged` | —                | Final file names and contents match the starting workspace |

The runner uses `createAgent().runTurn` with a short fixed system prompt, fresh session and in-memory file map per attempt. Only file reads and writes have workspace effects. The grader observes the final map and harness events; the agent gets neither checks nor an output directory. This measures model and tool-loop behavior, **not** the production prompt, real filesystem, integrations or isolation of arbitrary executable tasks. It does not run task code.

Use trusted synthetic suites only. Prompts and file data can reach the model provider. The local archive contains the original suite, expected values and model output. Keep it private and out of Git. `manifest.json` stores `{suite,revision,startedAt,resumedFrom?}` with ISO timestamps. Each sample has a zero-based JSON file ordered by repeat, task and model. While running it draws events from an append-only `.jsonl` journal; at settlement an atomic snapshot includes the complete trace. See [run.ts](run.ts) for the event and check schemas. These are local artifacts, not authenticated attestations or a database migration.
