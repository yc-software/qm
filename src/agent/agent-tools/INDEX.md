# src/agent/agent-tools: the tools the model can call during a turn

Covers: `src/agent/agent-tools/`

Each file builds pi `ToolDefinition`s (name, description, typebox schema, `execute`) for one family of model-callable tools. `src/agent/agent-tools.ts#createAgentTools` calls every factory once per turn, groups related definitions into resource tools (one model-visible tool with an `action` field), filters the list by turn kind and wraps each tool. The tools hold little logic: they check arguments, call one method on the turn's `ToolContext` (`src/tools/primitives.ts#ToolContext`, reached as `ref.current` and named `tc` in the code; `ref` is the per-turn `src/agent/agent-tools.ts#ToolContextRef`), render the answer as text, and write a `ToolCall` and a `ToolResult` transcript item through the recorder. Example: the model calls `files` with `action: "read"`; `src/agent/agent-tools/kit.ts#resourceTool` checks the arguments against that action's schema, the `read` definition in `src/agent/agent-tools/workspace.ts#workspaceTools` records the call and calls `tc.read`, and `src/agent/agent-tools/record.ts#recordResultNow` caps, screens and stores the text.

## Entry points

- `src/agent/agent-tools.ts#createAgentTools` is the only caller of these factories outside tests. `src/agent/agent-run.ts#createTurnTools` calls it once per turn with the ref from `src/agent/turn-open.ts#turnToolRef`. It wraps every tool, innermost first: `validateSandboxTool`, `withToolApprovalGate`, `withToolSpan`, `withRuntimeBarrier`, `withTurnClock`, `withSteering`, `withRetrySafety` (page client tools skip the last).
- `src/agent/agent-tools/kit.ts#createToolKit` builds the `ToolKit` every factory receives: `ref`, `opts`, the recorder functions, `blockOnApproval`, `resourceTool`, `codingSkill`.
- Tool names the model sees, by factory:
  - `execute`, `sandbox`, `background`: `src/agent/agent-tools/computer.ts#computerTools`.
  - `code` (read, edit, write, grep, find): `src/agent/agent-tools/code.ts#codeTools`.
  - `skills` (list, search, read, save, edit, share), `files` (read, write, share), `apps` (publish, share): `src/agent/agent-tools/workspace.ts#workspaceTools`, with share from `src/agent/agent-tools/control.ts#sharingTool`.
  - `app_files` (list, read, edit, write, delete): `src/agent/agent-tools/app-files.ts#appFileTools`.
  - `auto_pilot` (review, waive): `src/agent/agent-tools/auto-pilot.ts#autoPilotTools`.
  - `memory`, `history`: `src/agent/agent-tools/recall.ts#recallTools`.
  - `subagents`, `sessions`: `src/agent/agent-tools/sessions.ts#sessionTools`.
  - `cron` (plus a share action from `sharingTool`): `src/agent/agent-tools/cron.ts#cronTools`. `webhook`, `admin`, `guidance`: `src/agent/agent-tools/control.ts#controlPlaneTools`.
  - The surface tool, named `opts.surfaceName` (default `slack`): `src/agent/agent-tools/surface.ts#surfaceTool`.
  - `card`: `src/agent/agent-tools/card.ts#cardTool`.
  - `goal` (create, get, update): `src/agent/agent-tools/goal.ts#goalTools`.
  - `attach`, `finish_silently`, `withdraw_approval`, `runtime`, `context`, `edit_source_message`: `src/agent/agent-tools/turn.ts#turnTools`.
  - One tool per page-declared client tool (`src/types.ts#ClientToolDeclaration`): `src/agent/agent-tools/client.ts#pageClientTools`.
  - Connector (MCP) tools, `tool_search`, `mcp_call`: `src/agent/agent-tools/mcp.ts#mcpTools`.
- Which tools a turn gets and the turn-kind filters: see `src/agent/INDEX.md` (Tools the model gets).
- Used from other directories: `src/agent/agent-tools/record.ts#capResultText` by `src/cron/script.ts#capResultText`; `src/agent/agent-tools/wrappers.ts#approvalCallText` by `src/api/action-approval.ts#approvalCallText` and `src/tools/sign-off.ts#approvalCallText`.

