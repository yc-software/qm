# Skill registry (Phase A)

Import skills from a **git repo of `SKILL.md` files** into the governed skill store — no code change,
no image rebuild. An admin registers a _pack_, browses it, and imports skills into the scopes they
pick (org-wide by default); the skills then show on the admin Skills page and materialize onto boxes
through the normal path.

## How it works

```
git pack ──fetch(pinned ref)──▶ general normalizer ──▶ planIngest (classify) ──▶ importPack
                                                                                      │
                                                          create→review→publish (shared upsert)
                                                                                      ▼
                                                          scoped SkillStore ──▶ materialize ──▶ box
```

- **One general normalizer** (`src/skills/normalize.ts`) maps any repo's frontmatter dialect onto the
  canonical manifest via an alias table + ignore-unknowns + safe defaults. **No per-repo code** — a
  repo's specifics are declarative `config` on the pack (`skillGlobs` / `exclude` / `fieldOverrides`).
- **Eligibility**: a skill is imported unless its scope hint is personal
  (`personal` / `private` / `owner` / `me` / …); a skill with no scope hint is eligible. Excluded with a visible reason: `scope` (personal),
  `private` (owner-only flags or a `THE-AGENT-ONLY` body), `collision` (name already owned by a
  different pack / native seed), `binary-asset`, `malformed`.
- **Pinned** in Phase A: an install is frozen at the pack's `ref`. "Update" = bump the ref + re-import
  (idempotent; unchanged skills are skipped, changed ones re-published, upstream-removed ones archived
  on `remove`). The sync engine (tracked mode) is Phase B.
- **Any scope**: an import goes to every scope in `scopeIds` (Admin UI: **Add to scopes**), such as the
  org, a team, a channel or a project; with none it goes to the org. Authz: any `org_admin`.

## Admin API (`/v1/admin/skill-packs*`, org_admin, audited)

```
POST   /v1/admin/skill-packs              register { url, ref, config?, authCredentialSlug?, trustTier? }
GET    /v1/admin/skill-packs              list packs + last-import status
GET    /v1/admin/skill-packs/:id/catalog  browse (planIngest: candidates + eligibility + counts)
POST   /v1/admin/skill-packs/:id/import   { selected: "all" | string[], scopeIds?: string[] }
PATCH  /v1/admin/skill-packs/:id          edit ref / subset / trustTier / config
DELETE /v1/admin/skill-packs/:id          remove pack + archive its imported skills
```

Or use the **Admin UI → Skill packs** tab (register form, browse with select-all/pick, import, remove).

## Registering a private pack

First vend a read-only deploy token as an org service credential, then register the pack at a pinned
commit.

1. **Vend the deploy token** (Settings → Governance → Shared service credentials, or
   `PUT /v1/admin/scopes/org:<org>/service-credentials`): create a credential with a slug like
   `skills-repo-token` whose secret is a GitHub token with read access to the repository.

2. **Register the pack** (Settings → Skill packs → Register, or `POST /v1/admin/skill-packs`):

   ```json
   {
     "url": "https://github.com/example/acme-skills",
     "ref": "<pinned commit SHA>",
     "authCredentialSlug": "skills-repo-token",
     "trustTier": "third-party"
   }
   ```

   Personal-scope/private skills and any name colliding with a native skill are excluded
   automatically and shown with their reason in the catalog.

3. **Browse + import**: open the pack, review the candidate list (≈ the company/both skills, minus
   the `publish` collision), and **Import all**. The imported skills appear on the **Skills** page as
   `published`, `createdBy: pack:<id>`, with `pack.commit` provenance.

4. **Updating**: bump the pack `ref` (PATCH) and re-import. Removing the pack archives its skills.

The skills are governed store records, visible and auditable on the admin Skills page, rather than
ungoverned files on each box.

## Packs from an MCP server

A pack can also come from a registered MCP server that implements the MCP skills extension
(`skills/list`, with each `SKILL.md` served through `resources/read`). Register it with
`"kind": "mcp"` and the server's exact URL; everything after fetching (catalog, import,
screening, sync, removal) is the same as for a git pack.

```json
{ "kind": "mcp", "url": "https://skills.example.com/mcp", "trustTier": "internal" }
```

- The pack's version is a hash of the listing's skill URIs and digests, so tracked sync
  re-imports when any listed skill changes. Each `SKILL.md` is checked against its listed
  digest and size, and a mismatch fails the import, as does a skill listed without a `SKILL.md`
  digest (`"resources": "dynamic"`), whose content cannot be verified.
- The server must be enabled and use shared credentials: `credentialScope: "shared"` with auth
  `none`, `bearer` or `client-credentials`. A `per-user` server or an `oauth-user` one signs in as each
  person, so it cannot supply an org-wide pack. Exactly one enabled server may have the pack's URL. QM calls it as itself, without attesting a
  person, so a server that answers per person should answer that call with what everyone
  in the org may see.
- An MCP server becomes a skill source only when an admin registers a pack for it. The
  pack reads every listed skill when it is fetched, which the extension otherwise asks
  hosts not to do. Sync works as for git packs.

## Packs from an upload

A pack with no remote QM can fetch, such as a local checkout or a set of skill folders on a
laptop, is uploaded to Files as one uncompressed tar of its folders and registered with
`"kind": "upload"` and that file's id as `url`; the registering admin must be able to read the
file, and the pack's default import scope is that admin's personal scope rather than the org.
Catalog, import, screening and removal are the same as for a git pack. The pack's version is
the file's content hash, it has no `ref` and nothing to sync, and only regular files are read:
links, unsafe paths and macOS `._` metadata entries are skipped. The onboarding slurp skill
uses this for skill packs it finds on a Mac.

```json
{ "kind": "upload", "url": "<Files id of the tar>" }
```

## Loading published skills

The skill index lists each visible skill. The agent's `skills` tool resolves the currently
visible, screened published skill and returns its SKILL.md, or a relative manifest file
named by `path`, without creating or waking a sandbox. Unavailable skills and invalid
paths return no file.

When a skill ships supporting files or pack bundles, the same call writes them to
`.agent-skills/<conversation>/<name>/` on the computer (packs under
`.agent-skills/<conversation>/.packs/<id>/`) and reports that absolute path; the body's own
`skills/<name>/` references are rewritten to it. The copy stays across turns and each read
overwrites it with the published version. When a turn first prepares the computer, it
removes every copy of a skill that turn's speaker cannot see, so archived, revoked, blocked,
or another person's skills do not linger on a shared computer. Publish changes through the
skill API to update the source.

An agent saves or edits a skill from a conversation with the `skills` tool's `save` and `edit`
actions, which call `POST /v1/skills` and `PUT /v1/skills/:id`. They are offered only when the turn
has control tools and a self API, so read-only and strict-posture turns do not get them. A skill
saved from a conversation or the Skills page keeps only its instructions, so put its scripts
in this scope's Files and have the instructions point to them there.
