import { personIds, samePerson } from "../directory/person.ts";
import { approvalView } from "../core/orchestrator/approvals.ts";
import type { PendingApproval, PendingApprovalRecord } from "../types.ts";
import type { ApiCtx } from "./routes/route.ts";

async function credentialApprovals(ctx: ApiCtx, sessionId: string, viewer: string): Promise<PendingApproval[]> {
  const kc = ctx.deps.keychain;
  const approvals = ctx.deps.keychainApprovals;
  if (!kc || !approvals) return [];
  const out: PendingApproval[] = [];
  for (const ask of await kc.listAsks({ ownerId: viewer })) {
    if (ask.status !== "pending") continue;
    const view = await approvals.get(ask.id, viewer);
    if (!view || (view.sessionId !== sessionId && view.requesterSessionId !== sessionId)) continue;
    out.push({
      requestId: `keychain:${ask.id}`,
      command: view.accountLabel ? `${view.service} (${view.accountLabel})` : view.service,
      summary: `Use your ${view.service} credential in ${view.conversation}`,
      reason: "Credential approval",
      grantModes: { session: false, always: true },
      blocksInput: false,
    });
  }
  return out;
}

async function homeDmApprovals(ctx: ApiCtx, sessionId: string, viewer: string): Promise<PendingApproval[]> {
  const { sessions, approvals } = ctx.deps;
  if (!sessions || !approvals) return [];
  const session = await sessions.get(sessionId);
  if (!session || !personIds(viewer).some((id) => session.threadRef === `web:${id}:direct`)) return [];
  const homed = (await approvals.selectEntries({ where: { field: "cardTo", anyOfFold: [viewer] } })).filter(
    ([, record]) => samePerson(record.cardTo, viewer) && record.sessionId !== sessionId,
  );
  const rooms = await sessions.getMany({
    ids: [...new Set(homed.map(([, record]) => record.sessionId))],
    threadRefs: [],
  });
  const open = new Set(await ctx.app.botReadable([viewer], rooms));
  const closed = new Set(rooms.filter((room) => !open.has(room)).map((room) => room.id));
  return homed
    .filter(([, record]) => !closed.has(record.sessionId))
    .map(([id, record]) => approvalView(id, record as PendingApprovalRecord));
}

export async function cardsShownInSession(ctx: ApiCtx, sessionId: string, viewer: string): Promise<PendingApproval[]> {
  const session = await ctx.deps.sessions?.get(sessionId);
  if (session && !(await ctx.app.botReadable([viewer], [session])).length) return [];
  return [...(await credentialApprovals(ctx, sessionId, viewer)), ...(await homeDmApprovals(ctx, sessionId, viewer))];
}
