import { parseMessageList } from "./payloads.ts";
import { swallowAs } from "../util/errors.ts";

const UNFURL_WAIT_MS = 3_000;

type Message = { channel: string; ts: string; thread_ts?: string; blocks?: unknown; attachments?: unknown };

function messageLinkKey(url: unknown): string | undefined {
  if (typeof url !== "string" || !URL.canParse(url)) return undefined;
  const { hostname, pathname } = new URL(url);
  const [, archives, channel, ts] = pathname.split("/");
  if (!hostname.endsWith(".slack.com") || archives !== "archives" || !channel || !ts?.startsWith("p")) return undefined;
  return `${channel}/${ts}`;
}

function linkedMessages(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(linkedMessages);
  if (!node || typeof node !== "object") return [];
  const { url, elements } = node as Record<string, unknown>;
  const key = messageLinkKey(url);
  return [...(key ? [key] : []), ...linkedMessages(elements)];
}

function missingSlackUnfurls(message: { blocks?: unknown; attachments?: unknown }): boolean {
  const attachments = Array.isArray(message.attachments) ? (message.attachments as Record<string, unknown>[]) : [];
  const unfurled = new Set(attachments.flatMap((a) => [messageLinkKey(a?.from_url), messageLinkKey(a?.original_url)]));
  return linkedMessages(message.blocks).some((key) => !unfurled.has(key));
}

async function fetchMessage(client: any, m: Message): Promise<Record<string, unknown> | undefined> {
  const window = { oldest: m.ts, latest: m.ts, inclusive: true, limit: 2 };
  const res =
    m.thread_ts && m.thread_ts !== m.ts
      ? await client.conversations.replies({ channel: m.channel, ts: m.thread_ts, ...window })
      : await client.conversations.history({ channel: m.channel, ...window });
  return parseMessageList(res).messages.find((x) => x.ts === m.ts) as Record<string, unknown> | undefined;
}

export function createUnfurlWaiter(opts: { waitMs?: number } = {}) {
  const waitMs = opts.waitMs ?? UNFURL_WAIT_MS;
  const waiting = new Map<string, (message: Record<string, unknown>) => void>();

  return {
    delivered(channel: string, message: { ts?: string; attachments?: unknown }): void {
      if (!message.ts || !Array.isArray(message.attachments) || !message.attachments.length) return;
      waiting.get(`${channel}:${message.ts}`)?.(message as Record<string, unknown>);
    },

    async withUnfurls<T extends Message>(client: any, m: T): Promise<T> {
      if (!m.channel || !m.ts || !missingSlackUnfurls(m)) return m;
      const key = `${m.channel}:${m.ts}`;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const edited = await new Promise<Record<string, unknown> | undefined>((resolve) => {
        waiting.set(key, resolve);
        timer = setTimeout(() => resolve(undefined), waitMs);
      }).finally(() => {
        clearTimeout(timer);
        waiting.delete(key);
      });
      const latest = edited ?? (await fetchMessage(client, m).catch(swallowAs("slack: unfurl refetch", undefined)));
      return latest?.attachments ? { ...m, attachments: latest.attachments } : m;
    },
  };
}
