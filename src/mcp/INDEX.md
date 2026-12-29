# src/mcp: registered MCP servers, the MCP client, and the per-turn connector tool list

Covers: `src/mcp/`

An MCP server here is a remote tool server that an org admin registers (the product calls it a connector). This directory stores the registrations (`McpServer` rows), speaks MCP over Streamable HTTP to them, and turns their tools into `McpToolDescriptor`s that the agent offers to the model. The client is also used outside connectors: memory providers, the Ando chat surface and MCP skill packs call it directly. Example: an admin registers server `docs` whose remote tool is `search`. The snapshot then holds a descriptor named `docs_search`. At turn start `src/core/orchestrator.ts#listConnectorTools` asks `toolDefsFor` which descriptors this person may use in this audience; when the model calls the tool, `src/tools/primitives.ts#callMcpTool` reaches `call`, which re-reads the server row, picks the credential, opens a session, calls `search`, writes an `mcp.call` audit record and returns the result text.

## Entry points

- `src/mcp/mcp-tool-service.ts#createMcpToolService`: built once in `src/wiring.ts#createMcpToolService`; the orchestrator holds it as `mcp`, the API routes as `mcpToolService`. Its state is per tenant, so its methods need a bound tenant (see `src/tenants/INDEX.md`). Methods:
  - `toolDefsFor(principalId, audienceScopeId, turn)`: the descriptors one turn may see. Caller: `src/core/orchestrator.ts#listConnectorTools`.
  - `call` and `needsApproval`: callers `src/tools/primitives.ts#callMcpTool` and `src/tools/primitives.ts#mcpToolNeedsApproval`. The model-facing tools (one per descriptor, plus `tool_search` and `mcp_call` for deferred ones) are built in `src/agent/agent-tools/mcp.ts#mcpTools`.
  - `toolDefs()`: the whole snapshot, unfiltered; read by `src/api/routes/admin/mcp-servers.ts#getMcpServers`.
  - `probe(server, principalId)`: one uncached `tools/list` with a new client and the row's own auth. `src/api/routes/admin/mcp-servers.ts#putMcpServer` runs it before saving, except for `oauth-user` servers and when the body sets `validate: false`.
  - `appConnections(principalId, servers)`: for servers that declare `apps`, which toolkits the person has connected; caller `src/api/routes/composio.ts#appConnections`.
  - `refresh()` and `close()`: no caller outside this file and tests.
- `src/mcp/mcp-client.ts#createMcpClient`: returns `listTools`, `callTool`, `callTools`, `listSkills`, `readSkills`. Callers outside this directory: `src/memory/provider-factory.ts#createMcpClient`, `src/surfaces/ando/client.ts#createMcpClient`, and the skill-pack fetcher wired at `src/wiring.ts#createMcpPackFetcher`.
- `src/mcp/mcp-server-store.ts#createMcpServerStore`: built in `src/wiring.ts#createMcpServerStore` over table `mcp_servers`. Writers outside tests: the admin routes `PUT` and `DELETE /v1/admin/mcp-servers/:id` (`src/api/routes/admin.ts#/v1/admin/mcp-servers/:id`) and `src/mcp/mcp-tool-service.ts#storeCallerTools`.
- `src/mcp/oauth-discovery.ts#discoverOAuth` and `src/mcp/oauth-discovery.ts#registerPublicClient`: called from `src/api/routes/admin/mcp-servers.ts#putMcpServer` to find OAuth endpoints and register QM as a public client.
- `src/mcp/connector-apps.ts#connectorApps`, `src/mcp/connector-apps.ts#withConnectorApps`, `src/mcp/connector-apps.ts#isToolkitId`: used by `src/api/routes/composio.ts#withConnectorApps`, `src/api/routes/composio-authorize.ts#isToolkitId` and the admin route.

## Can and can't

