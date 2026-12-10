import type { SurfaceContextQuery, SurfaceContextResult } from "../../reach/reach.ts";
import {
  checkChannelsForRoom,
  resolveRoomAudience,
  verifySurfaceChannelAccess,
  type ChannelForRoomVerdict,
} from "../../reach/room-audience.ts";
import {
  BLOB_TRANSFER_AUD,
  mintCapabilityToken,
  scopeAuthorizationClaims,
  type CapabilityClaims,
} from "../../auth/capability-token.ts";
import type { DirectoryChannel } from "../../directory/directory-store.ts";
import { CAPABILITY_HEADER } from "../contract.ts";
import { carriesPersonAuthority } from "../artifact-share.ts";
import { sendJson } from "../http.ts";
import { isObj } from "./shared.ts";
import { tenantOf, type ApiCtx, type BaseCtx, type Route } from "./route.ts";
import { sleep } from "../../util/async.ts";
import { withFreshScopeAudience } from "../../resolution/scope-membership.ts";

import { awaitContextOutcome, SURFACE_FILE_WAIT_MS } from "../surface-context-puller.ts";

const SURFACE_CONTEXT_MAX_MESSAGES = 200;
const SURFACE_CONTEXT_DEFAULT_MESSAGES = 100;
const FULFILL_WAIT_MS = 25_000;
const FULFILL_POLL_MS = 100;
const PENDING_WAIT_CAP_MS = 20_000;
const PENDING_POLL_MS = 100;

function rejectExternalChannel(res: ApiCtx["res"]): null {
  sendJson(res, 403, {
    error: "external_channel",
    message: "that channel is externally shared, so I won't read it",
  });
  return null;
}

function rejectExternalAudience(res: ApiCtx["res"], message: string): null {
  sendJson(res, 403, {
    error: "internal_audience_required",
    message,
  });
  return null;
}

async function rejectSurfaceChannelVerdict(
  ctx: Pick<BaseCtx, "res" | "app">,
  actorId: string,
  verdict: "internal_audience_required" | Exclude<ChannelForRoomVerdict, "ok">,
  label: string,
  internalMessage = "reading another conversation requires an all-internal audience",
): Promise<null> {
  if (verdict === "internal_audience_required") return rejectExternalAudience(ctx.res, internalMessage);
  if (verdict === "external") return rejectExternalChannel(ctx.res);
  if (verdict === "room_not_visible") {
    sendJson(ctx.res, 403, {
      error: "not_visible",
      message: `I can't read private channel ${label} into this conversation unless everyone here is a member of it.`,
    });
    return null;
  }
  await notVisible(ctx, actorId, label);
  return null;
}

