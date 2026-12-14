import type { SurfaceCache } from "../../surface-cache/types.ts";
import type { LoopItem } from "../types.ts";
import { slackConversationOf } from "../sources/slack.ts";

export type ActivityProbe = (owner: string, items: LoopItem[]) => Promise<Set<string>>;

export function mirrorActivity(
  cache: Pick<SurfaceCache, "repliedSince">,
  slackUserOf: (owner: string) => Promise<string | undefined>,
): ActivityProbe {
  return async (owner, items) => {
    const threads = items.flatMap((item) => {
      const target = slackConversationOf(item);
      const after = item.verdict?.lastSeenTs;
      return target?.threadTs && after
        ? [{ id: item.id, container: target.channelId, sub: target.threadTs, after }]
        : [];
    });
    const ownerId = threads.length ? await slackUserOf(owner) : undefined;
    if (!ownerId) return new Set();
    const replied = new Set(
      (await cache.repliedSince(threads, { excludeAuthor: ownerId })).map(
        (thread) => `${thread.container}:${thread.sub}`,
      ),
    );
    return new Set(
      threads.filter((thread) => replied.has(`${thread.container}:${thread.sub}`)).map((thread) => thread.id),
    );
  };
}
