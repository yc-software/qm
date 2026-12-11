import type { DeliveryStore } from "../../delivery/delivery-store.ts";
import { reachEnqueue } from "../../reach/reach.ts";
import type { ActorAssertion } from "../../types.ts";
import { NON_WEB_PATHS, type Surface, type SurfacePromptHints } from "../contract.ts";
import type { SurfaceCache } from "../../surface-cache/types.ts";
import {
  GENERIC_CHAT,
  genericChatContainer,
  genericChatMessageIdSchema,
  genericChatMessageId,
  genericChatRef,
  parseGenericChatAccount,
  parseGenericChatRef,
  type GenericChatUser,
} from "./protocol.ts";

const DEFAULT_LABEL = "Generic chat";

const DEFAULT_PROMPT_HINTS: SurfacePromptHints = {
  mentionSyntax:
    "To @-mention someone here, write `@` followed by their name exactly as it appears in the chat roster, e.g. `@Jane Doe`.",
  linkSyntax: `Use Markdown links: \`[label](https://example.com)\`. This chat shows ordinary Markdown, not web cards, so ${NON_WEB_PATHS}. People read it in a narrow chat pane, often on a phone, where wide tables break, so prefer short, compact lists where appropriate.`,
  autonomousStyle: `You're in a group chat: keep each posted message to at most two sentences unless asked for more. You see only a recent window here; use the \`${GENERIC_CHAT}\` tool's read actions (or \`POST $AGENT_API_URL/v1/surface-context\`) to reach further back.`,
  conversationStyle:
    "- This is a group chat: keep each reply to a couple of sentences unless they ask for more.\n- Each chat or thread is its own session, so `history` only searches this one. If someone refers to something you can't find here (an earlier request, a file, a brief), read the chat history with `POST $AGENT_API_URL/v1/surface-context` (no body reads this conversation; use `before`/`match` to page) before asking them to repeat it.",
};

export function genericChatPrincipal(user: GenericChatUser, internal: boolean): ActorAssertion {
  const email = user.email?.trim().toLowerCase();
  const name = user.name?.trim();
  return {
    externalId: email?.includes("@") ? email : `${GENERIC_CHAT}:${user.id}`,
    ...(internal && email?.includes("@") ? {} : { isExternalGuest: true }),
    ...(user.bot ? { isBot: true } : {}),
    ...(name ? { displayName: name } : {}),
  };
}

export function createGenericChatSurface(deps: {
  deliveries: DeliveryStore;
  surfaceCache: Pick<SurfaceCache, "readMessages">;
  label?: string;
  mark?: string;
  url?: string;
}): Surface<null> {
  const hostOrigin = deps.url ? new URL(deps.url).origin : undefined;
  return {
    kind: GENERIC_CHAT,
    label: deps.label ?? DEFAULT_LABEL,
    ...(deps.mark ? { mark: deps.mark } : {}),
    capabilities: {
      mirrored: true,
      liveReplies: false,
      nativeActor: true,
      externalParticipants: false,
      textOnly: true,
    },
    promptHints: DEFAULT_PROMPT_HINTS,
    async post(ref, message, idempotencyKey) {
      if (idempotencyKey.startsWith("run:"))
        throw new Error(`generic-chat surface post: reserved idempotency key ${idempotencyKey}`);
      await reachEnqueue({
        deliveries: deps.deliveries,
        destination: {
          type: GENERIC_CHAT,
          target: genericChatRef({
            account: ref.account,
            kind: ref.kind === "dm" ? "dm" : "group",
            chat: ref.container,
            ...(ref.thread ? { thread: ref.thread } : {}),
          }),
        },
        text: message.text,
        ...(message.attachments ? { attachments: message.attachments } : {}),
        idempotencyKey,
        provenance: message.provenance,
      });
    },
    async threadTarget(target, threadTs) {
      const ref = parseGenericChatRef(target);
      const id = genericChatMessageId(threadTs);
      if (!ref || !genericChatMessageIdSchema.safeParse(id).success)
        throw new Error(`can't reply under ${threadTs} in ${target}`);
      const [parent] = await deps.surfaceCache.readMessages(genericChatContainer(target), {
        surface: GENERIC_CHAT,
        timestamps: [threadTs],
        limit: 1,
        noFallback: true,
      });
      return genericChatRef({ ...ref, thread: parent?.sub ?? id });
    },
    sourceMessageId(threadRef, messageTs) {
      const ref = parseGenericChatRef(threadRef);
      const origin = ref && parseGenericChatAccount(ref.account)?.origin;
      if (ref?.kind !== "dm" || (origin && origin !== hostOrigin)) return undefined;
      return genericChatMessageId(messageTs);
    },
    containerOf: genericChatContainer,
    principalFor: (user) => user.principal,
    mention: (user) => `@${user.principal.displayName ?? user.id}`,
    native: () => null,
  };
}