async function resolveSurfaceTarget(
  ctx: ApiCtx,
  b: Record<string, unknown>,
): Promise<{
  source: string;
  target: Pick<SurfaceContextQuery, "channelId" | "channelName" | "conversationTarget" | "searchRoom">;
  requiresInternalRoom: boolean;
} | null> {
  const { res, app, capability } = ctx;
  const cap = capability!;
  if (cap.destination?.type === "slack" && ctx.deps.externalSlackPolicies?.[cap.destination.account?.id ?? "default"]) {
    sendJson(res, 403, {
      error: "external_account",
      message: "surface context reads aren't available on external Slack accounts",
    });
    return null;
  }
  if (typeof b.channel === "string" && b.channel.trim()) {
    const audience = await resolveRoomAudience(app, cap, "surface-context: room audience directory lookup");
    if (!audience.internalRoom)
      return rejectExternalAudience(
        res,
        "reading another channel requires an all-internal conversation — omit channel to read this conversation",
      );
    const searchRoom = audience.searchRoom;
    const ref = b.channel.trim().replace(/^#/, "");
    if (/^[CG][A-Z0-9]{6,}$/.test(ref)) {
      const verdict = await verifySurfaceChannelAccess(
        app,
        tenantOf(ctx),
        cap,
        ref,
        "surface-context: room audience directory lookup",
        audience,
      );
      if (verdict !== "ok") return rejectSurfaceChannelVerdict(ctx, cap.actorId, verdict, b.channel);
      return {
        source: "slack",
        target: { channelId: ref, ...(searchRoom ? { searchRoom } : {}) },
        requiresInternalRoom: true,
      };
    }
    const r = await app.resolveChannel(ref);
    if (r.kind === "none") {
      sendJson(res, 404, { error: "channel_not_found", message: `no channel I'm in matches "${b.channel}"` });
      return null;
    }
    let chosen: DirectoryChannel;
    if (r.kind === "ambiguous") {
      const checked = await checkChannelsForRoom(app, tenantOf(ctx), cap.actorId, audience, r.candidates);
      const visible = checked.filter((entry) => entry.verdict === "ok").map((entry) => entry.channel);
      if (!visible.length) {
        const firstFailure = checked[0]?.verdict ?? "not_visible";
        return rejectSurfaceChannelVerdict(
          ctx,
          cap.actorId,
          firstFailure === "ok" ? "not_visible" : firstFailure,
          b.channel,
        );
      }
      if (visible.length > 1) {
        sendJson(res, 409, {
          error: "ambiguous_channel",
          message: `"${b.channel}" matches multiple channels — pass an exact name or id`,
          candidates: visible.map((c) => ({ channelId: c.channelId, name: c.name })),
        });
        return null;
      }
      chosen = visible[0]!;
    } else {
      const verdict = (await checkChannelsForRoom(app, tenantOf(ctx), cap.actorId, audience, [r.channel]))[0]!.verdict;
      if (verdict !== "ok") return rejectSurfaceChannelVerdict(ctx, cap.actorId, verdict, `#${r.channel.name}`);
      chosen = r.channel;
    }
    return {
      source: "slack",
      target: { channelId: chosen.channelId, channelName: chosen.name, ...(searchRoom ? { searchRoom } : {}) },
      requiresInternalRoom: true,
    };
  }
  const dest = cap.destination;
  if (!dest?.target || !app.surfaceMirrored(dest.type)) {
    sendJson(res, 400, {
      error: "no_conversation",
      message: "this conversation has no surface history to pull — name a channel instead",
    });
    return null;
  }
  const crossRoom = dest.audienceScopeId !== cap.scopeId;
  if (crossRoom && !(await app.roomAudience(cap)).internalRoom)
    return rejectExternalAudience(res, "reading another conversation requires an all-internal audience");
  return { source: dest.type, target: { conversationTarget: dest.target }, requiresInternalRoom: crossRoom };
}

async function rateLimitRecipient(ctx: ApiCtx): Promise<Pick<SurfaceContextQuery, "rateLimitRecipient">> {
  const cap = ctx.capability;
  if (!cap || !carriesPersonAuthority(cap) || cap.destination?.type !== "slack" || !cap.destination.target) return {};
  const member = await ctx.app.directoryMember(cap.actorId);
  return { rateLimitRecipient: { target: cap.destination.target, user: member?.slackId ?? cap.actorId } };
}

async function createSurfaceContextRequest(ctx: ApiCtx): Promise<void> {
  const { res, app, body, capability } = ctx;
  if (!capability) {
    return sendJson(res, 401, { error: "capability_required", message: "this endpoint is for the agent self-API" });
  }
  const b = isObj(body) ? body : {};
  const count = Math.max(
    1,
    Math.min(
      SURFACE_CONTEXT_MAX_MESSAGES,
      typeof b.count === "number" ? Math.floor(b.count) : SURFACE_CONTEXT_DEFAULT_MESSAGES,
    ),
  );
  const before = typeof b.before === "string" && b.before.trim() ? b.before.trim() : undefined;
  const match = typeof b.match === "string" && b.match.trim() ? b.match.trim().slice(0, 200) : undefined;

  const resolved = await resolveSurfaceTarget(ctx, b);
  if (!resolved) return;
  const query: SurfaceContextQuery = {
    ...resolved.target,
    viewer: capability.actorId,
    count,
    ...(await rateLimitRecipient(ctx)),
    ...(before ? { before } : {}),
    ...(match ? { match } : {}),
    ...(b.live === true ? { live: true } : {}),
  };
  const request = await app.createContextRequest(resolved.source, query);
  return awaitFulfillment(ctx, request.id, query.channelName, resolved.requiresInternalRoom, query.channelId);
}

async function createSurfaceFileRequest(ctx: ApiCtx): Promise<void> {
  const { res, app, body, capability } = ctx;
  if (!capability) {
    return sendJson(res, 401, { error: "capability_required", message: "this endpoint is for the agent self-API" });
  }
  const b = isObj(body) ? body : {};
  const ts = typeof b.ts === "string" && b.ts.trim() ? b.ts.trim() : undefined;
  if (!ts) {
    return sendJson(res, 400, {
      error: "bad_request",
      message: "pass the message's `ts` (find it via /v1/surface-context)",
    });
  }
  const threadTs = typeof b.threadTs === "string" && b.threadTs.trim() ? b.threadTs.trim() : undefined;
  const name = typeof b.name === "string" && b.name.trim() ? b.name.trim() : undefined;

  const resolved = await resolveSurfaceTarget(ctx, b);
  if (!resolved) return;
  const query: SurfaceContextQuery = {
    ...resolved.target,
    count: 1,
    ...(await rateLimitRecipient(ctx)),
    file: { ts, ...(threadTs ? { threadTs } : {}), ...(name ? { name } : {}) },
  };
  const request = await app.createContextRequest(resolved.source, query);
  return awaitFileFulfillment(ctx, request.id, resolved.requiresInternalRoom, query.channelId, query.channelName);
}

async function notVisible(ctx: Pick<BaseCtx, "res" | "app">, actorId: string, label: string): Promise<void> {
  const known = await ctx.app.directoryMember(actorId);
  return sendJson(ctx.res, 403, {
    error: known ? "not_visible" : "identity_unverified",
    message: known
      ? `I can only read a private channel you're in, and I can't confirm you're in ${label}.`
      : `I can't confirm your identity in this workspace — your login may not be linked to Slack — so I can't check whether you're in ${label}. Connecting / signing in with Slack should fix it.`,
  });
}

async function awaitOutcome(
  ctx: ApiCtx,
  requestId: string,
  waitMs: number,
  access: { requiresInternalRoom: boolean; channelId?: string; channelName?: string },
  onDone: (result: SurfaceContextResult) => void | Promise<void>,
): Promise<void> {
  const { res, app } = ctx;
  const outcome = await awaitContextOutcome(app, requestId, { waitMs, pollMs: FULFILL_POLL_MS });
  if (outcome.status === "done" || outcome.status === "failed") {
    const cap = ctx.capability!;
    const allowed = await withFreshScopeAudience(async () => {
      if (!(await app.authorizesCapabilityScope(scopeAuthorizationClaims(cap)))) {
        sendJson(res, 403, {
          error: "forbidden",
          message: "the acting user is not currently authorized for this conversation",
        });
        return false;
      }
      return verifySurfaceAccessOrReject(
        ctx,
        cap,
        access.requiresInternalRoom,
        access.channelId,
        access.channelName ? `#${access.channelName}` : undefined,
      );
    });
    if (!allowed) return;
  }
  if (outcome.status === "done") return onDone(outcome.result);
  if (outcome.status === "failed") {
    return sendJson(res, 502, { error: "surface_error", message: outcome.error ?? "the surface couldn't answer that" });
  }
  return sendJson(res, 504, { error: "surface_timeout", message: "the surface didn't answer in time — try again" });
}

export async function verifySurfaceAccessOrReject(
  ctx: Pick<BaseCtx, "res" | "app" | "tenant">,
  cap: CapabilityClaims,
  requiresInternalRoom: boolean,
  channelId: string | undefined,
  label: string | undefined,
  internalMessage = "reading another conversation requires an all-internal audience",
  logContext = "surface-context: room audience directory lookup",
): Promise<boolean> {
  if (channelId) {
    const verdict = await verifySurfaceChannelAccess(ctx.app, tenantOf(ctx), cap, channelId, logContext);
    if (verdict === "ok") return true;
    await rejectSurfaceChannelVerdict(ctx, cap.actorId, verdict, label ?? channelId, internalMessage);
    return false;
  }
  if (requiresInternalRoom && !(await ctx.app.roomAudience(cap)).internalRoom) {
    rejectExternalAudience(ctx.res, internalMessage);
    return false;
  }
  return true;
}

function awaitFulfillment(
  ctx: ApiCtx,
  requestId: string,
  channelName: string | undefined,
  requiresInternalRoom: boolean,
  channelId?: string,
): Promise<void> {
  return awaitOutcome(ctx, requestId, FULFILL_WAIT_MS, { requiresInternalRoom, channelId, channelName }, (result) => {
    sendJson(ctx.res, 200, { ...(channelName ? { channel: `#${channelName}` } : {}), ...result });
  });
}

const FILE_DOWNLOAD_TTL_MS = 5 * 60_000;
function awaitFileFulfillment(
  ctx: ApiCtx,
  requestId: string,
  requiresInternalRoom: boolean,
  channelId?: string,
  channelName?: string,
): Promise<void> {
  return awaitOutcome(
    ctx,
    requestId,
    SURFACE_FILE_WAIT_MS,
    { requiresInternalRoom, channelId, channelName },
    async (result) => {
      const { res, capability } = ctx;
      const cap = capability!;
      const file = result.attachments?.[0];
      if (!file) {
        return sendJson(res, 502, {
          error: "surface_error",
          message:
            [...(result.issues ?? []), ...(result.note ? [result.note] : [])].join("; ") ||
            "the surface can't fetch files yet (it may be mid-deploy) — tell the person plainly rather than retrying",
        });
      }
      const token = await mintCapabilityToken(
        {
          ...scopeAuthorizationClaims(cap),
          ...(requiresInternalRoom ? { audienceScopeId: cap.audienceScopeId ?? cap.scopeId } : {}),
          ...(channelId ? { sourceChannelId: channelId } : {}),
          aud: BLOB_TRANSFER_AUD,
          blob: { dir: "read", id: file.blobId },
          exp: Date.now() + FILE_DOWNLOAD_TTL_MS,
        },
        ctx.capabilityKeys![0]!,
        ctx.deps.capabilityTokenCompression,
      );
      const { blobId, name, sizeBytes, mimetype, author } = file;
      const meta = { name, sizeBytes, mimetype, ...(author ? { author } : {}) };
      return sendJson(res, 200, {
        file: meta,
        download: {
          path: `/v1/blobs/${encodeURIComponent(blobId)}`,
          header: CAPABILITY_HEADER,
          token,
          expiresInSeconds: Math.floor(FILE_DOWNLOAD_TTL_MS / 1000),
        },
        note: `run: curl -fsS -H "${CAPABILITY_HEADER}: <token>" "$AGENT_API_URL/v1/blobs/${encodeURIComponent(blobId)}" -o <path you choose — do NOT paste the posted filename into a shell unquoted>`,
      });
    },
  );
}

async function listPendingContextRequests(ctx: ApiCtx): Promise<void> {
  const { res, app, url } = ctx;
  const source = url.searchParams.get("source") ?? "slack";
  const waitMs = Math.max(0, Math.min(PENDING_WAIT_CAP_MS, Number(url.searchParams.get("waitMs")) || 0));
  const deadline = Date.now() + waitMs;
  let requests = await app.pendingContextRequests(source);
  while (!requests.length && Date.now() < deadline) {
    await sleep(PENDING_POLL_MS);
    requests = await app.pendingContextRequests(source);
  }
  return sendJson(res, 200, { requests: requests.map((r) => ({ id: r.id, query: r.query })) });
}

async function fulfillContextRequest(ctx: ApiCtx): Promise<void> {
  const { res, app, body } = ctx;
  const id = ctx.params.id!;
  const b = isObj(body) ? body : {};
  const sent: unknown[] = Array.isArray(b.attachments) ? b.attachments : [];
  const readable = (a: unknown): a is { blobId: string; name: string; sizeBytes: number } & Record<string, unknown> =>
    isObj(a) && typeof a.blobId === "string" && typeof a.name === "string" && typeof a.sizeBytes === "number";
  const attachments = Array.isArray(b.attachments)
    ? sent.filter(readable).map((a) => ({
        blobId: a.blobId,
        name: a.name,
        sizeBytes: a.sizeBytes,
        mimetype: typeof a.mimetype === "string" ? a.mimetype : "application/octet-stream",
        ...(typeof a.sourceId === "string" ? { sourceId: a.sourceId } : {}),
        ...(typeof a.author === "string" ? { author: a.author } : {}),
      }))
    : undefined;
  const rejected = sent.filter((a) => !readable(a));
  const g = isObj(b.group) ? b.group : undefined;
  const group = g && typeof g.groupId === "string" && g.groupId ? { groupId: g.groupId } : undefined;
  const outcome =
    typeof b.error === "string"
      ? { error: b.error }
      : {
          result: {
            messages: Array.isArray(b.messages) ? b.messages : [],
            ...(typeof b.hasMore === "boolean" ? { hasMore: b.hasMore } : {}),
            ...(typeof b.nextBefore === "string" ? { nextBefore: b.nextBefore } : {}),
            ...(typeof b.note === "string" ? { note: b.note } : {}),
            ...(Array.isArray(b.selfTs) ? { selfTs: b.selfTs.filter((ts) => typeof ts === "string") } : {}),
            ...(b.liveSearch === "unconfigured" || b.liveSearch === "unconnected" ? { liveSearch: b.liveSearch } : {}),
            ...(attachments ? { attachments } : {}),
            ...(Array.isArray(b.issues) || rejected.length
              ? {
                  issues: [
                    ...(Array.isArray(b.issues) ? b.issues.filter((i) => typeof i === "string") : []),
                    ...rejected.map((a) => `the surface sent an unreadable attachment: ${JSON.stringify(a)}`),
                  ],
                }
              : {}),
            ...(group ? { group } : {}),
          } satisfies SurfaceContextResult,
        };
  const ok = await app.fulfillContextRequest(id, outcome);
  return sendJson(
    res,
    ok ? 200 : 404,
    ok ? { ok: true } : { error: "not_found", message: "request expired or already answered" },
  );
}

export const contextRoutes: ReadonlyArray<Route<ApiCtx>> = [
  {
    method: "POST",
    path: "/v1/surface-context",
    actor: "system",
    auth: "either",
    allowedInStrict: true,
    allowedInExternalRoom: true,
    handle: createSurfaceContextRequest,
  },
  {
    method: "POST",
    path: "/v1/surface-file",
    actor: "system",
    auth: "either",
    allowedInExternalRoom: true,
    handle: createSurfaceFileRequest,
  },
  { method: "GET", path: "/v1/surface-context/pending", auth: "source", handle: listPendingContextRequests },
  {
    method: "POST",
    path: "/v1/surface-context/:id/result",
    actor: "system",
    auth: "source",
    handle: fulfillContextRequest,
  },
];
