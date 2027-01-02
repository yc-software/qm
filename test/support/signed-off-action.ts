import type { IncomingMessage } from "node:http";
import type { ApiCtx } from "../../src/api/routes/route.ts";
import { approvalCardId } from "../../src/core/approval-id.ts";
import type { PendingApprovalRecord } from "../../src/types.ts";
import { API_ACTION_TOOL, approvedReplays } from "../../src/api/contract.ts";
import type { Item } from "../../src/sessions/items.ts";
import { createSelfApiCall, type InProcessApi, type SelfApiCall } from "../../src/tools/self-api.ts";

import type { ApiAction } from "../../src/api/action-approval.ts";

export function issuedDecision(records: PendingApprovalRecord[], card: string) {
  const record = records.find((item) => item.approvalKey && approvalCardId(item.approvalKey) === card);
  if (record?.call?.tool !== API_ACTION_TOOL || !record.call.input.decision) throw new Error("Missing issued decision");
  const { decision, signOffId } = record.call.input;
  if (typeof signOffId !== "string") throw new Error("Missing sign-off identity");
  return { body: record.call.input.body, decision, signOffId };
}

interface ItemSource {
  getItems(sessionId: string, opts?: { turnId?: string }): Promise<Item[]>;
}

export function signOffs<S extends ItemSource>(sessions: S) {
  const decided = new Map<string, Item[]>();
  let next = 0;
  const store = new Proxy(sessions, {
    get(target, prop, receiver) {
      if (prop === "getItems")
        return async (sessionId: string, opts?: { turnId?: string }) =>
          decided.get(`${sessionId}/${opts?.turnId}`) ?? target.getItems(sessionId, opts as never);
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const approve = (run: { actorId: string; sessionId: string; runId: string }, action: ApiAction) => {
    const id = `signed-off-${++next}`;
    const base = { seq: next, turnId: run.runId, createdAt: next, variant: null, step: null, text: null };
    const key = `${run.sessionId}/${run.runId}`;
    decided.set(key, [
      ...(decided.get(key) ?? []),
      {
        ...base,
        kind: "ElicitationResponse",
        elicitId: id,
        approved: true,
        author: run.actorId,
        body: {
          approvalKey: `api:${id}`,
          call: {
            requestId: id,
            tool: API_ACTION_TOOL,
            input: action,
          },
        },
      },
      { ...base, kind: "ToolCall", callId: `call-${id}`, author: null, body: { approvedRequestId: id } },
    ] as unknown as Item[]);
    return id;
  };
  const runApproved = async (ctx: ApiCtx, handle: (ctx: ApiCtx) => Promise<void>) => {
    await handle(ctx);
    const claims = ctx.capability;
    if (!claims?.runId || !claims.sessionId) return;
    const [record] = (await ctx.deps.approvals?.all()) ?? [];
    if (record?.call?.tool !== API_ACTION_TOOL) return;
    const { method, path, ...rest } = record.call.input;
    if (typeof method !== "string" || typeof path !== "string") throw new Error("Missing approved HTTP action");
    const id = approve(
      { actorId: claims.actorId, sessionId: claims.sessionId, runId: claims.runId },
      { method, path, ...rest },
    );
    await handle({ ...ctx, req: approvedRequest(id, ctx.req.headers) });
  };
  return { sessions: store, approve, runApproved };
}

export function approvedRequest(id: string | undefined, headers: IncomingMessage["headers"] = {}): IncomingMessage {
  const req = { headers } as unknown as IncomingMessage;
  if (id) approvedReplays.set(req, id);
  return req;
}

export async function sendApproved(api: InProcessApi | undefined, token: string, action: ApiAction, id: string) {
  const method = action.method as Parameters<SelfApiCall>[0];
  const res = await createSelfApiCall("http://unused", token, api)(method, action.path, action.body, undefined, id);
  return new Response(typeof res.body === "string" ? res.body : JSON.stringify(res.body), { status: res.status });
}
