import { z } from "zod";
import { trimTrailingSlashes } from "../../util/text.ts";
import { header, postJson, schemaMismatch, type MessagingProvider } from "./provider.ts";

const DEFAULT_URL = "https://a.loopmessage.com";
const LINE = "loopmessage";

const event = z.object({
  event: z.string(),
  webhook_id: z.string().min(1),
  message_id: z.string().min(1).optional(),
  contact: z.string().min(1).optional(),
  text: z.string().optional(),
  group: z.unknown().optional(),
});

export function loopMessageProvider(config: { url?: string; apiKey: string }): MessagingProvider {
  const base = trimTrailingSlashes(config.url ?? DEFAULT_URL);
  return {
    presentedSecret: ({ headers }) => header(headers, "authorization"),
    inbound(body) {
      const parsed = event.safeParse(body);
      if (!parsed.success) return schemaMismatch("LoopMessage", parsed.error);
      const e = parsed.data;
      if (e.event !== "message_inbound") return `a ${e.event} event`;
      if (e.group) return "a group chat";
      if (!e.contact || !e.text?.trim()) return "no sender or text";
      return { id: e.message_id ?? e.webhook_id, line: LINE, chat: e.contact, sender: e.contact, text: e.text };
    },
    send: ({ chat }, text) =>
      postJson(`${base}/api/v1/message/send/`, { authorization: config.apiKey }, { contact: chat, text }),
  };
}
