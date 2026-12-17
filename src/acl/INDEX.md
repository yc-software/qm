# src/acl: sharing grants on files, skills, apps, crons, service credentials and meetings

Covers: `src/acl/`

A grant is one row saying "scope G holds `read` or `write` on resource R owned by scope O" (`src/types.ts#export interface Grant`). R is named by a `ref` string: a bare Files record id for a file, a prefixed id for the other five kinds (`src/acl/resource-ref.ts#PREFIX`). This directory stores grants in Postgres and answers "which grants reach this audience". The audience is the list of principals in a conversation. The caller passes an `entitled` function that maps one principal to the scope ids that principal holds; the usual one is `src/resolution/context-filter.ts#entitledScopes` (org, session scope, own personal scope, teams). Nothing here decides who may grant or what `read` and `write` allow: callers do. Example: a turn registers an output file and `src/core/orchestrator/turn-tools.ts#createFileRegistration` calls `grant` once per grantee scope; on later turns `src/resolution/resolution-service.ts#acl.handlesForAudience` turns the file grants that reach the audience into `shared/<name>` handles.

## Entry points

- `src/acl/acl-store.ts#createAclStore`: built once, in `src/wiring.ts#createAclStore(createPostgresGrantStore`, with `resolveFiles` bound to the Files store. The result is the `acl` dependency of the API, the deploy service, resolution and the orchestrator. `src/acl/postgres-grant-store.ts#createPostgresGrantStore` is the only `GrantPersistence` implementation outside tests.
- Writes (`src/acl/acl-store.ts#export interface AclStore`): `grant` (one grant or an array, one transaction), `revoke`, `replaceGrantsIfCurrent`, `rehome`.
  - Share and unshare by grant: `src/api/control-service.ts#app.revokeGrant` and the `app.grant` call next to it, which land in `src/api/app-sessions.ts#async grant(tenant, g, opts)` (app-share checks, audit row). Apps are also shared through `src/deploy/deploy-service.ts#shareApp`.
  - `replaceGrantsIfCurrent` has one caller: the `service-credentials` admin resource, on create, edit and delete (`src/api/routes/admin-resources.ts#replaceGrantsIfCurrent`).
  - `rehome` has one caller: moving a file's home (`src/api/app-sessions.ts#deps.acl.rehome`).
- Reads filtered by audience:
  - `handlesForAudience`: file grants as `GrantedHandle`s. Caller: `src/resolution/resolution-service.ts#acl.handlesForAudience`.
  - `src/acl/acl-store.ts#reachableFileGrants`: batch form, "which of these files does a grant open to this audience"; returns `fileGrantKey` strings. Callers: `src/core/orchestrator/turn-tools.ts#createArtifactAccess` and `src/resolution/context-files.ts#createSharedFileAccess`, which re-checks a handle when it is read.
  - `sharedOfKindForAudience`: non-file grants of one kind. Both callers pass `skill` (`src/resolution/turn-context.ts#sharedOfKindForAudience`, `src/api/app-skills.ts#skillVisibilityContext`).
  - `grantsOfKind`: non-file grants of one kind owned by the org scope. All three callers pass `service-cred` (`src/core/orchestrator/credential-catalog.ts#loadServiceCredentialGrants`, `src/api/routes/composio.ts#grantsOfKind`, `src/api/external-slack-capability.ts#grantsOfKind`).
- Reads with no audience rule: `grantsFor(owner, ref)`, `find(query)`, `handlesFor(scopeIds)`. `handlesFor` has one caller, file search (`src/api/app-search.ts#deps.acl.handlesFor`). The API turns `grantsFor` rows into one person's permission in `src/api/app-helpers.ts#artifactGrantPermission`.
- `src/acl/resource-ref.ts#encodeRef`, `src/acl/resource-ref.ts#parseRef` and one constructor per kind (`fileRef`, `skillRef`, `deployRef`, `cronRef`, `serviceCredRef`, `meetingRef`): how callers build and read `ref` strings.

## Can and can't

