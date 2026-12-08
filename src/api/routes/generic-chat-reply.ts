import { GenericChatHttpError } from "../../surfaces/generic-chat/client.ts";
import { trustedSubjectPrincipal } from "../../admin/admin-service.ts";
import {
  GENERIC_CHAT,
  genericChatMessageIdSchema,
  parseGenericChatAccount,
  parseGenericChatRef,
} from "../../surfaces/generic-chat/protocol.ts";
import { samePerson } from "../../directory/person.ts";
import { parseScopeId } from "../../types.ts";
import { uuidSchema } from "../../util/ids.ts";
import { reportFailure } from "../../util/errors.ts";
import { sendJson } from "../http.ts";
import { activePrincipal, isObj } from "./shared.ts";
import { type ApiCtx, type Route, tenantOf } from "./route.ts";

export function genericChatReplySubject(
  issuer: string | undefined,
  trustedSubject: string | undefined,
): string | undefined {
  const encoded = trustedSubject?.split(":")[2];
  if (!issuer || !encoded) return;
  const subject = Buffer.from(encoded, "base64url").toString("utf8");
  if (subject && subject.length <= 255 && trustedSubjectPrincipal(issuer, subject) === trustedSubject) return subject;
}

async function genericChatReply(ctx: ApiCtx): Promise<void> {
  if (!ctx.actor || ctx.actor.imp || ctx.capability)
    return sendJson(ctx.res, 403, { error: "browser_identity_required" });
  const integration = ctx.deps.genericChatReply;
  if (!integration) return sendJson(ctx.res, 404, { error: "not_found" });
  const subject = genericChatReplySubject(integration.issuer, ctx.actor.trustedSubject);
  if (!subject) return sendJson(ctx.res, 403, { error: "trusted_host_identity_required" });
  if (!(await activePrincipal(ctx.deps, ctx.actor.p))) return sendJson(ctx.res, 403, { error: "forbidden" });
  const body = isObj(ctx.body) ? ctx.body : {};
  if (
    typeof body.sessionId !== "string" ||
    typeof body.text !== "string" ||
    !body.text.trim() ||
    !uuidSchema.safeParse(body.clientMessageId).success
  )
    return sendJson(ctx.res, 400, { error: "invalid_message" });
  const source = await ctx.deps.sessions.getForParticipant(body.sessionId, ctx.actor.p);
  const target = source && parseGenericChatRef(source.threadRef);
  const scope = source && parseScopeId(source.scopeId);
  if (
    !source ||
    source.surface !== GENERIC_CHAT ||
    !target ||
    target.kind !== "dm" ||
    target.thread ||
    scope?.kind !== "personal" ||
    !samePerson(scope.ref, ctx.actor.p)
  )
    return sendJson(ctx.res, 404, { error: "not_found" });
  const account = parseGenericChatAccount(target.account);
  if (!account || (await integration.accountTenant(account.id)) !== tenantOf(ctx).id)
    return sendJson(ctx.res, 404, { error: "not_found" });
  const actor = await ctx.deps.users.get(ctx.actor.p);
  if (!actor || actor.kind !== "person" || actor.offboardedAt) return sendJson(ctx.res, 403, { error: "forbidden" });
  try {
    const result = await integration.client.call(target.account, "/agent_app/conversations/messages", {
      chat_id: target.chat,
      actor_subject: subject,
      body: body.text,
      client_message_id: body.clientMessageId,
    });
    if (!genericChatMessageIdSchema.safeParse(result.message_id).success)
      throw new Error("Conversation reply response missing message identity");
    return sendJson(ctx.res, 200, { sent: true });
  } catch (error) {
    reportFailure("generic-chat reply", error, `session=${body.sessionId}`);
    const status =
      error instanceof GenericChatHttpError && error.status !== 401 && error.status < 500 ? error.status : 502;
    return sendJson(ctx.res, status, {
      error: "reply_failed",
      message: "Could not send your message. Please try again.",
    });
  }
}

export const genericChatReplyRoutes: ReadonlyArray<Route<ApiCtx>> = [
  {
    method: "POST",
    path: "/v1/web/generic-chat/reply",
    browser: true,
    actor: "person",
    auth: "source",
    handle: genericChatReply,
  },
];
