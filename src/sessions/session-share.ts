import { isAgentReply, isHidden, isOverheard, isUserItem, type Item } from "./items.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { IdentityService } from "../identity/identity-service.ts";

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

export async function openSessionShare(
  deps: {
    shares: Pick<SessionShareStore, "get">;
    identity: Pick<IdentityService, "refresh" | "isInternal" | "classify">;
    canViewSession(sessionId: string, principalId: string): Promise<boolean>;
  },
  token: string,
  audience: SessionShare["audience"],
): Promise<SessionShare | null> {
  const share = await deps.shares.get(token);
  if (!share || share.audience !== audience) return null;
  await deps.identity.refresh();
  if (!deps.identity.isInternal(deps.identity.classify(share.createdBy))) return null;
  return (await deps.canViewSession(share.sessionId, share.createdBy)) ? share : null;
}

interface ProjectedMessage {
  turnId?: string;
  createdAt: number;
  role: "user" | "assistant";
  text: string;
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
    ({ turnId: _turnId, createdAt: _createdAt, ...message }) => message,
  );
}

export function visibleMessages(
  items: Item[],
  deliveredAttachments: ReadonlyMap<number, string[]> = new Map(),
): ProjectedMessage[] {
  const messages: ProjectedMessage[] = [];
  const posts = new Map<string, { text: string; createdAt: number }>();
  let posted = false;
  const emit = (
    role: "user" | "assistant",
    text: string,
    files: string[],
    createdAt: number,
    turnId?: string | null,
  ) => {
    if (!text.trim() && !files.length) return;
    messages.push({
      role,
      text,
      createdAt,
      ...(turnId ? { turnId } : {}),
      ...(files.length ? { attachmentIds: [...new Set(files)] } : {}),
    });
  };
  for (const item of items) {
    const body = item.body;
    if (isUserItem(item)) {
      posted = false;
      posts.clear();
      if (isHidden(item) || isOverheard(item)) continue;
      const text = typeof body.display === "string" && body.display.trim() ? body.display : (item.text ?? "");
      emit("user", text, attachmentIds(body.attachments), item.createdAt);
    } else if (item.kind === "ToolCall" && body.action === "post") {
      if (item.callId)
        posts.set(item.callId, { text: typeof body.text === "string" ? body.text : "", createdAt: item.createdAt });
    } else if (item.kind === "ToolResult") {
      const callId = item.callId ?? "";
      const post = posts.get(callId);
      posts.delete(callId);
      if (item.isError === true || body.ok === false) continue;
      if (post) {
        emit("assistant", post.text, attachmentIds(body.files), post.createdAt, item.turnId);
        posted = true;
      }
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
    } else if (item.kind === "AgentMessage" && item.variant === "files_delivered") {
      const ids = attachmentIds(body.files);
      const last = messages.at(-1);
      if (ids.length && last?.role === "assistant")
        last.attachmentIds = [...new Set([...(last.attachmentIds ?? []), ...ids])];
      else emit("assistant", "", ids, item.createdAt);
    }
  }
  return messages;
}
