export const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export function utcMinute(epochMs: number): string {
  return `${new Date(epochMs).toISOString().slice(0, 16).replace("T", " ")}Z`;
}