- Can: grant on six kinds: `file`, `skill`, `deploy`, `cron`, `service-cred`, `meeting` (`src/acl/resource-ref.ts#RESOURCE_KINDS`).
- Can't: grant on a file unless `ref` is the id of an enabled Files record whose owner scope equals the grant's `ownerScopeId` (`src/acl/acl-store.ts#validateFileGrants`, run by `grant` and on the replacement set of `replaceGrantsIfCurrent`). The check uses the `resolveFiles` option; a store built without it rejects every file grant. Refs of the other five kinds are not checked against anything here. `revoke` and `rehome` validate nothing.
- No check on the granter: `grantedBy` is stored as given (`src/acl/acl-store.ts#async grant`).
- `grant` is an upsert. The same owner, ref, grantee and permission keeps one row and overwrites `granted_by` (`src/acl/postgres-grant-store.ts#DO UPDATE SET granted_by`). It first deletes that grantee's row with the other permission (`src/acl/postgres-grant-store.ts#a.permission <> g.permission`), so a grantee normally holds one permission per resource. The primary key includes `permission`: `replaceGrantsIfCurrent` inserts rows as given, and one `grant` batch that names both permissions for a grantee leaves both rows.
- `revoke` removes every permission the grantee holds on the resource; it takes no permission argument (`src/acl/acl-store.ts#async revoke`).
- Audience rule of `handlesForAudience`, `reachableFileGrants` and `sharedOfKindForAudience`: a grant counts when at least one member is entitled to the grantee scope and every member is entitled to the grantee scope or the owner scope (`src/acl/acl-store.ts#audienceReaches`). Each grant row is judged alone: two grants to two different people do not add up to cover a two-person audience.
- Audience rule of `grantsOfKind`: narrower. Only grants owned by `orgScopeId` are read, and every member must be entitled to the grantee scope (`src/acl/acl-store.ts#grantedToEvery`).
- The audience functions do not look at `permission`; `handlesForAudience` copies it onto the handle (`src/acl/acl-store.ts#permission: grant.permission`).
- An empty audience gets nothing from `handlesForAudience`, `grantsOfKind`, `sharedOfKindForAudience` and `reachableFileGrants` (`src/acl/acl-store.ts#audience.length === 0`).
- `replaceGrantsIfCurrent` returns `false` and writes nothing when the stored grants differ from `expected`; the comparison includes `grantedBy` (`src/acl/acl-store.ts#sameGrantSet`, `src/acl/postgres-grant-store.ts#replaceForResourceIfCurrent`). It throws when a grant in `expected` or `replacement` names another owner or ref (`src/acl/acl-store.ts#replacement grants must belong to the selected resource`).
- Can't: select only file grants in SQL. The `kind` filter of `find` excludes `file`, because file refs have no prefix (`src/acl/acl-store.ts#type GrantQuery`); filter the rows with `parseRef`.

## State

- Table `acl_grants` (`src/acl/postgres-grant-store.ts#acl_grants`), durable: one row per grant, columns `tenant_id`, `owner_scope_id`, `path` (the ref), `grantee_scope_id`, `permission`, `granted_by`. Primary key: tenant, owner, path, grantee, permission (`db/schema.sql#acl_grants_pkey`). In `src`, `plugins`, `cli` and `scripts` only `src/acl/postgres-grant-store.ts` runs SQL on it, apart from the manual re-keying script `scripts/migrate-principals-to-email.mjs#acl_grants`; migrations also write it (`db/migrations/0056-meeting-attendees-to-grants.sql#acl_grants`).
- Tenant: every statement carries `tenant_id = $1` and runs under the `tenant` argument (`src/acl/postgres-grant-store.ts#forTenant`). The table also has row-level security (`db/schema.sql#CREATE POLICY tenant_isolation ON public.acl_grants`).
- Secondary index on grantee and `path` with `text_pattern_ops`, the shape of a `find` by grantees and `kind` (`db/schema.sql#acl_grants_by_grantee`).
- A statement-level trigger bumps a per-tenant counter in `acl_grants_version` on every insert, update, delete or truncate (`db/schema.sql#acl_grants_bump_version`). Nothing reads the counter: a grep of the whole checkout outside `node_modules` finds it only in `db/schema.sql` and `test/projects-to-bots-migration.test.ts`.
- Writes to one resource are serialized by a transaction-scoped advisory lock keyed on owner scope and ref, not tenant (`src/acl/postgres-grant-store.ts#pg_advisory_xact_lock`). A `grant` batch takes the locks of all its resources in sorted order.
- No in-process cache and no timer. Every read is a query.

## Already here, don't rebuild

- Audience filter over grants you already hold: `src/acl/acl-store.ts#grantedToEvery` (exported; used by `src/deploy/app-credentials.ts#appCredentialGrants`). `audienceReaches` is not exported; go through `reachableFileGrants` or `sharedOfKindForAudience`.
- Map key for an (owner scope, file id) pair: `src/acl/acl-store.ts#fileGrantKey`.
- Kind filter in SQL: pass `kind` to `find`; it becomes an escaped prefix match on the ref (`src/acl/postgres-grant-store.ts#path LIKE`). `find` also takes a list of `resources` to load grants for many resources in one query.
- Compare-and-swap of a resource's whole grant set: `replaceGrantsIfCurrent`.
- Lookalike audience rule: the HTTP API decides whether grants reach a room with its own function, `src/api/app-helpers.ts#grantsReachRoom`, over rows it reads with `find` (`src/api/app-helpers.ts#sharedRefs`). It judges all grants on one resource together; `audienceReaches` judges each row alone.
- Lookalike move: `rehome` moves a resource's grant rows to a new owner scope. The app owner transfer does not call it: it re-grants under the new owner, adds a `write` grant for the old owner scope and revokes the old rows (`src/deploy/deploy-service.ts#transferAppOwner`).
- Other things called grants, each with its own store: admin roles (`src/admin/admin-grant-store.ts#AdminGrant`), keychain credential grants to an audience scope (`src/credentials/keychain.ts#KeychainGrant`), standing command approvals (`src/types.ts#CommandApprovalGrant`). `src/admin/postgres-admin-grant-store.ts#rowToGrant` is a different function from `src/acl/postgres-grant-store.ts#rowToGrant`.

