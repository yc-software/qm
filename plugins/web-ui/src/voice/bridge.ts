import { lexer, type Token, type Tokens } from "marked";
import { UTTERANCE_BREAK, type VoicePrompts } from "../../../chassis/src/voice-prompts.ts";

export type VoiceAction =
  | { kind: "submit"; text: string; delegation: string | null }
  | { kind: "steer"; text: string; delegation: string | null; remark: boolean };

export type VoiceEvent = Record<string, unknown>;

interface Heard {
  text: string;
  start: number;
  end: number;
  at: number;
  busy: boolean;
  sent: boolean;
  handled: boolean;
  opens: boolean;
}

export const SAME_LINE_MS = 1500;
const SETTLE_SECONDS = 0.35;
const REMARK_SECONDS = 3.5;
const APPEND_TOKENS = 400;
const BRIEFING_TOKENS_BILLED_ON_EVERY_SPOKEN_RESPONSE = 1500;
const BRIEFING_MESSAGE_TOKENS = 150;

function fill(template: string, slot: string, value: string): string {
  return template.replaceAll(`{${slot}}`, () => value);
}

export class VoiceBridge {
  outgoing: VoiceEvent[] = [];
  private heard: Heard[] = [];
  private voicedThrough = -Infinity;
  private saidFrom = 0;
  private waiting: { id: string; offset: number; deadline: number } | null = null;
  private delegation: string | null = null;
  private consumed = -Infinity;
  private handedOffThrough = -Infinity;
  private runs: string[] = [];
  private pending = new Set<string>();
  private runDelegations = new Map<string, string>();
  private sequence = 0;
  private readonly prefix = `qm_${crypto.randomUUID().slice(0, 8)}_`;

  private readonly prompts: VoicePrompts;

  constructor(prompts: VoicePrompts) {
    this.prompts = prompts;
  }

  get activeRun(): string | null {
    return this.runs[0] ?? null;
  }

  get busy(): boolean {
    return this.activeRun !== null;
  }

  isLive(run: string): boolean {
    return this.runs.includes(run);
  }

  takeOutgoing(canSend: boolean): VoiceEvent[] {
    if (!canSend) return [];
    const events = this.outgoing;
    this.outgoing = [];
    return events;
  }

  event(type: string): VoiceEvent {
    this.sequence += 1;
    return { type, event_id: `${this.prefix}${this.sequence}` };
  }

  receive(event: VoiceEvent, now: number): VoiceAction[] {
    switch (event.type) {
      case "session.input_transcript.delta": {
        const text = event.delta;
        if (typeof text !== "string") return [];
        const start = wireNumber(event.start_ms) ?? this.heard.at(-1)?.end ?? 0;
        const end = Math.max(wireNumber(event.end_ms) ?? start + 1, start);
        this.prune();
        const word = hasWord(text);
        if (!word && !this.heard.some((fragment) => this.unsent(fragment))) return [];
        const previous = this.heard.at(-1);
        const answered = previous !== undefined && this.voicedThrough > this.saidFrom;
        const opens = word && answered && start - previous.end > SAME_LINE_MS;
        if (opens || !previous) this.saidFrom = start;
        this.heard.push({ text, start, end, at: now, busy: this.busy, sent: false, handled: false, opens });
        if (this.waiting && end >= this.waiting.offset) return this.release();
        return [];
      }
      case "session.output_transcript.delta": {
        const end = wireNumber(event.end_ms);
        if (end !== null) this.voicedThrough = Math.max(this.voicedThrough, end);
        return [];
      }
      case "session.delegation.created": {
        const delegation = event.delegation as { id?: unknown } | null | undefined;
        const id = delegation && typeof delegation === "object" ? delegation.id : undefined;
        if (typeof id !== "string" || !id) return [];
        this.append("session.thinking.append", id, "");
        const offset = wireNumber(event.offset_ms) ?? Infinity;
        if (offset <= Math.max(this.consumed, this.handedOffThrough)) return [];
        if (Number.isFinite(offset) && offset === this.waiting?.offset) return [];
        const earlier = this.release();
        if ((this.heard.at(-1)?.end ?? -Infinity) >= offset) return [...earlier, ...this.handOff(id, offset)];
        this.waiting = { id, offset, deadline: now + SETTLE_SECONDS };
        return earlier;
      }
      default:
        return [];
    }
  }

