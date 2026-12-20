import { botFirstEnabled } from "../../sessions/main-chat.ts";
import type { ChannelPost } from "../../sessions/session-store.ts";
import { tenantOf, type ApiCtx } from "./route.ts";

type WithPost<T> = T & { post?: ChannelPost };

export async function withChannelPosts<T extends { id: string }>(
  ctx: ApiCtx,
  principalId: string,
  rows: T[],
  pinned: T[] | undefined,
): Promise<[WithPost<T>[], WithPost<T>[] | undefined]> {
  const params = ctx.url.searchParams;
  if (
    params.get("posts") !== "1" ||
    !params.get("scope") ||
    !(await botFirstEnabled(ctx.deps.featureFlags, principalId))
  )
    return [rows, pinned];
  const ids = [...rows, ...(pinned ?? [])].map((row) => row.id);
  const posts = await ctx.deps.sessions.channelPosts(tenantOf(ctx), ids, principalId);
  const attach = (list: T[]) =>
    list.map((row) => {
      const post = posts.get(row.id);
      return post ? { ...row, post } : row;
    });
  return [attach(rows), pinned && attach(pinned)];
}
