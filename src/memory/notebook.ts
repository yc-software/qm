export const RECALL_MAX_CHARS = 6_000;

export const TOPIC_BODY_MARK = " || ";

export function dateStr(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}