- Can: expose a server in four shapes, chosen by fields of `McpServer` (`src/mcp/mcp-server-store.ts#McpServer`):
  - plain: each remote tool becomes `<serverId>_<remoteName>`, characters outside `[a-zA-Z0-9_-]` replaced by `_` (`src/mcp/mcp-tool-service.ts#connectorTool`).
  - `catalog: true`: one tool named by the server id with `operation` `search`, `describe` or `invoke` (`src/mcp/mcp-tool-service.ts#catalogDescriptor`, `src/mcp/mcp-tool-service.ts#callCatalog`). Search returns at most 50 hits with 512-character summaries (`src/mcp/mcp-tool-service.ts#CATALOG_SEARCH_LIMIT`).
  - `auth: "oauth-user"` without `catalog`: a `<serverId>_sign_in` tool is shown until the person has a connected token and the server row holds a tool list; then that stored list is shown instead (`src/mcp/mcp-tool-service.ts#toolDefsFor`). Calling `sign_in` lists the tools with the caller's token and stores them on the row.
  - `attestActor`: QM sends `x-qm-actor` and `x-qm-actor-aliases` naming the person (`src/directory/person.ts#attestedActorHeaders`), plus `x-qm-approval`, `x-qm-message-id` and `x-qm-source-*` when present (`src/mcp/mcp-tool-service.ts#headersFor`). Nothing is sent when `credentialScope` is `per-user`. A principal id that `src/directory/person.ts#attestedPerson` refuses makes the call throw (rule in `src/directory/INDEX.md`, Can and can't).
- Can: authenticate as `none`, `bearer` or `client-credentials` from the server row (`src/mcp/mcp-tool-service.ts#mcpServerAuth`); with the person's own connector token when `credentialScope` is `per-user`, which throws unless the service has `userTokens`, the row has a `credentialHost` and the turn has a principal (`src/mcp/mcp-tool-service.ts#requires a connected user account`); or with an organization bearer when `auth` is `organization`. That bearer comes from the `organizationBearer` option, which wiring passes only when generic chat is configured (`src/wiring.ts#organizationBearer`); when the option is absent or returns nothing the call throws (`src/mcp/mcp-tool-service.ts#and none is linked`).
- Approval policy is per server (`approval`): `annotations` (default) asks when a tool has `destructiveHint` true and `readOnlyHint` not true; `all` always asks; `none` never asks (`src/mcp/mcp-tool-service.ts#mcpToolNeedsApproval`).
- Can't: a bot-actor turn cannot use a `per-user` server (`src/mcp/mcp-tool-service.ts#servesTurn`).
- Can't: an `attestActor` server is offered only when `src/directory/person.ts#attestsInAudience` holds (rule in `src/directory/INDEX.md`, Can and can't). `call` and catalog `needsApproval` re-check this (`src/mcp/mcp-tool-service.ts#refuseOutsideAudience`); `needsApproval` for a plain tool does not.
- Can't: a turn that carries a connector `source` (set from a generic-chat message's `scoped_connector`, `src/surfaces/generic-chat/inbound.ts#scoped_connector`) sees only the server whose id equals `source.connector` and that has `auth: "organization"`, `attestActor` and `attestAudience: "guests"`; the audience rule above still applies (`src/mcp/mcp-tool-service.ts#servesTurn`).
- Can't through the admin route: it accepts only `none`, `bearer`, `client-credentials`, `oauth-user` for `auth` (`src/api/routes/admin/mcp-servers.ts#AUTH_MODES`) and `personal` or `any` for `attestAudience`; it forces `per-user` credentials for `oauth-user`, rejects `catalog` or `attestActor` with `oauth-user`, and requires `catalog`, shared credentials and bearer or client-credentials auth for `attestActor` (`src/api/routes/admin/mcp-servers.ts#attestActor requires catalog`). The service does not repeat these checks.
- Network: the default fetch applies the private-network guard (`src/util/network.ts#createPublicFetch`, set in `src/wiring.ts#configurePublicFetch`; rules in `src/util/INDEX.md`). Redirects are errors, and an https server cannot send a request to http (`src/mcp/mcp-client.ts#requests stay on https`).
- Limits: a tool call times out after 300 s (`src/mcp/mcp-client.ts#CALL_TIMEOUT_MS`); tool listings pass no timeout of their own. A tool listing keeps the first 5,000 tools (`src/mcp/mcp-client.ts#MAX_TOOLS`). Response size is capped only when the caller passes `maxResponseBytes`: the tool service and the Ando client do not; memory providers (`src/memory/provider-factory.ts#MAX_RESPONSE_BYTES`) and skill packs do.
- Two tools with the same final name: the later one is hidden with a console warning (`src/mcp/mcp-tool-service.ts#uniqueTools`).
- OAuth discovery accepts only HTTPS endpoints, follows no redirects, waits 5 s per request and uses only the first `authorization_servers` entry (`src/mcp/oauth-discovery.ts#OAUTH_REQUEST_TIMEOUT_MS`).
- Server ids match `^[a-z][a-z0-9-]{1,39}$` (`src/mcp/mcp-server-store.ts#ID_PATTERN`).

