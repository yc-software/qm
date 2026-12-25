import { isAgentReply, isHidden, isOverheard, isUserItem, type Item } from "./items.ts";
import type { TranscriptItem } from "./session-store.ts";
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
  sourceSeq: number;
  deliveredSeq: number;
  turnId?: string;
  deliveredAt: number;
  createdAt: number;
  role: "user" | "assistant";
  text: string;
  attachmentIds?: string[];
  pendingFiles?: { seq: number; ids: string[] }[];
}

export function attachmentIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((file) =>
    file && typeof file === "object" && typeof file.artifactId === "string" ? [file.artifactId] : [],
  );
}

export function sharedMessages(items: Item[], deliveredAttachments?: ReadonlyMap<number, string[]>) {
  return visibleMessages(items, deliveredAttachments).map(
    ({
      sourceSeq: _sourceSeq,
      deliveredSeq: _deliveredSeq,
      deliveredAt: _deliveredAt,
      turnId: _turnId,
      createdAt: _createdAt,
      ...message
    }) => message,
  );
}

export function assistantText(item: Item) {
  if (isHidden(item)) return "";
  if (isAgentReply(item)) return item.text ?? "";
  if (item.kind === "ToolCall" && item.body.action === "post" && typeof item.body.text === "string")
    return item.body.text;
  return "";
}

export function visibleMessages(items: Item[], deliveredAttachments?: ReadonlyMap<number, string[]>) {
  return projectMessages(items, deliveredAttachments).messages;
}

function attach(message: ProjectedMessage, ids: string[]) {
  message.attachmentIds = [...new Set([...(message.attachmentIds ?? []), ...ids])];
}

export function deliveryOrder(messages: ProjectedMessage[]) {
  messages.sort((a, b) => a.deliveredSeq - b.deliveredSeq);
  const deliveries = [];
  for (const message of messages) {
    if (!message.pendingFiles) continue;
    for (const file of message.pendingFiles) deliveries.push(file);
    delete message.pendingFiles;
  }
  let i = 0;
  for (const { seq, ids } of deliveries.sort((a, b) => a.seq - b.seq)) {
    while (messages[i + 1] && messages[i + 1]!.deliveredSeq < seq) i++;
    const target = messages[i];
    if (!target || target.role !== "assistant" || target.deliveredSeq >= seq)
      throw new Error("cannot identify the delivered attachment recipient");
    attach(target, ids);
  }
  return messages;
}

export function backwardMessages(before: number) {
  let pending: Item[] = [];
  return (page: TranscriptItem[], done: boolean) => {
    const items: Item[] = [...page, ...pending];
    for (const { postReceipt } of page) if (postReceipt && postReceipt.seq < before) items.push(postReceipt);
    const projection = projectMessages(
      items.sort((a, b) => a.seq - b.seq),
      undefined,
      !done,
    );
    before = projection.firstBoundary?.seq ?? before;
    pending = projection.pending;
    return projection.messages;
  };
}

function projectMessages(
  items: Item[],
  deliveredAttachments: ReadonlyMap<number, string[]> = new Map(),
  deferFirst = false,
) {
  let firstBoundary: Item | undefined;
  const pending: Item[] = [];
  const messages: ProjectedMessage[] = [];
  const posts = new Map<string, Item>();
  let posted = false;
  const emit = (
    role: "user" | "assistant",
    text: string,
    files: string[],
    source: Item,
    turnId?: string | null,
    deliveredAt = source.createdAt,
    deliveredSeq = source.seq,
  ) => {
    if (!text.trim() && !files.length) return;
    messages.push({
      role,
      text,
      createdAt: source.createdAt,
      sourceSeq: source.seq,
      deliveredAt: Math.max(source.createdAt, deliveredAt),
      deliveredSeq,
      ...(turnId ? { turnId } : {}),
      ...(files.length ? { attachmentIds: [...new Set(files)] } : {}),
    });
  };
  for (const item of items) {
    const body = item.body;
    const hidden = isHidden(item);
    if (isUserItem(item) || (hidden && isAgentReply(item))) {
      firstBoundary ??= item;
      posted = false;
      posts.clear();
      if (hidden || isOverheard(item)) continue;
      const text = typeof body.display === "string" && body.display.trim() ? body.display : (item.text ?? "");
      emit("user", text, attachmentIds(body.attachments), item, item.kind === "UserMessage" ? item.turnId : null);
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
      emit("assistant", assistantText(post), attachmentIds(body.files), post, item.turnId, item.createdAt, item.seq);
    } else if (isAgentReply(item)) {
      if (deferFirst && !firstBoundary && !posted) pending.push(item);
      else
        emit(
          "assistant",
          posted ? "" : assistantText(item),
          deliveredAttachments.get(item.seq) ?? [],
          item,
          item.turnId,
        );
      firstBoundary ??= item;
      posted = false;
      posts.clear();
    } else if (!hidden && item.kind === "AgentMessage" && item.variant === "files_delivered") {
      const ids = attachmentIds(body.files);
      const last = messages.at(-1);
      if (!ids.length) continue;
      if (deferFirst && !last) pending.push(item);
      else if (last?.role !== "assistant") emit("assistant", "", ids, item);
      else if (deferFirst && (!firstBoundary || last.deliveredSeq < firstBoundary.seq))
        (last.pendingFiles ??= []).push({ seq: item.seq, ids });
      else attach(last, ids);
    }
  }
  return { messages, firstBoundary, pending };
}