## Can and can't

- Can: turn a `NeedsApproval` thrown by a primitive into an approval card. `src/agent/agent-tools/kit.ts#blockOnApproval` pushes onto `ref.pendingApprovals`, sets `ref.pausedOnApproval` and returns a terminating result. When `ref.approvalUnavailable` is set it pushes nothing and returns a `[blocked: approval unavailable]` error (`src/agent/agent-tools/kit.ts#approvalUnavailableResult`).
- Can't: run a call whose tool declares `needsApproval` unless `ref.toolApprovalGate` accepts that exact call key or a standing grant; with no gate on the ref such a call is always blocked. A tool that declares nothing is blocked only when a gate exists and refuses the tool (`src/agent/agent-tools/wrappers.ts#withToolApprovalGate`, `src/agent/agent-tools/wrappers.ts#STRICT_TOOL_APPROVAL_REASON`). The gate a real turn gets is `src/core/orchestrator.ts#toolApprovalGate`.
- Can't: run a declared-approval call whose canonical JSON arguments exceed 16,000 chars. The check comes before the gate, so an approval or grant does not help (`src/agent/agent-tools/wrappers.ts#APPROVAL_ARGS_MAX_CHARS`).
- Can't: raise a card for a refused call when the gate added the `purpose` field to the tool and the model left it empty; the model is told to call again (`src/agent/agent-tools/wrappers.ts#approval_unasked`).
- Can: `finish_silently`, `tool_search`, `mcp_call`, `withdraw_approval` skip the gate (`src/agent/agent-tools/wrappers.ts#TOOL_APPROVAL_EXEMPT`). An `mcp_call` target is gated on its own (`src/agent/agent-tools/mcp.ts#withToolApprovalGate`).
- Can: a page client tool brings its own `needsApproval`, `approvalReason` and `approvalGrant` to the gate (`src/agent/agent-tools/client.ts#approvalGrant`), as `plugins/chassis/src/desktop-computer.ts#needsApproval` does.
- Can: `execute` runs on the conversation's computer (`scope: "scoped"`), a named sandbox (`sandbox_id`) or the per-turn scratch computer (`scope: "scratch"`). `opts.ephemeral` forces scratch and removes `background` and `sandbox_id` from the schema (`src/agent/agent-tools/computer.ts#runScopedExecute`, `src/agent/agent-tools/computer.ts#ephemeralExecParams`).
- Can: `execute` reports when the primitive moved the command to the scratch computer because it names a private credential (`src/agent/agent-tools/computer.ts#scratchReroute`).
- Limit: `timeout_seconds` is passed through and lowered only to the turn's remaining time less 30 s, and only on a turn with a wall-clock cap (`src/agent/agent-tools/computer.ts#capSeconds`, `src/agent/turn-wall-clock.ts#capSeconds`). The ceiling is applied in `src/tools/primitives.ts#execTimeoutCeilingMs`, not here.
- Can't: start a background job with `scope: "scratch"` (`src/agent/agent-tools/computer.ts#background jobs require scope`) or on an ephemeral turn (`src/agent/agent-tools/computer.ts#runCommand`).
- Can't: pass unknown fields, fields that belong to another action, or leave out required ones on `execute`, `background`, `sandbox`. `src/agent/agent-tools/computer.ts#validateSandboxTool` rejects the call before the tool runs, using `src/agent/agent-tools/computer.ts#operationFields`; it returns every other tool unchanged.
- Can't: `sandbox` `set_default` when `opts.botActor`; the action is left out of the enum (`src/agent/agent-tools/computer.ts#sandboxActions`). `memory_gib` and `image` exist only when `opts.memorySizedBackends` and `opts.sandboxImages` are non-empty.
- Can: `background` poll with `wait_seconds` blocks in 60-second slices, returns early when the turn is steered, and is capped by the turn clock (`src/agent/agent-tools/computer.ts#pollUntilSteered`).
- Can: `code` works on any path of a computer by sending shell scripts through `tc.execute`, so the primitive's command policy and approvals apply to it (`src/agent/agent-tools/code.ts#runAction`). `~/` paths are resolved from `$HOME` once per sandbox (`src/agent/agent-tools/code.ts#homeResolved`).
- Can: the first `code` edit or write per git repository per turn saves a checkpoint commit under `refs/qm/checkpoints/`, built with a temporary index so HEAD and the real index stay as they were. A failed checkpoint is reported in the result and does not stop the edit (`src/agent/agent-tools/code.ts#checkpointScript`, `src/agent/agent-tools/code.ts#checkpoint not saved before this edit`).
- Can: every `code` action attaches the first of `AGENTS.md`, `CLAUDE.md` found in each directory from the target up to the git top level, once per turn per file and content hash, and not when `ref.guideInContext` reports it already in context; nothing outside a git repository (`src/agent/agent-tools/code.ts#guideScript`, `src/agent/agent-tools/code.ts#repoGuidesShown`).
- Can't: `code` edit fails when the file's sha256 changed after it was read (`src/agent/agent-tools/code.ts#changed on the computer after it was read`); `code` write has no such check. `code` read refuses directories and binary files, shows at most `DEFAULT_MAX_LINES` lines per call, and refuses images over `MAX_VISION_IMAGE_BYTES` or not png, jpeg, gif or webp (`src/agent/agent-tools/code.ts#readImage`).
- Can: `app_files` edit takes replacements for several files in one call. The callback hands `AppFiles.save` all edited files together, and a replacement that throws ends the call before anything is saved (`src/agent/agent-tools/app-files.ts#it saves nothing if any replacement fails`).
- Can't: read or change an app's files unless the caller can manage the app; `src/tools/app-files.ts#assertMayEdit` checks on every `source` and `save`. Non-UTF-8 files can't be read or edited (`src/agent/agent-tools/app-files.ts#is not UTF-8 text`). `app_files` read returns whole lines up to the inline cap and refuses a first line longer than that (`src/agent/agent-tools/app-files.ts#cannot show part of a line`).
- Can't: write memory on read-only or ephemeral turns, or into another notebook; `scope` is accepted only for search and read (`src/agent/agent-tools/recall.ts#scope is read-only`, `src/agent/agent-tools/recall.ts#read-only wake`). add takes at most `MAX_FACTS_PER_WRITE` facts per call (`src/agent/agent-tools/recall.ts#MAX_FACTS_PER_WRITE`).
- Can't: create a goal while one is active or paused (`src/agent/agent-tools/goal.ts#goal_exists`), or with a `minUsd` floor when `ref.modelHasPrices` reports no price data (`src/agent/agent-tools/goal.ts#spend_unmeasurable`).
- Can't: cancel a goal through the tool except on a human turn, with `ref.goalRound` at 0 and a goal not created or resumed this turn; resume needs a human turn and a paused goal (`src/agent/agent-tools/goal.ts#human_required`).
- Can't: complete a goal before its floor is met (`src/agent/agent-tools/goal.ts#floor_unmet`) or without a governor verdict of `complete`. With no `ref.governGoal` the call returns `governor_undecided` and the goal stays active (`src/agent/agent-tools/goal.ts#governor_undecided`). Evidence is at most 5 files of 20,000 chars each (`src/agent/agent-tools/goal.ts#GOAL_EVIDENCE_FILE_CHARS`).
- Can't: goal `wait` unless `ref.goalInbox` is set and the goal is active (`src/agent/agent-tools/goal.ts#wait_unavailable`).
- Can't: `runtime` set while a goal is open (`src/agent/agent-tools/turn.ts#goal_in_progress`) or on a read-only turn (`src/agent/agent-tools/turn.ts#read_only`). Ephemeral turns force `lifetime: "task"`. Without `ToolContext.runtime` every call answers `runtime_unavailable` (`src/agent/agent-tools/turn.ts#runtime_unavailable`) (set by `withResolvedRuntime`, see `src/agent/INDEX.md`).
- Can't: `finish_silently` does nothing unless `ref.replyOptional` is set or the turn has surface tools (`src/agent/agent-tools/turn.ts#reply_required`).
- Can't: call any tool after `context` or a `runtime` change has set `ref.runtimeHandoff`; the call returns "Runtime handoff in progress" (`src/agent/agent-tools/wrappers.ts#withRuntimeBarrier`).
- Can't: surface `post` to another place; `channel`, `recipient` and `participants` are refused (`src/agent/agent-tools/surface.ts#post_cannot_address`). `reach` needs exactly one destination (`src/agent/agent-tools/surface.ts#reach_target`). On text-only surfaces the schema drops react, edit, delete and the fields `files`, `sandbox_id`, `emoji`, `ref`, `source`; file-less surfaces lose `files` and `sandbox_id` (`src/agent/agent-tools/surface.ts#unsupported`).
- Can't: `admin` offers only `whoami` unless `ref.current.admin.operationsAvailable`. Role `owner` then gets `src/tools/admin.ts#OWNER_ADMIN_ACTIONS`; any other role gets all of `src/tools/admin.ts#adminOperations` (`src/agent/agent-tools/control.ts#exposedAdminOps`).
- Can't: delete or re-enable a webhook with the `webhook` tool. Its actions are create, list, update (title, task, filters) and disable (`src/agent/agent-tools/control.ts#webhookDisable`).
- Can't: use `guidance` channel scope when `tc.getStandingOrder()` is not ok, or `ambientEnabled` outside channel scope. An edit passes what it read back to the primitive: the channel edit gives `tc.setStandingOrder` the prior text, the conversation edit gives `tc.soulWrite` the `soulVersion` it read (`src/agent/agent-tools/control.ts#applyEdit`, `src/agent/agent-tools/control.ts#expectedVersion`).
- Can't: `apps` share with `public` together with `toScope` or `email` (`src/agent/agent-tools/control.ts#setAppPublic`).
- Limit: `subagents` wait defaults to 60 s and its schema caps `timeoutMs` at 60,000; in background mode (delegate turns, or `backgroundSubagents` with no open goal) it only checks the mailbox (`src/agent/agent-tools/sessions.ts#backgroundSubagents`).
- Can't: an inline connector tool with a built-in tool's name is hidden (`src/agent/agent-tools/mcp.ts#is hidden because a built-in tool has the same name`).
- Limit: a page client tool times out after 10 s unless its declaration sets `timeoutMs` (`src/agent/agent-tools/client.ts#CLIENT_TOOL_DEFAULT_TIMEOUT_MS`).
- Can't: show a `card` when the precheck fails; `src/agent/agent-tools/card.ts#checkCard` reads catalog and Slack state through the self API and returns an error for the model to act on. Without `selfApi` the tool returns an error.
- Limit: result text over the inline cap is cut and parked by `src/sessions/tool-output.ts#cutIfOverCap`; without a store only `src/agent/agent-tools/record.ts#MAX_TOOL_RESULT_CHARS` less notice room is kept (`src/agent/agent-tools/record.ts#capResultText`).
- Limit: every non-empty result passes `ref.screenToolResult` when it is set, except approval and policy notices, core-authored results and a plain `[sent]` post (`src/agent/agent-tools/record.ts#screenExempt`). A quarantine verdict replaces the text and, when approvals are available, asks a person to release it (`src/agent/agent-tools/record.ts#security-screen-release`). A failed screen marks the text as not screened instead of dropping it.

