import { sendJson } from "../../http.ts";
import { authorizeAdmin, orgScope } from "../shared.ts";
import { tenantOf, type ApiCtx } from "../route.ts";
import { errMessage } from "../../../util/errors.ts";
import { workspaceSlackBotToken } from "../../../slack/web-client.ts";
import emojiData from "emoji-datasource/emoji.json" with { type: "json" };

type StandardEmojiEntry = [name: string, char: string, category: string];
let standardEmojiCache: StandardEmojiEntry[] | undefined;
function standardEmoji(): StandardEmojiEntry[] {
  if (!standardEmojiCache) {
    standardEmojiCache = [...emojiData]
      .filter((e) => e.category !== "Component" && e.unified)
      .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))
      .map((e) => [
        e.short_name,
        String.fromCodePoint(...e.unified.split("-").map((h) => parseInt(h, 16))),
        e.category,
      ]);
  }
  return standardEmojiCache;
}

export async function getSlackEmojiList(ctx: ApiCtx): Promise<void> {
  const scope = orgScope(ctx.deps);
  const actor = await authorizeAdmin(ctx, scope);
  if (!actor) return;
  const botToken = await workspaceSlackBotToken(ctx.deps, tenantOf(ctx).id);
  if (!botToken) {
    const cached = await ctx.deps.config.getSlackEmojiCatalogDurable(scope);
    if (cached && Object.keys(cached.emoji).length) {
      return sendJson(ctx.res, 200, { emoji: cached.emoji, standard: standardEmoji() });
    }
    return sendJson(ctx.res, 404, { error: "not_configured" });
  }
  const doFetch = ctx.deps.slackInstallationFetch ?? fetch;
  try {
    const res = await doFetch("https://slack.com/api/emoji.list", {
      method: "POST",
      headers: { authorization: `Bearer ${botToken}`, "content-type": "application/x-www-form-urlencoded" },
    });
    const data = (await res.json()) as { ok?: boolean; error?: string; emoji?: Record<string, string> };
    if (!data.ok) return sendJson(ctx.res, 502, { error: "slack_error", message: data.error ?? "unknown" });
    const emoji: Record<string, string> = {};
    for (const [name, url] of Object.entries(data.emoji ?? {})) {
      if (typeof url === "string" && url.startsWith("alias:")) continue;
      emoji[name] = url;
    }
    return sendJson(ctx.res, 200, { emoji, standard: standardEmoji() });
  } catch (error) {
    return sendJson(ctx.res, 502, { error: "slack_unreachable", message: errMessage(error) });
  }
}
