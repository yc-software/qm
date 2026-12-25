import { approvedReplays } from "../contract.ts";
import { isAccountId, activeOwnedAccount, request } from "./composio.ts";
import type { ApiCtx } from "./route.ts";

export const reconnectKey = (original: Record<string, unknown>) =>
  `gmail-reconnect:${String(original.user_id)}:${String(original.id)}`;

export async function gmailReplacementFailure(
  ctx: ApiCtx,
  access: { key: string; principal: string },
  original: Record<string, unknown>,
) {
  const { replacementId } = ctx.body as { replacementId?: unknown };
  if (replacementId === null) return null;
  if (!isAccountId(replacementId) || replacementId === original.id)
    return {
      reason: "replacement_id_required",
      recovery: "manual",
      message: "Refresh the app before disconnecting Gmail.",
    };
  const pending = await ctx.deps.composioReturns.get(reconnectKey(original));
  const current = pending && pending.expiresAt > Date.now() ? pending.replacementId : undefined;
  if (current !== replacementId && (current || !approvedReplays.has(ctx.req)))
    return {
      reason: "replacement_not_pending",
      recovery: "reconnect",
      message: "Start a new Gmail reconnect. This request is no longer current.",
    };
  const replacement = await activeOwnedAccount(ctx, access, replacementId);
  if (replacement?.toolkit !== "gmail")
    return {
      reason: "replacement_unavailable",
      recovery: "reconnect",
      message: "The new Gmail connection is unavailable. Reconnect and try again.",
    };
  const read = async (account: Record<string, unknown>, endpoint: string) => {
    const result = await request(ctx, access.key, "/tools/execute/proxy", {
      connected_account_id: account.id,
      user_id: account.user_id,
      method: "GET",
      endpoint,
    });
    const data = result.data as Record<string, unknown> | undefined;
    const details = (data?.error as { details?: unknown } | undefined)?.details;
    const insufficient =
      result.status === 403 &&
      Array.isArray(details) &&
      details.some((detail) => detail?.reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT");
    return { status: result.status, data, insufficient };
  };
  const profile = "https://www.googleapis.com/oauth2/v2/userinfo?fields=id";
  const [before, after] = await Promise.all([read(original, profile), read(replacement.account, profile)]);
  const originalId = before.data?.id;
  const newId = after.data?.id;
  const originalKnown = before.status === 200 && typeof originalId === "string" && originalId.trim();
  if (!originalKnown || after.status !== 200 || typeof newId !== "string" || !newId.trim()) {
    const reconnect = Boolean(originalKnown) && (after.status === 401 || after.insufficient);
    let message = "Could not verify the new Google account. Both connections were kept. Try again.";
    const recovery = reconnect ? "reconnect" : "retry";
    const originalDenied = before.status === 401 || before.insufficient;
    if (originalDenied)
      message =
        "The original Google account no longer allows verification. Both connections were kept. Restore access or disconnect the original manually.";
    else if (!originalKnown)
      message = "Could not verify the original Google account. Both connections were kept. Try again.";
    else if (reconnect) message = "Could not verify the new Google account. Reconnect and try again.";
    return {
      reason: originalDenied ? "original_access_denied" : "identity_unavailable",
      recovery: originalDenied ? "manual" : recovery,
      originalStatus: Number(before.status),
      replacementStatus: Number(after.status),
      message,
    };
  }
  if (originalId !== newId)
    return {
      reason: "identity_mismatch",
      recovery: "reconnect",
      message: "Both connections were kept. Reconnect with the same Google account.",
    };
  const inbox = await read(
    replacement.account,
    "https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=1&q=in%3Ainbox&fields=resultSizeEstimate",
  );
  if (inbox.status !== 200) {
    let message = "Could not check the new Gmail inbox. Both connections were kept. Try again.";
    if (inbox.insufficient) message = "Both connections were kept. Reconnect and allow Gmail inbox access.";
    else if (inbox.status === 401) message = "Both connections were kept. Reconnect to sign in to Gmail again.";
    return {
      reason: "inbox_unavailable",
      status: Number(inbox.status),
      recovery: inbox.insufficient || inbox.status === 401 ? "reconnect" : "retry",
      message,
    };
  }
  const count = inbox.data?.resultSizeEstimate;
  return typeof count === "number" && Number.isSafeInteger(count) && count >= 0
    ? null
    : {
        reason: "invalid_inbox_count",
        recovery: "retry",
        message: "Could not verify Gmail inbox access. Both connections were kept. Try again.",
      };
}