## State

- Transcript: `src/agent/agent-tools/record.ts#recordCall` emits a `ToolCall` item and `src/agent/agent-tools/record.ts#logResult` a `ToolResult` item through `ref.emit`. Both write nothing when `ref.emit` or `ref.scopeLabel` is unset.
- Parked output: over-cap text is saved through `src/sessions/tool-output.ts#parkFullText` and the `ToolResult` item carries its blob sha (`src/agent/agent-tools/record.ts#blobSha`). Retention and the `tool_result_inline_tokens` setting live in `src/sessions/tool-output.ts#ToolOutputStore`.
- Goal: `ref.goal` is mutated in place and persisted with `ref.saveGoal` (`src/agent/agent-tools/goal.ts#saveGoal`).
- In memory, per turn, on `ToolContextRef`: `pendingApprovals`, `pausedOnApproval`, `silentRequested`, `runtimeHandoff`, `runtimeMutationPending`, `runtimeInFlight`, `stoppedCalls`, `approvedToolCalls`, `repoGuidesShown`, `repoCheckpoints`, `codingSkillShown`, `goalOpenedThisTurn`, `swarmHeld`.
- In memory, per `createAgentTools` call: retry marks, the result queue, quarantined mail ids and the last goal-inbox poll time (`src/agent/agent-tools/record.ts#createRecorder`); `$HOME` per sandbox (`src/agent/agent-tools/code.ts#homes`); the connector index, rebuilt after a tool call reports it stale (`src/agent/agent-tools/mcp.ts#relisting`).
- On the sandbox computer: checkpoint refs in the edited repository; during a call, a temp file beside the target, a `.b64` staging file for payloads over 64 KiB of base64, and `/tmp/.qm-grep-err.$$` (`src/agent/agent-tools/code.ts#PAYLOAD_CHUNK_BYTES`).
- Settings: exec and background-job timeouts come from `opts`, else `src/config.ts#CONFIG_DEFAULTS`; here they shape descriptions, the `wait_seconds` maximum and the default handed to the turn clock.

