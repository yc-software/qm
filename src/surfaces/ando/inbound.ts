import { z } from "zod";
import type { App } from "../../api/app-types.ts";
import { inTenant } from "../../tenants/claim.ts";
import { tenantSettings } from "../../tenants/settings.ts";
import { constantTimeEqual } from "../../util/crypto.ts";
import { errMessage } from "../../util/errors.ts";
import { GenericChatHttpError } from "../generic-chat/client.ts";
import type { GenericChatUser } from "../generic-chat/protocol.ts";
import type { AndoClient, AndoMember, AndoMessage } from "./client.ts";
import { encodeAndoId } from "./ids.ts";

type Reply = { status: number; body: Record<string, unknown> };

const MENTION_WAKES = ["direct_mention", "edit_mention"];
const TEAMMATE_ROLES = ["member", "admin", "owner"];
const BEARER = "Bearer ";

const MENTION_OPEN = "<!workspace_membership:";

const id = z.string().min(1);
const earlierSchema = z.object({
  id,
  author_workspace_membership_id: id,
  content: z.string().nullable(),
  content_truncated: z.boolean().default(false),
  created_at: z.iso.datetime({ offset: true }),
});
const eventSchema = z.object({
  id,
  type: z.string(),
  workspace_id: id,
  data: z.object({ object: z.record(z.string(), z.unknown()) }),
  delivery: z
    .object({
      recipient_workspace_membership_id: id.nullable(),
      wake_reason: z.string().nullable(),
      superseded_message_ids: z.array(id).default([]),
      thread_root: earlierSchema.nullish(),
      recent_replies: z.array(earlierSchema).default([]),
    })
    .optional(),
});
const messageRef = z.object({ id });
const reactionRef = z.object({ message_id: id, workspace_membership_id: id, emoji_text: id });
const pressRef = z.object({ message_id: id, action_id: id, acting_workspace_membership_id: id });

type AndoEvent = z.infer<typeof eventSchema>;
type Earlier = z.infer<typeof earlierSchema>;

type MentionToken = { at: number; end: number; memberId: string; label: string };

function mentionTokens(content: string): MentionToken[] {
  const found: MentionToken[] = [];
  let at = content.indexOf(MENTION_OPEN);
  while (at !== -1) {
    const bar = content.indexOf("|", at);
    const close = content.indexOf(">", at);
    const memberId = bar === -1 || close < bar ? "" : content.slice(at + MENTION_OPEN.length, bar);
    if (memberId) found.push({ at, end: close + 1, memberId, label: content.slice(bar + 1, close) });
    at = content.indexOf(MENTION_OPEN, memberId ? close + 1 : at + 1);
  }
  return found;
}

const mentionsMember = (content: string | null, member: string) =>
  mentionTokens(content ?? "").some((token) => token.memberId === member);

const IGNORED_STATUSES = [403, 404, 410];

function person(member: AndoMember): GenericChatUser {
  return {
    id: member.id,
    ...(member.display_name ? { name: member.display_name } : {}),
    ...(member.email ? { email: member.email } : {}),
    ...(member.principal_type === "agent" ? { bot: true } : { member: TEAMMATE_ROLES.includes(member.workspace_role) }),
  };
}

type Chat = { id: string; kind: string; name?: string; members: GenericChatUser[] };

