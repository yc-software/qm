import { collapseWhitespace } from "./bridge.ts";

const PAUSE_SECONDS = 2;
const CLOSING_MARKS = ",.;:!?";
const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });

function sentenceEnd(text: string): number {
  const parts = [...sentences.segment(`${text} A`)];
  return Math.min(parts.at(-1)!.index, text.length);
}

export interface VoiceCaption {
  readonly text: string;
  readonly seq: number | null;
  readonly at: number;
  readonly before: string | null;
}

export interface SpokenLogHost {
  storable(): boolean;
  store(text: string, run: string | null, before: string | null): Promise<{ seq: number; voiced: boolean } | null>;
  failed(error: unknown): void;
  onChange(): void;
}

interface Utterance {
  text: string;
  start: number;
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
  private pending: string | null = null;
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
    this.pending ??= run;
    const current = this.utterances.at(-1);
    if (current?.open && current.run === null) current.before ??= run;
    this.voiced.add(run);
    this.host.onChange();
  }

  delivered(run: string, whole: boolean): void {
    if (this.awaited !== null && this.awaited !== run) this.voiced.delete(this.awaited);
    this.awaited = run;
    const current = this.utterances.at(-1);
    const said = collapseWhitespace(current?.text ?? "");
    if (current?.open && (!whole || sentenceEnd(said) === said.length)) this.close(current);
    if (this.pending === run) this.pending = null;
    if (whole || !this.voiced.delete(run)) return;
    this.host.onChange();
  }

  hear(said: { text: string; start: number; end: number }, now: number, at: number): void {
    let current = this.utterances.at(-1);
    if (!current?.open) {
      current = {
        text: "",
        start: said.start,
        end: said.end,
        at,
        heard: now,
        seq: null,
        before: this.pending,
        run: null,
        open: true,
        unshown: false,
        caption: null,
      };
      this.utterances.push(current);
    }
    const gap = said.start > current.end && !CLOSING_MARKS.includes(said.text[0] ?? "");
    current.text += (gap ? " " : "") + said.text;
    current.end = Math.max(current.end, said.end);
    current.heard = now;
    if (this.awaited !== null && current.run === null && !current.unshown) {
      if (this.voiced.has(this.awaited)) [current.run, current.before] = [this.awaited, null];
      else current.unshown = true;
      this.awaited = null;
    }
    this.host.onChange();
  }

  tick(now: number): void {
    const current = this.utterances.at(-1);
    if (current?.open && now - current.heard >= PAUSE_SECONDS) this.close(current);
  }

  asked(since: number): void {
    const current = this.utterances.at(-1);
    if (current?.open && current.start < since) this.close(current);
  }

  end(): void {
    this.asked(Infinity);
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
      const text = collapseWhitespace(utterance.text);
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
        const item = await this.host.store(text, utterance.run, utterance.before);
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
