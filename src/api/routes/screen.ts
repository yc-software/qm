import type { ScreenEventInput } from "../../screen/store.ts";
import { scopeId } from "../../types.ts";
import { sendJson } from "../http.ts";
import { isObj } from "./shared.ts";
import { tenantOf, type ApiCtx, type Route } from "./route.ts";

const MAX_BATCH = 200;

async function enabledUser(ctx: ApiCtx): Promise<string | null> {
  const user = ctx.actor?.p;
  if (!user || ctx.actor?.imp) return null;
  const on = (await ctx.deps.featureFlags?.enabled("screen_recorder", scopeId("personal", user))) === true;
  return on ? user : null;
}

function parseNumber(value: string | null): number | undefined {
  if (value === null || value.trim() === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function pickString(raw: Record<string, unknown>, a: string, b: string): string | null {
  if (typeof raw[a] === "string") return raw[a];
  if (typeof raw[b] === "string") return raw[b];
  return null;
}

function parseEvent(raw: unknown): ScreenEventInput | null {
  if (!isObj(raw)) return null;
  const capturedAt = typeof raw.capturedAt === "number" ? raw.capturedAt : Number(raw.captured_at);
  const appName = pickString(raw, "appName", "app_name") ?? "";
  const textContent = pickString(raw, "textContent", "text_content") ?? "";
  const contentHash = pickString(raw, "contentHash", "content_hash") ?? "";
  if (!Number.isFinite(capturedAt) || !appName.trim() || !contentHash.trim()) return null;
  const bundleId = pickString(raw, "bundleId", "bundle_id");
  const windowTitle = pickString(raw, "windowTitle", "window_title");
  const browserUrl = pickString(raw, "browserUrl", "browser_url");
  const source = typeof raw.source === "string" && raw.source.trim() ? raw.source.trim() : "a11y";
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : undefined;
  return {
    ...(id ? { id } : {}),
    capturedAt,
    appName: appName.trim(),
    bundleId,
    windowTitle,
    browserUrl,
    textContent,
    source,
    contentHash: contentHash.trim(),
  };
}

async function screenStatus(ctx: ApiCtx): Promise<void> {
  ctx.res.setHeader("cache-control", "no-store");
  const user = await enabledUser(ctx);
  return sendJson(ctx.res, 200, { enabled: user !== null, user });
}

async function ingestEvents(ctx: ApiCtx): Promise<void> {
  const user = await enabledUser(ctx);
  if (!user) return sendJson(ctx.res, 403, { error: "forbidden", message: "screen_recorder is not enabled" });
  if (!ctx.deps.screenEvents)
    return sendJson(ctx.res, 503, { error: "unavailable", message: "screen event store is not configured" });
  const list = isObj(ctx.body) && Array.isArray(ctx.body.events) ? ctx.body.events : null;
  if (!list) return sendJson(ctx.res, 400, { error: "bad_request", message: "events array is required" });
  if (list.length > MAX_BATCH)
    return sendJson(ctx.res, 400, { error: "bad_request", message: `at most ${MAX_BATCH} events per batch` });
  const parsed: ScreenEventInput[] = [];
  for (const item of list) {
    const event = parseEvent(item);
    if (!event) return sendJson(ctx.res, 400, { error: "bad_request", message: "invalid screen event payload" });
    parsed.push(event);
  }
  const inserted = await ctx.deps.screenEvents.ingest(tenantOf(ctx), scopeId("personal", user), parsed);
  return sendJson(ctx.res, 200, { ok: true, inserted });
}

async function queryEvents(ctx: ApiCtx): Promise<void> {
  ctx.res.setHeader("cache-control", "no-store");
  const user = await enabledUser(ctx);
  if (!user) return sendJson(ctx.res, 403, { error: "forbidden", message: "screen_recorder is not enabled" });
  if (!ctx.deps.screenEvents)
    return sendJson(ctx.res, 503, { error: "unavailable", message: "screen event store is not configured" });
  const params = ctx.url.searchParams;
  const query = params.get("q") ?? undefined;
  const app = params.get("app") ?? undefined;
  const since = parseNumber(params.get("since"));
  const until = parseNumber(params.get("until"));
  const limit = parseNumber(params.get("limit"));
  const scope = scopeId("personal", user);
  const events = query
    ? await ctx.deps.screenEvents.search(tenantOf(ctx), scope, { query, app, since, until, limit })
    : await ctx.deps.screenEvents.timeline(tenantOf(ctx), scope, { app, since, until, limit });
  return sendJson(ctx.res, 200, { events });
}

async function clearEvents(ctx: ApiCtx): Promise<void> {
  const user = await enabledUser(ctx);
  if (!user) return sendJson(ctx.res, 403, { error: "forbidden", message: "screen_recorder is not enabled" });
  if (!ctx.deps.screenEvents)
    return sendJson(ctx.res, 503, { error: "unavailable", message: "screen event store is not configured" });
  const since = parseNumber(ctx.url.searchParams.get("since"));
  const deleted = await ctx.deps.screenEvents.clear(tenantOf(ctx), scopeId("personal", user), since);
  return sendJson(ctx.res, 200, { ok: true, deleted });
}

export const screenRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "GET", path: "/v1/web/screen", browser: true, actor: "person", auth: "source", handle: screenStatus },
  {
    method: "POST",
    path: "/v1/web/screen/events",
    browser: true,
    actor: "person",
    auth: "source",
    handle: ingestEvents,
  },
  { method: "GET", path: "/v1/web/screen/events", browser: true, actor: "person", auth: "source", handle: queryEvents },
  {
    method: "DELETE",
    path: "/v1/web/screen/events",
    browser: true,
    actor: "person",
    auth: "source",
    handle: clearEvents,
  },
];
