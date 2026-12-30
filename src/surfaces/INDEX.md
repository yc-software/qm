# src/surfaces: shared chat-surface code, the Ando and Teams hosts, Slack installation, relays to the person's client

Covers: `src/surfaces/`

A surface is a place where people talk to the agent: Slack, a generic-chat host (Ando, Microsoft Teams, Discord, a partner chat) or the web and desktop client. This directory holds what surfaces share and a few concrete pieces: the `Surface` contract and registry; the turn driver, which submits an inbound message as a turn, waits for the run and presents acknowledgement, reply and refusal; the functions behind the model's surface tool (post, reach, react, edit, delete, read, search, standing orders); the pending-approval store and the delivery of its cards; Slack app installation (stored tokens, HTTP event receiver, bridge to a managed install service, per-tenant runtime reconciler); the Ando and Teams hosts (webhook in, `GenericChatClient` out); and relays to the person's open browser or desktop app (desktop tool calls, UI canvas, UI state). Callers are the API routes, `src/wiring.ts`, `src/start.ts`, the orchestrator and the Slack plugin in `src/slack`. The subdirectories `discord` and `generic-chat` have their own indexes. Example: Teams posts an activity to `/v1/surfaces/teams/activities`; `src/surfaces/teams/inbound.ts#createTeamsInbound` verifies the bearer JWT, turns the activity into a generic-chat protocol 2 event and calls `dispatch`; the generic-chat code runs the turn through `src/surfaces/turn-driver.ts#runSurfaceTurn` and posts with the Teams client wiring hands it (`src/wiring.ts#chatRuntime(teamsChat`).

## Entry points

HTTP (routes are declared under `src/api/routes`; the handlers are here):

- `POST /v1/surfaces/ando/events` (`src/api/routes/generic-chat-events.ts#/v1/surfaces/ando/events`) → `handle` of `src/surfaces/ando/inbound.ts#createAndoInbound`.
- `POST /v1/surfaces/teams/activities` (`src/api/routes/generic-chat-events.ts#/v1/surfaces/teams/activities`) → `handle` of `src/surfaces/teams/inbound.ts#createTeamsInbound`.
- `POST /slack/events/app/:target` (`src/api/routes/slack-events.ts#handleSlackAppEvents`) → `src/surfaces/slack-http-receivers.ts#async handleHttpEvent`. `target` is `base` or a persona id. This route and `GET /v1/slack/oauth/callback` (target before the first dot of `state`) take their tenant from the target through the `slack_app` key (`src/api/routes/slack-events.ts#slack_app`); `base` names a tenant only while exactly one tenant has a base row, so with several an unmanaged base app can neither finish OAuth nor receive events.
- `POST` and `DELETE /v1/slack/managed/installation`, `POST /v1/slack/managed/events` (`src/api/routes/admin.ts#/v1/slack/managed/installation`; the tenant is chosen in `src/api/routes/admin/slack-relay.ts#managedSlackRequest` and `src/api/routes/admin/slack-relay.ts#managedSlackEvent`) → `src/surfaces/slack-managed.ts#async handle(`.
- `GET /v1/slack/oauth/callback` (`src/api/routes/admin/slack-installation.ts#slackOAuthCallback`) → `src/surfaces/slack-installation.ts#async completeOAuth`.
- Admin Slack routes (`src/api/routes/admin/slack-installation.ts#putSlackInstallation` and its neighbours) call the store's `set`, `attachHttpApp`, `createApp`, `deleteApp` and config-token methods, and the managed client's `start`. `putSlackInstallation` runs `src/surfaces/slack-installation.ts#validateSlackInstallation` before `set`; given a signing secret and no app token it calls `attachHttpApp` instead.
- Admin Teams routes: `src/api/routes/admin/teams.ts#putTeams` tests the credentials with `src/surfaces/teams/client.ts#requestTeamsToken`; `src/api/routes/admin/teams.ts#getTeamsAppPackage` serves `src/surfaces/teams/manifest.ts#teamsAppPackage`.
- `POST /v1/web/desktop/calls/:callId/claim` and `…/result` (`src/api/routes/desktop-calls.ts#desktopCallRoutes`) → `src/surfaces/desktop-calls.ts#claimDesktopCall`, `src/surfaces/desktop-calls.ts#answerDesktopCall`.
- `/v1/ui/canvas`, `/v1/ui/observe`, `/v1/ui/canvases/:sessionId` (`src/api/routes/ui-canvas.ts#uiCanvasRoutes`, which also holds the permission checks) → `src/surfaces/ui-canvas.ts#writeUiCanvas`, `src/surfaces/ui-canvas.ts#readUiCanvas`, `src/surfaces/client-relay.ts#relayToClient`.
- `PUT /v1/ui-state` (`src/api/routes/surface.ts#putUiState`) → `src/surfaces/ui-state.ts#storeUiState`.

Boot and background:

