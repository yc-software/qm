import { z } from "zod";
import { hmacHex } from "../../webhooks/verifiers.ts";
import { constantTimeEqual } from "../../util/crypto.ts";
import type { CachedMessage, SurfaceCache } from "../../surface-cache/types.ts";
import type { SurfaceAction, SurfaceUser } from "../contract.ts";
import { isValidMcpServerId } from "../../mcp/mcp-server-store.ts";

export const GENERIC_CHAT = "partner-chat";
export const DISCORD = "discord";
export const isGenericChatSurface = (surface: string | undefined) => surface === GENERIC_CHAT || surface === DISCORD;

const MAX_CLOCK_SKEW_S = 300;
const MESSAGE_ID_WIDTH = 20;

const ID = /^[A-Za-z0-9_-]+$/;
const id = z.string().regex(ID);
const originSchema = z.url().refine((value) => URL.canParse(value) && new URL(value).origin === value);
export const genericChatMessageIdSchema = z.string().regex(/^\d{1,20}$/);
const user = z.object({
  id,
  email: z.string().optional(),
  name: z.string().optional(),
  bot: z.boolean().optional(),
  member: z.boolean().optional(),
});
const file = z.object({
  id: genericChatMessageIdSchema,
  name: z.string().min(1),
  content_type: z.string().min(1),
  size_bytes: z.number().int().nonnegative().optional(),
  url: z.url().optional(),
});
const eventSchema = z.object({
  protocol: z.literal(2).optional(),
  event_id: z.string().min(1),
  type: z.enum(["message.created", "message.updated", "message.deleted"]),
  account: id,
  origin: originSchema.optional(),
  chat: z.object({
    id,
    kind: z.enum(["group", "dm"]),
    name: z.string().optional(),
    participation: z.literal("always").optional(),
    members: z.array(user),
  }),
  thread_id: genericChatMessageIdSchema.nullish(),
  message: z.object({
    id: genericChatMessageIdSchema,
    user,
    body: z.string(),
    mentions_agent: z.boolean().default(false),
    scoped_connector: z.string().refine(isValidMcpServerId).optional(),
    app_post: z.boolean().default(false),
    files: z.array(file).default([]),
    created_at: z.iso.datetime({ offset: true }),
  }),
});

const actionEventSchema = eventSchema.extend({
  protocol: z.literal(2),
  type: z.literal("action.invoked"),
  action: z.object({ id: z.string().min(1), user }),
});

const reactionEventSchema = eventSchema.extend({
  protocol: z.literal(2),
  type: z.enum(["reaction.added", "reaction.removed"]),
  reaction: z.object({ name: z.string().min(1), user }),
});

export type GenericChatUser = z.infer<typeof user>;
export type GenericChatEvent = z.infer<typeof eventSchema>;
export type GenericChatFile = z.infer<typeof file>;
export type GenericChatReactionEvent = z.infer<typeof reactionEventSchema>;
export type GenericChatActionEvent = z.infer<typeof actionEventSchema>;

export interface GenericChatAction {
  id: string;
  label: string;
  style: SurfaceAction["style"];
  user_ids?: readonly string[];
}

export function genericChatAction({ userIds, ...action }: SurfaceAction): GenericChatAction {
  return { ...action, ...(userIds ? { user_ids: userIds } : {}) };
}

export function genericChatUserIds(
  surface: string,
  author: (Pick<SurfaceUser, "surface" | "account"> & { id?: string }) | undefined,
  account: string,
): string[] | undefined {
  return author?.surface === surface && author.account === account && author.id ? [author.id] : undefined;
}

export interface GenericChatRef {
  surface: string;
  account: string;
  kind: "group" | "dm";
  chat: string;
  thread?: string;
}

export const TIMESTAMP_HEADER = "x-agent-app-request-timestamp";
export const SIGNATURE_HEADER = "x-agent-app-signature";
export const ACCOUNT_HEADER = "x-agent-app-account";

export function genericChatAccount(id: string, origin: string): string {
  return `${id}@${Buffer.from(origin).toString("base64url")}`;
}

export function parseGenericChatAccount(account: string): { id: string; origin?: string } | null {
  const [id, encodedOrigin, ...rest] = account.split("@");
  if (!id || !ID.test(id) || rest.length) return null;
  if (encodedOrigin === undefined) return { id };
  const origin = Buffer.from(encodedOrigin, "base64url").toString();
  return originSchema.safeParse(origin).success && Buffer.from(origin).toString("base64url") === encodedOrigin
    ? { id, origin }
    : null;
}

