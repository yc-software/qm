import { trimTrailingSlashes } from "./text.ts";

export function webUiUrl(publicWebUrl: string | undefined, path: string): string | undefined {
  const raw = publicWebUrl?.trim();
  if (!raw || !/^https?:\/\//i.test(raw) || /[?#]/.test(raw)) return undefined;
  try {
    const base = new URL(raw);
    if ((base.protocol !== "http:" && base.protocol !== "https:") || base.username || base.password) return undefined;
    base.pathname = `${trimTrailingSlashes(base.pathname)}${path}`;
    return base.toString();
  } catch {
    return undefined;
  }
}

export function conversationWebUrl(publicWebUrl: string | undefined, sessionId: string): string | undefined {
  return webUiUrl(publicWebUrl, `/s/${encodeURIComponent(sessionId)}`);
}

export function linkedConversation(ref: string): { sessionId: string } | { shareToken: string } | undefined {
  const url = URL.parse(ref.trim());
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return undefined;
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] === "share" && parts[1] === "internal" && parts[2]) return { shareToken: parts[2] };
  const at = parts.lastIndexOf("s");
  const sessionId = (at >= 0 ? parts[at + 1] : undefined) ?? url.searchParams.get("session");
  return sessionId ? { sessionId } : undefined;
}

export function fileWebUrl(publicWebUrl: string | undefined, fileId: string): string | undefined {
  return webUiUrl(publicWebUrl, `/files/${encodeURIComponent(fileId)}`);
}
