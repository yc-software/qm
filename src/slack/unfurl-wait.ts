import { findMessageAt } from "./history.ts";
import { ACK_CAP_MS } from "./deferred-ack.ts";
import { swallowAs } from "../util/errors.ts";
import { sleep, withTimeout } from "../util/async.ts";

const UNFURL_WAIT_MS = ACK_CAP_MS - 1_000;
const REFETCH_DEADLINE_MS = ACK_CAP_MS - 500;
const EDIT_MEMORY_MS = 10 * ACK_CAP_MS;

type Message = {
  channel: string;
  ts: string;
  thread_ts?: string;
  bot_id?: string;
  blocks?: unknown;
  attachments?: unknown;
};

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
  const { type, url, elements } = node as Record<string, unknown>;
  if (type === "rich_text_preformatted") return [];
  const key = type === "link" || type === "message_mention" ? messageLinkKey(url) : undefined;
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

export function createUnfurlWaiter() {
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
      if (!m.channel || !m.ts || m.bot_id || !missingSlackUnfurls(m)) return m;
      const sincePost = Date.now() - Number(m.ts) * 1000;
      const remaining = Math.max(
        0,
        Math.min(receivedAt + UNFURL_WAIT_MS - performance.now(), UNFURL_WAIT_MS - sincePost),
      );
      const edited = await Promise.race([slot(`${m.channel}:${m.ts}`).edit, sleep(remaining).then(() => undefined)]);
      const threadTs = m.thread_ts && m.thread_ts !== m.ts ? m.thread_ts : undefined;
      const refetchMs = Math.max(0, receivedAt + REFETCH_DEADLINE_MS - performance.now());
      const latest =
        edited ??
        (await withTimeout(
          () => findMessageAt(client, m.channel, m.ts, threadTs) as Promise<Record<string, unknown> | undefined>,
          refetchMs,
          "slack: unfurl refetch",
        ).catch(swallowAs("slack: unfurl refetch", undefined)));
      let source = "edit";
      if (!edited) source = latest ? "refetch" : "refetch-miss";
      if (!latest || missingSlackUnfurls({ ...m, attachments: latest.attachments }))
        console.error(
          `[slack-plugin] Slack message link not unfurled ch=${m.channel} ts=${m.ts} via=${source}; turn runs without it`,
        );
      return latest?.attachments ? { ...m, attachments: latest.attachments } : m;
    },
  };
}
