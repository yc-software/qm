import type { PoolClient } from "pg";
import { createPgPool, withPgTransaction } from "../persistence/pg-pool.ts";
import type { ScopeId } from "../types.ts";
import {
  checkedDraft,
  isPageSlug,
  legacyFactDraft,
  PageInvalid,
  PageChanged,
  PageForgotten,
  pageLinks,
  pageSlug,
  type ForgottenPage,
  type MemoryPage,
  type PageDraft,
  type PageOp,
  type PageRevision,
  type PageSource,
  type PageType,
} from "./pages.ts";

export interface PageWriter {
  actorId: string;
  source: PageSource;
  sessionId?: string;
}

export interface PageNotebook {
  store: PageStore;
  scope: ScopeId;
  writable: boolean;
  actorId: string;
  sessionId?: string;
  seen: Map<string, number>;
  onSeen?: (scope: ScopeId, slug: string, version: number) => void;
}

export interface PageChange extends PageRevision {
  slug: string;
  sessionId: string | null;
}

export interface PageStore {
  list(scope: ScopeId): Promise<MemoryPage[]>;
  get(scope: ScopeId, slug: string, version?: number): Promise<MemoryPage | undefined>;
  revisions(scope: ScopeId, slug: string): Promise<PageRevision[]>;
  changedSince(scope: ScopeId, since: number): Promise<PageChange[]>;
  forgotten(scope: ScopeId): Promise<ForgottenPage[]>;
  create(scope: ScopeId, draft: Partial<PageDraft>, by: PageWriter): Promise<MemoryPage>;
  write(
    scope: ScopeId,
    slug: string,
    draft: Partial<PageDraft>,
    by: PageWriter & { ifVersion: number | null },
  ): Promise<MemoryPage>;
  forget(scope: ScopeId, slug: string, by: PageWriter & { ifVersion?: number }): Promise<ForgottenPage>;
}

type Row = Record<string, unknown>;
type Db = Pick<PoolClient, "query">;

const PAGE_COLUMNS = `slug, name, description, type, body, version, legacy_fact_id, created_at, updated_at, updated_by, forgotten_at`;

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
    updatedAt: Number(row.updated_at ?? row.at),
    updatedBy:
      row.updated_by === undefined ? ((row.by as string | null) ?? null) : ((row.updated_by as string | null) ?? null),
    links: pageLinks(body),
    ...(row.legacy_fact_id !== null && row.legacy_fact_id !== undefined
      ? { legacyFactId: String(row.legacy_fact_id) }
      : {}),
  };
}

const forgottenFromRow = (row: Row): ForgottenPage => ({
  slug: String(row.slug),
  name: String(row.name),
  version: Number(row.version),
  at: Number(row.forgotten_at),
  source: row.source as PageSource,
});

interface Notebook {
  live: Map<string, MemoryPage>;
  forgotten: Map<string, ForgottenPage>;
}

async function readNotebook(db: Db, scope: ScopeId): Promise<Notebook> {
  const [pages, legacy] = await Promise.all([
    db.query(
      `SELECT slug, version, p.name, p.description, p.type, p.body, p.legacy_fact_id, p.created_at, p.updated_at,
              p.updated_by, p.forgotten_at, r.source FROM memory_pages p
         LEFT JOIN memory_page_revisions r USING (tenant_id, scope_id, slug, version)
        WHERE p.scope_id = $1 ORDER BY slug`,
      [scope],
    ),
    db.query(
      `SELECT f.id, f.text, f.author, f.created_at, f.updated_at FROM memory_facts f
        WHERE f.scope_id = $1 AND f.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM memory_pages p WHERE p.scope_id = f.scope_id AND p.legacy_fact_id = f.id)
        ORDER BY f.id`,
      [scope],
    ),
  ]);
  const live = new Map<string, MemoryPage>();
  const forgotten = new Map<string, ForgottenPage>();
  for (const row of pages.rows as Row[]) {
    if (row.forgotten_at === null) live.set(String(row.slug), pageFromRow(scope, row));
    else forgotten.set(String(row.slug), forgottenFromRow(row));
  }
  for (const row of legacy.rows as Row[]) {
    const draft = legacyFactDraft(String(row.text));
    const base = pageSlug(draft.name);
    const slug = live.has(base) || forgotten.has(base) ? `${base}-${String(row.id)}` : base;
    live.set(slug, {
      scope,
      slug,
      ...draft,
      version: 0,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      updatedBy: (row.author as string | null) ?? null,
      links: pageLinks(draft.body),
      legacyFactId: String(row.id),
    });
  }
  return { live, forgotten };
}

