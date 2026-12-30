import type { App } from "../../app.ts";
import { sendJson } from "../../http.ts";
import { audit, authorizeAdmin, orgScope } from "../shared.ts";
import { type ApiCtx } from "../route.ts";
import { mentionedUserIds } from "../../../slack/mrkdwn.ts";

const SLACK_MIRROR_PAGE_MAX = 400;
const SLACK_MIRROR_PAGE_DEFAULT = 200;

async function mirrorNames(deps: ApiCtx["deps"], rows: { authorId?: string; text?: string }[]) {
  const ids = [
    ...new Set(rows.flatMap((m) => [...(m.authorId ? [m.authorId] : []), ...mentionedUserIds(m.text ?? "")])),
  ];
  const members = await deps.directory.getMany(ids);
  const name = (id: string): string | undefined => members.get(id)?.displayName || undefined;
  return {
    author: (id?: string): string | undefined => (id ? name(id) : undefined),
    mentions(text?: string, existing?: Record<string, string>): Record<string, string> | undefined {
      const out: Record<string, string> = { ...existing };
      for (const id of mentionedUserIds(text ?? "")) {
        if (out[id]) continue;
        const found = name(id);
        if (found) out[id] = found;
      }
      return Object.keys(out).length ? out : existing;
    },
  };
}

export async function listSlackMirrorContainers(ctx: ApiCtx): Promise<void> {
  const { res, app, deps } = ctx;
  const scope = orgScope(deps);
  const actor = await authorizeAdmin(ctx, scope);
  if (!actor) return;
  audit(ctx, { principalId: actor.id, action: "slack_mirror.read", resource: "slack-mirror", scopeLabel: scope });
  const raw = await app.listSurfaceContainers({ limit: SLACK_MIRROR_PAGE_MAX + 1 });
  const hasMore = raw.length > SLACK_MIRROR_PAGE_MAX;
  const channelsById = new Map((await app.directoryChannels()).map((c) => [c.channelId.toLowerCase(), c.name]));
  const containers = (hasMore ? raw.slice(0, SLACK_MIRROR_PAGE_MAX) : raw).map((c) => ({
    ...c,
    name: c.name ?? channelsById.get(c.container.toLowerCase()),
  }));
  return sendJson(res, 200, { scopeId: scope, containers, hasMore, limit: SLACK_MIRROR_PAGE_MAX });
}

export async function listSlackMirrorMessages(ctx: ApiCtx): Promise<void> {
  const { res, app, deps, url } = ctx;
  const scope = orgScope(deps);
  const actor = await authorizeAdmin(ctx, scope);
  if (!actor) return;
  const container = (url.searchParams.get("container") ?? "").trim();
  const q = (url.searchParams.get("q") ?? "").trim();
  if (!container && !q) return sendJson(res, 400, { error: "bad_request", message: "container or q required" });
  const limit = Math.min(
    SLACK_MIRROR_PAGE_MAX,
    Math.max(1, Math.floor(Number(url.searchParams.get("limit"))) || SLACK_MIRROR_PAGE_DEFAULT),
  );
  audit(ctx, {
    principalId: actor.id,
    action: "slack_mirror.messages.read",
    resource: container || `search:${q}`,
    scopeLabel: scope,
  });
  const withNames = async (rows: Awaited<ReturnType<App["readSurfaceMessages"]>>) => {
    const names = await mirrorNames(deps, rows);
    return rows.map((m) => ({
      ...m,
      authorName: m.authorName ?? names.author(m.authorId),
      mentions: names.mentions(m.text, m.mentions),
    }));
  };
  if (q) {
    const found = await app.searchSurface(q, { ...(container ? { container } : {}), limit: limit + 1 });
    const truncated = found.length > limit;
    const messages = await withNames(truncated ? found.slice(0, limit) : found);
    return sendJson(res, 200, { scopeId: scope, mode: "search", query: q, messages, hasMore: truncated, limit });
  }
  const before = url.searchParams.get("before") ?? undefined;
  const raw = await app.readSurfaceMessages(container, {
    limit: limit + 1,
    includeDeleted: true,
    ...(before ? { before } : {}),
  });
  const hasMore = raw.length > limit;
  const messages = await withNames(hasMore ? raw.slice(raw.length - limit) : raw);
  return sendJson(res, 200, { scopeId: scope, mode: "timeline", container, messages, hasMore, limit });
}