export function createAndoInbound(deps: {
  client: Pick<AndoClient, "message" | "readers" | "directChat" | "card">;
  app: Pick<App, "tenantFor">;
  dispatch: (event: unknown, observedAt: number) => Promise<Reply>;
}) {
  async function chatOf(conversationId: string, self: string): Promise<Chat | null> {
    const { conversation, members: listed } = await deps.client.readers(conversationId);
    if (!listed) {
      console.log(`[ando] ignoring chat ${conversationId}: it is shared with another organization`);
      return null;
    }
    const direct = conversation.kind === "direct_message";
    const others = listed.filter((m) => m.id !== self);
    const oneToOne =
      direct &&
      others.length === 1 &&
      listed.length === 2 &&
      (await deps.client.directChat(others[0]!.id)) === conversationId;
    return {
      id: conversationId,
      kind: oneToOne ? "dm" : "group",
      ...(!oneToOne && conversation.name ? { name: conversation.name } : {}),
      members: listed.map(person),
    };
  }

  type Scope = {
    event: AndoEvent;
    self: string;
    chats: (conversationId: string) => Promise<Chat | null>;
    messages: (messageId: string) => Promise<AndoMessage>;
  };

  function unreadable(event: AndoEvent, error: z.ZodError): [] {
    console.log(
      `[ando] ignoring ${event.type} event ${event.id}: its object is not what QM expects: ${z.prettifyError(error)}`,
    );
    return [];
  }

  function once<T>(read: (key: string) => Promise<T>): (key: string) => Promise<T> {
    const known = new Map<string, Promise<T>>();
    return (key) => {
      const value = known.get(key) ?? read(key);
      known.set(key, value);
      return value;
    };
  }

  async function frame({ event, self, chats }: Scope, message: AndoMessage) {
    const chat = await chats(message.conversation_id);
    if (!chat) return null;
    const user = (memberId: string) => chat.members.find((m) => m.id === memberId) ?? { id: memberId };
    const readable = (content: string | null) =>
      mentionTokens(content ?? "").reduceRight(
        (text, token) =>
          `${text.slice(0, token.at)}@${user(token.memberId).name ?? token.label}${text.slice(token.end)}`,
        content ?? "",
      );
    const base = { protocol: 2, account: event.workspace_id, chat };
    const recordsContext = chat.kind === "group";
    const thread = message.thread_root_id ? encodeAndoId(message.thread_root_id) : null;
    return {
      user,
      base: { ...base, thread_id: thread },
      earlier: (m: Earlier) => ({
        ...base,
        thread_id: m.id === message.thread_root_id ? null : thread,
        event_id: `${event.id}:${m.id}`,
        type: "message.created",
        message: {
          id: encodeAndoId(m.id),
          user: user(m.author_workspace_membership_id),
          body: readable(m.content),
          backfill: true,
          created_at: m.created_at,
        },
      }),
      listed: (memberId: string) => memberId !== self && chat.members.some((m) => m.id === memberId),
      recordsContext,
      posted: (mentions: boolean, held = false) => ({
        id: encodeAndoId(message.id),
        user: user(message.author_workspace_membership_id),
        body: readable(message.content),
        mentions_agent: mentions || mentionsMember(message.content, self),
        app_post: message.author_workspace_membership_id === self,
        backfill: held && recordsContext,
        files: message.attachments.map((f) => ({
          id: encodeAndoId(f.file_id),
          name: f.filename,
          content_type: f.content_type,
          size_bytes: f.size_bytes,
        })),
        created_at: message.created_at,
      }),
    };
  }

  async function messageEvent(scope: Scope, messageId: string, wake?: string) {
    const message = await scope.messages(messageId);
    if (message.author_workspace_membership_id === scope.self) return null;
    const framed = await frame(scope, message);
    const held = wake === undefined;
    const edit = !held && scope.event.type === "message.updated" && wake !== "edit_mention";
    return (
      framed && {
        ...framed.base,
        event_id: `${scope.event.id}:${messageId}`,
        type: edit ? "message.updated" : "message.created",
        message: framed.posted(!held && MENTION_WAKES.includes(wake), held),
      }
    );
  }

  async function threadSoFar(scope: Scope, messageId: string): Promise<object[]> {
    const { messages } = scope;
    const delivery = scope.event.delivery;
    if (!delivery || !MENTION_WAKES.includes(delivery.wake_reason ?? "")) return [];
    const framed = await frame(scope, await messages(messageId));
    if (!framed?.recordsContext) return [];
    const skipped = new Set([messageId, ...delivery.superseded_message_ids]);
    const events = [];
    for (const earlier of [delivery.thread_root, ...delivery.recent_replies]) {
      if (!earlier || skipped.has(earlier.id) || !framed.listed(earlier.author_workspace_membership_id)) continue;
      const whole = earlier.content_truncated ? await messages(earlier.id) : earlier;
      events.push(framed.earlier({ ...earlier, content: whole.content }));
    }
    return events;
  }

  async function toEvents(event: AndoEvent, self: string): Promise<object[]> {
    const scope: Scope = {
      event,
      self,
      chats: once((conversationId) => chatOf(conversationId, self)),
      messages: once((messageId) => deps.client.message(messageId)),
    };
    switch (event.type) {
      case "message.created":
      case "message.updated": {
        const ref = messageRef.safeParse(event.data.object);
        if (!ref.success) return unreadable(event, ref.error);
        const messageId = ref.data.id;
        const latest = await messageEvent(scope, messageId, event.delivery?.wake_reason ?? "");
        const events: (object | null)[] = latest ? await threadSoFar(scope, messageId) : [];
        for (const held of event.delivery?.superseded_message_ids ?? []) events.push(await messageEvent(scope, held));
        return [...events, latest].filter((e) => e !== null);
      }
      case "miniapp.action.invoked": {
        const parsed = pressRef.safeParse(event.data.object);
        if (!parsed.success) return unreadable(event, parsed.error);
        const press = parsed.data;
        const card = await deps.client.card(press.message_id);
        const ignored = (why: string): [] => {
          console.log(
            `[ando] ignoring press ${press.action_id} on message ${press.message_id} (event ${event.id}): ${why}`,
          );
          return [];
        };
        if (card.message.author_workspace_membership_id !== self)
          return ignored(`the card was posted by ${card.message.author_workspace_membership_id}, not this agent`);
        const action = card.actions.get(press.action_id);
        if (!action)
          return ignored(`the card has no such button; it has ${[...card.actions.keys()].join(", ") || "none"}`);
        const framed = await frame(scope, card.message);
        if (!framed) return [];
        return [
          {
            ...framed.base,
            event_id: event.id,
            type: "action.invoked",
            message: framed.posted(false),
            action: { id: action, user: framed.user(press.acting_workspace_membership_id) },
          },
        ];
      }
      case "message.reaction.created":
      case "message.reaction.deleted": {
        const parsed = reactionRef.safeParse(event.data.object);
        if (!parsed.success) return unreadable(event, parsed.error);
        const reaction = parsed.data;
        const framed = await frame(scope, await scope.messages(reaction.message_id));
        if (!framed) return [];
        return [
          {
            ...framed.base,
            event_id: event.id,
            type: event.type === "message.reaction.created" ? "reaction.added" : "reaction.removed",
            message: framed.posted(false),
            reaction: { name: reaction.emoji_text, user: framed.user(reaction.workspace_membership_id) },
          },
        ];
      }
      default:
        return [];
    }
  }

  async function handle(authorization: string | undefined, rawBody: string): Promise<Reply> {
    let raw: unknown;
    try {
      raw = JSON.parse(rawBody);
    } catch (e) {
      return { status: 400, body: { error: "invalid_json", detail: errMessage(e) } };
    }
    const parsed = eventSchema.safeParse(raw);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
      console.log(`[ando] refused a malformed event: ${issues.join("; ")}`);
      return { status: 400, body: { error: "bad_request", issues } };
    }
    const event = parsed.data;
    const unauthorized = { status: 401, body: { error: "unauthorized" } };
    const tenant = await deps.app.tenantFor("ando_workspace", event.workspace_id);
    if (!tenant) {
      console.log(
        `[ando] refused an event for Ando workspace ${event.workspace_id}: no serving workspace is bound to it`,
      );
      return unauthorized;
    }
    const observedAt = Date.now();
    const outcome = await inTenant(tenant, async (): Promise<Reply | object[]> => {
      const senderKey = tenantSettings().ando?.senderKey;
      const presented = authorization?.startsWith(BEARER) ? authorization.slice(BEARER.length) : "";
      if (!senderKey || !constantTimeEqual(presented, senderKey)) {
        console.log(`[ando] refused a ${event.type} event for Ando workspace ${event.workspace_id}: wrong sender key`);
        return unauthorized;
      }
      const self = event.delivery?.recipient_workspace_membership_id;
      if (!self) {
        console.log(`[ando] ignoring a ${event.type} event: its endpoint does not deliver for one agent`);
        return { status: 200, body: { ok: true, ignored: "no_recipient" } };
      }
      try {
        return await toEvents(event, self);
      } catch (e) {
        if (!(e instanceof GenericChatHttpError)) throw e;
        console.log(`[ando] could not read what ${event.type} event ${event.id} refers to: ${e.message}`);
        return IGNORED_STATUSES.includes(e.status)
          ? { status: 200, body: { ok: true, ignored: "gone" } }
          : { status: 502, body: { error: "ando_unavailable", detail: e.message } };
      }
    });
    if (!Array.isArray(outcome)) return outcome;
    let reply: Reply = { status: 200, body: { ok: true, ignored: "event" } };
    for (const generic of outcome) {
      reply = await deps.dispatch(generic, observedAt);
      if (reply.status >= 400) return reply;
    }
    return reply;
  }

  return { handle };
}