function freeSlug(notebook: Notebook, name: string): string {
  const base = pageSlug(name);
  const taken = (slug: string) => notebook.live.has(slug) || notebook.forgotten.has(slug);
  if (!taken(base)) return base;
  for (let n = 2; ; n++) if (!taken(`${base}-${n}`)) return `${base}-${n}`;
}

async function record(
  db: Db,
  scope: ScopeId,
  slug: string,
  page: PageDraft,
  version: number,
  op: PageOp,
  at: number,
  by: PageWriter,
): Promise<void> {
  await db.query(
    `INSERT INTO memory_page_revisions(scope_id, slug, version, op, source, name, description, type, body, at, by, session_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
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

async function put(
  db: Db,
  scope: ScopeId,
  slug: string,
  draft: PageDraft,
  version: number,
  by: PageWriter,
  prior: { createdAt: number; legacyFactId?: string } | undefined,
): Promise<MemoryPage> {
  const at = Date.now();
  const { rows } = await db.query(
    `INSERT INTO memory_pages(scope_id, slug, name, description, type, body, version, legacy_fact_id, created_at, updated_at, updated_by, forgotten_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NULL)
     ON CONFLICT (tenant_id, scope_id, slug) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description,
       type = EXCLUDED.type, body = EXCLUDED.body, version = EXCLUDED.version, updated_at = EXCLUDED.updated_at,
       updated_by = EXCLUDED.updated_by, forgotten_at = NULL,
       created_at = CASE WHEN memory_pages.forgotten_at IS NULL THEN memory_pages.created_at ELSE EXCLUDED.created_at END
     RETURNING ${PAGE_COLUMNS}`,
    [
      scope,
      slug,
      draft.name,
      draft.description,
      draft.type,
      draft.body,
      version,
      prior?.legacyFactId ?? null,
      prior?.createdAt ?? at,
      at,
      by.actorId,
    ],
  );
  await record(db, scope, slug, draft, version, version === 1 || !prior ? "create" : "edit", at, by);
  return pageFromRow(scope, rows[0] as Row);
}

export function createPostgresPageStore(connectionString: string): PageStore {
  const { q, pool } = createPgPool(connectionString);
  const locked = async <T>(scope: ScopeId, fn: (db: Db) => Promise<T>): Promise<T> =>
    withPgTransaction(await pool(), async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('memory_pages'), hashtext($1))", [scope]);
      return fn(client);
    });
  const query: Db = {
    query: (async (text: string, params?: unknown[]) => ({ rows: await q(text, params) })) as Db["query"],
  };

  return {
    async list(scope) {
      return [...(await readNotebook(query, scope)).live.values()];
    },
    async get(scope, slug, version) {
      if (version === undefined) return (await readNotebook(query, scope)).live.get(slug);
      const [row] = await q(
        `SELECT r.slug, r.name, r.description, r.type, r.body, r.version, p.legacy_fact_id, p.created_at, r.at, r.by
           FROM memory_page_revisions r JOIN memory_pages p USING (tenant_id, scope_id, slug)
          WHERE r.scope_id = $1 AND r.slug = $2 AND r.version = $3 AND r.op <> 'forget' AND r.body <> ''`,
        [scope, slug, version],
      );
      return row ? pageFromRow(scope, row) : undefined;
    },
    async revisions(scope, slug) {
      return (
        await q(
          `SELECT version, at, by, op, source FROM memory_page_revisions WHERE scope_id = $1 AND slug = $2 ORDER BY version DESC`,
          [scope, slug],
        )
      ).map((row) => ({
        version: Number(row.version),
        at: Number(row.at),
        by: (row.by as string | null) ?? null,
        op: row.op as PageOp,
        source: row.source as PageSource,
      }));
    },
    async changedSince(scope, since) {
      return (
        await q(
          `SELECT slug, version, at, by, op, source, session_id FROM memory_page_revisions
            WHERE scope_id = $1 AND at >= $2 ORDER BY at, slug, version`,
          [scope, since],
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
    async forgotten(scope) {
      return [...(await readNotebook(query, scope)).forgotten.values()];
    },
    create(scope, input, by) {
      const draft = checkedDraft(input);
      return locked(scope, async (db) => {
        const notebook = await readNotebook(db, scope);
        return put(db, scope, freeSlug(notebook, draft.name), draft, 1, by, undefined);
      });
    },
    write(scope, slug, input, by) {
      const draft = checkedDraft(input);
      if (!isPageSlug(slug))
        throw new PageInvalid(`${slug} isn't a page slug: use lowercase letters, digits and dashes.`);
      return locked(scope, async (db) => {
        const notebook = await readNotebook(db, scope);
        const current = notebook.live.get(slug);
        const gone = notebook.forgotten.get(slug);
        if (by.ifVersion === null) {
          if (current) throw new PageChanged(`Page ${slug} already exists.`, current);
          return put(db, scope, slug, draft, (gone?.version ?? 0) + 1, by, undefined);
        }
        if (!current) {
          if (gone) throw new PageForgotten(`Page ${slug} was forgotten after you read it.`, gone);
          throw new PageChanged(`There is no page ${slug}.`);
        }
        if (current.version !== by.ifVersion)
          throw new PageChanged(
            `Page ${slug} changed since version ${by.ifVersion}; it is now version ${current.version}.`,
            current,
          );
        return put(db, scope, slug, draft, current.version + 1, by, {
          createdAt: current.createdAt,
          ...(current.legacyFactId ? { legacyFactId: current.legacyFactId } : {}),
        });
      });
    },
    forget(scope, slug, by) {
      return locked(scope, async (db) => {
        const notebook = await readNotebook(db, scope);
        const current = notebook.live.get(slug);
        if (!current) {
          const gone = notebook.forgotten.get(slug);
          if (gone) return gone;
          throw new PageChanged(`There is no page ${slug}.`);
        }
        if (by.ifVersion !== undefined && current.version !== by.ifVersion)
          throw new PageChanged(
            `Page ${slug} changed since version ${by.ifVersion}; it is now version ${current.version}.`,
            current,
          );
        const at = Date.now();
        const version = current.version + 1;
        await db.query(
          `INSERT INTO memory_pages(scope_id, slug, name, description, type, body, version, legacy_fact_id, created_at, updated_at, updated_by, forgotten_at)
           VALUES ($1, $2, $3, '', $4, '', $5, $6, $7, $8, $9, $8)
           ON CONFLICT (tenant_id, scope_id, slug) DO UPDATE SET description = '', body = '', version = EXCLUDED.version,
             updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by, forgotten_at = EXCLUDED.forgotten_at`,
          [
            scope,
            slug,
            current.name,
            current.type,
            version,
            current.legacyFactId ?? null,
            current.createdAt,
            at,
            by.actorId,
          ],
        );
        await db.query(`UPDATE memory_page_revisions SET body = '' WHERE scope_id = $1 AND slug = $2`, [scope, slug]);
        await record(
          db,
          scope,
          slug,
          { name: current.name, description: "", type: current.type, body: "" },
          version,
          "forget",
          at,
          by,
        );
        return { slug, name: current.name, version, at, source: by.source };
      });
    },
  };
}
