import type { Item } from "./items.ts";
import { withCurrentText } from "./message-revisions.ts";
import type { GetItemsOptions, SessionStore } from "./session-store.ts";

type TranscriptStore = Pick<SessionStore, "getItems" | "visibleItems" | "countItemsBefore">;

interface TranscriptRead {
  items: Item[];
  earlier: number;
}

type TranscriptOptions = GetItemsOptions & { asStored?: boolean };

export interface TranscriptSource {
  forRender(sessionId: string, opts?: TranscriptOptions): Promise<TranscriptRead>;
  forViewer(sessionId: string, principalId: string, opts?: TranscriptOptions): Promise<TranscriptRead>;
}

const emptyWindowStart = (opts?: GetItemsOptions): number =>
  Math.min(opts?.sinceSeq ?? Infinity, opts?.beforeSeq ?? Infinity, Number.MAX_SAFE_INTEGER);

export function createTranscriptSource(sessions: TranscriptStore): TranscriptSource {
  const read = async (
    sessionId: string,
    { asStored, ...opts }: TranscriptOptions = {},
    principalId?: string,
  ): Promise<TranscriptRead> => {
    const load = (o: GetItemsOptions) =>
      principalId === undefined
        ? sessions.getItems(sessionId, { ...o, transcript: true })
        : sessions.visibleItems(sessionId, principalId, { ...o, transcript: true });
    const page = await load(opts);
    const laterEdits =
      opts.beforeSeq === undefined && !opts.messagesOnly
        ? []
        : await load({ sinceSeq: opts.beforeSeq ?? page[0]?.seq, targetSeqs: page.map((item) => item.seq) });
    const rows = opts.messagesOnly ? page : [...page, ...laterEdits];
    const items = asStored ? rows : withCurrentText(rows, [...page, ...laterEdits]);
    const windowed = opts.sinceSeq !== undefined || (opts.limit !== undefined && page.length >= opts.limit);
    const earlier = windowed
      ? await sessions.countItemsBefore(sessionId, page[0]?.seq ?? emptyWindowStart(opts), principalId)
      : 0;
    return { items, earlier };
  };
  return {
    forRender: (sessionId, opts) => read(sessionId, opts),
    forViewer: (sessionId, principalId, opts) => read(sessionId, opts, principalId),
  };
}
