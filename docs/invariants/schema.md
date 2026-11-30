# Schema invariants

Scope: constraints the stores in `src` rely on, checked against `db/schema.sql` (main at 03346a7). The schema was loaded into Postgres 16 and inspected through the catalog; the code was scanned with the scripts in `specs/`.

| #   | Invariant                                                                                   | Location                                              | Verdict                                                      | Severity |
| --- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------ | -------- |
| S1  | A deleted cron stays deleted; a linked edit never writes a cron row that the delete removed | `src/cron/cron-store.ts` `updateLinked`               | COUNTEREXAMPLE                                               | medium   |
| S2  | One unreadable cron row cannot stop the other crons in its tenant from firing               | `src/cron/cron-store.ts` `due`                        | COUNTEREXAMPLE (follows from S1)                             | medium   |
| S3  | Removing a team removes what was shared with that team                                      | `src/teams/teams.ts` `apply` (remove)                 | COUNTEREXAMPLE                                               | medium   |
| S4  | Every `ON CONFLICT` target has a matching unique index or constraint                        | all `INSERT ... ON CONFLICT` sites in `src`           | PROVED (mechanical)                                          | —        |
| S5  | Every single-row lookup (`rows[0]`, `.find` on a query result) reads through a unique key   | 39 sites in `src`                                     | PROVED except S6                                             | —        |
| S6  | A case-folded directory member lookup resolves to one row                                   | `src/directory/postgres-directory-store.ts` `getMany` | UNPROVEN                                                     | low      |
| S7  | Every key on a tenanted table includes `tenant_id`                                          | `db/schema.sql`                                       | PROVED (mechanical)                                          | —        |
| S8  | Durable-map writers never lose updates to one another, including on absent rows             | `src/persistence/durable-map.ts`                      | PROVED for tenanted maps; not for untenanted maps            | low      |
| S9  | A grantee holds at most one permission per resource                                         | `src/acl/postgres-grant-store.ts`                     | PROVED for `put`; UNPROVEN for `replaceForResourceIfCurrent` | low      |
| S10 | Enum-like text columns hold only the values the code handles                                | 27 columns, see below                                 | UNPROVEN (no CHECK)                                          | low      |

## S1 — linked cron edit resurrects a deleted cron

`updateLinked` reads the cron with `backing.get`, then lists linked copies, then writes through `backing.mutateMany`. The apply callbacks assume the row exists (`{ ...c!, ...own }`), but `mutateMany` is an upsert: if the row is gone, `apply(null)` runs and its result is inserted.

Trace: `create(cron)` → `updateLinked(cron.id, { title, enabled: true })` reads the cron → a concurrent `delete(cron.id)` commits → `mutateMany` locks nothing, calls `apply(null)`, inserts `{ title, enabled: true }` under the deleted id. The row has no id, owner, scope or schedule.

Test: `test/invariants/schema-cron-resurrect.test.ts` (first case). The interleaving is forced by running `store.delete` inside the `select` call that sits between the read and the write. Fails on main with `deleted cron came back as {"title":"renamed","enabled":true}`.

The same `value!` pattern is in `src/sandbox/render-base.ts` (clearing a failed golden snapshot), where a concurrent removal would leave an `{}` row.

## S2 — that row stops the tenant's scheduler

`due` maps every cron in the tenant through `recoverNextFireAt(c.schedule, ...)`. The resurrected row is `enabled` with no `schedule`, so `isCalendarSchedule` throws `Cannot read properties of undefined (reading 'cron')`, and `claimThenBind` fails the whole tenant. Second case in the same test: a healthy due cron is not returned; `due` throws instead. Every cron in the tenant stays stalled until the row is removed by hand.

## S3 — team grants outlive the team

`teams` cascades to `team_members` and `team_rooms`, but `acl_grants.grantee_scope_id`, `persona_access.grantee_scope_id` and team-owned resources (`scope_id = 'team:<id>'` in memory, files, skills) have no reference to `teams`. Removing a team deletes only the team rows. Recreating a team with the same id, with different members, gives those members everything shared with the old team.