- `src/wiring.ts#createSurfaceRegistry` registers `src/surfaces/slack/adapter.ts#createSlackSurface` and generic-chat surfaces for Discord, Ando, Teams and, when configured, the partner chat.
- `src/wiring.ts#createApprovalStore(` builds the approval store with card routes for Slack and the chat hosts and a fallback route for automation turns. `src/wiring.ts#approvalDeliverySweeper` runs its `deliverPending` every 30 s under the `approval-deliveries` advisory lock; it starts in `src/wiring.ts#function startBackground`, so only in a process with background work enabled.
- `src/wiring.ts#function chatRuntime` takes the Ando and Teams clients and builds generic-chat turns, inbound and a delivery relay per host; the relays also start in `startBackground`.
- `src/wiring.ts#createSlackInstallationStore(` over the `slack_installation` map.
- `src/start.ts#createManagedSlack(`, only when env `QM_SLACK_SERVICE_URL` is set.
- `src/start.ts#slackRuntimeFor` creates one `src/surfaces/slack-runtime.ts#createSlackRuntimeReconciler` per tenant and decides which stored or env config it loads; `src/start.ts#createTenantSlackRuntimes` discovers tenants; `src/start.ts#slackInstallation.onSet` reconciles when an admin changes the stored install.

Per turn:

- `src/surfaces/turn-driver.ts#runSurfaceTurn`: called from `src/slack/turn-handler.ts#runSurfaceTurn` and `src/surfaces/generic-chat/turns.ts#runSurfaceTurn`. It needs a `TurnFlow` (`src/surfaces/turn-flow.ts#createTurnFlow`, built in `src/slack/index.ts#createTurnFlow(core, "slack")` and in generic-chat turns) and a `SurfaceTransport` (implemented in `src/slack/turn-transport.ts#SurfaceTransport` and `src/surfaces/generic-chat/transport.ts#SurfaceTransport`).
- `src/surfaces/run-wait.ts#createRunWaiter`: the `waitRun` of both flows (`src/api/slack-core-client.ts#createRunWaiter`, `src/surfaces/generic-chat/turns.ts#createRunWaiter`).
- `src/surfaces/surface-tools.ts#createSurfaceToolDeps`: called once per turn (`src/core/orchestrator.ts#createSurfaceToolDeps`); returns the `src/tools/primitives.ts#SurfaceToolDeps` object the tool layer calls, or `undefined`.
- `src/surfaces/registry.ts#turnCapabilities` and `src/surfaces/registry.ts#surfaceToolPrompt`: what the orchestrator reads for a turn's capabilities and the surface tool's text.
- `src/surfaces/desktop-calls.ts#desktopCallFor`: the relay behind the `desktop` tool (`src/core/orchestrator.ts#desktopCallFor`). `src/surfaces/desktop-calls.ts#desktopInstallationOfTurn` runs when a web turn that carries a desktop client id is submitted (`src/api/routes/web-turns.ts#desktopInstallationOfTurn`).
- Retry and replay of surface posts: `src/surfaces/surface-tools.ts#resolveRunPosts` (`src/core/orchestrator.ts#resolveRunPosts`), `src/surfaces/surface-tools.ts#replayRecordedSurfaceAnswer` (`src/core/orchestrator/turn-replay.ts#replayRecordedSurfaceAnswer`), `src/surfaces/surface-tools.ts#enqueueDirectReply` (`src/core/orchestrator/reply-check.ts#enqueueDirectReply`).
- `src/surfaces/approval-store.ts#deleteApprovalCards`: called when approvals are withdrawn (`src/core/orchestrator/approvals.ts#withdrawCallApprovals`) or expire (`src/core/approval-requester.ts#expireStaleApprovals`).

Text the model reads that is defined here: `src/surfaces/slack/adapter.ts#SLACK_PROMPT_HINTS`, `src/surfaces/reactions.ts#reactionInstruction`, `src/surfaces/reactions.ts#reactionDetectGuidance`, `src/surfaces/turn-driver.ts#HANDOFF_INSTRUCTION`, and the desktop tool's result texts such as `src/surfaces/desktop-calls.ts#DESKTOP_PERSON_ONLY_TEXT`. The `[[react: …]]` reply directive those texts describe is parsed by `src/surfaces/reactions.ts#extractReactions`.

## Can and can't

- A turn origin can carry a host-selected connector and source ids for either audience (`src/surfaces/contract.ts#TurnSurfaceOrigin`). The connector selection does not change the audience.

Surface tools (`src/surfaces/surface-tools.ts`):

