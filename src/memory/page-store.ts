import { randomUUID } from "node:crypto";
import type { ModelUtilities } from "../agent/agent.ts";
import type { PoolClient } from "pg";
import { createPgPool } from "../persistence/pg-pool.ts";
import type { Tenant } from "../tenants/context.ts";
import type { ScopeId } from "../types.ts";
import {
  checkedDraft,
  isPageSlug,
  PageInvalid,
  PageChanged,
  pageLinks,
  pageSlug,
  type MemoryPage,
  type PageHeading,
  type PageDraft,
  type PageOp,
  type PageRevision,
  type PageSource,
  type PageType,
} from "./pages.ts";

export interface PageWriter {
  actorId: string | null;
  source: PageSource;
  sessionId?: string;
}

export interface PageNotebook {
  store: PageStore;
  scope: ScopeId;
  writable: boolean;
  recheck(): Promise<{ writable: boolean } | undefined>;
  actorId: string;
  sessionId?: string;
  seen: Map<string, number>;
  agent: Pick<ModelUtilities, "structured">;
}

interface PageChange extends PageRevision {
  slug: string;
  sessionId: string | null;
}

export interface StandingEdit {
  id: string;
  text: string;
  authorId: string;
  createdAt: number;
}

export interface PageStores {
  forTenant(tenant: Tenant): PageStore;
}

export interface PageStore {
  headings(scope: ScopeId): Promise<(PageHeading & { type: PageType })[]>;
  backlinks(scope: ScopeId, slug: string): Promise<PageHeading[]>;
  list(scope: ScopeId, slugs?: string[]): Promise<MemoryPage[]>;
  get(scope: ScopeId, slug: string, version?: number): Promise<MemoryPage | undefined>;
  revisions(scope: ScopeId, slug: string): Promise<PageRevision[]>;
  changedSince(scope: ScopeId, since: number): Promise<PageChange[]>;
  create(scope: ScopeId, draft: Partial<PageDraft>, by: PageWriter): Promise<MemoryPage>;
  write(
    scope: ScopeId,
    slug: string,
    draft: Partial<PageDraft>,
    by: PageWriter & { ifVersion?: number },
  ): Promise<MemoryPage>;
  merge(into: MemoryPage, from: readonly MemoryPage[], draft: PageDraft, by: PageWriter): Promise<void>;
  remove(scope: ScopeId, slug: string, by: PageWriter & { ifVersion?: number }): Promise<number>;
  commitEdit(
    scope: ScopeId,
    input: {
      text: string;
      authorId: string;
      pages: MemoryPage[];
      edits: StandingEdit[];
      forget: boolean;
      changes: ({ op: "delete"; slug: string } | { op: "create" | "edit"; slug: string; draft: PageDraft })[];
    },
  ): Promise<{ edit: StandingEdit; changes: { slug: string; name: string; op: PageOp; version: number }[] }>;
  edits(scope: ScopeId): Promise<StandingEdit[]>;
  removeEdit(scope: ScopeId, id: string, by: string): Promise<boolean>;
}

type Row = Record<string, unknown>;
type Db = Pick<PoolClient, "query">;

const PAGE_COLUMNS = `slug, name, description, type, body, version, created_at, updated_at, updated_by`;

function pageFromRow(scope: ScopeId, row: Row): MemoryPage {
  const body = String(row.body);
  return {
    scope,
    slug: String(row.slug),
    name: String(row.name),
    description: String(row.description),
    type: String(row.type) as PageType,
    body,
    version: Number(row.version),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    updatedBy: (row.updated_by as string | null) ?? null,
    links: pageLinks(body),
  };
}

const editFromRow = (row: Row): StandingEdit => ({
  id: String(row.id),
  text: String(row.text),
  authorId: String(row.author_id),
  createdAt: Number(row.created_at),
});

interface Target {
  db: Db;
  tenant: string;
  scope: ScopeId;
  slug: string;
}

