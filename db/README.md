# Database

- `db/schema.sql` is the current schema. Read it to see the database as it is now. It is
  generated; never edit it by hand.
- `db/migrations/*.sql` are changes made since, applied in name order.
- `db/vector.sql` adds the optional pgvector tables. The migration command applies it when the
  server offers pgvector; a core whose login may migrate applies it on first use of semantic memory.

A new database loads `schema.sql`, which records the migrations it already contains, so they
are skipped. An existing database applies the migrations it has not recorded yet. Both happen
at startup.

`schema-replaces.txt` lists the migrations that built the schema before this layout. A
database that recorded all of them adopts `schema.sql` without running it. One that recorded
only some must first be upgraded with the last release that shipped them.

## Upgrading from Projects

Use a brief maintenance window. Stop admission, drain and stop the old cores and workers, then take a database backup **before applying migration 0037**. It moves Projects into Bots in place and turns project web conversations into shared chats. The migration locks `public.projects` against concurrent writers before reading it, then installs a statement trigger that rejects inserts, updates, deletes and truncation. If an old server writes to that table after cutover it gets an error; restart it on the upgraded version. The trigger does not protect other tables from independent writes by old workers. Do not run two versions against live project assets.

Migration 0037 retains the empty Projects table and records the tenant, project ID, Bot ID, action and migration time in `public.project_bot_map` for every project. Every project that migrates creates its own Bot (`create`); projects never share or reuse a destination Bot. A skipped empty project has action `skip` and a null Bot ID. Use the mapping to look up what moved. It contains IDs, not a snapshot: rolling back the binary does not restore deleted Projects, policy history or previous grants. Restore the pre-upgrade database backup to roll back the data.

Web chats keep their transcripts. Active explicit Project members keep access; other active internal speakers keep it only if they still belong to the linked channel or the chat. A former member's messages stay in the transcript without restoring their access.

An environment created by a Project keeps its backing ID and its other attachments. The migrated Bot inherits the Project's effective environment (its explicit attachment, or its own environment if none was attached). If the Project system actor owned an environment, the Bot system actor becomes its owner.

After the drain, verify both `SELECT count(*) FROM public.projects;` and `SELECT count(*) FROM public.sessions WHERE starts_with(scope_id, 'group:web-project-');` return zero across tenants. If old workers overlapped the migration, find and reconcile live assets, jobs and grants still using retired scopes. Historical execution evidence and immutable computer backing handles intentionally retain their original identifiers. Do not remove the Projects table, its write fence, either claim function or the map until **after a published QM release ships 0037** and these checks pass. Old Project URLs are retired. Use Bots to find the migrated work, or open a saved chat URL. The current iOS client no longer needs the Projects API.

Project credentials and memory follow the Bot. Each linked channel receives read access, including public and Slack Connect channels. Its members can use that access outside the channel too. Review those audiences before cutover. Existing Bots keep their own settings and assets; for each migrated Project, existing Bot access grants to the retired Project scope are copied as read-only grants without pins to its owner and active Project members (not linked channels) before the retired scope grant is removed. Existing chats keep their stored Bot, or a Bot they inherited from the Project pin. Other chats use the Project's new Bot. A chat’s Bot selection does not grant access to that Bot. A channel pin is not changed. Human-owned scheduled tasks keep their human owner (falling back to their creator only when owner is unset); a task bound to a Loop keeps that Loop’s owner, and a system-owned task keeps its system authority. Stranded automations do not block cutover: revoked-owner human triggers fail closed (deleted on `ownerLeft` without running when they next fire), and system-owned triggers targeting destinations outside the Bot's home room skip delivery cleanly at fire time. A missing delivery destination stays missing: neither the normal reply nor an error notice is sent to a new recipient.

The migration stops without changing application data if it finds any of these conditions. Its error identifies the tenant and the affected project or input record:

