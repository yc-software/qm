export function computerSessionId(segments: readonly string[]): string | null {
  const parts = segments.at(-1) === "" ? segments.slice(0, -1) : segments;
  if (parts.length !== 3 || parts[0] !== "s" || parts[2] !== "computer" || !parts[1]) return null;
  try {
    return decodeURIComponent(parts[1]);
  } catch {
    return null;
  }
}
