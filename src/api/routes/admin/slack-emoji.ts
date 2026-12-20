import { sendJson } from "../../http.ts";
import { authorizeAdmin, orgScope } from "../shared.ts";
import type { ApiCtx } from "../route.ts";
import { STANDARD_EMOJI } from "../../../slack/emoji-map.ts";

export async function getSlackEmojiList(ctx: ApiCtx): Promise<void> {
  const scope = orgScope(ctx.deps);
  if (!(await authorizeAdmin(ctx, scope))) return;
  const catalog = await ctx.deps.config.getSlackEmojiCatalogDurable(scope);
  if (!catalog) return sendJson(ctx.res, 404, { error: "not_configured" });
  return sendJson(ctx.res, 200, { emoji: catalog.emoji, standard: STANDARD_EMOJI });
}
