# src/identity: member or guest, users and their linked sign-ins, display names

Covers: `src/identity/`

Four jobs. The identity service answers whether a principal id (a sign-in id: an email, a Slack id, an `oidc:` subject) is `internal` or `guest`, from two per-tenant lists: deactivations, and external members (people admitted by email, optionally with an expiry). The user store owns the tables `users` and `user_links`: one user per person or app, and one `user_links` row per sign-in (an alias) of that user; one alias is the user's primary alias. The principal-link service validates new links, keeps a per-tenant in-memory index of them, and is the resolver behind `samePerson`, `canonicalPerson` and personal scope ids. The name helpers turn an id into a label a person can read. Example: an admin posts an alias, a canonical id and evidence to `/v1/admin/principal-links`; the route calls `link`, which validates under the `principal-links` advisory lock; `src/identity/user-store.ts#linkInTransaction` merges the alias's own user into the canonical user, moves its personal scope, and inserts the `user_links` row.

## Entry points

- Boot, in order: `src/wiring.ts#createPostgresUserStore(databaseUrl)`, `createPrincipalLinkService`, `installPrincipalLinks`, `createIdentityService`. The tenant-load hook calls `identity.refresh()` (`src/wiring.ts#tenant load: hydrate identity`); request paths call `refresh()` again before they read.
- `src/identity/identity-service.ts#function classify`, with `resolve`, `isInternal`, `audienceIsAllInternal`, `actorAssertionActive`: the member-or-guest answer. The turn entry refuses guests at `src/api/app-turn.ts#internal_only`.
- `recordDirectorySync`: called by `src/api/app-messaging.ts#upsertDirectory` after it replaces the directory members; it calls `applyDirectoryBots` on the user store first.
- `deactivate`, `reactivate`: `src/api/routes/admin/offboard.ts#deps.identity.deactivate`, `src/api/routes/directory.ts#deactivatePrincipal`. `putExternalMember`, `removeExternalMember`: `src/api/routes/admin/users.ts#putExternalMember`.
- Link service: `link`, `unlink`, `list` from the admin routes (`src/api/routes/admin/principal-links.ts#createPrincipalLink`, mounted at `src/api/routes/admin.ts#/v1/admin/principal-links`); `link` from Slack account linking (`src/api/routes/slack-link.ts#linkSlackIdentity`); `relink`, `linksFor`, `linksWithOrigin` from Discord settings (`src/surfaces/discord/admin.ts#deps.links.relink`).
- Resolver methods `canonical`, `aliases`, `userId`, `claim`: installed process-wide by `src/directory/person-refs.ts#installPrincipalLinks` and read synchronously by `src/directory/person.ts#personKey` and `src/directory/person-refs.ts#personUserId`.
- User store: `record` and `markApps` on turn intake (`src/core/orchestrator/intake.ts#recordUser`); `record` for invites (`src/api/routes/admin/users.ts#source: "invite"`) and admin grants (`src/admin/admin-service.ts#source: "admin"`); `markOffboarded`, `markReactivated` from `src/api/routes/admin/offboard.ts#markOffboarded`; `setDisplayName` from `src/api/routes/directory.ts#recordProfile`; `botSignIns` from the turn entry (`src/api/app-turn.ts#linked_bot`).
- `src/identity/user-store.ts#ensureUserIn`: also called by `src/personas/persona-store.ts#ensureUserIn` inside its own transactions.
- Names: `src/identity/person-names.ts#createPersonNames`, `src/identity/person-names.ts#resolvePersonalScopes`, `src/identity/person-names.ts#personLabel`.
- SQL fragment `src/identity/user-tenancy.ts#fold`: imported by `src/triggers/trigger-store.ts`, `src/loops/loop-store.ts`, `src/surface-cache/surface-cache.ts` and `src/directory/member-recall-rooms.ts`.

## Can and can't