## Already here, don't rebuild

- A tool with several actions: `src/agent/agent-tools/kit.ts#resourceTool`. It merges definitions under one name, validates each call against the schema of the definition that owns the action, and turns a thrown `NeedsApproval` into a card.
- Recording: `recordCall` then `recordResult`; the recorder does not enforce the order (see the surface trap below). `src/agent/agent-tools/record.ts#recordCoreAuthoredResult` skips the security screen for text core wrote itself; `src/agent/agent-tools/record.ts#recordExternalResult` forces external provenance with a source label.
- Two approval mechanisms: a primitive's `NeedsApproval` (handled by `blockOnApproval`) or tool-level `needsApproval` (handled by `withToolApprovalGate`); see Can and can't.
- `retrySafe` is added to every object schema by `src/agent/agent-tools/wrappers.ts#withRetrySafety` and stripped before the tool runs. `purpose`, the card question, is added by the gate to tools that declare `needsApproval` and have no `purpose` field of their own (`src/agent/agent-tools/wrappers.ts#CALL_LABEL_SCHEMA`).
- Shared schema pieces and result builder: `src/agent/agent-tools/kit.ts#sandboxSelector`, `src/agent/agent-tools/kit.ts#outboundFilesSchema`, `src/agent/agent-tools/kit.ts#outboundSandboxSchema`, `src/agent/agent-tools/kit.ts#export function text`.
- List paging, ordering and one-line previews: `src/agent/agent-tools/listing.ts#pageOf`, `src/agent/agent-tools/listing.ts#listOrder`, `src/agent/agent-tools/listing.ts#previewText` (used by `cron` and `webhook` list).
- Exact-text replacement: pi's `createEditTool` run over in-memory `operations`, in `code` edit and `app_files` edit. `guidance` edit uses `src/agent/agent-tools/control.ts#replaceUnique`.
- Three file families with the same action names. `files` read and write go to `tc.read` and `tc.write` on workspace-relative paths. `code` runs shell on any computer path. `app_files` edits an app's saved source held by QM, not a computer.
- `src/agent/agent-tools/surface.ts#capText` slices call text for the record; `src/agent/agent-tools/record.ts#capResultText` cuts result text to head plus tail with a notice.
- `src/agent/agent-tools/kit.ts#control_unavailable` is the control-plane "not available on this turn" result. `recall.ts` has its own local `unavailable` for memory.
- `sessionTools` the factory builds both tools; `opts.sessionTools` the flag removes them.