## State

- Table `mcp_servers` (`src/wiring.ts#mcp_servers`, a `src/persistence/durable-map.ts#createPostgresMap` table): one JSON `McpServer` per id, per tenant, with `bearerToken` and `clientSecret` in the JSON as written; the admin read route strips them (`src/api/routes/admin/mcp-servers.ts#redact`). For `oauth-user` servers the row also holds the last listed `tools`, `about`, `instructions`. Durable.
- Store change listeners are in-process (`src/mcp/mcp-server-store.ts#tenantListeners`). A write made by another process is noticed through `version()` on the next `toolDefsFor` (`src/mcp/mcp-tool-service.ts#upToDate`). `toolDefs`, `call` and `needsApproval` do not check the version; `call` and catalog `needsApproval` re-read the server row by id.
- In memory, per tenant (`src/mcp/mcp-tool-service.ts#tenantState`): the descriptor snapshot, one client per server id, catalog listings (60 s, `src/mcp/mcp-client.ts#LISTING_TTL_MS`), and the catalog keys whose listing failed (60 s). Loaded on first use or tenant load; reloaded on a store change event, when `toolDefsFor` sees a new store version, and by the first use after the last load is 5 minutes old (`src/mcp/mcp-tool-service.ts#refreshIfStale`). There is no timer. Lost on restart.
- In memory, shared by every tenant of the service (`src/mcp/mcp-tool-service.ts#sharedListings`): tool listings of servers with `auth: "none"`, no catalog and no `attestActor`, keyed by URL only, kept 5 minutes.
- Audit records `mcp.list` and `mcp.call`, scope label `mcp-connectors` (`src/mcp/mcp-tool-service.ts#mcp-connectors`).
- Side effect outside this directory: every load publishes the tenant's enabled `oauth-user` servers that have a client id, both OAuth URLs and a credential host as OAuth providers (`src/mcp/mcp-tool-service.ts#mcpPublicOAuthClients`, `src/connectors/oauth.ts#setPublicOAuthClients`). Creating the service sets the process-wide `src/connectors/oauth.ts#setPublicOAuthClientSource`; a second service replaces the first.

## Already here, don't rebuild