async function record(
  { db, tenant, scope, slug }: Target,
  page: PageDraft,
  version: number,
  op: PageOp,
  at: number,
  by: PageWriter,
): Promise<void> {
  await db.query(
    `INSERT INTO memory_page_revisions(tenant_id, scope_id, slug, version, op, source, name, description, type, body, at, by, session_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      tenant,
      scope,
      slug,
      version,
      op,
      by.source,
      page.name,
      page.description,
      page.type,
      page.body,
      at,
      by.actorId,
      by.sessionId ?? null,
    ],
  );
}

async function put(target: Target, draft: PageDraft, version: number, op: PageOp, by: PageWriter) {
  const at = Date.now();
  const { rows } = await target.db.query(
    `INSERT INTO memory_pages(tenant_id, scope_id, slug, name, description, type, body, version, created_at, updated_at, updated_by, deleted_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, $10, NULL)
     ON CONFLICT (tenant_id, scope_id, slug) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description,
       type = EXCLUDED.type, body = EXCLUDED.body, version = EXCLUDED.version, updated_at = EXCLUDED.updated_at,
       updated_by = EXCLUDED.updated_by, deleted_at = NULL,
       created_at = CASE WHEN memory_pages.deleted_at IS NULL THEN memory_pages.created_at ELSE EXCLUDED.created_at END
     RETURNING ${PAGE_COLUMNS}`,
    [
      target.tenant,
      target.scope,
      target.slug,
      draft.name,
      draft.description,
      draft.type,
      draft.body,
      version,
      at,
      by.actorId,
    ],
  );
  await record(target, draft, version, op, at, by);
  return pageFromRow(target.scope, rows[0] as Row);
}

function tenantPages(pg: ReturnType<typeof createPgPool>, token: Tenant): PageStore {
  const tdb = pg.forTenant(token);
  const tenant = token.id;
  const locked = <T>(scope: ScopeId, fn: (db: Db) => Promise<T>): Promise<T> =>
    tdb.transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('memory_pages'), hashtext($1 || $2))", [tenant, scope]);
      return fn(client);
    });
  const versions = async (db: Db, scope: ScopeId) => {
    const { rows } = await db.query(
      `SELECT slug, version, deleted_at FROM memory_pages WHERE tenant_id = $1 AND scope_id = $2`,
      [tenant, scope],
    );
    return new Map(
      (rows as Row[]).map((row) => [String(row.slug), { version: Number(row.version), live: row.deleted_at === null }]),
    );
  };
  const current = async (db: Db, scope: ScopeId, slug: string, ifVersion: number | undefined) => {
    const { rows } = await db.query(
      `SELECT ${PAGE_COLUMNS} FROM memory_pages WHERE tenant_id = $1 AND scope_id = $2 AND slug = $3 AND deleted_at IS NULL`,
      [tenant, scope, slug],
    );
    const page = rows[0] ? pageFromRow(scope, rows[0] as Row) : undefined;
    if (!page) throw new PageChanged(`There is no page ${slug}.`);
    if (ifVersion !== undefined && page.version !== ifVersion)
      throw new PageChanged(`Page ${slug} changed since version ${ifVersion}; it is now version ${page.version}.`);
    return page;
  };

  const remove = async (db: Db, page: MemoryPage, by: PageWriter) => {
    const { scope, slug } = page;
    const at = Date.now();
    const version = page.version + 1;
    await db.query(
      `UPDATE memory_pages SET description = '', body = '', version = $4, updated_at = $5, updated_by = $6, deleted_at = $5
        WHERE tenant_id = $1 AND scope_id = $2 AND slug = $3`,
      [tenant, scope, slug, version, at, by.actorId],
    );
    await record({ db, tenant, scope, slug }, { ...page, description: "", body: "" }, version, "delete", at, by);
    return version;
  };
  const addEdit = async (db: Db, scope: ScopeId, text: string, authorId: string) => {
    const { rows } = await db.query(
      `INSERT INTO memory_edits(tenant_id, scope_id, id, text, author_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, text, author_id, created_at`,
      [tenant, scope, randomUUID(), text, authorId, Date.now()],
    );
    return editFromRow(rows[0]);
  };
  const editSql = `SELECT id, text, author_id, created_at FROM memory_edits
            WHERE tenant_id = $1 AND scope_id = $2 AND removed_at IS NULL ORDER BY created_at, id`;
  return {
    async backlinks(scope, slug) {
      const rows = await tdb.q(
        `SELECT ${PAGE_COLUMNS} FROM memory_pages WHERE tenant_id = $1 AND scope_id = $2 AND deleted_at IS NULL AND strpos(body, $3) > 0 AND strpos(body, '[[') > 0 ORDER BY slug`,
        [tenant, scope, slug],
      );
      return rows.map((row) => pageFromRow(scope, row)).filter((page) => page.links.includes(slug));
    },
    async headings(scope) {
      return (
        await tdb.q(
          `SELECT slug, name, description, type, updated_at, version FROM memory_pages WHERE tenant_id = $1 AND scope_id = $2 AND deleted_at IS NULL`,
          [tenant, scope],
        )
      ).map((row) => ({
        slug: String(row.slug),
        name: String(row.name),
        description: String(row.description),
        type: String(row.type) as PageType,
        updatedAt: Number(row.updated_at),
        version: Number(row.version),
      }));
    },
    async list(scope, slugs) {
      return (
        await tdb.q(
          `SELECT ${PAGE_COLUMNS} FROM memory_pages WHERE tenant_id = $1 AND scope_id = $2 AND deleted_at IS NULL AND ($3::text[] IS NULL OR slug = ANY($3)) ORDER BY slug`,
          [tenant, scope, slugs ?? null],
        )
      ).map((row) => pageFromRow(scope, row));
    },
    async get(scope, slug, version) {
      const [row] =
        version === undefined
          ? await tdb.q(
              `SELECT ${PAGE_COLUMNS} FROM memory_pages
                WHERE tenant_id = $1 AND scope_id = $2 AND slug = $3 AND deleted_at IS NULL`,
              [tenant, scope, slug],
            )
          : await tdb.q(
              `SELECT r.slug, r.name, r.description, r.type, r.body, r.version, p.created_at, r.at AS updated_at,
                      r.by AS updated_by
                 FROM memory_page_revisions r JOIN memory_pages p USING (tenant_id, scope_id, slug)
                WHERE r.tenant_id = $1 AND r.scope_id = $2 AND r.slug = $3 AND r.version = $4
                  AND r.op <> 'delete' AND r.body <> ''`,
              [tenant, scope, slug, version],
            );
      return row ? pageFromRow(scope, row) : undefined;
    },
    async revisions(scope, slug) {
      return (
        await tdb.q(
          `SELECT version, at, by, op, source, op <> 'delete' AND body = '' AS forgotten FROM memory_page_revisions
            WHERE tenant_id = $1 AND scope_id = $2 AND slug = $3 ORDER BY version DESC`,
          [tenant, scope, slug],
        )
      ).map((row) => ({
        version: Number(row.version),
        at: Number(row.at),
        by: (row.by as string | null) ?? null,
        op: row.op as PageOp,
        source: row.source as PageSource,
        ...(row.forgotten ? { forgotten: true as const } : {}),
      }));
    },
    async changedSince(scope, since) {
      return (
        await tdb.q(
          `SELECT slug, version, at, by, op, source, session_id FROM memory_page_revisions
            WHERE tenant_id = $1 AND scope_id = $2 AND at >= $3 ORDER BY at, slug, version`,
          [tenant, scope, since],
        )
      ).map((row) => ({
        slug: String(row.slug),
        version: Number(row.version),
        at: Number(row.at),
        by: (row.by as string | null) ?? null,
        op: row.op as PageOp,
        source: row.source as PageSource,
        sessionId: (row.session_id as string | null) ?? null,
      }));
    },
    create(scope, input, by) {
      const draft = checkedDraft(input);
      return locked(scope, async (db) => {
        const known = await versions(db, scope);
        const base = pageSlug(draft.name);
        let slug = base;
        for (let n = 2; known.get(slug)?.live; n++) slug = `${base}-${n}`;
        return put({ db, tenant, scope, slug }, draft, (known.get(slug)?.version ?? 0) + 1, "create", by);
      });
    },
    write(scope, slug, input, by) {
      const draft = checkedDraft(input);
      if (!isPageSlug(slug)) throw new PageInvalid("Invalid page slug: use lowercase letters, digits and dashes.");
      return locked(scope, async (db) => {
        const page = await current(db, scope, slug, by.ifVersion);
        return put({ db, tenant, scope, slug }, draft, page.version + 1, "edit", by);
      });
    },
    merge({ scope, slug, version }, from, input, by) {
      const draft = checkedDraft(input);
      return locked(scope, async (db) => {
        await current(db, scope, slug, version);
        for (const source of from) {
          if (source.scope !== scope || source.slug === slug) throw new PageInvalid("Invalid merge source.");
          await remove(db, await current(db, scope, source.slug, source.version), by);
        }
        await put({ db, tenant, scope, slug }, draft, version + 1, "edit", by);
      });
    },
    remove(scope, slug, by) {
      return locked(scope, async (db) => remove(db, await current(db, scope, slug, by.ifVersion), by));
    },
    commitEdit(scope, input) {
      return locked(scope, async (db) => {
        const known = await versions(db, scope);
        const edits = (await db.query(editSql, [tenant, scope])).rows;
        const live = new Map(input.pages.map((page) => [page.slug, page]));
        if (
          edits.length !== input.edits.length ||
          edits.some((row, i) => row.id !== input.edits[i]?.id) ||
          [...known.values()].filter((p) => p.live).length !== live.size ||
          input.pages.some(
            (p) => p.scope !== scope || !known.get(p.slug)?.live || known.get(p.slug)?.version !== p.version,
          )
        )
          throw new PageChanged("The notebook changed during the edit. Retry with the latest pages.");
        const by: PageWriter = { actorId: input.authorId, source: "edit" };
        const changes = [];
        const targets = new Set<string>();
        for (const change of input.changes) {
          const { slug, op } = change;
          const page = live.get(slug);
          if (targets.has(slug) || (op === "create" ? page || input.forget : !page))
            throw new PageInvalid("Invalid or repeated edit target.");
          targets.add(slug);
          if (op === "delete") {
            const version = await remove(db, page!, by);
            changes.push({ slug, name: page!.name, op, version });
          } else {
            if (
              input.forget &&
              page &&
              page.name === change.draft.name &&
              page.description === change.draft.description &&
              page.body === change.draft.body
            )
              throw new PageInvalid("The forget edit left a target unchanged.");
            const version = (known.get(slug)?.version ?? 0) + 1;
            const saved = await put({ db, tenant, scope, slug }, change.draft, version, op, by);
            changes.push({ slug, name: saved.name, op, version });
          }
        }
        if (input.forget && targets.size) {
          await db.query(
            `UPDATE memory_page_revisions r SET name = r.slug, description = '', body = ''
             FROM memory_pages p
            WHERE r.tenant_id = $1 AND r.scope_id = $2 AND r.slug = ANY($3)
              AND p.tenant_id = r.tenant_id AND p.scope_id = r.scope_id AND p.slug = r.slug
              AND (p.deleted_at IS NOT NULL OR r.version < p.version) AND (r.body <> '' OR r.name <> r.slug)`,
            [tenant, scope, [...targets]],
          );
          await db.query(
            `UPDATE memory_pages SET name = slug WHERE tenant_id = $1 AND scope_id = $2 AND slug = ANY($3) AND deleted_at IS NOT NULL`,
            [tenant, scope, [...targets]],
          );
        }
        return { edit: await addEdit(db, scope, input.text, input.authorId), changes };
      });
    },
    async edits(scope) {
      return (await tdb.q(editSql, [tenant, scope])).map(editFromRow);
    },
    removeEdit(scope, id, by) {
      return locked(scope, async (db) => {
        const { rows } = await db.query(
          `UPDATE memory_edits SET removed_at = $4, removed_by = $5
          WHERE tenant_id = $1 AND scope_id = $2 AND id = $3 AND removed_at IS NULL RETURNING id`,
          [tenant, scope, id, Date.now(), by],
        );
        return rows.length > 0;
      });
    },
  };
}

export function createPostgresPageStore(connectionString: string): PageStores {
  const pg = createPgPool(connectionString);
  return { forTenant: (tenant) => tenantPages(pg, tenant) };
}
