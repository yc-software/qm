import { collapseWhitespace } from "./bridge.ts";

const PAUSE_SECONDS = 2;
const PHRASE_ENDS = ",;";
const CLOSING_MARKS = ",.;:!?";
const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });

function sentenceEnd(text: string): number {
  const parts = [...sentences.segment(`${text} A`)];
  return Math.min(parts.at(-1)!.index, text.length);
}

function phraseEnd(text: string): number {
  let end = sentenceEnd(text);
  for (let at = end; at < text.length; at += 1)
    if (PHRASE_ENDS.includes(text[at]!) && (text[at + 1] ?? " ") === " ") end = at + 1;
  return end;
}

export interface VoiceCaption {
  readonly text: string;
  readonly seq: number | null;
  readonly at: number;
  readonly before: string | null;
}

export interface SpokenLogHost {
  storable(): boolean;
  store(text: string, run: string | null): Promise<{ seq: number; voiced: boolean } | null>;
  failed(error: unknown): void;
  onChange(): void;
}

interface Utterance {
  text: string;
  finished: number;
  end: number;
  at: number;
  heard: number;
  seq: number | null;
  before: string | null;
  run: string | null;
  open: boolean;
  unshown: boolean;
  caption: VoiceCaption | null;
}

export class SpokenLog {
  private readonly host: SpokenLogHost;
  private utterances: Utterance[] = [];
  private readonly voiced = new Set<string>();
  private readonly stored = new Set<string>();
  private awaited: string | null = null;
  private live = false;
  private writes = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(host: SpokenLogHost) {
    this.host = host;
  }

  begin(): void {
    this.live = true;
  }

  voice(run: string): void {
    if (this.voiced.has(run)) return;
    this.voiced.add(run);
    this.host.onChange();
  }

  delivered(run: string, whole: boolean): void {
    if (this.awaited !== null && this.awaited !== run) this.voiced.delete(this.awaited);
    this.awaited = run;
    const current = this.utterances.at(-1);
    const said = collapseWhitespace(current?.text ?? "");
    if (current?.open && sentenceEnd(said) === said.length) this.close(current);
    for (const said of this.utterances) if (!said.open && said.run === null) said.before ??= run;
    if (whole || !this.voiced.delete(run)) return;
    this.host.onChange();
  }

  hear(said: { text: string; start: number; end: number }, now: number, at: number): void {
    let current = this.utterances.at(-1);
    if (!current?.open) {
      current = {
        text: "",
        finished: 0,
        end: said.end,
        at,
        heard: now,
        seq: null,
        before: null,
        run: null,
        open: true,
        unshown: false,
        caption: null,
      };
      this.utterances.push(current);
    }
    const shown = current.finished;
    const gap = said.start > current.end && !CLOSING_MARKS.includes(said.text[0] ?? "");
    current.text += (gap ? " " : "") + said.text;
    current.finished = Math.max(shown, phraseEnd(collapseWhitespace(current.text)));
    current.end = Math.max(current.end, said.end);
    current.heard = now;
    if (this.awaited !== null && current.run === null && !current.unshown) {
      if (this.voiced.has(this.awaited)) current.run = this.awaited;
      else current.unshown = true;
      this.awaited = null;
    }
    if (current.finished !== shown) this.host.onChange();
  }

  tick(now: number): void {
    const current = this.utterances.at(-1);
    if (current?.open && now - current.heard >= PAUSE_SECONDS) this.close(current);
  }

  pause(): void {
    const current = this.utterances.at(-1);
    if (current?.open) this.close(current);
  }

  end(): void {
    this.pause();
    this.awaited = null;
    if (!this.live) return;
    this.live = false;
    this.host.onChange();
  }

  mutes(run: string): boolean {
    return this.voiced.has(run) && (this.live || this.writes > 0 || this.stored.has(run));
  }

  captions(): VoiceCaption[] {
    const storable = this.host.storable();
    return this.utterances.flatMap((utterance) => {
      const said = collapseWhitespace(utterance.text);
      const text = utterance.open ? said.slice(0, utterance.finished).trim() : said;
      if (!text || utterance.unshown || (utterance.open && !storable)) return [];
      const { seq, at, before } = utterance;
      const shown = utterance.caption;
      const same = shown?.text === text && shown.seq === seq && shown.before === before;
      const caption = same ? shown : { text, seq, at, before };
      utterance.caption = caption;
      return [caption];
    });
  }

  private drop(utterance: Utterance): void {
    this.utterances = this.utterances.filter((kept) => kept !== utterance);
    if (utterance.run !== null) this.voiced.delete(utterance.run);
  }

  private close(utterance: Utterance): void {
    utterance.open = false;
    const text = collapseWhitespace(utterance.text);
    if (!text || utterance.unshown || !this.host.storable()) {
      this.drop(utterance);
      this.host.onChange();
      return;
    }
    this.writes += 1;
    this.host.onChange();
    this.queue = this.queue.then(async () => {
      try {
        const item = await this.host.store(text, utterance.run);
        if (item === null) this.drop(utterance);
        else {
          utterance.seq = item.seq;
          if (utterance.run !== null && item.voiced) this.stored.add(utterance.run);
        }
      } catch (error) {
        this.drop(utterance);
        this.host.failed(error);
      } finally {
        this.writes -= 1;
        this.host.onChange();
      }
    });
  }
}

export type SpokenView = Pick<SpokenLog, "captions" | "mutes">;
