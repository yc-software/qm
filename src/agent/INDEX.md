# src/agent: one model turn, from stored history to recorded reply

Covers: `src/agent/`

This directory runs a model turn. The orchestrator calls `runTurn` with an `AgentTurnInput`: the session's stored items (`history`), the composed system prompt, the new input, a `ToolContext`, and callbacks such as `emit` (append one session item) and `saveGoal`. `runTurn` rebuilds provider messages from the items ("replay"), creates an in-memory pi `AgentSession` (the `@earendil-works/pi-coding-agent` harness that runs the model and tool loop), gives it QM's tools, records each model step back as items through `emit`, and returns an `AgentTurnResult`. Around the loop it handles steering (a message that arrives while the turn runs), approvals, stop and cancel, the wall-clock cap, model fallback, reply checks, and goals (a registered objective the model is re-prompted to keep working on). The directory also holds the tool-less model utilities (title, reply detection, judge, summaries), compaction planning (replacing old history with a summary item), the goal state machine, and runtime resolution (runtime = model id + effort level + fast mode). The tool implementations are in `src/agent/agent-tools/`; this index describes the files directly in `src/agent/`.

Example: a person writes while a turn is running. The run signal poll calls `src/agent/agent-run.ts#onSteer`, which calls `turn.prepareSteer` and queues the text into the live session with `agentSession.steer`. When the harness delivers it, `src/agent/agent-run.ts#onMessageEnd` writes a `SteeringMessage` item through `src/agent/turn-support.ts#recordSteerIntake`, which then acknowledges the signal.

## Entry points