- **A Project owner has both a live web invitation and a guest or bot directory identity.** Reconcile the identity or transfer ownership on the previous version, then retry.
- **A project has a daily or monthly spend cap.** The cap covered all its chats together. Clear or move it on the previous version before retrying; copying it to every chat would multiply the allowance.
- **A provider still has an unadopted project computer.** The `0036-upgrade-project-computers` migration adopts these first, so this only fires if one appears between the two migrations. Retry; do not rename or delete the provider's backing resource.
- **A project has live or resumable swarm workers.** Finish their work, use **Stop all** on the previous version and let pending work settle before retrying. A pause or an elapsed work window is not a stop. The migration preserves completed swarm records.
- **An open Loop item or unexpired enabled Monitor has no compatible conversation.** Give it a channel or shared chat destination on the previous version, or finish the item or disable the Monitor before retrying. Threads shared by multiple active triggers must have the same home. Existing item and Monitor threads continue at that home; other non-web session trees move to a group named by their original root thread. Transcript IDs and contents do not change.
- **A project recalls from a remote memory registry binding.** Move or disable the binding before retrying. Moving a project into a Bot does not give a new conversation access to the remote source. Native Postgres memory moves with the project.
- **An orphaned project needs an owner, but admin eligibility depends on runtime configuration.** A directory-sync removal alone cannot tell Postgres whether a sign-in allowlist keeps an admin active. If no known active admin remains, reconcile the affected admin's status on the previous release, then retry. The migration does not guess between owners.
- **A stored access list or scope record has an invalid shape.** Repair the named field on the previous release and retry. An explicit JSON `null` is not evidence that an audience has no members.
- **Moving an asset would overwrite another row.** Reconcile entries at the reported destination, or duplicate active skill names or duplicate memory bindings within the Project, on the previous version. A pinned Bot keeps its own assets; the migration never chooses between two rows for the new Bot.

Migration `0036-upgrade-project-computers` runs just before 0037 (it shares the number 0036 so it sorts before 0037 under both byte and locale ordering). For each project scope that still has a scope-keyed provider body or routing row without a computer record for that backend (the one-shot [existing computer upgrade](../docs/sandbox-resources.md#upgrade-and-rollback) only scanned some providers and recorded one backend per scope), it adds a legacy `unverified` computer record with the ID that upgrade would have used, owned by the project scope, and makes it the scope's default only when the scope has none and the choice is unambiguous (a routed backend, or a single body). 0037 then moves these records to the new Bot like any other. Provider bodies are not changed. After 0037 has run there are no projects, so it does nothing on databases that applied 0037 first.

Migration `0036-upgrade-project-routes` runs between those two. An older upgrade could store a scope's computer under the ID derived from its routed backend while recording a different backend (for example a Sprites route whose computer is a Modal body), so `0036-upgrade-project-computers` finds that ID taken and skips the route. Because a routing row can be the only record of a live Sprites computer, the route is adopted under its own ID, `legacy-<sha256(backend:scope:route)>`, as a non-default `unverified` computer, only when the standard ID is held by a record for the same scope. Any other unadopted body or route still stops 0037.

## Clearing untracked environment deltas (0040)

Migration 0040 clears pre-upgrade replayable `items.body.environment` deltas that lack `environmentLabels` (including credential, roster, ask-resolution, and `Joined:`/`Left:` notes), resets their `prompt_snapshots` rows so the next turn re-emits and screens current labels cleanly, and backfills `environmentLabels` and `lastUserAt` onto the latest pre-upgrade `ContextCompaction` row per session. It scopes its `items` update exception to its own transaction via `SET LOCAL qm.migration_0040 = 'on'` rather than toggling table triggers, so concurrent `INSERT`s are not blocked.

Because the migration ledger records 0040 once, drain and stop previous-release writers before applying it so old instances do not write new untracked deltas or unbackfilled compactions after it finishes. If you roll back to a previous release and old writers create additional old-format rows, apply the idempotent SQL in `db/migrations/0040-clear-untracked-environment-deltas.sql` manually inside a transaction before returning to the new release.

## Tenant-scoped upload keys (0044)

Migration 0044 updates `file_artifacts_complete_upload` to match tenant-scoped `files/uploads/<tenant-hex32>/<id>` keys and marks pre-existing unfinished `file_uploads` sessions (`pending`, `completing`, `aborting`) as `failed` once so active quota is released and clients restart on the new key layout. Already-published `file_artifacts` at flat `files/uploads/<id>` keys stay readable and deletable without moving objects, and `sweep()` aborts stranded >24h legacy multipart uploads.

Drain previous-release writers before applying 0044 if you need zero disruption for in-flight uploads; if you roll back to a previous release, recreate the flat `file_artifacts_complete_upload` trigger predicate before returning to old binaries.

## Adding a change

1. Add `db/migrations/NNNN-what-it-does.sql`, numbered after the last file.
2. Run `npm run db:schema` with `DATABASE_URL` pointing at a Postgres 16 server you can
   create databases on. It loads `schema.sql` into a scratch database, applies the new
   migrations and rewrites `schema.sql`. If your `pg_dump` is not version 16, set `PG_DUMP`
   to one that is, for example `PG_DUMP="docker exec -i <container> pg_dump"`.
3. Commit both files. CI regenerates `schema.sql` and fails if it differs.

Never edit a migration once it has merged; add another. A file that is exactly one
`CREATE INDEX CONCURRENTLY IF NOT EXISTS` runs outside a transaction, and a failed build is
dropped and rebuilt on the next start. Set `lock_timeout` with `SET LOCAL` when altering a
busy table.
