import { z } from "zod";
import { trimTrailingSlashes } from "../../util/text.ts";
import { header, postJson, schemaMismatch, type MessagingProvider } from "./provider.ts";

const DEFAULT_URL = "https://api.sendblue.com";

const message = z.object({
  content: z.string().nullish(),
  is_outbound: z.boolean(),
  message_handle: z.string().min(1),
  from_number: z.string().min(1),
  sendblue_number: z.string().min(1),
  group_id: z.string().nullish(),
});

export function sendblueProvider(config: { url?: string; apiKey: string; apiSecret: string }): MessagingProvider {
  const base = trimTrailingSlashes(config.url ?? DEFAULT_URL);
  return {
    presentedSecret: ({ headers }) => header(headers, "sb-signing-secret"),
    inbound(body) {
      const parsed = message.safeParse(body);
      if (!parsed.success) return schemaMismatch("Sendblue", parsed.error);
      const m = parsed.data;
      if (m.is_outbound) return "an outbound status update";
      if (m.group_id) return "a group chat";
      if (!m.content?.trim()) return "no text";
      return {
        id: m.message_handle,
        line: m.sendblue_number,
        chat: m.from_number,
        sender: m.from_number,
        text: m.content,
      };
    },
    send: ({ line, chat }, text) =>
      postJson(
        `${base}/api/send-message`,
        { "sb-api-key-id": config.apiKey, "sb-api-secret-key": config.apiSecret },
        { number: chat, from_number: line, content: text },
      ),
  };
}