- `src/agent/agent-run.ts#createAgent`: builds the `Agent`. Called at `src/wiring.ts#const baseAgent` (skipped when an override agent is passed) and by `scripts/compaction-bench.ts`, `scripts/memory-bench.ts`, `scripts/backfill-memory-sensitivity.ts`.
- `src/agent/runtime-choice.ts#withResolvedRuntime`: wraps that agent at `src/wiring.ts#withResolvedRuntime(`. Every `runTurn`, `compactHistory` and `shouldRespond` passes through it and gets a resolved runtime. For `runTurn` only, it also resolves, when given `resolveRoute` (wiring passes `modelRoutes.session`), the model route that `runTurn` then uses instead of routing again (`src/agent/agent-run.ts#dispatched.modelRoute ??`); reports both through `input.onRuntime` (with the route's `source` and `billing`); adds an `<environment>` note when the inference source differs from the session's last turn, unless both are on the model gateway (`src/agent/runtime-choice.ts#sourceChangeNote`); sets `tools.runtime` when `runtimeControl` is given, and attaches `governGoal` when the agent has `judge`.
- `Agent.runTurn` (`src/agent/agent-run.ts#async runTurn`): one turn segment. Called from `src/core/orchestrator.ts#deps.agent.runTurn`; a result with `runtimeHandoff` is run again by `src/core/orchestrator.ts#runAgentTurn`.
- `Agent.shouldRespond` (`src/agent/agent-run.ts#async shouldRespond`): asks a model whether to reply to the newest message (YES, NO, or REACT when reaction guidance is given). Called from `src/core/orchestrator.ts#.shouldRespond({`.
- `Agent.compactHistory` (`src/agent/agent-run.ts#async compactHistory`): writes the summary text for a compaction. Called from `src/core/orchestrator/compaction.ts#deps.agent.compactHistory`.
- Other utilities on the agent (`src/agent/agent.ts#ModelUtilities`, all optional): `oneShot`, `judge`, `screenSecurity`, `pickAckEmoji`, `generateTitle`, `suggestNextPrompt`, `summarizeApproval`, `summarizeCronEdit`, `contextTokenBudget`. `buildApp` may remove `screenSecurity` (`src/INDEX.md`, Traps).
- `src/agent/agent-run.ts#export async function oneShot`: one prompt, no tools, on a route the caller supplies. Also called at `src/wiring.ts#auto-pilot-review`, `src/wiring.ts#pi-inbox-draft` and by `scripts/auto-pilot-bench.ts`.
- `src/agent/agent-tools.ts#createAgentTools`: assembles the tool list the model sees. Its only caller outside tests is `src/agent/agent-run.ts#createTurnTools`.
- `src/agent/runtime-control.ts#createRuntimeService`: get/set behind the `runtime` tool. Wired at `src/wiring.ts#createRuntimeService(runtimeDeps, app)`; reaches a turn as `AgentTurnInput.runtimeControl` (`src/core/orchestrator.ts#runtimeControl`).
- `src/agent/runtime-choice.ts#resolveRuntimeChoice`: picks the runtime for a scope. Called from `src/wiring.ts#resolveRequestedRuntime`, `src/api/runtime-config.ts#resolveRuntimeChoice(`, `src/api/routes/admin-resources.ts#resolveRuntimeChoice(`, `src/api/slack-core-client.ts#resolveRuntimeChoice(`.
- `src/agent/runtime-choice.ts#turnModelOptions`: default effort and fast mode for a new turn request. Called from `src/api/app-turn.ts#turnModelOptions(` and `src/triggers/run-trigger.ts#turnModelOptions(`.
- `src/agent/runtime-recovery.ts#recoveredRuntime`: on a retried run, finds the runtime the `runtime` tool had already switched to. Called from `src/core/orchestrator.ts#recoveredRuntime(`.
- `src/agent/context-compaction.ts#forModelContext`, `src/agent/context-compaction.ts#planCompaction` and the budget helpers: called from `src/core/orchestrator/compaction.ts#createCompaction` and `src/core/orchestrator.ts#forModelContext(`.
- `src/agent/replay.ts#selectOverheardToImport` and `src/agent/replay.ts#overheardItem`: turn overheard channel messages into `UserMessage` items. Called from `src/core/orchestrator.ts#selectOverheardToImport(`, `src/core/orchestrator/security-screen.ts#selectOverheardToImport(` and `src/api/routes/meetings.ts#overheardItem(`.
- `src/agent/deferred-tools.ts#connectorToolsNote` and its two sibling notes: prompt text listing MCP connector tools. Called from `src/core/orchestrator.ts#connectorToolsNote(`.
- Timers: the run signal poll started in `runTurn` (`src/runs/run-signal-store.ts#startSignalPoll`), the wall-clock timers in `src/agent/turn-wall-clock.ts#raceTurnWallClock`, and the inbox poll in `src/agent/goal.ts#waitForGoalMessages` (called by the `goal` tool, `src/agent/agent-tools/goal.ts#waitForGoalMessages`).

## Can and can't

In an opted-in guest chat, `src/agent/agent-tools.ts#ref.current?.manageApp` adds the operations in `src/tools/primitives.ts#APP_MANAGEMENT_ACTIONS` to apps. Only apps offer sharing in those guest turns, keyed on `manageApp` being present (`src/agent/agent-tools.ts#const sharing`). Their share action omits `move` (`src/agent/agent-tools/control.ts#function sharingTool`); other descriptions and schemas are the same as in other chats.

Tools the model gets (`src/agent/agent-tools.ts#createAgentTools`, decided once per turn):

- Can't use `cron`, `webhook`, `admin`, skill `save`/`edit`/`share`, files `share` or apps `share` unless the config has both `signingSecret` and `apiBaseUrl` (`src/agent/agent-tools.ts#controlTools: Boolean(config.signingSecret && config.apiBaseUrl)`). Skill `save`/`edit` also need `ref.current.selfApi`. `guidance` needs `controlTools` or `surfaceTools`.
- A `readOnly` turn keeps only `memory`, `history`, `finish_silently`, `runtime`, `sessions`, `subagents` and MCP tools (`src/agent/agent-tools.ts#READ_ONLY_TOOL_NAMES`), and of the MCP descriptors only those marked `readOnly` (`src/agent/deferred-tools.ts#visibleMcpTools`).
- An `ephemeral` turn loses the tools in `src/agent/agent-tools.ts#EPHEMERAL_OMITTED_TOOLS` and the write actions of `skills` and `files`, and `execute` when it has no scratch computer (see `src/agent/agent-tools/INDEX.md`). A `memoryNotebookOnly` turn loses `cron`, `webhook`, `goal` (`src/agent/agent-tools.ts#SCHEDULING_TOOL_NAMES`). `delegateWork` removes `execute`, `code`, `background`. When `tools.appFiles` is set only `src/agent/agent-tools.ts#APP_EDIT_TOOL_NAMES` remain.
- `subagents` and `sessions` exist in a turn only when `turn.tools.sessionSyscalls` is set (`src/agent/agent-run.ts#sessionTools: Boolean(turn.tools.sessionSyscalls)`). `surfaceTools` swaps `attach` for the surface tool; the card tool needs `surfaceName === "web"`; `auto_pilot` (review, waive, policy) needs `tools.autoPilot`, and its `waive` action is marked as needing approval (`src/agent/agent-tools.ts#needsApproval`).
- No pi built-in tools, extensions, skills, prompt templates or context files are loaded: the session's tool allowlist is the names of QM's own tools (`src/agent/agent-run.ts#tools: tools.map((tool) => tool.name)`, `src/agent/agent-run.ts#createIsolatedResources`), and pi's cache warming is off (`src/agent/agent-run.ts#cacheWarming: "off"`).

The turn loop (`src/agent/agent-run.ts#async runTurn`):

- Can take a steer or a user stop mid-turn only when the agent was built with `signals` and the turn has a `runId` (`src/agent/agent-run.ts#stopSignalPoll`). `turn.cancel` aborts the session without either. A steer is accepted only while the session is streaming and not aborted; otherwise the poll leaves the signal unacknowledged (`src/runs/run-signal-store.ts#declined`).
- Can run a person-approved pending call mid-turn and steer its result in, when `turn.resolveSteeredApproval` is supplied and the session is streaming (`src/agent/turn-support.ts#runApprovedToolCall`). An approved call whose `ToolCall` is already recorded is not run again (`src/agent/turn-support.ts#ALREADY_RAN`).
- Can continue an interrupted turn without a new prompt (`continueTurn`) only if the seeded context, after dropping trailing assistant messages, ends in a user or tool-result message (`src/agent/pi-context.ts#continuableContext`); the trailing assistant messages are then hidden from the model context and pi's `agent.continue()` runs; otherwise it prompts the input.
- Can switch model after a provider failure only for codes in `src/agent/turn-fallback.ts#FALLBACK_CODES`, only if `routes.fallback` returns a route (`src/model/model-route.ts#async fallback`; which routes it can return is in `src/model/INDEX.md`), and only with room left on the wall clock. If the fallback also fails the turn throws `src/agent/turn-fallback.ts#fallbackFailed`, which reports `model_budget` with `ownKeyFailure` (the own-key side's provider, code and message; the primary when both were) when a side was billed to an own key, that side's code is not `refusal`, and either side hit the model budget.
- Retries once per turn without inline documents when a request carrying them fails with `context_too_long` or `bad_request` (`src/agent/turn-fallback.ts#DOCUMENT_REJECTION_CODES`, `src/agent/agent-run.ts#retryWithoutDocuments`).
- Re-prompts once on an empty final message, unless the turn uses surface tools, has `replyOptional`, ended on purpose, has pending approvals, made no model call, failed, was stopped, or has under 30 s left (`src/agent/turn-wall-clock.ts#emptyEndingNote`).
- Reply check (`turn.checkReply`): at most 2 `retry` and 1 `prod` verdicts per turn (`src/agent/agent.ts#REPLY_CHECK_LIMITS`). A `prod` continues only if `turn.onInterimReply` returns true. A retracted reply and its reminder prompt are removed from the live context (`src/agent/agent-run.ts#retractedMessages`).
- Has no wall-clock cap unless `turnWallClockMs` is above 0 (`src/agent/turn-wall-clock.ts#raceTurnWallClock`). `turn.turnWallClockMs` decides; the `createAgent` option (from `src/config.ts#TURN_WALL_CLOCK_SEC`, default 0) applies only when the turn omits it, and the orchestrator always passes one (`src/core/orchestrator.ts#effectiveTurnWallClockMs`). At the cap the session is aborted; if it has not settled after a 30 s grace the outcome is `abandoned`. The turn then throws `NonRetryableTurnError`, unless it was a user stop, or a cancel that the session answered within the grace (`src/agent/turn-wall-clock.ts#wallClockTurnFailure`). While an active goal has an unmet work floor the cap does not fire; the clock starts when the floor is met (`src/agent/goal.ts#createFloorCapPolicy`).
- A tool call ends the tool loop when a runtime handoff, silent finish, approval pause or swarm hold was requested (`src/agent/agent-tools.ts#pauseStampAfterToolCall`).
- A failed item write aborts the turn and is rethrown (`src/agent/agent-run.ts#persistError`).

Requests to the provider (the `onPayload` hook in `src/agent/agent-run.ts#createTurnSession`):

- Inline images and documents are replaced by placeholder text, oldest first, when the request JSON exceeds 9,000,000 bytes on the model gateway or `MAX_LLM_REQUEST_BYTES` otherwise (`src/agent/provider-payload.ts#trimPayloadToByteBudget`, `src/core/attachments.ts#MAX_LLM_REQUEST_BYTES`).
- `src/agent/provider-payload.ts#guardOutputBudget` acts only when the request's output cap is under 1,024 tokens: it raises the cap, or throws `prompt is too long` when fewer than 1,024 tokens remain after a 4,096-token margin.
- A document is sent as a native file block only for the API, provider and file-type combinations in `src/agent/document-inputs.ts#nativeDocumentFormat`; otherwise as extracted text. Extracted text is capped per turn at 100,000 characters, and further at the number of tokens left in the context window after the prompt and an 8,192-token reserve, applied as a character count (`src/agent/document-inputs.ts#createTurnDocumentInputs`, `src/core/documents.ts#fitDocumentText`). With documents attached, a payload with no message list or no user message throws.
- Captured requests keep only system and developer instructions from the message list, with binary redacted, up to 2,000,000 characters (`src/agent/provider-payload.ts#sanitizeLlmPayload`). Capture needs `captureRequests` (`src/config.ts#PI_CAPTURE_REQUESTS`, default on) and `turn.recordLlmRequest`. Each records its provider and payer; the payer comes from the gateway lookup for the model being sent, on the route the turn started with, so a fallback is recorded as it was routed (`src/agent/agent-run.ts#const billing = modelBilling(`).

Replay (`src/agent/replay.ts#reconstructMessagesFromHistory`):

- Rebuilds exact assistant messages (thinking blocks, tool calls, text) for items that carry step metadata in `body.wire.message` (`plugins/chassis/src/session-items.ts#stepMessage`); other items become plain assistant messages (`src/agent/replay.ts#legacyAssistant`). Steps that stopped `aborted` or `error` are not replayed.
- Can't replay tool-result images: their data is dropped when stored (`src/agent/step-recorder.ts#storedResultContent`) and replay shows `src/agent/replay.ts#OMITTED_IMAGE_TEXT`.
- User images are reloaded only when `loadImage` is supplied and the artifact is authorized, a vision type with the recorded MIME type, has a `sha256` that matches the bytes, is at most `MAX_VISION_IMAGE_BYTES`, and fits in 10,000,000 bytes for the whole history, newest first (`src/agent/replay-images.ts#MAX_HISTORY_IMAGE_BYTES`). Others become a text note.
- A tool call with no result item replays as an error result saying the outcome was not recorded, unless the call item stored `body.result`; a result marked `interrupted` names the stop cause (`src/agent/replay.ts#toolResultMessage`, `src/agent/context-compaction.ts#unrecordedToolResult`).

Goals (`src/agent/goal.ts#enforceGoal`):

- After each OK round the model is re-prompted while the goal is `active`. Enforcement stops on user stop, runtime handoff, approval pause, pending approvals, a failed round, or cancel (`src/agent/agent-run.ts#blocked: () =>`), on a swarm hold (`src/agent/goal.ts#goalInboxHeld`), and when a round does not end OK within the wall clock.
- A spent token cap sends one wind-down prompt and then stops, unless a goal inbox message arrives (`src/agent/goal.ts#capNoticeSent`).
- The governor (a judge call over recent work) runs every 3 rounds or 30 minutes, only when `govern` is supplied, the goal is active and its cap is not spent. It can't pause a goal unless its previous verdict was `step_back` (`src/agent/goal.ts#applyGovernorVerdict`), and can't complete a goal at a checkpoint (`src/agent/goal.ts#governGoal` turns `complete` into `continue` unless the trigger is `completion`); `enforceGoal` applies the checkpoint verdict as returned (`src/agent/goal.ts#if (verdict) applyGovernorVerdict`).
- A user stop pauses an active goal (`src/agent/turn-settle.ts#settleTurnGoal`). An objective must be non-empty after trimming and has no length limit (`src/agent/goal.ts#createGoalRecord`). A `minUsd` floor is waived when any call in the turn had no price data (`src/agent/goal.ts#grindState`).

Compaction (`src/agent/context-compaction.ts#planCompaction`):

- `src/agent/context-compaction.ts#forModelContext` is the model's view: the latest summary plus items after its `throughSeq`, without `Error` items, Slack reply receipts, retracted steps, and reasoning or narration that has no step metadata.
- `planCompaction` moves the cut earlier so a kept `ToolResult` keeps its `ToolCall`, and reuses the latest summary when it and everything after it fit the reuse budget.
- A summary must be non-empty and at most 15,000 characters (`src/agent/context-compaction.ts#validateCompactSummary`). Thresholds: `src/agent/context-compaction.ts#COMPACT_SOFT_FRACTION`, `src/agent/context-compaction.ts#COMPACT_HARD_FRACTION` (applied in `src/core/orchestrator/INDEX.md`). Keep percent: 1 to 69, default 40 (`src/agent/context-compaction.ts#COMPACT_KEEP_PERCENT`).

Runtime:

- `src/agent/runtime-choice.ts#resolveRuntimeChoice` order: a stored purpose runtime (cron, subagent, …) merged with explicit request fields; otherwise the requested model, then the session's own model if the scope setting has not changed since, then the scope setting, the org setting, the fallback. A requested model that is not approved, or a chosen model with an unavailable reason, throws `NonRetryableTurnError`; a stored scope model that is only unsupported falls back to the org setting (`src/agent/runtime-choice.ts#effectiveChatSetting`).
- The `runtime` service (`src/agent/runtime-control.ts#createRuntimeService`) refuses org scopes, another person's personal scope, and claims that fail `authorizesCapabilityScope` (`forbidden`). `set` also requires `personAuthority` and not `botActor` (`src/api/artifact-share.ts#carriesPersonAuthority`; error `authority_required`). With `individualAuth` and a personal model account (not `company`), the snapshot labels each model the person's own credentials serve with a personal source (`src/api/runtime-config.ts#withPersonalSources`). `lifetime: "scope"` saves the choice with `setRuntimeSelection`; the default `task` only hands off.
- The `runtime` service resolves personal access with the account of the running turn, not the person's saved account (`src/agent/runtime-control.ts#currentModelRequestContext().modelAccount`).
- Effort `adaptive` or `default` throws when the model does not support it (`src/agent/turn-effort.ts#applyReasoningMode`). Fast mode is dropped silently for models outside `fastModeModelIds()` (`src/agent/runtime-choice.ts#normalizeRuntimeChoice`), except that an explicit request for it on top of a stored purpose runtime throws (`src/agent/runtime-choice.ts#fast mode is not supported by`).
- Automated turns that are not cron or loop fires default to effort `xhigh` and fast mode off; infrequent cron fires get only fast mode off (`src/agent/runtime-choice.ts#turnModelOptions`, `src/core/turn-options.ts#turnRuntimePurpose`). Cron-purpose turns get `xhigh` and fast mode off in `resolveRuntimeChoice` unless a purpose runtime is stored.

Utilities (`src/agent/agent-run.ts#createAgent`):

- The `ModelUtilities` methods (Entry points) other than `contextTokenBudget` return `undefined` when `routes.utility` finds no usable credential (`src/model/model-route.ts#servable`). `compactHistory` throws instead; `shouldRespond` returns `{ respond: true }` without a model call.
- `pickAckEmoji` has a 2 s timeout and throws when the reply is not a candidate. `generateTitle` reads the first 4,000 transcript characters and throws `TitleRejected` for titles over 60 characters, markdown, or reply-shaped text (`src/agent/session-title-prompt.ts#sanitizeTitle`).
- Fixed model ids: `src/agent/session-title-prompt.ts#TITLE_MODEL_ID` (overridable by `src/config.ts#PI_TITLE_MODEL`), `src/agent/next-prompt-prompt.ts#NEXT_PROMPT_MODEL_ID`, `src/agent/utility-prompts.ts#CRON_EDIT_SUMMARY_MODEL_ID`. All three go through `routes.utility` (`src/agent/agent-run.ts#const utilityRoute`; see `src/model/INDEX.md`). Title and cron-edit summary fall back to the default utility model; next-prompt does not (on a person's own keys `routes.utility` has a fallback of its own; see `src/model/INDEX.md`). `judge` always uses the default utility model.

## State

- Session items: nothing here touches the store; every write goes through `AgentTurnInput.emit`. Written kinds: `UserMessage` (`src/agent/turn-open.ts#openTurnPrompt`); `Reasoning`, narration `AgentMessage`, `ToolCall`, `ToolResult` (`src/agent/step-recorder.ts#createStepRecorder`); `SteeringMessage` (`src/agent/turn-support.ts#recordSteerIntake`); `Wake` for system prompts injected mid-turn (`src/agent/agent-run.ts#wakeCause: "system"`); `Stop` and the stopped reply (`src/agent/turn-support.ts#recordStoppedTurn`); the final `AgentMessage` (`src/agent/agent-run.ts#surfaceReplyPending`). `ContextCompaction` items are read here and written by `src/core/orchestrator/compaction.ts#writeCompaction`.
- Goal: one `GoalRecord` object, mutated in place during the turn and saved through `turn.saveGoal` (`src/agent/turn-settle.ts#settleTurnGoal`).
- Runtime settings: reads `getRuntimeSelectionDurable`, `getBaseModelOwnDurable`, `getPurposeRuntimeDurable` (`src/agent/runtime-choice.ts#readChatRuntimeSettings`); writes `src/agent/runtime-control.ts#setRuntimeSelection` for scope-lifetime changes.
- Disk: a shared working directory `<tmpdir>/<prefix>-cwd` that is kept (`src/agent/agent-run.ts#stableCwd`) and a per-session `<prefix>-agent-` directory removed at the end (`src/agent/agent-run.ts#removeIsolatedDirs`).
- In memory only: the pi session and its messages (rebuilt from items every turn); `src/agent/context-compaction.ts#itemTokenCache` (50,000 entries, process-wide); the per-turn document anchors in `src/agent/document-inputs.ts#createTurnDocumentInputs`.
- Config read: `src/agent/agent-run.ts#agentConfigOptions` (`titleModelId`, `captureLlmRequests`, `turnWallClockMs`) and `src/agent/agent-tools.ts#coreToolOptions` (control tools, exec timeouts, background job TTLs).

## Already here, don't rebuild

- Surrogate-safe cuts: `plugins/chassis/src/text.ts#headSlice` for the head, `src/util/text.ts#tailSlice` for the tail.
- One model call with no tools: `Agent.oneShot` or `Agent.judge` (utility route), or the exported `oneShot` (Entry points) when you have a route.
- Items to provider messages: `src/agent/replay.ts#reconstructMessagesFromHistory`. Items to a plain text transcript: `src/agent/context-compaction.ts#compactTranscript`.
- Token estimates for items, cached: `src/agent/context-compaction.ts#estimateHistoryTokens`.
- The last copy of a snapshot stored on user items: `src/agent/context-snapshot.ts#retainedSnapshot` (callers use it for memory recall, roster, guidance, client-surface and app-source deltas).
- Run a recorded tool call exactly once outside the model loop: `src/agent/turn-support.ts#runApprovedToolCall`, `src/agent/turn-support.ts#resumeInterruptedToolCall`.
- Provider error from a pi session: `src/agent/pi-messages.ts#piAssistantFailure`, `src/agent/pi-messages.ts#piTurnError`.
- Request payload helpers: `src/agent/provider-payload.ts#payloadTokensWithoutBinary`, `src/agent/provider-payload.ts#promptEnvelopeWithoutHistory`.
- Elapsed and remaining time notes for tools: `src/agent/turn-wall-clock.ts#createTurnClock`.
- MCP tool search and budgeted listing: `src/agent/deferred-tools.ts#searchMcpTools`, `src/agent/deferred-tools.ts#connectorToolsNote` (2,000-token budget, 120-character descriptions).
- Lookalikes:
  - `src/agent/turn-stream.ts` subscribes to pi events for one turn; `src/runs/turn-stream.ts#createTurnStream` is a different module.
  - `src/agent/goal.ts` is the goal state machine and prompts; `src/agent/agent-tools/goal.ts` is the `goal` tool that calls it.
  - `src/agent/agent-tools.ts` assembles and filters tools; the tools themselves are in `src/agent/agent-tools/`.
  - `src/agent/compaction-bench.ts` is the benchmark library (case parsing, judge prompt); `scripts/compaction-bench.ts` runs it.
  - `src/agent/context-compaction.ts#forSearchView` is the `history` tool's view (no tool results, reasoning or narration), not `forModelContext`.
  - `src/agent/goal.ts#meterGrindCall` counts the current `runTurn`; `src/agent/goal.ts#meterGoalCall` adds to `goal.tokensUsed`, which persists.

## Files

| File                                | What it is                                                                                                                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/agent/agent-run.ts`            | `createAgent`: `runTurn` and the model utilities. Also `oneShot`, `agentConfigOptions`, `stableCwd`.                                                                            |
| `src/agent/agent-tools.ts`          | `ToolContextRef` (mutable per-turn state shared with tools), `createAgentTools` (tool list, filters, wrappers), `coreToolOptions`, `endedOnPurpose`, `pauseStampAfterToolCall`. |
| `src/agent/agent.ts`                | Types, plus reply-check limits and prompt: `Agent`, `AgentTurnInput`, `AgentTurnResult`, `ModelUtilities`, `RuntimeChoice`, `SessionRoute`.                                     |
| `src/agent/compaction-bench.ts`     | Compaction benchmark library: `parseCompactionCase`, `JUDGE_PROMPT`, `renderJudgeInput`, score axes and floors.                                                                 |
| `src/agent/context-compaction.ts`   | History views, token estimates, `compactTranscript`, `planCompaction`, thresholds, summary header and validation, interrupted-call texts.                                       |
| `src/agent/context-snapshot.ts`     | `retainedSnapshot`: finds the previous per-turn snapshot and its anchor item in history.                                                                                        |
| `src/agent/deferred-tools.ts`       | MCP connector tools: visibility filters, `searchMcpTools`, and the prompt notes listing connectors, approvals and server instructions.                                          |
| `src/agent/document-inputs.ts`      | Puts attached documents into the provider request: `nativeDocumentFormat`, `documentBlocks`, `createTurnDocumentInputs`.                                                        |
| `src/agent/goal.ts`                 | Goal record, work floor and token cap meters, prompts, governor call and verdicts, inbox wait, `enforceGoal`, `createFloorCapPolicy`.                                           |
| `src/agent/history-summary.ts`      | `summarizeHistory`: the compaction summary call through pi's `generateSummary`, with the summary instructions.                                                                  |
| `src/agent/next-prompt-prompt.ts`   | Prompt text and model id for next-message suggestion, and the chat voice profile prompt.                                                                                        |
| `src/agent/pi-context.ts`           | Edits a live pi session's context: `continuableContext`, `seedRawMessagesIntoSession`, `toPiMessage`, `omitFromModelContext`, `dropFailedAssistant`.                            |
| `src/agent/pi-messages.ts`          | Readers over pi messages: text, failures, goal work digest, cache usage sum.                                                                                                    |
| `src/agent/provider-payload.ts`     | Request payload helpers: byte-budget trim, capture sanitizing, output-budget guard, token count without binary.                                                                 |
| `src/agent/replay-images.ts`        | Reloads user images for replay from file artifacts: `artifactImageLoader`, `restoreReplayImages`.                                                                               |
| `src/agent/replay.ts`               | Items to pi messages (`reconstructMessagesFromHistory`), overheard import and rendering, `seedPriorTurns`, `recordedToolArguments`, `userPromptText`, `replayText`.             |
| `src/agent/runtime-choice.ts`       | Runtime resolution: `resolveRuntimeChoice`, `turnModelOptions`, chat setting readers, `withResolvedRuntime`.                                                                    |
| `src/agent/runtime-control.ts`      | `createRuntimeService`: get/set behind the `runtime` tool.                                                                                                                      |
| `src/agent/runtime-recovery.ts`     | `recoveredRuntime`: reads a recorded runtime handoff from the `runtime` tool results of a run.                                                                                  |
| `src/agent/runtime-types.ts`        | Types: `RuntimeRequest`, `TurnHandoff`, `RuntimeResult`, `RuntimeControl`, `RuntimeService`.                                                                                    |
| `src/agent/session-title-prompt.ts` | Title prompt, `TITLE_MODEL_ID`, `titleUserPrompt`, `sanitizeTitle`, `MAX_TITLE_CHARS`.                                                                                          |
| `src/agent/step-recorder.ts`        | `createStepRecorder`: pi messages to items with step metadata; `recordingTools`; `answersBeforeRecordedSteers`.                                                                 |
| `src/agent/turn-effort.ts`          | `applyTurnEffort` (pi thinking level) and `applyReasoningMode` (payload rewrite for `adaptive` and `default`).                                                                  |
| `src/agent/turn-fallback.ts`        | Fallback and document-rejection codes, error wrappers, the notes shown to the model after a switch.                                                                             |
| `src/agent/turn-open.ts`            | Turn opening: `turnToolRef`, `replayApprovedCalls`, `openTurnPrompt` (writes the `UserMessage`, adds the goal note).                                                            |
| `src/agent/turn-session.ts`         | `TurnSession` type: pi session, tool ref, temp directories.                                                                                                                     |
| `src/agent/turn-settle.ts`          | Turn end: `settleTurnGoal`, `turnResult`.                                                                                                                                       |
| `src/agent/turn-stream.ts`          | `subscribeTurnStream` (deltas, usage and goal metering) and `recordCapturedRequests`.                                                                                           |
| `src/agent/turn-support.ts`         | Steer and stop recording, running approved or resumed tool calls once, approval outcome notes.                                                                                  |
| `src/agent/turn-wall-clock.ts`      | `raceTurnWallClock`, `wallClockTurnFailure`, `emptyEndingNote`, `createTurnClock`.                                                                                              |
| `src/agent/utility-prompts.ts`      | Prompts and parsers for reply detection, ack emoji, cron edit summary, approval summary.                                                                                        |

## Tests

- Runner and Postgres needs: root `INDEX.md` (Tests).
- The model is faked at two levels. App-level tests use `test/support/mock-agent.ts#createMockAgent` (scripted bang commands; its `compactHistory` returns `deterministicCompactSummary`, so no summarizer runs). `test/agent-run-*.test.ts` and `test/agent-reply-check.test.ts` run the real `createAgent` loop with `globalThis.fetch` replaced or a loopback gateway server, dummy keys and no network.
- Pure unit, no database use: `test/replay.test.ts`, `test/goal.test.ts`, `test/agent-run-wall-clock.test.ts`, `test/agent-run-empty-ending.test.ts`, `test/provider-payload.test.ts`, `test/document-inputs.test.ts`, `test/turn-detection.test.ts`, `test/step-recorder-stop.test.ts`.
- `test/agent-run-replay-fidelity.test.ts`: the next turn's Anthropic or OpenAI Responses request starts with the previous request byte for byte (thinking, tool calls, steers, images, day markers), also after a Postgres round trip. This test pins replay and step recording.
- `test/agent-run-steering.test.ts` (Postgres, real timers): steers, Stop, shutdown and park, documents, the retry without documents. `test/agent-run-cancel-exit.test.ts` and `test/agent-run-continue.test.ts`: cancel, stop and resume.
- Tool list filters: `test/agent-tools-surface.test.ts` pins the exact read-only set, `test/ephemeral-session.test.ts` the ephemeral set, `test/agent-tools-runtime.test.ts` the handoff barrier.
- Wording is asserted; rewording fails the test: `test/agent-run-replay-fidelity.test.ts#14 min left before it is stopped` (clock note) and `test/agent-run-replay-fidelity.test.ts#[image could not be loaded for replay]`, `test/agent-run-cancel-exit.test.ts#because the run was cancelled`, `test/agent-run-oneshot.test.ts#reply_opener`, `test/agent-run-fast-mode.test.ts#[pi] input_transformations session=` (a log line).
- `test/agent-run-oneshot.test.ts#Create a structured context checkpoint summary` asserts on summary-prompt text that comes from pi's `generateSummary`, not from this repository.
- `test/replay.test.ts#Wednesday, December 31, 1969`: items stamped just after the epoch carry the previous day's marker (see Traps).

## Traps

- `AgentTurnResult.reply` can hold several answers: narration written before each mid-turn steer is joined in front of the closing text (`src/agent/agent-run.ts#withAnswersBeforeSteers`).
- `runTurn` writes the final `AgentMessage` item itself, even when the reply is empty. The handoff path writes none; the stopped path writes a `stopped` one only when there is partial text.
- Before the model session exists, `runTurn` already runs approved and resumable tool calls (`src/agent/turn-open.ts#replayApprovedCalls`, `src/agent/turn-support.ts#resumeInterruptedToolCall`). During that phase steers are declined and only a stop is honoured (`src/agent/agent-run.ts#stopOpening`).
- A steer still queued when the turn ends is cleared and stays unacknowledged (why `onSteer` returns `false`: `src/runs/INDEX.md`, Traps).
- A bare `createAgent` agent enforces goals with no governor.
- A work floor binds only while the goal is `active` (`src/agent/goal.ts#goalFloorApplies`). The floor-prompt branch of `enforceGoal` needs a non-active goal with an unmet floor, which `src/agent/goal.ts#goalFloorUnmet` never reports, so `goalFloorPrompt` is never selected.
- Work floors mix scopes: `minTurns` and `minUsd` count the current `runTurn` call, `minTokens` uses the persisted `goal.tokensUsed`, `minMs` uses banked `activeMs` (`src/agent/goal.ts#goalFloorMeter`). `AgentTurnInput.goalMeter` is declared but never read; `runTurn` always makes a fresh meter (`src/agent/agent-run.ts#const grindMeter = createGrindMeter()`).
- `AgentTurnInput.timezone` and `overheard` are passed by the orchestrator and `onProgress` is declared, but nothing under `src/agent/` reads them; `onProgress` is called only by `test/support/mock-agent.ts`.
- `coreToolOptions` returns `sandboxCapabilityTtlMs`, but `AgentOptions` has no such field and `src/agent/agent-run.ts#createTurnTools` does not forward it. In a real turn the tool text built from it (`src/agent/agent-tools/computer.ts#capabilityTtlMs`) uses the built-in default.
- `summarizeApproval` takes its model from the `titleModelId` option, so `PI_TITLE_MODEL` also changes approval summaries; without it they use the default utility model, not `TITLE_MODEL_ID`.
- Day markers in replayed user messages are formatted in `America/Los_Angeles`, not the turn's timezone (`src/agent/replay.ts#DAY_MARKER_FORMAT`, `src/cron/schedule.ts#DEFAULT_CRON_TIMEZONE`).
- A tool's `replayText` is recorded instead of the live result: see `src/agent/agent-tools/INDEX.md` (Traps).
- `recordingTools` records a result when the tool returns, before pi emits its tool-result message. `StepRecorder.emit` holds a tool's own `ToolResult` item until then and returns `undefined` for it (`src/agent/step-recorder.ts#executing`).
- An artifact stored without a `sha256` is never reloaded for replay (`src/agent/replay-images.ts#!artifact.sha256`); direct uploads pass `sha256: null` when they publish (`src/files/direct-file-upload.ts#sha256: null`).
- Effort `adaptive` and `default` set pi's thinking level to `off`; the real mode is applied by rewriting the request (`src/agent/turn-effort.ts#applyTurnEffort`).
- `src/agent/pi-context.ts#seedRawMessagesIntoSession` calls pi's private `_preparePromptAndToolLoadout` and `_baseSystemPromptOptions` to put the system prompt and tool list before the seeded messages. Retracted, failed and trailing continued messages are not deleted: `src/agent/pi-context.ts#omitFromModelContext` hides them from the model with pi context edits (`appendContextEdit`).
- An agent reply with `body.via` replays as a user message tagged `from="agent"`, and `seedPriorTurns` returns user-role messages only, assistant turns included. `priorTurns` are used only when no history item reconstructs (`src/agent/agent-run.ts#seedPriorTurns(priorTurns`).
- `src/agent/goal.ts#supersedeGoal` replaces a goal by mutating the same object, so every holder sees the new goal.
- `src/agent/turn-support.ts#recordStoppedTurn` writes nothing when `turn.shutdown` is aborted and the stop was not a user stop.
