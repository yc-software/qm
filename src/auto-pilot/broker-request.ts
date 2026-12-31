export function segments(pathname: string): string[] {
  let path = pathname;
  for (let i = 0; i < 4; i++) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      break;
    }
    if (decoded === path) break;
    path = decoded;
  }
  return path.toLowerCase().split("/").filter(Boolean);
}

export function json(body: string | undefined): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(body ?? "");
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export const pullNumber = (text: string | undefined) =>
  Number.isSafeInteger(Number(text)) && Number(text) >= 1 && String(Number(text)) === text ? Number(text) : undefined;