- `classify` returns `internal` unless one of these holds: a manual deactivation; a directory-sync deactivation that is not exempted; an external-member record that is not active; or the caller passed `isExternalGuest` (`src/identity/identity-service.ts#const inactive`). It does not look the id up in the directory, so an id nobody has seen is `internal`. The returned `id` is the canonical principal when the input is a linked alias.
- A directory-sync deactivation is ignored when the caller passes `vouchedByHost`, when the id is in `directorySyncProtected` (`src/wiring.ts#directorySyncProtected: config.emailAuthPrincipals`), or when the id has any external-member record (`src/identity/identity-service.ts#keptByDirectorySync`).
- Directory sync can't replace or lift a manual deactivation: `recordDirectorySync` skips ids already deactivated and reactivates only records whose source is `directory-sync` (`src/identity/identity-service.ts#recordDirectorySync`). A manual `deactivate` does replace a directory-sync record; `reactivate` clears either (`src/identity/identity-service.ts#deactivateNow`).
- An external member is active only as a `teammate` with no expiry, or with an expiry in the future (`src/identity/external-members.ts#externalMemberActive`). An expired record makes that email a guest.
- `classify`, `externalMember` and `deactivationSource` are synchronous reads of a per-tenant, per-process cache. `refresh()` reloads it at most every 10 seconds; `refresh(true)` reloads now (`src/identity/identity-service.ts#createTtlRefresh(10_000`). A reload forces a link-index reload first. Writes through the service update the local cache at once; other processes see them on their next reload.
- `audienceIsAllInternal` is false for an empty audience (`src/identity/identity-service.ts#audience.length > 0`).
- Link validation (`src/identity/principal-links.ts#const checked`): both ids non-empty and at most 255 characters; evidence required, at most 500 characters; neither id a system actor (`system:` prefix); no self-link; an alias already linked elsewhere is a 409; a canonical id that is itself an alias is a 400; an alias that is the canonical of other links is a 400. Linking the same pair again returns the existing link.
- Can't link a bot or app sign-in to a person: the store refuses when the directory marks either id as a bot, or, when the directory has no answer for it, when its user has kind `app`. A directory row that says not-a-bot allows the link even for an `app` user (`src/identity/user-store.ts#findBotSignIns`, `src/identity/principal-links.ts#APP_IS_NOT_A_PERSON`).
- The service does not check who is asking, directory membership or admin rank. Those checks are in the callers: `src/api/routes/admin/principal-links.ts#DIRECTORY_MEMBER_IS_CANONICAL`, `src/api/routes/admin/principal-links.ts#ADMIN_SIGN_IN_NEEDS_ADMIN_CANONICAL`, `src/api/routes/slack-link.ts#linkSlackIdentity`, `src/surfaces/discord/admin.ts#syncLinks`.
- A link merges two users only when the alias is the sole, primary alias of its own user. Otherwise the store returns the alias's existing link unchanged (`src/identity/user-store.ts#!current.is_primary`), and the service turns a mismatch into a 409 (`src/identity/principal-links.ts#const confirmed`).
- Can't unlink a primary alias: `unlink` and the unlink half of `relink` only delete rows where the alias differs from the user's primary alias (`src/identity/user-store.ts#l.alias_id <> u.primary_alias`); `unlink` returns `null` for one.
- A link's `origin` can only be absent or `discord-settings` (`src/identity/user-store.ts#UserLinkOrigin`, `db/schema.sql#user_links_origin_check`).
- `record` sets `first_seen_at` and `source` once and returns `true` only that first time (`src/identity/user-store.ts#u.first_seen_at IS NULL RETURNING`). `list` returns only users that were seen or offboarded.
- Display names are stripped of control and format characters, whitespace-collapsed and cut to 200 characters (`src/identity/user-store.ts#cleanDisplayName`); the table enforces the same length (`db/schema.sql#users_display_name_check`).
- `personLabel` picks, in order: the caller's name, the stored name, the id itself when it is an email, the user's first email alias, then `Unknown person` when the id contains `:` or is UUID-shaped, else the id unchanged (`src/identity/person-names.ts#isOpaqueSignIn`). A bare Slack id with no name is returned as is. A name is not used when it equals one of the person's own ids, starts with `oidc:` or is UUID-shaped (`src/identity/person-names.ts#function realName`).

## State

