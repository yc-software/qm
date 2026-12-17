import { parseMessageList } from "./payloads.ts";
import { swallowAs } from "../util/errors.ts";
import { sleep } from "../util/async.ts";

const UNFURL_WAIT_MS = 1_500;
const EDIT_MEMORY_MS = 30_000;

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

function unfurledLinks(message: { attachments?: unknown }): Set<string | undefined> {
  const attachments = Array.isArray(message.attachments) ? (message.attachments as Record<string, unknown>[]) : [];
  const keys = attachments.flatMap((a) => [messageLinkKey(a?.from_url), messageLinkKey(a?.original_url)]);
  return new Set(keys.filter(Boolean));
}

function missingSlackUnfurls(message: { blocks?: unknown; attachments?: unknown }): boolean {
  const unfurled = unfurledLinks(message);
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
  const edits = new Map<
    string,
    { edit: Promise<Record<string, unknown>>; deliver(m: Record<string, unknown>): void }
  >();
  const slot = (key: string) => {
    let entry = edits.get(key);
    if (!entry) {
      let deliver!: (m: Record<string, unknown>) => void;
      const edit = new Promise<Record<string, unknown>>((resolve) => (deliver = resolve));
      entry = { edit, deliver };
      edits.set(key, entry);
      setTimeout(() => edits.delete(key), EDIT_MEMORY_MS).unref?.();
    }
    return entry;
  };

  return {
    delivered(channel: string, message: { ts?: string; attachments?: unknown }): void {
      if (!message.ts || !unfurledLinks(message).size) return;
      slot(`${channel}:${message.ts}`).deliver(message as Record<string, unknown>);
    },

    async withUnfurls<T extends Message>(client: any, m: T, receivedAt: number): Promise<T> {
      if (!m.channel || !m.ts || !missingSlackUnfurls(m)) return m;
      const remaining = Math.max(0, receivedAt + waitMs - performance.now());
      const edited = await Promise.race([slot(`${m.channel}:${m.ts}`).edit, sleep(remaining).then(() => undefined)]);
      const latest = edited ?? (await fetchMessage(client, m).catch(swallowAs("slack: unfurl refetch", undefined)));
      if (!latest || missingSlackUnfurls({ ...m, attachments: latest.attachments }))
        console.error(
          `[slack-plugin] Slack message link not unfurled ch=${m.channel} ts=${m.ts}; turn runs without it`,
        );
      return latest?.attachments ? { ...m, attachments: latest.attachments } : m;
    },
  };
}