export function genericChatOrganizationBearer(secret: string, org: string): string {
  return `qmorg1.${org}.${hmacHex(secret, `qm-org-bearer:v1:${org}`)}`;
}

export function signGenericChat(secret: string, timestamp: string, rawBody: string): string {
  return `v0=${hmacHex(secret, `v0:${timestamp}:${rawBody}`)}`;
}

export function signGenericChatRequest(
  secret: string,
  timestamp: string,
  account: string,
  path: string,
  rawBody: string,
): string {
  return signGenericChat(secret, timestamp, `${account}:${path}:${rawBody}`);
}

export function verifyGenericChat(
  secret: string,
  timestamp: string | undefined,
  signature: string | undefined,
  rawBody: string,
  nowMs: number,
): boolean {
  if (!timestamp || !/^\d+$/.test(timestamp) || Math.abs(nowMs / 1000 - Number(timestamp)) > MAX_CLOCK_SKEW_S)
    return false;
  return constantTimeEqual(signature ?? "", signGenericChat(secret, timestamp, rawBody));
}

const inboundSchema = z.discriminatedUnion("type", [eventSchema, actionEventSchema, reactionEventSchema]);

export function parseGenericChatEvent(raw: unknown) {
  return inboundSchema.safeParse(raw);
}

export function genericChatRef(c: GenericChatRef): string {
  return [c.surface, c.account, c.kind, c.chat, ...(c.thread ? [c.thread] : [])].join(":");
}

export function parseGenericChatRef(expected: string, ref: string): GenericChatRef | null {
  const [surface, account, kind, chat, thread, ...rest] = ref.split(":");
  if (
    surface !== expected ||
    !account ||
    !chat ||
    !parseGenericChatAccount(account) ||
    !ID.test(chat) ||
    rest.length ||
    (kind !== "group" && kind !== "dm")
  )
    return null;
  return { surface, account, kind, chat, ...(thread ? { thread } : {}) };
}

export function chatContainer(c: Pick<GenericChatRef, "surface" | "account" | "kind" | "chat">): string {
  return genericChatRef({ surface: c.surface, account: c.account, kind: c.kind, chat: c.chat });
}

export function genericChatContainer(surface: string, target: string): string {
  const ref = parseGenericChatRef(surface, target);
  return ref ? chatContainer(ref) : target;
}

function messageIdSuffix(messageId: string): string {
  return `.${messageId.padStart(MESSAGE_ID_WIDTH, "0")}`;
}

export function genericChatTs(createdAt: string, messageId: string): string {
  return `${Math.floor(Date.parse(createdAt) / 1000)}${messageIdSuffix(messageId)}`;
}

export function genericChatMessageId(ref: string): string {
  const dot = ref.indexOf(".");
  return dot < 0 ? ref : ref.slice(dot + 1).replace(/^0+(?=.)/, "");
}

export async function findMessages(
  cache: Pick<SurfaceCache, "readMessages">,
  surface: string,
  container: string,
  messageIds: readonly string[],
  opts: { self?: true; includeDeleted?: true } = {},
): Promise<Map<string, CachedMessage>> {
  const ids = messageIds.filter((id) => genericChatMessageIdSchema.safeParse(id).success);
  if (!ids.length) return new Map();
  const rows = await cache.readMessages(container, {
    surface,
    tsSuffixes: ids.map(messageIdSuffix),
    ...(opts.self ? { self: true } : {}),
    ...(opts.includeDeleted ? { includeDeleted: true } : {}),
    limit: ids.length,
    noFallback: true,
  });
  return new Map(
    ids.flatMap((id) => {
      const hit = rows.find((row) => row.ts.endsWith(messageIdSuffix(id)));
      return hit ? [[id, hit] as const] : [];
    }),
  );
}

export async function findMessage(
  cache: Pick<SurfaceCache, "readMessages">,
  surface: string,
  container: string,
  messageId: string,
  opts: { self?: true; includeDeleted?: true } = {},
): Promise<CachedMessage | undefined> {
  return (await findMessages(cache, surface, container, [messageId], opts)).get(messageId);
}