- Table `users` (`db/schema.sql#CREATE TABLE public.users`): `id` (UUID), `primary_alias`, `kind` (`person` or `app`), `first_seen_at` and `source` (`turn`, `invite`, `admin`), `offboarded_at`, `offboarded_by`, `display_name`. Durable.
- Table `user_links` (`db/schema.sql#CREATE TABLE public.user_links`): one row per alias: `alias_id`, `user_id`, `evidence` (the literal `primary` for a primary alias), `linked_by`, `created_at`, `origin`. Durable. Every user's primary alias must have a row here by commit (`db/schema.sql#users_primary_alias_link`).
- No SQL outside this directory writes `users` or `user_links` (grep of `src`, `plugins`, `cli`, `scripts`).
- Durable maps wired at boot: `deactivated_principals`, keyed by folded principal id, and `external_members`, keyed by folded email (`src/wiring.ts#artifactMap<DeactivationRecord>("deactivated_principals")`, `src/wiring.ts#artifactMap<ExternalMember>("external_members")`).
- In memory, per tenant, rebuilt from the database: the identity roster (`src/identity/identity-service.ts#const roster`) and the link index with its `claimed` map of users not yet persisted (`src/identity/principal-links.ts#const links`). Both use `src/tenants/cache.ts#perTenant` and a 10-second `src/util/async.ts#createTtlRefresh`.
- Tenancy: only `activity`, `linksFor`, `linksWithOrigin` and `relink` take a `Tenant` and filter on `tenant_id`. Every other store query has no tenant predicate; it runs under the ambient tenant (`src/persistence/pg-pool.ts#withPgTransaction`) and the row-level policies (`db/schema.sql#tenant_isolation ON public.users`).
- Locks: advisory lock `principal-links` around `link`, `relink` and `unlink`; `LOCK TABLE user_links` inside user creation and linking. Identity writes and reloads are serialized per tenant in process (`src/identity/identity-service.ts#const exclusive`).
- Side writes: a merge repoints `personas`, `persona_access` and `persona_versions` to the surviving user and rewrites the merged user's personal scope everywhere through `db/schema.sql#qm_move_exact_personal_scopes` (`src/identity/personal-scopes.ts#movePersonalScope`). `applyDirectoryBots` writes `audit_log` rows with actions `user_sign_in_split` and `user_sign_in_review`.
- Reads from other owners: `participants` and `items` for `activity`; `directory_members` for the bot check.

## Already here, don't rebuild

- Find or create the user for an alias inside your own transaction: `src/identity/user-store.ts#ensureUserIn`. Outside one: `ensure` on the store.
- Many ids to user records in one query, by alias or by user UUID: `resolve` (`src/identity/user-store.ts#async resolve`). One id: `get`.
- Labels for a list of ids, from directory names, then stored names, then emails: `src/identity/person-names.ts#createPersonNames` (`labels`). One label from data you already hold: `src/identity/person-names.ts#personLabel`.
- Email shape check: `src/identity/external-members.ts#validEmail`. `plugins/auth/src/config.ts#export function validEmail` has the same body and is used only inside that plugin. `src/identity/person-names.ts#isEmail` is a private, looser check for labels.
- Folding an id in SQL the same way `foldPrincipalId` does in TypeScript: `src/identity/user-tenancy.ts#fold`. Millisecond parameter to timestamp: `src/identity/user-tenancy.ts#ts`.
- Per-user session and turn counts: `activity` (`src/identity/user-store.ts#activitySql`).
- Lookalikes: `UserRecord.principalId` is the user's primary alias; `UserLink.principalId` is the alias and `UserLink.canonicalId` the primary alias; neither is the user UUID (`src/identity/user-store.ts#function toLink`). `UserStore` is the SQL, `PrincipalLinkService` the validation, cache and resolver, `IdentityService` member or guest.

## Files

