import type { PoolClient } from "pg";
import { createPgPool } from "../persistence/pg-pool.ts";
import type { Tenant } from "../tenants/context.ts";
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

export interface MessageRef {
  sessionId: string;
  seq: number;
}

export interface PageWriter {
  actorId: string;
  source: PageSource;
  sessionId?: string;
  evidence?: readonly MessageRef[];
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

interface PageChange extends PageRevision {
  slug: string;
  sessionId: string | null;
}

export interface PageStores {
  forTenant(tenant: Tenant): PageStore;
}

export interface PageStore {
  list(scope: ScopeId): Promise<MemoryPage[]>;
  get(scope: ScopeId, slug: string, version?: number): Promise<MemoryPage | undefined>;
  revisions(scope: ScopeId, slug: string): Promise<PageRevision[]>;
  changedSince(scope: ScopeId, since: number): Promise<PageChange[]>;
  forgotten(scope: ScopeId): Promise<ForgottenPage[]>;
  updated(): Promise<Map<ScopeId, number>>;
  evidence(scope: ScopeId, slug: string): Promise<MessageRef[]>;
  forgottenMessages(scope: ScopeId, sessionId: string): Promise<Set<number>>;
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

async function readNotebook(db: Db, tenant: string, scope: ScopeId): Promise<Notebook> {
  const [pages, legacy] = await Promise.all([
    db.query(
      `SELECT slug, version, p.name, p.description, p.type, p.body, p.legacy_fact_id, p.created_at, p.updated_at,
              p.updated_by, p.forgotten_at, r.source FROM memory_pages p
         LEFT JOIN memory_page_revisions r USING (tenant_id, scope_id, slug, version)
        WHERE p.tenant_id = $1 AND p.scope_id = $2 ORDER BY slug`,
      [tenant, scope],
    ),
    db.query(
      `SELECT f.id, f.text, f.author, f.created_at, f.updated_at FROM memory_facts f
        WHERE f.tenant_id = $1 AND f.scope_id = $2 AND f.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM memory_pages p
                           WHERE p.tenant_id = f.tenant_id AND p.scope_id = f.scope_id AND p.legacy_fact_id = f.id)
        ORDER BY f.id`,
      [tenant, scope],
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
    const stable = `${pageSlug(draft.name)}-${String(row.id)}`;
    const slug = live.has(stable) || forgotten.has(stable) ? `${stable}-legacy` : stable;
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

async function retireLegacyFact({ db, tenant, scope }: Target, factId: string, at: number): Promise<void> {
  await db.query(
    "UPDATE memory_facts SET deleted_at = $4 WHERE tenant_id = $1 AND scope_id = $2 AND id = $3 AND deleted_at IS NULL",
    [tenant, scope, factId, at],
  );
}

async function recordEvidence({ db, tenant, scope, slug }: Target, version: number, by: PageWriter): Promise<void> {
  const refs = by.evidence ?? [];
  if (refs.length) {
    const { rows } = await db.query(
      `SELECT 1 FROM memory_forgotten_sources f
         JOIN unnest($3::text[], $4::bigint[]) AS e(session_id, seq) USING (session_id, seq)
        WHERE f.tenant_id = $1 AND f.scope_id = $2 LIMIT 1`,
      [tenant, scope, refs.map((r) => r.sessionId), refs.map((r) => r.seq)],
    );
    if (rows.length)
      throw new PageForgotten(`Page ${slug} draws on messages whose memory was forgotten.`, {
        slug,
        name: slug,
        version,
        at: Date.now(),
        source: by.source,
      });
    await db.query(
      `INSERT INTO memory_page_sources(tenant_id, scope_id, slug, version, session_id, seq)
       SELECT $1, $2, $3, $4, e.session_id, e.seq FROM unnest($5::text[], $6::bigint[]) AS e(session_id, seq)
       ON CONFLICT DO NOTHING`,
      [tenant, scope, slug, version, refs.map((r) => r.sessionId), refs.map((r) => r.seq)],
    );
    return;
  }
  if (by.source !== "tool" || !by.sessionId) return;
  await db.query(
    `INSERT INTO memory_page_sources(tenant_id, scope_id, slug, version, session_id, seq)
     SELECT $1, $2, $3, $4, i.session_id, max(i.seq) FROM items i
      WHERE i.tenant_id = $1 AND i.session_id = $5 AND i.kind = 'UserMessage'
      GROUP BY i.session_id`,
    [tenant, scope, slug, version, by.sessionId],
  );
}

async function put(
  target: Target,
  draft: PageDraft,
  version: number,
  by: PageWriter,
  prior: { createdAt: number; legacyFactId?: string } | undefined,
): Promise<MemoryPage> {
  const at = Date.now();
  const { rows } = await target.db.query(
    `INSERT INTO memory_pages(tenant_id, scope_id, slug, name, description, type, body, version, legacy_fact_id, created_at, updated_at, updated_by, forgotten_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NULL)
     ON CONFLICT (tenant_id, scope_id, slug) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description,
       type = EXCLUDED.type, body = EXCLUDED.body, version = EXCLUDED.version, updated_at = EXCLUDED.updated_at,
       updated_by = EXCLUDED.updated_by, forgotten_at = NULL,
       created_at = CASE WHEN memory_pages.forgotten_at IS NULL THEN memory_pages.created_at ELSE EXCLUDED.created_at END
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
      prior?.legacyFactId ?? null,
      prior?.createdAt ?? at,
      at,
      by.actorId,
    ],
  );
  await record(target, draft, version, version === 1 || !prior ? "create" : "edit", at, by);
  await recordEvidence(target, version, by);
  if (prior?.legacyFactId && !background(by)) await retireLegacyFact(target, prior.legacyFactId, at);
  return pageFromRow(target.scope, rows[0] as Row);
}

const background = (by: PageWriter) => by.source === "extract" || by.source === "dream";

function forgottenAs(notebook: Notebook, name: string): ForgottenPage | undefined {
  const slug = pageSlug(name);
  return [...notebook.forgotten.values()].find((gone) => gone.slug === slug || pageSlug(gone.name) === slug);
}

const changed = (slug: string, since: number, current: MemoryPage) =>
  new PageChanged(`Page ${slug} changed since version ${since}; it is now version ${current.version}.`, current);

function tenantPages(pg: ReturnType<typeof createPgPool>, token: Tenant): PageStore {
  const tdb = pg.forTenant(token);
  const tenant = token.id;
  const locked = <T>(scope: ScopeId, fn: (db: Db) => Promise<T>): Promise<T> =>
    tdb.transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('memory_pages'), hashtext($1 || $2))", [tenant, scope]);
      return fn(client);
    });
  const query: Db = {
    query: (async (text: string, params?: unknown[]) => ({ rows: await tdb.q(text, params) })) as Db["query"],
  };

  return {
    async list(scope) {
      return [...(await readNotebook(query, tenant, scope)).live.values()];
    },
    async get(scope, slug, version) {
      if (version === undefined) return (await readNotebook(query, tenant, scope)).live.get(slug);
      const [row] = await tdb.q(
        `SELECT r.slug, r.name, r.description, r.type, r.body, r.version, p.legacy_fact_id, p.created_at, r.at, r.by
           FROM memory_page_revisions r JOIN memory_pages p USING (tenant_id, scope_id, slug)
          WHERE r.tenant_id = $1 AND r.scope_id = $2 AND r.slug = $3 AND r.version = $4
            AND r.op <> 'forget' AND r.body <> ''`,
        [tenant, scope, slug, version],
      );
      return row ? pageFromRow(scope, row) : undefined;
    },
    async revisions(scope, slug) {
      return (
        await tdb.q(
          `SELECT version, at, by, op, source FROM memory_page_revisions
            WHERE tenant_id = $1 AND scope_id = $2 AND slug = $3 ORDER BY version DESC`,
          [tenant, scope, slug],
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
    async updated() {
      const rows = await tdb.q(
        `SELECT scope_id, max(updated_at) AS at FROM memory_pages
          WHERE tenant_id = $1 AND forgotten_at IS NULL GROUP BY scope_id`,
        [tenant],
      );
      return new Map(rows.map((row) => [row.scope_id as ScopeId, Number(row.at)]));
    },
    async evidence(scope, slug) {
      const rows = await tdb.q(
        `SELECT DISTINCT session_id, seq FROM memory_page_sources
          WHERE tenant_id = $1 AND scope_id = $2 AND slug = $3 ORDER BY session_id, seq`,
        [tenant, scope, slug],
      );
      return rows.map((row) => ({ sessionId: String(row.session_id), seq: Number(row.seq) }));
    },
    async forgottenMessages(scope, sessionId) {
      const rows = await tdb.q(
        `SELECT seq FROM memory_forgotten_sources WHERE tenant_id = $1 AND scope_id = $2 AND session_id = $3`,
        [tenant, scope, sessionId],
      );
      return new Set(rows.map((row) => Number(row.seq)));
    },
    async forgotten(scope) {
      return [...(await readNotebook(query, tenant, scope)).forgotten.values()];
    },
    create(scope, input, by) {
      const draft = checkedDraft(input);
      return locked(scope, async (db) => {
        const notebook = await readNotebook(db, tenant, scope);
        const gone = background(by) ? forgottenAs(notebook, draft.name) : undefined;
        if (gone) throw new PageForgotten(`Page ${gone.slug} was forgotten; only a person can bring it back.`, gone);
        return put({ db, tenant, scope, slug: freeSlug(notebook, draft.name) }, draft, 1, by, undefined);
      });
    },
    write(scope, slug, input, by) {
      const draft = checkedDraft(input);
      if (!isPageSlug(slug))
        throw new PageInvalid(`${slug} isn't a page slug: use lowercase letters, digits and dashes.`);
      return locked(scope, async (db) => {
        const notebook = await readNotebook(db, tenant, scope);
        const current = notebook.live.get(slug);
        const gone = notebook.forgotten.get(slug);
        const target = { db, tenant, scope, slug };
        if (by.ifVersion === null) {
          if (current) throw new PageChanged(`Page ${slug} already exists.`, current);
          if (gone && by.source !== "web")
            throw new PageForgotten(
              `Page ${slug} was forgotten; save it under a new name only if someone asks for it again.`,
              gone,
            );
          return put(target, draft, (gone?.version ?? 0) + 1, by, undefined);
        }
        if (!current) {
          if (gone) throw new PageForgotten(`Page ${slug} was forgotten after you read it.`, gone);
          throw new PageChanged(`There is no page ${slug}.`);
        }
        if (current.version !== by.ifVersion) throw changed(slug, by.ifVersion, current);
        return put(target, draft, current.version + 1, by, {
          createdAt: current.createdAt,
          ...(current.legacyFactId ? { legacyFactId: current.legacyFactId } : {}),
        });
      });
    },
    forget(scope, slug, by) {
      return locked(scope, async (db) => {
        const notebook = await readNotebook(db, tenant, scope);
        const current = notebook.live.get(slug);
        if (!current) {
          const gone = notebook.forgotten.get(slug);
          if (gone) return gone;
          throw new PageChanged(`There is no page ${slug}.`);
        }
        if (by.ifVersion !== undefined && current.version !== by.ifVersion) throw changed(slug, by.ifVersion, current);
        const at = Date.now();
        const version = current.version + 1;
        await db.query(
          `INSERT INTO memory_pages(tenant_id, scope_id, slug, name, description, type, body, version, legacy_fact_id, created_at, updated_at, updated_by, forgotten_at)
           VALUES ($1, $2, $3, $4, '', $5, '', $6, $7, $8, $9, $10, $9)
           ON CONFLICT (tenant_id, scope_id, slug) DO UPDATE SET description = '', body = '', version = EXCLUDED.version,
             updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by, forgotten_at = EXCLUDED.forgotten_at`,
          [
            tenant,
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
        if (!background(by)) {
          await db.query(
            `UPDATE memory_page_revisions SET name = slug, body = '', description = ''
              WHERE tenant_id = $1 AND scope_id = $2 AND slug = $3`,
            [tenant, scope, slug],
          );
          await db.query(`UPDATE memory_pages SET name = slug WHERE tenant_id = $1 AND scope_id = $2 AND slug = $3`, [
            tenant,
            scope,
            slug,
          ]);
          if (current.legacyFactId) await retireLegacyFact({ db, tenant, scope, slug }, current.legacyFactId, at);
          await db.query(
            `INSERT INTO memory_forgotten_sources(tenant_id, scope_id, session_id, seq, forgotten_at)
             SELECT DISTINCT tenant_id, scope_id, session_id, seq, $4::bigint FROM memory_page_sources
              WHERE tenant_id = $1 AND scope_id = $2 AND slug = $3
             ON CONFLICT DO NOTHING`,
            [tenant, scope, slug, at],
          );
        }
        const name = background(by) ? current.name : slug;
        const empty = { name, description: "", type: current.type, body: "" };
        await record({ db, tenant, scope, slug }, empty, version, "forget", at, by);
        return { slug, name, version, at, source: by.source };
      });
    },
  };
}

export function createPostgresPageStore(connectionString: string): PageStores {
  const pg = createPgPool(connectionString);
  return { forTenant: (tenant) => tenantPages(pg, tenant) };
}