  tick(now: number): VoiceAction[] {
    if (this.waiting && now >= this.waiting.deadline) return this.release();
    if (!this.busy || this.waiting) return [];
    const pending = this.unsentWhileBusy();
    const newest = pending.at(-1);
    if (!newest || now - newest.at < REMARK_SECONDS) return [];
    const words = paragraphs(pending);
    const active = this.activeRun;
    const id = (active !== null ? this.runDelegations.get(active) : undefined) ?? this.delegation;
    for (const fragment of pending) {
      fragment.handled = true;
      fragment.sent = true;
    }
    this.consumed = Math.max(this.consumed, ...pending.map((fragment) => fragment.end));
    return [{ kind: "steer", text: words, delegation: id, remark: true }];
  }

  observe(run: string): void {
    if (!this.runs.includes(run)) this.runs.push(run);
  }

  started(run: string, delegation: string | null): void {
    this.observe(run);
    if (delegation !== null) {
      this.runDelegations.set(run, delegation);
      if (this.pending.delete(delegation)) this.say(this.prompts.started, delegation);
    }
  }

  steered(run: string, delegation: string | null, remark: boolean): void {
    if (delegation === null) return;
    this.runDelegations.set(run, delegation);
    if (!remark) this.pending.delete(delegation);
  }

  say(text: string, delegation: string | null): void {
    this.append("session.commentary.append", delegation, text);
  }

  unconfirmed(delegation: string | null): void {
    if (delegation !== null) this.pending.delete(delegation);
    this.say(this.prompts.unconfirmed, delegation);
  }

  finish(outcome: {
    run: string | null;
    delegation?: string | null;
    status: string | null;
    reply: string | null;
    reason: string | null;
  }): string | null {
    const { run, delegation = null, status, reply, reason } = outcome;
    let id = delegation;
    if (id === null && run !== null) {
      id = this.runDelegations.get(run) ?? null;
      this.runDelegations.delete(run);
    }
    if (delegation !== null) this.pending.delete(delegation);
    if (run !== null) this.runs = this.runs.filter((live) => live !== run);
    const lost = this.unsentWhileBusy();
    const words = joinWords(lost);
    for (const fragment of lost) fragment.handled = true;
    const text = voiceResult(this.prompts, status, reply, reason, id !== null);
    if (text === null) return null;
    if (words) this.append("session.thinking.append", id, fill(this.prompts.lostWords, "words", words));
    this.append("session.commentary.append", id, text);
    return text;
  }

  private unsent(fragment: Heard): boolean {
    return !fragment.sent && (fragment.end > this.consumed || (fragment.busy && !fragment.handled));
  }

  private prune(): void {
    this.heard = this.heard.filter((fragment, index, all) => index === all.length - 1 || this.unsent(fragment));
  }

  private unsentWhileBusy(): Heard[] {
    return this.heard.filter((fragment) => fragment.busy && !fragment.sent && !fragment.handled);
  }

  private release(): VoiceAction[] {
    const waiting = this.waiting;
    if (!waiting) return [];
    this.waiting = null;
    return this.handOff(waiting.id, waiting.offset);
  }

  private handOff(id: string, offset: number): VoiceAction[] {
    const from = this.consumed;
    const fresh = this.heard.filter((fragment) => fragment.end > from && !fragment.sent);
    const words = paragraphs(fresh);
    for (const fragment of fresh) fragment.sent = true;
    this.consumed = Math.max(this.consumed, ...fresh.map((fragment) => fragment.end));
    this.delegation = id;
    if (!words) {
      if (!this.busy && !this.pending.size) this.say(this.prompts.noRequest, id);
      return [];
    }
    if (Number.isFinite(offset)) this.handedOffThrough = offset;
    this.pending.add(id);
    if (this.busy) return [{ kind: "steer", text: words, delegation: id, remark: false }];
    return [{ kind: "submit", text: words, delegation: id }];
  }

  private append(type: string, delegation: string | null, content: string): void {
    this.outgoing.push({
      ...this.event(type),
      delegation_id: delegation,
      content: clipTokens(content, APPEND_TOKENS, this.prompts.clipped),
    });
  }
}

export function voiceResult(
  prompts: VoicePrompts,
  status: string | null,
  reply: string | null,
  reason: string | null,
  requested: boolean,
): string | null {
  switch (status) {
    case "pending_approval":
      return prompts.approval;
    case "unconfirmed":
      return requested ? prompts.unconfirmed : null;
    case "failed":
    case "refused":
      return fill(prompts.failed, "reason", spoken(prompts, reason ?? prompts.noReason));
    default:
      if (reply?.trim()) return spoken(prompts, reply);
      return requested ? prompts.noReply : null;
  }
}

