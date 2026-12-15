import { GENERIC_CHAT, genericChatMessageId, parseGenericChatAccount } from "../../surfaces/generic-chat/protocol.ts";
import type { AttestingTurn } from "../../directory/person.ts";
import type { OrchestratorInput } from "./types.ts";

export function privateMcpSource({
  input,
  ownsConversation,
}: {
  input: Pick<OrchestratorInput, "origin" | "surface" | "surfaceOrigin" | "approval">;
  ownsConversation: boolean;
}): AttestingTurn["privateTurn"] {
  if (!ownsConversation || input.approval || input.origin.kind !== "human" || !input.origin.id) return undefined;
  if (input.surface === "web") return { id: input.origin.id };

  const author = input.surfaceOrigin?.author;
  const messageTs = input.origin.messageTs;
  if (input.surface !== GENERIC_CHAT || !author?.account || !messageTs) return undefined;
  const source = parseGenericChatAccount(author.account);
  if (!source) return undefined;
  return {
    id: input.origin.id,
    externalMessageId: genericChatMessageId(messageTs),
    externalOrigin: source.origin,
    externalAccount: source.id,
    externalActor: author.id,
  };
}
