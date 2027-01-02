export function linkedFileId(segments: readonly string[], params: URLSearchParams): string | null {
  if (segments[0] !== "files" || segments.length > 2) return null;
  if (!segments[1]) return params.get("file") || null;
  try {
    return decodeURIComponent(segments[1]);
  } catch {
    return null;
  }
}