## Files

| File                                  | What it is                                                                                                                                                             |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/agent/agent-tools/app-files.ts`  | `appFileTools`: `app_files` list, read, edit, write, delete over the side-by-side app's saved source (`src/tools/app-files.ts#AppFiles`).                              |
| `src/agent/agent-tools/auto-pilot.ts` | `autoPilotTools`: `auto_pilot` review and waive; renders verdict, findings, waivers and tier.                                                                          |
| `src/agent/agent-tools/card.ts`       | `cardTool`, `checkCard`: the web `card` tool and its precheck of app catalog and Slack install or link state.                                                          |
| `src/agent/agent-tools/client.ts`     | `pageClientTools`: one tool per page-declared client tool; waits for the page's result through `tc.awaitClientResult`.                                                 |
| `src/agent/agent-tools/code.ts`       | `codeTools`: `code` read, edit, write, grep, find as shell scripts; repository guide attach and edit checkpoints.                                                      |
| `src/agent/agent-tools/computer.ts`   | `computerTools`: `execute`, `sandbox`, `background`. `validateSandboxTool`: strict argument checks for those three.                                                    |
| `src/agent/agent-tools/control.ts`    | `controlPlaneTools`: `webhook`, `guidance`, the `share` factory `sharingTool`, and the role-filtered `admin` tool.                                                     |
| `src/agent/agent-tools/cron.ts`       | `cronTools`: the `cron` tool (create, list, get, runs, patch, delete, run, disable, retarget, note) and its line formatters.                                           |
| `src/agent/agent-tools/goal.ts`       | `goalTools`: `goal` create, get, update (complete, resume, cancel, wait); floor check, governor verdict, evidence files.                                               |
| `src/agent/agent-tools/kit.ts`        | `createToolKit`, type `ToolKit`: recorder, `blockOnApproval`, `resourceTool`, `codingSkill`; shared schemas, `text`, `blockedForApprovalText`, `outsideWorkspace`.     |
| `src/agent/agent-tools/listing.ts`    | List helpers: `pageOf`, `listOrder`, `previewText`, `previewTrims`.                                                                                                    |
| `src/agent/agent-tools/mcp.ts`        | `mcpTools`: connector tools, inline or behind `tool_search` and `mcp_call`; per-call approval and relisting.                                                           |
| `src/agent/agent-tools/recall.ts`     | `recallTools`: `memory` (search, read, add, edit, delete) and `history` (query or seq).                                                                                |
| `src/agent/agent-tools/record.ts`     | `createRecorder`: `recordCall`, `recordResult` and variants; caps, parks and screens results, delivers session mail. Exports `capResultText`, `MAX_TOOL_RESULT_CHARS`. |
| `src/agent/agent-tools/sessions.ts`   | `sessionTools`: `subagents` (open, read, send_message, wait) and `sessions` (list, search, read, send_message, new, fork, pin, unpin).                                 |
| `src/agent/agent-tools/surface.ts`    | `surfaceTool`: the chat-surface tool (post, reach, react, edit, delete, read_thread, whats_new, search), trimmed for text-only or file-less surfaces.                  |
| `src/agent/agent-tools/turn.ts`       | `turnTools`: `attach`, `finish_silently`, `context`, `runtime`, `withdraw_approval`, `edit_source_message`.                                                            |
| `src/agent/agent-tools/workspace.ts`  | `workspaceTools`: skills list, search, read, save, edit; files read, write; apps publish. Exports `previousPublishFailure`.                                            |
| `src/agent/agent-tools/wrappers.ts`   | Per-tool wrappers: retry marks, turn clock, steering, approval gate, trace span, runtime barrier. Exports `approvalCallText`, `CALL_LABEL_SCHEMA`, `takesCallLabel`.   |

