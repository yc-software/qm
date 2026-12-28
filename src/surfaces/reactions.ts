import { clipText } from "./context-window.ts";
import { extractDirectives } from "./reply-directives.ts";

export interface ReactionTally {
  name: string;
  count: number;
}

export function summarizeReactions(reactions: readonly ReactionTally[] | undefined): string {
  if (!reactions?.length) return "";
  return reactions
    .filter((r) => r.name && r.count > 0)
    .map((r) => (r.count > 1 ? `:${r.name}:×${r.count}` : `:${r.name}:`))
    .join(" ");
}

export function shouldSurfaceReaction(opts: {
  itemType: string | undefined;
  reactorId: string | undefined;
  botUserId: string;
  isDM: boolean;
  onBotMessage: boolean;
  onFollowedRoot: boolean;
}): boolean {
  if (opts.itemType !== "message") return false;
  if (!opts.reactorId) return false;
  if (opts.botUserId && opts.reactorId === opts.botUserId) return false;
  return opts.isDM || opts.onBotMessage || opts.onFollowedRoot;
}

export interface InboundReaction {
  surfaceLabel: string;
  reactorName: string;
  emoji: string;
  added: boolean;
  onBotMessage: boolean;
  authorName?: string;
  messageText?: string;
  reactions?: ReactionTally[];
}

export function buildReactionTurnText(evt: InboundReaction): string {
  let whose = "a";
  if (evt.onBotMessage) whose = "your";
  else if (evt.authorName) whose = `${evt.authorName}'s`;
  const t = clipText(evt.messageText ?? "", 280);
  const quote = t ? `: "${t}"` : "";
  if (!evt.added) {
    return `[${evt.surfaceLabel} reaction] ${evt.reactorName} removed their :${evt.emoji}: reaction from ${whose} message${quote}.`;
  }
  const summary = summarizeReactions(evt.reactions);
  const now = summary ? ` (it now has ${summary})` : "";
  return `[${evt.surfaceLabel} reaction] ${evt.reactorName} reacted with :${evt.emoji}: on ${whose} message${quote}${now}.`;
}

export interface ReplyReaction {
  names: string[];
  target?: string;
  targetId?: string;
}

const REACTION_DIRECTIVE = /\[\[react:([^[\]]*)\]\]/gi;
const TRAILING_OPEN_DIRECTIVE = /\[\[react:[^[\]]*$/i;
const REACTION_TS = /^\d{6,}\.\d{1,}$/;
export const REACTION_ID = /^~([0-9a-z]+)$/;

export const MAX_REACTIONS_PER_TURN = 5;

export function withinReactionBudget<T extends ReplyReaction>(reactions: readonly T[]): T[] {
  let budget = MAX_REACTIONS_PER_TURN;
  return reactions.flatMap((r) => {
    const names = r.names.slice(0, budget);
    budget -= names.length;
    return names.length ? [{ ...r, names }] : [];
  });
}

export function reactionInstruction(place: string, otherMessages: boolean): string {
  return (
    `To add a ${place}emoji reaction, write \`[[react: name1 name2]]\` in your reply with ${place}short-names ` +
    "and no colons, e.g. `[[react: +1 tada]]`; emoji typed in prose do nothing. Map emoji described in words " +
    "to the closest real short-name. The directive is hidden from the user and reacts to the message you're " +
    "answering; a reply may be just the directive. " +
    (otherMessages
      ? "To react to another message, append `@` and its bracketed id copied verbatim, e.g. " +
        "`[[react: eyes @ ~abc123]]`; one directive per message. "
      : "") +
    `Use it when asked to react or when a reaction is the complete ${place}response, never instead of words a request needs.`
  );
}

export function reactionDetectGuidance(place: string): string {
  return (
    `Express the reaction as one ${place}emoji short-name written WITH colons (e.g. \`:pray:\`), the one ` +
    "THIS persona would naturally reach for — common picks: `:pray:` (thanks), `:+1:` (got it), " +
    "`:rocket:`/`:tada:` (a win), `:eyes:` (on it) — but choose whatever genuinely fits, not a fixed menu."
  );
}

export function parseReactionGroup(inner: string): ReplyReaction {
  let namesPart = String(inner);
  let target: string | undefined;
  let targetId: string | undefined;
  const at = namesPart.lastIndexOf("@");
  if (at >= 0) {
    const candidate = namesPart.slice(at + 1).trim();
    if (REACTION_ID.test(candidate)) {
      targetId = candidate;
      namesPart = namesPart.slice(0, at);
    } else if (REACTION_TS.test(candidate)) {
      target = candidate;
      namesPart = namesPart.slice(0, at);
    }
  }
  const names: string[] = [];
  for (const n of namesPart.split(/[\s,]+/)) {
    const t = n.trim();
    if (t) names.push(t);
  }
  return { names, ...(target ? { target } : {}), ...(targetId ? { targetId } : {}) };
}

export function extractReactions(reply: string): { text: string; reactions: ReplyReaction[] } {
  const { text, matches } = extractDirectives(reply, REACTION_DIRECTIVE, TRAILING_OPEN_DIRECTIVE, ([inner]) => {
    const group = parseReactionGroup(inner ?? "");
    return group.names.length ? group : undefined;
  });
  return { text, reactions: matches };
}

export function stripReactionDirectives(partial: string): string {
  return extractReactions(partial).text;
}
