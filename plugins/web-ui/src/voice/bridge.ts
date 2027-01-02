import { lexer, type Token, type Tokens } from "marked";
import type { VoicePrompts } from "../../../chassis/src/voice-prompts.ts";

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
}

const SETTLE_SECONDS = 0.35;
const REMARK_SECONDS = 3.5;
const APPEND_CHARS = 1_600;
const BRIEFING_CHARS_BILLED_ON_EVERY_SPOKEN_RESPONSE = 6_000;
const BRIEFING_MESSAGE_CHARS = 600;

function fill(template: string, slot: string, value: string): string {
  return template.replaceAll(`{${slot}}`, () => value);
}

export class VoiceBridge {
  outgoing: VoiceEvent[] = [];
  private heard: Heard[] = [];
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
        if (typeof text !== "string" || !text.trim()) return [];
        const start = wireNumber(event.start_ms) ?? this.heard.at(-1)?.end ?? 0;
        const end = Math.max(wireNumber(event.end_ms) ?? start + 1, start);
        this.prune();
        if (!hasWord(text) && !this.heard.some((fragment) => this.unsent(fragment))) return [];
        this.heard.push({ text, start, end, at: now, busy: this.busy, sent: false, handled: false });
        if (this.waiting && end >= this.waiting.offset) return this.release();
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
    const words = joinWords(pending);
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
    const words = joinWords(fresh);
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
      content: clipChars(content, APPEND_CHARS, this.prompts.clipped),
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
  let budget = BRIEFING_CHARS_BILLED_ON_EVERY_SPOKEN_RESPONSE;
  for (const message of messages.toReversed()) {
    const text = collapseWhitespace(message.text);
    if (!text) continue;
    const line = fill(
      message.user ? prompts.briefingLine.user : prompts.briefingLine.voice,
      "text",
      clipChars(text, BRIEFING_MESSAGE_CHARS, prompts.briefingCut),
    );
    const cost = [...line].length;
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

const isSpace = (char: string): boolean => char.trim() === "";

export function clipChars(text: string, limit: number, marker: string): string {
  const chars = [...text];
  if (chars.length <= limit) return text;
  return chars.slice(0, Math.max(0, limit - [...marker].length)).join("") + marker;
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

function joinWords(fragments: readonly Heard[]): string {
  return collapseWhitespace(fragments.map((fragment) => fragment.text).join(""));
}
