import { z } from "zod";
import { trimTrailingSlashes } from "../../util/text.ts";
import { postJson, schemaMismatch, type MessagingProvider } from "./provider.ts";

const LINE = "bluebubbles";

const event = z.object({
  type: z.string(),
  data: z.object({
    guid: z.string().min(1),
    text: z.string().nullish(),
    isFromMe: z.boolean(),
    associatedMessageGuid: z.string().nullish(),
    handle: z.object({ address: z.string().min(1) }).nullish(),
    chats: z.array(z.object({ guid: z.string().min(1) })).default([]),
  }),
});

export function blueBubblesProvider(config: { url: string; password: string }): MessagingProvider {
  const base = trimTrailingSlashes(config.url);
  return {
    presentedSecret: ({ url }) => url.searchParams.get("token") ?? undefined,
    inbound(body) {
      const parsed = event.safeParse(body);
      if (!parsed.success) return schemaMismatch("BlueBubbles", parsed.error);
      const { type, data } = parsed.data;
      if (type !== "new-message") return `a ${type} event`;
      if (data.isFromMe) return "the line's own message";
      if (data.associatedMessageGuid) return "a tapback";
      const [chat, ...more] = data.chats;
      if (!chat || more.length || !chat.guid.includes(";-;")) return "not a one-to-one chat";
      if (!data.handle || !data.text?.trim()) return "no sender or text";
      return { id: data.guid, line: LINE, chat: chat.guid, sender: data.handle.address, text: data.text };
    },
    send: ({ chat }, text, idempotencyKey) =>
      postJson(
        `${base}/api/v1/message/text?password=${encodeURIComponent(config.password)}`,
        {},
        { chatGuid: chat, tempGuid: idempotencyKey, message: text, method: "apple-script" },
      ),
  };
}