- Surrogate-safe one-line preview ending in `…`: `plugins/chassis/src/text.ts#snippet`.
- An MCP client with session open and close, pagination, abort handling and typed errors: `src/mcp/mcp-client.ts#createMcpClient`. `src/mcp/mcp-client.ts#McpCallError` carries `status`, `code`, `warnings`, `result` and `unsent` (the session never opened, so the operation was not sent).
- Several tool calls on one MCP session: `callTools`. `callTool` opens a session per call and reports `toolsChanged` when the server announces a new tool list.
- Rejecting a server by name or version right after connect: the `checkServer` option (`src/mcp/mcp-client.ts#checkServer`).
- Reading a result: `src/mcp/mcp-client.ts#mcpResultText` (text parts, else the structured content as JSON), `src/mcp/mcp-client.ts#metaWarnings`, `src/mcp/mcp-client.ts#mcpEnvelope`.
- Listing cache that serves stale while refetching: `src/mcp/mcp-client.ts#toolListings`; remembered failures: `src/mcp/mcp-client.ts#failedListings`. Also used by `src/memory/mcp-memory-provider.ts#toolListings`.
- Cutting a description with a marker: `src/mcp/mcp-tool-service.ts#toolSummary` and `src/mcp/mcp-tool-service.ts#TRUNCATED_MARK` (reused by `src/agent/deferred-tools.ts#toolSummary`).
- Descriptor building and de-duplication for other tool sources: `src/resolution/turn-context.ts#withBrainTools` reuses `connectorTool` and `uniqueTools`.
- OAuth protected-resource and authorization-server metadata discovery, plus dynamic client registration: `src/mcp/oauth-discovery.ts#discoverOAuth`. HTTPS-only URL and scope-list parsing: `src/mcp/oauth-discovery.ts#httpsUrl`, `src/mcp/oauth-discovery.ts#parseScopes`.
- Lookalikes:
  - `toolDefs` is every enabled server's tools; `toolDefsFor` is what one person's turn may use.
  - `src/mcp/mcp-tool-service.ts#mcpServerAuth` is the static mapping (no `organization`, no per-user token); the service's internal `serverAuth` and `callerClient` add those.
  - `mcpToolNeedsApproval` in this directory is the private policy function; `src/tools/primitives.ts#mcpToolNeedsApproval` is the turn method that calls `needsApproval`.

## Files

