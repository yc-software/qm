# src/search: fan-out search over backends, and title search over skills, crons, apps and webhooks

Covers: `src/search/`

None of these files decides who may see what. `core-search.ts` runs one query against a list of backends (objects with a `name` and a `search`) in parallel for a set of principals (the people every hit must be visible to), merges the hits, sorts them and cuts to a limit. `backends.ts` wraps a per-person search so a hit survives only if every principal's own search returns it. `resource-search.ts` is a Postgres full-text query over the JSON rows of skills, crons, deployed apps and webhooks; it returns candidate rows and the caller filters them. The backends, the principal set and every visibility rule live in the callers: `src/api/app-search.ts#createSearchMethods` and `src/api/app-resource-search.ts#createResourceSearchMethods`.

## Entry points

- `src/search/core-search.ts#createCoreSearch`: built on every search call by `src/api/app-search.ts#createSearchMethods`, which picks the backends. `app.search` is reached from `src/api/routes/search.ts#/v1/search`; `app.searchConversations` from the sessions tool (`src/wiring.ts#app.searchConversations`, `src/agent/agent-tools/sessions.ts#syscalls.search`).
- `src/search/backends.ts#createIntersectionBackend`: used once, inside `src/api/app-search.ts#conversationBackend`.
- `src/search/resource-search.ts#createPostgresResourceSearch`: built once in `src/wiring.ts#createPostgresResourceSearch` as `deps.resourceSearch`. Its only reader is `src/api/app-resource-search.ts#createResourceSearchMethods`, behind `src/api/routes/surface.ts#/v1/resources/search`.
- `src/search/resource-search.ts#resourceHit`: turns a candidate row, one of the caller's own `contexts` rows, or one of the person's memory facts (`src/api/routes/surface.ts#searchOwnFacts`) into an `{ id, kind, title, snippet }` hit.

## Can and can't

- Core search returns no hits and calls no backend when the trimmed query is empty, when no principal has a non-blank id, or when any principal's `type` is not `internal` (`src/search/core-search.ts#p.type !== "internal"`). Nothing in this file overrides that.
- Limit: 20 when missing or not finite, otherwise floored and clamped to 1–100 (`src/search/core-search.ts#searchLimit`). With an `offset` (floored, at least 0), backends are asked for `offset + limit` hits, capped at 100 (`src/search/core-search.ts#SEARCH_MAX_LIMIT`); each backend's result is cut to that, and the merged list is sliced from `offset` to it. So the limit is for the whole search, not per backend, and no page reaches past the 100th merged hit.
- Order of merged hits: `score` descending, then `createdAt` descending; a missing value counts as 0 (`src/search/core-search.ts#hits.sort`).
- A backend that rejects does not fail the search: its name goes into `failedBackends` and `onBackendError` is called (`src/search/core-search.ts#failedBackends`). `src/search/core-search.ts#searchFailure` turns that list into the message callers report; `/v1/search` then answers 502 with the partial result (`src/api/routes/search.ts#search_backend_failed`) and the sessions tool marks its result an error (`src/agent/agent-tools/sessions.ts#searchFailure`).
- `createCoreSearch` throws on an empty or repeated backend name (`src/search/core-search.ts#duplicate or empty search backend`).
- Before backends see them, principal ids are trimmed, deduplicated by `src/directory/person.ts#personKey` (first occurrence wins) and sorted by id (`src/search/core-search.ts#canonicalPrincipals`). `botActor`, `ownScopeBotWork` and `capability` are passed to backends unread.
- The intersection backend calls `searchForPrincipal` once per principal with the same request, with `limit` raised to 100 when there is more than one principal, and returns the first principal's hits whose key is in every other principal's result, cut to the limit. With one principal it returns that principal's hits; with none, `[]` (`src/search/backends.ts#searchForPrincipal`).
- Resource search has four kinds, each a table plus a title and a description SQL expression (`src/search/resource-search.ts#sources`): `skills`, `crons`, `apps` (table `deployments`), `webhooks`. It matches `to_tsvector('simple', title || ' ' || description)` against a `to_tsquery`, orders by `ts_rank` then `id`, and applies the caller's `LIMIT`.
- The query text is turned into a tsquery by `src/sessions/entry-search.ts#tsPrefixQuery`; a query with no letter or digit returns `[]` without touching the database.
- Resource search SQL has no scope, permission, status or `tenant_id` predicate. Permission filtering and the 8-hits-per-kind cap are the caller's (`src/api/app-resource-search.ts#canSee`, `src/api/app-resource-search.ts#appPermissions`, `src/api/app-resource-search.ts#hits.length === 8`). Tenancy comes only from the bound tenant and row policies on the four tables (see Tenant scoping in `src/persistence/INDEX.md` (Can and can't)).
- Only the two expressions are searched and only eleven named columns are selected (`id`, title, description and eight JSON keys). Skill bodies and files, cron fire logs, app versions and webhook secrets are neither matched nor returned.

