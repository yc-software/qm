import { tenantSettings } from "../../tenants/settings.ts";
import type { App } from "../../api/app-types.ts";
import { withoutGuestNamespace } from "../../resolution/guest-audience.ts";
import type { IngestEvent } from "../../surface-cache/types.ts";
import type { SurfaceAction } from "../contract.ts";
import type { GenericChatClient, GenericChatNativeFile } from "./client.ts";
import {
  GENERIC_CHAT,
  chatContainer,
  findMessage,
  genericChatAction,
  genericChatMessageId,
  genericChatTs,
  parseGenericChatRef,
  type GenericChatRef,
} from "./protocol.ts";

const SELF_AUTHOR = "self";

export interface GenericChatMessages {
  client: GenericChatClient;
  app: Pick<App, "ingestSurfaceEvents" | "readSurfaceMessages">;
  now?: () => number;
}

type GenericChatWhere = Pick<GenericChatRef, "surface" | "account" | "kind" | "chat" | "thread">;

function ownPost(deps: GenericChatMessages, container: string, messageId: string) {
  return findMessage(
    { readMessages: (target, opts) => deps.app.readSurfaceMessages(target, opts) },
    deps.client.surface,
    container,
    messageId,
    { self: true, includeDeleted: true },
  );
}

export async function hasGenericChatReply(app: Pick<App, "readSurfaceMessages">, threadRef: string, messageId: string) {
  const ref = parseGenericChatRef(GENERIC_CHAT, withoutGuestNamespace(threadRef));
  if (!ref) return false;
  const post = await findMessage(
    { readMessages: (target, opts) => app.readSurfaceMessages(target, { ...opts, sub: ref.thread ?? null }) },
    GENERIC_CHAT,
    chatContainer(ref),
    messageId,
    { self: true },
  );
  return post !== undefined;
}

function ownEvent(client: GenericChatClient, where: GenericChatWhere, ts: string, createdAt: number): IngestEvent {
  return {
    surface: client.surface,
    container: chatContainer(where),
    ts,
    self: true,
    bot: true,
    handled: true,
    createdAt,
    ...(where.kind === "group" && !client.groupsAreExternal && tenantSettings().allowGuestActions
      ? { membersObservedAt: null }
      : {}),
  };
}

async function recordChange(
  deps: GenericChatMessages,
  where: GenericChatWhere,
  messageId: string,
  change: Pick<IngestEvent, "text" | "editedAt" | "deleted">,
): Promise<void> {
  const container = chatContainer(where);
  const own = await ownPost(deps, container, messageId);
  if (own)
    await deps.app.ingestSurfaceEvents(
      [{ ...ownEvent(deps.client, where, own.ts, own.createdAt), ...change }],
      deps.client.surface,
    );
}

export async function postGenericChatMessage(
  deps: GenericChatMessages,
  where: GenericChatRef,
  message: {
    text: string;
    idempotencyKey: string | undefined;
    fileIds?: readonly string[];
    files?: readonly GenericChatNativeFile[];
    actions?: readonly SurfaceAction[];
    recipientUserId?: string;
  },
): Promise<string | undefined> {
  const parsed = await deps.client.post(where.account, {
    client_message_id: message.idempotencyKey,
    chat_id: where.chat,
    ...(where.thread && !message.recipientUserId ? { thread_id: where.thread } : {}),
    body: message.text,
    ...(message.files?.length ? { files: message.files } : {}),
    ...(message.fileIds?.length ? { file_ids: message.fileIds } : {}),
    ...(message.actions?.length ? { actions: message.actions.map(genericChatAction) } : {}),
    ...(message.recipientUserId ? { recipient_user_id: message.recipientUserId } : {}),
  });
  if (typeof parsed.message_id !== "string" && typeof parsed.message_id !== "number") return undefined;
  const messageId = String(parsed.message_id);
  const container = chatContainer(where);
  const known = await ownPost(deps, container, messageId);
  if (known) return known.ts;
  const at = (deps.now ?? Date.now)();
  const ts = genericChatTs(new Date(at).toISOString(), messageId);
  if (message.recipientUserId) return ts;
  await deps.app.ingestSurfaceEvents(
    [
      {
        ...ownEvent(deps.client, where, ts, at),
        sub: where.thread ?? null,
        authorId: SELF_AUTHOR,
        text: message.text,
      },
    ],
    deps.client.surface,
  );
  return ts;
}

export async function editGenericChatMessage(
  deps: GenericChatMessages,
  where: GenericChatWhere,
  ref: string,
  text: string,
  actions?: readonly SurfaceAction[],
): Promise<void> {
  const messageId = genericChatMessageId(ref);
  await deps.client.update(where.account, {
    chat_id: where.chat,
    message_id: messageId,
    ...(where.thread ? { thread_id: where.thread } : {}),
    body: text,
    ...(actions ? { actions: actions.map(genericChatAction) } : {}),
  });
  await recordChange(deps, where, messageId, { text, editedAt: (deps.now ?? Date.now)() });
}

export async function deleteGenericChatMessage(
  deps: GenericChatMessages,
  where: GenericChatWhere,
  ref: string,
): Promise<void> {
  const messageId = genericChatMessageId(ref);
  await deps.client.delete(where.account, {
    chat_id: where.chat,
    message_id: messageId,
    ...(where.thread ? { thread_id: where.thread } : {}),
  });
  await recordChange(deps, where, messageId, { deleted: true });
}

export async function setGenericChatTyping(
  client: GenericChatClient,
  where: Pick<GenericChatRef, "account" | "chat" | "thread">,
  on: boolean,
): Promise<void> {
  await client.typing(where.account, {
    chat_id: where.chat,
    ...(where.thread ? { thread_id: where.thread } : {}),
    typing: on,
  });
}