| File                               | What it is                                                                                                                                                                              |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/identity/external-members.ts` | `ExternalMember` type, `externalMemberActive`, `validEmail`.                                                                                                                            |
| `src/identity/identity-service.ts` | `createIdentityService`: classify ids, deactivate and reactivate, external-member records, directory-sync reconciliation. Exports `actorAssertionActive`, `DeactivationRecord`.         |
| `src/identity/person-names.ts`     | Readable labels for principal ids and personal scopes. Exports `personLabel`, `createPersonNames`, `resolvePersonalScopes`, `UNKNOWN_PERSON`.                                           |
| `src/identity/personal-scopes.ts`  | `movePersonalScope`: inside a transaction, moves one user's personal-scope data to another scope.                                                                                       |
| `src/identity/principal-links.ts`  | `createPrincipalLinkService`: link validation, per-tenant link index, the resolver installed into `src/directory/`. Exports `PrincipalLinkError`, `APP_IS_NOT_A_PERSON`.                |
| `src/identity/user-store.ts`       | SQL for `users` and `user_links`: ensure, record, link and merge, unlink, offboard marks, app marking, activity. Exports `createPostgresUserStore`, `ensureUserIn`, `cleanDisplayName`. |
| `src/identity/user-tenancy.ts`     | Two SQL-fragment builders, `fold` and `ts`.                                                                                                                                             |

## Tests

- Run with `npm test`, which is `node scripts/run-pg-tests.mjs test/*.test.ts`: each file gets its own database cloned from a migrated template on the Postgres server at `DATABASE_URL` (`scripts/run-pg-tests.mjs#QM_TEST_TEMPLATE_DATABASE`). Pass one file to the script to run it alone.
- `test/identity.test.ts`: deactivated ids classify as guest with email case folded; another instance's writes arrive on `refresh(true)`; a manual deactivation survives directory sync; an empty audience is not all-internal.
- `test/principal-links.test.ts`: link validation, admin-only management, and a linked id acting as the person in identity, keychain, secret drops and the portal gate. In-process HTTP servers on Postgres.
- `test/user-store.test.ts`: one user per person across linked sign-ins, per-tenant users, offboarding, activity counts, display names, marking an app holds its loops' auto ship actions and revokes grants. It also pins that the SQL `fold` matches `foldPrincipalId`.
- `test/person-names.test.ts`: pure unit with stubbed stores; pins the label order, `Unknown person`, and that `personLabel("U123")` returns `U123`.
- `test/startup-hydration.test.ts`: when the identity store fails at load, `loadTenant` rejects and later `refresh` keeps rejecting.
- `test/tenant-caches.test.ts`: identity rosters and principal links are kept and refreshed per tenant; a `perTenant` read with no tenant bound throws.

## Traps

- Every method that reads the roster or the link index throws `No tenant is bound to this work` outside a bound tenant (`src/tenants/context.ts#No tenant is bound to this work`). Once the resolver is installed this includes `samePerson` and `personKey` in `src/directory/person.ts`.
- Building a personal scope id for an id the link index has no user for creates one: `src/types.ts#export function scopeId` calls `personUserId`, which calls `claim` (ids that are UUIDs or system actors are skipped). `claim` updates the in-memory index at once and persists the user in the background through a batching loader; a failed write is reported, not thrown (`src/identity/principal-links.ts#could not record the user for`).
- `user-tenancy.ts` has nothing to do with tenants; it holds the `fold` and `ts` SQL helpers.
- `ensure` gives a new user the UUID derived from its primary alias (`src/directory/person-refs.ts#foundingUserId`); only when that insert conflicts does it fall back to a random UUID (`src/identity/user-store.ts#insert(retry, () => null)`). Users created by the `applyDirectoryBots` split get a random UUID.
- `markApps`, and any link onto a user of kind `app`, also rewrite other tables in the same transaction: the statement from `src/triggers/trigger-store.ts#markBotWork` stamps `botActor` on crons, loops, monitors and keychain asks created by that user's sign-ins, except sign-ins the directory lists as not a bot; the statement from `src/loops/loop-store.ts#holdBotLoopShips` then holds those loops' `auto` ship actions and revokes ship grants (`src/identity/user-store.ts#const BOT_WORK`).
- `applyDirectoryBots` does three things: moves bot sign-ins that were secondary aliases onto users of their own, marks bots as apps, and turns an app user back into a person when every one of its sign-ins is a directory non-bot. Its return value counts the users that lost sign-ins, not the sign-ins (`src/identity/user-store.ts#async applyDirectoryBots`).
- When several deactivation records fold to the same person, a manual one wins the cache; otherwise the last one read does (`src/identity/identity-service.ts#source !== "manual") state.deactivated.set`).
- `list` on the link service returns only non-primary links; primary rows are indexed separately (`src/identity/principal-links.ts#row.principalId === row.canonicalId`).
- `canonical(key)` also accepts a user UUID and returns that user's primary alias (`src/identity/principal-links.ts#primaryOf.get(key)`); `src/types.ts#parseScopeId` relies on this to turn a personal scope back into a person.
- A new link with `linkedBy` set creates a user row for the linker if none exists (`src/identity/user-store.ts#const linkedBy`). `markOffboarded` and `setDisplayName` also create missing users.
- An expired external-member record still exempts its email from directory-sync deactivation, because `keptByDirectorySync` checks presence, not activity, while `classify` returns `guest` for it. Revocation leaves such records (`src/api/routes/admin/users.ts#tombstone`).
- `src/identity/user-store.ts#export { fold }` re-exports `fold` for `test/user-store.test.ts` only; source files import it from `user-tenancy.ts` (grep of the whole checkout).
