# src/tools: the per-turn ToolContext and the clients behind the admin and self-API tools

Covers: `src/tools/`

`ToolContext` is the object a turn's model-facing tools call to act: run a command on a computer (a sandbox), read and write files, publish an app, use memory, manage crons and webhooks, post to the chat surface, run background jobs, call connectors. `createToolContext` builds one per turn from `ToolContextDeps` (the turn's scopes, command policy, credentials and services), and each method applies that turn's limits before it calls a dependency. The tool definitions the model sees are not here: they are in `src/agent/agent-tools/` and reach the context through `src/agent/agent-tools.ts#ToolContextRef`. The other four files are small: the action table and HTTP client of the `admin` tool, the client for calls to core's own HTTP API (the self-API), the in-turn sign-off helper (a one-use approval of a described step), and source access for a turn that edits an app. Example: the model calls `execute`; `ToolContext.execute` picks the requested credentials, evaluates the command against the command policy, throws `NeedsApproval` unless an approval covers it, opens the computer, stages the credentials as environment variables and files, runs the command, and masks the secret values in the output.

## Entry points

- `src/tools/primitives.ts#createToolContext`: called by the orchestrator while it sets up a turn (`src/core/orchestrator.ts#const baseTools = createToolContext`), its only caller outside tests. For an external conversation the orchestrator wraps the result in `src/core/orchestrator/external-tools.ts#externalTools`, a proxy that throws on most methods. The orchestrator also calls `execute` itself for cron scripts (`src/core/orchestrator.ts#runCronScript`).
- `src/tools/primitives.ts#deps.computerOrigin`: the turn's default destination, set by the orchestrator (`src/core/orchestrator.ts#computerOrigin: defaultDestination`). The `sandbox` tool's create stores it as the new computer's `origin`, where a session archive for a computer with no live harness session is linked.
- `src/tools/admin.ts#createAdminCall`: becomes `ToolContext.admin.call` when the turn has an API base URL and a capability token. The `admin` tool's actions are built from `adminOperations` in `src/agent/agent-tools/control.ts#exposedAdminOps`.
- `src/tools/self-api.ts#createSelfApiCall`: becomes `ToolContext.selfApi` under the same condition, except under security posture `strict` (`src/core/orchestrator.ts#securityPolicy.posture !== "strict"`). Its callers are skill save and edit (`src/agent/agent-tools/workspace.ts#writeSkill`), the `card` tool (`src/agent/agent-tools/card.ts#cardTool`) and the replay of an approved API request (`src/agent/turn-support.ts#approvedApiTool`); a `strict` turn has none of the three.
- `src/tools/sign-off.ts#inTurnSignOff`: called inside `createToolContext`. The resulting `signOff` is handed to `deploy.setAppPublic`, `control.createWebhook`, `control.setWebhookEnabled` (webhook disable), `control.updateWebhook`, `control.shareArtifact` and, through `signOffForget`, to memory deletes.
- `src/tools/sign-off.ts#signOffForget`: also called by the memory delete route with a route-level sign-off (`src/api/routes/surface.ts#signOffForget`).
- `src/tools/app-files.ts#createAppFiles`: called inside `createToolContext` when `deps.editingApp` is set (`src/core/orchestrator.ts#const editingApp`).

## Can and can't

Commands (`execute`, `backgroundStart`):

