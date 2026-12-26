# src/connectors: OAuth connections to outside services, plus five unrelated helpers

Covers: `src/connectors/`

Most of this directory is the provider side of connecting a person's outside account (Google, Microsoft 365, Slack, Notion, Linear, Dropbox, GitHub, X, Zoom, or an MCP server that signs users in with OAuth) to their keychain: the provider catalog, the lookup of the OAuth client id and secret, the state carried through the browser redirect, the code-for-token exchange and the token refresh. It serves no HTTP and stores no tokens: the routes are `src/api/routes/connectors.ts#connectorRoutes` and tokens are kept by the keychain (`src/credentials/keychain.ts#setConnectorToken`). Five other things live here: the AES-GCM secret box and key derivation used across the codebase, a Gmail REST helper with a sent-mail reader, the watch sources (a Gmail mailbox or a Slack channel) behind `/v1/watchers` with their push verification, the Slack custom-emoji uploader that replays a saved browser session, and the per-turn broker for background jobs on a sandbox. Example: a signed-in browser posts to `/v1/connectors/oauth/google/start`; the route resolves the client, stores the flow state and returns `src/connectors/oauth.ts#authorizeUrl`; Google redirects to the callback, which takes the state back, calls `src/connectors/oauth.ts#exchangeCode`, saves the token under each of the provider's hosts and, on a first connection, fires `src/connectors/connection-wake.ts#createConnectionWake` so the agent starts a turn about it.

## Entry points

- `src/connectors/oauth.ts#authorizeUrl`, `src/connectors/oauth.ts#exchangeCode` and the state functions are called by the OAuth start and callback routes (`src/api/routes/connectors.ts#oauthAuthorizeUrl`, `src/api/routes/connectors.ts#oauthCallback`). The browser reaches the callback through the portal (`plugins/portal/src/connector-callback.ts#createConnectorCallback`).
- `src/connectors/consent-link.ts#createConsentLinkStore` backs the consent-link routes, by which an agent hands a person a connect URL (`src/api/routes/connectors.ts#consentMint`, `src/api/routes/connectors.ts#consentRedeem`).
- `src/connectors/oauth.ts#makeRefresh` is installed as the keychain's `refreshConnector` (`src/wiring.ts#refreshConnector`). The wiring handles tokens for hosts `auth.openai.com` and `claude.ai` itself before delegating to it.
- Client resolution: `deps.resolveClient` is `src/connectors/oauth.ts#withPublicOAuthClients` around `src/connectors/connector-client-store.ts#createConnectorClientResolver` (`src/wiring.ts#withPublicOAuthClients(`).
- `src/connectors/oauth.ts#setPublicOAuthClientSource` and `src/connectors/oauth.ts#setPublicOAuthClients` are called by the MCP tool service, which turns each enabled `oauth-user` MCP server into a public client (`src/mcp/mcp-tool-service.ts#mcpPublicOAuthClients`).
- `src/connectors/connection-wake.ts#createConnectionWake` is built once (`src/wiring.ts#createConnectionWake(`) and called from the OAuth callback when the person had no connected token for that provider (`src/api/routes/connectors.ts#linkedBefore`) and from the Composio routes (`src/api/routes/composio.ts#wakeComposioLink`).
- `src/connectors/gmail-sent.ts#listSentEmails` and `src/connectors/gmail-sent.ts#getSentEmail` are called by `src/api/routes/connectors.ts#gmailSent`. `src/connectors/gmail-api.ts#gmailApi` is also used by the loops code (`src/loops/gmail-push.ts#gmailApi`, `src/loops/sources/gmail.ts#gmailApi`, `src/loops/verdict/fetch.ts#gmailApi`).
- Watches: `src/connectors/watch-sources.ts#watchConnectors` is built once (`src/wiring.ts#watchConnectors(`) and gives the watcher service an `open` for a Gmail source and an `allowed` check for a Slack channel (`src/triggers/watchers.ts#createWatchers`), whose check job runs every `src/connectors/gmail-watch.ts#checkMinutes` minutes. `watchSource`, `watchSetup`, `watchOptions`, `watchAccounts` and `watchRoute` serve the watcher routes (`src/api/routes/watchers.ts#manage`); `channelReceipts` runs inside Slack event ingest (`src/api/slack-core-client.ts#channelReceipts`); `watchReferences` is read by `src/triggers/watch-batches.ts#watchReferences`.
- Push receipt: the public routes in `src/api/routes/gmail-push.ts#gmailPushRoutes` verify with `src/connectors/gmail-push.ts#verifyGmailPush` and parse with `gmailNotification` (Gmail Pub/Sub), or `src/connectors/app-push.ts#verifiedAppPush` and `appNotification` (Composio app trigger, path `/v1/composio/push`), then notify the watcher by route. The loops ingress also uses the Gmail pair (`src/loops/ingress.ts#verifyGmailPush`), and the loops Gmail client uses `registerGmailWatch`, `gmailHistory` and `gmailInbox` (`src/loops/gmail-push.ts#registerGmailWatch`).
- `src/connectors/emoji-upload-service.ts#runEmojiUpload` and `src/connectors/emoji-upload-service.ts#saveSlackSession` are called by `POST /v1/emoji` and `PUT /v1/emoji/session` (`src/api/routes/emoji.ts#emojiRoutes`).
- `src/connectors/background-exec-broker.ts#createBackgroundBroker` is built per turn (`src/core/orchestrator/turn-tools.ts#createTurnBrokers`); the agent's background-job actions (start, poll, send input, stop, list) reach it through `src/tools/primitives.ts#backgroundStart` and its siblings.
- `src/connectors/app-connection-routes.ts#APP_CONNECTION_ROUTES` is read by the Composio raw proxy (`src/api/routes/composio-proxy.ts#toolkitsFor`).
- `src/connectors/connector-client-store.ts#encryptSecret`, `src/connectors/connector-client-store.ts#decryptSecret` and `src/connectors/connector-client-store.ts#deriveConnectorKey` are used by `src/credentials/secret-store.ts#createEncryptedSecretStore` and by stores that derive a key per purpose (for example `src/surfaces/slack-installation.ts#deriveConnectorKey`, `src/model/model-credential-store.ts#deriveConnectorKey`).

