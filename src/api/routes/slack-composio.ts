import { createExactSecretValueMasker } from "../../security/secret-masking.ts";
import { redactSecrets } from "../../../plugins/chassis/src/redact-secrets.ts";
import { errMessage, swallow } from "../../util/errors.ts";
import { personIds, samePerson } from "../../directory/person.ts";
import { activeOwnedAccount, credential, request as composioRequest } from "./composio.ts";
import type { ApiCtx } from "./route.ts";

const DEAD_LINK_ERRORS = new Set(["invalid_auth", "not_authed", "token_revoked", "token_expired", "account_inactive"]);

export async function hasSlackAccount(ctx: ApiCtx, principal = ctx.actor!.p): Promise<boolean> {
  for (const id of personIds(principal)) {
    const record = await ctx.deps.slackAccounts.get(id);
    if (record && samePerson(record.memberId, principal)) return true;
  }
  return false;
}

export async function composioSlackConnection(ctx: ApiCtx) {
  const access = await credential(ctx);
  if (!access) return undefined;
  const masked = <T>(work: Promise<T>): Promise<T> =>
    work.catch((error: unknown) => {
      throw new Error(createExactSecretValueMasker([access.key])(redactSecrets(errMessage(error))));
    });
  const request: typeof composioRequest = (...args) => masked(composioRequest(...args));
  for (const id of personIds(access.principal)) {
    const record = await ctx.deps.slackAccounts.get(id);
    if (!record || !samePerson(record.memberId, access.principal)) continue;
    if ((await masked(activeOwnedAccount(ctx, access, record.accountId)))?.toolkit !== "slack") continue;
    const proxy = async (method: string, payload?: Record<string, unknown>) => {
      const result = await request(ctx, access.key, "/tools/execute/proxy", {
        connected_account_id: record.accountId,
        endpoint: `https://slack.com/api/${method}`,
        method: method === "chat.postMessage" ? "POST" : "GET",
        ...(method === "chat.postMessage"
          ? { body: payload, parameters: [{ name: "Content-Type", value: "application/json", in: "header" }] }
          : {
              parameters: Object.entries(payload ?? {}).map(([name, value]) => ({
                name,
                value: String(value),
                in: "query",
              })),
            }),
      });
      return result.data as
        { ok?: boolean; bot_id?: string; user_id?: string; team_id?: string; ts?: string; error?: string } | undefined;
    };
    const identity = await proxy("auth.test");
    if (identity && !identity.ok && !DEAD_LINK_ERRORS.has(identity.error ?? ""))
      throw new Error(`Slack auth.test failed: ${identity.error ?? "no error code"}`);
    const installation = await ctx.deps.slackInstallation.get();
    if (
      !identity?.ok ||
      identity.bot_id ||
      identity.user_id !== record.userId ||
      identity.team_id !== record.teamId ||
      (installation?.teamId && identity.team_id !== installation.teamId)
    ) {
      swallow("composio: slack identity", new Error(identity?.error ?? "Slack identity does not match the saved link"));
      continue;
    }
    return { call: proxy, user: record.user, workspace: record.workspace };
  }
  return null;
}
