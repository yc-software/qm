import { lexer, type Token, type Tokens } from "marked";
import type { VoicePrompts } from "../../../chassis/src/voice-prompts.ts";

export type VoiceAction =
  | { kind: "submit"; text: string; words: string; delegation: string | null }
  | { kind: "steer"; text: string; words: string; delegation: string | null; remark: boolean };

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
const APPEND_TOKENS = 400;
const BRIEFING_TOKENS_BILLED_ON_EVERY_SPOKEN_RESPONSE = 1500;
const BRIEFING_MESSAGE_TOKENS = 150;

function fill(template: string, slot: string, value: string): string {
  return template.replaceAll(`{${slot}}`, () => value);
}

export function voiceRequest(prompts: VoicePrompts, words: string): string {
  return prompts.request + words + prompts.spokenNote;
}

export class VoiceBridge {
  outgoing: VoiceEvent[] = [];
  private heard: Heard[] = [];
  private waiting: { id: string; offset: number; deadline: number } | null = null;
  private delegation: string | null = null;
  private consumed = -Infinity;
  private remarked = false;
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
        this.heard.push({ text, start, end, at: now, busy: this.busy, sent: false, handled: false });
        if (this.waiting && end >= this.waiting.offset) return this.release();
        return [];
      }
      case "session.delegation.created": {
        const delegation = event.delegation as { id?: unknown } | null | undefined;
        const id = delegation && typeof delegation === "object" ? delegation.id : undefined;
        if (typeof id !== "string" || !id) return [];
        this.append("session.thinking.append", id, "");
        const earlier = this.release();
        const offset = wireNumber(event.offset_ms) ?? Infinity;
        if ((this.heard.at(-1)?.end ?? -Infinity) >= offset) return [...earlier, ...this.handOff(id)];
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
    this.remarked = true;
    this.append("session.thinking.append", id, fill(this.prompts.remarkSent, "words", words));
    return [
      { kind: "steer", text: this.prompts.remark + words, words: spokenWords(pending), delegation: id, remark: true },
    ];
  }

  observe(run: string): void {
    if (!this.runs.includes(run)) this.runs.push(run);
  }

  started(run: string, delegation: string | null): void {
    this.observe(run);
    if (delegation !== null) {
      this.pending.delete(delegation);
      this.runDelegations.set(run, delegation);
    }
    this.append("session.thinking.append", delegation, this.prompts.started);
  }

  steered(run: string, delegation: string | null, remark: boolean): void {
    if (delegation !== null) this.runDelegations.set(run, delegation);
    if (!remark) this.append("session.thinking.append", delegation, this.prompts.steered);
  }

  say(text: string, delegation: string | null): void {
    this.append("session.commentary.append", delegation, text);
  }

  unconfirmed(delegation: string | null): void {
    this.append("session.commentary.append", delegation, this.prompts.unconfirmed);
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
    this.remarked = false;
    const text = voiceResult(this.prompts, status, reply, reason, id !== null);
    if (text === null) return null;
    if (words) this.append("session.thinking.append", id, fill(this.prompts.lostWords, "words", words));
    return this.append("session.commentary.append", id, text);
  }

  private prune(): void {
    const consumed = this.consumed;
    this.heard = this.heard.filter(
      (fragment, index, all) =>
        index === all.length - 1 ||
        (!fragment.sent && (fragment.end > consumed || (fragment.busy && !fragment.handled))),
    );
  }

  private unsentWhileBusy(): Heard[] {
    return this.heard.filter((fragment) => fragment.busy && !fragment.sent && !fragment.handled);
  }

  private release(): VoiceAction[] {
    const waiting = this.waiting;
    if (!waiting) return [];
    this.waiting = null;
    return this.handOff(waiting.id);
  }

  private handOff(id: string): VoiceAction[] {
    const from = this.consumed;
    const fresh = this.heard.filter((fragment) => fragment.end > from && !fragment.sent);
    const request = joinWords(fresh);
    for (const fragment of fresh) fragment.sent = true;
    this.consumed = Math.max(this.consumed, ...fresh.map((fragment) => fragment.end));
    this.delegation = id;
    if (!request) {
      let note = this.prompts.noRequest;
      if (this.remarked && this.busy) note = this.prompts.alreadyAdded;
      else if (this.busy || this.pending.size) note = this.prompts.alreadyWorking;
      this.append("session.thinking.append", id, note);
      return [];
    }
    this.remarked = false;
    const text = voiceRequest(this.prompts, request);
    const words = spokenWords(fresh);
    if (this.busy) return [{ kind: "steer", text, words, delegation: id, remark: false }];
    this.pending.add(id);
    return [{ kind: "submit", text, words, delegation: id }];
  }

  private append(type: string, delegation: string | null, text: string): string {
    const content = clipTokens(text, APPEND_TOKENS, this.prompts.clipped);
    this.outgoing.push({ ...this.event(type), delegation_id: delegation, content });
    return content;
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

export function collapseWhitespace(text: string): string {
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

const CLOSING_MARKS = ",.;:!?";

export function afterGap(text: string, gap: boolean): string {
  return (gap && !CLOSING_MARKS.includes(text[0] ?? "") ? " " : "") + text;
}

function joinWords(fragments: readonly Heard[]): string {
  const text = fragments.map((fragment, at) =>
    afterGap(fragment.text, fragment.start > (fragments[at - 1]?.end ?? Infinity)),
  );
  return collapseWhitespace(text.join(""));
}

const ASKS = ["who", "what", "when", "where", "why", "how", "which", "whose"];
const INVERTS = ["is", "are", "was", "were", "does", "did", "can", "could", "would", "should"];
const INVERTS_BEFORE_PERSON = ["do", "have", "will"];
const PERSONS = ["i", "we", "you", "they"];
const SUBJECTS = [...PERSONS, "he", "she", "it", "there", "the", "this", "that", "my", "your", "our", "a", "an"];
const sentences = new Intl.Segmenter("en", { granularity: "sentence" });
const wordParts = new Intl.Segmenter("en", { granularity: "word" });

function asQuestion(text: string): string {
  if (!text || CLOSING_MARKS.includes(text.at(-1)!)) return text;
  const last = [...sentences.segment(text)].at(-1)!.segment.toLowerCase();
  const [first = "", second = ""] = [...wordParts.segment(last)]
    .filter((part) => part.isWordLike)
    .flatMap((part) => part.segment.replaceAll("’", "'").split("'"));
  const asks =
    (INVERTS.includes(first) && SUBJECTS.includes(second)) ||
    (ASKS.includes(first) && !SUBJECTS.includes(second)) ||
    (INVERTS_BEFORE_PERSON.includes(first) && PERSONS.includes(second));
  return asks ? `${text}?` : text;
}

function spokenWords(fragments: readonly Heard[]): string {
  return asQuestion(collapseWhitespace(withoutSoundTags(joinWords(fragments))));
}

export function withoutSoundTags(text: string): string {
  let kept = "";
  let at = 0;
  for (;;) {
    const open = text.indexOf("[", at);
    if (open < 0) return kept + text.slice(at);
    const close = text.indexOf("]", open);
    if (close < 0) return kept + text.slice(at, open);
    kept += `${text.slice(at, open)} `;
    at = close + 1;
  }
}
