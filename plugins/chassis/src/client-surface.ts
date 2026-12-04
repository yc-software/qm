const CLIENT_SURFACES = ["browser", "desktop", "ios", "embedded"] as const;
export type ClientSurface = (typeof CLIENT_SURFACES)[number];
export const CLIENT_SURFACE_HEADER = "x-qm-client";
export const SURFACE_BRIEFING_STATE_MAX = 20_000;

const CLIENT_SURFACE_LABELS: Record<ClientSurface, string> = {
  browser: "Web UI",
  desktop: "Desktop",
  ios: "iOS",
  embedded: "Embedded chat",
};

export interface ClientSurfaceSnapshot {
  client: ClientSurface;
  sessionId: string;
  desktopClientId?: string;
  desktopName?: string;
}

export interface MessageSource {
  surface?: string;
  client?: ClientSurface;
}

export function isClientSurface(value: unknown): value is ClientSurface {
  return typeof value === "string" && (CLIENT_SURFACES as readonly string[]).includes(value);
}

export function messageSource(surface?: string | null, client?: unknown): MessageSource | undefined {
  const source: MessageSource = {
    ...(surface ? { surface } : {}),
    ...(isClientSurface(client) ? { client } : {}),
  };
  return source.surface || source.client ? source : undefined;
}

export function conversationSourceLabel(surface?: string | null, clientSurface?: string | null): string | null {
  if (isClientSurface(clientSurface)) return CLIENT_SURFACE_LABELS[clientSurface];
  if (!surface) return null;
  if (surface === "web") return "Web";
  if (surface === "slack") return "Slack";
  return surface.charAt(0).toUpperCase() + surface.slice(1);
}

export function clientSurfaceOf(headers: Record<string, string | string[] | undefined>): ClientSurface {
  const declared = headers[CLIENT_SURFACE_HEADER];
  if (isClientSurface(declared)) return declared;
  const ua = typeof headers["user-agent"] === "string" ? headers["user-agent"] : "";
  if (/\bCFNetwork\//.test(ua) && /\bDarwin\//.test(ua)) return "ios";
  return "browser";
}