Trace: add ann to `finance` → U1 grants write on a skill to `team:finance` → admin removes `finance` → admin creates `finance` with mallory → `find({ granteeScopeIds: ['team:finance'] })` still returns the write grant. Test: `test/invariants/schema-team-orphans.test.ts`.

Only an org admin can remove and recreate a team, and that admin could add mallory to the old team directly, so this is not a privilege escalation; the person who shared the skill, however, never shared it with mallory and is not told.

## S4 — ON CONFLICT targets

`specs/schema-on-conflict-scan.py` lists the unique indexes of the loaded schema and checks each `ON CONFLICT (cols)` in `src` against the index set of the inserted table. All literal targets match. The remaining sites were checked by hand: durable-map targets (`tenant_id, id` / `id`) match the primary key of all 98 `id, json` tables (catalog query); `memory_fact_vectors` is created at runtime with that key; `tenants` uses the `partnerChatAccount` expression index; target-less `DO NOTHING` sites (`users`, `team_rooms`, `session_spend_dirty`, `deployment_access`) all have a unique key, so `DO NOTHING` is effective.

## S5, S6 — single-row lookups

`specs/schema-single-row-scan.py` finds 39 `SELECT`s whose result is read with `[0]` or `.find`. Each was matched to a unique index (e.g. `sessions(tenant_id, thread_ref)`, `persona_access_one_pin`, `directory_channels` primary key). The exception is `directory_members.getMany`: its `lower(principal_id) = ANY(...)` branch can match two rows whose ids differ only in case, the primary key is case-sensitive, and the query has no `ORDER BY`, so the fallback `.find` picks an arbitrary one. Exact-id matches are preferred first, which limits this to mixed-case lookups.

## S7 — tenant in every key

Catalog query: every primary key and unique index on a table with a `tenant_id` column includes it. Tables without `tenant_id` (`tenants`, `tenant_external_orgs`, `app_hosts`, `qm_settings`, `instance_heartbeats`, `auth_broker_sessions`, `source_auth_replay`, `deployment_layer`, `fly_*`, `render_sandbox_bases`, `superserve_config_epochs`) are global by design.

## S8 — durable-map serialization

Every durable-map write enters `withBump`, whose first statement upserts the `(tenant_id, tbl)` row of `durable_map_versions` and holds that row lock until commit. Writers to one tenant's table therefore run one at a time, so `mutateMany` on an absent id cannot interleave with another insert of the same id, and the version-keyed read cache cannot pair an old version with rows it did not see (version and rows commit together; a reader that sees new rows under an old version refetches on the next version change). Maps built with `tenanted: false` (`wiring.ts` `processMap`) skip the bump, so two `mutateMany` calls on an absent id there can both see `null` and the later one overwrites the earlier.

## S9 — one permission per grantee

The unique key is `(tenant_id, owner_scope_id, path, grantee_scope_id, permission)`, so the schema allows read and write rows for one grantee. `put` deletes other permissions under a per-resource advisory lock before inserting, which holds for every writer that uses `put`. `replaceForResourceIfCurrent` inserts the replacement list as given; nothing rejects a list with two permissions for one grantee.

## S10 — enum-like columns without CHECK

`ack_emoji_picks.outcome`, `ack_emoji_picks.surface`, `acl_grants.permission`, `admin_grants.role`, `ambient_judgments.decision`, `ambient_judgments.surface`, `app_page_views.auth_mode`, `audit_log.status`, `channel_files.surface`, `channel_messages.surface`, `channel_state.kind`, `channel_state.surface`, `credential_usage.status`, `cron_fires.status`, `decision_providers.protocol`, `directory_groups.surface`, `directory_members.type`, `file_artifacts.kind`, `file_uploads.state`, `process_sessions.kind`, `process_sessions.status`, `run_activity.type`, `run_signals.kind`, `runs.status`, `runs.delivery_state`, `sessions.surface`, `sessions.type`. The stores write these from TypeScript unions, so no counterexample was found through the store APIs; the schema alone does not stop other values.
