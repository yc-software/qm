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

Back up the database before upgrading. Projects move into Bots and their web conversations become shared chats. For a zero-race cutover, stop admission of old-version work and drain all old writers **before the first migration runs**. Keeping the Projects table prevents missing-table errors during overlap, but does not fence late writes. A second sweep can migrate **new project rows** created during drain; it cannot rediscover assets written against a project whose row the first sweep already deleted. A rollback that needs the old Projects data requires the pre-upgrade backup.

After the last previous-version core and worker has stopped, run `SELECT public.qm_migrate_projects_to_bots();` as the migration owner. Verify both `SELECT count(*) FROM public.projects;` and `SELECT count(*) FROM public.sessions WHERE starts_with(scope_id, 'group:web-project-');` return zero across tenants. If old writers overlapped the migration, also check for live assets, jobs and grants still referencing retired project scopes; reconcile any such rows before dropping anything. Historical evidence and immutable computer backing handles intentionally retain their original identifiers. Once those checks pass, the follow-up migration should remove `projects`, `claim_projects`, `claim_projects_tenants` and `qm_migrate_projects_to_bots` within 24 hours of the drain. The bookmark redirect reads no project data: it opens the Bots list without an ID mapping.

The migration stops without changing application data if it finds any of these conditions. Its error identifies the tenant and the affected project or input record:

- **A project has a daily or monthly spend cap.** The cap covered all its chats together. Clear or move it on the previous version before retrying; copying it to every chat would multiply the allowance.
- **A provider still has an unadopted project computer.** Complete the [existing computer upgrade](../docs/sandbox-resources.md#upgrade-and-rollback) on the previous version first. Do not rename or delete the provider's backing resource.
- **A project has live or resumable swarm workers.** Finish their work, use **Stop all** on the previous version and let pending work settle before retrying. A pause or an elapsed work window is not a stop. The migration preserves completed swarm records.
- **An open Loop item or enabled Monitor has no compatible conversation.** Give it a channel or shared chat destination on the previous version, or finish the item or disable the Monitor before retrying. Threads shared by multiple active triggers must have the same home. Existing item and Monitor threads continue at that home; other non-web session trees move to a group named by their original root thread. Transcript IDs and contents do not change.
- **A project recalls from a remote memory registry binding.** Move or disable the binding before retrying. Moving a project into a Bot does not give a new conversation access to the remote source. Native Postgres memory moves with the project.
- **An orphaned project needs an owner, but admin eligibility depends on runtime configuration.** A directory-sync removal alone cannot tell Postgres whether a sign-in allowlist keeps an admin active. If no known active admin remains, reconcile the affected admin's status on the previous release, then retry. The migration does not guess between owners.
- **A stored access list or scope record has an invalid shape.** Repair the named field on the previous release and retry. An explicit JSON `null` is not evidence that an audience has no members.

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