## Files

| File                              | What it is                                                                                                                                                                                                                 |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/acl/acl-store.ts`            | `AclStore` interface and `createAclStore`: file-grant validation, audience rules, handle building. Exports `reachableFileGrants`, `grantedToEvery`, `fileGrantKey`, `sameGrantSet`, `GrantPersistence`, `AclStoreOptions`. |
| `src/acl/postgres-grant-store.ts` | SQL for `acl_grants`: `find`, `put`, `remove`, `rehome`, `replaceForResourceIfCurrent`. Exports `createPostgresGrantStore`, `rowToGrant`.                                                                                  |
| `src/acl/resource-ref.ts`         | Resource kinds and the ref string encoding. Exports `encodeRef`, `parseRef`, `refPrefix`, `ResourceKind`, `ResourceRef` and one constructor per kind.                                                                      |

## Tests

- `npm test` runs `node scripts/run-pg-tests.mjs test/*.test.ts` (`package.json#scripts/run-pg-tests.mjs`). The runner needs a Postgres it may create databases on, at `DATABASE_URL` (`scripts/run-pg-tests.mjs#DATABASE_URL`); pass it one test file to run only that file.
- The tests named here run against a real Postgres, except `test/resource-ref.test.ts`, a pure unit test: refs round-trip, `deploy` keeps the `deployment:` prefix, an unknown prefix parses as a file.
- `test/acl-resource-prefix.test.ts`: the `grantsOfKind` rule for org, personal, team and channel grantees; empty audience; `service-cred` grants owned by a non-org scope are ignored; only file grants become handles.
- `test/acl-file-grants.test.ts`: file-grant validation, a store with no resolver rejects, handles vanish when the file is disabled or deleted. It matches the wording of the file-grant error (`src/acl/acl-store.ts#file grants require an enabled Files record ID`); rewording it fails the test.
- `test/postgres-grant-store.test.ts`: upsert and permission swap, kind filter, two competing conditional replaces admit one writer. Its tests skip when `DATABASE_URL` is unset.
- `test/acl-conditional-replace.test.ts`: a grant that lands in between makes `replaceGrantsIfCurrent` return `false` and change nothing. `test/acl-regrant-attribution.test.ts`: re-granting keeps one row with the latest `grantedBy`.
- `test/skill-grant-autoload.test.ts`: a person-to-person skill grant applies only where the whole audience may see it.
- `test/support/acl-grants.ts#allGrants` reads the table directly. It is the only importer of `rowToGrant` outside this directory (grep of the whole checkout outside `node_modules`).

## Traps

- The database column that holds the ref is named `path` (`src/acl/postgres-grant-store.ts#rowToGrant`).
- The `deploy` kind is encoded with the prefix `deployment:`, not `deploy:` (`src/acl/resource-ref.ts#deployment:`).
- `parseRef` never fails: any string without a known prefix is a file id (`src/acl/resource-ref.ts#parseRef`). A misspelled prefix therefore reaches `grant` as a file grant and fails with the file-grant error.
- `handlesFor(scopeIds)` applies no audience rule: it returns handles for every file grant to any listed scope (`src/acl/acl-store.ts#async handlesFor`).
- Handles are one per grant row and their path is `shared/<file name>` (`src/acl/acl-store.ts#handlePath`). A file granted to two of the audience's scopes yields two handles, and two files with the same name share a path. `src/resolution/context-files.ts#readContextFile` collapses handles of the same file and returns `shared_handle_ambiguous` when different files share a path.
- Grant rows outlive their resource. `acl_grants` has no foreign key to files, skills, apps, crons or meetings (`db/schema.sql#acl_grants_tenant` is its only one), and the only callers of `revoke` are the unshare path and the deploy service's share and owner transfer (grep of `src`, `plugins`, `cli`, `scripts`). A file grant whose Files record is missing, disabled or owned by another scope stays in the table and yields no handle (`src/acl/acl-store.ts#resolveGrantedFiles`).
- `resolveFiles` receives no tenant (`src/acl/acl-store.ts#AclStoreOptions`). Grant rows are read under the `tenant` argument, but the wired resolver `src/files/postgres-file-artifact-store.ts#resolveByIds` queries under the pool's ambient tenant binding (`src/persistence/pg-pool.ts#boundTenant()`).
- `rehome` first deletes the grants held by the new owner scope, then rewrites `owner_scope_id` on the rest. It locks only the old owner's resource key (`src/acl/postgres-grant-store.ts#async rehome`).
- The rule that a `find` query names an owner, grantees or resources exists only in the type (`src/acl/acl-store.ts#type GrantQuery`); the SQL filters by tenant and whatever fields are set. An empty `granteeScopeIds` array matches nothing.
