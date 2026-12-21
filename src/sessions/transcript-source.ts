import type { GetItemsOptions, SessionStore, TranscriptItem } from "./session-store.ts";

type TranscriptStore = Pick<SessionStore, "getItems" | "visibleItems" | "countItemsBefore">;

export interface TranscriptRead {
  items: TranscriptItem[];
  earlier: number;
}

export interface TranscriptSource {
  forRender(sessionId: string, opts?: GetItemsOptions): Promise<TranscriptRead>;
  forViewer(sessionId: string, principalId: string, opts?: GetItemsOptions): Promise<TranscriptRead>;
}

const emptyWindowStart = (opts?: GetItemsOptions): number =>
  Math.min(opts?.sinceSeq ?? Infinity, opts?.beforeSeq ?? Infinity, Number.MAX_SAFE_INTEGER);

export function transcriptPage(sessions: TranscriptStore, sessionId: string, opts?: GetItemsOptions) {
  return sessions.getItems(sessionId, { ...opts, transcript: true });
}

export function createTranscriptSource(sessions: TranscriptStore): TranscriptSource {
  const read = async (
    sessionId: string,
    opts: GetItemsOptions | undefined,
    principalId?: string,
  ): Promise<TranscriptRead> => {
    const load = (o: GetItemsOptions) =>
      principalId === undefined
        ? transcriptPage(sessions, sessionId, o)
        : sessions.visibleItems(sessionId, principalId, { ...o, transcript: true });
    const page = await load(opts ?? {});
    const laterEdits =
      opts?.beforeSeq === undefined
        ? []
        : await load({ sinceSeq: opts.beforeSeq, targetSeqs: page.map((item) => item.seq) });
    const items = [...page, ...laterEdits];
    const windowed =
      opts?.sinceClear || opts?.sinceSeq !== undefined || (opts?.limit !== undefined && page.length >= opts.limit);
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