- Exist only when the turn is not strict read-only, `input.surfaceTools` is set and there is a default destination (`src/surfaces/surface-tools.ts#surfaceToolsActive`).
- Can post to the current conversation, under a message (`opts.ts`) or to the channel root (`broadcast`), with files. Files are refused when the destination is text-only for this turn or its surface declares `noFiles` (`src/surfaces/surface-tools.ts#textOnly(destination)`, `src/surfaces/surface-tools.ts#capabilities.noFiles`). A turn running live on its own surface is never text-only (`src/surfaces/registry.ts#turnCapabilities`).
- Can `reach` another channel, person or group DM: exactly one selector, and at most 5 successful reaches per turn (`src/surfaces/surface-tools.ts#crossConversationPosts >= 5`). It lets the resolver open a new group DM only when the post has text or files (`src/surfaces/surface-tools.ts#mayOpenGroup`) and the turn may read the surface.
- Can react, edit and delete. React is refused on a `principal` destination (`src/surfaces/surface-tools.ts#d.destination.type === "principal"`). Edit works on a `group` destination, on a Slack destination, and on another registered surface only when this turn runs live on it (`src/surfaces/registry.ts#editableIn`). React and delete are refused where the turn is text-only.
- Reading (`readThread`, `whatsNew`, `search`) is off when the Slack account has an external policy, or when the audience is not all-internal and the destination's audience scope differs from the turn's scope (`src/surfaces/surface-tools.ts#externalAccount`, `src/surfaces/surface-tools.ts#crossScopeReadBlocked`). `readThread` and `whatsNew` pull the current conversation through one helper (`src/surfaces/surface-tools.ts#pullHere`).
- Live reads of the current conversation send `ownRoom`, true only when the destination's audience scope is the turn's scope, so a room's trust never covers a read made from elsewhere (`src/surfaces/surface-tools.ts#const ownRoom`).
- `search` reads the stored mirror when the home surface is mirrored; otherwise it pulls this conversation live, or errors when `source: "mirror"` was asked for. `source: "slack"` is a live search as the person: refused on a bot actor's turn, needs an all-internal room, and reports when the person has no connected Slack login, with where to connect it (`src/surfaces/surface-tools.ts#liveAudience?.internalRoom`, `src/surfaces/surface-tools.ts#result.liveSearch === "unconnected"`). Caps: 200 messages per read, 10 hits by default and 40 at most, 200-character snippets (`src/surfaces/surface-tools.ts#SURFACE_SEARCH_MAX`, `src/surfaces/surface-tools.ts#SURFACE_READ_MAX`).
- Standing orders are per channel: none in a DM, and a bot actor's turn can't set them (`src/surfaces/surface-tools.ts#cannot change this channel's guidance`). Each set is audited as `src/surfaces/surface-tools.ts#surface.policy.set`.
- A Slack or group post whose `<@id>` mentions are not in the conversation roster still goes out; the result carries a note (`src/surfaces/surface-tools.ts#unknownMentions`). When the directory lookup for the roster fails, the failure is logged and no note is added (`src/surfaces/surface-tools.ts#surface: mention roster`).
- For a Slack or group post or edit, the tool waits up to 1 s for the delivery to settle so it can return the message `ts` or the failure (`src/surfaces/surface-tools.ts#DELIVERY_SETTLE_WAIT_MS`); a failed settle read is reported with its full error and returns no `ts` (`src/surfaces/surface-tools.ts#surface delivery settle check`).

Turn driver and flow:

- An unprompted turn stays quiet on error, refusal or a missing approval card and logs instead (`src/surfaces/turn-driver.ts#staying quiet`). On a prompted turn the note goes into the conversation if an ack text was already posted (for a refusal, also always in a DM), otherwise privately (`src/surfaces/turn-driver.ts#postPrivate`). A `security_quarantine` refusal on a prompted turn is always posted in the conversation (`src/surfaces/refusals.ts#refusalDelivery`). Note wording: `plugins/chassis/src/failure-copy.ts#standaloneFailureText`, else `plugins/chassis/src/failure-copy.ts#userFacingFailureClause`.
- When the turn queued a run, has an `outboxOnly` surface origin (set by the Slack plugin, `src/slack/turn-handler.ts#outboxOnly: true`) and `src/delivery/run-result-delivery.ts#outboxReply` says the run's delivery carries the result, the driver posts nothing: it releases the in-flight pin, applies the reply's reactions and leaves the reply to the `run:` delivery (`src/surfaces/turn-driver.ts#body.surfaceOrigin?.outboxOnly`).
- `waitRun` throws `run_stalled` after 300 s without a change in the run's status, attempts or lease (`src/surfaces/run-wait.ts#RUN_STALL_BUDGET_MS`); `callCore` turns that into a "taking unusually long" message (`src/surfaces/turn-flow.ts#run_stalled`).
- A failed delivery ack is retried 4 times (after 2, 5, 15, 30 s), then dropped with a log line (`src/surfaces/turn-flow.ts#ACK_RETRY_DELAYS_MS`).
- An inbound reaction becomes a turn only when it is on a message, has a reactor that is not the bot, and is in a DM, on the bot's message or on a followed thread root (`src/surfaces/reactions.ts#shouldSurfaceReaction`).
- `src/surfaces/reactions.ts#withinReactionBudget` trims a reply's reactions to 5 (`src/surfaces/reactions.ts#MAX_REACTIONS_PER_TURN`).
- Inbound files are capped in number per turn and in size per file (`src/core/attachments.ts#MAX_INBOUND_FILES`, `src/core/attachments.ts#MAX_ATTACHMENT_BYTES`; see `src/core/INDEX.md`); a skipped or unreadable file becomes an issue string for the person, not an error (`src/surfaces/attachments.ts#processInboundFiles`).

Approvals:

- `src/surfaces/approval-cards.ts#approvalButtons` offers "Allow session" and "Allow always" unless the approval's `grantModes` sets them to false (`src/surfaces/approval-cards.ts#standingChoices`).
- A request from the `web` surface gets a card delivery only when its session tree root is fire-and-forget or the record already carries `cardTo`. In the fire-and-forget case, and for a non-web request that no route can place, the card goes to the requester as a `principal` destination with `webHome`. Requests by a system actor get no such fallback (`src/surfaces/approval-store.ts#withCardHome`, `src/surfaces/approval-store.ts#cardDestination`).
- Approvals of one batch share a card only when every one of them is delivered to a `principal` destination; otherwise each gets its own (`src/surfaces/approval-store.ts#apart`). Taking the batch leader re-delivers the remaining members one by one (`src/surfaces/approval-store.ts#rehome`).