## Can and can't

OAuth:

- Built-in providers are the nine entries of `src/connectors/oauth.ts#PROVIDERS`. Others appear at run time as public clients (PKCE, no client secret), kept per tenant and reloaded from the source at most every five minutes (`src/connectors/oauth.ts#PUBLIC_CLIENTS_TTL_MS`). A public client named like a built-in provider is skipped (`src/connectors/oauth.ts#if (PROVIDERS[c.name]) continue`).
- Client credentials of a built-in provider: a record stored for the org scope wins. If that record is disabled the provider is refused, with no fallback (`src/connectors/connector-client-store.ts#is disabled for this org`). With no record, the id and secret are read from the secret source under the provider's `clientIdEnv` and `clientSecretEnv` names, for example `GOOGLE_OAUTH_CLIENT_ID` (`src/connectors/oauth.ts#createSecretClientResolver`). The secret source is the environment, layered with AWS Secrets Manager when configured (`src/wiring.ts#createLayeredSecretSource`).
- Scopes requested are the client record's `scopes` when present, otherwise the provider's (`src/connectors/oauth.ts#scopesFor`).
- Can't refresh Slack or Notion tokens: `refresh: null` on those providers makes the refresh throw and ask for a reconnect (`src/connectors/oauth.ts#tokens do not refresh`). Any other host refreshes only if a provider lists that exact host and the token holds a refresh token (`src/connectors/oauth.ts#no refresh token`). A refresh that yields an empty access token is rejected (`src/connectors/oauth.ts#returned an empty access token`).
- Google hosted-domain check: the `hd` parameter and the check of the id token's `hd` claim apply only when the account type is `company` and the client has a hosted domain (org record, or secret `GOOGLE_WORKSPACE_DOMAIN`) (`src/connectors/oauth.ts#googleExchange`).
- Slack connects as the user: scopes go in `user_scope`, and the exchange keeps the user token, falling back to the bot token (`src/connectors/oauth.ts#slackExchange`). It stores no refresh token or expiry.
- Token endpoints: unless the caller passes `fetchImpl`, exchange and refresh go through `publicFetch` with a 15-second timeout (`src/connectors/oauth.ts#realFetch`). Private-network rules for that fetch: `src/util/INDEX.md` (Can and can't).
- OAuth state lasts ten minutes and is single use. A flow record is deleted by `finish` (`src/connectors/oauth-flow-store.ts#OAUTH_FLOW_TTL_MS`); a sealed blob is age-checked by `src/connectors/oauth.ts#openOAuthState`. For both, the callback claims the state nonce in the replay store (`src/api/routes/connectors.ts#replayDedupe.claim`).
- Consent links last 24 hours (`src/connectors/consent-link.ts#CONSENT_LINK_TTL_MS`).
- Who may start and finish a flow, mint a consent link or use a redirect URI is decided in `src/api/routes/connectors.ts`; see `src/api/routes/INDEX.md`.

Secret box:

- `encryptSecret` always writes the `v2:` format (AES-256-GCM under an HKDF key per purpose). `decryptSecret` also reads the three-part format with the `legacy` key, and on failure tries each key in `fallbacks` (`src/connectors/connector-client-store.ts#fallbacks`).

Gmail:

- With a token, `src/connectors/gmail-api.ts#gmailApi` sends a GET when there is no body and a POST with a JSON body otherwise; it has no other method. The default timeout is 20 seconds. It takes a bearer token or a send function, such as a Composio app account's raw proxy (`src/api/routes/composio-proxy.ts#appConnection`); with a function, the URL and body go to it and no timeout is applied here. A non-2xx response throws `GmailApiError` with `status`, `retryAfterSeconds` and up to 300 characters of the body in `detail`; the message holds only the path without its query and the status, and a non-empty detail is attached, redacted, as the `cause`.
- `listSentEmails` returns one page of 25, newest first, skipping messages that answer 404. `getSentEmail` throws a 404 `GmailApiError` for a message without the `SENT` label (`src/connectors/gmail-sent.ts#labelIds?.includes("SENT")`).

Watches:

- A Gmail watch reads one of three accounts (`src/connectors/gmail-watch.ts#mailbox`): the owner's `default` or `personal` keychain connection, optionally registering a Pub/Sub `topic`; a Composio app account, optionally with an app `webhook` trigger; or, in a group, a standing Gmail grant (`grantId`) that is not a bot grant and whose credential owner is active (`src/connectors/gmail-watch.ts#grantedInbox`). The mailbox must be the address given, else it throws (`src/connectors/gmail-api.ts#The connected Gmail mailbox changed`).
- A Gmail feed is available only when `gmailPubSub` is configured (and the topic, if given, is the configured one), or for a webhook when `composioWebhookSecret` is set; a group is offered neither the topic nor the webhook (`src/connectors/gmail-watch.ts#gmailOptions`), and its watch must be a standing-grant source, which takes neither (`src/api/routes/watchers.ts#wrong_watch_scope`); availability is checked by `src/connectors/gmail-watch.ts#gmailSetup`. App triggers also need a public URL, and `subscribeInbox` refuses unless the app already has a V3 webhook subscription to `/v1/composio/push` whose enabled events include `composio.trigger.message`, with the same secret (`src/connectors/app-push.ts#subscribeInbox`).
- When the cursor differs from the mailbox's history id read at open, sync reads Gmail history from the cursor (added messages only) and emits messages labelled `INBOX` and not `SENT`. When history answers 404 it scans the inbox since the last check instead (`src/connectors/gmail-push.ts#scanning inbox`). A topic watch is renewed a day before it expires, and the next check is at most `checkMinutes` away (`src/connectors/gmail-watch.ts#repairAt`).
- Push verification: a Pub/Sub push needs a Google-signed RS256 token for the configured audience whose verified `email` is the configured service account (`src/connectors/gmail-push.ts#verifyGmailPush`); an app push needs a Standard Webhooks signature under the secret (`src/connectors/app-push.ts#verifiedAppPush`); a signed body that is not a `GMAIL_NEW_GMAIL_MESSAGE` trigger is answered 202 and notifies nothing (`src/connectors/app-push.ts#appNotification`, `src/api/routes/gmail-push.ts#if (target)`).
- A Slack channel watch receives only posts that are not deleted, edited, from a bot or QM, or already handled, and that pass `src/slack/message-gating.ts#shouldProcessMessage` (`src/connectors/watch-sources.ts#channelEvent`); a receipt is written only for an enabled watch, a post no older than the watch, and a stored channel message in the same tenant that is not deleted, from a bot or QM (`src/connectors/watch-sources.ts#channelReceipts`). Its `allowed` check is channel access through the directory (`src/connectors/watch-sources.ts#hasChannelAccess`).

Slack emoji:

- An upload uses only the caller's own saved Slack browser session; with none it returns an error result and borrows no other principal's session (`src/connectors/emoji-upload-service.ts#EMOJI_UPLOAD_NO_SESSION`).
- The workspace is the request's `workspace`, or else the connector workspace passed in. It must be `slack.com` or a subdomain, over `https`, with no credentials, port, path, query or fragment (`src/connectors/emoji-upload-service.ts#normalizeWorkspace`). The name must match `src/connectors/emoji-upload-service.ts#EMOJI_NAME_RE`.
- Failures, network errors included, are returned as `{ ok: false, error }` results, not throws.

Background jobs (`src/connectors/background-exec-broker.ts#createBackgroundBroker`):

- When the broker exists: `src/core/orchestrator/INDEX.md` (Sandboxes and tools).
- `start` needs a non-empty purpose and a computer with a `resourceId` (`src/connectors/background-exec-broker.ts#background jobs need a lasting computer`). It returns once the process exits or after five seconds, with the output read so far.
- A job's time-to-live is the requested value, or the default, capped at the maximum. The defaults are 1,800 s and 3,600 s; env `BACKGROUND_JOB_TTL_SEC` and `BACKGROUND_JOB_TTL_MAX_SEC` override them (`src/config.ts#BACKGROUND_JOB_TTL_SEC`).
- `start` reattaches instead of launching when the same starter (tenant, actor, bot or not) already has a running job with the same whitespace-normalized command on the same computer and scope (`src/connectors/background-exec-broker.ts#runningJobStartedBy`). It never reattaches when the start carries credentials, when redaction changed the command, or when the broker has no `starter`.
- `poll`, `write`, `stop` and `handleFor` refuse a job that is not a `background` record of the broker's scope (`src/connectors/background-exec-broker.ts#no such background job`). The turn passes its memory scope as that scope (`src/core/orchestrator/turn-tools.ts#memoryScopeId`). A job on another computer is reached by provisioning that computer.
- A bot's turn can't `write` to or `stop` a job whose pending credential files include one that is saved back (`src/connectors/background-exec-broker.ts#assertSteerable`).
- `stop` sends the signal (default `TERM`), waits two seconds, then, unless the signal was `KILL`, sends `KILL` and waits one more. `stopped` is true only when the process is seen exited (`src/connectors/background-exec-broker.ts#DEFAULT_TERM_GRACE_MS`).
- `list` needs a `starter`. It returns at most `BACKGROUND_LIST_LIMIT` + 1 jobs: the scope's running jobs first, then this conversation's finished ones, without jobs on computers the turn may not use (`src/connectors/background-exec-broker.ts#backgroundJobsFor`). The tool trims the list to the limit (`src/agent/agent-tools/computer.ts#BACKGROUND_LIST_LIMIT`).

## State

- Durable maps in Postgres, created in the wiring: `consent_links`, `oauth_flows`, `browser_sessions` (`src/wiring.ts#consent_links`, `src/wiring.ts#oauth_flows`, `src/wiring.ts#browser_sessions`). A `browser_sessions` row holds the secret store's reference in `stateEnc` (`src/connectors/browser-session-store.ts#stateEnc`): AES-GCM ciphertext by default, a Vault reference when the deployment uses Vault (`src/wiring.ts#createVaultSecretStores`).
- Org OAuth client records (`src/connectors/connector-client-store.ts#StoredConnectorClient`) are typed here and stored by the config store in `connector_clients` (`src/resolution/config-store.ts#setConnectorClient`).
- Table `process_sessions` belongs to the process registry (`src/processes/process-registry.ts#process_sessions`). The broker registers rows, marks them `exited` or `reaped`, and deletes a row whose process session is gone.
- Table `watch_receipts` (`db/migrations/0070-watchers.sql#watch_receipts`): `channelReceipts` inserts one row per enabled watch and Slack post, once (`src/connectors/watch-sources.ts#ON CONFLICT DO NOTHING`); Gmail receipts and batch claims are written by `src/triggers/watch-batches.ts#watch_receipts`. The `watchers` table and the cursor state are kept by `src/triggers/watchers.ts`.
- In memory only: the per-tenant public client cache, and one module-level source function per process; the last `setPublicOAuthClientSource` call wins (`src/connectors/oauth.ts#publicClientSource`).
- Env and secrets: the provider client id and secret names and `GOOGLE_WORKSPACE_DOMAIN` are read through the secret source. Watch push settings come from `src/config.ts#GMAIL_PUBSUB_AUDIENCE` (with `GMAIL_PUBSUB_SERVICE_ACCOUNT` and optional `GMAIL_PUBSUB_TOPIC`) and `src/config.ts#COMPOSIO_WEBHOOK_SECRET`, the latter kept only when the public URL is `https`.
- Connector tokens are in the keychain, not here.

## Already here, don't rebuild

- Keeping a secret at rest: take a `SecretStoreFactory` (see `src/credentials/INDEX.md`) and a key from `deriveConnectorKey(material, purpose)`, as `src/connectors/browser-session-store.ts#createBrowserSessionStore` does.
- PKCE: `src/connectors/oauth.ts#generateCodeVerifier`, `src/connectors/oauth.ts#codeChallengeS256` (also used by `src/model/subscription-oauth.ts#generateCodeVerifier`).
- Turning a failed token response into an error with the provider's code and description: `src/connectors/oauth.ts#oauthFailure`.
- Gmail message shapes and helpers: `GmailMessage`, `gmailHeader` (case-insensitive header), `walkParts` (flattened MIME parts), `gmailMessage` (404 is `null`) and `gmailProfile` in `src/connectors/gmail-api.ts`. A history id as a decimal string, never a rounded number: `src/connectors/gmail-push.ts#historyCursor`.
- A provider with a standard token endpoint needs only a `PROVIDERS` entry in this directory; the default adapters do the exchange and refresh. `src/connectors/oauth.ts#makeTokenAdapters` covers JSON accept headers, error bodies on 200, and HTTP Basic client auth.
- Provider lookup that includes public clients: `src/connectors/oauth.ts#oauthProvider`, `src/connectors/oauth.ts#oauthProviderEntries`. Host to provider label: `src/connectors/oauth.ts#connectorHostLabel`.
- The callback URL for a provider: `src/connectors/oauth.ts#oauthCallbackUrl`. The session id in a return path ending `/s/<id>`: `src/connectors/connection-wake.ts#returnPathSession`.
- Lookalikes. `exchangeCode` here is for connector tokens; sign-in uses `plugins/portal/src/oidc.ts#exchangeCode`. `oauthCallbackUrl` here builds `/v1/connectors/oauth/<provider>/callback`; `src/surfaces/slack-installation.ts#oauthCallbackUrl` is a local function for the Slack app install. Connections made through Composio are separate code (`src/api/routes/composio.ts#composioRoutes`).
- Two carriers of OAuth state: the flow store (`src/connectors/oauth-flow-store.ts#createOAuthFlowStore`) and the sealed blob (`src/connectors/oauth.ts#sealOAuthState`). `buildApp` always wires the flow store, so a built app never seals at start (`src/api/routes/connectors.ts#beginOAuthFlow`); the callback also accepts a sealed blob when the store holds no record for the state (`src/api/routes/connectors.ts#resumeOAuthFlow`).

## Files

| File                                       | What it is                                                                                                                                                                  |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/connectors/app-connection-routes.ts`  | `APP_CONNECTION_ROUTES`: the API hosts and path prefixes each connected-app slug may reach through the Composio raw proxy.                                                  |
| `src/connectors/app-push.ts`               | Composio Gmail app trigger: `subscribeInbox` (checks the webhook subscription, upserts the trigger), `verifiedAppPush`, `appNotification` (route id).                       |
| `src/connectors/background-exec-broker.ts` | `createBackgroundBroker`: start, reattach, poll, write, stop and list background processes on a sandbox, recorded in the process registry. Exports `BACKGROUND_LIST_LIMIT`. |
| `src/connectors/browser-session-store.ts`  | `createBrowserSessionStore`: per-principal browser storage state (`get`, `put`), kept through a secret store.                                                               |
| `src/connectors/connection-wake.ts`        | `createConnectionWake`: picks the person's web conversation and triggers an agent turn about a new connection. Exports `returnPathSession`.                                 |
| `src/connectors/connector-client-store.ts` | Org OAuth client record types, the secret box (`deriveConnectorKey`, `encryptSecret`, `decryptSecret`), `createConnectorClientResolver`, `toPublicConnectorClient`.         |
| `src/connectors/consent-link.ts`           | `createConsentLinkStore`: `mint`, `peek`, `redeem` with a 24-hour lifetime.                                                                                                 |
| `src/connectors/emoji-upload-service.ts`   | `runEmojiUpload` and `saveSlackSession`: Slack custom emoji through a saved browser cookie session; workspace and name validation.                                          |
| `src/connectors/gmail-api.ts`              | `gmailApi`: authenticated Gmail REST call with a timeout; `GmailApiError`; `GmailMessage` types, `gmailHeader`, `walkParts`, `gmailProfile`, `gmailMessage`.                |
| `src/connectors/gmail-push.ts`             | Gmail push: `verifyGmailPush`, `gmailNotification`, `registerGmailWatch`, paged `gmailHistory` and `gmailInbox`, `historyCursor`.                                           |
| `src/connectors/gmail-sent.ts`             | `listSentEmails`, `getSentEmail`: a page of sent mail, and one sent message with body and attachment names.                                                                 |
| `src/connectors/gmail-watch.ts`            | Gmail watch source: `mailbox` schema, `gmailOptions`, `gmailSetup`, `inboxConnection` (start and sync a subscription), `mailboxRoute`, `checkMinutes`.                      |
| `src/connectors/oauth-flow-store.ts`       | `createOAuthFlowStore`: server-side OAuth state, `start` and single-use `finish`, ten-minute lifetime.                                                                      |
| `src/connectors/oauth.ts`                  | Provider catalog, public client registry, client resolvers, state sealing, `authorizeUrl`, `exchangeCode`, `makeRefresh`, PKCE helpers, account types.                      |
| `src/connectors/watch-sources.ts`          | `watchSource` (Gmail or Slack channel), `WatchState`, `Subscription`, `watchConnectors`, `channelReceipts`, `watchReferences`, and the route helpers.                       |

## Tests

- Runner and Postgres needs: root `INDEX.md` (Tests).
- `test/oauth.test.ts`: authorize URL, exchange and refresh per provider with an injected fetch; sealed state expiry; flow ids are single use. It asserts that `x` is the only built-in provider with `pkce: true`; enabling PKCE on another one fails it.
- `test/oauth-routes.test.ts`, `test/oauth-consent-bridge.test.ts`, `test/connector-invariants.test.ts`: full app over HTTP with the token endpoint stubbed. The callback works only for the signed-in starter; state is single use and stays within X's 500-character limit; foreign-org state and empty tokens are rejected; consent links name only the actor.
- `test/mcp-oauth-user.test.ts`, `test/connector-status.test.ts`: public clients from `oauth-user` MCP servers; refresh matches exact hosts.
- `test/public-fetch.test.ts`: `exchangeCode` refuses a token URL on a private address.
- `test/connector-client-store.test.ts`, `test/secret-key-migration.test.ts`: `v2:` ciphertext, legacy and fallback-key decryption; org record beats env; a disabled record is refused.
- `test/background-exec-broker.test.ts`: fake `ProcessSandbox` with the Postgres registry; redacted rows, reattach, cross-scope refusal, the TERM grace, a bot's turn can't steer a sign-in job. `test/execute-file-credentials.test.ts` runs real child processes through `/bin/sh` and writes under `/tmp`.
- `test/emoji-upload-service.test.ts`: stub `fetch`; an actor with no saved session never borrows another principal's.
- `test/watchers.test.ts`: Postgres; channel watches, owner approval, history renewal and expired-history recovery, standing grants, signed app delivery, exact-integer cursors. `test/composio-proxy.test.ts` runs `inboxConnection` on a Composio app account.
- `test/gmail-sent.test.ts` (injected `fetch`), `test/browser-session-store.test.ts` (a value read under a different key is null), `test/connection-wake.test.ts` (a repeated link id starts no second turn).

## Traps

- `src/connectors/background-exec-broker.ts` has nothing to do with connectors; it is the sandbox background-job broker.
- `src/connectors/connector-client-store.ts` contains no store. It has the record types, the resolver and the crypto; persistence is `src/resolution/config-store.ts#getConnectorClientSecret`.
- The route named `/v1/connectors/oauth/consent/redeem/:linkId` only peeks (`src/api/routes/connectors.ts#consentLinks.peek`). The link is deleted later, in the OAuth callback (`src/api/routes/connectors.ts#consentLinks.redeem`).
- Everything that consults public clients reads a per-tenant cache and throws `No tenant is bound to this work` without a bound tenant (`src/tenants/context.ts#currentTenant`): `exchangeCode`, the refresh function, `oauthProviderEntries`, `connectorHostLabel`, `setPublicOAuthClients`. `PROVIDERS`, `CONNECTOR_HOSTS` and `createSecretClientResolver` do not.
- `createSecretClientResolver`, `createConnectorClientResolver` and `src/connectors/oauth.ts#CONNECTOR_HOSTS` know only the built-in providers (the latter is read by `src/core/orchestrator/credential-catalog.ts#CONNECTOR_HOSTS` and `src/deploy/deploy-service.ts#CONNECTOR_HOSTS`). The catalog route also lists built-ins only (`src/api/routes/connectors.ts#catalog`).
- `egressRule` on each provider has no reader (`src/connectors/oauth.ts#egressRule`).
- `redirectPath` builds no redirect URI. The catalog route returns it and the admin page displays it (`plugins/web-ui/src/admin/integrations.ts#redirectPath`); real redirect URIs come from `oauthCallbackUrl` and the start route.
- The Google `hd` check decodes the id token without verifying its signature (`src/connectors/oauth.ts#decodeJwt`); the token comes straight from the token endpoint response.
- `publicOAuthClientsReady` reports a failed load without throwing, keeps the previous client list and tries again on the next call (`src/connectors/oauth.ts#oauth: load public clients`).
- `scopesFor` is exported, but its only caller outside `test/oauth.test.ts` is `authorizeUrl` in the same file.
- `deriveConnectorKey` derives the `current` key per purpose, but the `legacy` key ignores the purpose (`src/connectors/connector-client-store.ts#legacy`): three-part ciphertexts decrypt under any purpose's key made from the same material.
- `runEmojiUpload` treats Slack's `error_name_taken` as success (`src/connectors/emoji-upload-service.ts#error_name_taken`).
- `saveSlackSession` stores only the Slack cookies from what it is given, and only after they yield a session token from the workspace page (`src/connectors/emoji-upload-service.ts#mintApiToken`).
- The connection wake is fire-and-forget: it returns nothing and reports failures instead of throwing (`src/connectors/connection-wake.ts#reportFailureAs`).
- `start` masks the exact credential values in the output it returns; `poll`, and a `start` that reattached, return the sandbox's output as read (`src/connectors/background-exec-broker.ts#createExactSecretValueMasker`).
