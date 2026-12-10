import type { SurfaceCache } from "../../surface-cache/types.ts";
import type { LoopItem } from "../types.ts";
import { isObj } from "../sources/adapter.ts";
import { slackConversationOf } from "../sources/slack.ts";

export type ActivityProbe = (items: LoopItem[]) => Promise<Set<string>>;

const PROBE_CONCURRENCY = 8;

export function mirrorActivity(cache: Pick<SurfaceCache, "readMessages">): ActivityProbe {
  async function moved(item: LoopItem): Promise<boolean> {
    const slack = isObj(item.sourcePayload?.slack) ? item.sourcePayload.slack : undefined;
    const target = slackConversationOf(item);
    const seen = item.verdict?.lastSeenTs;
    if (!target?.threadTs || !seen || slack?.isDirectMessage === true) return false;
    const newer = await cache.readMessages(target.channelId, {
      sub: target.threadTs,
      after: seen,
      limit: 1,
      noFallback: true,
    });
    return newer.length > 0;
  }

  return async (items) => {
    const found = new Set<string>();
    for (let index = 0; index < items.length; index += PROBE_CONCURRENCY)
      await Promise.all(
        items.slice(index, index + PROBE_CONCURRENCY).map(async (item) => {
          if (await moved(item)) found.add(item.id);
        }),
      );
    return found;
  };
}