type LogQuery<F> = { container?: string; filter: F[]; before?: number; beforeId?: number; limit: number };

async function serveLog<F extends string>(
  ctx: ApiCtx,
  log: {
    action: string;
    filterParam: string;
    allowed: readonly F[];
    itemKey: string;
    listKey: string;
    emptyCounts: Record<string, number>;
    store?: { get(id: number): Promise<unknown>; page(q: LogQuery<F>): Promise<[unknown[], unknown]> };
  },
): Promise<void> {
  const { res, deps, url } = ctx;
  const scope = orgScope(deps);
  const actor = await authorizeAdmin(ctx, scope);
  if (!actor) return;
  if (!log.store) return sendJson(res, 200, { scopeId: scope, [log.listKey]: [], counts: log.emptyCounts });
  const container = (url.searchParams.get("container") ?? "").trim() || undefined;
  const id = Number(url.searchParams.get("id"));
  audit(ctx, { principalId: actor.id, action: log.action, resource: container ?? "all", scopeLabel: scope });
  if (id) {
    const item = await log.store.get(id);
    if (!item) return sendJson(res, 404, { error: "not_found" });
    const { workspaceUrl } = await deps.directory.meta();
    return sendJson(res, 200, { scopeId: scope, [log.itemKey]: item, workspaceUrl });
  }
  const filter = (url.searchParams.get(log.filterParam) ?? "")
    .split(",")
    .map((d) => d.trim())
    .filter((d): d is F => log.allowed.some((a) => a === d));
  const before = Math.floor(Number(url.searchParams.get("before"))) || undefined;
  const beforeId = Math.floor(Number(url.searchParams.get("beforeId"))) || undefined;
  const limit = Math.min(200, Math.max(1, Math.floor(Number(url.searchParams.get("limit"))) || 100));
  const [rows, counts] = await log.store.page({
    ...(container ? { container } : {}),
    filter,
    ...(before ? { before } : {}),
    ...(beforeId ? { beforeId } : {}),
    limit: limit + 1,
  });
  const hasMore = rows.length > limit;
  return sendJson(res, 200, {
    scopeId: scope,
    [log.listKey]: hasMore ? rows.slice(0, limit) : rows,
    counts,
    hasMore,
    limit,
  });
}

export async function listAmbientJudgments(ctx: ApiCtx): Promise<void> {
  const store = ctx.deps.ambientJudgments;
  return serveLog<"act" | "ignore" | "fastlane">(ctx, {
    action: "ambient_judgments.read",
    filterParam: "decision",
    allowed: ["act", "ignore", "fastlane"],
    itemKey: "judgment",
    listKey: "judgments",
    emptyCounts: { act: 0, ignore: 0, fastlane: 0 },
    ...(store && {
      store: {
        get: (id) => store.get(id),
        page: ({ container, filter, ...rest }) =>
          Promise.all([
            store.list({
              ...(container ? { container } : {}),
              ...(filter.length ? { decision: filter } : {}),
              ...rest,
            }),
            store.counts(container ? { container } : {}),
          ]),
      },
    }),
  });
}

export async function listAckEmojiPicks(ctx: ApiCtx): Promise<void> {
  const store = ctx.deps.ackEmojiPicks;
  return serveLog<"picked" | "declined">(ctx, {
    action: "ack_emoji_picks.read",
    filterParam: "outcome",
    allowed: ["picked", "declined"],
    itemKey: "pick",
    listKey: "picks",
    emptyCounts: { picked: 0, declined: 0 },
    ...(store && {
      store: {
        get: (id) => store.get(id),
        page: ({ container, filter, ...rest }) =>
          Promise.all([
            store.list({
              ...(container ? { channel: container } : {}),
              ...(filter.length ? { outcome: filter } : {}),
              ...rest,
            }),
            store.counts(container ? { channel: container } : {}),
          ]),
      },
    }),
  });
}
