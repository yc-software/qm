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

interface Said {
  text: string;
  start: number;
}

const SETTLE_SECONDS = 0.35;
const REMARK_SECONDS = 3.5;
export const REQUEST_PREFIX = "Voice request (speech transcript; may contain recognition errors): ";
export const REMARK_PREFIX =
  "Said while you worked (speech transcript; the voice did not hand this off, so it may be only a remark). If it corrects or adds to the current task, apply it. Otherwise ignore it completely: no tools and no reply about it, and keep your final answer about the task. It was: ";
export const EXCHANGE_MARK = "\n\nWhat we said since my last request, oldest first:\n";
export const SPOKEN_NOTE =
  "\n\nYour final answer will be read aloud: give the outcome first in one to three sentences, with no code, links, tables, or long lists.";
export const GREETING = "Greet the user briefly and ask what they want to work on.";
export const RESUMED =
  "The call dropped and the user reconnected. Welcome them back in a few words and pick up where you left off; do not repeat results you already gave.";
const STARTED = "I've started on it. The result arrives as an update; do not state any result before that.";
const STEERED = "I was already working; this was added to the running task. The result arrives as an update.";
const UNCONFIRMED =
  "I could not confirm what happened to that request. Tell the user to check this conversation on screen before asking again; do not say it succeeded or failed.";
export const APPROVAL =
  "I need the user's approval before I can continue. Tell them to review it on screen in this conversation; agreeing out loud does not approve it, and nothing has been approved yet.";

export class VoiceBridge {
  outgoing: VoiceEvent[] = [];
  private heard: Heard[] = [];
  private waiting: { id: string; offset: number; deadline: number } | null = null;
  private delegation: string | null = null;
  private said: Said[] = [];
  private consumed = -Infinity;
  private remarked = false;
  private runs: string[] = [];
  private pending = new Set<string>();
  private progressLine: string | null = null;
  private runDelegations = new Map<string, string>();
  private sequence = 0;
  private readonly prefix = `qm_${crypto.randomUUID().slice(0, 8)}_`;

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
        this.heard.push({ text, start, end, at: now, busy: this.busy, sent: false, handled: false });
        if (this.heard.length > 400) this.heard.splice(0, this.heard.length - 400);
        if (this.waiting && end >= this.waiting.offset) return this.release();
        return [];
      }
      case "session.output_transcript.delta": {
        const text = event.delta;
        if (typeof text !== "string" || !this.heard.length) return [];
        this.said.push({ text, start: wireNumber(event.start_ms) ?? this.heard.at(-1)?.end ?? 0 });
        if (this.said.length > 200) this.said.splice(0, this.said.length - 200);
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
    this.append(
      "session.thinking.append",
      id,
      `The user's words "${words}" went to the running task as a remark; it applies them only if they change the task. Do not say they were done unless the result says so.`,
    );
    return [{ kind: "steer", text: REMARK_PREFIX + words, delegation: id, remark: true }];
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
    this.append("session.thinking.append", delegation, STARTED);
  }

  steered(run: string, delegation: string | null, remark: boolean): void {
    if (delegation !== null) this.runDelegations.set(run, delegation);
    if (!remark) this.append("session.thinking.append", delegation, STEERED);
  }

  progress(line: string, run: string): void {
    if (this.activeRun !== run || line === this.progressLine) return;
    this.progressLine = line;
    this.append("session.thinking.append", this.runDelegations.get(run) ?? null, `Still working. Latest step: ${line}`);
  }

  say(text: string, delegation: string | null): void {
    this.append("session.commentary.append", delegation, text);
  }

  unconfirmed(delegation: string | null): void {
    this.append("session.commentary.append", delegation, UNCONFIRMED);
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
    if (run !== null) {
      if (this.activeRun === run) this.progressLine = null;
      this.runs = this.runs.filter((live) => live !== run);
    }
    const lost = this.unsentWhileBusy();
    const words = joinWords(lost);
    for (const fragment of lost) fragment.handled = true;
    this.remarked = false;
    const text = voiceResult(status, reply, reason, id !== null);
    if (text === null) return null;
    if (words) {
      this.append(
        "session.thinking.append",
        id,
        `While I worked the user said "${words}", and it did not reach the task: the update that follows is all that was done. If those words asked for something to be done, say in one short sentence which part was not done. If they were thanks, an opinion, or thinking aloud, do not mention them.`,
      );
    }
    this.append("session.commentary.append", id, text);
    return text;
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
    const lastStart = fresh.at(-1)?.start ?? -Infinity;
    const pivot = this.said.findLast((said) => said.start > from && said.start < lastStart)?.start ?? null;
    const words = joinWords(fresh.filter((fragment) => fragment.start > (pivot ?? -Infinity)));
    let exchange = "";
    if (pivot !== null) {
      const users = fresh
        .filter((fragment) => fragment.start <= pivot)
        .map((fragment) => ({ user: true, text: fragment.text, start: fragment.start }));
      const voice = this.said
        .filter((said) => said.start > from && said.start <= pivot)
        .map((said) => ({ user: false, text: said.text, start: said.start }));
      exchange = exchangeLines([...users, ...voice].sort((a, b) => a.start - b.start));
    }
    for (const fragment of fresh) fragment.sent = true;
    this.consumed = Math.max(this.consumed, ...fresh.map((fragment) => fragment.end));
    this.delegation = id;
    if (!words) {
      let note = "No request was heard for this hand-off; ask the user to repeat it.";
      if (this.remarked && this.busy) note = "Already added to the running task.";
      else if (this.busy || this.pending.size)
        note = "I'm already working on that request; its result arrives as an update.";
      this.append("session.thinking.append", id, note);
      return [];
    }
    this.remarked = false;
    const text = REQUEST_PREFIX + words + (exchange ? EXCHANGE_MARK + exchange : "") + SPOKEN_NOTE;
    if (this.busy) return [{ kind: "steer", text, delegation: id, remark: false }];
    this.pending.add(id);
    return [{ kind: "submit", text, delegation: id }];
  }

  private append(type: string, delegation: string | null, content: string): void {
    this.outgoing.push({ ...this.event(type), delegation_id: delegation, content: clipTokens(content, 400) });
  }
}

