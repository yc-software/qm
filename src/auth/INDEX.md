# src/auth: signed tokens, request signatures, one-time ids, sign-in sessions and an AWS role broker

Covers: `src/auth/`

Primitives that prove who is calling core. Nothing here decides which route accepts what; that is `src/api/server.ts#gate`. A capability token is a signed JSON claim set (`src/auth/capability-token.ts#CapabilityClaims`) naming an actor, a scope, an expiry and optional limits such as an audience (`aud`) or a credential list. Core mints one per purpose and hands it to a sandbox, a published app or a link; the holder sends it back in a request header (which headers count: `src/api/INDEX.md`, Can and can't). Source auth is the other path: a trusted front end signs each request with a shared secret (`src/auth/source-auth.ts#verifySignature`). Around these sit the portal identity token (which person the front end signed in), a Postgres store of one-time ids, a proof-of-possession check for desktop installs, sign-in broker sessions and an AWS AssumeRole broker. Example: `src/core/orchestrator/capability-tokens.ts#mintControlPlaneTokens` mints a turn's `AGENT_API_TOKEN`; when the sandbox calls core, `src/api/request-tenant.ts#requestCapability` verifies it and `src/api/server.ts#verifyCapability` adds the per-request checks.

## Entry points

- `src/auth/capability-token.ts#mintCapabilityToken`. Minters: per-turn tokens in `src/core/orchestrator/capability-tokens.ts#mintTurnCapabilities`; the credential-broker token in `src/core/orchestrator/credential-catalog.ts#resolveBrokerToken`; a published app's token (`src/wiring.ts#exp: Date.now() + APP_CREDENTIAL_TTL_MS`) and a sandbox-creation egress token (`src/wiring.ts#system:sandbox-create`); blob transfer tokens in `src/sandbox/exec-file-ops.ts#createBackendBlobStaging` and `src/api/routes/context.ts#awaitFileFulfillment`; a secret-drop link token in `src/api/routes/secret-drop.ts#mintDrop`; a home-snapshot egress token in `src/sandbox/transfer-proxy.ts#transferProxyConfig`.
- `src/auth/capability-token.ts#verifyCapabilityToken`. Three callers outside tests: `src/api/request-tenant.ts#requestCapability` (every API request that carries a token), `src/egress-authz-main.ts#claimsFor` (the egress proxy authorizer, a separate process) and `src/api/routes/secret-drop.ts#dropLinkClaims` (token in the `t` query parameter).
- `src/auth/capability-token.ts#verifyBlobTransferCapability`: called from `src/api/routes/blobs.ts#authorizeBlob`.
- `src/auth/signed-token.ts#mintSignedPayload` and `verifySignedPayload`: the signing layer under every token here; other directories use them directly for their own tokens (`src/deploy/access-token.ts#mintDeployGitAccess`, `src/api/routes/auth-broker.ts#trustedAssertion`).
- `src/auth/source-auth.ts#createSourceAuth`: built once in `src/api/server.ts#buildServer`; requests are checked in `src/api/http.ts#verifyOrReject`.
- `src/auth/portal-identity.ts#verifyPortalIdentity`: reads the `x-portal-identity` token; called from `src/api/server.ts#gate` and `src/api/request-tenant.ts#identityTenant`. `mintPortalIdentity` is used in core by the app proxy (`src/api/routes/apps.ts#viewerIdentityKey`; see `src/api/routes/INDEX.md`, Can and can't, Proxy limits).
- `src/auth/replay-dedupe.ts#createPostgresReplayDedupe`: built once in the wiring (`src/wiring.ts#createPostgresReplayDedupe(databaseUrl)`); the server and its routes reach it as `deps.replayDedupe`.
- `src/auth/possession-proof.ts#verifyPossessionProof`: one caller, `src/surfaces/desktop-calls.ts#desktopInstallationIdOf`. The desktop app produces the proofs (`desktop/installation.mjs#installationProver`).
- `src/auth/broker-sessions.ts#createPostgresBrokerSessions`: built once (`src/wiring.ts#createPostgresBrokerSessions(databaseUrl)`); served by `src/api/routes/auth-broker.ts#brokerSession`; revoked on offboarding in `src/api/routes/admin/offboard.ts#deactivateAndSignOut`.
- `src/auth/aws-role-broker.ts#createAwsRoleBroker`: built per brokered tool in `src/wiring.ts#layerBrokerFor`; `credsForActor` is called from `src/core/orchestrator/credential-catalog.ts#registerBrokeredTools`.
- `src/auth/self-read-audience.ts#selfReadAudience`: classifies a caller as in their own private conversation or in a room; called from API routes and services (for example `src/api/control-service.ts#selfReadAudience`).
- `src/auth/self-read-audience.ts#canManageWatchers`: whether a token may list and set up watches; gates `src/api/routes/watchers.ts#manage` and whether the agent API catalog lists the watcher routes (`src/api/agent-api-catalog.ts#canManageWatchers`). True only for a token with `personAuthority`, no `botActor` and no `deployment`, either in their own private conversation with `ownerConnections`, or in an internal-only group room.
- Authority helpers in `src/auth/capability-token.ts`: `asOrgAdmin`, `asScopeAdmin`, `personOrOwningBot`, `botWorkInPersonsName`. Callers are in `src/api/` and a few services (for example `src/deploy/deploy-service.ts#personOrOwningBot`).
- `CapabilityClaims.webhookOrigin` (`src/auth/capability-token.ts#webhookOrigin?: true`) says the turn is webhook work. `origin` stays the session's own. Read both through `src/core/turn-origin.ts#webhookMark`.

## Can and can't

- Rotation: verification takes one secret or a list and accepts a token signed by any of them (`src/auth/signed-token.ts#verifySignedPayload`); `verificationKeys(current, previous)` builds the list. The server builds lists for the source-auth and capability secrets (`src/api/server.ts#capabilityKeys`). Portal identity has no previous-secret path: `verifyPortalIdentity` takes a single secret.
- A capability token is rejected when its `orgId` differs from the configured org (`src/config.ts#export function orgId`: env `ORG_ID`, default `default-org`), unless the caller passes `expectedOrg: null` (`src/auth/capability-token.ts#expectedOrg !== null`). The egress authorizer passes `null` when neither `ORG_ID` nor `CORE_ORG_ID` is set (`src/egress-authz-main.ts#configuredOrgId`).
- Expiry: `exp` must be a safe integer later than now. `exp: 0` means no expiry and is accepted only for the audiences `control-plane`, `oauth-consent`, `credential-broker`, `egress-proxy`, `sandbox-model` and `auto-pilot-review` (`src/auth/capability-token.ts#claims.exp === 0`).
- Lifetimes are chosen by the minter from constants here: `CAPABILITY_TTL_MS`, `APP_CREDENTIAL_TTL_MS` (a published app's token) and the sandbox default `SANDBOX_CAPABILITY_TTL_MS`. Env `SANDBOX_CAPABILITY_TTL_HOURS` changes the last; `0` or `none` gives `exp: 0` (`src/auth/capability-token.ts#parseSandboxCapabilityTtlMs`, `src/config.ts#SANDBOX_CAPABILITY_TTL_HOURS`, `src/core/orchestrator/capability-tokens.ts#sandboxTokenExpiry`).
- Claims over 1 MiB of JSON cannot be minted (`src/auth/capability-token.ts#MAX_CLAIMS_BYTES`). Claims over 4096 bytes are deflated only when the caller passes `compressionEnabled` (`src/auth/capability-token.ts#bytes.length > 4096`); the orchestrator and the wiring pass the setting `src/config.ts#CAPABILITY_TOKEN_COMPRESSION`, off by default. Verification reads both forms.
- A blob transfer token works for one direction. A read token must name exactly the requested 32-hex blob id; a write token must name none (`src/auth/capability-token.ts#verifyBlobTransferCapability`).
- `modelAccount`, when present, must be `company`, `personal`, `openai` or `anthropic` (`src/auth/capability-token.ts#claims.modelAccount`); turn tokens carry the turn's account in it and browser-model grants require it.
- `fullAutonomy`, when present, must be `true` (`src/auth/capability-token.ts#claims.fullAutonomy !== true`). It records that the turn ran in full autonomy mode and is not enough alone: API callers also read the person's live switch and need the token's run to be live (`src/auto-pilot/full-autonomy.ts#export const fullAutonomyCall`).
- Admin standing: `asOrgAdmin` and `asScopeAdmin` are false for a bot actor, and for claims that carry a `scopeId` without `personAuthority` (`src/auth/capability-token.ts#actsAsAdmin`).
- Source auth accepts a signature only within five minutes either side of its timestamp (`src/auth/source-auth.ts#SOURCE_AUTH_REPLAY_WINDOW_MS`). One-time use is enforced only through `createSourceAuth().verify` (`src/auth/source-auth.ts#duplicate event (already processed)`); which requests take that path: `src/api/INDEX.md`.
- A signing secret counts as strong at 32 or more characters after trimming (`src/auth/source-auth.ts#MIN_SIGNING_SECRET_LENGTH`).
- A possession proof must be an EdDSA JWS typed `dpop+jwt` with an embedded key, carry `htm`, `htu`, `iat` and a UUID `jti`, match the request method and URL, be within the same five-minute window and be unused (`src/auth/possession-proof.ts#verifyPossessionProof`).
- A broker session is valid until the earlier of its sliding idle expiry and its absolute expiry; each `use` slides the idle expiry (`src/auth/broker-sessions.ts#LEAST(absolute_expires_at`). The store sets no bounds on the lifetimes; the route does (`src/api/routes/auth-broker.ts#invalid_lifetime`).
- AWS credentials from the role broker are limited to the listed `sessionActions` by a session policy, carry the user id as the role session name, and last one hour unless `durationSeconds` is passed; the wiring passes none (`src/auth/aws-role-broker.ts#sessionPolicy`, `src/auth/aws-role-broker.ts#brokerSessionName`, `src/wiring.ts#layerBrokerFor`).
- Capability tokens are not stored and there is no revocation list: validity is signature plus claims. Per-request checks on top of the signature: `src/api/INDEX.md` (`src/api/server.ts#verifyCapability`).

## State

- Table `source_auth_replay` (`src/auth/replay-dedupe.ts#source_auth_replay`): one row per claimed id or pending invitation receipt with its expiry. Shared by every one-time check: source auth stores the request signature; other callers prefix their ids (`possession:`, `oauth:`, `authbroker:`, `trusted-admin:`, `trusted-self-serve:`, `invite-accepted:`, `deployment-live-smoke:`). Not every row is short-lived: `src/api/routes/deployment-live-smoke.ts#REQUEST_EXPIRY` is in the year 9999.
- Table `auth_broker_sessions` (`src/auth/broker-sessions.ts#auth_broker_sessions`): sign-in sessions keyed by the SHA-256 of the token; the token itself is not stored. `create` first deletes every expired row.
- Neither table has a tenant column (`db/schema.sql#CREATE TABLE public.source_auth_replay`, `db/schema.sql#CREATE TABLE public.auth_broker_sessions`); their rows are shared by all tenants.
- In memory only: each AWS role broker caches vended credentials per session name and reuses them until five minutes before expiry (`src/auth/aws-role-broker.ts#refreshMargin`).
- This directory reads no env vars. Secrets and the sandbox TTL string are passed in; the org id comes from `src/config.ts#export function orgId`.

## Already here, don't rebuild

- Signing a small JSON payload with rotation support: `src/auth/signed-token.ts#mintSignedPayload` and `verifySignedPayload` (HS256 compact JWS with a key id). They do not check expiry; callers that put `exp` in the payload check it themselves.
- One-time use of an id until a deadline: `ReplayDedupe.claim(id, expiresAtMs)` (`src/auth/replay-dedupe.ts#async claim`).
- Shared-secret checks at config time: `src/auth/source-auth.ts#isStrongSigningSecret` and `src/auth/source-auth.ts#isBearerSecret` (non-empty, no surrounding whitespace).
- Trimming capability claims to what scope authorization needs: `src/auth/capability-token.ts#scopeAuthorizationClaims`. Restoring a room token's `members` from its run record: `src/auth/capability-token.ts#hydrateCapabilityMembers`.
- IANA timezone validation: `src/auth/capability-token.ts#isValidCapabilityTimezone`.
- The 32-hex blob id pattern: `src/auth/capability-token.ts#BLOB_ID`, also used by `src/persistence/blob-transfer.ts` and `src/api/routes/slack-reply.ts`.
- Audience names are the `*_AUD` constants in `src/auth/capability-token.ts`.
- Two portal identity implementations; see `plugins/chassis/INDEX.md`. Core verifies with `src/auth/portal-identity.ts`.
- Two `signRequest`; see `plugins/chassis/INDEX.md`.

## Files

| File                             | What it is                                                                                                                                                                                                           |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/auth/aws-role-broker.ts`    | `createAwsRoleBroker`: STS AssumeRole per user with a session policy and an in-memory cache. Exports `brokerSessionName`.                                                                                            |
| `src/auth/broker-sessions.ts`    | `createPostgresBrokerSessions`: `create`, `use`, `revoke` on `auth_broker_sessions`.                                                                                                                                 |
| `src/auth/capability-token.ts`   | `CapabilityClaims`, `mintCapabilityToken`, `verifyCapabilityToken`, the blob transfer check, audience and TTL constants (including `HARNESS_BRIDGE_AUD` for harness bridge tokens), bot and admin authority helpers. |
| `src/auth/personal-token.ts`     | Personal tokens: `openPersonalToken` checks the seal; `createPersonalTokenStore` creates, lists, revokes and resolves the owner.                                                                                     |
| `src/auth/portal-identity.ts`    | `PortalIdentity` claims, `mintPortalIdentity`, `verifyPortalIdentity`, `PORTAL_IDENTITY_HEADER`.                                                                                                                     |
| `src/auth/possession-proof.ts`   | `verifyPossessionProof`: one-time EdDSA proof bound to a method and URL.                                                                                                                                             |
| `src/auth/replay-dedupe.ts`      | `ReplayDedupe` interface and `createPostgresReplayDedupe` on `source_auth_replay`.                                                                                                                                   |
| `src/auth/self-read-audience.ts` | `selfReadAudience`: own-private versus room classification from a capability; `canManageWatchers` built on it.                                                                                                       |
| `src/auth/signed-token.ts`       | HS256 JWS mint and verify, verification of the two-part HMAC formats, key ids, `verificationKeys`, embedded-key `verifyKeyHolderPayload`.                                                                            |
| `src/auth/source-auth.ts`        | Request signature verification, the replay window, `createSourceAuth`, secret strength predicates.                                                                                                                   |

## Tests

- No database used by the test itself: `test/capability-token.test.ts` (round trip, a 120-member room token fits an 8 KiB header when compressed, malformed, tampered or expired tokens verify to null, blob grants, TTL parsing), `test/signed-token.test.ts`, `test/source-auth-sign.test.ts`, `test/aws-role-broker.test.ts`.
- Postgres: `test/source-auth.test.ts` (a replay is refused for the whole acceptance window and across instances sharing the store), `test/postgres-replay-dedupe.test.ts` and `test/postgres-broker-sessions.test.ts`; the last two skip when `DATABASE_URL` is unset.
- Through the HTTP server: `test/capability-secret-isolation.test.ts` (with split secrets, capability tokens verify under the capability secret, current or previous, never the source-auth secret), `test/app-token-gate.test.ts` (a published app's token works only while that app runs), `test/blob-capability-auth.test.ts`, `test/portal-identity-gate.test.ts`.
- `test/signed-token.test.ts` verifies literal tokens in both two-part HMAC formats. `test/source-auth-sign.test.ts` pins the wire format and that both `signRequest` return the same value.
- HTTP tests across the repo authenticate with a token from `mintCapabilityToken` signed with the server's capability secret, or with source-auth headers from `signRequest` or `plugins/chassis/src/source-auth-sign.ts#signedRequestHeaders`; a change to either format reaches far beyond the files above.
- `src/auth/possession-proof.ts` has no test file of its own; `test/desktop-calls.test.ts` covers it through `desktopInstallationIdOf`.

## Traps

- `verifyCapabilityToken` checks signature, org, claim types and expiry only. Callers outside `src/api/server.ts#verifyCapability` (listed in Entry points) do their own audience, tenant and actor checks.
- `mintCapabilityToken` stamps the ambient tenant over any `tenant` in the claims only when one is bound (`src/auth/capability-token.ts#const tenant = boundTenant()`); a token minted outside a tenant binding carries only what its claims had, usually nothing. `orgId` is filled from config only when the claims carry none.
- Units differ. `exp` in capability and portal identity claims is epoch milliseconds. The source-auth timestamp and a possession proof's `iat` are seconds.
- The `body` parameter of `signRequest` and `verifySignature` is the whole signed string, not the raw request body. The API server passes the canonical `METHOD\npath?query\nbody` (`plugins/chassis/src/source-auth-sign.ts#canonicalPayload`).
- The key id in a token only orders the candidate secrets. A token with an unknown or missing `kid` still verifies if any secret matches (`src/auth/signed-token.ts#signingKeyId(b) === kid`).
- `verifySignedPayload` treats any token that is not three dot-separated parts as the two-part `payload.signature` form, with a base64url or hex HMAC (`src/auth/signed-token.ts#verifyLegacyPayload`). The portal's identity header depends on this branch.
- `verifyKeyHolderPayload` trusts the key embedded in the token: it proves possession of that key and nothing about who holds it. The caller turns the key thumbprint into an installation id (`src/surfaces/desktop-calls.ts#desktopInstallationIdOf`).
- `possession-proof.ts` takes its window from `src/auth/source-auth.ts#SOURCE_AUTH_REPLAY_WINDOW_MS`; changing that constant changes both checks.
- `src/auth/replay-dedupe.ts#createInvitationReceipts` records a tenant-qualified nonce on mail acceptance. Redemption deletes one unexpired row atomically; missing or expired rows fail closed.
- Ordinary replay claims enforce expiry only by pruning, on a claim, at most once a minute per process, by the real clock (`src/auth/replay-dedupe.ts#PRUNE_INTERVAL_MS`). An id past its expiry is still refused until some process prunes it. The `now` option of `createSourceAuth` does not reach the store.
- The exported constant `SANDBOX_CAPABILITY_TTL_MS` is the built-in default, used as a fallback; the configured value is `src/config.ts#sandboxCapabilityTtlMs`.
- A room token may carry no `members` or `keychainMembers` (see `src/core/orchestrator/INDEX.md`); `hydrateCapabilityMembers` restores `members` only.
- `selfReadAudience` with no capability (a browser or source-auth caller) answers "own private" (`src/auth/self-read-audience.ts#if (!capability)`).
- The AWS role broker's cache key is the cleaned session name, not the user id: ids that differ only in replaced characters, or after the first 64, share one entry (`src/auth/aws-role-broker.ts#brokerSessionName`).