Desktop calls, canvas, UI state:

- Which turns may drive the desktop is decided in core (see `src/core/INDEX.md`, Can and can't); any other turn gets `src/surfaces/desktop-calls.ts#DESKTOP_PERSON_ONLY_TEXT`.
- A call needs `code`, or `list: true` (`src/surfaces/desktop-calls.ts#DESKTOP_CODE_REQUIRED_TEXT`). The first desktop app to claim it runs it. A call pinned to the turn's client window is not given to another client; a call pinned to a machine (named in the call, or the proven Mac the turn was typed on) refuses other machines (`src/surfaces/desktop-calls.ts#call.clientId !== clientId`, `src/surfaces/desktop-calls.ts#it is for machine`); only the claimer's result is accepted (`src/surfaces/desktop-calls.ts#call?.claimedBy !== clientId`). A `list` call waits 2 s and returns every app that answered (`src/surfaces/desktop-calls.ts#LIST_WAIT_MS`).
- When no desktop app answers, `src/surfaces/desktop-calls.ts#noDesktop` returns the note that decides whether the agent suggests the app and with what sentence. Whether it already did, or was turned down, is left to the model to read from the conversation; nothing records it.
- A Mac gets a stable installation id only when the instance has a portal URL and a replay store to verify its possession proof (`src/surfaces/desktop-calls.ts#no public URL or replay store`).
- A canvas (html, css, js, flags) must serialize to at most 65,536 bytes (`src/surfaces/ui-canvas.ts#UiCanvasTooLargeError`, `src/surfaces/ui-state.ts#UI_STATE_MAX_BYTES`). `storeUiState` refuses a write older than the stored `updatedAt` (`src/surfaces/ui-state.ts#refusedAt`).
- Per-person settings are declared with their types in `src/surfaces/user-settings.ts#USER_SETTINGS` and stored as UI state under their key. What `PUT /v1/ui-state` accepts for them is in `src/api/routes/INDEX.md`.

Slack installation:

- An app is connected by `set` (bot token plus app-level token, Socket Mode), by `attachHttpApp` (bot token plus signing secret) or by `createApp` followed by `completeOAuth`. `set` writes the base app only; persona apps are stored by the other two, so they always receive events over HTTP (`src/surfaces/slack-installation.ts#keyFor`). Configuration tokens authorize manifest operations, not workspace verification. OAuth verifies the exchanged bot token with `auth.test` even when the exchange omits the enterprise ID. Persona OAuth URLs preselect the bound team (`src/surfaces/slack-manifest.ts#slackOAuthAuthorizeUrl`). Delivery skips pending and unbound apps before verification, propagates failures and respects Slack's Retry-After per tenant and version, including non-JSON throttles (`src/surfaces/slack-workspace.ts#cache.retryAt`). Without a usable delay, retries are spaced from the start of the last request at [Slack's recommended one call per second per method](https://docs.slack.dev/apis/web-api/rate-limits/#burst-limiting) (`src/surfaces/slack-workspace.ts#SLACK_WEB_API_REQUEST_SPACING_MS`), not from the time the request failed. Both writers pair the persona id with its verified workspace (`src/surfaces/slack-installation.ts#installationTarget`); a record that fails the workspace comparison cannot serve as a persona app (`src/surfaces/slack-workspace.ts#personaBindingError`).
- A saved token can provision, update icons or delete apps for personas only in the team and enterprise authorized on explicit admin save (`src/surfaces/slack-installation.ts#getStoredConfigToken`). `personaWorkspace` on a configuration token records that permission, not a claim about the token from Slack. Refresh preserves the binding and commits only if the stored refresh reference is still current (`src/surfaces/slack-installation.ts#putConfigToken`). Base provisioning does not grant persona access, and unbound credentials remain base-only.
- `createApp` needs the store's public URL and a Slack App Configuration token, passed in or stored (`src/surfaces/slack-installation.ts#PUBLIC_WEB_URL must be configured`, `src/surfaces/slack-installation.ts#resolveConfigAccessToken`). Despite the error text, wiring passes `config.publicUrl` (`src/config.ts#const publicUrl`).
- The managed service can't replace an admin-connected app. `set`, `attachHttpApp` and `createApp` mark the record `serviceBlocked`, and `setManaged` refuses while that is set or while an active install has no `installId` (`src/surfaces/slack-installation.ts#record.serviceBlocked`). Only `enableManaged` clears the mark; the managed client's `start` calls it and fails while an admin app is still active (`src/surfaces/slack-managed.ts#Disconnect your own Slack app`). `setManaged` also refuses an install that is not newer than the stored `installedAt`, or one for a different team than the active install.
- HTTP events: body up to the 1,000,000-byte default of `src/api/http.ts#readRawBody`, else 413 (`src/surfaces/slack-http-receivers.ts#PayloadTooLargeError`). The Slack signature is required, except for a `url_verification` challenge while this process is inside `apps.manifest.create` for that target (`src/surfaces/slack-http-receivers.ts#pendingVerifications.has(target)`). With no signing secret known for the target, events answer 404 `not_configured`; signed events answer 503 `slack_app_not_ready` until a receiver for the target has started in this process.
- Managed requests need the tenant's `slackBridgeToken` or the service token as bearer (`src/surfaces/slack-managed.ts#bearerMatches`). The app id is compared only when the configured one is non-empty (`src/surfaces/slack-managed.ts#!!opts.appId`). `createManagedSlack` throws unless the service URL is https without credentials (`src/surfaces/slack-managed.ts#Managed Slack requires an HTTPS service URL`).
- `validateSlackInstallation` requires the bot and app tokens to belong to one Slack app: it opens the Socket Mode URL and compares the `hello` frame's app id (`src/surfaces/slack-installation.ts#readSlackSocketAppId`).
- The Slack surface's `post` refuses idempotency keys that start with `run:` (`src/surfaces/slack/adapter.ts#reserved idempotency key`).

Ando:

- Needs the tenant setting `ando`: `apiKey` for calls, `senderKey` for inbound. Without it calls fail with 404 and events with 401 (`src/surfaces/ando/client.ts#no Ando agent configured`, `src/surfaces/ando/inbound.ts#wrong sender key`).
- Handles `message.created`, `message.updated`, `miniapp.action.invoked`, `message.reaction.created` and `message.reaction.deleted`. It ignores other event types, the agent's own messages and chats shared with another organization (`src/surfaces/ando/inbound.ts#shared with another organization`). A button press counts only on a card this agent posted (`src/surfaces/ando/inbound.ts#not this agent`).
- Can upload files (`src/surfaces/ando/client.ts#async function attach`), post button cards (`src/surfaces/ando/client.ts#cardDefinition`), and turn a typed `@Display Name` into an Ando mention when a member with that display name is found (`src/surfaces/ando/client.ts#function mentioning`).
- A mention wake in a group chat is preceded by the thread root and recent replies as backfill events (`src/surfaces/ando/inbound.ts#threadSoFar`).

Teams:

- Needs the tenant setting `teams`. Inbound requires a JWT for the bot's app id whose `serviceurl` claim matches the activity, and the activity's Microsoft tenant must be the bot's (`src/surfaces/teams/inbound.ts#jwtVerify`, `src/surfaces/teams/inbound.ts#belongs to Microsoft tenant`).
- No files: the host is declared `noFiles`, which wiring passes to the Teams surface, so the surface tools refuse files there; inbound events always carry an empty file list, and the client has no `fileUrl` (`src/surfaces/teams/client.ts#noFiles: true`, `src/surfaces/teams/inbound.ts#files: []`).
- Reactions: only the 11 emoji in `src/surfaces/teams/client.ts#const REACTIONS`; any other throws `UnknownGenericChatReaction`.
- A message is split at 9,000 characters and buttons ride on the last part as an Adaptive Card (`src/surfaces/teams/client.ts#MESSAGE_CHARS`). Threads exist only in channels (`src/surfaces/teams/client.ts#function threadTarget`). Typing can be shown, not cleared (`src/surfaces/teams/client.ts#if (!state.typing) return {}`).
- Handles `message`, `messageUpdate`, `messageDelete` and `messageReaction` in personal, group and channel conversations; anything else answers 200 with `ignored` (`src/surfaces/teams/inbound.ts#ignored: "activity"`).

## State

- Map `approvals` (`src/wiring.ts#artifactMap<PendingApprovalRecord>("approvals"`): one row per pending approval, indexed on `sessionId` and `cardTo`. Written through `src/surfaces/approval-store.ts#createApprovalStore`, which also enqueues the card delivery.
- Map `web_ui_state` (`src/wiring.ts#artifactMap<PersistedUiState>("web_ui_state")`), keyed person, `#`, key (`src/surfaces/ui-state.ts#uiStateId`). From this directory it holds client UI state, canvases (`src/surfaces/ui-canvas.ts#uiCanvasKey`), pending desktop calls (`src/surfaces/desktop-calls.ts#idOf`), pending observe calls (`src/surfaces/ui-canvas.ts#uiObserveKey`) and each person's known Macs (`src/surfaces/desktop-calls.ts#knownMacsKey`).
- Map `slack_installation` (`src/wiring.ts#artifactMap("slack_installation")`): the base app under the org id, persona apps under `src/surfaces/slack-installation.ts#personaPrefix`, the configuration token under `src/surfaces/slack-installation.ts#configTokenKey`. Fields ending in `Enc` hold what the secret store's `put` returned; the store is keyed from the connector secret (`src/surfaces/slack-installation.ts#deriveConnectorKey(keyMaterial, "slack-installation")`). Disconnecting the base app leaves a `disabled: true` row.
- All three maps are durable Postgres maps from `src/wiring.ts#createPostgresMapFactory`.
- Delivery store: this code enqueues approval cards (`src/surfaces/approval-cards.ts#approvalDeliveryKey`), surface-tool posts and card deletes. Idempotency keys: `run:<runId>` for a run's final reply, which is also the delivery the flow acks (`src/surfaces/turn-flow.ts#runDeliveryId`), and `src/surfaces/turn-driver.ts#statusPlaceholderKey` for the status placeholder.
- Tenant settings read: `ando`, `teams`, `slackBridgeToken` (`src/tenants/settings.ts#slackBridgeToken`). Env read by the caller: `QM_SLACK_SERVICE_URL`, `QM_SLACK_SERVICE_TOKEN`, `QM_SLACK_APP_ID` (`src/start.ts#QM_SLACK_SERVICE_URL`).
- Files: the Slack manifest template (`src/surfaces/slack-manifest.ts#slack-manifest.json`), read once per process; the Teams icons in `src/surfaces/teams/assets/`, read at module load.
- In memory only, per process: active Slack HTTP receivers and pending URL verifications (`src/surfaces/slack-http-receivers.ts#activeReceivers`), managed receivers by tenant, in-flight run pins (`src/surfaces/turn-flow.ts#inFlightRunPins`), the Teams roster cache (5 minutes, 1,000 conversations, `src/surfaces/teams/inbound.ts#ROSTER_TTL_MS`), Ando typing timestamps, the table of per-tenant Slack runtimes.

## Already here, don't rebuild

- Driving an inbound message through a turn (ack reaction after 2 s, first-block ack text, typing, goal notice, reply with files and reactions, refusal): `runSurfaceTurn` plus a `SurfaceTransport`. Ando and Teams add a host by implementing `GenericChatClient` and an inbound translator, not a new driver.
- Waiting for a run with reply, first-block, posted and goal hooks: `src/surfaces/run-wait.ts#createRunWaiter`.
- Keeping a delivery relay from posting a run's `run:` reply while the run is in flight in this process, or while the delivery is younger than 15 s (`src/surfaces/turn-flow.ts#RUN_RECOVERY_GRACE_MS`): `src/surfaces/turn-flow.ts#liveRunHoldsDelivery` (used in `src/slack/deliveries.ts#liveRunHoldsDelivery` and generic-chat turns).
- Directives in reply text that must be left alone inside code spans: `src/surfaces/reply-directives.ts#extractDirectives`. Reactions use it, and so does `src/slack/external-access.ts#extractDirectives`.
- Inbound file intake with caps and person-facing issue strings: `src/surfaces/attachments.ts#processInboundFiles`. Outbound bytes with a file-artifact fallback: `src/surfaces/attachments.ts#readOutgoingFiles`.
- Recent-message windows with match and paging: `src/surfaces/context-window.ts#buildContextWindow`; ambient-detection input: `src/surfaces/context-window.ts#detectInputs`.
- Asking the person's open client for something and waiting for the answer (pending row, UI signal, run signal): `src/surfaces/client-relay.ts#relayToClient`.
- Start, stop and restart on a version change, with rollback to the previous config: `src/surfaces/slack-runtime.ts#createSlackRuntimeReconciler`.
- Approval and keychain card ids, values, decision mapping and wording shared by Slack and the chat hosts: `src/surfaces/approval-cards.ts#APPROVAL_ACTION_IDS`, `src/surfaces/approval-cards.ts#approvalDecision`, `src/surfaces/approval-cards.ts#toolCallView`, `src/surfaces/approval-cards.ts#keychainCardWording`. The button builders `approvalButtons` and `src/surfaces/approval-cards.ts#keychainButtons` are used only by `src/surfaces/generic-chat/approvals.ts#approvalButtons`. Slack builds its own buttons (see `src/slack/INDEX.md`).
- Lookalikes:
  - `src/slack/lib.ts` only re-exports; the refusal, attachment, reaction and presenter helpers it exports live here.
  - `src/slack/approval-cards.ts` and `src/slack/reactions.ts` share file names with files here and import them.
  - `src/core/attachments.ts` is a different module (agent-side files: materializing inbound attachments, `src/core/attachments.ts#materializeInbound`, and collecting outbound files, called from `src/surfaces/surface-tools.ts#collectNamedOutbound`) that owns `src/core/attachments.ts#MAX_ATTACHMENT_BYTES` and `src/core/attachments.ts#MAX_INBOUND_FILES`; `src/surfaces/attachments.ts` imports both as its inbound caps. The browser has a separate size cap, `plugins/web-ui/src/core-bridge.ts#MAX_ATTACHMENT_BYTES`.
  - `src/surfaces/slack/adapter.ts` is only the Slack `Surface` object; the Slack plugin lives in `src/slack`.
  - Two Slack manifests: this code reads `cli/templates/slack-manifest.json`; the test-only copy is described in `src/slack/INDEX.md`.
  - `src/surfaces/surface-tools.ts#reachDirectory` shares the API adapter for `src/reach/reach.ts#resolveReachTarget`. Only a turn with a context puller can request `src/reach/reach.ts#refreshRoster`; without it, unconfirmed channels stay blocked.

## Files

| File                                   | What it is                                                                                                                                                      |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/surfaces/contract.ts`             | The `Surface` contract types and small helpers.                                                                                                                 |
| `src/surfaces/registry.ts`             | `createSurfaceRegistry` (unique kinds), `turnCapabilities`, `editableIn`, `surfaceToolPrompt`, `threadTargetIn`, constant `SLACK`.                              |
| `src/surfaces/slack/adapter.ts`        | The Slack `Surface`: capabilities, prompt hints, `post`, mirror-only `threadTarget`. Exports `createSlackSurface`, `slackSurfaceOrigin`.                        |
| `src/surfaces/turn-driver.ts`          | `runSurfaceTurn` and the `SurfaceTransport` and `SurfaceTurn` interfaces. Exports `HANDOFF_INSTRUCTION`, `statusPlaceholderKey`.                                |
| `src/surfaces/turn-flow.ts`            | `createTurnFlow`: submit, wait, ack, in-flight pins, and small turn helpers.                                                                                    |
| `src/surfaces/turn-presenters.ts`      | Ack presenter (delayed reaction, first-block ack) and goal-notice presenter.                                                                                    |
| `src/surfaces/run-wait.ts`             | `createRunWaiter`: watches a run until terminal, fires hooks, detects stalls.                                                                                   |
| `src/surfaces/refusals.ts`             | `refusalDelivery`, `refusalNote`, `postThenAckRunDelivery`.                                                                                                     |
| `src/surfaces/surface-tools.ts`        | `createSurfaceToolDeps` and post-key recovery: `resolveRunPosts`, `replayRecordedSurfaceAnswer`, `enqueueDirectReply`, `surfaceToolsActive`, type `SpineState`. |
| `src/surfaces/reactions.ts`            | Reaction directive parsing, budget, inbound-reaction turn text, reaction prompt text.                                                                           |
| `src/surfaces/reply-directives.ts`     | `extractDirectives`: strips directives outside code spans.                                                                                                      |
| `src/surfaces/attachments.ts`          | Inbound and outbound file helpers: `processInboundFiles`, `readOutgoingFiles`, `responseBytes`, `attachmentFromBytes`.                                          |
| `src/surfaces/context-window.ts`       | Pure helpers for message windows and timestamps.                                                                                                                |
| `src/surfaces/approval-cards.ts`       | Surface-neutral approval and keychain card constants and helpers.                                                                                               |
| `src/surfaces/approval-store.ts`       | `createApprovalStore` (routes and enqueues cards, batches, `deliverPending`) and `deleteApprovalCards`.                                                         |
| `src/surfaces/client-relay.ts`         | `signalClient`, `relayToClient`: UI signal to one person's client and wait for its result.                                                                      |
| `src/surfaces/desktop-calls.ts`        | Desktop tool relay: `desktopCallFor`, `claimDesktopCall`, `answerDesktopCall`, installation ids, known Macs, result texts.                                      |
| `src/surfaces/ui-canvas.ts`            | Canvas records in UI state: `readUiCanvas`, `writeUiCanvas`, `uiObserveKey`, `ALWAYS_ON_CANVAS`.                                                                |
| `src/surfaces/ui-state.ts`             | `UiStateStore` type, `uiStateId`, `storeUiState`, key pattern and size constants.                                                                               |
| `src/surfaces/user-settings.ts`        | `USER_SETTINGS` (per-person settings with kind, default and label), `userSettingError`, `INBOX_FILTERS`, `DEFAULT_INBOX_FILTER`.                                |
| `src/surfaces/slack-workspace.ts`      | Checks persona bindings and events against the base team and enterprise. Caches verification by tenant and base version.                                        |
| `src/surfaces/slack-http-receivers.ts` | `createSlackHttpReceivers`: signed HTTP event dispatch, receiver lifecycle and workspace checks.                                                                |
| `src/surfaces/slack-installation.ts`   | `createSlackInstallationStore`: stored Slack apps and tokens, app creation and OAuth. Also `validateSlackInstallation`.                                         |
| `src/surfaces/slack-managed.ts`        | `createManagedSlack`: client of the install service and handler for its installation and event relays. `SlackInstallStartError`.                                |
| `src/surfaces/slack-manifest.ts`       | `buildSlackAppManifest`, `slackBotManifestCreationUrl`, `slackOAuthAuthorizeUrl` from the manifest template.                                                    |
| `src/surfaces/slack-app-icon.ts`       | `slackAppIconPng`: fetches an image, crops it square, returns a 512 px PNG.                                                                                     |
| `src/surfaces/slack-runtime.ts`        | `createSlackRuntimeReconciler`, `SlackPluginStartCleanupError`.                                                                                                 |
| `src/surfaces/slack-tenants.ts`        | `createTenantSlackRuntimes`: one runtime per discovered tenant, discovery every 5 s.                                                                            |
| `src/surfaces/ando/client.ts`          | `createAndoClient`: `GenericChatClient` over Ando's REST API and MCP tools. Exports `ANDO_HOST`.                                                                |
| `src/surfaces/ando/ids.ts`             | `encodeAndoId`, `decodeAndoId`: Ando string ids as decimal digit strings.                                                                                       |
| `src/surfaces/ando/inbound.ts`         | `createAndoInbound`: authenticates Ando webhooks and maps them to generic-chat events.                                                                          |
| `src/surfaces/teams/client.ts`         | `createTeamsClient`: `GenericChatClient` over the Bot Framework API. Exports `TEAMS_HOST`, `requestTeamsToken`, `TeamsTokenError`.                              |
| `src/surfaces/teams/ids.ts`            | `TEAMS`, `TEAMS_ACTION_KEY`, base64url chat and user id codecs, `isTeamsChatType`.                                                                              |
| `src/surfaces/teams/inbound.ts`        | `createTeamsInbound`: verifies Teams activities and maps them to generic-chat events.                                                                           |
| `src/surfaces/teams/manifest.ts`       | `teamsAppManifest`, `teamsAppPackage`: the Teams app zip.                                                                                                       |
| `src/surfaces/teams/assets/`           | The two PNG icons zipped into the Teams app package.                                                                                                            |

## Tests

- Runner and Postgres needs: root `INDEX.md` (Tests).
- Surface tools: `test/surface-post-files.test.ts` (file refusals, edit rules, bot turns can't set standing orders), `test/surface-post-settle.test.ts` (post returns the `ts`, unknown mentions flagged), `test/surface-read-tools.test.ts` (mirror and live search rules, external accounts disable reads).
- Approvals: `test/approval-store.test.ts` (one card to the right person, thread or chat host; none for web or system actors; batching; expiry deletes the card).
- Turn flow: `test/slack-reply-ack-ordering.test.ts` and `test/slack-approvals-quarantine.test.ts` (pins and deferred acks); `test/run-wait.test.ts` uses real-time sleeps and wall-clock bounds.
- Desktop: `test/desktop-calls.test.ts` (claimed once, by the right person, window or proven Mac); all its tests share one HTTP server.
- Slack installation: `test/persona-slack.test.ts` (in-memory map, no database), `test/slack-installation-validation.test.ts`, `test/slack-managed.test.ts`, `test/slack-managed-relay.test.ts`, `test/slack-runtime.test.ts`, `test/slack-tenants.test.ts`.
- Hosts: `test/ando-surface.test.ts` (local HTTP server as the Ando API plus a loopback MCP server), `test/teams-surface.test.ts` (local JWKS and a local Bot Connector).
- Contract and prompt text: `test/surfaces-contract.test.ts`, `test/surface-prompt-hints.test.ts`.
- Helpers tested under Slack names: `test/slack-presenters.test.ts`, `test/slack-reactions.test.ts`, `test/slack-refusals.test.ts` and `test/slack-attachments.test.ts` import this directory's code through `src/slack/lib.ts`. `test/context-window.test.ts` is about the session context window, not `src/surfaces/context-window.ts`.
- Wording is asserted for the stall message (`test/slack-index.integration.test.ts`) and for the unread-files notice and issue text (`test/generic-chat-files.test.ts`).

## Traps

- Persona installations without `personaWorkspace` stay inactive until reconnected. A cold verification cache can return 503 until the current base installation is verified. A stale receiver returns 503; a conflicting workspace identity returns 403 before dispatch.

- Nothing under `src`, `plugins`, `cli` or `scripts` calls `Surface.post`, `Surface.native`, `Surface.mention`, `Surface.principalFor` or `SurfaceRegistry.list`; only `test/surfaces-contract.test.ts` and `test/generic-chat-surface.test.ts` do. The surface tools enqueue deliveries themselves (`src/surfaces/surface-tools.ts#reachEnqueue`).
- The registry holds no `web` surface (`src/wiring.ts#createSurfaceRegistry`). For a destination type without a registered surface, the capability helpers see `undefined`: not text-only, not mirrored, and editable only when the type is `group`.
- `src/surfaces/turn-flow.ts#turnSurface` returns `"slack"` when the body has no `surface`.
- Once the shutdown signal aborts, `waitRun` returns a promise that never settles (`src/surfaces/run-wait.ts#new Promise<never>`).
- `pollRun` does not ack a `security_quarantine` refusal. The driver acks it after posting the note in the conversation; on an unprompted turn it only releases the in-flight pin (`src/surfaces/turn-driver.ts#result.refusalKind === "security_quarantine"`).
- If posting the final reply fails after the run finished, the driver logs and returns; the `run:` delivery is left unacked for the recovery poller (`src/surfaces/turn-driver.ts#for the recovery poller`).
- `src/surfaces/context-window.ts#compareTs` compares timestamp strings, not numbers.
- `withCardHome` calls `src/sessions/session-syscalls.ts#surfaceFiredSession` for web requests and for non-web requests no route places; when the session tree root is fire-and-forget, that call un-archives the requester's view of the root.
- `rehome` runs only from the store's `take`. The store spreads the backing map, so a leader removed through `delete` or `deleteIf` leaves its members batched until `deliverPending` finds the leader missing (`src/surfaces/approval-store.ts#orphaned`).
- `onSet` listeners fire on `set`, `delete`, `completeOAuth`, `attachHttpApp` and `deleteApp`, not on `setManaged`, `disableManaged`, `enableManaged` or `createApp` (`src/surfaces/slack-installation.ts#notifySet`). Managed changes reconcile through the `reconcile` option of `createManagedSlack`.
- A managed request authenticated with the service token and carrying no `installId` adopts the stored one when the team matches; such a `DELETE` is ignored unless its `eventTime` is later than the stored `installedAt` (`src/surfaces/slack-managed.ts#input.eventTime * 1000`).
- Ando message, thread and file ids cross the generic-chat protocol as decimal digit strings; chat ids pass through unchanged. `encodeAndoId` rejects an empty id or one that starts with a NUL byte (`src/surfaces/ando/ids.ts#unusable id`).
- Ando sends a card through the MCP tools `send_message` or `reply_to_message` and a plain message through REST (`src/surfaces/ando/client.ts#reply_to_message`). An Ando `message.updated` event becomes `message.created` when the wake reason is `edit_mention` (`src/surfaces/ando/inbound.ts#edit_mention`).
- Teams reaction events carry a placeholder message author (`src/surfaces/teams/inbound.ts#id: "unknown"`).
- A `list` desktop call is never claimed: each answering app appends itself to `machines` (`src/surfaces/desktop-calls.ts#UNNAMED_MAC`). `relayToClient` deletes the pending row when the wait ends, also on error.
- A dismissed canvas is stored as `{ dismissed: true, rev }` so the revision keeps counting (`src/surfaces/ui-canvas.ts#dismissed: true`).