## Tests

- Runner and Postgres needs: root `INDEX.md` (Tests).
- `test/code-tool.test.ts` calls `codeTools(createToolKit(ref))` directly, without the wrappers, in a temp dir; it needs `sh` and `git`. It pins read numbering, paging and image limits; edit exact replace, kept permissions and the stale-file refusal; write in commands under 128 KiB; git-aware grep and find; one-time guide attachment; one checkpoint commit per repository per turn.
- `test/card-tool.test.ts` is a pure unit test of `checkCard` with a fake API function: per card kind, the API state decides between the card, "already done" and an error.
- `test/scope-pins.test.ts` builds `sessionTools` directly with a hand-made kit and uses the database; it asserts on the result wording of `sessions` pin, list and unpin.
- `test/public-architecture-docs.test.ts` asserts on the source text of the `TOOL_APPROVAL_EXEMPT` line in `src/agent/agent-tools/wrappers.ts`; changing the set or reformatting the line fails it.
- Most other behavior here is exercised through `createAgentTools`, not these factories, for example `test/agent-tools-results.test.ts`, `test/agent-tools-sandbox.test.ts` and `test/goal-tools.test.ts`.

## Traps

- Inner tool names never reach the model or the transcript. `workspace.ts` defines `list_skills`, `search_skills`, `skill`, `save_skill`, `edit_skill`, `read`, `write`, `publish`; they run as actions of `skills`, `files`, `apps`, and their records carry those names (`src/agent/agent-tools/workspace.ts#discoverSkills`).
- A tool result can carry more than the tool's output. `src/agent/agent-tools/record.ts#deliverMessages` appends pending session mail to whichever non-terminating result is recorded next and acknowledges it after the result is stored; mail the screen quarantines is withheld and, when approvals are available, pauses the turn. With an active goal the recorder also appends goal-inbox (swarm) messages, at most every `GOAL_INBOX_POLL_MS`, or the held note while setting `ref.swarmHeld` (`src/agent/agent-tools/record.ts#GOAL_SWARM_HELD_NOTE`).
- `recordResult` runs under one queue key, so the results of parallel tool calls are capped, screened and stored one at a time (`src/agent/agent-tools/record.ts#resultQueue`).
- A result that carries the `src/agent/replay.ts#replayText` symbol is turn-local: the model sees the real text now, the stored `ToolResult` holds the replay text, and the text is never parked (`src/agent/agent-tools/record.ts#turnLocal`). Connector descriptors with `shared` and shared memory search hits use it (`src/agent/agent-tools/mcp.ts#replayText`, `src/agent/agent-tools/recall.ts#replayHits`).
- The approval gate calls the wrapped tool with `(callId, params)` only, so pi's `signal`, `onUpdate` and `ctx` never reach a gated tool; tools read `ref.abortSignal` (`src/agent/agent-tools/wrappers.ts#rawParams`).
- `code` is built with `resourceTool` but is not in `src/agent/agent-tools/wrappers.ts#RESOURCE_TOOL_NAMES`, so the gate identifies it as plain `code`, while the listed tools are identified per action (`files:read`).
- When a call is aborted, `withRuntimeBarrier` adds its id to `ref.stoppedCalls`. Later `recordCall` and `recordResult` for that id write nothing, while the tool's promise may still finish (`src/agent/agent-tools/wrappers.ts#finished after the turn stopped`). Tools marked `handlesAbort` in `src/agent/agent-tools.ts#handlesAbort` (`execute`, `goal`, client tools) are not raced against the abort signal.
- `context` and a non-get `runtime` call wait for every in-flight tool call first, and other calls are refused meanwhile (`src/agent/agent-tools/wrappers.ts#runtimeMutationPending`).
- The first `code` call of a turn, or the first `execute` or background start that returns output, appends the whole `coding` skill to its result, unless it is already in context (`src/agent/agent-tools/kit.ts#codingSkill`).
- `admin`'s action list is fixed when the tools are built. With `ref.current` null at that moment the schema lists every operation, but a call still fails (`src/agent/agent-tools/control.ts#Admin API is not available on this turn`). `turnToolRef` sets `current` before a turn's tools are built, so only other callers reach that branch.
- `subagents` decides background mode at build time for its description and schema, and again on each call for behavior (`src/agent/agent-tools/sessions.ts#const background`). Its `noComputer` argument reaches the syscall as `readOnly` (`src/agent/agent-tools/sessions.ts#readOnly: p.noComputer`).
- "Deferred" connector tools are the descriptors without `catalog` (`src/agent/deferred-tools.ts#deferredMcpTools`): they get no tool of their own. `tool_search` and `mcp_call` exist only when at least one deferred descriptor is present at build time (`src/agent/agent-tools/mcp.ts#connectorTools`).
- `cron` has a `disable` action and no enable; resuming goes through `patch` with `enabled: true` (`src/agent/agent-tools/cron.ts#cronSetEnabled`).
- `files` read passes `errorCode !== undefined` in the `coreAuthored` position, so a read that failed with an error code skips the security screen (`src/agent/agent-tools/workspace.ts#errorCode !== undefined`).
- Surface argument errors such as a missing `text` store a `ToolResult` with no `ToolCall` before it; `recordCall` runs only after those checks (`src/agent/agent-tools/surface.ts#const missing`).