## State

- None owned: no tables, caches or timers. `resource-search.ts` reads tables `skills`, `crons`, `deployments`, `webhooks` through the `PgPool` it is given.
- It depends on four expression GIN indexes, one per table (`db/schema.sql#skills_resource_search_gin`, `db/schema.sql#crons_resource_search_gin`, `db/schema.sql#deployments_resource_search_gin`, `db/schema.sql#webhooks_resource_search_gin`). Each index expression repeats the matching entry of `sources`.

## Already here, don't rebuild

- "Only what everyone in the room can see": `src/search/backends.ts#createIntersectionBackend`, keyed by a function you supply. Lookalike: the file and Slack backends intersect by hand (`src/api/app-search.ts#intersectIds`, `src/api/app-search.ts#fileBackend`).
- A new search source is a `SearchBackend` added to the list in `src/api/app-search.ts#createSearchMethods`; merging, the limit and failure isolation are already in `createCoreSearch`.
- Query tokenizing, tsquery building and snippets: see `src/sessions/INDEX.md` (Already here).

## Files

| File                            | What it is                                                                                                                                                        |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/search/core-search.ts`     | `createCoreSearch`, `searchFailure`, `SEARCH_MAX_LIMIT`; types `SearchBackend`, `SearchRequest`, `BackendSearchHit`, `CoreSearch`.                                |
| `src/search/backends.ts`        | `createIntersectionBackend`: per-principal search, intersection of the results.                                                                                   |
| `src/search/resource-search.ts` | `createPostgresResourceSearch` (`search`, `skillMetadata`), `resourceHit`; types `ResourceKind`, `ResourceCandidate`, `ResourceSearchHit`, `ResourceSearchStore`. |

## Tests

- `test/core-search.test.ts`: the first two tests are pure (principals deduplicated and sorted, a failing backend isolated, intersection keeps only hits every principal sees). The rest build the full app on Postgres; one calls `POST /v1/search` over loopback with minted capability tokens, the others call `app.search`. It also pins that ids `U1a` and `U1A` stay two principals.
- `test/postgres-resource-search.test.ts`: skipped when `DATABASE_URL` is unset. It finds the search statement by the substring `@@ to_tsquery` and asserts that its plan uses a `resource_search_gin` index for each kind, that rows stay small and carry no secrets, that bodies are not searched, and that results follow updates. Rewording the `@@ to_tsquery` operator fails it.
- `test/resource-search.test.ts`: `app.searchResources` on the full app. Pins the hit shape (keys `id`, `kind`, `snippet`, `title`), the title and snippet length bounds, and the caller's permission filtering and 8-hit cap.

## Traps

- No backend returns `page` or `external` hits: the only `SearchBackend` implementations outside tests are the three in `src/api/app-search.ts`. Only conversation hits carry a `score`, copied from the session search's rank (`src/api/app-search.ts#score: hit.score`); file and Slack hits carry none and count as 0, so they sort after every conversation hit with a positive score, by `createdAt` among themselves.
- The intersection is taken over what each per-principal search returned. A hit that all principals can see is still dropped when it is missing from any one principal's returned list, for example because that list was cut at 100. Order and snippets are the first principal's, after the sort by id.
- `search` returns rows cast, not mapped (`src/search/resource-search.ts#rows as unknown as ResourceCandidate[]`). The same keys are selected for every table, so keys a table's JSON lacks are `null` although `ResourceCandidate` declares them required: `Skill` has `scopeId` but no `ownerScopeId` or `owner` (`src/skills/skill-store.ts#export interface Skill`); crons and webhooks have `ownerScopeId` and `owner` but no `scopeId` (`src/triggers/types.ts#export interface TriggerBase`).
- `search` also selects `members` (`src/search/resource-search.ts#json->'members' AS members`), which `ResourceCandidate` does not declare.
- Titles are not always titles. For webhooks the title is the stored `action` and the description is the verification scheme; the optional `title` field (`src/triggers/types.ts#export interface Webhook`) is not read. For apps the description is the app `name`.
- `ResourceSearchHit.kind` includes `contexts` and `memory`, but `search` accepts only the four kinds in `sources`; the caller builds `contexts` hits itself (`src/api/app-resource-search.ts#contexts`), and the `/v1/resources/search` route adds `memory` hits from the person's own memory facts (`src/api/routes/surface.ts#searchOwnFacts`).
- `skillMetadata` returns in `homes` every scope id that has at least one skill row, not only the scopes of the named skills; its `skills` carry a manifest with `name` only (`src/search/resource-search.ts#skillMetadata`).
