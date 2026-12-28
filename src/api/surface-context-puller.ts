import type { SurfaceContextQuery, SurfaceContextResult } from "../reach/reach.ts";
import type { SurfaceContextPuller } from "../core/orchestrator.ts";
import type { TurnRequest } from "../types.ts";
import { CONTEXT_REQUEST_EXPIRY_MS } from "./app-types.ts";
import { explicitTenantId } from "../tenants/context.ts";
import { sleep } from "../util/async.ts";
import { errMessage, swallow } from "../util/errors.ts";

export const FULFILL_WAIT_MS = 25_000;
export const SURFACE_FILE_WAIT_MS = CONTEXT_REQUEST_EXPIRY_MS;
export const FULFILL_POLL_MS = 100;

interface SurfaceContextApp {
  createContextRequest(source: string, query: SurfaceContextQuery): Promise<{ id: string }>;
  getContextRequest(id: string): Promise<{ status: string; result?: SurfaceContextResult; error?: string } | null>;
  deleteContextRequest(id: string): Promise<void>;
}

export type ContextOutcome =
  { status: "done"; result: SurfaceContextResult } | { status: "failed"; error?: string } | { status: "timeout" };

export async function awaitContextOutcome(
  app: Pick<SurfaceContextApp, "getContextRequest" | "deleteContextRequest">,
  requestId: string,
  opts: { waitMs: number; pollMs: number; backoff?: boolean },
): Promise<ContextOutcome> {
  const deadline = Date.now() + opts.waitMs;
  let delay = opts.pollMs;
  try {
    while (Date.now() < deadline) {
      await sleep(opts.backoff ? Math.min(delay, Math.max(0, deadline - Date.now())) : delay);
      if (opts.backoff) delay *= 2;
      const row = await app.getContextRequest(requestId);
      if (!row) return { status: "timeout" };
      if (row.status === "done") return { status: "done", result: row.result ?? { messages: [] } };
      if (row.status === "failed")
        return { status: "failed", ...(row.error !== undefined ? { error: row.error } : {}) };
    }
    return { status: "timeout" };
  } finally {
    await app.deleteContextRequest(requestId).catch((e) => swallow("surface-context: delete request", e));
  }
}

export function createSurfaceContextPuller(
  app: SurfaceContextApp,
  opts: {
    waitMs?: number;
    pollMs?: number;
    searchToken?: (source: string, viewer: string | undefined) => Promise<string | null>;
  } = {},
): SurfaceContextPuller {
  const waitMs = opts.waitMs ?? FULFILL_WAIT_MS;
  const pollMs = opts.pollMs ?? FULFILL_POLL_MS;
  const rosterWaitMs = Math.min(waitMs, 4_000);
  const refreshes = new Map<string, Promise<SurfaceContextResult | null>>();
  const parkAndWait = async (source: string, query: SurfaceContextQuery): Promise<SurfaceContextResult | null> => {
    const request = await app.createContextRequest(source, query);
    const outcome = await awaitContextOutcome(
      app,
      request.id,
      query.syncDirectory ? { waitMs: rosterWaitMs, pollMs, backoff: true } : { waitMs, pollMs },
    );
    if (outcome.status === "done") return outcome.result;
    if (query.syncDirectory)
      console.warn("roster refresh", query.channelId, outcome.status, outcome.status === "failed" ? outcome.error : "");
    if (outcome.status === "failed" && outcome.error) return { messages: [], note: outcome.error };
    return null;
  };
  return {
    async pull(source, query, tenant): Promise<SurfaceContextResult | null> {
      if (!query.syncDirectory || !query.channelId || !tenant) return parkAndWait(source, query);
      const key = JSON.stringify([explicitTenantId(tenant), source, query.channelId]);
      const pending = refreshes.get(key);
      if (pending) return pending;
      const refresh = parkAndWait(source, query).finally(() => {
        refreshes.delete(key);
      });
      refreshes.set(key, refresh);
      return refresh;
    },
    async searchLive(source, query): Promise<SurfaceContextResult | null> {
      const token = await opts.searchToken?.(source, query.viewer);
      return parkAndWait(source, token ? { ...query, viewerToken: token } : query);
    },
  };
}

export async function pullSurfaceFiles(
  app: SurfaceContextApp,
  source: string,
  conversationTarget: string,
  fileIds: readonly string[],
): Promise<Pick<TurnRequest, "attachments" | "inboundNotes">> {
  const count = fileIds.length;
  if (!count) return {};
  const result = await createSurfaceContextPuller(app, { waitMs: SURFACE_FILE_WAIT_MS })
    .pull(source, { conversationTarget, count: 1, fileIds: [...fileIds] })
    .catch((e: unknown): SurfaceContextResult => {
      swallow("surface-context: files", e);
      return { messages: [], note: errMessage(e) };
    });
  const attachments = result?.attachments ?? [];
  const notes =
    result?.attachments || result?.issues
      ? (result.issues ?? [])
      : [
          `I couldn't fetch ${count === 1 ? "a file" : `${count} files`} posted here: ${
            result?.note ??
            (result ? `the ${source} surface can't fetch files` : `the ${source} surface didn't answer in time`)
          }`,
        ];
  return { ...(attachments.length ? { attachments } : {}), ...(notes.length ? { inboundNotes: notes } : {}) };
}