- Every command is evaluated by `src/policy/command-policy.ts#evaluateCommandWithLayer` against the turn's command policy and the deployment layer's rules. `deny` throws `CommandDenied`. `require_approval` throws `NeedsApproval` unless `deps.authorizeCommand` consumes an approval for the matched rule or the command (`src/tools/primitives.ts#authorizeExecution`). The ledger behind `authorizeCommand` is `src/core/orchestrator/approvals.ts#createApprovalLedger`. Command approvals are thrown as `NeedsApproval` with `completeText: "command"` (`src/tools/primitives.ts#completeText: "command"`): the command text is the whole request, so core marks the card incomplete when masking or storage changes that text (`src/core/approval-requester.ts#visibleApproval`).
- On another scope's computer (`access.crossScope`) the command must pass the turn's policy and the target computer's own. If either asks for approval, the approval key combines the owner scope with each policy's matched rule (or the command), must match exactly, and offers no session or always grant (`src/tools/primitives.ts#requires sandbox approval`).
- An approval spent on a command whose computer then fails to open is given back through `deps.restoreCommand` on the default, scratch and job-computer paths. The `sandboxId` path does not give it back. Foreground and background execution share one acquire step (`src/tools/primitives.ts#const acquire`).
- One command runs on one computer: `sandboxId` together with `scratch` is refused, and scratch needs `deps.provisionScratch` (`src/tools/primitives.ts#a command runs on one computer`); `ToolContext.scratchAvailable` tells the tool layer whether it is there (`src/tools/primitives.ts#scratchAvailable: Boolean(deps.provisionScratch)`).
- `CommandCredential.use` says whether a credential is for GitHub or GitLab, another host, or unstated; the tools do not read it, `src/core/orchestrator/credential-catalog.ts#withoutGitTokens` does.
- A credential marked `scratchOnly` overrides `sandboxId`. `execute` runs on the scratch computer and returns `scratchReroute`. `backgroundStart` runs on a job computer and returns `jobComputer`, or throws when `deps.provisionJobComputer` is absent (`src/tools/primitives.ts#scratchReroute`, `src/tools/primitives.ts#background jobs here cannot use`).
- Credentials are named per command, and each handle must be available on the turn (`src/tools/primitives.ts#credential handle is not available on this turn`). On a `sandboxId` computer they are refused cross-scope unless each was granted in the computer's owner scope, and always refused when the computer acts as its creator (`src/tools/primitives.ts#refuseForeignCredentials`).
- A credential's env key cannot replace a key of the computer's own env or a dropped proxy variable; two credentials cannot give one key different values; one execution takes at most one single-use grant, committed after the others (`src/tools/primitives.ts#materializeCredentials`). Each use is audited as `keychain.materialize`.
- `execute` masks the secret values of the command's env (the computer's env plus the staged credentials) in stdout, stderr and error text as `<redacted:credential>` (`src/tools/primitives.ts#createSecretValueMasker`; which values and encodings: `src/security/INDEX.md`). When credentials are requested, `backgroundStart` passes their env, a mask built from that env alone (not the computer's env) and the credential files to the background broker with the job (`src/tools/primitives.ts#mask: createSecretValueMasker(staged.commandEnv`).
- Timeout: the call's `timeoutSeconds`, else `deps.execTimeoutMs`, capped at `deps.execTimeoutCeilingMs` (`src/tools/primitives.ts#execTimeoutCeilingMs`). The values come from `src/config.ts#EXEC_TIMEOUT_DEFAULT_SEC` and `src/config.ts#EXEC_TIMEOUT_MAX_SEC`.
- `backgroundWrite` refuses a job on a `jobOnly` computer (`src/tools/primitives.ts#does not accept input`).

Files, apps and computers:

- `write` refuses paths under `memory/` when the turn has a memory service and a notebook scope, refuses another scope's computer, and refuses absolute paths outside the workspace (`src/tools/primitives.ts#files write needs a computer owned by this conversation`).
- `read` resolves in this order: the memory file (throws when the turn may not read that notebook), the `shared/` listing, a shared file, a parked tool output, then a file on the computer. An absolute path outside the workspace returns `outsideWorkspace` (`src/tools/primitives.ts#async read`).
- `publish` in an opted-in guest chat can create or update the caller’s apps in that chat, always by name, without adding deployment credentials (`src/tools/primitives.ts#deps.allowGuestActions`). Otherwise it is refused outside an all-internal conversation when the turn has a room check (`src/tools/primitives.ts#assertInternalRoom`) and rejects `share` and `public` (`src/tools/primitives.ts#publish does not accept sharing options`). With no `entrypoint` and no `rollbackTo` it inherits the existing app's entrypoint, and throws when there is none unless the call is a rename. `dir` may not contain `..`. It passes the actor's personal scope as owner and the turn's writable scope as `createdInScope`. Updating an existing app needs `expected`; that check is `src/deploy/deploy-service.ts#Updating an existing app requires expected`.
- The turn's auto-pilot is built from `ToolContextDeps.autoPilot` plus the turn's computer, memory and approval policy (`src/tools/primitives.ts#createAutoPilot(`). Its `credentialHost` tells a review whether a git proxy remote is on GitHub or GitLab, only for a credential this turn could use in a command (`src/tools/primitives.ts#pickCredentials`). Its `run` gives a command its `input` as stdin from a temporary workspace file that the command deletes as it starts (`src/tools/primitives.ts#tempPathBeside("input")`).
- With auto-pilot on the turn, `publish` refuses a file set that has no cleared review (`src/tools/primitives.ts#contentReviewed`, `src/auto-pilot/service.ts#contentReviewed`). In opted-in guest chats the same call requests review of the collected files before deployment and rechecks the active turn. A publish that ships no files (rollback, rename only) skips the check.
- `deps.autoPilot.fullAutonomy` is passed through to the auto-pilot service, where reviews skip the tier call and waivers are marked `fullAutonomy` (`src/tools/primitives.ts#"store" | "ask" | "fullAutonomy"`, `src/auto-pilot/service.ts#!turn.fullAutonomy`).
- For opted-in guest turns, `src/tools/primitives.ts#guestApp` checks personal ownership and creation scope for get, archive, restore and updates. Listing uses the same check. The current run is verified on each operation (`src/tools/primitives.ts#checkGuestAction`). Changing a public link also checks ownership and scope before applying the existing public link policy. App grants use the same owner and chat check in `src/api/control-service.ts#inShareAudience`.
- `setAppPublic` throws without person authority when the turn has control claims, and outside an all-internal conversation (`src/tools/primitives.ts#changing an app's public link needs its owner's authority`). The owner check and the sign-off, asked only when turning the link on, are in `src/deploy/deploy-service.ts#async setAppPublic`.
- App source: `source` and `save` need write access to the app (`src/tools/app-files.ts#assertMayEdit`). `deploy.source` and `deploy.editSource` do no access check of their own (`src/deploy/deploy-service.ts#async editSource`), so `assertMayEdit` is the only gate on this path. `sourceReader` returns `undefined` instead of throwing.
- `sandboxResources` exists only when the turn has a sandbox inventory. Its actions are `list`, `create`, `default`, `retire`. A bot turn cannot change the default computer, and `create` with `persona` needs a persona scope (`src/tools/primitives.ts#cannot change the default computer`). `create` passes the turn's `deps.memberTurn`, with `actsAsMember` false for a persona create, so a members-only or creator-run computer is made only in a member turn (`src/tools/primitives.ts#deps.memberTurn &&`).
- `restartComputer` with a memory size or an image needs a computer from the inventory and goes through its permission check; a plain restart of the default computer goes to the router.

Missing services:

- Memory methods return `null` when the turn has no memory service or no access for the operation. Deleting provider fact ids (the ones containing `:`) needs a sign-off: `memoryDelete` passes `signOffForget` as `approve`, and `src/memory/provider-router.ts#context?.approve` calls it.
- Cron, webhook, soul and share methods return `CONTROL_UNAVAILABLE` without a control service and claims (`src/tools/primitives.ts#controlOp`). Surface methods return `{ ok: false }` without a surface (`src/tools/primitives.ts#surfaceOp`), and `attach` does the same without `deps.attach`.
- `attach` results and surface `post` results describe files with the same `PostedFileMeta` shape (`src/tools/primitives.ts#files: PostedFileMeta[]`).
- `backgroundStart`, `backgroundPoll`, `backgroundStop` and `backgroundWrite` throw without a background broker; `backgroundList` returns `[]` (`src/tools/primitives.ts#BACKGROUND_UNAVAILABLE_MESSAGE`). `backgroundWatch` and `backgroundUnwatch` throw without a monitor broker (`src/tools/primitives.ts#WATCH_UNAVAILABLE_MESSAGE`). `callMcpTool` throws without an MCP service.

Sign-off, admin and self-API:

- A sign-off is asked under the key `signoff:` plus a hash of the step key, matched exactly, with no session or always grant (`src/tools/sign-off.ts#inTurnSignOff`).
- `createAdminCall` accepts only an action that is a key of `adminOperations` (`src/tools/admin.ts#Invalid admin action`), with arguments that match that operation's schema; extra properties fail, and the error names the first failing path (`src/tools/admin.ts#Invalid admin arguments`). `configure` refuses the `service-credentials` and `connectors` resources (`src/tools/admin.ts#Secret-bearing configuration`). It makes no authority check: it sends an HTTP request to `/v1/admin/...` with the turn's capability token. The routes are declared in `src/api/routes/admin.ts#/v1/admin/`.
- `createSelfApiCall` refuses paths with a `.` or `..` segment and does not follow redirects. A call with `approvedRequestId` runs in-process through `InProcessApi.listener` and throws when there is none (`src/tools/self-api.ts#approved requests run only inside core`). `createAdminCall` builds its client without a listener and never passes an approved id.

## State

- Nothing durable is owned here: no tables, no env reads, no module-level caches or timers. A `ToolContext` lives for one turn.
- Settings arrive as fields of `src/tools/primitives.ts#ToolContextDeps`.
- Side effects go through dependencies: audit records for credential use, files written to the computer, deploy records from `publish`, memory writes, deliveries through the surface.
- `InProcessApi` is a mutable holder. Wiring creates it empty and the server fills `listener` when it is built (`src/api/server.ts#deps.inProcessApi.listener = listener`).

## Already here, don't rebuild

- Asking the person to approve from inside a `ToolContext` method: throw `src/tools/primitives.ts#NeedsApproval`. The tool layer turns it into an approval card (`src/agent/agent-tools/kit.ts#blockOnApproval`). A policy denial is `src/tools/primitives.ts#CommandDenied`.
- One-use approval of a described step inside a turn: `src/tools/sign-off.ts#inTurnSignOff`. Its lookalike for HTTP routes is `src/api/action-approval.ts#routeSignOff`, which answers 202 and files a card for the exact request; the approved request is replayed through `createSelfApiCall` with `approvedRequestId`.
- Calling core's own HTTP API as the turn: `src/tools/self-api.ts#createSelfApiCall`.
- Adding an admin action: one entry in `src/tools/admin.ts#adminOperations` (description, method, path, parameter schema), plus its name in `src/tools/admin.ts#OWNER_ADMIN_ACTIONS` if owners may use it.
- Collecting a directory from a computer as deploy files: `src/tools/primitives.ts#collectTree` with `src/tools/primitives.ts#filesUnder` (bulk `exportFiles` when the sandbox supports it, else per-file reads; git metadata skipped). Both are private to the module; `publish` and the auto-pilot `collect` use them.
- `ToolContext` is the full interface. `SurfaceToolDeps` is its chat-surface part, implemented by `src/surfaces/surface-tools.ts#createSurfaceToolDeps`.

## Files

| File                      | What it is                                                                                                                                                                       |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/tools/primitives.ts` | `ToolContext`, `ToolContextDeps`, `SurfaceToolDeps`, `createToolContext`, `NeedsApproval`, `CommandDenied`, `CONTROL_UNAVAILABLE`, and the publish and command-credential types. |
| `src/tools/admin.ts`      | `adminOperations` (admin action name to method, `/v1/admin` path and schema), `OWNER_ADMIN_ACTIONS`, `createAdminCall`, `AdminToolAccess`.                                       |
| `src/tools/self-api.ts`   | `createSelfApiCall`: HTTP or in-process request to core's API with the capability header. Types `SelfApiCall`, `SelfApiResponse`, `InProcessApi`.                                |
| `src/tools/sign-off.ts`   | `inTurnSignOff` (one-use approval of a described step) and `signOffForget` (sign-off for forgetting provider facts).                                                             |
| `src/tools/app-files.ts`  | `createAppFiles`: `source`, `save` and `sourceReader` for the app a turn is editing; `source` and `save` are gated on write access.                                              |

## Tests

- Runner and Postgres needs: root `INDEX.md` (Tests).
- Command path, with stub sandboxes: `test/execute-credential-preparation.test.ts` (order is policy, provision, resolve, commit, run; conflicts and two single-use grants fail before any commit), `test/execute-approval-provision-retry.test.ts` (a spent approval is restored when provisioning fails), `test/sandbox-open-continuity.test.ts` (cross-scope: both policies, exact one-use approvals, source credentials refused), `test/execute-scratch.test.ts`, `test/exec-timeout.test.ts`, `test/background-tool-context.test.ts`.
- Files: `test/selected-sandbox-files.test.ts` (`sandboxId` routing, another scope's computer is read-only), `test/memory-file-routing.test.ts`, `test/tool-output-readback.test.ts`, `test/read-cancellation.test.ts`.
- Publish and app source, on Postgres: `test/publish-primitive.test.ts`, `test/publish-default-audience.test.ts`, `test/app-files.test.ts`.
- Control and surface fallbacks, on a full app: `test/control-tool-context.test.ts`.
- Admin: `test/admin-tool.test.ts` (loopback HTTP server, no database: fixed encoded routes, bad shapes rejected before HTTP, no redirects) and `test/admin-agent-capability.test.ts` (server-side authority on `/v1/admin`).
- Approved replays: `test/support/signed-off-action.ts#sendApproved` builds the approved-request fixture and calls `createSelfApiCall` with it.
- Several tests match error wording, so rewording a message fails them: `test/app-files.test.ts`, `test/selected-sandbox-files.test.ts`, `test/execute-scratch.test.ts`, `test/memory-file-routing.test.ts`, `test/skills-http.test.ts` (`Invalid API path`), `test/tool-output-readback.test.ts` (`expired after 30 days`).
- `test/computer-status-probe.test.ts` waits out the real `src/tools/primitives.ts#COMMAND_PATH_PROBE_TIMEOUT_MS` in two tests.

## Traps

- `read` of a parked tool output writes the full text to a file on the computer and returns a note that points at it, not the content (`src/tools/primitives.ts#copied the full output`).
- Only `execute` and `backgroundStart` on the default computer `cd` into `deps.workdir`. Commands on a `sandboxId`, scratch or job computer do not, and `read`, `write` and `publish` never apply it (`src/tools/primitives.ts#inWorkdir`).
- `PublishInput` declares `share` and `public`, but `publish` throws if either is set.
- `ToolContextDeps` declares `acl`, `layerAuth.credentialPaths` and the `publishContext` fields other than `publishMembers`, and the orchestrator passes them, but `createToolContext` reads none of them. `config` is read only by the auto-pilot approval policy (`src/tools/primitives.ts#readApprovalPolicy(`).
- `runtime`, `withdrawApproval` and `editSideChatSource` are not set by `createToolContext`. The orchestrator assigns the last two on the returned object (`src/core/orchestrator.ts#baseTools.withdrawApproval`). `runtime` is added on a shallow copy of the context (`src/agent/runtime-choice.ts#runtimeControl`), so the object the agent holds is not always the one `createToolContext` returned, and methods must not depend on `this`.
- Setting `appFiles` on the context narrows the turn's tools to `src/agent/agent-tools.ts#APP_EDIT_TOOL_NAMES`.
- `read`, `memorySearch` and `memoryRead` take a different branch when `deps.context` is set; the orchestrator always sets it.
- `backgroundPoll`, `backgroundStop` and `backgroundWrite` fall back to the turn's default computer when the broker cannot map the process id to a computer (`src/tools/primitives.ts#handleFor`).
- The tool layer recognizes `CONTROL_UNAVAILABLE` by its `code` string, not by importing the constant (`src/agent/agent-tools/kit.ts#isUnavailable`).
- `BACKGROUND_UNAVAILABLE_MESSAGE` says "up to 300s" as fixed text; the real ceiling is `deps.execTimeoutCeilingMs`.
- `create_sandbox`, `sandbox_default` and `retire_sandbox` are three admin actions on one route, `POST /sandboxes/:scope`, told apart by `value.action`. The `deployments` action reads `/apps` (`src/tools/admin.ts#deployments`).
- `createAdminCall` drops `retrySafe`, sends `auditAction` as the query parameter `action`, defaults `session` to `limit` 50, and compacts the items of a `session` response (`src/tools/admin.ts#key === "auditAction" ? "action" : key`).
- `primitives.ts` and `sign-off.ts` import each other, and `src/tools/sign-off.ts#inTurnSignOff` screens the decision with `src/core/approval-requester.ts#screenApprovalInput` and records why a disclosure is incomplete.
