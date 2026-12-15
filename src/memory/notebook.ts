export const RECALL_MAX_CHARS = 6_000;

export const TOPIC_BODY_MARK = " || ";
const TOPIC_HEAD_CHARS = 150;

export function dateStr(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

export function topicHead(text: string): string {
  const at = text.indexOf(TOPIC_BODY_MARK);
  const head = (at < 0 ? text : text.slice(0, at)).trim();
  return head.length > TOPIC_HEAD_CHARS ? `${head.slice(0, TOPIC_HEAD_CHARS - 1)}…` : head;
}

export function topicText(head: string, body: string): string {
  return `${head.trim()}${TOPIC_BODY_MARK}${body.trim()}`;
}