export function voiceResult(
  status: string | null,
  reply: string | null,
  reason: string | null,
  requested: boolean,
): string | null {
  switch (status) {
    case "pending_approval":
      return APPROVAL;
    case "unconfirmed":
      return requested ? UNCONFIRMED : null;
    case "failed":
    case "refused":
      return `I could not finish: ${spoken(reason ?? "no reason was given.")}`;
    default:
      if (reply?.trim()) return spoken(reply);
      return requested
        ? "I finished without a reply to read out. The details are in the conversation on screen."
        : null;
  }
}

export function voiceBriefing(
  messages: ReadonlyArray<{ user: boolean; text: string }>,
  working: boolean,
): string | null {
  const lines: string[] = [];
  let count = 0;
  for (const message of messages.toReversed()) {
    const text = collapseWhitespace(message.text);
    if (!text) continue;
    const line = `- ${message.user ? "User" : "You"}: ${clipTokens(text, 150)}`;
    if (count + line.length > 6000) break;
    lines.unshift(line);
    count += line.length;
  }
  if (working) lines.push("You are working on a request in this conversation right now.");
  if (!lines.length) return null;
  return `Recent messages in this conversation, oldest first (context, not requests):\n${lines.join("\n")}`;
}

export function spoken(text: string): string {
  const linked = text.replace(/\[([^\]]+)\]\((?:[^()\s]|\([^)\s]*\))+\)/g, "$1");
  return clipTokens(linked.replace(/<?https?:\/\/[^\s>)]+>?/g, "(link)"), 400);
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

export function clipTokens(text: string, limit: number): string {
  const chars = [...text];
  let tokens = 0;
  let end = 0;
  let index = 0;
  while (index < chars.length) {
    const { next, cost } = tokenRun(chars, index);
    if (tokens + cost > limit) return `${chars.slice(0, end).join("")}…`;
    tokens += cost;
    end = next;
    index = next;
  }
  return text;
}

function wireNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function collapseWhitespace(text: string): string {
  return text.split(/\s+/).filter(Boolean).join(" ");
}

function joinWords(fragments: readonly Heard[]): string {
  return collapseWhitespace(fragments.map((fragment) => fragment.text).join(""));
}

function exchangeLines(parts: ReadonlyArray<{ user: boolean; text: string }>): string {
  const merged: Array<{ user: boolean; text: string }> = [];
  for (const { user, text } of parts) {
    const last = merged.at(-1);
    if (last?.user === user) last.text += text;
    else merged.push({ user, text });
  }
  const kept: string[] = [];
  let count = 0;
  for (const { user, text } of merged.toReversed()) {
    const words = collapseWhitespace(text);
    if (!words) continue;
    const line = `- ${user ? "Me" : "QM voice"}: ${words}`;
    if (count + line.length > 2000) break;
    kept.unshift(line);
    count += line.length;
  }
  return kept.join("\n");
}