| File                          | What it is                                                                                                                                                                                                                                                                  |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/mcp/mcp-tool-service.ts` | The connector service: per-tenant tool snapshot, audience filter, catalog operations, credential choice, audit. Exports `createMcpToolService`, `McpToolDescriptor`, `connectorTool`, `uniqueTools`, `calledTool`, `toolSummary`, `mcpServerAuth`, `mcpPublicOAuthClients`. |
| `src/mcp/mcp-client.ts`       | MCP client over Streamable HTTP: tools, multi-call sessions, `skills/list` and skill reads, error mapping, listing caches. Exports `createMcpClient`, `McpCallError`, `mcpResultText`, `metaWarnings`, `mcpEnvelope`, `toolListings`, `failedListings`.                     |
| `src/mcp/mcp-server-store.ts` | `McpServer` record type and its store over a durable map, with change listeners. Exports `createMcpServerStore`, `isValidMcpServerId`.                                                                                                                                      |
| `src/mcp/oauth-discovery.ts`  | OAuth metadata discovery and dynamic public-client registration for a server URL. Exports `discoverOAuth`, `registerPublicClient`, `httpsUrl`, `parseScopes`.                                                                                                               |
| `src/mcp/connector-apps.ts`   | Maps servers' declared `apps` (toolkit, name, connect URL) into the app catalog listing. Exports `connectorApps`, `withConnectorApps`, `isToolkitId`.                                                                                                                       |

## Tests

- Runner and Postgres needs: root `INDEX.md` (Tests). The MCP tests talk to loopback MCP servers, not the network.
- `test/mcp-connectors.test.ts`: client paging and the 5,000-tool cap, auth modes, no redirect following; tool naming, catalog search, describe and invoke; per-user tokens fail closed; attested servers answer only their person in their private scope unless `attestAudience` is `any`.
- `test/mcp-admin.test.ts`: what the admin `PUT` accepts, that omitted fields are kept and secrets are never echoed, `attestActor` preconditions, private addresses refused.
- `test/mcp-oauth-user.test.ts`: the secretless PKCE client, `<id>_sign_in` for unconnected callers, calls carrying the caller's token.
- `test/tenant-caches.test.ts`: per-tenant state; a failed anonymous listing is shared and retried without blocking turns.
- `test/public-fetch.test.ts`: the address guard as used by `createMcpClient` and `discoverOAuth`.
- `test/mcp-pack-fetcher.test.ts` and `test/memory-member-brain.test.ts`: `readSkills`, and the client's deadline, abort and response-size cap.
- `test/brain-tool.test.ts`: `connectorTool` as used for brain lookup tools.

## Traps

- `call` checks approval only for a catalog `invoke` (`src/mcp/mcp-tool-service.ts#callCatalog`). For plain tools it runs whatever it is given; the approval gate is the agent tool wrapper (`src/agent/agent-tools/wrappers.ts#withToolApprovalGate`).
- The snapshot is listed without a person (`src/mcp/mcp-tool-service.ts#listServer`): a plain `per-user` server is listed with the row's static auth, and only calls and catalog listings use the caller's token. A plain `attestActor` server with shared credentials cannot be listed at all, because `src/mcp/mcp-tool-service.ts#headersFor` throws with no person, and with `per-user` credentials no actor headers are sent; attestation works only with `catalog`.
- When a server's listing fails during a load, its previous descriptors are kept; a server that has never listed has no tools until a later load (`src/mcp/mcp-tool-service.ts#serverTools`).
- `toolDefsFor` waits for a catalog server's first `tools/list` to attach the server's instructions; after a failure it no longer waits: no retry for 60 s, then retries in the background (`src/mcp/mcp-tool-service.ts#coldListing`).
- An `oauth-user` server's tool list lives on the shared server row and is overwritten by whoever last ran `sign_in` or triggered a relist (`src/mcp/mcp-tool-service.ts#storeCallerTools`); every connected person is shown that list.
- When an `oauth-user` server has no token for the caller, `call` returns the sign-in message as a normal result string instead of throwing, and catalog `needsApproval` returns false (`src/mcp/mcp-tool-service.ts#SignInRequired`). Other `per-user` servers throw.
- Optional parameters named `intent` or `locale` are removed from every tool schema shown to the model (`src/mcp/mcp-tool-service.ts#DROPPED_OPTIONAL_PARAMS`).
- A server URL with no path gets `/mcp` appended (`src/mcp/mcp-client.ts#trimTrailingSlashes`).
- `src/mcp/mcp-client.ts#skillSession` gives each skill listing or fetch one MCP call budget (300 s) including connection and cleanup. Pack checks share a serial loop (`src/skills/skill-sync-engine.ts#syncAll`); a fresh timeout per page or read would multiply one pack’s share of that loop. `src/mcp/mcp-client.ts#listSkillEntries` treats the manifest as one logical response: the sum of validated page JSON in UTF-8 must fit the same response budget as an unpaginated listing (`src/wiring.ts#maxResponseBytes: PACK_LIMITS.maxTotalBytes`). Otherwise each page can add another response’s worth of metadata held until the listing ends, even for zero-byte files. Empty pages and cursors count toward that budget without assuming how many files a page carries. The transport separately bounds each raw response, including fields discarded by the schema. Repeated cursors stop immediately; only fixed-size digests are retained. The listing counts declared bytes and checks the file count. `src/mcp/mcp-client.ts#readSkillEntries` charges actual UTF-8 bytes before retaining each file.
- `skills/list` is a custom request with its own schema (`src/mcp/mcp-client.ts#skillsPageSchema`). A skill with no listed digest for its SKILL.md is rejected (`src/mcp/mcp-client.ts#no digest for its SKILL.md`), but the client checks only the byte size of what it reads; the digest is compared in `src/skills/mcp-pack-fetcher.ts#does not match its listed digest`.
- The service reads `auth: "organization"` and `attestAudience: "guests"`, but no code in the repository outside tests writes a server with either value: the only `put` is the admin route, which rejects both.
- `appConnections` decides "connected" by matching the part of each catalog tool name before the first `.` against the toolkit id (`src/mcp/mcp-tool-service.ts#appConnections`).
- Not every `McpToolDescriptor` comes from this service: descriptors with `brain` set are built in `src/resolution/turn-context.ts#withBrainTools` and are not in the snapshot, so `call` does not know them.
