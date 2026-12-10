import type { SurfaceCache } from "../../surface-cache/types.ts";
import type { LoopItem } from "../types.ts";
import { slackConversationOf } from "../sources/slack.ts";
import { compareTs } from "../../surfaces/context-window.ts";

export type ActivityProbe = (owner: string, items: LoopItem[]) => Promise<Set<string>>;

export function mirrorActivity(
  cache: Pick<SurfaceCache, "activeThreads" | "readMessages">,
  slackUserOf: (owner: string) => Promise<string | undefined>,
): ActivityProbe {
  return async (owner, items) => {
    const byChannel = new Map<string, Array<{ id: string; threadTs: string; seen: string }>>();
    for (const item of items) {
      const target = slackConversationOf(item);
      const seen = item.verdict?.lastSeenTs;
      if (!target?.threadTs || !seen) continue;
      byChannel.set(target.channelId, [
        ...(byChannel.get(target.channelId) ?? []),
        { id: item.id, threadTs: target.threadTs, seen },
      ]);
    }
    const moved = new Set<string>();
    if (!byChannel.size) return moved;
    const ownerId = await slackUserOf(owner);
    if (!ownerId) return moved;
    for (const [container, threads] of byChannel) {
      const latest = new Map(
        (await cache.activeThreads({ container, limit: 500 })).map((thread) => [thread.sub, thread.lastTs]),
      );
      for (const thread of threads) {
        const lastTs = latest.get(thread.threadTs);
        if (lastTs === undefined || compareTs({ ts: lastTs }, { ts: thread.seen }) <= 0) continue;
        const since = await cache.readMessages(container, {
          sub: thread.threadTs,
          after: thread.seen,
          noFallback: true,
        });
        if (since.some((message) => message.authorId !== ownerId)) moved.add(thread.id);
      }
    }
    return moved;
  };
}