export function voiceBriefing(
  prompts: VoicePrompts,
  messages: ReadonlyArray<{ user: boolean; text: string }>,
  working: boolean,
): string | null {
  const lines: string[] = [];
  let budget = BRIEFING_TOKENS_BILLED_ON_EVERY_SPOKEN_RESPONSE;
  for (const message of messages.toReversed()) {
    const text = collapseWhitespace(message.text);
    if (!text) continue;
    const line = fill(
      message.user ? prompts.briefingLine.user : prompts.briefingLine.voice,
      "text",
      clipTokens(text, BRIEFING_MESSAGE_TOKENS, prompts.briefingCut),
    );
    const cost = tokenCount(line);
    if (cost > budget) break;
    lines.unshift(line);
    budget -= cost;
  }
  if (working) lines.push(prompts.briefingWorking);
  if (!lines.length) return null;
  return fill(prompts.briefing, "lines", lines.join("\n"));
}

function linkTokens(tokens: readonly Token[], found: Tokens.Link[] = []): Tokens.Link[] {
  for (const token of tokens) {
    if (token.type === "link") found.push(token as Tokens.Link);
    else if (token.type === "list") for (const item of (token as Tokens.List).items) linkTokens(item.tokens, found);
    else if (token.type === "table") {
      const table = token as Tokens.Table;
      for (const cell of [...table.header, ...table.rows.flat()]) linkTokens(cell.tokens, found);
    } else if ("tokens" in token && token.tokens) linkTokens(token.tokens, found);
  }
  return found;
}

function spoken(prompts: VoicePrompts, text: string): string {
  let said = text;
  for (const link of linkTokens(lexer(text))) {
    said = said.split(link.raw).join(link.text === link.href ? prompts.link : link.text);
  }
  return said;
}

const isAsciiLetter = (char: string): boolean => (char >= "a" && char <= "z") || (char >= "A" && char <= "Z");
const isSpace = (char: string): boolean => char.trim() === "";

function runEnd(chars: readonly string[], index: number, same: (char: string) => boolean): number {
  let next = index + 1;
  while (next < chars.length && same(chars[next]!)) next += 1;
  return next;
}

function tokenRun(chars: readonly string[], index: number): { next: number; cost: number } {
  const first = chars[index]!;
  if (isAsciiLetter(first)) {
    const next = runEnd(chars, index, isAsciiLetter);
    const run = chars.slice(index, next);
    const camel = run.some((char, at) => at > 0 && char >= "A" && char <= "Z" && run[at - 1]! >= "a");
    return { next, cost: Math.ceil(run.length / (camel ? 2 : 4)) };
  }
  if (isSpace(first)) {
    const next = runEnd(chars, index, isSpace);
    return { next, cost: chars.slice(index, next).includes("\n") ? 1 : 0 };
  }
  return { next: index + 1, cost: first.charCodeAt(0) < 128 ? 1 : 2 };
}

function tokenPrefix(chars: readonly string[], limit: number): { end: number; tokens: number } {
  let tokens = 0;
  let end = 0;
  while (end < chars.length) {
    const { next, cost } = tokenRun(chars, end);
    if (tokens + cost > limit) break;
    tokens += cost;
    end = next;
  }
  return { end, tokens };
}

function tokenCount(text: string): number {
  return tokenPrefix([...text], Infinity).tokens;
}

export function clipTokens(text: string, limit: number, marker: string): string {
  const chars = [...text];
  if (tokenPrefix(chars, limit).end === chars.length) return text;
  return chars.slice(0, tokenPrefix(chars, Math.max(0, limit - tokenCount(marker))).end).join("") + marker;
}

function wireNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function collapseWhitespace(text: string): string {
  let collapsed = "";
  let gap = false;
  for (const char of text) {
    if (isSpace(char)) gap = collapsed !== "";
    else {
      if (gap) collapsed += " ";
      collapsed += char;
      gap = false;
    }
  }
  return collapsed;
}

const WORDS = new Intl.Segmenter(undefined, { granularity: "word" });

function hasWord(text: string): boolean {
  for (const segment of WORDS.segment(text)) if (segment.isWordLike) return true;
  return false;
}

const CLOSING_MARKS = new Set([",", ".", "?", "!", ";", ":"]);

export function joinSpeech(before: string, next: string): string {
  const said = next.trimStart();
  const startsWithLoneMark = CLOSING_MARKS.has(said[0] ?? "") && !said[1]?.trim();
  return startsWithLoneMark ? before.trimEnd() + said : before + next;
}

function joinWords(fragments: readonly Heard[]): string {
  return collapseWhitespace(fragments.reduce((said, fragment) => joinSpeech(said, fragment.text), ""));
}

function paragraphs(fragments: readonly Heard[]): string {
  const groups: Heard[][] = [];
  for (const fragment of fragments) {
    const open = groups.at(-1);
    if (open && !fragment.opens) open.push(fragment);
    else groups.push([fragment]);
  }
  return groups.map(joinWords).filter(Boolean).join(UTTERANCE_BREAK);
}
