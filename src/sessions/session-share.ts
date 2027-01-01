import { isAgentReply, isHidden, isOverheard, isUserItem, typedBy, type Item } from "./items.ts";
import type { DurableMap } from "../persistence/durable-map.ts";

export interface SharedAttachment {
  id: string;
  name: string;
  mimetype: string;
  sizeBytes: number;
}

export interface SharedMessage {
  role: "user" | "assistant";
  text: string;
  attachments?: SharedAttachment[];
}

export interface SessionShare {
  token: string;
  sessionId: string;
  audience: "internal" | "external";
  createdBy: string;
  createdAt: number;
  messages: SharedMessage[];
  files: Array<SharedAttachment & { blobKey: string }>;
}

export type SessionShareStore = DurableMap<SessionShare>;

interface ProjectedMessage {
  turnId?: string;
  createdAt: number;
  role: "user" | "assistant";
  text: string;
  speakerId?: string;
  attachmentIds?: string[];
}

export function attachmentIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((file) =>
    file && typeof file === "object" && typeof file.artifactId === "string" ? [file.artifactId] : [],
  );
}

export function sharedMessages(items: Item[], deliveredAttachments?: ReadonlyMap<number, string[]>) {
  return visibleMessages(items, deliveredAttachments).map(
    ({ turnId: _turnId, createdAt: _createdAt, speakerId: _speakerId, ...message }) => message,
  );
}

export function visibleMessages(items: Item[], deliveredAttachments?: ReadonlyMap<number, string[]>) {
  const reader = messageReader(deliveredAttachments);
  reader.read(items);
  return reader.messages;
}

export function messageReader(deliveredAttachments: ReadonlyMap<number, string[]> = new Map()) {
  const messages: ProjectedMessage[] = [];
  const posts = new Map<string, Item>();
  let posted = false;
  const emit = (
    role: "user" | "assistant",
    text: string,
    files: string[],
    createdAt: number,
    turnId?: string | null,
    speakerId?: string,
  ) => {
    if (!text.trim() && !files.length) return;
    messages.push({
      role,
      text,
      createdAt,
      ...(turnId ? { turnId } : {}),
      ...(speakerId ? { speakerId } : {}),
      ...(files.length ? { attachmentIds: [...new Set(files)] } : {}),
    });
  };
  const read = (items: Item[]) => {
    for (const item of items) {
      const body = item.body;
      const hidden = isHidden(item);
      if (isUserItem(item) || (hidden && isAgentReply(item))) {
        posted = false;
        posts.clear();
        if (hidden || isOverheard(item)) continue;
        const text = typeof body.display === "string" && body.display.trim() ? body.display : (item.text ?? "");
        emit("user", text, attachmentIds(body.attachments), item.createdAt, null, typedBy(item));
      } else if (item.kind === "ToolCall" && body.action === "post") {
        if (item.callId) posts.set(item.callId, item);
      } else if (item.kind === "ToolResult") {
        const callId = item.callId ?? "";
        const post = posts.get(callId);
        if (!post || post.turnId !== item.turnId || post.seq >= item.seq) continue;
        posts.delete(callId);
        if (item.isError === true || body.ok === false) continue;
        posted = true;
        if (!post.turnId || hidden || isHidden(post)) continue;
        const text = typeof post.body.text === "string" ? post.body.text : "";
        emit("assistant", text, attachmentIds(body.files), post.createdAt, item.turnId);
      } else if (isAgentReply(item)) {
        emit(
          "assistant",
          posted ? "" : (item.text ?? ""),
          deliveredAttachments.get(item.seq) ?? [],
          item.createdAt,
          item.turnId,
        );
        posted = false;
        posts.clear();
      } else if (!hidden && item.kind === "AgentMessage" && item.variant === "files_delivered") {
        const ids = attachmentIds(body.files);
        const last = messages.at(-1);
        if (ids.length && last?.role === "assistant")
          last.attachmentIds = [...new Set([...(last.attachmentIds ?? []), ...ids])];
        else emit("assistant", "", ids, item.createdAt);
      }
    }
  };
  return { messages, read, openPosts: () => [...posts.keys()] };
}
